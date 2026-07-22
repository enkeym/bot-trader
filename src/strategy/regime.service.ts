import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MexcPublicService } from '../mexc/mexc-public.service';
import {
  parseBinanceKline,
  type KlineCandle,
} from '../market/market-stats.util';
import { adxLast, atrLast, ema, emaLast, rsi, swingLow } from './ta.service';

export type RegimeSkipReason =
  | 'insufficient_history'
  | 'candles_fetch_failed'
  | 'atr_invalid'
  | 'low_volatility'
  | 'stale_klines'
  | 'downtrend_4h'
  | 'near_4h_swing_low'
  | 'wide_stop'
  | 'chase_extended_24h'
  | 'overextended_above_ema20'
  | 'rsi_overbought'
  | 'low_adx'
  | 'low_score';

export interface RegimeSkip {
  ok: false;
  reason: RegimeSkipReason;
  diagnostics: Record<string, number | string>;
}

export interface RegimeBuySetup {
  ok: true;
  markPrice: number;
  atr: number;
  /** Относительная волатильность ATR/цена × 100 (для AI/диагностики). */
  atrPercent: number;
  ema20: number;
  ema50: number;
  ema200: number;
  ema20_4h: number;
  ema50_4h: number;
  /** Разница EMA50(4h) сейчас vs N свечей назад (для оценки силы тренда). */
  ema50Slope4h: number;
  rsi14: number;
  rsi14Prev: number;
  adx14: number;
  swingLow4h: number;
  trend4hUp: boolean;
  /** Глубина последнего отката к EMA20(1h) в долях ATR (>0 — дип к/ниже EMA20). */
  pullbackDepthAtr: number;
  /** Рост за последние N баров 1h (%) — то же окно, что у momentum-ранга сканера. */
  returnPct24h: number;
  /** Отрыв цены от EMA20(1h) в долях ATR — мера перегрева входа. */
  markAboveEma20Atr: number;
  /** Объём последней 1h-свечи и средний за 20 — данные для AI-чеклиста объёма. */
  lastVol1h: number;
  avgVol20: number;
  volumeConfirmed: boolean;
  slPrice: number;
  tp1Price: number;
  tp2Price: number;
  slPercent: number;
  tp1Percent: number;
  tp2Percent: number;
  /** Итоговый скор стратегии (0..~100). */
  score: number;
  scoreBreakdown: Record<string, number>;
  recentCloses1h: number[];
  recentCloses4h: number[];
  lastCandleOpenTime: number;
  diagnostics: Record<string, number>;
}

export type RegimeResult = RegimeBuySetup | RegimeSkip;

/** P1 (SELL_FIX_PLAN §3): снимок трендовых индикаторов для AI-review открытой позиции. */
export interface ExitIndicatorSnapshot {
  ok: true;
  markPrice: number;
  atr: number;
  atrPercent: number;
  ema20: number;
  ema50: number;
  ema200: number;
  ema20_4h: number;
  ema50_4h: number;
  ema50Slope4h: number;
  rsi14: number;
  rsi14Prev: number;
  adx14: number;
  trend4hUp: boolean;
  recentCloses1h: number[];
  recentCloses4h: number[];
  lastCandleOpenTime: number;
}

export type ExitIndicatorResult =
  | ExitIndicatorSnapshot
  | {
      ok: false;
      reason: 'candles_fetch_failed' | 'insufficient_history' | 'atr_invalid';
    };

/**
 * Стратегия «откат в тренде» (pullback-to-trend):
 *   контекст по 4h, вход на 1h-откате к EMA20 с разворотом.
 *
 * Жёсткие гейты (skip без обсуждения):
 *   • данные: candles_fetch_failed, insufficient_history, atr_invalid, stale_klines;
 *   • low_volatility: ATR/цена ниже минимума;
 *   • downtrend_4h: close 4h ≤ EMA50(4h) или наклон EMA50(4h) отрицательный;
 *   • near_4h_swing_low: цена впритык к 4h swing low — «нож»;
 *   • wide_stop: ATR-стоп шире MAX_SL_PERCENT (сайзинг по риску ломается);
 *   • chase_extended_24h / overextended_above_ema20 / rsi_overbought — анти-chase
 *     гейты (§4 STRATEGY_PROFITABILITY_FIX_PLAN): вход после того, как движение
 *     уже реализовалось, ловит откат, а не тренд;
 *   • low_score: суммарный скор ниже STRATEGY_MIN_SCORE.
 *
 * Скоринг учитывает: согласование 4h (EMA20>EMA50, наклон EMA50), ADX(1h),
 * качество отката к EMA20(1h), разворот RSI, объём, mark vs EMA200(1h),
 * запас до swing low 4h. Каждый фактор виден в scoreBreakdown.
 */
