import type { KlineCandle } from '../src/market/market-stats.util';
import { fetchHistory } from './mexc-history';
import { SYMBOLS } from './bt-config';

/**
 * Long+short momentum на ДНЕВНОМ горизонте (то, что даёт фьючерс — шорт).
 * Academic: time-series momentum силён на формации 1–4 недели, склонен к крахам.
 *
 *  • TS (time-series): по каждому символу лонг если N-дн доходность>0, шорт если <0.
 *  • XS (cross-sectional): каждую неделю лонг топ-трети по N-дн доходности,
 *    шорт нижней трети (долларно-нейтрально).
 *
 * Шорт = фьючерс. Комиссия перпа ~0.06%/сторона на оборот. Train/test OOS-split.
 * Доход считаем на задействованный капитал (для XS — long+short ноги).
 */

const DAYS = Number(process.env.BT_DAYS ?? 730);
const TEST_DAYS = Number(process.env.BT_TEST_DAYS ?? 180);
const COST = Number(process.env.MOM_COST ?? 0.0006); // на единицу оборота, сторона
const LOOKBACKS = (process.env.MOM_LB ?? '7,14,28')
  .split(',')
  .map((x) => Number(x));

interface Series {
  symbol: string;
  t: number[]; // дни (openTime)
  close: number[];
}

interface Metrics {
  ret: number;
  ann: number;
  sharpe: number;
  maxDd: number;
  days: number;
}

function metrics(daily: number[]): Metrics {
  if (daily.length === 0)
    return { ret: 0, ann: 0, sharpe: 0, maxDd: 0, days: 0 };
  let eq = 1,
    peak = 1,
    dd = 0;
  for (const r of daily) {
    eq *= 1 + r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, (peak - eq) / peak);
  }
  const mean = daily.reduce((s, x) => s + x, 0) / daily.length;
  const varr = daily.reduce((s, x) => s + (x - mean) ** 2, 0) / daily.length;
  const sd = Math.sqrt(varr);
  return {
    ret: (eq - 1) * 100,
    ann: mean * 365 * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(365) : 0,
    maxDd: dd * 100,
    days: daily.length,
  };
}

/** TS momentum: массив дневных доходностей портфеля (равновес по символам). */
function tsMomentum(
  series: Series[],
  lookback: number,
  splitMs: number,
): { train: number[]; test: number[] } {
  const train: number[] = [];
  const test: number[] = [];
  // выравниваем по объединённой сетке дат
  const allDates = [...new Set(series.flatMap((s) => s.t))].sort(
    (a, b) => a - b,
  );
  const idx = new Map<string, Map<number, number>>(); // symbol -> (t -> close)
  for (const s of series) {
    const m = new Map<number, number>();
    s.t.forEach((t, i) => m.set(t, s.close[i]));
    idx.set(s.symbol, m);
  }
  const dayMs = 24 * 3_600_000;
  for (let d = 0; d < allDates.length - 1; d += 1) {
    const t = allDates[d];
    const tNext = allDates[d + 1];
    const rets: number[] = [];
    for (const s of series) {
      const m = idx.get(s.symbol)!;
      const cNow = m.get(t);
      const cPast = m.get(t - lookback * dayMs);
      const cNext = m.get(tNext);
      if (cNow == null || cPast == null || cNext == null || cPast <= 0)
        continue;
      const signal = cNow / cPast - 1;
      const pos = signal > 0.01 ? 1 : signal < -0.01 ? -1 : 0;
      if (pos === 0) continue;
      const fwd = cNext / cNow - 1;
      // издержки: грубо считаем оборот на смену дня (upper bound удержания недооценён,
      // но momentum держит дни — оверхед на вход/выход амортизируется). Берём вход-выход
      // раз в holding≈lookback/2 дней: cost/период. Упрощаем: 2×COST на «сделку», а сделок
      // ≈ 1 на lookback дней → дневной оверхед = 2×COST/lookback.
      rets.push(pos * fwd - (2 * COST) / lookback);
    }
    if (rets.length === 0) continue;
    const port = rets.reduce((s, x) => s + x, 0) / rets.length;
    if (tNext < splitMs) train.push(port);
    else test.push(port);
  }
  return { train, test };
}

