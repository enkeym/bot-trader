import { MomentumSignalService } from './momentum-signal.service';
import { PortfolioService, type Basket } from './portfolio.service';
import { CrashFilterService } from './crash-filter.service';
import {
  simulateCore,
  equityFilterCore,
  laneFilterCore,
  rebalanceDayIndex,
  type CoreSeries,
  type DailyRet,
} from '../../backtest/momentum-core';
import {
  loadParitySeries,
  syntheticParitySeries,
} from '../../backtest/parity-fixtures';
import { UNIVERSE } from '../../backtest/momentum-detailed';
import { nextFreeLane } from '../order/rebalance.service';

/**
 * PARITY пер-траншевого crash-фильтра (шаг 7 `docs/STRATEGY_TRANCHE_FILTER_PLAN.md`,
 * HR-M1): прод-пайплайн «сырая кривая КАЖДОГО лейна → экспозиция лейна →
 * нетто-портфель по лейнам с их экспозициями» обязан воспроизвести
 * `laneFilterCore` — тот же код, что печатал числа гейта шага 1.
 *
 * Продакшн-путь собран из тех же чистых сервисов, что живут в `RebalanceService`:
 *  • кольцевой буфер корзин на сетке `rebalanceDayIndex`, номер лейна — СЛОТ
 *    буфера (новая корзина наследует лейн вытесненной, `nextFreeLane` на прогреве)
 *    — то, что делает `updateShadowCurve`;
 *  • комиссия смены корзины у лейна — ПОЛНАЯ ставка, без деления на N: внутри
 *    лейна оборачивается вся его корзина (возражение из плана);
 *  • `CrashFilterService.exposureForToday` по каждой лейн-кривой отдельно
 *    (`laneExposures`);
 *  • `PortfolioService.buildFromBaskets` с вектором экспозиций по корзинам
 *    (`basketExposures` → `applyTarget`/`executeRebalance`).
 *
 * Что parity НЕ видит (HR-M6): чем прод кормит эти сервисы. Пустые лейн-кривые,
 * деградация на общую кривую и выходы тем же тиком — в `rebalance-tick.spec.ts`.
 *
 * Известные условности, общие со всеми parity-тестами: до первой корзины лейн
 * даёт 0 (прод точку не пишет), комиссия относится к отрезку, начинающемуся в
 * день ребаланса (в проде — тот же вычет следующим тиком).
 */

const LOOKBACK = 21;
const REBAL = 14;
const QUANTILE = 0.33;
const COST = 0.0006;
const MA_LEN = 30;
const FLOOR = 0;
const CFG = { lookback: LOOKBACK, rebalDays: REBAL, quantile: QUANTILE };
const PORTFOLIO_CFG = {
  quantile: QUANTILE,
  grossExposure: 1,
  minLegNotionalUsdt: 0,
};

interface LaneBasket extends Basket {
  lane: number;
}

interface LanePipeline {
  /** Сырые ретёрны каждого лейна — то, из чего `updateShadowCurve` ведёт `laneIndexes`. */
  laneRets: DailyRet[][];
  /** Решение фильтра по лейну на каждый день — вектор `laneExposure`. */
  exposures: number[][];
  /** Ретёрн нетто-портфеля прода (эквити = гросс = 1 → нотионал ноги = её вес). */
  rets: DailyRet[];
  /** С какого дня буфер полон: до этого прод весит корзины 1/len, оракул — 1/N. */
  fullFrom: number;
  /**
   * День первой корзины каждого лейна. Лейн — СЛОТ буфера, а не фаза сетки
   * (решение 2026-09-20): на прогреве день 0 без lookback корзины не даёт, и
   * лейн 0 достаётся корзине 5-го дня. Оракул сверяется по фактической фазе.
   */
  laneStart: number[];
  /** Дни, где у ноги нетто-портфеля не было цены: там нетто по ногам не считается. */
  incompleteDays: number;
}

/** Среднее по ногам с ценой — семантика `basketDailyReturn` и `leg()` оракула. */
function legReturn(
  closesBySymbol: Map<string, Map<number, number>>,
  symbols: string[],
  t: number,
  tNext: number,
): number {
  let s = 0;
  let n = 0;
  for (const sym of symbols) {
    const m = closesBySymbol.get(sym);
    const a = m?.get(t);
    const b = m?.get(tNext);
    if (a == null || b == null || a <= 0) continue;
    s += b / a - 1;
    n += 1;
  }
  return n > 0 ? s / n : 0;
}

