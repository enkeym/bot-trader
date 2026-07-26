import type { KlineCandle } from '../src/market/market-stats.util';
import { fetchHistory } from './mexc-history';
import { SYMBOLS } from './bt-config';

/**
 * Тест робастности по СОСТАВУ КОРЗИНЫ — последняя ось валидации XS momentum.
 * Вопрос: edge реальный или держится на нескольких удачных монетах? Гоняем
 * финальный конфиг (lb21, ребаланс 14д, треть, + equity-MA30 фильтр краха) по
 * разным универсумам: majors-only, alts-only, full, случайные подмножества, top-10.
 * Если плюс держится почти везде — edge структурный, не пойманная удача.
 */

const DAYS = Number(process.env.BT_DAYS ?? 1095);
const TEST_DAYS = Number(process.env.BT_TEST_DAYS ?? 180);
const COST = Number(process.env.MOM_COST ?? 0.0006);
const REF = { lookback: 21, rebalDays: 14, quantile: 0.33 };
const DAY = 24 * 3_600_000;

const MAJORS = [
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
];
const ALTS = [...SYMBOLS.filter((s) => !MAJORS.includes(s))];
const TOP10 = [
  'BTCUSDT',
  'ETHUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'SOLUSDT',
  'DOGEUSDT',
  'ADAUSDT',
  'LINKUSDT',
  'LTCUSDT',
  'AVAXUSDT',
];
const FULL = [...new Set([...MAJORS, ...SYMBOLS])];

interface Series {
  symbol: string;
  close: Map<number, number>;
}
interface DailyRet {
  t: number;
  r: number;
}
interface Cfg {
  lookback: number;
  rebalDays: number;
  quantile: number;
}

function simulate(series: Series[], dates: number[], cfg: Cfg): DailyRet[] {
  const out: DailyRet[] = [];
  let longs: string[] = [],
    shorts: string[] = [];
  const byName = new Map(series.map((s) => [s.symbol, s.close]));
  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d],
      tNext = dates[d + 1];
    let rebalCost = 0;
    if (d % cfg.rebalDays === 0) {
      const scored: Array<{ sym: string; sig: number }> = [];
      for (const s of series) {
        const cNow = s.close.get(t),
          cPast = s.close.get(t - cfg.lookback * DAY);
        if (cNow == null || cPast == null || cPast <= 0) continue;
        scored.push({ sym: s.symbol, sig: cNow / cPast - 1 });
      }
      if (scored.length >= 6) {
        scored.sort((a, b) => b.sig - a.sig);
        const k = Math.max(1, Math.floor(scored.length * cfg.quantile));
        const nL = scored.slice(0, k).map((x) => x.sym);
        const nS = scored.slice(-k).map((x) => x.sym);
        const changed =
          nL.filter((x) => !longs.includes(x)).length +
          nS.filter((x) => !shorts.includes(x)).length;
        rebalCost = (changed / (nL.length + nS.length)) * 2 * COST || 0;
        longs = nL;
        shorts = nS;
      }
    }
    if (longs.length === 0 || shorts.length === 0) {
      out.push({ t: tNext, r: 0 });
      continue;
    }
    const leg = (arr: string[], dir: number) => {
      let s = 0,
        n = 0;
      for (const sym of arr) {
        const m = byName.get(sym)!;
        const a = m.get(t),
          b = m.get(tNext);
        if (a == null || b == null || a <= 0) continue;
        s += dir * (b / a - 1);
        n += 1;
      }
      return n > 0 ? s / n : 0;
    };
    out.push({
      t: tNext,
      r: 0.5 * leg(longs, 1) + 0.5 * leg(shorts, -1) - rebalCost,
    });
  }
  return out;
}

/** equity-MA30 фильтр краха (как в валидации). */
function equityFilter(rets: DailyRet[], maLen = 30, floor = 0): DailyRet[] {
  const out: DailyRet[] = [];
  const eqS: number[] = [];
  let eq = 1;
  for (let i = 0; i < rets.length; i += 1) {
    let exp = 1;
    if (i >= maLen) {
      const ma = eqS.slice(i - maLen, i).reduce((s, x) => s + x, 0) / maLen;
      exp = eqS[i - 1] > ma ? 1 : floor;
    }
    out.push({ t: rets[i].t, r: exp * rets[i].r });
    eq *= 1 + rets[i].r;
    eqS.push(eq);
  }
  return out;
}

