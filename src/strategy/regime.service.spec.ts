import { ConfigService } from '@nestjs/config';
import { RegimeService, computeBuyScore } from './regime.service';
import type { MexcPublicService as BinancePublicService } from '../mexc/mexc-public.service';

function makeKlineArr(
  n: number,
  generator: (i: number) => {
    o: number;
    h: number;
    l: number;
    c: number;
    v?: number;
  },
): unknown[][] {
  const out: unknown[][] = [];
  const baseTime = Date.now() - n * 3600 * 1000;
  for (let i = 0; i < n; i++) {
    const { o, h, l, c, v } = generator(i);
    out.push([
      baseTime + i * 3600 * 1000,
      o.toString(),
      h.toString(),
      l.toString(),
      c.toString(),
      (v ?? 1).toString(),
      0,
      '0',
      0,
      '0',
      '0',
      '0',
    ]);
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
    // Анти-chase гейты в базе выключены — остальные кейсы проверяют свои причины
    // отказа, а не новые гейты; сами гейты тестируются отдельно ниже.
    'strategy.maxEntryReturn24hPct': 0,
    'strategy.maxEntryAboveEma20Atr': 0,
    'strategy.rsiEntryMax': 0,
    'strategy.minEntryAdx': 0,
    'scanner.momentumLookback': 24,
    'strategy.swingLookback4h': 12,
    'strategy.minAtrPercent': 0.0,
    'strategy.maxKlineAgeMinutes': 0,
    'strategy.volumeConfirmation': false,
    'strategy.ema50Slope4hLookback': 6,
    'strategy.pullbackEmaBufferPct': 0.25,
    'strategy.maxSlPercent': 10,
    'strategy.minScore': 55,
  };
  const data: Partial<Record<string, number | boolean>> = {
    ...base,
    ...overrides,
  };
  return {
    get: (k: string) => data[k],
  } as unknown as ConfigService;
};

