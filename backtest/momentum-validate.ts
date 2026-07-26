import type { KlineCandle } from '../src/market/market-stats.util';
import { fetchHistory } from './mexc-history';
import { SYMBOLS } from './bt-config';

/**
 * Жёсткая валидация cross-sectional momentum перед любым кодом на фьючерс.
 *
 * Отличия от первого прогона (momentum.ts), делающие оценку честнее:
 *  • ФИКСИРОВАННАЯ корзина между ребалансами (раньше ранг пересчитывался каждый
 *    день, а издержки брались раз в неделю — недооценка turnover). Теперь позиции
 *    держатся rebalDays дней, издержки = реальный оборот при смене корзины.
 *  • Сетка робастности: lookback × частота ребаланса × квантиль. Edge должен
 *    держаться на БОЛЬШИНСТВЕ ячеек, а не в одной «сладкой точке».
 *  • Разбивка по годам (walk-forward стабильность), а не один train/test.
 *  • Vol-таргетинг: масштаб экспозиции обратно волатильности — против крахов.
 */

const DAYS = Number(process.env.BT_DAYS ?? 1095); // 3 года
const TEST_DAYS = Number(process.env.BT_TEST_DAYS ?? 180);
const COST = Number(process.env.MOM_COST ?? 0.0006); // перп taker, сторона
const VOL_TARGET_ANN = Number(process.env.MOM_VOLTGT ?? 0.4); // целевая годовая vol при таргетинге
const LEV_CAP = 3;

// Расширенный ликвидный универсум (перпы с многолетней историей + текущая корзина).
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
  let longs: string[] = [];
  let shorts: string[] = [];
  const byName = new Map(series.map((s) => [s.symbol, s.close]));

  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    let rebalCost = 0;

    if (d % cfg.rebalDays === 0) {
      const scored: Array<{ sym: string; sig: number }> = [];
      for (const s of series) {
        const cNow = s.close.get(t);
        const cPast = s.close.get(t - cfg.lookback * DAY);
        if (cNow == null || cPast == null || cPast <= 0) continue;
        scored.push({ sym: s.symbol, sig: cNow / cPast - 1 });
      }
      if (scored.length >= 6) {
        scored.sort((a, b) => b.sig - a.sig);
        const k = Math.max(1, Math.floor(scored.length * cfg.quantile));
        const nL = scored.slice(0, k).map((x) => x.sym);
        const nS = scored.slice(-k).map((x) => x.sym);
        // оборот: доля изменившихся имён в каждой ноге
        const changed =
          nL.filter((x) => !longs.includes(x)).length +
          nS.filter((x) => !shorts.includes(x)).length;
        const denom = nL.length + nS.length;
        rebalCost = denom > 0 ? (changed / denom) * 2 * COST : 0;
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
    const r = 0.5 * leg(longs, 1) + 0.5 * leg(shorts, -1) - rebalCost;
    out.push({ t: tNext, r });
  }
  return out;
}

/** Vol-таргетинг: плечо_t = целевая_дневная_vol / трейлинг-vol_{t-1}, cap. */
function volTarget(rets: DailyRet[], win = 20): DailyRet[] {
  const targetDaily = VOL_TARGET_ANN / Math.sqrt(365);
  const out: DailyRet[] = [];
  for (let i = 0; i < rets.length; i += 1) {
    const from = Math.max(0, i - win);
    const w = rets.slice(from, i).map((x) => x.r);
    let lev = 1;
    if (w.length >= 5) {
      const m = w.reduce((s, x) => s + x, 0) / w.length;
      const sd = Math.sqrt(w.reduce((s, x) => s + (x - m) ** 2, 0) / w.length);
      lev = sd > 0 ? Math.min(LEV_CAP, targetDaily / sd) : 1;
    }
    out.push({ t: rets[i].t, r: lev * rets[i].r });
  }
  return out;
}

interface M {
  ann: number;
  sharpe: number;
  maxDd: number;
  n: number;
}
function metrics(rets: DailyRet[]): M {
  const a = rets.map((x) => x.r);
  if (a.length === 0) return { ann: 0, sharpe: 0, maxDd: 0, n: 0 };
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
    n: a.length,
  };
}

function fmtM(m: M): string {
  return `${((m.ann >= 0 ? '+' : '') + m.ann.toFixed(0) + '%').padStart(6)}  Sh ${m.sharpe.toFixed(2).padStart(5)}  DD ${m.maxDd.toFixed(0).padStart(2)}%`;
}

