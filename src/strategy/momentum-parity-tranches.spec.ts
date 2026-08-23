import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MomentumSignalService } from './momentum-signal.service';
import { PortfolioService, type Basket } from './portfolio.service';
import {
  simulateCore,
  simulateTranchedCore,
  rebalanceDayIndex,
  type CoreSeries,
  type DailyRet,
} from '../../backtest/momentum-core';

/**
 * PARITY для ТРАНШЕЙ (HR-M1 + HR-M9) на реальном кэше `backtest/.cache`.
 *
 * Доказывает ровно одно: нетто-портфель, который строит продакшн
 * (`PortfolioService.buildFromBaskets`), даёт ту же дневную доходность, что
 * поканальное усреднение в оракуле (`simulateTranchedCore`). Это не формальность:
 * прод складывает ноги в НЕТТО по символу (на бирже позиция одна), оракул
 * усредняет доходности корзин — совпадение этих двух арифметик и есть
 * утверждение, ради которого тест написан. Разойдутся — бот торгует не то, что
 * померено в BT-10, и все числа оттуда к нему не относятся.
 *
 * Выравнивание издержек — как в остальных parity-тестах: комиссия относится к
 * отрезку, начинающемуся в день ребаланса. В проде она отложена на следующий
 * дневной тик (корзина там обновляется ПОСЛЕ расчёта ретёрна), то есть та же
 * величина с другим индексом; parity сверяет формулу, а не разметку дней.
 */

const CACHE_DIR = join(__dirname, '..', '..', 'backtest', '.cache');
const LOOKBACK = 21;
const REBAL = 14;
const QUANTILE = 0.33;
const COST = 0.0006;

interface RawCandle {
  openTime: number;
  close: number;
}

function pickWidestCacheFile(symbol: string): string | null {
  let files: string[];
  try {
    files = readdirSync(CACHE_DIR);
  } catch {
    return null;
  }
  const prefix = `${symbol}-1d-`;
  let best: { file: string; span: number } | null = null;
  for (const f of files) {
    if (!f.startsWith(prefix) || !f.endsWith('.json')) continue;
    const m = /-1d-(\d+)-(\d+)\.json$/.exec(f);
    if (!m) continue;
    const span = Number(m[2]) - Number(m[1]);
    if (best == null || span > best.span) best = { file: f, span };
  }
  return best ? join(CACHE_DIR, best.file) : null;
}

function loadRealSeries(symbols: string[]): CoreSeries[] {
  const out: CoreSeries[] = [];
  for (const symbol of symbols) {
    const path = pickWidestCacheFile(symbol);
    if (!path) continue;
    const raw = JSON.parse(readFileSync(path, 'utf8')) as RawCandle[];
    if (raw.length < 200) continue;
    const close = new Map<number, number>();
    for (const c of raw) close.set(c.openTime, c.close);
    out.push({ symbol, close });
  }
  return out;
}

/**
 * Продакшн-путь с траншами: кольцевой буфер корзин + нетто-портфель.
 * Гросс = 1 и эквити = 1, поэтому нотионал ноги — сразу её вес в портфеле.
 */
function productionTranchedReturns(
  signal: MomentumSignalService,
  portfolio: PortfolioService,
  closesBySymbol: Map<string, Map<number, number>>,
  dates: number[],
  tranches: number,
): DailyRet[] {
  const baskets: Basket[] = [];
  const out: DailyRet[] = [];

  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    let rebalCost = 0;

    if (rebalanceDayIndex(d, REBAL, tranches)) {
      const ranked = signal.rank(closesBySymbol, t, LOOKBACK);
      const picked = portfolio.build(ranked, 1, 1, {
        quantile: QUANTILE,
        grossExposure: 1,
        minLegNotionalUsdt: 0,
      });
      if (picked.legs.length > 0) {
        const nL = picked.legs
          .filter((l) => l.side === 'long')
          .map((l) => l.symbol);
        const nS = picked.legs
          .filter((l) => l.side === 'short')
          .map((l) => l.symbol);
        const evicted = baskets.length >= tranches ? baskets[0] : null;
        const changed =
          nL.filter((x) => !(evicted?.longs ?? []).includes(x)).length +
          nS.filter((x) => !(evicted?.shorts ?? []).includes(x)).length;
        rebalCost =
          ((changed / (nL.length + nS.length)) * 2 * COST) / tranches || 0;
        if (evicted) baskets.shift();
        baskets.push({ longs: nL, shorts: nS });
      }
    }

    if (baskets.length === 0) {
      out.push({ t: tNext, r: 0 });
      continue;
    }

    // Ретёрн считаем так же, как `RebalanceService.updateShadowCurve`: среднее
    // по корзинам, внутри корзины — среднее по символам, У КОТОРЫХ ЕСТЬ цена.
    // Перенормировка на доступные символы принципиальна: символ без цены не
    // «даёт ноль», его вес перераспределяется — иначе нога тихо теряет часть
    // экспозиции (HR-M8).
    const leg = (arr: string[], dir: number): number => {
      let s = 0;
      let n = 0;
      for (const sym of arr) {
        const m = closesBySymbol.get(sym);
        const a = m?.get(t);
        const b = m?.get(tNext);
        if (a == null || b == null || a <= 0) continue;
        s += dir * (b / a - 1);
        n += 1;
      }
      return n > 0 ? s / n : 0;
    };
    let r = 0;
    for (const b of baskets) {
      r += (0.5 * leg(b.longs, 1) + 0.5 * leg(b.shorts, -1)) / baskets.length;
    }
    out.push({ t: tNext, r: r - rebalCost });
  }
  return out;
}

