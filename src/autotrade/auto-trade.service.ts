import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { eq } from 'drizzle-orm';
import { DeepSeekService } from '../ai/deepseek.service';
import { AuditService } from '../audit/audit.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { botState, BotStateRow } from '../drizzle/schema';
import { fmtPrice } from '../market/price-format.util';
import { parseSpotExchangeFill } from '../order/balance-telegram.format';
import {
  SimulationService,
  SimulationTickResult,
  SpotLivePayload,
} from '../order/simulation.service';
import { SpotPositionService } from '../order/spot-position.service';
import {
  exitKindShort,
  fmtStatsNumber,
  fmtStatsQtyBase,
} from '../order/telegram-trading-report.format';
import { RedisService } from '../redis/redis.service';
import { RiskService } from '../risk/risk.service';
import { mainKeyboardLayout } from '../telegram/telegram-buttons.const';

const BOT_STATE_ID = 'default';
const AUTOTRADE_SKIP_AUDIT_MS = 600_000;

/** Причина, по которой входы запрещены при включённой автоторговле. */
export type PauseReason =
  | 'loss_streak'
  | 'daily_limit'
  | 'equity_drawdown'
  | 'equity_check_failed'
  | 'bank_not_initialized'
  | 'outside_trading_window'
  | 'btc_regime';

/**
 * Kill-switch: причина жёсткой блокировки (BotState.blockedReason). Не снимается
 * сама — только ручное включение (с повторным вводом банка).
 */
export type BlockReason =
  | 'equity_drawdown'
  | 'unreconciled_fill'
  | 'ai_deposit_exhausted';

function parseBlockReason(raw: string | null | undefined): BlockReason | null {
  return raw === 'equity_drawdown' ||
    raw === 'unreconciled_fill' ||
    raw === 'ai_deposit_exhausted'
    ? raw
    : null;
}

export interface AutoTradeRuntimeStatus {
  state: 'ON' | 'PAUSED' | 'OFF' | 'BLOCKED';
  reason: PauseReason | null;
  /** Заполнено только для state='BLOCKED'. */
  blockReason: BlockReason | null;
  /** Когда пауза снимется сама (loss_streak, окно). null — неизвестно. */
  until: Date | null;
  /** Можно ли снять паузу кнопкой «Возобновить». */
  resumable: boolean;
}

interface EntryGate {
  /** Разрешены ли НОВЫЕ входы. Сопровождение позиции идёт всегда. */
  allowEntries: boolean;
  reason: PauseReason | null;
  until: Date | null;
}

const MSK_TZ = 'Europe/Moscow';

function fmtMsk(d: Date): string {
  return d.toLocaleTimeString('ru-RU', {
    timeZone: MSK_TZ,
    hour: '2-digit',
    minute: '2-digit',
  });
}

