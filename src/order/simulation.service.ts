import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'crypto';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { BankService } from '../bank/bank.service';
import {
  EXCHANGE_ADAPTER,
  type ExchangeAdapter,
  type Ticker24hResult,
} from '../exchange/exchange.adapter';
import {
  applyBuyFill,
  applySellFill,
  balanceDivergenceBlocksRoundtrip,
  computePeakMarkPrice,
  computeSellQuantityRespectingMinNotional,
  effectiveTakeProfitPercent,
  priceHitsEmergencyDrawdown,
  priceHitsStopLoss,
  priceHitsTakeProfit,
} from '../binance/spot-roundtrip.util';
import { DrizzleService } from '../drizzle/drizzle.service';
import { botState, orderIntent } from '../drizzle/schema';
import { RegimeService } from '../strategy/regime.service';
import { RiskService } from '../risk/risk.service';
import { GigaChatService } from '../ai/gigachat.service';
import { parseSpotExchangeFill } from './balance-telegram.format';
import { OrderIntentService } from './order-intent.service';
import {
  buildTelegramStatsHistoryBlocks,
  fmtStatsNumber,
  fmtUptimeProcess,
  TelegramStatsHistoryRow,
} from './telegram-trading-report.format';

export type SpotExitKind =
  | 'take_profit'
  | 'take_profit_partial'
  | 'stop_loss'
  | 'emergency_drawdown'
  | 'trailing_stop';

export type SpotLivePayload = {
  spot: {
    symbol: string;
    side: 'BUY' | 'SELL';
    quoteOrderQty?: number;
    quantity?: number;
    baseAsset?: string;
    quoteAsset?: string;
  };
  exchangeResponse?: Record<string, unknown>;
  roundtrip?: {
    trackedBtcAfter: number;
    avgEntryUsdtAfter: number;
    takeProfitPercent: number;
    markPrice: number;
    tpPriceUsdt?: number;
    tp1PriceUsdt?: number;
    tp2PriceUsdt?: number;
    slPriceUsdt?: number;
    trailingStopUsdt?: number;
    realizedPnlUsdtEstimate?: number | null;
    exitKind?: SpotExitKind;
  };
  ai?: {
    consulted: boolean;
    action: 'BUY' | 'SKIP' | null;
    confidence: number | null;
    reason: string;
  };
  error?: string;
  code?: number;
};

export interface SimulationTickResult {
  ok: boolean;
  executionMode: string | undefined;
  orderCreated: boolean;
  order: {
    id: string;
    provider: string;
    side: string;
    status: string;
    payload: unknown;
  } | null;
  skipReason?: string;
}

const BOT_STATE_ID = 'default';
const SPOT_PROVIDER = 'bybit_spot';
const SPOT_PROVIDERS_ANY = ['bybit_spot', 'binance_spot'];

@Injectable()
export class SimulationService {
  private readonly log = new Logger(SimulationService.name);

  constructor(
    private readonly risk: RiskService,
    private readonly orders: OrderIntentService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    @Inject(EXCHANGE_ADAPTER) private readonly exchange: ExchangeAdapter,
    private readonly regime: RegimeService,
    private readonly ai: GigaChatService,
    private readonly bank: BankService,
  ) {}

