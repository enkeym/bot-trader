/**
 * Чистые функции для режима roundtrip Spot (учёт позиции, округление лота).
 * Биржа-агностик: используется адаптером Bybit и торговым ядром.
 */

export type LotSizeFilter = {
  minQty: number;
  stepSize: number;
};

/**
 * Относительный допуск для гашения ошибки представления double перед Math.floor.
 * Шум двоичной дроби — порядка 1e-16 относительных единиц (8.03/0.01 в double
 * равно 802.9999999999999), а любая осмысленная разница между значением и
 * границей шага на порядки больше. 1e-12 надёжно разделяет эти два случая:
 * шум поглощается, реальный недобор до следующего шага — нет.
 */
const FLOOR_REL_EPS = 1e-12;

/** Math.floor с поправкой на FP-шум: 802.9999999999999 → 803, но 802.9 → 802. */
function floorWithEps(scaled: number): number {
  const eps = Math.max(Math.abs(scaled), 1) * FLOOR_REL_EPS;
  return Math.floor(scaled + eps);
}

/** Кол-во знаков после запятой у шага лота: 0.01 → 2, 1 → 0, 1e-7 → 7. */
function decimalPlaces(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const s = step.toString();
  const exp = s.match(/e-(\d+)$/);
  if (exp) return parseInt(exp[1], 10);
  const frac = s.split('.')[1];
  return frac ? frac.length : 0;
}

/**
 * Округление вниз к кратности stepSize (шаг лота базового актива).
 * Результат приводится к scale шага: без этого 24 × 0.1 в double даёт
 * 2.4000000000000004 — MEXC отвечает на такое 'amount scale is invalid'.
 */
export function floorToLotSize(qty: number, stepSize: number): number {
  if (stepSize <= 0 || !Number.isFinite(qty) || qty <= 0) return 0;
  const steps = floorWithEps(qty / stepSize);
  if (steps <= 0) return 0;
  return Number((steps * stepSize).toFixed(decimalPlaces(stepSize)));
}

/**
 * Округляет вниз до N знаков после запятой (scale), не вверх — чтобы не
 * превысить рассчитанный кэп/баланс. Используется для quoteOrderQty на MEXC,
 * где превышение допустимого scale возвращает 'amount scale is invalid'.
 */
export function floorToDecimals(value: number, decimals: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const d = Math.max(0, Math.floor(decimals));
  const factor = 10 ** d;
  return Number((floorWithEps(value * factor) / factor).toFixed(d));
}

/**
 * Объём для MARKET SELL: не больше free и tracked, не ниже minQty после округления.
 */
export function computeSellQuantity(params: {
  freeBtc: number;
  trackedBtc: number;
  lot: LotSizeFilter;
}): { quantity: number; skipReason?: string } {
  const cap = Math.min(params.freeBtc, params.trackedBtc);
  if (cap < params.lot.minQty) {
    return {
      quantity: 0,
      skipReason: `объём min(free, tracked)=${cap} < minQty=${params.lot.minQty}`,
    };
  }
  const q = floorToLotSize(cap, params.lot.stepSize);
  if (q < params.lot.minQty) {
    return {
      quantity: 0,
      skipReason: `после округления к stepSize=${params.lot.stepSize} получилось ${q} < minQty`,
    };
  }
  return { quantity: q };
}

/**
 * То же, что computeSellQuantity, плюс фильтр min notional спота
 * (оценка: quantity × markPriceUsdt).
 */
