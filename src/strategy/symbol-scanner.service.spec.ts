import { computeMomentumRank } from './symbol-scanner.service';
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
});