const UNIVERSE = [
  'BTCUSDT',
  'ETHUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'SOLUSDT',
  'ADAUSDT',
  'DOGEUSDT',
  'LTCUSDT',
  'LINKUSDT',
  'BCHUSDT',
  'ETCUSDT',
  'DOTUSDT',
  'ATOMUSDT',
  'AVAXUSDT',
  'NEARUSDT',
  'FILUSDT',
  'UNIUSDT',
  'AAVEUSDT',
  'INJUSDT',
  'ZECUSDT',
  'APTUSDT',
  'ARBUSDT',
  'OPUSDT',
  'SUIUSDT',
  'TRUMPUSDT',
  'ETHFIUSDT',
  'XMRUSDT',
];

const series = loadRealSeries(UNIVERSE);
const hasCache = series.length >= 6;
const dates = hasCache
  ? [...new Set(series.flatMap((s) => [...s.close.keys()]))].sort(
      (a, b) => a - b,
    )
  : [];

(hasCache ? describe : describe.skip)(
  'parity траншей (реальный кэш): нетто-портфель прода == поканальный оракул',
  () => {
    const signal = new MomentumSignalService();
    const portfolio = new PortfolioService();
    const closesBySymbol = new Map(series.map((s) => [s.symbol, s.close]));
    const cfg = { lookback: LOOKBACK, rebalDays: REBAL, quantile: QUANTILE };

    for (const n of [1, 2, 3, 7]) {
      it(`${n} транш(ей): |Δ| < 1e-12 на всей истории`, () => {
        const ref = simulateTranchedCore(series, dates, cfg, COST, n);
        const prod = productionTranchedReturns(
          signal,
          portfolio,
          closesBySymbol,
          dates,
          n,
        );
        expect(prod.length).toBe(ref.length);
        let maxDelta = 0;
        for (let i = 0; i < ref.length; i += 1) {
          expect(prod[i].t).toBe(ref[i].t);
          maxDelta = Math.max(maxDelta, Math.abs(prod[i].r - ref[i].r));
        }
        expect(maxDelta).toBeLessThan(1e-12);
      });
    }

    it('один транш обязан совпадать с прежним одно-корзинным ядром', () => {
      const legacy = simulateCore(series, dates, cfg, COST);
      const one = simulateTranchedCore(series, dates, cfg, COST, 1);
      let maxDelta = 0;
      for (let i = 0; i < legacy.length; i += 1) {
        maxDelta = Math.max(maxDelta, Math.abs(legacy[i].r - one[i].r));
      }
      expect(maxDelta).toBe(0);
    });

    it('нетто-портфель эквивалентен поканальному усреднению (арифметика неттинга)', () => {
      // На бирже позиция по символу одна, поэтому прод складывает ноги траншей
      // в НЕТТО. Проверяем, что это не меняет доходность: берём день, где цены
      // есть по всем символам, и сравниваем взвешенный по нотионалу ретёрн
      // нетто-портфеля со средним по корзинам.
      // Требовать день, где есть ВСЕ 27 символов, нельзя — молодые листинги
      // (TRUMP, ETHFI) начинаются позже начала истории. Берём свежий день и
      // символы, у которых цена есть и сегодня, и завтра.
      const idx = dates.length - 2;
      const t = dates[idx];
      const tNext = dates[idx + 1];
      const ranked = signal
        .rank(closesBySymbol, t, LOOKBACK)
        .filter((r) => closesBySymbol.get(r.symbol)?.get(tNext) != null);
      expect(ranked.length).toBeGreaterThanOrEqual(6);
      const k = Math.max(1, Math.floor(ranked.length * QUANTILE));
      const baskets: Basket[] = [
        {
          longs: ranked.slice(0, k).map((r) => r.symbol),
          shorts: ranked.slice(-k).map((r) => r.symbol),
        },
        {
          longs: ranked.slice(1, k + 1).map((r) => r.symbol),
          shorts: ranked.slice(-k - 1, -1).map((r) => r.symbol),
        },
      ];

      const move = (sym: string): number => {
        const m = closesBySymbol.get(sym);
        return (m?.get(tNext) as number) / (m?.get(t) as number) - 1;
      };
      const perBasket =
        baskets.reduce((acc, b) => {
          const l = b.longs.reduce((s, x) => s + move(x), 0) / b.longs.length;
          const sh =
            b.shorts.reduce((s, x) => s + move(x), 0) / b.shorts.length;
          return acc + 0.5 * l - 0.5 * sh;
        }, 0) / baskets.length;

      const target = portfolio.buildFromBaskets(baskets, 1, 1, {
        quantile: QUANTILE,
        grossExposure: 1,
        minLegNotionalUsdt: 0,
      });
      const netted = target.legs.reduce(
        (s, leg) =>
          s +
          (leg.side === 'long' ? 1 : -1) * leg.notionalUsdt * move(leg.symbol),
        0,
      );

      expect(netted).toBeCloseTo(perBasket, 12);
    });
  },
);
