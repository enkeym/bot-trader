import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, count, desc, gte, lt, like } from 'drizzle-orm';
import {
  isWithinTradingScheduleMsk,
  isWithinTradingScheduleUtc,
  nextWindowOpenMsk,
  parseTradingDaysUtc,
  parseTradingWindowUtc,
  TradingWindowUtc,
} from '../config/trading-schedule.util';
import { MexcSpotService } from '../mexc/mexc-spot.service';
import { CapitalService } from '../capital/capital.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { BotStateRow, orderIntent } from '../drizzle/schema';
import {
  clampRiskPercent,
  RiskLadder,
  riskSizingDenominatorPercent,
} from './risk-sizing.util';

export type AutotradeCircuitReason =
  | 'equity_drawdown_vs_baseline'
  | 'equity_check_failed';

export interface AutotradeCircuitBlocked {
  ok: false;
  reason: AutotradeCircuitReason;
  /** Цифры срабатывания для алерта: заполнены для equity_drawdown_vs_baseline. */
  details?: {
    baselineUsdt: number;
    equityUsdt: number;
    floorUsdt: number;
    maxDrawdownPercent: number;
  };
}

/** Сколько подряд неудачных проверок эквити терпим, прежде чем закрыть входы. */
const EQUITY_CHECK_MAX_FAILURES = 3;

type SpotPayloadForLoss = {
  roundtrip?: {
    realizedPnlUsdtEstimate?: number | null;
    /** Остаток базы после SELL: <= 1e-12 (или отсутствует у legacy) = полное закрытие. */
    trackedBtcAfter?: number | null;
  };
};

/**
 * P3-2: серию/последнюю сделку считаем только по продажам, ПОЛНОСТЬЮ закрывшим
 * позицию. Прибыльный частичный TP1 (trackedBtcAfter > 0) не должен рвать
 * loss-streak и не считается «последней сделкой». Legacy-строки без поля
 * трактуем как полное закрытие (они предшествуют частичным TP).
 */
function isFullClosePayload(payload: SpotPayloadForLoss | null): boolean {
  const after = payload?.roundtrip?.trackedBtcAfter;
  return after == null || after <= 1e-12;
}

function utcDayBounds(d: Date): { start: Date; end: Date } {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  const start = new Date(Date.UTC(y, m, day, 0, 0, 0, 0));
  const end = new Date(Date.UTC(y, m, day + 1, 0, 0, 0, 0));
  return { start, end };
}

