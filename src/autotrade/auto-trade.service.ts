import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { eq } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { botState, BotStateRow } from '../drizzle/schema';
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
import { RiskService } from '../risk/risk.service';
import { mainKeyboardLayout } from '../telegram/telegram-buttons.const';

const BOT_STATE_ID = 'default';
const AUTOTRADE_SKIP_AUDIT_MS = 600_000;

/** Причина, по которой входы запрещены при включённой автоторговле. */
export type PauseReason =
  | 'loss_streak'
  | 'daily_limit'
  | 'equity_drawdown'
  | 'outside_trading_window';

export interface AutoTradeRuntimeStatus {
  state: 'ON' | 'PAUSED' | 'OFF';
  reason: PauseReason | null;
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

  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly simulation: SimulationService,
    private readonly audit: AuditService,
    private readonly risk: RiskService,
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
      `Auto-trade tick каждые ${ms} ms · ${this.config.get<string>('binance.spotBaseUrl') ?? 'https://api.binance.com'}`,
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
        // Включение вручную снимает авто-паузу: иначе «включил, а он всё равно стоит».
        ...(enabled
          ? { lossStreakPauseUntilAt: null, lossStreakAckFingerprint: null }
          : {}),
        ...(notifyChatId != null ? { notifyChatId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(botState.id, BOT_STATE_ID));
    await this.notifyStateChange(await this.getRuntimeStatus());
  }

  /** Снять авто-паузу после серии убытков, не трогая флаг автоторговли. */
  async resumeFromPause() {
    await this.drizzle.db
      .update(botState)
      .set({
        lossStreakPauseUntilAt: null,
        lossStreakAckFingerprint: null,
        updatedAt: new Date(),
      })
      .where(eq(botState.id, BOT_STATE_ID));
    await this.notifyStateChange(await this.getRuntimeStatus());
  }

  /** Единый источник правды о состоянии бота: его читают и меню, и уведомления. */
  async getRuntimeStatus(): Promise<AutoTradeRuntimeStatus> {
    const st = await this.getState();
    if (!st.autoTradeEnabled) {
      return { state: 'OFF', reason: null, until: null, resumable: false };
    }
    const gate = await this.evaluateEntryGate(st, new Date());
    return this.statusFromGate(st, gate);
  }

  private statusFromGate(
    st: BotStateRow,
    gate: EntryGate,
  ): AutoTradeRuntimeStatus {
    if (!st.autoTradeEnabled) {
      return { state: 'OFF', reason: null, until: null, resumable: false };
    }
    if (gate.allowEntries) {
      return { state: 'ON', reason: null, until: null, resumable: false };
    }
    return {
      state: 'PAUSED',
      reason: gate.reason,
      until: gate.until,
      // Дневной лимит, просадка и окно снимаются сами — кнопкой их не обойти.
      resumable: gate.reason === 'loss_streak',
    };
  }

  /**
   * Разрешены ли НОВЫЕ входы. Открытая позиция сопровождается (SL/TP/трейлинг)
   * в любом случае — за это отвечает SimulationService, а не этот gate.
   * Порядок проверок — от дешёвых к дорогим: окно и пауза читаются из состояния,
   * дневные лимиты идут в БД, circuit breaker дёргает Binance API.
   */
  private async evaluateEntryGate(
    st: BotStateRow,
    now: Date,
  ): Promise<EntryGate> {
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

    const daily = await this.risk.checkAutotradeDailyLimits(now);
    if (!daily.ok) {
      return {
        allowEntries: false,
        reason: 'daily_limit',
        until: endOfUtcDay(now),
      };
    }

    const circuit = await this.risk.checkAutotradeCircuitBreakers();
    if (!circuit.ok) {
      return { allowEntries: false, reason: 'equity_drawdown', until: null };
    }

    return { allowEntries: true, reason: null, until: null };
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
    st = await this.applyLossStreakGuard(st);

    const gate = await this.evaluateEntryGate(st, now);
    this.auditGate(gate, now);
    await this.notifyStateChange(this.statusFromGate(st, gate));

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
        : gate.reason === 'equity_drawdown'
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

    const ex = pl?.exchangeResponse ?? {};
    const { baseQty, quoteQty } = parseSpotExchangeFill(ex);
    const side = pl?.spot?.side;
    const ba = pl?.spot?.baseAsset ?? 'SOL';
    const bq = Number(baseQty);
    const qq = Number(quoteQty);
    const px = bq > 0 ? qq / bq : NaN;

    if (side === 'BUY') {
      return `${testnetPrefix}🟢 Купил ${fmtStatsQtyBase(bq)} ${ba} @ ${fmtStatsNumber(px, 2, 2)} (−${fmtStatsNumber(qq, 2, 2)}$)`;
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
        return `${testnetPrefix}${icon} Частично продал ${fmtStatsQtyBase(bq)} ${ba} @ ${fmtStatsNumber(px, 2, 2)}${pnlStr} · SL в БУ`;
      }
      return `${testnetPrefix}${icon} Продал ${fmtStatsQtyBase(bq)} ${ba} @ ${fmtStatsNumber(px, 2, 2)}${pnlStr}`;
    }
    return `${testnetPrefix}✅ Исполнено · ${side ?? '—'}`;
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
    const key = `${status.state}:${status.reason ?? ''}`;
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

  const until = status.until != null ? ` · до ${fmtMsk(status.until)} МСК` : '';
  switch (status.reason) {
    case 'loss_streak':
      return `⏸ Пауза · серия убыточных сделок${until}`;
    case 'daily_limit':
      return `⏸ Пауза · достигнут дневной лимит${until}`;
    case 'equity_drawdown':
      return '⏸ Пауза · просадка эквити ниже лимита. Возобновится сама, когда эквити восстановится';
    case 'outside_trading_window':
      return `🌙 Вне торгового окна · новых входов нет${until}. Открытая позиция сопровождается`;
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
