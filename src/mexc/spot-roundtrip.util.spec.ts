import {
  balanceDivergenceBlocksRoundtrip,
  computePeakMarkPrice,
  computeSellQuantityRespectingMinNotional,
  effectiveTakeProfitPercent,
  floorToDecimals,
  floorToLotSize,
  isDustPosition,
  priceHitsEmergencyDrawdown,
} from './spot-roundtrip.util';

/**
 * Класс ошибки «amount scale is invalid» / потери шага лота: наивный
 * Math.floor(qty / step) в double даёт 8.03/0.01 = 802.9999999999999 → 8.02,
 * а 24 × 0.1 = 2.4000000000000004 (16 знаков) — биржа отвергает и то, и другое.
 */
describe('округление количеств по фильтрам символа', () => {
  it('floorToLotSize: FP-шум не съедает целый шаг лота', () => {
    expect(floorToLotSize(8.03, 0.01)).toBe(8.03);
    expect(floorToLotSize(0.29, 0.01)).toBe(0.29);
    expect(floorToLotSize(2.4, 0.1)).toBe(2.4);
  });

  it('floorToLotSize: результат не тянет FP-хвост за scale шага', () => {
    // 24 × 0.1 в double = 2.4000000000000004 — MEXC такое отвергает.
    expect(String(floorToLotSize(2.4, 0.1))).toBe('2.4');
    expect(String(floorToLotSize(0.3, 0.1))).toBe('0.3');
  });

  it('floorToLotSize: реальный недобор до шага всё ещё округляется вниз', () => {
    expect(floorToLotSize(8.029, 0.01)).toBe(8.02);
    expect(floorToLotSize(1234.5, 1)).toBe(1234);
  });

  it('floorToLotSize: шаг 1 (baseSizePrecision="0" → fallback) даёт целые единицы', () => {
    expect(floorToLotSize(15.9, 1)).toBe(15);
    expect(floorToLotSize(0.9, 1)).toBe(0);
  });

  it('floorToLotSize: невалидный шаг/количество → 0', () => {
    expect(floorToLotSize(1, 0)).toBe(0);
    expect(floorToLotSize(NaN, 0.01)).toBe(0);
    expect(floorToLotSize(-1, 0.01)).toBe(0);
  });

  it('floorToDecimals: quoteAssetPrecision=0 (BTCUSDT) не округляет ВВЕРХ за кэп', () => {
    expect(floorToDecimals(105.9999999, 0)).toBe(105);
    expect(floorToDecimals(106, 0)).toBe(106);
  });

  it('floorToDecimals: обычный scale режет хвост вниз', () => {
    expect(floorToDecimals(12.3456789, 2)).toBe(12.34);
    expect(floorToDecimals(8.03, 8)).toBe(8.03);
  });

  it('floorToDecimals: невалидное значение → 0', () => {
    expect(floorToDecimals(0, 2)).toBe(0);
    expect(floorToDecimals(NaN, 2)).toBe(0);
  });
});