export function computeSellQuantityRespectingMinNotional(params: {
  freeBtc: number;
  trackedBtc: number;
  lot: LotSizeFilter;
  /** Цена в валюте котировки за 1 единицу базы (USDT/SOL, RUB/USDT, …). */
  markPriceQuote: number;
  minNotionalQuote: number;
}): {
  quantity: number;
  skipReason?: string;
  /** Позиция по лоту есть, но сделка на бирже будет отклонена из‑за min notional */
  belowMinNotional?: boolean;
  /**
   * Единый признак «непродаваемой пыли»: запрошенный объём невозможно исполнить —
   * либо min(free, tracked) < minQty / после floor к stepSize < minQty,
   * либо notional < minNotional. Ставится в ЛЮБОМ из этих случаев (в отличие от
   * belowMinNotional, который только про notional). Потребитель использует его,
   * чтобы закрыть позицию как пыль, а не залипнуть в вечном skip.
   */
  dust?: boolean;
} {
  const base = computeSellQuantity({
    freeBtc: params.freeBtc,
    trackedBtc: params.trackedBtc,
    lot: params.lot,
  });
  if (base.quantity <= 0) {
    return { quantity: 0, skipReason: base.skipReason, dust: true };
  }
  const { markPriceQuote, minNotionalQuote } = params;
  if (!(markPriceQuote > 0) || !(minNotionalQuote > 0)) {
    return { quantity: base.quantity };
  }
  const notional = base.quantity * markPriceQuote;
  if (notional + 1e-12 < minNotionalQuote) {
    return {
      quantity: 0,
      skipReason: `notional≈${notional.toFixed(4)} < minNotional=${minNotionalQuote} (qty=${base.quantity})`,
      belowMinNotional: true,
      dust: true,
    };
  }
  return { quantity: base.quantity };
}

/**
 * Позиция «непродаваемая пыль»: остаток нельзя исполнить на бирже, поэтому его
 * нельзя и сопровождать (§5.1 п.2 плана аудита). Условие «позиция открыта» —
 * tracked ≥ minQty И tracked×цена ≥ minNotional, а не tracked > 1e-12.
 */
export function isDustPosition(params: {
  trackedBase: number;
  markPriceQuote: number;
  lot: LotSizeFilter;
  minNotionalQuote: number;
}): boolean {
  const { trackedBase, markPriceQuote, lot, minNotionalQuote } = params;
  if (!(trackedBase > 0)) return false;
  if (trackedBase < lot.minQty) return true;
  if (floorToLotSize(trackedBase, lot.stepSize) < lot.minQty) return true;
  if (
    minNotionalQuote > 0 &&
    markPriceQuote > 0 &&
    trackedBase * markPriceQuote + 1e-12 < minNotionalQuote
  ) {
    return true;
  }
  return false;
}

const BALANCE_DIV_EPS = 1e-10;

/**
 * Расхождение free базы и учётной позиции для roundtrip.
 * Блокируем только если на Spot **не хватает** свободной базы относительно учёта
 * (продажа идёт на min(free, tracked)). Лишний free той же монеты не блокирует.
 */
export function balanceDivergenceBlocksRoundtrip(params: {
  freeBase: number;
  trackedBase: number;
  maxDivergencePct: number;
}): { block: boolean; deviationPct: number } {
  const { freeBase, trackedBase, maxDivergencePct } = params;
  if (!(maxDivergencePct > 0) || !(trackedBase > 1e-18)) {
    return { block: false, deviationPct: 0 };
  }
  if (freeBase + BALANCE_DIV_EPS >= trackedBase) {
    return { block: false, deviationPct: 0 };
  }
  const denom = Math.max(trackedBase, freeBase, 1e-12);
  const deviationPct = (Math.abs(freeBase - trackedBase) / denom) * 100;
  return {
    block: deviationPct > maxDivergencePct,
    deviationPct,
  };
}

/** Итоговый тейк: max(конфиг, мин. порог, оценка комиссии круга), если соответствующие > 0. */
export function effectiveTakeProfitPercent(params: {
  configuredPercent: number;
  minPercent: number;
  assumedRoundtripFeePercent: number;
}): number {
  let v = params.configuredPercent;
  if (params.minPercent > 0) {
    v = Math.max(v, params.minPercent);
  }
  if (params.assumedRoundtripFeePercent > 0) {
    v = Math.max(v, params.assumedRoundtripFeePercent);
  }
  return v;
}