@Injectable()
export class RiskService {
  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    // Адаптер биржи MEXC (историческое имя поля сохранено ради минимального диффа).
    private readonly binanceSpot: MexcSpotService,
    private readonly capital: CapitalService,
  ) {}

  get maxNotionalUsdt(): number {
    return this.config.get<number>('strategy.maxNotionalUsdt') ?? 20;
  }

  get dailyMaxLossUsdt(): number {
    return this.config.get<number>('strategy.dailyMaxLossUsdt') ?? 0;
  }

  /** Основной дневной стоп: % от введённого банка. 0 = выкл. */
  get dailyMaxLossPercent(): number {
    return this.config.get<number>('strategy.dailyMaxLossPercent') ?? 5;
  }

  /** Банк введён? Без него защита от просадки не работает — входы запрещаем. */
  async isBankInitialized(): Promise<boolean> {
    return this.capital.isBankInitialized();
  }

  get maxDailySpotTrades(): number {
    return this.config.get<number>('strategy.maxDailySpotTrades') ?? 0;
  }

  get minOrderNotionalUsdt(): number {
    return this.config.get<number>('strategy.minOrderNotionalUsdt') ?? 10;
  }

  /**
   * Минимальный банк, при котором вход вообще возможен: notional ордера
   * ограничен и снизу (MIN_ORDER_NOTIONAL_USDT), и сверху (доля эквити), поэтому
   * ниже этого банка каждый тик будет упираться в notional_below_min (§4.1).
   */
  get minWorkingBankUsdt(): number {
    const equityPct =
      this.config.get<number>('strategy.maxNotionalEquityPercent') ?? 25;
    if (!(equityPct > 0)) return 0;
    return this.minOrderNotionalUsdt / (equityPct / 100);
  }

  /** Границы и множители anti-martingale-лестницы риска. */
  get riskLadder(): RiskLadder {
    return {
      base: this.config.get<number>('strategy.riskBasePercent') ?? 1,
      min: this.config.get<number>('strategy.riskMinPercent') ?? 0.5,
      max: this.config.get<number>('strategy.riskMaxPercent') ?? 2,
      winMult: this.config.get<number>('strategy.riskWinMult') ?? 1.25,
      lossMult: this.config.get<number>('strategy.riskLossMult') ?? 0.5,
    };
  }

  /** Риск текущей сделки: из BotState, иначе база. Всегда в границах лестницы. */
  getCurrentRiskPercent(st: BotStateRow | null): number {
    const ladder = this.riskLadder;
    const stored =
      st?.currentRiskPercent != null ? Number(st.currentRiskPercent) : NaN;
    return clampRiskPercent(stored, ladder);
  }

  /**
   * Потолок одной сделки. Основной ограничитель — доля эквити (растёт вместе с
   * банком); абсолютные лимиты применяются, только если заданы (> 0).
   */
  notionalCapForEquity(equityUsdt: number): number {
    if (!(equityUsdt > 0) || !Number.isFinite(equityUsdt)) return 0;
    const pct =
      this.config.get<number>('strategy.maxNotionalEquityPercent') ?? 25;
    const caps = [
      pct > 0 ? (equityUsdt * pct) / 100 : Infinity,
      this.maxNotionalUsdt > 0 ? this.maxNotionalUsdt : Infinity,
    ];
    const cap = Math.min(...caps);
    return Number.isFinite(cap) ? cap : equityUsdt;
  }

  /**
   * Объём сделки по риску: risk% эквити делим на ширину стопа, но не выше
   * потолка `notionalCapForEquity` (доля эквити, обычно 25%).
   *
   * На малом банке эта модель вырождается (§4.2): при SL≈1% и risk=1%
   * `raw = riskUsdt / (slPercent/100)` равен эквити и всегда упирается в
   * потолок 25% эквити. Фактический риск на сделку тогда ≈ 25% × SL% (обычно
   * ~0.25%) вместо целевого risk%, а anti-martingale-лестница (RISK_WIN_MULT/
   * RISK_LOSS_MULT) почти не влияет на размер — разные значения лестницы дают
   * один и тот же капнутый объём. Бот на малых банках фактически торгует
   * «фиксированной долей эквити», а не «фиксированным риском». Это осознанное
   * поведение архитектуры (растущий вместе с банком потолок), а не баг —
   * задокументировано по рекомендации аудита, не фикс.
   */
  riskBasedNotional(params: {
    equityUsdt: number;
    slPercent: number;
    riskPercent: number;
    /** Комиссии круга (%), т.е. 2×taker. По умолчанию 0 (обратная совместимость). */
    roundtripFeePercent?: number;
    /** Буфер проскальзывания (%). По умолчанию 0. */
    slippageBufferPercent?: number;
  }): number {
    const { equityUsdt, slPercent, riskPercent } = params;
    if (
      !(equityUsdt > 0) ||
      !(slPercent > 0) ||
      !(riskPercent > 0) ||
      !Number.isFinite(equityUsdt) ||
      !Number.isFinite(slPercent)
    ) {
      return 0;
    }
    const riskUsdt = (equityUsdt * riskPercent) / 100;
    // P1-2: делим на полный знаменатель издержек, иначе объём завышен, а
    // реальный убыток на стопе превышает запланированный риск.
    const denomPct = riskSizingDenominatorPercent({
      slPercent,
      roundtripFeePercent: params.roundtripFeePercent ?? 0,
      slippageBufferPercent: params.slippageBufferPercent ?? 0,
    });
    const raw = riskUsdt / (denomPct / 100);
    return Math.min(raw, this.notionalCapForEquity(equityUsdt));
  }

  /** Окно задано в МСК? Тогда оно приоритетнее UTC-варианта. */
  private get usesMskSchedule(): boolean {
    const w = this.config.get<string>('autoTrade.tradingWindowMsk') ?? '';
    const d = this.config.get<string>('autoTrade.tradingDaysMsk') ?? '';
    return w.trim() !== '' || d.trim() !== '';
  }

  private getTradingWindowParsed(): TradingWindowUtc | null {
    const key = this.usesMskSchedule
      ? 'autoTrade.tradingWindowMsk'
      : 'autoTrade.tradingWindowUtc';
    return parseTradingWindowUtc(this.config.get<string>(key) ?? '');
  }

  private getTradingDaysParsed(): Set<number> | null {
    const key = this.usesMskSchedule
      ? 'autoTrade.tradingDaysMsk'
      : 'autoTrade.tradingDaysUtc';
    return parseTradingDaysUtc(this.config.get<string>(key) ?? '');
  }

  isWithinAutotradeTradingSchedule(now: Date = new Date()): boolean {
    const window = this.getTradingWindowParsed();
    const days = this.getTradingDaysParsed();
    return this.usesMskSchedule
      ? isWithinTradingScheduleMsk(now, window, days)
      : isWithinTradingScheduleUtc(now, window, days);
  }

  /** Когда окно откроется снова. null — окна нет либо оно задано в UTC. */
  nextTradingWindowOpenAt(now: Date = new Date()): Date | null {
    if (!this.usesMskSchedule) return null;
    return nextWindowOpenMsk(now, this.getTradingWindowParsed());
  }

  async checkAutotradeDailyLimits(now: Date = new Date()): Promise<
    | { ok: true }
    | {
        ok: false;
        reason:
          | 'max_daily_spot_trades'
          | 'daily_max_loss_usdt'
          | 'daily_max_loss_percent';
      }
  > {
    const maxTrades = this.maxDailySpotTrades;
    const maxLoss = this.dailyMaxLossUsdt;
    const maxLossPct = this.dailyMaxLossPercent;
    const { start, end } = utcDayBounds(now);
    const db = this.drizzle.db;

    if (maxTrades > 0) {
      const [row] = await db
        .select({ value: count() })
        .from(orderIntent)
        .where(
          and(
            like(orderIntent.provider, 'binance_spot'),
            like(orderIntent.status, 'EXECUTED'),
            gte(orderIntent.createdAt, start),
            lt(orderIntent.createdAt, end),
          ),
        );
      if ((row?.value ?? 0) >= maxTrades) {
        return { ok: false, reason: 'max_daily_spot_trades' };
      }
    }

    if (maxLoss > 0 || maxLossPct > 0) {
      const sells = await db
        .select({ payload: orderIntent.payload })
        .from(orderIntent)
        .where(
          and(
            like(orderIntent.provider, 'binance_spot'),
            like(orderIntent.status, 'EXECUTED'),
            like(orderIntent.side, '%SELL%'),
            gte(orderIntent.createdAt, start),
            lt(orderIntent.createdAt, end),
          ),
        );
      let lossSum = 0;
      // M5: сумма ВСЕГО реализованного PnL за сутки (оба знака) — чтобы
      // восстановить equity на начало UTC-суток = текущий эквити − realizedToday.
      let realizedToday = 0;
      for (const row of sells) {
        const p = row.payload as SpotPayloadForLoss | null;
        const est = p?.roundtrip?.realizedPnlUsdtEstimate;
        if (est != null && typeof est === 'number') {
          realizedToday += est;
          if (est < 0) lossSum += -est;
        }
      }
      if (maxLoss > 0 && lossSum >= maxLoss) {
        return { ok: false, reason: 'daily_max_loss_usdt' };
      }
      if (maxLossPct > 0 && lossSum > 0) {
        // M5: база лимита — equity на начало UTC-суток, а не введённый банк:
        // при просадке банка фиксированный baseline делал лимит слабее ровно
        // тогда, когда он должен ужесточаться. Fallback на baseline при сбое эквити.
        let dayStartEquity: number | null = null;
        const equityRes = await this.binanceSpot.getSpotEquityUsdt();
        if (equityRes.ok) {
          const candidate = equityRes.equityUsdt - realizedToday;
          if (candidate > 0) dayStartEquity = candidate;
        }
        if (dayStartEquity == null) {
          const baseline = await this.capital.getBaselineUsdt();
          if (baseline != null && baseline > 0) dayStartEquity = baseline;
        }
        if (dayStartEquity != null) {
          const pctFloor = (dayStartEquity * maxLossPct) / 100;
          if (lossSum >= pctFloor) {
            return { ok: false, reason: 'daily_max_loss_percent' };
          }
        }
      }
    }

    return { ok: true };
  }

  async checkAutotradeCircuitBreakers(): Promise<
    { ok: true } | AutotradeCircuitBlocked
  > {
    return this.checkEquityDrawdownVsBaseline();
  }

  async getConsecutiveLossStreakInfo(): Promise<{
    active: boolean;
    fingerprint: string;
  }> {
    const n = this.config.get<number>('strategy.maxConsecutiveLossSells') ?? 0;
    if (!(n > 0)) return { active: false, fingerprint: '' };

    // Берём окно с запасом: частичные TP1 отфильтруем, полных закрытий может
    // быть меньше, чем всего SELL-строк.
    const rows = await this.drizzle.db
      .select({ id: orderIntent.id, payload: orderIntent.payload })
      .from(orderIntent)
      .where(
        and(
          like(orderIntent.provider, 'binance_spot'),
          like(orderIntent.status, 'EXECUTED'),
          like(orderIntent.side, '%SELL%'),
        ),
      )
      .orderBy(desc(orderIntent.createdAt))
      .limit(Math.max(n * 4, 20));

    const fullCloses = rows.filter((r) =>
      isFullClosePayload(r.payload as SpotPayloadForLoss | null),
    );
    if (fullCloses.length < n) return { active: false, fingerprint: '' };

    const recent = fullCloses.slice(0, n);
    for (const row of recent) {
      const est = (row.payload as SpotPayloadForLoss | null)?.roundtrip
        ?.realizedPnlUsdtEstimate;
      if (est == null || typeof est !== 'number' || est >= 0) {
        return { active: false, fingerprint: '' };
      }
    }
    return { active: true, fingerprint: recent.map((r) => r.id).join(':') };
  }

  /** Была ли последняя закрытая (EXECUTED SELL) сделка убыточной — независимо от символа. */
  async wasLastClosedTradeLoss(): Promise<boolean> {
    // P3-2: смотрим на последнюю продажу, ПОЛНОСТЬЮ закрывшую позицию —
    // частичный TP1 (прибыльный, позиция ещё открыта) не «последняя сделка».
    const rows = await this.drizzle.db
      .select({ payload: orderIntent.payload })
      .from(orderIntent)
      .where(
        and(
          like(orderIntent.provider, 'binance_spot'),
          like(orderIntent.status, 'EXECUTED'),
          like(orderIntent.side, '%SELL%'),
        ),
      )
      .orderBy(desc(orderIntent.createdAt))
      .limit(10);

    const lastFull = rows.find((r) =>
      isFullClosePayload(r.payload as SpotPayloadForLoss | null),
    );
    const est = (lastFull?.payload as SpotPayloadForLoss | null)?.roundtrip
      ?.realizedPnlUsdtEstimate;
    return est != null && typeof est === 'number' && est < 0;
  }

  /** Счётчик подряд неудачных запросов эквити: fail-closed вместо тихого fail-open. */
  private equityCheckFailures = 0;

  private async checkEquityDrawdownVsBaseline(): Promise<
    { ok: true } | AutotradeCircuitBlocked
  > {
    const baseline = await this.capital.getBaselineUsdt();
    const maxDd =
      this.config.get<number>('autoTrade.maxEquityDrawdownPercent') ?? 0;
    if (baseline == null || baseline <= 0 || !(maxDd > 0)) {
      return { ok: true };
    }

    const equity = await this.binanceSpot.getSpotEquityUsdt();
    if (!equity.ok) {
      // Не даём торговать «вслепую»: N подряд ошибок — входы закрыты,
      // пока проверка эквити не восстановится.
      this.equityCheckFailures += 1;
      if (this.equityCheckFailures >= EQUITY_CHECK_MAX_FAILURES) {
        return { ok: false, reason: 'equity_check_failed' };
      }
      return { ok: true };
    }
    this.equityCheckFailures = 0;

    const floor = baseline * (1 - maxDd / 100);
    if (equity.equityUsdt < floor) {
      return {
        ok: false,
        reason: 'equity_drawdown_vs_baseline',
        details: {
          baselineUsdt: baseline,
          equityUsdt: equity.equityUsdt,
          floorUsdt: floor,
          maxDrawdownPercent: maxDd,
        },
      };
    }
    return { ok: true };
  }
}
