import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MomentumSignalService } from './momentum-signal.service';
import { PortfolioService } from './portfolio.service';
import { CrashFilterService } from './crash-filter.service';
import {
  simulateCore,
  equityFilterCore,
  type CoreSeries,
  type DailyRet,
} from '../../backtest/momentum-core';
import { historySourceTag } from '../../backtest/mexc-history';
import {
  DAY,
  STALE_HISTORY_DAYS,
  UNIVERSE,
} from '../../backtest/momentum-detailed';

/**
 * PARITY-ТЕСТ на РЕАЛЬНЫХ данных (дополняет синтетический momentum-parity.spec.ts).
 * Синтетика доказывает, что формула верна; этот тест доказывает, что продакшн-путь
 * не расходится с reference-ядром на настоящей истории — с её пропусками (молодые
 * листинги), неравной длиной серий и реальным количеством символов. Источник —
 * тот же `backtest/.cache`, что использовался при валидации (HR-M1).
 */

const CACHE_DIR = join(__dirname, '..', '..', 'backtest', '.cache');
const LOOKBACK = 21;
const REBAL = 14;
const QUANTILE = 0.33;
const COST = 0.0006;
const MA_LEN = 30;
const FLOOR = 0;

interface RawCandle {
  openTime: number;
  close: number;
}

/**
 * Берёт для символа кэш-файл 1d с самым широким покрытием (fromMs..toMs в
 * имени), при равной ширине — самый свежий по `toMs`. Без второго признака
 * прогоны разных дат дают файлы одинаковой ширины, порядок `readdirSync`
 * решает, какой возьмётся, и символы приезжают из РАЗНЫХ поколений кэша —
 * ряды кончаются в разные дни, и это выглядит как обрыв истории.
 */
function pickWidestCacheFile(symbol: string): string | null {
  let files: string[];
  try {
    files = readdirSync(CACHE_DIR);
  } catch {
    return null;
  }
  // Метка источника отсекает кэш делистнутого символа со старого источника.
  const prefix = `${symbol}${historySourceTag(symbol)}-1d-`;
  let best: { file: string; span: number; toMs: number } | null = null;
  for (const f of files) {
    if (!f.startsWith(prefix) || !f.endsWith('.json')) continue;
    const m = /-1d-(\d+)-(\d+)\.json$/.exec(f);
    if (!m) continue;
    const toMs = Number(m[2]);
    const span = toMs - Number(m[1]);
    const better =
      best == null ||
      span > best.span ||
      (span === best.span && toMs > best.toMs);
    if (better) best = { file: f, span, toMs };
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

const series = loadRealSeries(UNIVERSE);
const hasCache = series.length >= 6;
const d = hasCache
  ? (() => {
      // используем максимальное пересечение дат: сортированный union, затем фильтр
      // до диапазона, где есть хотя бы 6 символов (та же логика, что simulateCore).
      const all = [...new Set(series.flatMap((s) => [...s.close.keys()]))].sort(
        (a, b) => a - b,
      );
      return all;
    })()
  : [];

// Пропускаем, если кэш бэктеста не прогрет — это дополняющий, не блокирующий тест
// (базовый гейт — синтетический momentum-parity.spec.ts, он всегда проходит).
(hasCache ? describe : describe.skip)(
  'momentum parity (РЕАЛЬНЫЕ данные из backtest/.cache): продакшн == reference-ядро',
  () => {
    const signal = new MomentumSignalService();
    const portfolio = new PortfolioService();
    const filter = new CrashFilterService();

    it(`загружено символов с историей: ${series.length}/${UNIVERSE.length}`, () => {
      expect(series.length).toBeGreaterThanOrEqual(6);
    });

    // Регресс на находку 20.09.2026: Binance делистнул XMR 20.02.2024, кэш
    // обрывался на этой дате, и символ молча выпадал из ранга оракула, оставаясь
    // в универсуме прода. Сравниваем с концом самого свежего ряда, а не с
    // «сегодня»: тест не должен краснеть просто оттого, что кэш давно не грели.
    it('история каждого символа доходит до конца кэша — источник не обрывает ряд молча', () => {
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
      // на этом кэш-срезе — ожидаемо в районе валидированного профиля стратегии.
      const eq = prod.reduce((acc, x) => acc * (1 + x.r), 1);
      const years = prod.length / 365;

      console.log(
        `  [parity-real] символов=${series.length} дней=${prod.length} итог=${((eq - 1) * 100).toFixed(0)}% (~${((eq ** (1 / years) - 1) * 100).toFixed(0)}%/год)`,
      );
    });
  },
);