describe('spot-roundtrip.util emergency & sizing', () => {
  it('balanceDivergenceBlocksRoundtrip: extra free does not block', () => {
    const r = balanceDivergenceBlocksRoundtrip({
      freeBase: 5.91,
      trackedBase: 0.234,
      maxDivergencePct: 3,
    });
    expect(r.block).toBe(false);
    expect(r.deviationPct).toBe(0);
  });

  it('balanceDivergenceBlocksRoundtrip: short free vs tracked blocks when over threshold', () => {
    const r = balanceDivergenceBlocksRoundtrip({
      freeBase: 0.05,
      trackedBase: 1,
      maxDivergencePct: 3,
    });
    expect(r.block).toBe(true);
    expect(r.deviationPct).toBeCloseTo(95, 5);
  });

  it('balanceDivergenceBlocksRoundtrip: small shortfall under threshold does not block', () => {
    const r = balanceDivergenceBlocksRoundtrip({
      freeBase: 0.98,
      trackedBase: 1,
      maxDivergencePct: 3,
    });
    expect(r.block).toBe(false);
    expect(r.deviationPct).toBeCloseTo(2, 5);
  });

  it('effectiveTakeProfitPercent', () => {
    expect(
      effectiveTakeProfitPercent({
        configuredPercent: 0.15,
        minPercent: 0,
        assumedRoundtripFeePercent: 0,
      }),
    ).toBe(0.15);
    expect(
      effectiveTakeProfitPercent({
        configuredPercent: 0.15,
        minPercent: 0.3,
        assumedRoundtripFeePercent: 0,
      }),
    ).toBe(0.3);
    expect(
      effectiveTakeProfitPercent({
        configuredPercent: 0.5,
        minPercent: 0,
        assumedRoundtripFeePercent: 0.22,
      }),
    ).toBe(0.5);
    expect(
      effectiveTakeProfitPercent({
        configuredPercent: 0.15,
        minPercent: 0.25,
        assumedRoundtripFeePercent: 0.28,
      }),
    ).toBe(0.28);
  });

  it('computePeakMarkPrice', () => {
    expect(
      computePeakMarkPrice({
        trackedBtc: 0,
        prevPeakMarkUsdt: 100,
        markPrice: 105,
      }),
    ).toBe(0);
    expect(
      computePeakMarkPrice({
        trackedBtc: 0.1,
        prevPeakMarkUsdt: 0,
        markPrice: 100,
      }),
    ).toBe(100);
    expect(
      computePeakMarkPrice({
        trackedBtc: 0.1,
        prevPeakMarkUsdt: 100,
        markPrice: 105,
      }),
    ).toBe(105);
  });

  it('priceHitsEmergencyDrawdown', () => {
    expect(
      priceHitsEmergencyDrawdown({
        markPrice: 94,
        peakMarkUsdt: 100,
        drawdownPercent: 5,
      }),
    ).toBe(true);
    expect(
      priceHitsEmergencyDrawdown({
        markPrice: 96,
        peakMarkUsdt: 100,
        drawdownPercent: 5,
      }),
    ).toBe(false);
  });

  it('computeSellQuantityRespectingMinNotional rejects dust', () => {
    const lot = { minQty: 0.00001, stepSize: 0.00001 };
    const r = computeSellQuantityRespectingMinNotional({
      freeBtc: 1,
      trackedBtc: 0.00001,
      lot,
      markPriceQuote: 70_000,
      minNotionalQuote: 5,
    });
    expect(r.quantity).toBe(0);
    expect(r.belowMinNotional).toBe(true);
  });

  it('computeSellQuantityRespectingMinNotional allows above min notional', () => {
    const lot = { minQty: 0.00001, stepSize: 0.00001 };
    const r = computeSellQuantityRespectingMinNotional({
      freeBtc: 1,
      trackedBtc: 0.001,
      lot,
      markPriceQuote: 70_000,
      minNotionalQuote: 5,
    });
    expect(r.quantity).toBe(0.001);
    expect(r.belowMinNotional).toBeUndefined();
  });

  // P0-1: единый признак dust для случаев minQty И minNotional.
  it('dust=true при min(free,tracked) < minQty (кейс XMR из лога)', () => {
    const r = computeSellQuantityRespectingMinNotional({
      freeBtc: 0.00095,
      trackedBtc: 0.00095,
      lot: { minQty: 0.001, stepSize: 0.001 },
      markPriceQuote: 333,
      minNotionalQuote: 1,
    });
    expect(r.quantity).toBe(0);
    expect(r.dust).toBe(true);
  });

  it('dust=true при провале minNotional', () => {
    const r = computeSellQuantityRespectingMinNotional({
      freeBtc: 1,
      trackedBtc: 0.00001,
      lot: { minQty: 0.00001, stepSize: 0.00001 },
      markPriceQuote: 70_000,
      minNotionalQuote: 5,
    });
    expect(r.quantity).toBe(0);
    expect(r.dust).toBe(true);
    expect(r.belowMinNotional).toBe(true);
  });

  it('dust не ставится для продаваемого объёма', () => {
    const r = computeSellQuantityRespectingMinNotional({
      freeBtc: 1,
      trackedBtc: 0.001,
      lot: { minQty: 0.00001, stepSize: 0.00001 },
      markPriceQuote: 70_000,
      minNotionalQuote: 5,
    });
    expect(r.quantity).toBe(0.001);
    expect(r.dust).toBeUndefined();
  });
});

describe('isDustPosition — непродаваемый остаток', () => {
  const lot = { minQty: 0.001, stepSize: 0.001 };

  it('остаток ниже minQty — пыль (кейс XMR)', () => {
    expect(
      isDustPosition({
        trackedBase: 0.00095,
        markPriceQuote: 333,
        lot,
        minNotionalQuote: 1,
      }),
    ).toBe(true);
  });

  it('остаток выше minQty, но ниже minNotional — пыль', () => {
    expect(
      isDustPosition({
        trackedBase: 0.002,
        markPriceQuote: 1,
        lot,
        minNotionalQuote: 10,
      }),
    ).toBe(true);
  });

  it('нормальная позиция — не пыль', () => {
    expect(
      isDustPosition({
        trackedBase: 0.5,
        markPriceQuote: 333,
        lot,
        minNotionalQuote: 5,
      }),
    ).toBe(false);
  });

  it('нулевой/отрицательный tracked — не пыль (позиции нет)', () => {
    expect(
      isDustPosition({
        trackedBase: 0,
        markPriceQuote: 333,
        lot,
        minNotionalQuote: 5,
      }),
    ).toBe(false);
  });
});