function productionLanePipeline(
  signal: MomentumSignalService,
  portfolio: PortfolioService,
  filter: CrashFilterService,
  closesBySymbol: Map<string, Map<number, number>>,
  dates: number[],
  tranches: number,
): LanePipeline {
  const baskets: LaneBasket[] = [];
  const laneEq = Array.from({ length: tranches }, () => [] as number[]);
  const laneRets = Array.from({ length: tranches }, () => [] as DailyRet[]);
  const exposures = Array.from({ length: tranches }, () => [] as number[]);
  const rets: DailyRet[] = [];
  const laneStart = new Array<number>(tranches).fill(-1);
  let fullFrom = -1;
  let incompleteDays = 0;

  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    const laneCost = new Array<number>(tranches).fill(0);

    if (rebalanceDayIndex(d, REBAL, tranches)) {
      const ranked = signal.rank(closesBySymbol, t, LOOKBACK);
      const picked = portfolio.build(ranked, 1, 1, PORTFOLIO_CFG);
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
        const lane =
          evicted?.lane ??
          nextFreeLane(
            baskets.map((b) => b.lane),
            tranches,
          );
        // Лейн платит полную ставку: заменяется вся ЕГО корзина.
        laneCost[lane] = (changed / (nL.length + nS.length)) * 2 * COST || 0;
        if (evicted) baskets.shift();
        baskets.push({ longs: nL, shorts: nS, lane });
        if (laneStart[lane] < 0) laneStart[lane] = d;
        if (fullFrom < 0 && baskets.length === tranches) fullFrom = d;
      }
    }

    // Экспозиция — по кривой до вчера (в проде: по записанным точкам), без
    // сегодняшнего ретёрна, как `exposureCore`.
    const exp = laneEq.map((s) => filter.exposureForToday(s, MA_LEN, FLOOR));
    for (let lane = 0; lane < tranches; lane += 1)
      exposures[lane].push(exp[lane]);

    // Сырой ретёрн каждого лейна — `basketDailyReturn` минус его же комиссия.
    const byLane = new Map(baskets.map((b) => [b.lane, b]));
    for (let lane = 0; lane < tranches; lane += 1) {
      const b = byLane.get(lane);
      const r =
        b == null
          ? 0
          : 0.5 * legReturn(closesBySymbol, b.longs, t, tNext) -
            0.5 * legReturn(closesBySymbol, b.shorts, t, tNext) -
            laneCost[lane];
      laneRets[lane].push({ t: tNext, r });
      laneEq[lane].push((laneEq[lane].at(-1) ?? 1) * (1 + r));
    }

    // Нетто-портфель — ровно так его собирает прод: буфер корзин + экспозиция
    // корзины = экспозиция её лейна. Ретёрн портфеля — по нотионалам ног;
    // комиссия — как в оракуле, в масштабе экспозиции лейна.
    const target = portfolio.buildFromBaskets(
      baskets,
      1,
      baskets.map((b) => exp[b.lane]),
      PORTFOLIO_CFG,
    );
    // Полнота цен — по корзинам в рынке, а не по ногам нетто: символ без цены,
    // схлопнувшийся встречными ногами в ноль, из `legs` выпал бы молча.
    const complete = baskets
      .filter((b) => exp[b.lane] > 0)
      .flatMap((b) => [...b.longs, ...b.shorts])
      .every((sym) => {
        const m = closesBySymbol.get(sym);
        return m?.get(t) != null && m?.get(tNext) != null;
      });
    let r: number;
    if (complete) {
      r = target.legs.reduce((s, leg) => {
        const m = closesBySymbol.get(leg.symbol) as Map<number, number>;
        const move = (m.get(tNext) as number) / (m.get(t) as number) - 1;
        return s + (leg.side === 'long' ? 1 : -1) * leg.notionalUsdt * move;
      }, 0);
      for (const b of baskets)
        r -= (exp[b.lane] * laneCost[b.lane]) / baskets.length;
    } else {
      // Нога без цены: нетто по нотионалу не посчитать, доходность лейна
      // берём по ногам с ценой (семантика `basketDailyReturn`).
      incompleteDays += 1;
      r = 0;
      for (const b of baskets)
        r +=
          (exp[b.lane] * (laneRets[b.lane].at(-1) as DailyRet).r) /
          baskets.length;
    }
    rets.push({ t: tNext, r });
  }
  return { laneRets, exposures, rets, fullFrom, laneStart, incompleteDays };
}

/**
 * Оракул: лейн = одно-корзинная стратегия на своей фазе сетки. Сетка
 * `rebalanceDayIndex` даёт лейну дни start + 14k, то есть тот же `simulateCore`
 * на датах, начиная с первого дня лейна; до него — 0, как в
 * `simulateDetailed({ phase })` из гейта шага 1.
 */