async function main(): Promise<void> {
  const toMs = Date.now();
  const fromMs = toMs - DAYS * DAY;
  const splitMs = toMs - TEST_DAYS * DAY;

  const series: Series[] = [];
  for (const symbol of UNIVERSE) {
    try {
      const c = await fetchHistory(symbol, '1d', fromMs - 50 * DAY, toMs);
      if (c.length < 200) {
        console.log(`  ${symbol}: мало истории (${c.length}д) — пропуск`);
        continue;
      }
      series.push({
        symbol,
        close: new Map(c.map((x: KlineCandle) => [x.openTime, x.close])),
      });
    } catch (e) {
      console.log(
        `  ${symbol}: ошибка — ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  const dates = [...new Set(series.flatMap((s) => [...s.close.keys()]))].sort(
    (a, b) => a - b,
  );
  console.log(
    `\nСимволов: ${series.length}, дней: ${dates.length}, история ~${DAYS}д, OOS=${TEST_DAYS}д\n`,
  );

  // ── 1. Сетка робастности ────────────────────────────────────────────────
  console.log('='.repeat(84));
  console.log(
    '1) РОБАСТНОСТЬ (ячейка = конфиг). Edge должен держаться на большинстве, не в одной.',
  );
  console.log('='.repeat(84));
  console.log(
    `${'lb / rebal / q'.padEnd(20)} ${'ВЕСЬ ПЕРИОД'.padEnd(26)} OOS (последние ${TEST_DAYS}д)`,
  );
  console.log('-'.repeat(84));
  let posFull = 0,
    posOos = 0,
    total = 0;
  const grid: Cfg[] = [];
  // BT-9: сетка расширена вокруг боевой точки (lb21/rebal14/q0.33). rebalDays=15
  // — из-за дрейфа каденции (находка F3), 21 — верхняя граница здравого смысла,
  // quantile 0.4 — более широкая корзина. Это КАРТА УСТОЙЧИВОСТИ, а не повод
  // перевыбрать конфиг: параметры зафиксированы валидацией (см. §0 плана BT).
  for (const lookback of [14, 21, 28, 42]) {
    for (const rebalDays of [7, 14, 15, 21]) {
      for (const quantile of [0.4, 0.33, 0.25])
        grid.push({ lookback, rebalDays, quantile });
    }
  }
  for (const cfg of grid) {
    const all = simulate(series, dates, cfg);
    const full = metrics(all);
    const oos = metrics(all.filter((x) => x.t >= splitMs));
    total += 1;
    if (full.ann > 0) posFull += 1;
    if (oos.ann > 0 && oos.sharpe > 0.5) posOos += 1;
    const tag = `lb${cfg.lookback} r${cfg.rebalDays} q${cfg.quantile}`;
    const mark = oos.ann > 0 && oos.sharpe > 0.5 && full.ann > 0 ? ' ✅' : '';
    console.log(
      `${tag.padEnd(20)} ${fmtM(full).padEnd(26)} ${fmtM(oos)}${mark}`,
    );
  }
  console.log('-'.repeat(84));
  console.log(
    `Положительных: весь период ${posFull}/${total}, OOS(Sharpe>0.5) ${posOos}/${total}`,
  );

  // ── 2. Разбивка по годам (walk-forward стабильность) референс-конфига ──────
  const ref: Cfg = { lookback: 28, rebalDays: 7, quantile: 0.33 };
  const refRets = simulate(series, dates, ref);
  console.log('\n' + '='.repeat(84));
  console.log(`2) СТАБИЛЬНОСТЬ ПО ГОДАМ  (референс: lb28 rebal7 q0.33)`);
  console.log('='.repeat(84));
  const byYear = new Map<number, DailyRet[]>();
  for (const r of refRets) {
    const y = new Date(r.t).getUTCFullYear();
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y)!.push(r);
  }
  for (const [y, rs] of [...byYear.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(`  ${y}: ${fmtM(metrics(rs))}  (${rs.length} дн)`);
  }

  // ── 3. Vol-таргетинг vs без ───────────────────────────────────────────────
  console.log('\n' + '='.repeat(84));
  console.log(
    `3) VOL-ТАРГЕТИНГ против крахов (референс-конфиг, цель ${(VOL_TARGET_ANN * 100).toFixed(0)}% год. vol, плечо ≤${LEV_CAP})`,
  );
  console.log('='.repeat(84));
  const vt = volTarget(refRets);
  console.log(
    `  без таргетинга:  весь ${fmtM(metrics(refRets))}   OOS ${fmtM(metrics(refRets.filter((x) => x.t >= splitMs)))}`,
  );
  console.log(
    `  с таргетингом:   весь ${fmtM(metrics(vt))}   OOS ${fmtM(metrics(vt.filter((x) => x.t >= splitMs)))}`,
  );
  console.log(
    '\nВердикт печатается выше: смотри долю ✅ в сетке и знак по каждому году.',
  );
}

void main();