interface M {
  ann: number;
  sharpe: number;
  maxDd: number;
}
function metrics(rets: DailyRet[]): M {
  const a = rets.map((x) => x.r);
  if (a.length === 0) return { ann: 0, sharpe: 0, maxDd: 0 };
  let eq = 1,
    peak = 1,
    dd = 0;
  for (const r of a) {
    eq *= 1 + r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, (peak - eq) / peak);
  }
  const m = a.reduce((s, x) => s + x, 0) / a.length;
  const sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length);
  return {
    ann: m * 365 * 100,
    sharpe: sd > 0 ? (m / sd) * Math.sqrt(365) : 0,
    maxDd: dd * 100,
  };
}
const f = (m: M) =>
  `${((m.ann >= 0 ? '+' : '') + m.ann.toFixed(0) + '%').padStart(6)}  Sh ${m.sharpe.toFixed(2).padStart(5)}  DD ${m.maxDd.toFixed(0).padStart(2)}%`;

// детерминированный PRNG для воспроизводимых случайных подмножеств
function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomSubset(all: string[], dropFrac: number, seed: number): string[] {
  const rng = mulberry32(seed);
  return all.filter(() => rng() > dropFrac);
}

async function main(): Promise<void> {
  const toMs = Date.now();
  const fromMs = toMs - DAYS * DAY;
  const splitMs = toMs - TEST_DAYS * DAY;

  const all = [...new Set([...FULL, ...MAJORS, ...TOP10])];
  const loaded = new Map<string, Series>();
  for (const symbol of all) {
    try {
      const c = await fetchHistory(symbol, '1d', fromMs - 50 * DAY, toMs);
      if (c.length < 200) continue;
      loaded.set(symbol, {
        symbol,
        close: new Map(c.map((x: KlineCandle) => [x.openTime, x.close])),
      });
    } catch {
      /* skip */
    }
  }
  const pick = (names: string[]): Series[] =>
    names.map((n) => loaded.get(n)).filter((s): s is Series => s != null);

  const variants: Array<{ name: string; syms: string[] }> = [
    { name: 'FULL (~27)', syms: FULL },
    { name: 'MAJORS-only (18)', syms: MAJORS },
    { name: 'ALTS-only (8)', syms: ALTS },
    { name: 'TOP-10', syms: TOP10 },
    { name: 'random −30% #1', syms: randomSubset(FULL, 0.3, 1) },
    { name: 'random −30% #2', syms: randomSubset(FULL, 0.3, 7) },
    { name: 'random −30% #3', syms: randomSubset(FULL, 0.3, 42) },
    { name: 'random −50% #4', syms: randomSubset(FULL, 0.5, 13) },
  ];

  console.log(
    `\nФинальный конфиг: lb${REF.lookback} ребаланс${REF.rebalDays}д треть + equity-MA30 фильтр. История ~${DAYS}д, OOS=${TEST_DAYS}д\n`,
  );
  console.log('='.repeat(94));
  console.log('РОБАСТНОСТЬ ПО СОСТАВУ КОРЗИНЫ (с фильтром краха)');
  console.log('='.repeat(94));
  console.log(
    `${'универсум'.padEnd(20)} ${'N'.padStart(3)}  ${'ВЕСЬ ПЕРИОД'.padEnd(26)} ${'OOS'.padEnd(26)}`,
  );
  console.log('-'.repeat(94));
  let posFull = 0,
    posOos = 0;
  for (const v of variants) {
    const s = pick(v.syms);
    if (s.length < 6) {
      console.log(
        `${v.name.padEnd(20)} ${String(s.length).padStart(3)}  <6 символов — пропуск`,
      );
      continue;
    }
    const dates = [...new Set(s.flatMap((x) => [...x.close.keys()]))].sort(
      (a, b) => a - b,
    );
    const filt = equityFilter(simulate(s, dates, REF));
    const full = metrics(filt),
      oos = metrics(filt.filter((x) => x.t >= splitMs));
    if (full.ann > 0) posFull += 1;
    if (oos.ann > 0) posOos += 1;
    const mark = full.ann > 0 && oos.ann > 0 ? ' ✅' : '';
    console.log(
      `${v.name.padEnd(20)} ${String(s.length).padStart(3)}  ${f(full).padEnd(26)} ${f(oos)}${mark}`,
    );
  }
  console.log('-'.repeat(94));
  console.log(
    `Положительных: весь период ${posFull}/${variants.length}, OOS ${posOos}/${variants.length}`,
  );
  console.log(
    '\nЕсли плюс держится и на majors-only, и на случайных подмножествах — edge структурный.',
  );
}

void main();
