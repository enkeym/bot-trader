import type { KlineCandle } from '../src/market/market-stats.util';
import { fetchHistory } from './mexc-history';
import { SYMBOLS } from './bt-config';

/**
 * Защита XS momentum от крахов (наивный vol-таргетинг не помог — см. валидацию).
 * Два режим-фильтра, оба БЕЗ lookahead (решение на день t по данным до t-1):
 *
 *  1) EQUITY-FILTER: экспозиция полная, только пока кривая эквити стратегии выше
 *     своей скользящей средней; ниже (стратегия в просадке/крах-режиме) — режем
 *     до floor. Идея: «торгуй моментум только когда сам моментум работает».
 *  2) DD-FILTER: экспозиция падает ступенями по просадке от пика эквити.
 *
 * Референс — робастный sweet spot из валидации: lb21, двухнедельный ребаланс, треть.
 */

const DAYS = Number(process.env.BT_DAYS ?? 1095);
const TEST_DAYS = Number(process.env.BT_TEST_DAYS ?? 180);
const COST = Number(process.env.MOM_COST ?? 0.0006);
const REF = { lookback: 21, rebalDays: 14, quantile: 0.33 };

const EXTRA = [
  'BNBUSDT',
  'XRPUSDT',
  'BCHUSDT',
  'ETCUSDT',
  'FILUSDT',
  'UNIUSDT',
  'AAVEUSDT',
];
const UNIVERSE = [...new Set(['BTCUSDT', 'ETHUSDT', ...SYMBOLS, ...EXTRA])];
const DAY = 24 * 3_600_000;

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

/** EQUITY-FILTER: экспозиция по положению эквити относительно своей SMA (по t-1). */
function equityFilter(
  rets: DailyRet[],
  maLen: number,
  floor: number,
): { rets: DailyRet[]; inMarketPct: number } {
  const out: DailyRet[] = [];
  const eqSeries: number[] = [];
  let eq = 1,
    inMkt = 0;
  for (let i = 0; i < rets.length; i += 1) {
    let exposure = 1;
    if (i >= maLen) {
      const prevEq = eqSeries[i - 1];
      const ma =
        eqSeries.slice(i - maLen, i).reduce((s, x) => s + x, 0) / maLen;
      exposure = prevEq > ma ? 1 : floor;
    }
    if (exposure > floor) inMkt += 1;
    const r = exposure * rets[i].r;
    out.push({ t: rets[i].t, r });
    eq *= 1 + rets[i].r; // фильтр смотрит на «сырую» кривую стратегии
    eqSeries.push(eq);
  }
  return { rets: out, inMarketPct: (inMkt / rets.length) * 100 };
}

/** DD-FILTER: экспозиция ступенями по просадке «сырой» эквити от пика (по t-1). */
function ddFilter(rets: DailyRet[]): DailyRet[] {
  const out: DailyRet[] = [];
  let eq = 1,
    peak = 1;
  for (let i = 0; i < rets.length; i += 1) {
    const dd = (peak - eq) / peak; // просадка на конец t-1
    const exposure = dd > 0.15 ? 0.25 : dd > 0.08 ? 0.6 : 1;
    out.push({ t: rets[i].t, r: exposure * rets[i].r });
    eq *= 1 + rets[i].r;
    peak = Math.max(peak, eq);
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

function byYear(rets: DailyRet[]): string {
  const map = new Map<number, DailyRet[]>();
  for (const r of rets) {
    const y = new Date(r.t).getUTCFullYear();
    (map.get(y) ?? map.set(y, []).get(y)!).push(r);
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([y, rs]) => `${y}: ${f(metrics(rs))}`)
    .join('   ');
}

async function main(): Promise<void> {
  const toMs = Date.now();
  const fromMs = toMs - DAYS * DAY;
  const splitMs = toMs - TEST_DAYS * DAY;
  const series: Series[] = [];
  for (const symbol of UNIVERSE) {
    try {
      const c = await fetchHistory(symbol, '1d', fromMs - 50 * DAY, toMs);
      if (c.length < 200) continue;
      series.push({
        symbol,
        close: new Map(c.map((x: KlineCandle) => [x.openTime, x.close])),
      });
    } catch {
      /* skip */
    }
  }
  const dates = [...new Set(series.flatMap((s) => [...s.close.keys()]))].sort(
    (a, b) => a - b,
  );
  const base = simulate(series, dates, REF);
  console.log(
    `\nРеференс: lb${REF.lookback} rebal${REF.rebalDays} q${REF.quantile}  |  символов ${series.length}, дней ${dates.length}\n`,
  );

  const oos = (r: DailyRet[]) => r.filter((x) => x.t >= splitMs);
  const variants: Array<{ name: string; rets: DailyRet[]; inMkt?: number }> = [
    { name: 'без защиты', rets: base },
  ];
  for (const ma of [30, 50]) {
    for (const floor of [0, 0.25]) {
      const e = equityFilter(base, ma, floor);
      variants.push({
        name: `equity-MA${ma} floor${floor}`,
        rets: e.rets,
        inMkt: e.inMarketPct,
      });
    }
  }
  variants.push({ name: 'dd-filter (15/8%)', rets: ddFilter(base) });

  console.log('='.repeat(92));
  console.log(
    'ЗАЩИТА ОТ КРАХОВ — весь период vs OOS  (цель: срезать просадку, сохранив доход)',
  );
  console.log('='.repeat(92));
  console.log(
    `${'вариант'.padEnd(22)} ${'ВЕСЬ ПЕРИОД'.padEnd(26)} ${'OOS'.padEnd(26)} %в рынке`,
  );
  console.log('-'.repeat(92));
  for (const v of variants) {
    console.log(
      `${v.name.padEnd(22)} ${f(metrics(v.rets)).padEnd(26)} ${f(metrics(oos(v.rets))).padEnd(26)} ${v.inMkt != null ? v.inMkt.toFixed(0) + '%' : '100%'}`,
    );
  }

  console.log('\n' + '='.repeat(92));
  console.log(
    'ПО ГОДАМ — сравнение «без защиты» vs лучший equity-фильтр (видно, вытащен ли 2026)',
  );
  console.log('='.repeat(92));
  console.log('  без защиты:        ', byYear(base));
  const best = equityFilter(base, 50, 0).rets;
  console.log('  equity-MA50 flat:  ', byYear(best));
}

void main();