function oracleLanes(
  series: CoreSeries[],
  dates: number[],
  laneStart: number[],
): DailyRet[][] {
  const lanes: DailyRet[][] = [];
  for (const start of laneStart) {
    expect(start).toBeGreaterThanOrEqual(0);
    const tail = simulateCore(series, dates.slice(start), CFG, COST);
    const head: DailyRet[] = [];
    for (let d = 1; d <= start; d += 1) head.push({ t: dates[d], r: 0 });
    lanes.push([...head, ...tail]);
  }
  return lanes;
}

function maxAbsDelta(a: DailyRet[], b: DailyRet[], from = 0): number {
  expect(a.length).toBe(b.length);
  let maxDelta = 0;
  for (let i = from; i < a.length; i += 1) {
    expect(a[i].t).toBe(b[i].t);
    maxDelta = Math.max(maxDelta, Math.abs(a[i].r - b[i].r));
  }
  return maxDelta;
}

function checkPipeline(
  signal: MomentumSignalService,
  portfolio: PortfolioService,
  filter: CrashFilterService,
  data: { series: CoreSeries[]; dates: number[] },
  tranches: number,
): LanePipeline {
  const closesBySymbol = new Map(data.series.map((s) => [s.symbol, s.close]));
  const prod = productionLanePipeline(
    signal,
    portfolio,
    filter,
    closesBySymbol,
    data.dates,
    tranches,
  );
  const lanes = oracleLanes(data.series, data.dates, prod.laneStart);
  const ref = laneFilterCore(lanes, MA_LEN, FLOOR);

  for (let lane = 0; lane < tranches; lane += 1) {
    expect(maxAbsDelta(prod.laneRets[lane], lanes[lane])).toBeLessThan(1e-9);
    // Экспозиция — 0 или 1 при floor = 0: расхождение хоть в одном дне значит,
    // что лейн вошёл или вышел не тогда, когда это сделал оракул.
    expect(prod.exposures[lane]).toEqual(ref.exposures[lane]);
  }
  expect(prod.fullFrom).toBeGreaterThanOrEqual(0);
  expect(maxAbsDelta(prod.rets, ref.rets, prod.fullFrom)).toBeLessThan(1e-9);
  return prod;
}

describe('parity пер-траншевого crash-фильтра: прод-пайплайн == laneFilterCore', () => {
  const signal = new MomentumSignalService();
  const portfolio = new PortfolioService();
  const filter = new CrashFilterService();

  describe('синтетика (12 символов, 500 дней, без пропусков)', () => {
    const data = syntheticParitySeries(12, 500, Date.UTC(2024, 0, 1));

    for (const n of [1, 3, 5]) {
      it(`${n} транш(ей): лейн-кривые, экспозиции и нетто-портфель, |Δ| < 1e-9`, () => {
        const prod = checkPipeline(signal, portfolio, filter, data, n);
        // На синтетике цены есть всегда — нетто по ногам считался каждый день.
        expect(prod.incompleteDays).toBe(0);
      });
    }

    it('фильтр действительно флипает хотя бы один лейн — тест не сравнивает две константы', () => {
      const closesBySymbol = new Map(
        data.series.map((s) => [s.symbol, s.close]),
      );
      const prod = productionLanePipeline(
        signal,
        portfolio,
        filter,
        closesBySymbol,
        data.dates,
        3,
      );
      expect(prod.exposures.some((lane) => lane.includes(0))).toBe(true);
    });
  });

  describe('пинованные ряды backtest/fixtures', () => {
    const series = loadParitySeries(UNIVERSE);
    const dates = [...new Set(series.flatMap((s) => [...s.close.keys()]))].sort(
      (a, b) => a - b,
    );

    for (const n of [3, 5]) {
      it(`${n} транш(ей): |Δ| < 1e-9 на всей истории после прогрева буфера`, () => {
        const prod = checkPipeline(
          signal,
          portfolio,
          filter,
          { series, dates },
          n,
        );
        console.log(
          `  [parity-lane] N=${n} дней=${prod.rets.length} без цены по ноге=${prod.incompleteDays}`,
        );
      });
    }

    it('MOM_TRANCHES=1: лейн-пайплайн == прежний equityFilterCore(simulateCore) (HR-M9 п.4)', () => {
      const closesBySymbol = new Map(series.map((s) => [s.symbol, s.close]));
      const legacy = equityFilterCore(
        simulateCore(series, dates, CFG, COST),
        MA_LEN,
        FLOOR,
      );
      const prod = productionLanePipeline(
        signal,
        portfolio,
        filter,
        closesBySymbol,
        dates,
        1,
      );
      expect(maxAbsDelta(prod.rets, legacy)).toBeLessThan(1e-9);
    });
  });
});