  async runPairSimulation(notionalCap: number): Promise<SimulationTickResult> {
    const symbol = await this.resolveActiveSymbol();
    const executionMode = this.config.get<string>('executionMode');

    if (!this.exchange.spotExecutionAllowed()) {
      await this.audit.log('warn', 'spot_execution_blocked', {
        message: 'Нет BYBIT_API_KEY / BYBIT_API_SECRET.',
      });
      return emptyResult(executionMode, 'no_api_keys');
    }

    const tick = await this.exchange.getTickerPrice(symbol);
    if (!tick.ok) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'ticker_failed',
        error: tick.error,
        symbol,
      });
      return emptyResult(executionMode, 'ticker_failed');
    }
    const markPrice = tick.price;

    const symFil = await this.exchange.getInstrumentInfo(symbol);
    if (!symFil.ok) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'lot_filter_failed',
        error: symFil.error,
        symbol,
      });
      return emptyResult(executionMode, 'lot_filter_failed');
    }
    const { baseAsset, quoteAsset } = symFil;

    const st = await this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
    const tracked = Number(st?.spotTrackedBtc ?? 0);
    const avgEntry = Number(st?.spotAvgEntryUsdt ?? 0);
    const prevPeak = Number(st?.spotRoundtripPeakMarkUsdt ?? 0);
    const prevTrail = Number(st?.spotTrailingStopUsdt ?? 0);
    const prevTp = Number(st?.spotTpPriceUsdt ?? 0);
    const prevSl = Number(st?.spotSlPriceUsdt ?? 0);
    const prevTp1 = Number(st?.spotTp1PriceUsdt ?? 0);
    const prevTp2 = Number(st?.spotTp2PriceUsdt ?? 0);
    const prevTp1Done = Boolean(st?.spotTp1Done ?? false);
    const prevInitialStopDist = Number(st?.spotInitialStopDistUsdt ?? 0);
    const lastSellAt = st?.spotRoundtripLastSellAt ?? null;

    const peakMark = computePeakMarkPrice({
      trackedBtc: tracked,
      prevPeakMarkUsdt: prevPeak,
      markPrice,
    });

    if (tracked > 0) {
      return this.manageOpenPosition({
        symbol,
        executionMode,
        markPrice,
        peakMark,
        tracked,
        avgEntry,
        tpPrice: prevTp,
        slPrice: prevSl,
        tp1Price: prevTp1,
        tp2Price: prevTp2,
        tp1Done: prevTp1Done,
        initialStopDist: prevInitialStopDist,
        trailStop: prevTrail,
        baseAsset,
        quoteAsset,
        lot: symFil.lot,
        minNotionalQuote: symFil.minNotionalQuote,
      });
    }

    return this.tryOpenPosition({
      symbol,
      executionMode,
      markPrice,
      baseAsset,
      quoteAsset,
      minNotionalQuote: symFil.minNotionalQuote,
      notionalCap,
      lastSellAt,
    });
  }

  async resolveActiveSymbol(): Promise<string> {
    const st = await this.drizzle.db
      .select({ activeSymbol: botState.activeSymbol })
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
    const fromState = st?.activeSymbol?.trim();
    if (fromState) return fromState.toUpperCase();
    const fromEnv = this.config.get<string>('binance.spotSymbol')?.trim();
    return (fromEnv || 'BTCUSDT').toUpperCase();
  }

  private async manageOpenPosition(p: {
    symbol: string;
    executionMode: string | undefined;
    markPrice: number;
    peakMark: number;
    tracked: number;
    avgEntry: number;
    tpPrice: number;
    slPrice: number;
    tp1Price: number;
    tp2Price: number;
    tp1Done: boolean;
    initialStopDist: number;
    trailStop: number;
    baseAsset: string;
    quoteAsset: string;
    lot: { minQty: number; stepSize: number };
    minNotionalQuote: number;
  }): Promise<SimulationTickResult> {
    const {
      symbol,
      executionMode,
      markPrice,
      peakMark,
      tracked,
      avgEntry,
      tpPrice,
      slPrice,
      tp1Price,
      tp2Price,
      tp1Done,
      initialStopDist,
      trailStop,
      baseAsset,
      quoteAsset,
      lot,
      minNotionalQuote,
    } = p;

    const emergencyPct =
      this.config.get<number>('binance.roundtripEmergencyDrawdownPercent') ?? 0;

    const feePct = this.config.get<number>('strategy.spotTakerFeePercent') ?? 0;
    const minNetTpPct =
      this.config.get<number>('strategy.minNetTpPercent') ?? 0;
    const slPctCfg =
      slPrice > 0 && avgEntry > 0 ? ((avgEntry - slPrice) / avgEntry) * 100 : 0;
    const tp1PctCfg =
      tp1Price > 0 && avgEntry > 0
        ? ((tp1Price - avgEntry) / avgEntry) * 100
        : 0;
    const tp2PctCfg =
      tp2Price > 0 && avgEntry > 0
        ? ((tp2Price - avgEntry) / avgEntry) * 100
        : 0;
    const legacyTpPctCfg =
      tp1PctCfg === 0 && tp2PctCfg === 0 && tpPrice > 0 && avgEntry > 0
        ? ((tpPrice - avgEntry) / avgEntry) * 100
        : 0;
    const effectiveTp1Pct =
      tp1PctCfg > 0
        ? effectiveTakeProfitPercent({
            configuredPercent: tp1PctCfg,
            minPercent: minNetTpPct,
            assumedRoundtripFeePercent: 2 * feePct,
          })
        : 0;
    const effectiveTp2Pct =
      tp2PctCfg > 0
        ? effectiveTakeProfitPercent({
            configuredPercent: tp2PctCfg,
            minPercent: minNetTpPct,
            assumedRoundtripFeePercent: 2 * feePct,
          })
        : legacyTpPctCfg > 0
          ? effectiveTakeProfitPercent({
              configuredPercent: legacyTpPctCfg,
              minPercent: minNetTpPct,
              assumedRoundtripFeePercent: 2 * feePct,
            })
          : 0;

    const slHit =
      slPrice > 0 &&
      priceHitsStopLoss({
        markPrice,
        avgEntryUsdt: avgEntry,
        stopLossPercent: slPctCfg,
      });
    const emergencyHit =
      emergencyPct > 0 &&
      priceHitsEmergencyDrawdown({
        markPrice,
        peakMarkUsdt: peakMark,
        drawdownPercent: emergencyPct,
      });
    const trailingHit = trailStop > 0 && markPrice <= trailStop;
    const tp2Hit =
      effectiveTp2Pct > 0 &&
      priceHitsTakeProfit({
        markPrice,
        avgEntryUsdt: avgEntry,
        takeProfitPercent: effectiveTp2Pct,
      });
    const tp1Hit =
      !tp1Done &&
      effectiveTp1Pct > 0 &&
      priceHitsTakeProfit({
        markPrice,
        avgEntryUsdt: avgEntry,
        takeProfitPercent: effectiveTp1Pct,
      });

    let exitKind: SpotExitKind | null = null;
    let isPartial = false;
    if (slHit) exitKind = 'stop_loss';
    else if (emergencyHit) exitKind = 'emergency_drawdown';
    else if (trailingHit) exitKind = 'trailing_stop';
    else if (tp2Hit) exitKind = 'take_profit';
    else if (tp1Hit) {
      exitKind = 'take_profit_partial';
      isPartial = true;
    }

    if (exitKind == null) {
      const divMaxPct =
        this.config.get<number>('binance.roundtripBalanceDivergenceMaxPct') ??
        0;
      if (divMaxPct > 0) {
        const bal = await this.exchange.getBalances();
        if (bal.ok) {
          const row = bal.balances.find((b) => b.asset === baseAsset);
          const freeB = row != null ? parseFloat(row.free) : 0;
          const { block, deviationPct } = balanceDivergenceBlocksRoundtrip({
            freeBase: freeB,
            trackedBase: tracked,
            maxDivergencePct: divMaxPct,
          });
          if (block) {
            await this.audit.log('warn', 'tick_skip', {
              reason: 'balance_divergence',
              tracked,
              freeBase: freeB,
              deviationPct,
              maxAllowedPct: divMaxPct,
              baseAsset,
              symbol,
            });
          }
        }
      }

      const activationMult =
        this.config.get<number>('strategy.atrTrailActivationMult') ?? 0.7;
      const baseRiskDist =
        initialStopDist > 0 ? initialStopDist : Math.max(0, avgEntry - slPrice);
      const trailDist = tp1Done ? baseRiskDist * 0.6 : baseRiskDist;
      const activationAbs = baseRiskDist * activationMult;
      const profitAbs = markPrice - avgEntry;
      let newTrail = trailStop;
      if (profitAbs >= activationAbs && trailDist > 0) {
        const candidate = markPrice - trailDist;
        newTrail = Math.max(trailStop, candidate, slPrice);
      }

      await this.persistState({
        tracked,
        avgEntry,
        peakMark,
        trailStop: newTrail,
        tpPrice,
        slPrice,
        tp1Price,
        tp2Price,
        tp1Done,
        initialStopDist,
        recordSellCooldown: false,
      });
      await this.audit.log('info', 'tick_hold_position', {
        symbol,
        markPrice,
        avgEntry,
        tpPrice,
        tp1Price,
        tp2Price,
        slPrice,
        trailStop: newTrail,
        peakMark,
        tp1Done: tp1Done ? 1 : 0,
      });
      return emptyResult(executionMode);
    }

    const bal = await this.exchange.getBalances();
    if (!bal.ok) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'balance_failed',
        error: bal.error,
      });
      return emptyResult(executionMode);
    }
    const row = bal.balances.find((b) => b.asset === baseAsset);
    const freeBase = row != null ? parseFloat(row.free) : 0;

    const tp1SellFraction = Math.max(
      0.1,
      Math.min(0.9, this.config.get<number>('strategy.tp1SellFraction') ?? 0.5),
    );
    let desiredTracked = isPartial ? tracked * tp1SellFraction : tracked;
    let sellCheck = computeSellQuantityRespectingMinNotional({
      freeBtc: freeBase,
      trackedBtc: desiredTracked,
      lot,
      markPriceQuote: markPrice,
      minNotionalQuote,
    });

    if (
      isPartial &&
      sellCheck.quantity <= 0 &&
      sellCheck.belowMinNotional === true
    ) {
      isPartial = false;
      exitKind = 'take_profit';
      desiredTracked = tracked;
      sellCheck = computeSellQuantityRespectingMinNotional({
        freeBtc: freeBase,
        trackedBtc: desiredTracked,
        lot,
        markPriceQuote: markPrice,
        minNotionalQuote,
      });
    }

    const { quantity, skipReason, belowMinNotional } = sellCheck;
    if (quantity <= 0) {
      if (belowMinNotional && !isPartial) {
        await this.audit.log('warn', 'roundtrip_dust_below_min_notional', {
          reason: 'dust',
          skipReason,
          tracked,
          markPrice,
          minNotionalQuote,
          quoteAsset,
          symbol,
        });
        await this.persistState({
          tracked: 0,
          avgEntry: 0,
          peakMark: 0,
          trailStop: 0,
          tpPrice: 0,
          slPrice: 0,
          tp1Price: 0,
          tp2Price: 0,
          tp1Done: false,
          initialStopDist: 0,
          recordSellCooldown: false,
        });
      } else {
        await this.audit.log('info', 'tick_skip', {
          reason: 'sell_qty_unavailable',
          skipReason,
          isPartial: isPartial ? 1 : 0,
          symbol,
        });
      }
      return emptyResult(executionMode);
    }

    const placed = await this.exchange.placeMarketOrder({
      symbol,
      side: 'SELL',
      quantity,
    });

    if (!placed.ok) {
      return this.recordFailedOrder({
        side: 'SELL',
        symbol,
        baseAsset,
        quoteAsset,
        executionMode,
        error: placed.error,
        code: placed.code,
        markPrice,
      });
    }

    const { executedQty, cumQuote } = parseFill(placed.data);
    const received = cumQuote;
    const costBasis = executedQty * avgEntry;
    const realizedEst = received - costBasis;

    const after = applySellFill({
      trackedBtc: tracked,
      avgEntryUsdt: avgEntry,
      soldBtc: executedQty,
    });

    const partialKept = isPartial && after.trackedBtc > 0;
    const newSlPrice = partialKept
      ? avgEntry * (1 + (2 * feePct) / 100)
      : after.trackedBtc > 0
        ? slPrice
        : 0;
    const newPeak = partialKept
      ? Math.max(peakMark, markPrice)
      : after.trackedBtc > 0
        ? peakMark
        : 0;
    const newTp1Price = after.trackedBtc > 0 ? tp1Price : 0;
    const newTp2Price = after.trackedBtc > 0 ? tp2Price : 0;
    const newTpPrice = after.trackedBtc > 0 ? tpPrice : 0;
    const newTp1Done = partialKept
      ? true
      : after.trackedBtc > 0
        ? tp1Done
        : false;
    const newInitialStopDist = after.trackedBtc > 0 ? initialStopDist : 0;
    const newTrail = after.trackedBtc > 0 ? trailStop : 0;

    await this.persistState({
      tracked: after.trackedBtc,
      avgEntry: after.avgEntryUsdt,
      peakMark: newPeak,
      trailStop: newTrail,
      tpPrice: newTpPrice,
      slPrice: newSlPrice,
      tp1Price: newTp1Price,
      tp2Price: newTp2Price,
      tp1Done: newTp1Done,
      initialStopDist: newInitialStopDist,
      recordSellCooldown: after.trackedBtc <= 1e-12,
    });

    await this.bank.applyPnlQuote(realizedEst);

    const payload: SpotLivePayload = {
      spot: {
        symbol,
        side: 'SELL',
        quantity,
        baseAsset,
        quoteAsset,
      },
      exchangeResponse: placed.data,
      roundtrip: {
        trackedBtcAfter: after.trackedBtc,
        avgEntryUsdtAfter: after.avgEntryUsdt,
        takeProfitPercent: isPartial ? effectiveTp1Pct : effectiveTp2Pct,
        markPrice,
        tpPriceUsdt: tp2Price > 0 ? tp2Price : tpPrice,
        tp1PriceUsdt: tp1Price,
        tp2PriceUsdt: tp2Price,
        slPriceUsdt: slPrice,
        trailingStopUsdt: trailStop,
        realizedPnlUsdtEstimate: realizedEst,
        exitKind,
      },
    };

    const key = `spot-SELL-${this.hashKey(symbol, markPrice)}`;
    const { record, created } = await this.orders.createIdempotent({
      idempotencyKey: key,
      provider: SPOT_PROVIDER,
      side: 'SPOT_SELL_MARKET',
      status: 'EXECUTED',
      payload: payload as Record<string, unknown>,
    });
    await this.audit.log('info', 'spot_order_recorded', {
      orderIntentId: record.id,
      idempotencyKey: key,
      symbol,
      orderId: placed.data['orderId'],
      side: 'SELL',
      exitKind,
      isPartial: isPartial ? 1 : 0,
    });

    return {
      ok: true,
      executionMode,
      orderCreated: created,
      order: record,
    };
  }

  private async tryOpenPosition(p: {
    symbol: string;
    executionMode: string | undefined;
    markPrice: number;
    baseAsset: string;
    quoteAsset: string;
    minNotionalQuote: number;
    notionalCap: number;
    lastSellAt: Date | null;
  }): Promise<SimulationTickResult> {
    const {
      symbol,
      executionMode,
      baseAsset,
      quoteAsset,
      minNotionalQuote,
      notionalCap,
      lastSellAt,
    } = p;

    const cooldownMs =
      this.config.get<number>('binance.buyCooldownAfterSellMs') ?? 0;
    if (cooldownMs > 0 && lastSellAt != null) {
      const elapsed = Date.now() - lastSellAt.getTime();
      if (elapsed < cooldownMs) {
        await this.audit.log('info', 'tick_skip', {
          reason: 'cooldown_after_sell',
          elapsedMs: elapsed,
          cooldownMs,
          symbol,
        });
        return emptyResult(executionMode, 'cooldown_after_sell');
      }
    }

    const regime = await this.regime.evaluateBuySetup(symbol);
    if (!regime.ok) {
      await this.audit.log('info', 'tick_skip_regime', {
        reason: regime.reason,
        diagnostics: regime.diagnostics,
        symbol,
      });
      return emptyResult(executionMode, `regime_${regime.reason}`);
    }

    const aiDecision = await this.ai.confirmEntry({
      symbol,
      markPrice: regime.markPrice,
      ema20: regime.ema20,
      ema50: regime.ema50,
      ema200: regime.ema200,
      ema20_4h: regime.ema20_4h,
      ema50_4h: regime.ema50_4h,
      ema50Slope4h: regime.ema50Slope4h,
      rsi14: regime.rsi14,
      rsi14Prev: regime.rsi14Prev,
      adx14: regime.adx14,
      atr14: regime.atr,
      atrPercent: regime.atrPercent,
      slPercent: regime.slPercent,
      tp1Percent: regime.tp1Percent,
      tp2Percent: regime.tp2Percent,
      score: regime.score,
      pullbackDepthAtr: regime.pullbackDepthAtr,
      trend4hUp: regime.trend4hUp,
      recentCloses1h: regime.recentCloses1h,
      recentCloses4h: regime.recentCloses4h,
    });
    const minConf = this.config.get<number>('ai.gigachat.minConfidence') ?? 60;
    if (
      aiDecision.consulted &&
      (aiDecision.action === 'SKIP' || (aiDecision.confidence ?? 0) < minConf)
    ) {
      await this.audit.log('info', 'tick_skip_ai', {
        action: aiDecision.action,
        confidence: aiDecision.confidence,
        reason: aiDecision.reason,
        symbol,
      });
      return emptyResult(executionMode, 'ai_skip');
    }

    const bal = await this.exchange.getBalances();
    if (!bal.ok) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'balance_failed',
        error: bal.error,
      });
      return emptyResult(executionMode, 'balance_failed');
    }
    const qRow = bal.balances.find((b) => b.asset === quoteAsset);
    const bRow = bal.balances.find((b) => b.asset === baseAsset);
    const freeQuote = qRow != null ? parseFloat(qRow.free) : 0;
    const lockQuote = qRow != null ? parseFloat(qRow.locked) : 0;
    const freeBase = bRow != null ? parseFloat(bRow.free) : 0;
    const lockBase = bRow != null ? parseFloat(bRow.locked) : 0;
    const equity =
      freeQuote + lockQuote + (freeBase + lockBase) * regime.markPrice;

    const riskNotional = this.risk.riskBasedNotional({
      equityUsdt: equity,
      slPercent: regime.slPercent,
    });
    const bankCap = await this.bank.getPositionCapQuote();
    const envCap = this.config.get<number>('binance.spotMaxQuoteUsdt') ?? 20;
    const maxQuote = bankCap > 0 ? bankCap : envCap;
    const maxPosQuote =
      this.config.get<number>('binance.roundtripMaxPositionUsdt') ?? 0;

    let quoteOrderQty = Math.min(riskNotional, notionalCap, maxQuote);
    if (maxPosQuote > 0 && quoteOrderQty > maxPosQuote) {
      quoteOrderQty = maxPosQuote;
    }

    const tick24: Ticker24hResult = await this.exchange.getTicker24h(symbol);
    if (tick24.ok) {
      const quoteVol24h = tick24.quoteVolume;
      const quoteVol1hAvg = quoteVol24h / 24;
      const liquidityCap = quoteVol1hAvg * 0.05;
      if (liquidityCap > 0 && quoteOrderQty > liquidityCap) {
        await this.audit.log('info', 'tick_skip', {
          reason: 'low_liquidity',
          quoteOrderQty,
          liquidityCap1hPercent5: liquidityCap,
          symbol,
        });
        return emptyResult(executionMode, 'low_liquidity');
      }
    }

    const minNotional = Math.max(
      minNotionalQuote,
      this.risk.minOrderNotionalUsdt,
    );
    if (!(quoteOrderQty >= minNotional)) {
      await this.audit.log('info', 'tick_skip', {
        reason: 'notional_below_min',
        quoteOrderQty,
        minNotional,
        equity,
        slPercent: regime.slPercent,
        symbol,
      });
      return emptyResult(executionMode, 'notional_below_min');
    }
    if (freeQuote < quoteOrderQty) {
      await this.audit.log('warn', 'tick_skip', {
        reason: 'insufficient_quote',
        freeQuote,
        need: quoteOrderQty,
        symbol,
      });
      return emptyResult(executionMode, 'insufficient_quote');
    }

    const placed = await this.exchange.placeMarketOrder({
      symbol,
      side: 'BUY',
      quoteOrderQty,
    });
    if (!placed.ok) {
      return this.recordFailedOrder({
        side: 'BUY',
        symbol,
        baseAsset,
        quoteAsset,
        executionMode,
        error: placed.error,
        code: placed.code,
        markPrice: regime.markPrice,
      });
    }

    const { executedQty, cumQuote } = parseFill(placed.data);
    const fill = applyBuyFill({
      trackedBtc: 0,
      avgEntryUsdt: 0,
      executedBtc: executedQty,
      quoteUsdtSpent: cumQuote,
    });

    const entry = fill.avgEntryUsdt;
    const slPrice = entry * (1 - regime.slPercent / 100);
    const tp1Price = entry * (1 + regime.tp1Percent / 100);
    const tp2Price = entry * (1 + regime.tp2Percent / 100);
    const initialStopDist = Math.max(0, entry - slPrice);

    await this.persistState({
      tracked: fill.trackedBtc,
      avgEntry: entry,
      peakMark: entry,
      trailStop: 0,
      tpPrice: tp2Price,
      slPrice,
      tp1Price,
      tp2Price,
      tp1Done: false,
      initialStopDist,
      recordSellCooldown: false,
    });

    const payload: SpotLivePayload = {
      spot: {
        symbol,
        side: 'BUY',
        quoteOrderQty,
        baseAsset,
        quoteAsset,
      },
      exchangeResponse: placed.data,
      roundtrip: {
        trackedBtcAfter: fill.trackedBtc,
        avgEntryUsdtAfter: entry,
        takeProfitPercent: regime.tp2Percent,
        markPrice: regime.markPrice,
        tpPriceUsdt: tp2Price,
        tp1PriceUsdt: tp1Price,
        tp2PriceUsdt: tp2Price,
        slPriceUsdt: slPrice,
        trailingStopUsdt: 0,
      },
      ai: {
        consulted: aiDecision.consulted,
        action: aiDecision.action,
        confidence: aiDecision.confidence,
        reason: aiDecision.reason,
      },
    };

    const key = `spot-BUY-${this.hashKey(symbol, regime.markPrice)}`;
    const { record, created } = await this.orders.createIdempotent({
      idempotencyKey: key,
      provider: SPOT_PROVIDER,
      side: 'SPOT_BUY_MARKET',
      status: 'EXECUTED',
      payload: payload as Record<string, unknown>,
    });
    await this.audit.log('info', 'spot_order_recorded', {
      orderIntentId: record.id,
      idempotencyKey: key,
      symbol,
      orderId: placed.data['orderId'],
      side: 'BUY',
      ai: aiDecision.consulted ? aiDecision.action : null,
      confidence: aiDecision.confidence,
    });

    return {
      ok: true,
      executionMode,
      orderCreated: created,
      order: record,
    };
  }

  private async recordFailedOrder(args: {
    side: 'BUY' | 'SELL';
    symbol: string;
    baseAsset: string;
    quoteAsset: string;
    executionMode: string | undefined;
    error: string;
    code: number | undefined;
    markPrice: number;
  }): Promise<SimulationTickResult> {
    const {
      side,
      symbol,
      baseAsset,
      quoteAsset,
      executionMode,
      error,
      code,
      markPrice,
    } = args;

    const payload: SpotLivePayload = {
      spot: {
        symbol,
        side,
        baseAsset,
        quoteAsset,
      },
      error,
      code,
    };

    await this.audit.log('error', 'spot_order_failed', { error, code, symbol });
    const failId = createHash('sha256')
      .update(`spot-${side}-fail-${symbol}-${markPrice}-${Date.now()}`)
      .digest('hex')
      .slice(0, 32);
    const now = new Date();
    const failed = await this.drizzle.db
      .insert(orderIntent)
      .values({
        id: randomUUID(),
        idempotencyKey: failId,
        provider: SPOT_PROVIDER,
        side: `SPOT_${side}_MARKET`,
        status: 'FAILED',
        payload: payload as Record<string, unknown>,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .then((r) => r[0]);
    return {
      ok: true,
      executionMode,
      orderCreated: true,
      order: failed,
    };
  }

  private async persistState(s: {
    tracked: number;
    avgEntry: number;
    peakMark: number;
    trailStop: number;
    tpPrice: number;
    slPrice: number;
    tp1Price: number;
    tp2Price: number;
    tp1Done: boolean;
    initialStopDist: number;
    recordSellCooldown: boolean;
  }) {
    const now = new Date();
    const sellAt = s.recordSellCooldown ? now : null;
    const values = {
      spotTrackedBtc: s.tracked.toFixed(8),
      spotAvgEntryUsdt: s.avgEntry.toFixed(8),
      spotRoundtripPeakMarkUsdt: s.peakMark.toFixed(8),
      spotTrailingStopUsdt: s.trailStop.toFixed(8),
      spotTpPriceUsdt: s.tpPrice.toFixed(8),
      spotSlPriceUsdt: s.slPrice.toFixed(8),
      spotTp1PriceUsdt: s.tp1Price.toFixed(8),
      spotTp2PriceUsdt: s.tp2Price.toFixed(8),
      spotTp1Done: s.tp1Done,
      spotInitialStopDistUsdt: s.initialStopDist.toFixed(8),
      updatedAt: now,
      ...(s.recordSellCooldown ? { spotRoundtripLastSellAt: sellAt } : {}),
    };
    await this.drizzle.db
      .insert(botState)
      .values({ id: BOT_STATE_ID, ...values, spotRoundtripLastSellAt: sellAt })
      .onConflictDoUpdate({ target: botState.id, set: values });
  }

  private hashKey(symbol: string, mark: number): string {
    const minuteBucket = Math.floor(Date.now() / 60_000);
    return createHash('sha256')
      .update(`${symbol}-${minuteBucket}-${mark.toFixed(4)}`)
      .digest('hex')
      .slice(0, 32);
  }

  async getSpotExecutedAgg(): Promise<{
    buyCount: number;
    sellCount: number;
    buyUsdt: number;
    sellUsdt: number;
    profitFromSellsUsdt: number;
  }> {
    const rows = await this.drizzle.db
      .select({ payload: orderIntent.payload })
      .from(orderIntent)
      .where(
        and(
          inArray(orderIntent.provider, SPOT_PROVIDERS_ANY),
          eq(orderIntent.status, 'EXECUTED'),
        ),
      );
    let buyCount = 0;
    let sellCount = 0;
    let buyUsdt = 0;
    let sellUsdt = 0;
    let profitFromSellsUsdt = 0;
    for (const r of rows) {
      const p = r.payload as SpotLivePayload | null;
      if (!p?.spot?.side || !p.exchangeResponse) continue;
      const { quoteQty } = parseSpotExchangeFill(p.exchangeResponse);
      if (!Number.isFinite(quoteQty)) continue;
      if (p.spot.side === 'BUY') {
        buyCount++;
        buyUsdt += quoteQty;
      } else if (p.spot.side === 'SELL') {
        sellCount++;
        sellUsdt += quoteQty;
        const rp = p.roundtrip?.realizedPnlUsdtEstimate;
        if (rp != null && Number.isFinite(rp)) profitFromSellsUsdt += rp;
      }
    }
    return { buyCount, sellCount, buyUsdt, sellUsdt, profitFromSellsUsdt };
  }

  async buildTelegramTradingReport(): Promise<string> {
    const symbol = await this.resolveActiveSymbol();
    const hasKeys = this.exchange.spotExecutionAllowed();

    const pairFil = await this.exchange.getInstrumentInfo(symbol);
    const baseAsset = pairFil.ok
      ? pairFil.baseAsset
      : symbol.replace(/USDT$|USDC$|BTC$/, '') || 'BTC';
    const quoteAsset = pairFil.ok ? pairFil.quoteAsset : 'USDT';

    const tick24: Ticker24hResult = await this.exchange.getTicker24h(symbol);
    const mark = tick24.ok ? tick24.lastPrice : NaN;

    const bal = hasKeys ? await this.exchange.getBalances() : null;
    const st = await this.drizzle.db
      .select()
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
    const tracked = st?.spotTrackedBtc != null ? Number(st.spotTrackedBtc) : 0;
    const avgE = st?.spotAvgEntryUsdt != null ? Number(st.spotAvgEntryUsdt) : 0;
    const tpPrice =
      st?.spotTpPriceUsdt != null ? Number(st.spotTpPriceUsdt) : 0;
    const slPrice =
      st?.spotSlPriceUsdt != null ? Number(st.spotSlPriceUsdt) : 0;
    const trail =
      st?.spotTrailingStopUsdt != null ? Number(st.spotTrailingStopUsdt) : 0;
    const tp1Price =
      st?.spotTp1PriceUsdt != null ? Number(st.spotTp1PriceUsdt) : 0;
    const tp2Price =
      st?.spotTp2PriceUsdt != null ? Number(st.spotTp2PriceUsdt) : 0;
    const tp1Done = Boolean(st?.spotTp1Done ?? false);

    const spotAsc = await this.loadSpotExecutedAsc();
    const detail = this.computeSpotTradeAnalytics(spotAsc);
    const agg = detail.agg;
    const unrealRt =
      tracked > 0 && avgE > 0 && Number.isFinite(mark)
        ? tracked * (mark - avgE)
        : 0;
    const totalPnl = agg.profitFromSellsUsdt + unrealRt;
    const equityBaseline =
      this.config.get<number | null>('stats.equityBaselineQuote') ?? null;

    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const profitDay = this.profitForPeriod(spotAsc, dayAgo);
    const profitWeek = this.profitForPeriod(spotAsc, weekAgo);
    const profitMonth = this.profitForPeriod(spotAsc, monthAgo);

    const out: string[] = [];

    if (!hasKeys) {
      out.push('💲 Баланс: нет ключей API');
    } else if (bal && !bal.ok) {
      out.push(`💲 Баланс: ${bal.error}`);
    } else if (bal?.ok) {
      const qRow = bal.balances.find((b) => b.asset === quoteAsset);
      const bRow = bal.balances.find((b) => b.asset === baseAsset);
      const qTot =
        (qRow ? parseFloat(qRow.free) : 0) +
        (qRow ? parseFloat(qRow.locked) : 0);
      const bTot =
        (bRow ? parseFloat(bRow.free) : 0) +
        (bRow ? parseFloat(bRow.locked) : 0);
      const baseVal = Number.isFinite(mark) ? bTot * mark : 0;
      const equity = qTot + baseVal;
      out.push(
        `💲 ${quoteAsset}: ${fmtMoney(qTot)} · ${baseAsset}: ${fmtQty(bTot)} (~${fmtMoney(baseVal)} ${quoteAsset})`,
      );
      out.push(`💼 Портфель: ${fmtMoney(equity)} ${quoteAsset}`);
    }

    out.push('');
    out.push(`💰 Всего: ${fmtPnl(totalPnl, equityBaseline)}`);
    out.push(
      `📅 День: ${fmtPnl(profitDay, equityBaseline)} · Неделя: ${fmtPnl(profitWeek, equityBaseline)} · 30д: ${fmtPnl(profitMonth, equityBaseline)}`,
    );

    out.push('');
    if (tick24.ok) {
      const ch = tick24.priceChangePercent;
      const sign = ch >= 0 ? '+' : '';
      out.push(
        `📈 ${baseAsset}/${quoteAsset}: ${fmtMoney(tick24.lastPrice)} (${sign}${ch.toFixed(2)}% 24ч)`,
      );
    } else {
      out.push(`📈 Рынок: ${tick24.error}`);
    }

    out.push('');
    if (tracked > 0 && avgE > 0) {
      const unreal = Number.isFinite(mark) ? tracked * (mark - avgE) : NaN;
      const unrealPct = Number.isFinite(mark)
        ? ((mark - avgE) / avgE) * 100
        : NaN;
      out.push(
        `🎯 Позиция: ${fmtQty(tracked)} ${baseAsset} @ ${fmtMoney(avgE)} · ${fmtSignedPct(unreal, unrealPct)}`,
      );
      if (tp1Price > 0) {
        out.push(`🟢 TP1: ${fmtMoney(tp1Price)}${tp1Done ? ' ✅' : ''}`);
      }
      if (tp2Price > 0) {
        out.push(`🟢 TP2: ${fmtMoney(tp2Price)}`);
      } else if (tpPrice > 0 && tp1Price === 0) {
        out.push(`🟢 TP: ${fmtMoney(tpPrice)}`);
      }
      if (slPrice > 0) {
        out.push(`🔴 SL: ${fmtMoney(slPrice)}${tp1Done ? ' (БУ)' : ''}`);
      }
      if (trail > 0) out.push(`📉 Трейл: ${fmtMoney(trail)}`);
    } else {
      out.push('📍 Нет позиции');
    }

    const denom = detail.winningSells + detail.losingSells;
    const wr = denom > 0 ? (detail.winningSells / denom) * 100 : 0;
    out.push('');
    out.push(
      `📊 Сделок: ${agg.buyCount + agg.sellCount} · WR: ${wr.toFixed(0)}% (${detail.winningSells}/${detail.losingSells})`,
    );
    const streak =
      detail.streakCount > 0
        ? detail.streakKind === 'win'
          ? `${detail.streakCount}🟢`
          : `${detail.streakCount}🔴`
        : '—';
    out.push(
      `📈 Серия: ${streak} · Uptime: ${fmtUptimeProcess(process.uptime())}`,
    );

    return out.join('\n');
  }

  async buildTelegramTradingHistoryReport(): Promise<string> {
    const symbol = await this.resolveActiveSymbol();
    const pairFil = await this.exchange.getInstrumentInfo(symbol);
    const baseAsset = pairFil.ok
      ? pairFil.baseAsset
      : symbol.replace(/USDT$|USDC$|BTC$/, '') || 'BTC';

    const spotAsc = await this.loadSpotExecutedAsc();
    const recent = await this.drizzle.db
      .select()
      .from(orderIntent)
      .orderBy(desc(orderIntent.createdAt))
      .limit(20);

    const out: string[] = ['📜 Последние сделки', ''];
    if (recent.length === 0) {
      out.push('—');
      return out.join('\n');
    }
    const rows = this.ordersToHistoryRows(recent, spotAsc, baseAsset);
    const lines = buildTelegramStatsHistoryBlocks(rows);
    for (const line of lines) out.push(line);
    return out.join('\n');
  }

  private async loadSpotExecutedAsc(): Promise<
    Array<{ id: string; createdAt: Date; payload: unknown }>
  > {
    return this.drizzle.db
      .select({
        id: orderIntent.id,
        createdAt: orderIntent.createdAt,
        payload: orderIntent.payload,
      })
      .from(orderIntent)
      .where(
        and(
          inArray(orderIntent.provider, SPOT_PROVIDERS_ANY),
          eq(orderIntent.status, 'EXECUTED'),
        ),
      )
      .orderBy(asc(orderIntent.createdAt));
  }

  private profitForPeriod(
    rows: Array<{ createdAt: Date; payload: unknown }>,
    since: Date,
  ): number {
    let sum = 0;
    for (const r of rows) {
      if (r.createdAt < since) continue;
      const p = r.payload as SpotLivePayload | null;
      if (p?.spot?.side !== 'SELL') continue;
      const est = p.roundtrip?.realizedPnlUsdtEstimate;
      if (est != null && typeof est === 'number' && Number.isFinite(est)) {
        sum += est;
      }
    }
    return sum;
  }

  private computeSpotTradeAnalytics(
    rows: Array<{ id: string; createdAt: Date; payload: unknown }>,
  ): {
    agg: {
      buyCount: number;
      sellCount: number;
      profitFromSellsUsdt: number;
    };
    winningSells: number;
    losingSells: number;
    streakCount: number;
    streakKind: 'win' | 'loss' | null;
  } {
    let buyCount = 0;
    let sellCount = 0;
    let profitFromSellsUsdt = 0;
    let winningSells = 0;
    let losingSells = 0;
    const seq: (number | null)[] = [];
    for (const r of rows) {
      const p = r.payload as SpotLivePayload | null;
      if (!p?.spot?.side || !p.exchangeResponse) continue;
      if (p.spot.side === 'BUY') {
        buyCount++;
      } else if (p.spot.side === 'SELL') {
        sellCount++;
        const rp = p.roundtrip?.realizedPnlUsdtEstimate;
        if (rp != null && Number.isFinite(rp)) {
          profitFromSellsUsdt += rp;
          seq.push(rp);
          if (rp > 0) winningSells++;
          else if (rp < 0) losingSells++;
        } else {
          seq.push(null);
        }
      }
    }
    let streakCount = 0;
    let streakKind: 'win' | 'loss' | null = null;
    for (let i = seq.length - 1; i >= 0; i--) {
      const v = seq[i];
      if (v == null || v === 0) break;
      const w = v > 0;
      if (streakKind == null) {
        streakKind = w ? 'win' : 'loss';
        streakCount = 1;
      } else if ((streakKind === 'win') === w) {
        streakCount++;
      } else break;
    }
    return {
      agg: { buyCount, sellCount, profitFromSellsUsdt },
      winningSells,
      losingSells,
      streakCount,
      streakKind,
    };
  }

  private ordersToHistoryRows(
    recent: Array<{
      id: string;
      createdAt: Date;
      provider: string;
      side: string;
      status: string;
      payload: unknown;
    }>,
    spotAsc: Array<{ id: string; createdAt: Date; payload: unknown }>,
    baseAsset: string,
  ): TelegramStatsHistoryRow[] {
    const idxMap = new Map(spotAsc.map((r, i) => [r.id, i]));
    const rows: TelegramStatsHistoryRow[] = [];
    for (const r of recent) {
      const isSpot =
        SPOT_PROVIDERS_ANY.includes(r.provider) && r.status === 'EXECUTED';
      if (isSpot) {
        const p = r.payload as SpotLivePayload | null;
        const ex = p?.exchangeResponse;
        const { baseQty, quoteQty } = parseSpotExchangeFill(ex);
        const qa = p?.spot?.quoteAsset ?? 'USDT';
        const sd = p?.spot?.side;
        if (
          sd === 'BUY' &&
          Number.isFinite(quoteQty) &&
          Number.isFinite(baseQty) &&
          baseQty > 0
        ) {
          rows.push({
            kind: 'spot_buy',
            at: r.createdAt,
            baseQty,
            quoteQty,
            avgPrice: quoteQty / baseQty,
            baseAsset,
            quoteAsset: qa,
          });
          continue;
        }
        if (
          sd === 'SELL' &&
          Number.isFinite(quoteQty) &&
          Number.isFinite(baseQty) &&
          baseQty > 0
        ) {
          const idx = idxMap.get(r.id);
          const holdMs = idx != null ? this.sellHoldMs(spotAsc, idx) : null;
          rows.push({
            kind: 'spot_sell',
            at: r.createdAt,
            baseQty,
            quoteQty,
            avgPrice: quoteQty / baseQty,
            baseAsset,
            quoteAsset: qa,
            exitKind: p?.roundtrip?.exitKind ?? null,
            realizedPnlUsdt: p?.roundtrip?.realizedPnlUsdtEstimate ?? null,
            holdMs,
          });
          continue;
        }
      }
      const p = r.payload as SpotLivePayload | null;
      const t = r.createdAt.toISOString().slice(0, 16).replace('T', ' ');
      const err = p?.error ? ` · ${p.error}` : '';
      rows.push({
        kind: 'other',
        line: `• ${t} · ${r.provider}/${r.status}${err}`,
      });
    }
    return rows;
  }

  private sellHoldMs(
    asc: Array<{ createdAt: Date; payload: unknown }>,
    sellIdx: number,
  ): number | null {
    for (let i = sellIdx - 1; i >= 0; i--) {
      const p = asc[i].payload as SpotLivePayload | null;
      if (p?.spot?.side !== 'BUY' || !p.exchangeResponse) continue;
      const { baseQty } = parseSpotExchangeFill(p.exchangeResponse);
      if (!Number.isFinite(baseQty) || baseQty <= 0) continue;
      return asc[sellIdx].createdAt.getTime() - asc[i].createdAt.getTime();
    }
    return null;
  }
}

function emptyResult(
  executionMode: string | undefined,
  skipReason?: string,
): SimulationTickResult {
  return {
    ok: true,
    executionMode,
    orderCreated: false,
    order: null,
    skipReason,
  };
}

function parseFill(data: Record<string, unknown>): {
  executedQty: number;
  cumQuote: number;
} {
  const { baseQty, quoteQty } = parseSpotExchangeFill(data);
  return { executedQty: baseQty, cumQuote: quoteQty };
}

function fmtMoney(n: number): string {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });
}

function fmtQty(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const s = n.toFixed(8).replace(/\.?0+$/, '');
  return s === '' ? '0' : s;
}

function fmtPnl(v: number, baseline: number | null): string {
  const sign = v >= 0 ? '+' : '';
  const abs = `${sign}${fmtStatsNumber(v, 2, 2)}$`;
  if (baseline && baseline > 0 && Number.isFinite(v)) {
    const pct = (v / baseline) * 100;
    return `${abs} (${sign}${pct.toFixed(2)}%)`;
  }
  return abs;
}

function fmtSignedPct(abs: number, pct: number): string {
  const sign = abs >= 0 ? '+' : '';
  const absStr = Number.isFinite(abs)
    ? `${sign}${fmtStatsNumber(abs, 2, 2)}$`
    : '—';
  if (!Number.isFinite(pct)) return absStr;
  return `${absStr} (${sign}${pct.toFixed(2)}%)`;
}

export { fmtMoney, fmtQty, fmtSignedPct };
export type { TelegramStatsHistoryRow };
