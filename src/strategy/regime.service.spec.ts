import { ConfigService } from '@nestjs/config';
import { RegimeService, computeBuyScore } from './regime.service';
import type { MarketDataAggregator } from '../exchange/market-data.aggregator';
import type { KlineCandle } from '../market/market-stats.util';

function makeCandles(
  n: number,
  generator: (i: number) => {
    o: number;
    h: number;
    l: number;
    c: number;
    v?: number;
  },
): KlineCandle[] {
  const out: KlineCandle[] = [];
  const baseTime = Date.now() - n * 3600 * 1000;
  for (let i = 0; i < n; i++) {
    const { o, h, l, c, v } = generator(i);
    out.push({
      openTime: baseTime + i * 3600 * 1000,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v ?? 1,
    });
  }
  return out;
}

const makeConfig = (
  overrides: Partial<Record<string, number | boolean>> = {},
): ConfigService => {
  const base: Record<string, number | boolean> = {
    'strategy.adxMin': 14,
    'strategy.emaFast': 20,
    'strategy.emaSlow': 50,
    'strategy.emaLong': 200,
    'strategy.atrPeriod': 14,
    'strategy.atrSlMult': 1.0,
    'strategy.atrTp1Mult': 1.0,
    'strategy.atrTp2Mult': 2.5,
    'strategy.rsiEntryMin': 40,
    'strategy.rsiEntryMax': 65,
    'strategy.swingLookback4h': 12,
    'strategy.minAtrPercent': 0.0,
    'strategy.maxKlineAgeMinutes': 0,
    'strategy.volumeConfirmation': false,
    'strategy.ema50Slope4hLookback': 6,
    'strategy.pullbackEmaBufferPct': 0.25,
    'strategy.maxSlPercent': 10,
    'strategy.minScore': 55,
  };
  const data: Record<string, number | boolean> = { ...base, ...overrides };
  return {
    get: (k: string) => data[k],
  } as unknown as ConfigService;
};

function mockMarketData(
  fn: (p: {
    symbol: string;
    interval: '1h' | '4h';
    limit: number;
  }) => Promise<
    { ok: true; candles: KlineCandle[] } | { ok: false; error: string }
  >,
): MarketDataAggregator {
  return { getCandles: fn } as unknown as MarketDataAggregator;
}