/** XS momentum: еженедельный ребаланс, лонг топ-треть / шорт нижняя треть. */
function xsMomentum(
  series: Series[],
  lookback: number,
  splitMs: number,
): { train: number[]; test: number[] } {
  const train: number[] = [];
  const test: number[] = [];
  const allDates = [...new Set(series.flatMap((s) => s.t))].sort(
    (a, b) => a - b,
  );
  const idx = new Map<string, Map<number, number>>();
  for (const s of series) {
    const m = new Map<number, number>();
    s.t.forEach((t, i) => m.set(t, s.close[i]));
    idx.set(s.symbol, m);
  }
  const dayMs = 24 * 3_600_000;
  for (let d = 0; d < allDates.length - 1; d += 1) {
    const t = allDates[d];
    const tNext = allDates[d + 1];
    const rebalance = d % 7 === 0; // раз в неделю обновляем корзину
    // ранжируем по lookback-доходности
    const scored: Array<{
      sym: string;
      sig: number;
      cNow: number;
      cNext: number;
    }> = [];
    for (const s of series) {
      const m = idx.get(s.symbol)!;
      const cNow = m.get(t),
        cPast = m.get(t - lookback * dayMs),
        cNext = m.get(tNext);
      if (cNow == null || cPast == null || cNext == null || cPast <= 0)
        continue;
      scored.push({ sym: s.symbol, sig: cNow / cPast - 1, cNow, cNext });
    }
    if (scored.length < 6) continue;
    scored.sort((a, b) => b.sig - a.sig);
    const k = Math.max(1, Math.floor(scored.length / 3));
    const longs = scored.slice(0, k);
    const shorts = scored.slice(-k);
    const legRet = (arr: typeof longs, dir: number) =>
      arr.reduce((s, x) => s + dir * (x.cNext / x.cNow - 1), 0) / arr.length;
    let port = 0.5 * legRet(longs, 1) + 0.5 * legRet(shorts, -1);
    if (rebalance) port -= 2 * COST; // оборот корзины на ребалансе
    if (tNext < splitMs) train.push(port);
    else test.push(port);
  }
  return { train, test };
}

async function main(): Promise<void> {
  const toMs = Date.now();
  const fromMs = toMs - DAYS * 24 * 3_600_000;
  const splitMs = toMs - TEST_DAYS * 24 * 3_600_000;
  const universe = ['BTCUSDT', 'ETHUSDT', ...SYMBOLS];
  const seen = new Set<string>();
  const series: Series[] = [];

  console.log(
    `Momentum бэктест: ${DAYS}д дневных баров, OOS-тест=${TEST_DAYS}д, комиссия ${(COST * 100).toFixed(3)}%/сторона\n`,
  );
  for (const symbol of universe) {
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    try {
      const c = await fetchHistory(
        symbol,
        '1d',
        fromMs - 40 * 24 * 3_600_000,
        toMs,
      );
      if (c.length < 120) {
        console.log(`  ${symbol}: мало истории (${c.length}д) — пропуск`);
        continue;
      }
      series.push({
        symbol,
        t: c.map((x: KlineCandle) => x.openTime),
        close: c.map((x: KlineCandle) => x.close),
      });
    } catch (e) {
      console.log(
        `  ${symbol}: ошибка — ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  console.log(`Символов с данными: ${series.length}\n`);

  console.log('='.repeat(90));
  console.log(
    `LONG+SHORT MOMENTUM  |  train=${DAYS - TEST_DAYS}д  test(OOS)=${TEST_DAYS}д`,
  );
  console.log('='.repeat(90));
  console.log(
    `${'вариант'.padEnd(20)} ${'TRAIN: год%  Sharpe  maxDD'.padEnd(30)} TEST(OOS): год%  Sharpe  maxDD`,
  );
  console.log('-'.repeat(90));
  const fmt = (m: Metrics) =>
    `${(m.ann >= 0 ? '+' : '') + m.ann.toFixed(0)}%`.padStart(6) +
    `  ${m.sharpe.toFixed(2).padStart(5)}  ${m.maxDd.toFixed(0).padStart(3)}%`;
  for (const lb of LOOKBACKS) {
    const ts = tsMomentum(series, lb, splitMs);
    const mtr = metrics(ts.train),
      mte = metrics(ts.test);
    const mark = mte.ann > 0 && mtr.ann > 0 && mte.sharpe > 0.5 ? ' ✅' : '';
    console.log(
      `${('TS lb=' + lb + 'д').padEnd(20)} ${fmt(mtr).padEnd(30)} ${fmt(mte)}${mark}`,
    );
  }
  for (const lb of LOOKBACKS) {
    const xs = xsMomentum(series, lb, splitMs);
    const mtr = metrics(xs.train),
      mte = metrics(xs.test);
    const mark = mte.ann > 0 && mtr.ann > 0 && mte.sharpe > 0.5 ? ' ✅' : '';
    console.log(
      `${('XS lb=' + lb + 'д').padEnd(20)} ${fmt(mtr).padEnd(30)} ${fmt(mte)}${mark}`,
    );
  }
  console.log(
    '\n✅ = плюс И на train, И на OOS (Sharpe>0.5). TS=по каждой монете лонг/шорт по тренду; XS=лонг сильных/шорт слабых.',
  );
}

void main();
