import { MomentumSignalService } from './momentum-signal.service';
import { PortfolioService } from './portfolio.service';
import { CrashFilterService } from './crash-filter.service';
import {
  simulateCore,
  equityFilterCore,
  type CoreSeries,
  type DailyRet,
} from '../../backtest/momentum-core';
import { loadParitySeries } from '../../backtest/parity-fixtures';
import {
  DAY,
  STALE_HISTORY_DAYS,
  UNIVERSE,
} from '../../backtest/momentum-detailed';

/**
 * PARITY-ТЕСТ на РЕАЛЬНЫХ данных (дополняет синтетический momentum-parity.spec.ts).
 * Синтетика доказывает, что формула верна; этот тест доказывает, что продакшн-путь
 * не расходится с reference-ядром на настоящей истории — с её пропусками (молодые
 * листинги), неравной длиной серий и реальным количеством символов. Ряды —
 * пинованные фикстуры `backtest/fixtures/`, те же, на которых шла валидация
 * (HR-M1, HR-M12): выбирать файл из скрэтч-кэша по ширине окна значило сверять
 * формулу на том, что случайно лежит на диске.
 */

const LOOKBACK = 21;
const REBAL = 14;
const QUANTILE = 0.33;
const COST = 0.0006;
const MA_LEN = 30;
const FLOOR = 0;

/** Тот же продакшн-компоновочный путь, что в синтетическом parity-тесте. */
function productionDailyReturns(
  signal: MomentumSignalService,
  portfolio: PortfolioService,
  filter: CrashFilterService,
  closesBySymbol: Map<string, Map<number, number>>,
  dates: number[],
): DailyRet[] {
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
        const m = closesBySymbol.get(sym);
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

const series = loadParitySeries(UNIVERSE);
// Сортированный union дат всех рядов — та же логика, что в simulateCore.
const d = [...new Set(series.flatMap((s) => [...s.close.keys()]))].sort(
  (a, b) => a - b,
);

// Фикстуры лежат в гите, поэтому тест больше не пропускается «если кэш не прогрет»:
// на чистом клоне и на CI он гейт, а не зелёный прочерк.
describe('momentum parity (пинованные ряды backtest/fixtures): продакшн == reference-ядро', () => {
  const signal = new MomentumSignalService();
  const portfolio = new PortfolioService();
  const filter = new CrashFilterService();

  it('на вход идёт весь универсум — ни один символ не выпал из фикстур', () => {
    expect(series.map((s) => s.symbol)).toEqual(UNIVERSE);
  });

  // Регресс на находку 20.09.2026: Binance делистнул XMR 20.02.2024, кэш
  // обрывался на этой дате, и символ молча выпадал из ранга оракула, оставаясь
  // в универсуме прода. Сравниваем с концом самого свежего ряда, а не с
  // «сегодня»: тест не должен краснеть просто оттого, что кэш давно не грели.
  it('история каждого символа доходит до конца окна — источник не обрывает ряд молча', () => {
    const lastMs = (s: CoreSeries): number => Math.max(...s.close.keys());
    const newest = Math.max(...series.map(lastMs));

    const stale = series
      .filter((s) => lastMs(s) < newest - STALE_HISTORY_DAYS * DAY)
      .map(
        (s) =>
          `${s.symbol} (до ${new Date(lastMs(s)).toISOString().slice(0, 10)})`,
      );

    expect(stale).toEqual([]);
  });

  it('дневные доходности продакшн-пути == simulateCore+equityFilterCore на реальной истории (|Δ|<1e-9)', () => {
    const closesBySymbol = new Map(series.map((s) => [s.symbol, s.close]));
    const ref = equityFilterCore(
      simulateCore(
        series,
        d,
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
      d,
    );
    expect(prod.length).toBe(ref.length);
    let maxDelta = 0;
    for (let i = 0; i < ref.length; i += 1) {
      expect(prod[i].t).toBe(ref[i].t);
      maxDelta = Math.max(maxDelta, Math.abs(prod[i].r - ref[i].r));
    }
    expect(maxDelta).toBeLessThan(1e-9);

    // Справочно (не гейт метрик, только видимость): аннуализированная доходность
    // на пинованных рядах — сверяй с числом в `docs/links/parity.md`.
    const eq = prod.reduce((acc, x) => acc * (1 + x.r), 1);
    const years = prod.length / 365;

    console.log(
      `  [parity-real] символов=${series.length} дней=${prod.length} итог=${((eq - 1) * 100).toFixed(0)}% (~${((eq ** (1 / years) - 1) * 100).toFixed(0)}%/год)`,
    );
  });
});