@Injectable()
export class RegimeService {
  private readonly log = new Logger(RegimeService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly publicApi: MexcPublicService,
  ) {}

  private cfgNum(key: string, fallback: number): number {
    const v = this.config.get<number>(key);
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  private cfgBool(key: string, fallback: boolean): boolean {
    const v = this.config.get<boolean>(key);
    return typeof v === 'boolean' ? v : fallback;
  }

  async evaluateBuySetup(symbol: string): Promise<RegimeResult> {
    const emaFast = this.cfgNum('strategy.emaFast', 20);
    const emaSlow = this.cfgNum('strategy.emaSlow', 50);
    const emaLong = this.cfgNum('strategy.emaLong', 200);
    const atrPeriod = this.cfgNum('strategy.atrPeriod', 14);
    const atrSlMult = this.cfgNum('strategy.atrSlMult', 1.0);
    const atrTp1Mult = this.cfgNum('strategy.atrTp1Mult', 1.5);
    const atrTp2Mult = this.cfgNum('strategy.atrTp2Mult', 3.5);
    const swingLookback4h = this.cfgNum('strategy.swingLookback4h', 12);
    const minAtrPct = this.cfgNum('strategy.minAtrPercent', 0.4);
    const maxKlineAgeMin = this.cfgNum('strategy.maxKlineAgeMinutes', 120);
    const volumeConfirm = this.cfgBool('strategy.volumeConfirmation', true);
    const slopeLookback4h = this.cfgNum('strategy.ema50Slope4hLookback', 6);
    const pullbackBufferPct = this.cfgNum(
      'strategy.pullbackEmaBufferPct',
      0.25,
    );
    const maxSlPercent = this.cfgNum('strategy.maxSlPercent', 3.0);
    const minScore = this.cfgNum('strategy.minScore', 55);
    const breakoutLookback = this.cfgNum('strategy.breakoutLookback', 20);
    const momentumEnabled = this.cfgBool('strategy.momentumEntryEnabled', true);
    // Анти-chase гейты (§4 плана прибыльности). 0 = гейт выключен.
    const maxEntryReturn24hPct = this.cfgNum(
      'strategy.maxEntryReturn24hPct',
      8,
    );
    const maxEntryAboveEma20Atr = this.cfgNum(
      'strategy.maxEntryAboveEma20Atr',
      1.5,
    );
    const rsiEntryMax = this.cfgNum('strategy.rsiEntryMax', 70);
    const minEntryAdx = this.cfgNum('strategy.minEntryAdx', 20);
    // Окно доходности берём из конфига сканера: гейт должен считать то же
    // число, что и computeMomentumRank — иначе отбор и отказ говорят о разном.
    const returnLookback = Math.max(
      1,
      Math.round(this.cfgNum('scanner.momentumLookback', 24)),
    );

    const [c1h, c4h] = await Promise.all([
      this.fetchCandles(symbol, '1h', 300),
      this.fetchCandles(symbol, '4h', 200),
    ]);

    if (!c1h.ok) {
      return {
        ok: false,
        reason: 'candles_fetch_failed',
        diagnostics: { interval: '1h', error: c1h.error },
      };
    }
    if (!c4h.ok) {
      return {
        ok: false,
        reason: 'candles_fetch_failed',
        diagnostics: { interval: '4h', error: c4h.error },
      };
    }

    const needed = Math.max(emaLong, atrPeriod * 2, 50);
    if (c1h.candles.length < needed || c4h.candles.length < 50) {
      return {
        ok: false,
        reason: 'insufficient_history',
        diagnostics: {
          candles1h: c1h.candles.length,
          candles4h: c4h.candles.length,
          needed,
        },
      };
    }

    const closes1h = c1h.candles.map((c) => c.close);
    const ema20 = emaLast(closes1h, emaFast);
    const ema50 = emaLast(closes1h, emaSlow);
    const ema200 = emaLast(closes1h, emaLong);
    const rsiArr = rsi(closes1h, 14);
    const rsi14 = rsiArr[rsiArr.length - 1];
    const rsi14Prev = rsiArr[rsiArr.length - 2];
    const adx14 = adxLast(c1h.candles, 14);
    const atr = atrLast(c1h.candles, atrPeriod);

    const closes4h = c4h.candles.map((c) => c.close);
    const ema20_4h = emaLast(closes4h, emaFast);
    const ema50_4h_arr = ema(closes4h, emaSlow);
    const ema50_4h = ema50_4h_arr[ema50_4h_arr.length - 1];
    const slopeIdx = Math.max(
      0,
      ema50_4h_arr.length - 1 - Math.max(1, slopeLookback4h),
    );
    const ema50_4h_back = ema50_4h_arr[slopeIdx] ?? ema50_4h;
    const ema50Slope4h = ema50_4h - ema50_4h_back;

    const swingLow4hVal = swingLow(c4h.candles, swingLookback4h);
    const mark = closes1h[closes1h.length - 1];
    const last1h = c1h.candles[c1h.candles.length - 1];
    const lastCandleOpenTime = last1h?.openTime ?? 0;
    const lastCandleBullish = last1h ? last1h.close > last1h.open : false;
    const close4hLast = closes4h[closes4h.length - 1];

    const atrPercent =
      mark > 0 && Number.isFinite(atr) ? (atr / mark) * 100 : NaN;

    const diagnostics: Record<string, number> = {
      mark,
      ema20,
      ema50,
      ema200,
      ema20_4h,
      ema50_4h,
      ema50Slope4h,
      rsi14,
      rsi14Prev: Number.isFinite(rsi14Prev) ? rsi14Prev : 0,
      adx14,
      atr,
      atrPercent: Number.isFinite(atrPercent) ? atrPercent : 0,
      swingLow4h: swingLow4hVal,
      lastCandleOpenTime,
    };

    if (!(atr > 0)) {
      return { ok: false, reason: 'atr_invalid', diagnostics };
    }

    if (maxKlineAgeMin > 0 && lastCandleOpenTime > 0) {
      const ageMin = (Date.now() - lastCandleOpenTime) / 60_000;
      diagnostics.candleAgeMinutes = Number.isFinite(ageMin) ? ageMin : -1;
      if (ageMin > maxKlineAgeMin + 60) {
        return { ok: false, reason: 'stale_klines', diagnostics };
      }
    }

    if (Number.isFinite(atrPercent) && atrPercent < minAtrPct) {
      diagnostics.minAtrPercent = minAtrPct;
      return { ok: false, reason: 'low_volatility', diagnostics };
    }

    const trend4hUp = close4hLast > ema50_4h && ema50Slope4h >= 0;
    diagnostics.trend4hUp = trend4hUp ? 1 : 0;
    if (!trend4hUp) {
      return { ok: false, reason: 'downtrend_4h', diagnostics };
    }

    if (Number.isFinite(swingLow4hVal) && mark <= swingLow4hVal * 1.003) {
      return { ok: false, reason: 'near_4h_swing_low', diagnostics };
    }

    // A1. Движение уже реализовалось: вход на вершине пампа при 8ч-горизонте
    // сопровождения ловит откат, а не продолжение.
    const pastClose = closes1h[closes1h.length - 1 - returnLookback];
    const returnPct24h =
      Number.isFinite(pastClose) && pastClose > 0
        ? (mark / pastClose - 1) * 100
        : 0;
    diagnostics.returnPct24h = returnPct24h;
    if (maxEntryReturn24hPct > 0 && returnPct24h > maxEntryReturn24hPct) {
      diagnostics.maxEntryReturn24hPct = maxEntryReturn24hPct;
      return { ok: false, reason: 'chase_extended_24h', diagnostics };
    }

    // A2. «Откат в тренде» по определению — вход у EMA20; отрыв на N ATR выше
    // неё — погоня, независимо от скора (потому гейт, а не штраф в скоринге).
    const markAboveEma20Atr = (mark - ema20) / atr;
    diagnostics.markAboveEma20Atr = markAboveEma20Atr;
    if (
      maxEntryAboveEma20Atr > 0 &&
      markAboveEma20Atr > maxEntryAboveEma20Atr
    ) {
      diagnostics.maxEntryAboveEma20Atr = maxEntryAboveEma20Atr;
      return { ok: false, reason: 'overextended_above_ema20', diagnostics };
    }

    // A3. Жёсткий потолок RSI: в скоринге штраф −12 за RSI>70 перекрывался
    // баллами за breakout+emaStack, и перегретые входы проходили порог.
    if (rsiEntryMax > 0 && Number.isFinite(rsi14) && rsi14 > rsiEntryMax) {
      diagnostics.rsiEntryMax = rsiEntryMax;
      return { ok: false, reason: 'rsi_overbought', diagnostics };
    }

    // A4. Пол по силе тренда: вход в вялый тренд (низкий ADX 1h) отрабатывает
    // боковик — цена не доходит до TP и закрывается time-stop у входа около
    // нуля (микро-профит, съедаемый комиссией). Отдельный от сканерного
    // ADX_MIN гейт входа; 0 = выключен. NaN (короткая история) не блокирует —
    // это ловит insufficient_history выше.
    if (minEntryAdx > 0 && Number.isFinite(adx14) && adx14 < minEntryAdx) {
      diagnostics.minEntryAdx = minEntryAdx;
      return { ok: false, reason: 'low_adx', diagnostics };
    }

    const slPrice = mark - atrSlMult * atr;
    const tp1Price = mark + atrTp1Mult * atr;
    const tp2Price = mark + atrTp2Mult * atr;
    const slPercent = ((mark - slPrice) / mark) * 100;
    const tp1Percent = ((tp1Price - mark) / mark) * 100;
    const tp2Percent = ((tp2Price - mark) / mark) * 100;

    if (maxSlPercent > 0 && slPercent > maxSlPercent) {
      diagnostics.slPercent = slPercent;
      diagnostics.maxSlPercent = maxSlPercent;
      return { ok: false, reason: 'wide_stop', diagnostics };
    }

    const last3 = c1h.candles.slice(-3);
    const recentLow3 =
      last3.length > 0
        ? last3.reduce((m, k) => Math.min(m, k.low), Infinity)
        : NaN;

    // Максимум за N предыдущих баров (без текущего) — база детектора пробоя (моментум).
    const priorWindow = c1h.candles.slice(-(breakoutLookback + 1), -1);
    const priorHighN =
      priorWindow.length > 0
        ? priorWindow.reduce((m, k) => Math.max(m, k.high), -Infinity)
        : NaN;
    diagnostics.priorHighN = Number.isFinite(priorHighN) ? priorHighN : 0;

    const volWindow = c1h.candles.slice(-21, -1);
    const vols = volWindow
      .map((c) => c.volume ?? 0)
      .filter((v) => Number.isFinite(v) && v >= 0);
    const avgVol20 =
      vols.length >= 5 ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
    const lastVol1h = last1h.volume ?? 0;
    diagnostics.lastVol = lastVol1h;
    diagnostics.avgVol20 = avgVol20;
    let volumeConfirmed = true;
    if (volumeConfirm && avgVol20 > 0) {
      volumeConfirmed = lastVol1h >= avgVol20;
    }

    const scoring = computeBuyScore({
      mark,
      atr,
      ema20,
      ema200,
      ema20_4h,
      ema50_4h,
      ema50Slope4h,
      adx14,
      rsi14,
      rsi14Prev,
      swingLow4h: swingLow4hVal,
      recentLow3,
      lastCandleBullish,
      volumeConfirm,
      volumeConfirmed,
      pullbackBufferPct,
      ema50,
      priorHighN,
      momentumEnabled,
    });

    diagnostics.score = scoring.score;
    diagnostics.pullbackDepthAtr = scoring.pullbackDepthAtr;
    for (const [k, v] of Object.entries(scoring.breakdown)) {
      diagnostics[`score_${k}`] = v;
    }

    if (scoring.score < minScore) {
      diagnostics.minScore = minScore;
      return { ok: false, reason: 'low_score', diagnostics };
    }

    return {
      ok: true,
      markPrice: mark,
      atr,
      atrPercent: Number.isFinite(atrPercent) ? atrPercent : 0,
      ema20,
      ema50,
      ema200,
      ema20_4h,
      ema50_4h,
      ema50Slope4h,
      rsi14,
      rsi14Prev: Number.isFinite(rsi14Prev) ? rsi14Prev : rsi14,
      adx14,
      swingLow4h: swingLow4hVal,
      trend4hUp,
      pullbackDepthAtr: scoring.pullbackDepthAtr,
      returnPct24h,
      markAboveEma20Atr,
      lastVol1h,
      avgVol20,
      volumeConfirmed,
      slPrice,
      tp1Price,
      tp2Price,
      slPercent,
      tp1Percent,
      tp2Percent,
      score: scoring.score,
      scoreBreakdown: scoring.breakdown,
      recentCloses1h: closes1h.slice(-20),
      recentCloses4h: closes4h.slice(-10),
      lastCandleOpenTime,
      diagnostics,
    };
  }

  /**
   * K4: механический BTC-режим-гейт входов. Risk-off, если BTC ниже EMA50(4h) И
   * наклон EMA50(4h) вниз, ЛИБО суточное изменение BTC ниже порога. Fail-open:
   * при сбое котировок / недостатке истории гейт НЕ блокирует (решает стратегия).
   */
  async evaluateBtcRegime(): Promise<{
    riskOff: boolean;
    reason: string | null;
    details: Record<string, number>;
  }> {
    if (!this.cfgBool('strategy.btcRegimeGateEnabled', true)) {
      return { riskOff: false, reason: null, details: {} };
    }
    const symbol =
      this.config.get<string>('strategy.btcRegimeSymbol') ?? 'BTCUSDT';
    const slopeLookback = Math.max(
      1,
      Math.round(this.cfgNum('strategy.ema50Slope4hLookback', 6)),
    );
    const change24hMinPct = this.cfgNum(
      'strategy.btcRegimeChange24hMinPct',
      -3,
    );
    // EMA50(4h) требует ≥50 баров + запас на наклон и на 24h-изменение (≈6 баров).
    const limit = Math.max(60, 50 + slopeLookback + 6);
    const res = await this.fetchCandles(symbol, '4h', limit);
    if (!res.ok || res.candles.length < 50 + slopeLookback) {
      return { riskOff: false, reason: null, details: {} };
    }
    const closes = res.candles.map((c) => c.close);
    const emaSeries = ema(closes, 50);
    const ema50Now = emaSeries[emaSeries.length - 1];
    const ema50Prev = emaSeries[emaSeries.length - 1 - slopeLookback];
    const price = closes[closes.length - 1];
    // 24h ≈ 6 свечей 4h назад.
    const idx24 = closes.length - 1 - 6;
    const price24hAgo = idx24 >= 0 ? closes[idx24] : price;
    const change24hPct =
      price24hAgo > 0 ? ((price - price24hAgo) / price24hAgo) * 100 : 0;
    const details = { price, ema50: ema50Now, ema50Prev, change24hPct };
    if (price < ema50Now && ema50Now < ema50Prev) {
      return { riskOff: true, reason: 'btc_below_ema50_4h_down', details };
    }
    if (change24hPct < change24hMinPct) {
      return { riskOff: true, reason: 'btc_change24h', details };
    }
    return { riskOff: false, reason: null, details };
  }

  /**
   * P1 (SELL_FIX_PLAN §3): снимок трендовых индикаторов для AI-review ОТКРЫТОЙ
   * позиции. НЕ переиспользует evaluateBuySetup — там downtrend_4h/wide_stop/
   * low_score и т.п. означают «не входить», а при сопровождении позиции ИИ
   * должен УВИДЕТЬ именно эти условия, а не получить skip без данных. Метод
   * умышленно дублирует вычисление EMA/RSI/ADX/ATR/trend4hUp из
   * evaluateBuySetup — изолированное дополнение не трогает протестированный
   * фильтр входа (regime.service.spec.ts).
   */
  async getExitIndicators(symbol: string): Promise<ExitIndicatorResult> {
    const emaFast = this.cfgNum('strategy.emaFast', 20);
    const emaSlow = this.cfgNum('strategy.emaSlow', 50);
    const emaLong = this.cfgNum('strategy.emaLong', 200);
    const atrPeriod = this.cfgNum('strategy.atrPeriod', 14);
    const slopeLookback4h = this.cfgNum('strategy.ema50Slope4hLookback', 6);

    const [c1h, c4h] = await Promise.all([
      this.fetchCandles(symbol, '1h', 300),
      this.fetchCandles(symbol, '4h', 200),
    ]);
    if (!c1h.ok || !c4h.ok)
      return { ok: false, reason: 'candles_fetch_failed' };

    const needed = Math.max(emaLong, atrPeriod * 2, 50);
    if (c1h.candles.length < needed || c4h.candles.length < 50) {
      return { ok: false, reason: 'insufficient_history' };
    }

    const closes1h = c1h.candles.map((c) => c.close);
    const ema20 = emaLast(closes1h, emaFast);
    const ema50 = emaLast(closes1h, emaSlow);
    const ema200 = emaLast(closes1h, emaLong);
    const rsiArr = rsi(closes1h, 14);
    const rsi14 = rsiArr[rsiArr.length - 1];
    const rsi14Prev = rsiArr[rsiArr.length - 2];
    const adx14 = adxLast(c1h.candles, 14);
    const atr = atrLast(c1h.candles, atrPeriod);
    if (!(atr > 0)) return { ok: false, reason: 'atr_invalid' };

    const closes4h = c4h.candles.map((c) => c.close);
    const ema20_4h = emaLast(closes4h, emaFast);
    const ema50_4h_arr = ema(closes4h, emaSlow);
    const ema50_4h = ema50_4h_arr[ema50_4h_arr.length - 1];
    const slopeIdx = Math.max(
      0,
      ema50_4h_arr.length - 1 - Math.max(1, slopeLookback4h),
    );
    const ema50_4h_back = ema50_4h_arr[slopeIdx] ?? ema50_4h;
    const ema50Slope4h = ema50_4h - ema50_4h_back;
    const close4hLast = closes4h[closes4h.length - 1];
    const trend4hUp = close4hLast > ema50_4h && ema50Slope4h >= 0;

    const mark = closes1h[closes1h.length - 1];
    const last1h = c1h.candles[c1h.candles.length - 1];
    const lastCandleOpenTime = last1h?.openTime ?? 0;
    const atrPercent = mark > 0 ? (atr / mark) * 100 : 0;

    return {
      ok: true,
      markPrice: mark,
      atr,
      atrPercent,
      ema20,
      ema50,
      ema200,
      ema20_4h,
      ema50_4h,
      ema50Slope4h,
      rsi14,
      rsi14Prev: Number.isFinite(rsi14Prev) ? rsi14Prev : rsi14,
      adx14,
      trend4hUp,
      recentCloses1h: closes1h.slice(-20),
      recentCloses4h: closes4h.slice(-10),
      lastCandleOpenTime,
    };
  }

  private async fetchCandles(
    symbol: string,
    interval: '1h' | '4h',
    limit: number,
  ): Promise<
    { ok: true; candles: KlineCandle[] } | { ok: false; error: string }
  > {
    const res = await this.publicApi.getKlines({ symbol, interval, limit });
    if (!res.ok) {
      this.log.warn(`regime klines ${symbol} ${interval}: ${res.error}`);
      return { ok: false, error: res.error };
    }
    const candles = res.data
      .map(parseBinanceKline)
      .filter((c): c is KlineCandle => c != null);
    return { ok: true, candles };
  }
}

interface ScoreInput {
  mark: number;
  atr: number;
  ema20: number;
  ema200: number;
  ema20_4h: number;
  ema50_4h: number;
  ema50Slope4h: number;
  adx14: number;
  rsi14: number;
  rsi14Prev: number;
  swingLow4h: number;
  recentLow3: number;
  lastCandleBullish: boolean;
  volumeConfirm: boolean;
  volumeConfirmed: boolean;
  pullbackBufferPct: number;
  /** EMA50(1h) для проверки стека EMA20>EMA50>EMA200 (моментум). */
  ema50?: number;
  /** Максимум за N предыдущих баров — детектор пробоя (моментум). */
  priorHighN?: number;
  /** Включён ли моментум-профиль скоринга (пробой/ускорение). По умолчанию да. */
  momentumEnabled?: boolean;
}

/**
 * Скоринг качества входа в «откат в тренде». Веса откалиброваны под активный
 * режим (порог входа ~55). Сумма положительных факторов ≈ 105, штраф RSI до −15.
 */
export function computeBuyScore(i: ScoreInput): {
  score: number;
  breakdown: Record<string, number>;
  pullbackDepthAtr: number;
} {
  const breakdown: Record<string, number> = {};
  const atrSafe = i.atr > 0 ? i.atr : 1e-9;

  breakdown.trend4h = i.ema20_4h > i.ema50_4h ? 15 : 7;

  const slopePct = i.ema50_4h > 0 ? (i.ema50Slope4h / i.ema50_4h) * 100 : 0;
  breakdown.slope4h = clampRound(slopePct * 10, 0, 10);

  breakdown.adx =
    i.adx14 >= 30 ? 15 : i.adx14 >= 20 ? 12 : i.adx14 >= 15 ? 7 : 0;

  const pullbackDepthAtr =
    Number.isFinite(i.recentLow3) && Number.isFinite(i.ema20)
      ? (i.ema20 - i.recentLow3) / atrSafe
      : 0;
  const markAboveEma20Atr = (i.mark - i.ema20) / atrSafe;
  const touched =
    Number.isFinite(i.recentLow3) &&
    i.recentLow3 <= i.ema20 * (1 + i.pullbackBufferPct / 100);
  let pullbackPts: number;
  if (touched && i.mark > i.ema20) {
    pullbackPts =
      markAboveEma20Atr <= 1.0 ? 25 : markAboveEma20Atr <= 1.8 ? 16 : 8;
  } else if (touched) {
    pullbackPts = i.lastCandleBullish ? 12 : 4;
  } else {
    pullbackPts = markAboveEma20Atr <= 2.5 ? 6 : 0;
  }
  breakdown.pullback = pullbackPts;

  const rsiRising = Number.isFinite(i.rsi14Prev) && i.rsi14 > i.rsi14Prev;
  let rsiPts: number;
  if (i.rsi14 > 70)
    rsiPts = -12; // перекупленность — штраф
  else if (i.rsi14 >= 38 && i.rsi14 <= 52)
    rsiPts = rsiRising ? 20 : 8; // откат с разворотом вверх
  else if (i.rsi14 > 52 && i.rsi14 <= 60) rsiPts = rsiRising ? 14 : 6;
  else if (i.rsi14 > 60 && i.rsi14 <= 70)
    rsiPts = rsiRising ? 10 : 4; // моментум-зона (растущий RSI)
  else rsiPts = 5;
  breakdown.rsi = rsiPts;

  breakdown.volume = !i.volumeConfirm ? 7 : i.volumeConfirmed ? 7 : 0;

  breakdown.ema200 = i.mark > i.ema200 ? 8 : 0;

  // Моментум: стек EMA20>EMA50>EMA200 (сила восходящего порядка средних).
  const ema50v = i.ema50;
  breakdown.emaStack =
    ema50v != null && Number.isFinite(ema50v)
      ? i.ema20 > ema50v && ema50v > i.ema200
        ? 10
        : i.ema20 > ema50v
          ? 5
          : 0
      : 0;

  // Моментум: пробой N-барного максимума (или подход к нему в пределах 0.3 ATR).
  let breakoutPts = 0;
  if (
    i.momentumEnabled !== false &&
    Number.isFinite(i.priorHighN ?? NaN) &&
    (i.priorHighN ?? 0) > 0
  ) {
    const priorHigh = i.priorHighN as number;
    if (i.mark >= priorHigh) breakoutPts = 15;
    else if ((priorHigh - i.mark) / atrSafe <= 0.3) breakoutPts = 8;
  }
  breakdown.breakout = breakoutPts;

  const swingBufferAtr =
    Number.isFinite(i.swingLow4h) && i.swingLow4h > 0
      ? (i.mark - i.swingLow4h) / atrSafe
      : 99;
  breakdown.swingBuffer =
    swingBufferAtr >= 1 ? 5 : swingBufferAtr >= 0.5 ? 2 : 0;

  const score = Object.values(breakdown).reduce((a, b) => a + b, 0);
  return { score, breakdown, pullbackDepthAtr };
}

function clampRound(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, Math.round(v)));
}