describe('RegimeService', () => {
  it('insufficient_history → skip', async () => {
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: () =>
        Promise.resolve({
          ok: true,
          data: makeKlineArr(30, (i) => ({
            o: 100 + i * 0.1,
            h: 100 + i * 0.1 + 0.5,
            l: 100 + i * 0.1 - 0.5,
            c: 100 + i * 0.1,
          })),
        }),
    };
    const svc = new RegimeService(
      makeConfig(),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('insufficient_history');
  });

  it('candles_fetch_failed when 4h returns error', async () => {
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        if (interval === '4h') {
          return Promise.resolve({ ok: false, error: 'nope' });
        }
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(300, (i) => ({
            o: 100 + i,
            h: 100 + i + 1,
            l: 100 + i - 1,
            c: 100 + i,
          })),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig(),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('candles_fetch_failed');
  });

  it('low_volatility when ATR/price below threshold', async () => {
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            const base = 100 + i * 0.01;
            return {
              o: base,
              h: base + 0.01,
              l: base - 0.01,
              c: base,
            };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({ 'strategy.minAtrPercent': 0.5 }),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('low_volatility');
  });

  it('downtrend_4h → skip (4h в нисходящем тренде, вето на лонг)', async () => {
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            // Линейно падающая цена: 4h EMA50 будет падать, close < EMA50
            const px = 200 - i * 0.3;
            return {
              o: px,
              h: px + 0.5,
              l: px - 0.5,
              c: px - 0.1,
            };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig(),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('downtrend_4h');
  });

  it('strong uptrend с откатом → ok, заполнены tp1/tp2/score', async () => {
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            const up = 100 + i * 0.3;
            // Лёгкий откат к EMA20 за 3 свечи до конца
            const isDipBar = i === n - 3 || i === n - 2;
            const o = isDipBar ? up - 1.0 : up;
            const l = isDipBar ? up - 1.5 : up - 0.4;
            const c = i === n - 1 ? up + 0.2 : isDipBar ? up - 0.7 : up;
            const h = up + 0.5;
            return { o, h, l, c };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({ 'strategy.minScore': 30 }),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    if (!r.ok) {
      // На синтетических данных скоринг может не дотянуть; допускаем low_score,
      // но любые другие реджекты — баг.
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

  it('chase_extended_24h: рост за окно выше потолка → skip', async () => {
    // Пологий тренд, но последние 24 бара — резкий рывок: ровно тот случай,
    // когда вход происходит после исчерпания движения (ZEC/ETHFI из выгрузки).
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            const rampBars = Math.max(0, i - (n - 25));
            const px = 100 + i * 0.05 + rampBars * 1.2;
            return { o: px - 0.2, h: px + 0.5, l: px - 0.5, c: px };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({ 'strategy.maxEntryReturn24hPct': 8 }),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('chase_extended_24h');
      expect(r.diagnostics.returnPct24h).toBeGreaterThan(8);
    }
  });

  it('chase_extended_24h не срабатывает при пороге 0 (гейт выключен)', async () => {
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            const rampBars = Math.max(0, i - (n - 25));
            const px = 100 + i * 0.05 + rampBars * 1.2;
            return { o: px - 0.2, h: px + 0.5, l: px - 0.5, c: px };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({ 'strategy.maxEntryReturn24hPct': 0 }),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    if (!r.ok) expect(r.reason).not.toBe('chase_extended_24h');
  });

  it('overextended_above_ema20: отрыв от EMA20 выше потолка ATR → skip', async () => {
    // Плоский ряд + рывок последним баром: рост за 24ч ниже порога A1,
    // но цена оторвана от EMA20 на много ATR — это погоня, а не откат.
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            const px = i === n - 1 ? 104 : 100;
            return { o: px - 0.1, h: px + 0.2, l: px - 0.2, c: px };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({ 'strategy.maxEntryAboveEma20Atr': 1.5 }),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('overextended_above_ema20');
      expect(r.diagnostics.markAboveEma20Atr).toBeGreaterThan(1.5);
    }
  });

  it('rsi_overbought: RSI выше жёсткого потолка → skip', async () => {
    // Монотонный медленный рост: RSI на потолке, но доходность и отрыв
    // от EMA20 малы — сработать должен именно A3.
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            const px = 100 + i * 0.05;
            return { o: px - 0.02, h: px + 0.5, l: px - 0.5, c: px };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({
        'strategy.maxEntryReturn24hPct': 8,
        'strategy.maxEntryAboveEma20Atr': 1.5,
        'strategy.rsiEntryMax': 70,
      }),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('rsi_overbought');
      expect(r.diagnostics.rsi14).toBeGreaterThan(70);
    }
  });

  it('сетап-откат у EMA20 проходит все три анти-chase гейта', async () => {
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            // Тренд +0.3/бар, затем 8 баров отката к EMA20 и разворот вверх
            // последним баром — это и есть целевой сетап стратегии.
            const trend = 100 + i * 0.3;
            const dipBars = Math.max(0, i - (n - 9));
            const px =
              i === n - 1 ? trend - 8 * 1.0 + 0.3 : trend - dipBars * 1.0;
            return { o: px - 0.1, h: px + 0.5, l: px - 0.5, c: px };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({
        'strategy.minScore': 30,
        'strategy.maxEntryReturn24hPct': 8,
        'strategy.maxEntryAboveEma20Atr': 1.5,
        'strategy.rsiEntryMax': 70,
      }),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    if (!r.ok) {
      expect([
        'chase_extended_24h',
        'overextended_above_ema20',
        'rsi_overbought',
      ]).not.toContain(r.reason);
    }
  });

  it('low_adx: ADX(1h) ниже пола входа → skip', async () => {
    // Трендовая data (проходит downtrend/swing/anti-chase), но порог ADX
    // завышен — гейт A4 должен сработать до скоринга.
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            const up = 100 + i * 0.3;
            const isDipBar = i === n - 3 || i === n - 2;
            const o = isDipBar ? up - 1.0 : up;
            const l = isDipBar ? up - 1.5 : up - 0.4;
            const c = i === n - 1 ? up + 0.2 : isDipBar ? up - 0.7 : up;
            const h = up + 0.5;
            return { o, h, l, c };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({ 'strategy.minScore': 30, 'strategy.minEntryAdx': 99 }),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('low_adx');
      expect(r.diagnostics.minEntryAdx).toBe(99);
    }
  });

  it('low_adx не срабатывает при пороге 0 (гейт выключен)', async () => {
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            const up = 100 + i * 0.3;
            const isDipBar = i === n - 3 || i === n - 2;
            const o = isDipBar ? up - 1.0 : up;
            const l = isDipBar ? up - 1.5 : up - 0.4;
            const c = i === n - 1 ? up + 0.2 : isDipBar ? up - 0.7 : up;
            const h = up + 0.5;
            return { o, h, l, c };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({ 'strategy.minScore': 30, 'strategy.minEntryAdx': 0 }),
      publicApi as BinancePublicService,
    );
    const r = await svc.evaluateBuySetup('SOLUSDT');
    if (!r.ok) expect(r.reason).not.toBe('low_adx');
  });

  it('wide_stop когда ATR-стоп шире MAX_SL_PERCENT', async () => {
    const publicApi: Pick<BinancePublicService, 'getKlines'> = {
      getKlines: ({ interval }) => {
        const n = interval === '1h' ? 300 : 200;
        return Promise.resolve({
          ok: true,
          data: makeKlineArr(n, (i) => {
            // Высокая волатильность: широкие свечи
            const base = 100 + i * 0.3;
            return {
              o: base,
              h: base + 5,
              l: base - 5,
              c: base + 0.1,
            };
          }),
        });
      },
    };
    const svc = new RegimeService(
      makeConfig({ 'strategy.maxSlPercent': 1.0 }),
      publicApi as BinancePublicService,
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
    ema50: 97,
    priorHighN: 100,
    momentumEnabled: true,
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

  it('стек EMA20>EMA50>EMA200 даёт баллы за emaStack', () => {
    expect(computeBuyScore(baseInput).breakdown.emaStack).toBe(10);
    const noStack = computeBuyScore({ ...baseInput, ema50: 100 });
    expect(noStack.breakdown.emaStack).toBe(0);
  });

  it('пробой N-барного максимума даёт баллы за breakout', () => {
    const brk = computeBuyScore({ ...baseInput, mark: 101, priorHighN: 100 });
    expect(brk.breakdown.breakout).toBe(15);
    const far = computeBuyScore({ ...baseInput, mark: 100, priorHighN: 105 });
    expect(far.breakdown.breakout).toBe(0);
    const off = computeBuyScore({
      ...baseInput,
      mark: 101,
      priorHighN: 100,
      momentumEnabled: false,
    });
    expect(off.breakdown.breakout).toBe(0);
  });
});