export function priceHitsTakeProfit(params: {
  markPrice: number;
  avgEntryUsdt: number;
  takeProfitPercent: number;
}): boolean {
  const { markPrice, avgEntryUsdt, takeProfitPercent } = params;
  if (!(avgEntryUsdt > 0) || !(markPrice > 0)) return false;
  const threshold = avgEntryUsdt * (1 + takeProfitPercent / 100);
  return markPrice >= threshold;
}

/** Стоп-лосс: цена ниже средней на stopLossPercent % (stopLossPercent > 0). */
export function priceHitsStopLoss(params: {
  markPrice: number;
  avgEntryUsdt: number;
  stopLossPercent: number;
}): boolean {
  const { markPrice, avgEntryUsdt, stopLossPercent } = params;
  if (!(stopLossPercent > 0) || !(avgEntryUsdt > 0) || !(markPrice > 0)) {
    return false;
  }
  const threshold = avgEntryUsdt * (1 - stopLossPercent / 100);
  return markPrice <= threshold;
}

/** Макс. марк-цена по открытой позиции (монотонный пик). */
export function computePeakMarkPrice(params: {
  trackedBtc: number;
  prevPeakMarkUsdt: number;
  markPrice: number;
}): number {
  const { trackedBtc, prevPeakMarkUsdt, markPrice } = params;
  if (!(trackedBtc > 0) || !(markPrice > 0)) return 0;
  if (prevPeakMarkUsdt > 0) {
    return Math.max(prevPeakMarkUsdt, markPrice);
  }
  return markPrice;
}

/**
 * Аварийный выход: цена упала на drawdownPercent % от пика (пик > 0).
 * drawdownPercent > 0.
 */
export function priceHitsEmergencyDrawdown(params: {
  markPrice: number;
  peakMarkUsdt: number;
  drawdownPercent: number;
}): boolean {
  const { markPrice, peakMarkUsdt, drawdownPercent } = params;
  if (!(drawdownPercent > 0) || !(peakMarkUsdt > 0) || !(markPrice > 0)) {
    return false;
  }
  const threshold = peakMarkUsdt * (1 - drawdownPercent / 100);
  return markPrice <= threshold;
}

/** После BUY: новая средняя и tracked BTC. */
export function applyBuyFill(params: {
  trackedBtc: number;
  avgEntryUsdt: number;
  executedBtc: number;
  quoteUsdtSpent: number;
}): { trackedBtc: number; avgEntryUsdt: number } {
  const { executedBtc, quoteUsdtSpent } = params;
  if (!(executedBtc > 0) || !(quoteUsdtSpent > 0)) {
    return { trackedBtc: params.trackedBtc, avgEntryUsdt: params.avgEntryUsdt };
  }
  const oldT = params.trackedBtc;
  const oldAvg = params.avgEntryUsdt;
  const newT = oldT + executedBtc;
  if (newT <= 0) {
    return { trackedBtc: 0, avgEntryUsdt: 0 };
  }
  const newAvg =
    oldT <= 0
      ? quoteUsdtSpent / executedBtc
      : (oldAvg * oldT + quoteUsdtSpent) / newT;
  return { trackedBtc: newT, avgEntryUsdt: newAvg };
}

/** После SELL: уменьшение tracked; средняя не меняется при частичной продаже. */
export function applySellFill(params: {
  trackedBtc: number;
  avgEntryUsdt: number;
  soldBtc: number;
}): { trackedBtc: number; avgEntryUsdt: number } {
  const sold = Math.min(params.soldBtc, params.trackedBtc);
  const newT = params.trackedBtc - sold;
  if (newT <= 1e-12) {
    return { trackedBtc: 0, avgEntryUsdt: 0 };
  }
  return { trackedBtc: newT, avgEntryUsdt: params.avgEntryUsdt };
}
