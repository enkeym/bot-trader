import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, count, desc, gte, inArray, lt, like } from 'drizzle-orm';
import {
  isWithinTradingScheduleUtc,
  parseTradingDaysUtc,
  parseTradingWindowUtc,
} from '../config/trading-schedule.util';
import {
  EXCHANGE_ADAPTER,
  type ExchangeAdapter,
} from '../exchange/exchange.adapter';
import { DrizzleService } from '../drizzle/drizzle.service';
import { botState, orderIntent } from '../drizzle/schema';
import { eq } from 'drizzle-orm';
import { UsdtRubOracleService } from '../oracle/usdt-rub.service';

const SPOT_PROVIDERS_ANY = ['bybit_spot', 'binance_spot'];

export type AutotradeCircuitReason = 'equity_drawdown_vs_baseline';

export interface AutotradeCircuitBlocked {
  ok: false;
  reason: AutotradeCircuitReason;
}

type SpotPayloadForLoss = {
  roundtrip?: { realizedPnlUsdtEstimate?: number | null };
};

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
  private readonly log = new Logger(RiskService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    @Inject(EXCHANGE_ADAPTER) private readonly exchange: ExchangeAdapter,
    private readonly oracle: UsdtRubOracleService,
  ) {}

  get maxNotionalUsdt(): number {
    return this.config.get<number>('strategy.maxNotionalUsdt') ?? 20;
  }

  get dailyMaxLossRub(): number {
    return this.config.get<number>('bank.dailyMaxLossRub') ?? 500;
  }

  get maxDailySpotTrades(): number {
    return this.config.get<number>('strategy.maxDailySpotTrades') ?? 0;
  }

  get minOrderNotionalUsdt(): number {
    return this.config.get<number>('strategy.minOrderNotionalUsdt') ?? 10;
  }

  riskBasedNotional(params: { equityUsdt: number; slPercent: number }): number {
    const { equityUsdt, slPercent } = params;
    const riskPct =
      this.config.get<number>('strategy.riskPerTradePercent') ?? 1;
    if (
      !(equityUsdt > 0) ||
      !(slPercent > 0) ||
      !(riskPct > 0) ||
      !Number.isFinite(equityUsdt) ||
      !Number.isFinite(slPercent)
    ) {
      return 0;
    }
    const riskUsdt = (equityUsdt * riskPct) / 100;
    const raw = riskUsdt / (slPercent / 100);
    return Math.min(raw, this.maxNotionalUsdt);
  }

  private getTradingWindowParsed() {
    const raw = this.config.get<string>('autoTrade.tradingWindowUtc') ?? '';
    return parseTradingWindowUtc(raw);
  }

  private getTradingDaysParsed() {
    const raw = this.config.get<string>('autoTrade.tradingDaysUtc') ?? '';
    return parseTradingDaysUtc(raw);
  }

  isWithinAutotradeTradingSchedule(now: Date = new Date()): boolean {
    return isWithinTradingScheduleUtc(
      now,
      this.getTradingWindowParsed(),
      this.getTradingDaysParsed(),
    );
  }

  async checkAutotradeDailyLimits(
    now: Date = new Date(),
  ): Promise<
    | { ok: true }
    | { ok: false; reason: 'max_daily_spot_trades' | 'daily_max_loss_rub' }
  > {
    const maxTrades = this.maxDailySpotTrades;
    const maxLossRub = this.dailyMaxLossRub;
    const { start, end } = utcDayBounds(now);
    const db = this.drizzle.db;

    if (maxTrades > 0) {
      const [row] = await db
        .select({ value: count() })
        .from(orderIntent)
        .where(
          and(
            inArray(orderIntent.provider, SPOT_PROVIDERS_ANY),
            like(orderIntent.status, 'EXECUTED'),
            gte(orderIntent.createdAt, start),
            lt(orderIntent.createdAt, end),
          ),
        );
      if ((row?.value ?? 0) >= maxTrades) {
        return { ok: false, reason: 'max_daily_spot_trades' };
      }
    }

    if (maxLossRub > 0) {
      const sells = await db
        .select({ payload: orderIntent.payload })
        .from(orderIntent)
        .where(
          and(
            inArray(orderIntent.provider, SPOT_PROVIDERS_ANY),
            like(orderIntent.status, 'EXECUTED'),
            like(orderIntent.side, '%SELL%'),
            gte(orderIntent.createdAt, start),
            lt(orderIntent.createdAt, end),
          ),
        );
      let lossSumQuote = 0;
      for (const row of sells) {
        const p = row.payload as SpotPayloadForLoss | null;
        const est = p?.roundtrip?.realizedPnlUsdtEstimate;
        if (est != null && typeof est === 'number' && est < 0) {
          lossSumQuote += -est;
        }
      }
      if (lossSumQuote > 0) {
        const oracleRes = await this.oracle.getUsdtRub();
        if (!(oracleRes.rate > 0)) {
          this.log.warn('daily loss limit skipped: oracle rate unavailable');
        } else {
          const lossSumRub = lossSumQuote * oracleRes.rate;
          if (lossSumRub >= maxLossRub) {
            return { ok: false, reason: 'daily_max_loss_rub' };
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

    const rows = await this.drizzle.db
      .select({ id: orderIntent.id, payload: orderIntent.payload })
      .from(orderIntent)
      .where(
        and(
          inArray(orderIntent.provider, SPOT_PROVIDERS_ANY),
          like(orderIntent.status, 'EXECUTED'),
          like(orderIntent.side, '%SELL%'),
        ),
      )
      .orderBy(desc(orderIntent.createdAt))
      .limit(n);

    if (rows.length < n) return { active: false, fingerprint: '' };

    for (const row of rows) {
      const est = (row.payload as SpotPayloadForLoss | null)?.roundtrip
        ?.realizedPnlUsdtEstimate;
      if (est == null || typeof est !== 'number' || est >= 0) {
        return { active: false, fingerprint: '' };
      }
    }
    return { active: true, fingerprint: rows.map((r) => r.id).join(':') };
  }

  private async checkEquityDrawdownVsBaseline(): Promise<
    { ok: true } | AutotradeCircuitBlocked
  > {
    const baseline =
      this.config.get<number | null>('stats.equityBaselineQuote') ?? null;
    const maxDd =
      this.config.get<number>('autoTrade.maxEquityDrawdownPercent') ?? 0;
    if (baseline == null || baseline <= 0 || !(maxDd > 0)) {
      return { ok: true };
    }

    const symbol = await this.resolveActiveSymbol();
    const tick = await this.exchange.getTickerPrice(symbol);
    if (!tick.ok) return { ok: true };

    const pairFil = await this.exchange.getInstrumentInfo(symbol);
    if (!pairFil.ok) return { ok: true };

    const bal = await this.exchange.getBalances();
    if (!bal.ok) return { ok: true };

    const { quoteAsset, baseAsset } = pairFil;
    const qRow = bal.balances.find((b) => b.asset === quoteAsset);
    const bRow = bal.balances.find((b) => b.asset === baseAsset);
    const quoteTot =
      parseFloat(qRow?.free ?? '0') + parseFloat(qRow?.locked ?? '0');
    const baseTot =
      parseFloat(bRow?.free ?? '0') + parseFloat(bRow?.locked ?? '0');
    const equity = quoteTot + baseTot * tick.price;
    const floor = baseline * (1 - maxDd / 100);
    if (equity < floor) {
      return { ok: false, reason: 'equity_drawdown_vs_baseline' };
    }
    return { ok: true };
  }

  private async resolveActiveSymbol(): Promise<string> {
    const st = await this.drizzle.db
      .select({ activeSymbol: botState.activeSymbol })
      .from(botState)
      .where(eq(botState.id, 'default'))
      .limit(1)
      .then((r) => r[0] ?? null);
    const fromState = st?.activeSymbol?.trim();
    if (fromState) return fromState.toUpperCase();
    const fromEnv = this.config.get<string>('binance.spotSymbol')?.trim();
    return (fromEnv || 'BTCUSDT').toUpperCase();
  }
}