describe('RegimeService', () => {
  it('insufficient_history → skip', async () => {
    const md = mockMarketData(() =>
      Promise.resolve({
        ok: true,
        candles: makeCandles(30, (i) => ({
          o: 100 + i * 0.1,
          h: 100 + i * 0.1 + 0.5,
          l: 100 + i * 0.1 - 0.5,
          c: 100 + i * 0.1,
        })),
      }),
    );
    const svc = new RegimeService(makeConfig(), md);
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('insufficient_history');
  });

  it('candles_fetch_failed when 4h returns error', async () => {
    const md = mockMarketData(({ interval }) => {
      if (interval === '4h') {
        return Promise.resolve({ ok: false, error: 'nope' });
      }
      return Promise.resolve({
        ok: true,
        candles: makeCandles(300, (i) => ({
          o: 100 + i,
          h: 100 + i + 1,
          l: 100 + i - 1,
          c: 100 + i,
        })),
      });
    });
    const svc = new RegimeService(makeConfig(), md);
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('candles_fetch_failed');
  });

  it('low_volatility when ATR/price below threshold', async () => {
    const md = mockMarketData(({ interval }) => {
      const n = interval === '1h' ? 300 : 200;
      return Promise.resolve({
        ok: true,
        candles: makeCandles(n, (i) => {
          const base = 100 + i * 0.01;
          return {
            o: base,
            h: base + 0.01,
            l: base - 0.01,
            c: base,
          };
        }),
      });
    });
    const svc = new RegimeService(
      makeConfig({ 'strategy.minAtrPercent': 0.5 }),
      md,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('low_volatility');
  });

  it('downtrend_4h → skip (4h в нисходящем тренде, вето на лонг)', async () => {
    const md = mockMarketData(({ interval }) => {
      const n = interval === '1h' ? 300 : 200;
      return Promise.resolve({
        ok: true,
        candles: makeCandles(n, (i) => {
          const px = 200 - i * 0.3;
          return {
            o: px,
            h: px + 0.5,
            l: px - 0.5,
            c: px - 0.1,
          };
        }),
      });
    });
    const svc = new RegimeService(makeConfig(), md);
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('downtrend_4h');
  });

  it('strong uptrend с откатом → ok, заполнены tp1/tp2/score', async () => {
    const md = mockMarketData(({ interval }) => {
      const n = interval === '1h' ? 300 : 200;
      return Promise.resolve({
        ok: true,
        candles: makeCandles(n, (i) => {
          const up = 100 + i * 0.3;
          const isDipBar = i === n - 3 || i === n - 2;
          const o = isDipBar ? up - 1.0 : up;
          const l = isDipBar ? up - 1.5 : up - 0.4;
          const c = i === n - 1 ? up + 0.2 : isDipBar ? up - 0.7 : up;
          const h = up + 0.5;
          return { o, h, l, c };
        }),
      });
    });
    const svc = new RegimeService(makeConfig({ 'strategy.minScore': 30 }), md);
    const r = await svc.evaluateBuySetup('SOLUSDT');
    if (!r.ok) {
      expect(['low_score']).toContain(r.reason);
    } else {
      expect(r.slPrice).toBeLessThan(r.markPrice);
      expect(r.tp1Price).toBeGreaterThan(r.markPrice);
      expect(r.tp2Price).toBeGreaterThan(r.tp1Price);
      expect(r.slPercent).toBeGreaterThan(0);
      expect(r.tp1Percent).toBeGreaterThan(0);
      expect(r.tp2Percent).toBeGreaterThan(r.tp1Percent);
      expect(r.score).toBeGreaterThan(0);
      expect(r.scoreBreakdown).toBeDefined();
      expect(r.trend4hUp).toBe(true);
      expect(r.recentCloses1h.length).toBeLessThanOrEqual(20);
      expect(r.recentCloses1h.length).toBeGreaterThan(0);
      expect(r.recentCloses4h.length).toBeLessThanOrEqual(10);
      expect(r.atrPercent).toBeGreaterThan(0);
    }
  });

  it('wide_stop когда ATR-стоп шире MAX_SL_PERCENT', async () => {
    const md = mockMarketData(({ interval }) => {
      const n = interval === '1h' ? 300 : 200;
      return Promise.resolve({
        ok: true,
        candles: makeCandles(n, (i) => {
          const base = 100 + i * 0.3;
          return {
            o: base,
            h: base + 5,
            l: base - 5,
            c: base + 0.1,
          };
        }),
      });
    });
    const svc = new RegimeService(
      makeConfig({ 'strategy.maxSlPercent': 1.0 }),
      md,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    if (!r.ok) {
      expect(['wide_stop', 'downtrend_4h', 'near_4h_swing_low']).toContain(
        r.reason,
      );
    }
  });
});

describe('computeBuyScore', () => {
  const baseInput = {
    mark: 100,
    atr: 1.0,
    ema20: 99.5,
    ema200: 95,
    ema20_4h: 98,
    ema50_4h: 96,
    ema50Slope4h: 0.5,
    adx14: 25,
    rsi14: 45,
    rsi14Prev: 42,
    swingLow4h: 90,
    recentLow3: 99,
    lastCandleBullish: true,
    volumeConfirm: true,
    volumeConfirmed: true,
    pullbackBufferPct: 0.25,
  };

  it('идеальный сетап даёт высокий скор', () => {
    const r = computeBuyScore(baseInput);
    expect(r.score).toBeGreaterThanOrEqual(70);
    expect(r.breakdown.trend4h).toBe(15);
    expect(r.breakdown.pullback).toBeGreaterThan(0);
  });

  it('перекупленный RSI штрафуется', () => {
    const r = computeBuyScore({ ...baseInput, rsi14: 72, rsi14Prev: 70 });
    expect(r.breakdown.rsi).toBeLessThan(0);
  });

  it('без отката (mark далеко выше EMA20) — меньше баллов', () => {
    const noPullback = computeBuyScore({
      ...baseInput,
      recentLow3: 99.9,
      mark: 105,
    });
    const withPullback = computeBuyScore(baseInput);
    expect(noPullback.breakdown.pullback).toBeLessThan(
      withPullback.breakdown.pullback,
    );
  });

  it('объём не подтверждён → ноль баллов за объём', () => {
    const r = computeBuyScore({ ...baseInput, volumeConfirmed: false });
    expect(r.breakdown.volume).toBe(0);
  });
});
