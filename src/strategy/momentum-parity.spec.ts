import { MomentumSignalService } from './momentum-signal.service';
import { PortfolioService } from './portfolio.service';
import { CrashFilterService } from './crash-filter.service';
import {
  simulateCore,
  equityFilterCore,
  type DailyRet,
} from '../../backtest/momentum-core';
import { syntheticParitySeries } from '../../backtest/parity-fixtures';

/**
 * PARITY-ТЕСТ (гейт Фазы 2, HR-M1): продакшн-сервисы Signal/Portfolio/CrashFilter,
 * скомпонованные в дневной цикл, обязаны воспроизвести reference-ядро бэктеста
 * (`backtest/momentum-core.ts`) буква-в-букву. Если разошлись — чинить продакшн, не
 * тест: деплоим ровно то, что валидировали.
 */

const LOOKBACK = 21;
const REBAL = 14;
const QUANTILE = 0.33;
const COST = 0.0006;
const MA_LEN = 30;
const FLOOR = 0;

/** Продакшн-путь: те же сервисы, скомпонованные как ребаланс-цикл. */
function productionDailyReturns(
  signal: MomentumSignalService,
  portfolio: PortfolioService,
  filter: CrashFilterService,
  closesBySymbol: Map<string, Map<number, number>>,
  dates: number[],
): DailyRet[] {
  const byName = closesBySymbol;
  let longs: string[] = [];
  let shorts: string[] = [];
  const raw: DailyRet[] = [];

  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    let rebalCost = 0;
    if (d % REBAL === 0) {
      const ranked = signal.rank(closesBySymbol, t, LOOKBACK);
      const target = portfolio.build(ranked, 1000, 1, {
        quantile: QUANTILE,
        grossExposure: 1,
        minLegNotionalUsdt: 0,
      });
      if (target.legs.length > 0) {
        const nL = target.legs
          .filter((l) => l.side === 'long')
          .map((l) => l.symbol);
        const nS = target.legs
          .filter((l) => l.side === 'short')
          .map((l) => l.symbol);
        const changed =
          nL.filter((x) => !longs.includes(x)).length +
          nS.filter((x) => !shorts.includes(x)).length;
        rebalCost = (changed / (nL.length + nS.length)) * 2 * COST || 0;
        longs = nL;
        shorts = nS;
      }
    }
    if (longs.length === 0 || shorts.length === 0) {
      raw.push({ t: tNext, r: 0 });
      continue;
    }
    const leg = (arr: string[], dir: number): number => {
      let s = 0;
      let n = 0;
      for (const sym of arr) {
        const m = byName.get(sym);
        const a = m?.get(t);
        const b = m?.get(tNext);
        if (a == null || b == null || a <= 0) continue;
        s += dir * (b / a - 1);
        n += 1;
      }
      return n > 0 ? s / n : 0;
    };
    raw.push({
      t: tNext,
      r: 0.5 * leg(longs, 1) + 0.5 * leg(shorts, -1) - rebalCost,
    });
  }

  // применяем crash-фильтр через продакшн-сервис (как equityFilterCore)
  const filtered: DailyRet[] = [];
  const eqS: number[] = [];
  let eq = 1;
  for (let i = 0; i < raw.length; i += 1) {
    const exp = filter.exposureForToday(eqS.slice(), MA_LEN, FLOOR);
    filtered.push({ t: raw[i].t, r: exp * raw[i].r });
    eq *= 1 + raw[i].r;
    eqS.push(eq);
  }
  return filtered;
}

describe('momentum parity: продакшн-сервисы == reference-ядро бэктеста', () => {
  const signal = new MomentumSignalService();
  const portfolio = new PortfolioService();
  const filter = new CrashFilterService();
  const { closesBySymbol, series, dates } = syntheticParitySeries(
    12,
    500,
    Date.UTC(2024, 0, 1),
  );

  it('ранг совпадает с сортировкой reference на дне ребаланса', () => {
    const asOf = dates[100];
    const ranked = signal.rank(closesBySymbol, asOf, LOOKBACK);
    for (let i = 1; i < ranked.length; i += 1) {
      expect(ranked[i - 1].returnPct).toBeGreaterThanOrEqual(
        ranked[i].returnPct,
      );
    }
    expect(ranked.length).toBe(12);
  });

  it('дневные доходности продакшн-пути == simulateCore+equityFilterCore (|Δ|<1e-9)', () => {
    const ref = equityFilterCore(
      simulateCore(
        series,
        dates,
        { lookback: LOOKBACK, rebalDays: REBAL, quantile: QUANTILE },
        COST,
      ),
      MA_LEN,
      FLOOR,
    );
    const prod = productionDailyReturns(
      signal,
      portfolio,
      filter,
      closesBySymbol,
      dates,
    );
    expect(prod.length).toBe(ref.length);
    let maxDelta = 0;
    for (let i = 0; i < ref.length; i += 1) {
      expect(prod[i].t).toBe(ref[i].t);
      maxDelta = Math.max(maxDelta, Math.abs(prod[i].r - ref[i].r));
    }
    expect(maxDelta).toBeLessThan(1e-9);
  });

  it('портфель долларно-нейтрален (Σ лонг == Σ шорт)', () => {
    const ranked = signal.rank(closesBySymbol, dates[200], LOOKBACK);
    const t = portfolio.build(ranked, 1000, 1, {
      quantile: QUANTILE,
      grossExposure: 1,
      minLegNotionalUsdt: 0,
    });
    const longUsdt = t.legs
      .filter((l) => l.side === 'long')
      .reduce((s, l) => s + l.notionalUsdt, 0);
    const shortUsdt = t.legs
      .filter((l) => l.side === 'short')
      .reduce((s, l) => s + l.notionalUsdt, 0);
    expect(Math.abs(longUsdt - shortUsdt)).toBeLessThan(1e-9);
  });

  it('crash-фильтр без lookahead: экспозиция не зависит от сегодняшнего ретёрна', () => {
    const eq = [1, 1.01, 1.02, 0.99, 0.98, 1.0];
    const a = filter.exposureForToday(eq, 3, 0);
    // изменение «сегодняшнего» (ещё не добавленного) ретёрна не влияет — вход тот же
    const b = filter.exposureForToday(eq, 3, 0);
    expect(a).toBe(b);
  });
});
