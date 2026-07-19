import { computeMomentumRank, returnScore } from './symbol-scanner.service';
import type { KlineCandle } from '../market/market-stats.util';

function makeCandles(
  n: number,
  gen: (i: number) => { c: number; range: number },
): KlineCandle[] {
  const out: KlineCandle[] = [];
  for (let i = 0; i < n; i++) {
    const { c, range } = gen(i);
    out.push({
      openTime: i * 3600_000,
      open: c - range / 2,
      high: c + range,
      low: c - range,
      close: c,
      volume: 100 + (i % 5),
    });
  }
  return out;
}

const opts = {
  lookback: 24,
  slopeLookback: 6,
  minAtrPercent: 0.4,
  adxFloor: 14,
};

describe('computeMomentumRank', () => {
  it('устойчивый рост → ok, положительный скор', () => {
    const candles = makeCandles(120, (i) => ({ c: 100 + i * 0.6, range: 0.6 }));
    const r = computeMomentumRank({ candles, ...opts });
    expect(r.ok).toBe(true);
    expect(r.score).toBeGreaterThan(0);
    expect(r.returnPct).toBeGreaterThan(0);
    expect(r.adx).toBeGreaterThanOrEqual(opts.adxFloor);
  });

  it('падающий тренд → отсев (not_rising)', () => {
    const candles = makeCandles(120, (i) => ({ c: 200 - i * 0.6, range: 0.6 }));
    const r = computeMomentumRank({ candles, ...opts });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_rising');
  });

  it('мало истории → отсев (insufficient_history)', () => {
    const candles = makeCandles(30, (i) => ({ c: 100 + i * 0.6, range: 0.6 }));
    const r = computeMomentumRank({ candles, ...opts });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('insufficient_history');
  });

  // B1: параболические кандидаты не должны занимать слоты оценки.
  it('доходность выше потолка → отсев (parabolic_return)', () => {
    const candles = makeCandles(120, (i) => ({ c: 100 * 1.02 ** i, range: 1 }));
    const r = computeMomentumRank({ candles, ...opts, maxReturnPct: 10 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('parabolic_return');
    // Тот же кандидат при выключенном потолке проходит — гейт, а не побочный эффект.
    expect(computeMomentumRank({ candles, ...opts, maxReturnPct: 0 }).ok).toBe(
      true,
    );
  });

  it('ATR% выше потолка → отсев (atr_too_high)', () => {
    const candles = makeCandles(120, (i) => ({ c: 100 + i * 0.05, range: 9 }));
    const r = computeMomentumRank({ candles, ...opts, maxAtrPercent: 4 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('atr_too_high');
  });
});

describe('returnScore (B2: горб вместо монотонного роста)', () => {
  const maxReturnPct = 10;

  it('баллы не растут монотонно с доходностью', () => {
    expect(returnScore(4, maxReturnPct)).toBeGreaterThan(
      returnScore(9, maxReturnPct),
    );
    expect(returnScore(4, maxReturnPct)).toBeGreaterThan(
      returnScore(0.5, maxReturnPct),
    );
  });

  it('умеренный импульс ранжируется выше входа на хаях', () => {
    expect(returnScore(4, maxReturnPct)).toBeGreaterThan(
      returnScore(10, maxReturnPct),
    );
  });

  it('к порогу дисквалификации вклад падает до нуля', () => {
    expect(returnScore(maxReturnPct, maxReturnPct)).toBe(0);
    expect(returnScore(0, maxReturnPct)).toBe(0);
    expect(returnScore(-5, maxReturnPct)).toBe(0);
  });
});
