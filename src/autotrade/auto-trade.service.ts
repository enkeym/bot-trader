import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { GigaChatService } from '../ai/gigachat.service';
import { AuditService } from '../audit/audit.service';
import { UsdtRubOracleService } from '../oracle/usdt-rub.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { botState, BotStateRow, pairSwitchLog } from '../drizzle/schema';
import { parseSpotExchangeFill } from '../order/balance-telegram.format';
import {
  SimulationService,
  SimulationTickResult,
  SpotLivePayload,
} from '../order/simulation.service';
import {
  exitKindShort,
  fmtStatsNumber,
  fmtStatsQtyBase,
} from '../order/telegram-trading-report.format';
import { PairScannerService } from '../pair-scanner/pair-scanner.service';
import { AutotradeCircuitBlocked, RiskService } from '../risk/risk.service';

const BOT_STATE_ID = 'default';
const AUTOTRADE_SKIP_AUDIT_MS = 600_000;
const BTN_STATS = '📊 Статистика';
const BTN_AUTO_ON = '▶️ Включить автоторговлю';

@Injectable()
export class AutoTradeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutoTradeService.name);
  private intervalRef: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private lastScheduleSkipAuditAt = 0;
  private lastDailyLimitAuditAt = 0;
  private lastCircuitAuditAt = 0;
  private lastCircuitTelegramNotifyKey = '';

  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly simulation: SimulationService,
    private readonly audit: AuditService,
    private readonly risk: RiskService,
    private readonly pairScanner: PairScannerService,
    private readonly ai: GigaChatService,
    private readonly oracle: UsdtRubOracleService,
  ) {}

  async onModuleInit() {
    const now = new Date();
    await this.drizzle.db
      .insert(botState)
      .values({ id: BOT_STATE_ID, autoTradeEnabled: false, updatedAt: now })
      .onConflictDoNothing();
    const ms = this.config.get<number>('autoTrade.intervalMs') ?? 180_000;
    this.intervalRef = setInterval(() => void this.tick(), ms);
    this.logger.log(
      `Auto-trade tick каждые ${ms} ms · ${this.config.get<string>('bybit.baseUrl') ?? 'https://api.bybit.com'}`,
    );
  }

  onModuleDestroy() {
    if (this.intervalRef) {
      clearInterval(this.intervalRef);
      this.intervalRef = null;
    }
  }

  async getState(): Promise<BotStateRow> {
    const row = await this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
    if (!row) throw new Error(`BotState '${BOT_STATE_ID}' not found`);
    return row;
  }

  async setEnabled(enabled: boolean, notifyChatId?: string) {
    await this.drizzle.db
      .update(botState)
      .set({
        autoTradeEnabled: enabled,
        ...(notifyChatId != null ? { notifyChatId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(botState.id, BOT_STATE_ID));
  }

  private async tick() {
    if (this.inFlight) {
      this.logger.warn('tick: предыдущий вызов ещё в процессе, пропуск');
      return;
    }
    this.inFlight = true;
    try {
      await this.runTick();
    } finally {
      this.inFlight = false;
    }
  }

  private async runTick() {
    let st: BotStateRow;
    try {
      st = await this.getState();
    } catch (e) {
      this.logger.warn(`BotState: ${e}`);
      return;
    }
    if (!st.autoTradeEnabled) return;

    const now = new Date();
    if (!this.risk.isWithinAutotradeTradingSchedule(now)) {
      this.maybeAudit('lastScheduleSkipAuditAt', () =>
        this.audit.log('info', 'autotrade_skipped_trading_schedule', {
          utc: now.toISOString(),
        }),
      );
      return;
    }

    const daily = await this.risk.checkAutotradeDailyLimits(now);
    if (!daily.ok) {
      this.maybeAudit('lastDailyLimitAuditAt', () =>
        this.audit.log('info', 'autotrade_skipped_daily_limit', {
          reason: daily.reason,
          utc: now.toISOString(),
        }),
      );
      return;
    }

    const pauseUntil = st.lossStreakPauseUntilAt;
    if (pauseUntil && pauseUntil.getTime() > Date.now()) {
      this.maybeAudit('lastDailyLimitAuditAt', () =>
        this.audit.log('info', 'autotrade_paused_loss_streak_tick', {
          resumeAt: pauseUntil.toISOString(),
        }),
      );
      return;
    }

    const { active: lossStreak, fingerprint } =
      await this.risk.getConsecutiveLossStreakInfo();
    const ackFp = st.lossStreakAckFingerprint ?? '';

    if (lossStreak) {
      if (fingerprint !== ackFp) {
        const n =
          this.config.get<number>('strategy.maxConsecutiveLossSells') ?? 0;
        const cooldownMs =
          this.config.get<number>('strategy.lossStreakCooldownMs') ?? 0;
        const effectiveCooldown = cooldownMs > 0 ? cooldownMs : 30 * 60_000;
        const resume = new Date(Date.now() + effectiveCooldown);
        await this.drizzle.db
          .update(botState)
          .set({
            lossStreakAckFingerprint: fingerprint,
            lossStreakPauseUntilAt: resume,
            updatedAt: new Date(),
          })
          .where(eq(botState.id, BOT_STATE_ID));
        void this.audit.log('info', 'autotrade_paused_loss_streak', {
          maxConsecutiveLossSells: n,
          cooldownMs: effectiveCooldown,
          resumeAt: resume.toISOString(),
        });
        void this.notifyLossStreakPause(n, effectiveCooldown);
        return;
      }
    } else if (
      st.lossStreakAckFingerprint != null ||
      st.lossStreakPauseUntilAt != null
    ) {
      await this.drizzle.db
        .update(botState)
        .set({
          lossStreakAckFingerprint: null,
          lossStreakPauseUntilAt: null,
          updatedAt: new Date(),
        })
        .where(eq(botState.id, BOT_STATE_ID));
    }

    const circuit = await this.risk.checkAutotradeCircuitBreakers();
    if (!circuit.ok) {
      const key = `equity:${circuit.reason}`;
      if (key !== this.lastCircuitTelegramNotifyKey) {
        this.lastCircuitTelegramNotifyKey = key;
        void this.notifyCircuitBlocked(circuit);
      }
      this.maybeAudit('lastCircuitAuditAt', () =>
        this.audit.log('info', 'autotrade_skipped_circuit', {
          reason: circuit.reason,
        }),
      );
      return;
    }
    this.lastCircuitTelegramNotifyKey = '';

    if (this.config.get<boolean>('oracle.blockOnStatic') ?? false) {
      const oracleRes = await this.oracle.getUsdtRub();
      if (oracleRes.source === 'static') {
        this.maybeAudit('lastDailyLimitAuditAt', () =>
          this.audit.log('warn', 'oracle_unavailable', {
            source: oracleRes.source,
            rate: oracleRes.rate,
          }),
        );
        return;
      }
    }

    const maxNotional =
      this.config.get<number>('strategy.maxNotionalUsdt') ?? 20;

    try {
      const res = await this.simulation.runPairSimulation(maxNotional);
      await this.updateSkipCounter(st, res);
      if (res.ok && res.orderCreated && res.order) {
        const chatId = await this.resolveNotifyChatId();
        if (chatId) {
          const text = this.buildTradeNotification(res);
          await this.sendTelegram(chatId, text);
        }
      } else if (!res.orderCreated && res.skipReason) {
        await this.maybeAutoSwitchPair(res.skipReason);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`autotrade tick: ${msg}`);
    }
  }

  private async updateSkipCounter(
    st: BotStateRow,
    res: SimulationTickResult,
  ): Promise<void> {
    if (res.orderCreated) {
      if (st.consecutiveSkipsCount > 0 || st.lastTradeAt == null) {
        await this.drizzle.db
          .update(botState)
          .set({
            consecutiveSkipsCount: 0,
            lastTradeAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(botState.id, BOT_STATE_ID));
      }
      return;
    }
    if (res.skipReason) {
      await this.drizzle.db
        .update(botState)
        .set({
          consecutiveSkipsCount: st.consecutiveSkipsCount + 1,
          updatedAt: new Date(),
        })
        .where(eq(botState.id, BOT_STATE_ID));
    }
  }

  private async maybeAutoSwitchPair(lastSkipReason: string): Promise<void> {
    const threshold =
      this.config.get<number>('autoTrade.autoSwitchSkipThreshold') ?? 8;
    if (!(threshold > 0)) return;

    const st = await this.getState();
    if (st.consecutiveSkipsCount < threshold) return;

    const trackedBase = parseFloat(st.spotTrackedBtc ?? '0');
    if (Number.isFinite(trackedBase) && trackedBase > 0) {
      void this.audit.log('info', 'pair_switch_blocked_open_position', {
        activeSymbol: st.activeSymbol,
        trackedBase,
        consecutiveSkipsCount: st.consecutiveSkipsCount,
      });
      return;
    }

    const cooldownMs =
      this.config.get<number>('autoTrade.autoSwitchCooldownMs') ?? 1_800_000;
    if (
      st.lastPairSwitchAt &&
      Date.now() - st.lastPairSwitchAt.getTime() < cooldownMs
    ) {
      return;
    }

    const active = (
      st.activeSymbol ??
      this.config.get<string>('binance.spotSymbol') ??
      'BTCUSDT'
    ).toUpperCase();

    const scan = await this.pairScanner.scanCandidates(active);
    if (scan.candidates.length === 0) {
      void this.audit.log('info', 'pair_switch_skipped', {
        reason: 'no_candidates',
        inspected: scan.inspected,
        filteredOut: scan.filteredOut,
      });
      return;
    }

    const decision = await this.ai.pickTradablePair({
      activeSymbol: active,
      consecutiveSkips: st.consecutiveSkipsCount,
      lastSkipReason,
      candidates: scan.candidates.map((c) => ({
        symbol: c.symbol,
        lastPrice: c.lastPrice,
        priceChangePct24h: c.priceChangePct24h,
        quoteVolume24h: c.quoteVolume24h,
        atrPercent1h: c.atrPercent1h,
        adx14_1h: c.adx14_1h,
        adx14_4h: c.adx14_4h,
        rsi14_1h: c.rsi14_1h,
      })),
    });

    const minConf =
      this.config.get<number>('pairScanner.aiMinConfidence') ?? 55;

    const candidatesJson = scan.candidates.map((c) => ({
      symbol: c.symbol,
      score: c.score,
      atrPct1h: c.atrPercent1h,
      adx1h: c.adx14_1h,
      adx4h: c.adx14_4h,
      rsi1h: c.rsi14_1h,
      vol24h: c.quoteVolume24h,
    }));

    if (
      decision.action !== 'SELECT' ||
      !decision.symbol ||
      decision.confidence == null ||
      decision.confidence < minConf
    ) {
      await this.drizzle.db.insert(pairSwitchLog).values({
        id: randomUUID(),
        fromSymbol: active,
        toSymbol: decision.symbol ?? '',
        reason: 'ai_skip_or_low_confidence',
        aiAction: decision.action ?? 'fail-open',
        aiConfidence:
          decision.confidence != null ? String(decision.confidence) : null,
        aiReason: decision.reason,
        candidates: candidatesJson,
      });
      void this.audit.log('info', 'pair_switch_skipped', {
        from: active,
        aiAction: decision.action,
        aiConfidence: decision.confidence,
        aiReason: decision.reason,
        minConfidence: minConf,
      });
      return;
    }

    const chosen = scan.candidates.find((c) => c.symbol === decision.symbol);
    if (!chosen) {
      void this.audit.log('warn', 'pair_switch_skipped', {
        reason: 'ai_picked_unknown_symbol',
        aiSymbol: decision.symbol,
      });
      return;
    }

    const switchAt = new Date();
    await this.drizzle.db
      .update(botState)
      .set({
        activeSymbol: chosen.symbol,
        baseAsset: chosen.baseAsset,
        quoteAsset: chosen.quoteAsset,
        lastPairSwitchAt: switchAt,
        consecutiveSkipsCount: 0,
        updatedAt: switchAt,
      })
      .where(eq(botState.id, BOT_STATE_ID));

    await this.drizzle.db.insert(pairSwitchLog).values({
      id: randomUUID(),
      fromSymbol: active,
      toSymbol: chosen.symbol,
      reason: `consecutive_skip_${st.consecutiveSkipsCount}`,
      aiAction: decision.action,
      aiConfidence: String(decision.confidence),
      aiReason: decision.reason,
      candidates: candidatesJson,
    });

    void this.audit.log('info', 'pair_switched', {
      from: active,
      to: chosen.symbol,
      consecutiveSkipsCount: st.consecutiveSkipsCount,
      aiConfidence: decision.confidence,
      aiReason: decision.reason,
    });

    const chatId = await this.resolveNotifyChatId();
    if (chatId) {
      void this.sendTelegram(
        chatId,
        `🔁 Сменил пару: ${active} → ${chosen.symbol}\nAI: conf=${decision.confidence}, ${decision.reason}`,
      );
    }
  }

  private maybeAudit(
    key:
      | 'lastScheduleSkipAuditAt'
      | 'lastDailyLimitAuditAt'
      | 'lastCircuitAuditAt',
    fn: () => void | Promise<unknown>,
  ) {
    const t = Date.now();
    if (t - this[key] >= AUTOTRADE_SKIP_AUDIT_MS) {
      this[key] = t;
      void fn();
    }
  }

  private buildTradeNotification(res: SimulationTickResult): string {
    const o = res.order;
    if (!o) return '';
    const pl = o.payload as SpotLivePayload | null;

    if (o.status === 'FAILED') {
      return `⚠️ ${pl?.error ?? 'ошибка'}`;
    }

    const ex = pl?.exchangeResponse ?? {};
    const { baseQty, quoteQty } = parseSpotExchangeFill(ex);
    const side = pl?.spot?.side;
    const ba = pl?.spot?.baseAsset ?? 'BTC';
    const qa = pl?.spot?.quoteAsset ?? 'USDT';
    const bq = Number(baseQty);
    const qq = Number(quoteQty);
    const px = bq > 0 ? qq / bq : NaN;

    if (side === 'BUY') {
      return `🟢 Купил ${fmtStatsQtyBase(bq)} ${ba} @ ${fmtStatsNumber(px, 2, 2)} (−${fmtStatsNumber(qq, 2, 2)} ${qa})`;
    }
    if (side === 'SELL') {
      const exitKind = pl?.roundtrip?.exitKind;
      const icon = exitKindShort(exitKind);
      const rtp = pl?.roundtrip?.realizedPnlUsdtEstimate;
      let pnlStr = '';
      if (rtp != null && Number.isFinite(rtp)) {
        const proceeds = qq;
        const cost = proceeds - rtp;
        const pct = cost > 0 ? (rtp / cost) * 100 : NaN;
        const sign = rtp >= 0 ? '+' : '';
        pnlStr = ` ${sign}${fmtStatsNumber(rtp, 2, 2)} ${qa}`;
        if (Number.isFinite(pct)) {
          pnlStr += ` / ${sign}${fmtStatsNumber(pct, 2, 2)}%`;
        }
      }
      if (exitKind === 'take_profit_partial') {
        return `${icon} Частично продал ${fmtStatsQtyBase(bq)} ${ba} @ ${fmtStatsNumber(px, 2, 2)}${pnlStr} · SL в БУ`;
      }
      return `${icon} Продал ${fmtStatsQtyBase(bq)} ${ba} @ ${fmtStatsNumber(px, 2, 2)}${pnlStr}`;
    }
    return `✅ Исполнено · ${side ?? '—'}`;
  }

  private async resolveNotifyChatId(): Promise<string | null> {
    const fromEnv = this.config.get<string>('telegramAlertChatId');
    if (fromEnv?.trim()) return fromEnv.trim();
    try {
      const st = await this.getState();
      return st.notifyChatId?.trim() || null;
    } catch {
      return null;
    }
  }

  private async notifyCircuitBlocked(_circuit: AutotradeCircuitBlocked) {
    void _circuit;
    const chatId = await this.resolveNotifyChatId();
    if (!chatId) return;
    await this.sendTelegram(chatId, '⏸️ Пауза · просадка эквити ниже лимита');
  }

  private async notifyLossStreakPause(n: number, cooldownMs: number) {
    const chatId = await this.resolveNotifyChatId();
    if (!chatId) return;
    const mins = Math.round(cooldownMs / 60_000);
    await this.sendTelegram(chatId, `⏸️ Пауза ${mins}м · ${n} убытков подряд`, {
      keyboard: [[{ text: BTN_STATS }], [{ text: BTN_AUTO_ON }]],
      resize_keyboard: true,
      is_persistent: true,
    });
  }

  private async sendTelegram(
    chatId: string,
    text: string,
    replyMarkup?: {
      keyboard: Array<Array<{ text: string }>>;
      resize_keyboard?: boolean;
      is_persistent?: boolean;
    },
  ) {
    const token = this.config.get<string>('telegramBotToken');
    if (!token) return;
    try {
      await axios.post(
        `https://api.telegram.org/bot${token}/sendMessage`,
        {
          chat_id: chatId,
          text,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        },
        { timeout: 15_000 },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`telegram send: ${msg}`);
    }
  }
}