@Injectable()
export class AutoTradeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutoTradeService.name);
  private intervalRef: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private lastScheduleSkipAuditAt = 0;
  private lastDailyLimitAuditAt = 0;
  private lastCircuitAuditAt = 0;
  /** Ключ последнего отправленного статуса — чтобы не слать одно и то же каждый тик. */
  private lastStatusNotifyKey = '';
  /** Алерт по подряд идущим отказам DeepSeek уже отправлен для текущей серии. */
  private aiFailureAlertSent = false;
  /** K1 watchdog: момент завершения последнего тика (in-memory heartbeat). */
  private lastTickCompletedAt = Date.now();
  /** K1 watchdog: отдельный интервал-сторож живости тик-цикла. */
  private watchdogRef: ReturnType<typeof setInterval> | null = null;
  /** K3 (1.6): интервал быстрого сопровождения открытой позиции между полными тиками. */
  private fastIntervalRef: ReturnType<typeof setInterval> | null = null;
  /** Алерт «позиция без контроля» по текущему эпизоду залипания уже отправлен. */
  private watchdogAlertSent = false;
  /**
   * K4 хистерезис: подтверждённое (латченное) состояние BTC-режима — то, что
   * реально влияет на allowEntries. Меняется только после N подряд одинаковых
   * сырых чтений (см. applyBtcRegimeHysteresis), а не на каждый тик.
   */
  private btcRegimeLatchedRiskOff = false;
  /** Направление, которое сейчас набирает подряд идущие подтверждения (или null). */
  private btcRegimeCandidate: boolean | null = null;
  /** Сколько раз подряд сырое значение совпало с btcRegimeCandidate. */
  private btcRegimeCandidateStreak = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly simulation: SimulationService,
    private readonly audit: AuditService,
    private readonly risk: RiskService,
    private readonly ai: DeepSeekService,
    private readonly redis: RedisService,
    private readonly positions: SpotPositionService,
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
      `Auto-trade tick каждые ${ms} ms · ${this.config.get<string>('mexc.spotBaseUrl') ?? 'https://api.mexc.com'}`,
    );
    // K1 watchdog: отдельный интервал (чаще тика) детектит залипший тик-цикл
    // независимо от него — даже если сам tick() завис в await.
    if (this.config.get<boolean>('autoTrade.watchdogEnabled') ?? true) {
      const watchdogMs = Math.min(60_000, ms);
      this.watchdogRef = setInterval(() => void this.runWatchdog(), watchdogMs);
      this.logger.log(`Auto-trade watchdog каждые ${watchdogMs} ms`);
    }
    // 1.6 (K3): быстрое сопровождение открытой позиции между полными тиками —
    // сокращает окно слепоты по SL/emergency/трейлу. Пропускаем скан/входы.
    const manageMs = this.config.get<number>('autoTrade.manageIntervalMs') ?? 0;
    if (manageMs > 0 && manageMs < ms) {
      this.fastIntervalRef = setInterval(() => void this.fastTick(), manageMs);
      this.logger.log(`Auto-trade fast-manage каждые ${manageMs} ms`);
    }
  }

  onModuleDestroy() {
    if (this.intervalRef) {
      clearInterval(this.intervalRef);
      this.intervalRef = null;
    }
    if (this.watchdogRef) {
      clearInterval(this.watchdogRef);
      this.watchdogRef = null;
    }
    if (this.fastIntervalRef) {
      clearInterval(this.fastIntervalRef);
      this.fastIntervalRef = null;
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
        // Включение вручную снимает авто-паузу и kill-switch: это единственный
        // способ разблокировки, и он проходит через повторный ввод банка.
        ...(enabled
          ? {
              lossStreakPauseUntilAt: null,
              lossStreakAckFingerprint: null,
              blockedReason: null,
              blockedAt: null,
            }
          : {}),
        ...(notifyChatId != null ? { notifyChatId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(botState.id, BOT_STATE_ID));
    await this.notifyStateChange(await this.getRuntimeStatus());
  }

  /**
   * Снять авто-паузу после серии убытков, не трогая флаг автоторговли.
   * Fingerprint серии НЕ обнуляем, а подтверждаем текущим значением — иначе
   * ближайший тик видит ту же (ещё не сменившуюся) серию как новую и
   * немедленно ставит паузу заново, отменяя ручное возобновление.
   */
  async resumeFromPause() {
    const { fingerprint } = await this.risk.getConsecutiveLossStreakInfo();
    await this.drizzle.db
      .update(botState)
      .set({
        lossStreakPauseUntilAt: null,
        lossStreakAckFingerprint: fingerprint || null,
        updatedAt: new Date(),
      })
      .where(eq(botState.id, BOT_STATE_ID));
    await this.notifyStateChange(await this.getRuntimeStatus());
  }

  /** Единый источник правды о состоянии бота: его читают и меню, и уведомления. */
  async getRuntimeStatus(): Promise<AutoTradeRuntimeStatus> {
    const st = await this.getState();
    if (!st.autoTradeEnabled) {
      return {
        state: 'OFF',
        reason: null,
        blockReason: null,
        until: null,
        resumable: false,
      };
    }
    const gate = await this.evaluateEntryGate(st, new Date());
    return this.statusFromGate(st, gate);
  }

  private statusFromGate(
    st: BotStateRow,
    gate: EntryGate,
  ): AutoTradeRuntimeStatus {
    if (!st.autoTradeEnabled) {
      return {
        state: 'OFF',
        reason: null,
        blockReason: null,
        until: null,
        resumable: false,
      };
    }
    const blockReason = parseBlockReason(st.blockedReason);
    if (blockReason) {
      return {
        state: 'BLOCKED',
        reason: null,
        blockReason,
        until: null,
        resumable: false,
      };
    }
    if (gate.allowEntries) {
      return {
        state: 'ON',
        reason: null,
        blockReason: null,
        until: null,
        resumable: false,
      };
    }
    return {
      state: 'PAUSED',
      reason: gate.reason,
      blockReason: null,
      until: gate.until,
      // Дневной лимит, просадка и окно снимаются сами — кнопкой их не обойти.
      resumable: gate.reason === 'loss_streak',
    };
  }

  /**
   * Разрешены ли НОВЫЕ входы. Открытая позиция сопровождается (SL/TP/трейлинг)
   * в любом случае — за это отвечает SimulationService, а не этот gate.
   * Порядок проверок — от дешёвых к дорогим: окно и пауза читаются из состояния,
   * дневные лимиты идут в БД, circuit breaker дёргает MEXC API.
   */
  private async evaluateEntryGate(
    st: BotStateRow,
    now: Date,
    precomputedCircuit?: Awaited<
      ReturnType<RiskService['checkAutotradeCircuitBreakers']>
    >,
  ): Promise<EntryGate> {
    // Kill-switch: жёсткая блокировка перекрывает всё и не снимается сама.
    if (parseBlockReason(st.blockedReason)) {
      return { allowEntries: false, reason: null, until: null };
    }

    const pauseUntil = st.lossStreakPauseUntilAt;
    if (pauseUntil && pauseUntil.getTime() > now.getTime()) {
      return {
        allowEntries: false,
        reason: 'loss_streak',
        until: pauseUntil,
      };
    }

    if (!this.risk.isWithinAutotradeTradingSchedule(now)) {
      return {
        allowEntries: false,
        reason: 'outside_trading_window',
        until: this.risk.nextTradingWindowOpenAt(now),
      };
    }

    // Без введённого банка защита от просадки не работает — входы запрещены
    // (fail-closed), пока банк не введён через «▶️ Включить автоторговлю».
    if (!(await this.risk.isBankInitialized())) {
      return {
        allowEntries: false,
        reason: 'bank_not_initialized',
        until: null,
      };
    }

    const daily = await this.risk.checkAutotradeDailyLimits(now);
    if (!daily.ok) {
      return {
        allowEntries: false,
        reason: 'daily_limit',
        until: endOfUtcDay(now),
      };
    }

    const circuit =
      precomputedCircuit ?? (await this.risk.checkAutotradeCircuitBreakers());
    if (!circuit.ok) {
      return {
        allowEntries: false,
        reason:
          circuit.reason === 'equity_check_failed'
            ? 'equity_check_failed'
            : 'equity_drawdown',
        until: null,
      };
    }

    // K4: механический BTC-режим-гейт. Слабый BTC → альты валятся все; закрываем
    // только НОВЫЕ входы (сопровождение позиции продолжается). Fail-open внутри.
    const btc = await this.simulation.isBtcRiskOff();
    if (this.applyBtcRegimeHysteresis(btc.riskOff)) {
      return { allowEntries: false, reason: 'btc_regime', until: null };
    }

    return { allowEntries: true, reason: null, until: null };
  }

  /**
   * K4 хистерезис: сырой risk-off от evaluateBtcRegime считается от последней,
   * ещё не закрытой 4h-свечи — если цена BTC болтается у EMA50(4h), сырое значение
   * флип-флопит каждый тик и спамит паузу/резюме в Telegram. Латч меняется только
   * после N (BTC_REGIME_HYSTERESIS_TICKS) подряд одинаковых сырых чтений.
   */
  private applyBtcRegimeHysteresis(rawRiskOff: boolean): boolean {
    if (rawRiskOff === this.btcRegimeLatchedRiskOff) {
      this.btcRegimeCandidate = null;
      this.btcRegimeCandidateStreak = 0;
      return this.btcRegimeLatchedRiskOff;
    }
    if (this.btcRegimeCandidate === rawRiskOff) {
      this.btcRegimeCandidateStreak += 1;
    } else {
      this.btcRegimeCandidate = rawRiskOff;
      this.btcRegimeCandidateStreak = 1;
    }
    const threshold = Math.max(
      1,
      Math.round(
        this.config.get<number>('strategy.btcRegimeHysteresisTicks') ?? 2,
      ),
    );
    if (this.btcRegimeCandidateStreak >= threshold) {
      this.btcRegimeLatchedRiskOff = rawRiskOff;
      this.btcRegimeCandidate = null;
      this.btcRegimeCandidateStreak = 0;
    }
    return this.btcRegimeLatchedRiskOff;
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
      // K1 heartbeat: тик завершился (даже ранним return) → цикл жив.
      this.lastTickCompletedAt = Date.now();
      void this.persistHeartbeat();
    }
  }

  /**
   * K1: heartbeat в Redis (если доступен) — для внешней наблюдаемости и переживания
   * рестарта. In-process watchdog опирается на in-memory lastTickCompletedAt, так что
   * отсутствие Redis его не ломает.
   */
  private async persistHeartbeat(): Promise<void> {
    try {
      const intervalMs =
        this.config.get<number>('autoTrade.intervalMs') ?? 180_000;
      await this.redis.setJson(
        'autotrade:heartbeat',
        { at: this.lastTickCompletedAt },
        Math.max(60, Math.ceil((intervalMs * 3) / 1000)),
      );
    } catch {
      // Redis опционален/недоступен — heartbeat в памяти достаточно для watchdog.
    }
  }

  /**
   * K1 watchdog: тик-цикл не завершался дольше N интервалов при ОТКРЫТОЙ позиции →
   * Telegram-алерт «позиция без контроля» (SL/TP/трейлинг не обновляются). Один
   * алерт на эпизод; сбрасывается, когда цикл снова живой. Никогда не бросает.
   */
  private async runWatchdog(): Promise<void> {
    try {
      const intervalMs =
        this.config.get<number>('autoTrade.intervalMs') ?? 180_000;
      const staleIntervals =
        this.config.get<number>('autoTrade.watchdogStaleIntervals') ?? 2;
      const staleMs = intervalMs * Math.max(1, staleIntervals);
      const sinceTick = Date.now() - this.lastTickCompletedAt;
      if (sinceTick <= staleMs) {
        // Цикл жив — снимаем флаг, чтобы следующий эпизод снова смог алертить.
        this.watchdogAlertSent = false;
        return;
      }
      // Тик залип. Алертим при ЛЮБОМ числе открытых позиций (деньги под риском).
      let openSymbols: string[] = [];
      try {
        openSymbols = (await this.positions.listAll()).map((p) => p.symbol);
      } catch {
        // Не удалось прочитать состояние — без подтверждённой позиции не спамим.
        return;
      }
      if (openSymbols.length === 0 || this.watchdogAlertSent) return;
      this.watchdogAlertSent = true;
      const mins = Math.round(sinceTick / 60_000);
      await this.audit.log('warn', 'autotrade_watchdog_stalled', {
        sinceTickMs: sinceTick,
        staleMs,
        symbols: openSymbols,
      });
      const chatId = await this.resolveNotifyChatId();
      if (chatId) {
        await this.sendTelegram(
          chatId,
          `🚨 Watchdog: тик автоторговли не завершался ~${mins} мин при ОТКРЫТЫХ ` +
            `позициях (${openSymbols.join(', ')}) — SL/TP/трейлинг НЕ обновляются. ` +
            'Проверьте процесс и логи бота.',
        );
      }
    } catch (e) {
      this.logger.warn(
        `watchdog: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * K3 (1.6): быстрый тик — только сопровождение ОТКРЫТОЙ позиции. Делит мьютекс
   * `inFlight` с полным тиком, чтобы управление и скан не выполнялись одновременно
   * (оба мутируют BotState); идемпотентность интентов страхует от двойной продажи.
   */
  private async fastTick() {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      await this.runFastTick();
    } finally {
      this.inFlight = false;
      this.lastTickCompletedAt = Date.now();
      void this.persistHeartbeat();
    }
  }

  private async runFastTick() {
    let st: BotStateRow;
    try {
      st = await this.getState();
    } catch (e) {
      this.logger.warn(`BotState (fast): ${e}`);
      return;
    }
    if (!st.autoTradeEnabled) return;
    // Нечего сопровождать — быстрый тик простаивает (скан/входы только на полном).
    if (Number(st.spotTrackedBtc ?? 0) <= 0) return;

    const maxNotional =
      this.config.get<number>('strategy.maxNotionalUsdt') ?? 0;
    try {
      const res = await this.simulation.runPairSimulation({
        notionalCap: maxNotional,
        allowEntries: false,
        managementOnly: true,
      });
      if (!res.ok || !res.orderCreated || !res.order) return;
      const chatId = await this.resolveNotifyChatId();
      if (!chatId) return;
      const text = this.buildTradeNotification(res);
      await this.sendTelegram(chatId, text, await this.currentReplyMarkup());
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`autotrade fast tick: ${msg}`);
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
    st = await this.applyLossStreakGuard(st);

    const killSwitch = await this.applyKillSwitchGuard(st);
    st = killSwitch.st;

    // Депозит ИИ исчерпан → жёсткая блокировка входов (позиция сопровождается).
    st = await this.applyAiDepositGuard(st);

    const gate = await this.evaluateEntryGate(
      st,
      now,
      killSwitch.circuit ?? undefined,
    );
    this.auditGate(gate, now);
    await this.notifyStateChange(this.statusFromGate(st, gate));
    await this.checkAiHealth();

    // 0 = аварийный потолок выключен: размер задаёт доля эквити и риск-модель.
    const maxNotional =
      this.config.get<number>('strategy.maxNotionalUsdt') ?? 0;

    try {
      // Тик выполняется всегда: при allowEntries=false симуляция только ведёт
      // открытую позицию (SL/TP/трейлинг) и не открывает новых.
      const res = await this.simulation.runPairSimulation({
        notionalCap: maxNotional,
        allowEntries: gate.allowEntries,
      });
      if (!res.ok || !res.orderCreated || !res.order) return;
      const chatId = await this.resolveNotifyChatId();
      if (!chatId) return;
      const text = this.buildTradeNotification(res);
      await this.sendTelegram(chatId, text, await this.currentReplyMarkup());
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`autotrade tick: ${msg}`);
    }
  }

  /**
   * Kill-switch по просадке банка: эквити ниже порога → жёсткая блокировка
   * новых входов до ручного включения + алерт в Telegram с цифрами.
   * Автоторговля НЕ выключается: тик продолжает сопровождать открытую
   * позицию (SL/TP/трейлинг), иначе убыток только вырастет.
   * Возвращает результат проверки circuit breaker'а, чтобы не дёргать API дважды.
   */
  private async applyKillSwitchGuard(st: BotStateRow): Promise<{
    st: BotStateRow;
    circuit: Awaited<
      ReturnType<RiskService['checkAutotradeCircuitBreakers']>
    > | null;
  }> {
    if (st.blockedReason != null) return { st, circuit: null };

    const circuit = await this.risk.checkAutotradeCircuitBreakers();
    if (circuit.ok || circuit.reason !== 'equity_drawdown_vs_baseline') {
      return { st, circuit };
    }

    const now = new Date();
    await this.drizzle.db
      .update(botState)
      .set({ blockedReason: 'equity_drawdown', blockedAt: now, updatedAt: now })
      .where(eq(botState.id, BOT_STATE_ID));

    const d = circuit.details;
    await this.audit.log('warn', 'autotrade_blocked_kill_switch', {
      reason: 'equity_drawdown',
      baselineUsdt: d?.baselineUsdt ?? null,
      equityUsdt: d?.equityUsdt ?? null,
      floorUsdt: d?.floorUsdt ?? null,
      maxDrawdownPercent: d?.maxDrawdownPercent ?? null,
    });

    const chatId = await this.resolveNotifyChatId();
    if (chatId) {
      const numbers = d
        ? `\nБанк: ${d.baselineUsdt.toFixed(2)} USDT · Эквити: ${d.equityUsdt.toFixed(2)} USDT · Порог: ${d.floorUsdt.toFixed(2)} USDT (−${d.maxDrawdownPercent}%).`
        : '';
      await this.sendTelegram(
        chatId,
        '🛑 БОТ ЗАБЛОКИРОВАН: просадка банка превысила лимит.' +
          numbers +
          '\nНовые входы запрещены. Открытая позиция сопровождается до выхода по SL/TP.' +
          '\nРазблокировка — только вручную: «▶️ Включить автоторговлю» (с повторным вводом банка).',
        await this.currentReplyMarkup(),
      );
    }

    return { st: await this.getState(), circuit };
  }

  /**
   * Депозит ИИ (DeepSeek) исчерпан → kill-switch: жёсткая блокировка НОВЫХ входов
   * (открытая позиция продолжает сопровождаться) + Telegram-алерт. Снимается только
   * ручным включением автоторговли. Fail-open: недоступный/ошибочный баланс НЕ блокирует.
   */
  private async applyAiDepositGuard(st: BotStateRow): Promise<BotStateRow> {
    if (st.blockedReason != null) return st;

    const bal = await this.ai.getBalance();
    if (!bal || !bal.ok || !bal.exhausted) return st;

    const now = new Date();
    await this.drizzle.db
      .update(botState)
      .set({
        blockedReason: 'ai_deposit_exhausted',
        blockedAt: now,
        updatedAt: now,
      })
      .where(eq(botState.id, BOT_STATE_ID));

    await this.audit.log('warn', 'autotrade_blocked_kill_switch', {
      reason: 'ai_deposit_exhausted',
      totalBalance: bal.totalBalance,
      currency: bal.currency,
      isAvailable: bal.isAvailable,
    });

    const chatId = await this.resolveNotifyChatId();
    if (chatId) {
      await this.sendTelegram(
        chatId,
        '🛑 БОТ ЗАБЛОКИРОВАН: депозит ИИ (DeepSeek) исчерпан.' +
          `\nОстаток: ${bal.totalBalance.toFixed(2)} ${bal.currency}.` +
          '\nНовые входы запрещены. Открытая позиция сопровождается до выхода по SL/TP.' +
          '\nРазблокировка — пополните баланс DeepSeek и нажмите «▶️ Включить автоторговлю».',
        await this.currentReplyMarkup(),
      );
    }

    return await this.getState();
  }

  /**
   * Серия убыточных SELL подряд → пауза на lossStreakCooldownMs. Fingerprint не даёт
   * ставить паузу повторно на ту же серию. Возвращает актуальное состояние.
   */
  private async applyLossStreakGuard(st: BotStateRow): Promise<BotStateRow> {
    const pauseUntil = st.lossStreakPauseUntilAt;
    if (pauseUntil && pauseUntil.getTime() > Date.now()) return st;

    const { active: lossStreak, fingerprint } =
      await this.risk.getConsecutiveLossStreakInfo();
    const ackFp = st.lossStreakAckFingerprint ?? '';

    if (lossStreak && fingerprint !== ackFp) {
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
      return this.getState();
    }

    if (
      !lossStreak &&
      (st.lossStreakAckFingerprint != null || st.lossStreakPauseUntilAt != null)
    ) {
      await this.drizzle.db
        .update(botState)
        .set({
          lossStreakAckFingerprint: null,
          lossStreakPauseUntilAt: null,
          updatedAt: new Date(),
        })
        .where(eq(botState.id, BOT_STATE_ID));
      return this.getState();
    }

    return st;
  }

  private auditGate(gate: EntryGate, now: Date) {
    if (gate.allowEntries) return;
    const key =
      gate.reason === 'outside_trading_window'
        ? 'lastScheduleSkipAuditAt'
        : gate.reason === 'equity_drawdown' ||
            gate.reason === 'equity_check_failed' ||
            gate.reason === 'btc_regime' ||
            gate.reason == null
          ? 'lastCircuitAuditAt'
          : 'lastDailyLimitAuditAt';
    this.maybeAudit(key, () =>
      this.audit.log('info', 'autotrade_entries_blocked', {
        reason: gate.reason,
        until: gate.until?.toISOString() ?? null,
        utc: now.toISOString(),
      }),
    );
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
    const testnetPrefix = res.isTestnet ? '⚠️ TESTNET\n' : '';

    if (o.status === 'FAILED') {
      return `${testnetPrefix}⚠️ ${pl?.error ?? 'ошибка'}`;
    }
    if (o.status === 'UNRECONCILED') {
      return (
        `${testnetPrefix}🛑 Ордер отправлен, но исполнение НЕ подтверждено биржей.\n` +
        'Бот заблокирован и досверяет ордер автоматически. Проверьте баланс на MEXC.'
      );
    }

    const ex = pl?.exchangeResponse ?? {};
    const { baseQty, quoteQty } = parseSpotExchangeFill(ex);
    const side = pl?.spot?.side;
    const ba = pl?.spot?.baseAsset ?? 'SOL';
    const bq = Number(baseQty);
    const qq = Number(quoteQty);
    const px = bq > 0 ? qq / bq : NaN;

    if (side === 'BUY') {
      return `${testnetPrefix}🟢 Купил ${fmtStatsQtyBase(bq)} ${ba} @ ${fmtPrice(px)} (−${fmtStatsNumber(qq, 2, 2)}$)`;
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
        pnlStr = ` ${sign}${fmtStatsNumber(rtp, 2, 2)}$`;
        if (Number.isFinite(pct)) {
          pnlStr += ` / ${sign}${fmtStatsNumber(pct, 2, 2)}%`;
        }
      }
      if (exitKind === 'take_profit_partial') {
        return `${testnetPrefix}${icon} Частично продал ${fmtStatsQtyBase(bq)} ${ba} @ ${fmtPrice(px)}${pnlStr} · SL в БУ`;
      }
      return `${testnetPrefix}${icon} Продал ${fmtStatsQtyBase(bq)} ${ba} @ ${fmtPrice(px)}${pnlStr}`;
    }
    return `${testnetPrefix}✅ Исполнено · ${side ?? '—'}`;
  }

  /**
   * Вход через ИИ блокируется fail-closed при каждом отказе DeepSeek — это
   * работает штатно, но серия отказов подряд (парсинг/429/таймаут) означает,
   * что фильтр реально не работает, а причина не устраняется сама. Алерт шлём
   * один раз на серию: сбрасывается, когда ИИ снова ответил (consecutiveFailures=0).
   */
  private async checkAiHealth(): Promise<void> {
    if (!this.ai.isConfigured()) return;
    const status = await this.ai.getRuntimeStatus(false);
    const threshold =
      this.config.get<number>('ai.deepseek.consecutiveFailureAlertThreshold') ??
      3;
    if (status.consecutiveFailures === 0) {
      this.aiFailureAlertSent = false;
      return;
    }
    if (status.consecutiveFailures < threshold || this.aiFailureAlertSent) {
      return;
    }
    this.aiFailureAlertSent = true;
    await this.audit.log('warn', 'ai_consecutive_failures', {
      consecutiveFailures: status.consecutiveFailures,
      reason: status.lastError?.reason,
    });
    const chatId = await this.resolveNotifyChatId();
    if (!chatId) return;
    await this.sendTelegram(
      chatId,
      `⚠️ DeepSeek: ${status.consecutiveFailures} отказов подряд (${status.lastError?.reason ?? 'unknown'}). ` +
        'Входы блокируются (fail-closed), сопровождение открытых позиций продолжается.',
    );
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

  /**
   * Одно сообщение на КАЖДЫЙ переход статуса (в TELEGRAM_ALERT_CHAT_ID, иначе в чат
   * из BotState). Dedupe по ключу: на паузе тик идёт каждые 3 минуты, повторять
   * одно и то же не нужно.
   */
  private async notifyStateChange(status: AutoTradeRuntimeStatus) {
    const key = `${status.state}:${status.reason ?? ''}:${status.blockReason ?? ''}`;
    if (key === this.lastStatusNotifyKey) return;
    this.lastStatusNotifyKey = key;

    const chatId = await this.resolveNotifyChatId();
    if (!chatId) return;
    await this.sendTelegram(
      chatId,
      statusMessage(status),
      replyMarkupFor(status),
    );
  }

  private async currentReplyMarkup() {
    return replyMarkupFor(await this.getRuntimeStatus());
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

/** Конец текущих UTC-суток: дневные лимиты обнуляются именно в полночь UTC. */
function endOfUtcDay(d: Date): Date {
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1),
  );
}

/** Человеческое описание статуса: одно место на все причины остановки. */
export function statusMessage(status: AutoTradeRuntimeStatus): string {
  if (status.state === 'OFF') return '⏹ Автоторговля выключена';
  if (status.state === 'ON') return '▶️ Автоторговля работает';
  if (status.state === 'BLOCKED') {
    const why =
      status.blockReason === 'unreconciled_fill'
        ? 'ордер отправлен, но исполнение не подтверждено — сверьте баланс на бирже'
        : status.blockReason === 'ai_deposit_exhausted'
          ? 'депозит ИИ (DeepSeek) исчерпан — пополните баланс и включите заново'
          : 'просадка банка превысила лимит';
    return `🛑 Бот заблокирован: ${why}. Открытая позиция сопровождается. Разблокировка — «▶️ Включить автоторговлю»`;
  }

  const until = status.until != null ? ` · до ${fmtMsk(status.until)} МСК` : '';
  switch (status.reason) {
    case 'loss_streak':
      return `⏸ Пауза · серия убыточных сделок${until}`;
    case 'daily_limit':
      return `⏸ Пауза · достигнут дневной лимит убытка${until}`;
    case 'equity_drawdown':
      return '⏸ Пауза · просадка эквити ниже лимита';
    case 'equity_check_failed':
      return '⚠️ Пауза · не удаётся проверить эквити (ошибки API биржи). Входы запрещены до восстановления связи';
    case 'bank_not_initialized':
      return '⏸ Входы запрещены: банк не введён — защита от просадки не работает. Нажмите «▶️ Включить автоторговлю» и укажите банк';
    case 'outside_trading_window':
      return `🌙 Вне торгового окна · новых входов нет${until}. Открытая позиция сопровождается`;
    case 'btc_regime':
      return '🐻 Пауза · слабый рынок BTC (ниже EMA50 4h с наклоном вниз или резкое падение за сутки). Новых входов нет, позиция сопровождается';
    default:
      return '⏸ Пауза';
  }
}

/** reply_markup для Bot API: та же раскладка, что и в меню TelegramService. */
function replyMarkupFor(status: AutoTradeRuntimeStatus) {
  const layout = mainKeyboardLayout({
    state: status.state,
    resumable: status.resumable,
    isAdmin: true,
  });
  return {
    keyboard: layout.map((row) => row.map((text) => ({ text }))),
    resize_keyboard: true,
    is_persistent: true,
  };
}
