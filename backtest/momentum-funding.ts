import { equityFilterCore, type DailyRet } from './momentum-core';
import {
  fetchFunding,
  fetchBinanceFundingRate,
  fetchMexcFundingRate,
  type Funding,
} from './funding-history';
import {
  assertParityWithCore,
  byYear,
  COST,
  DAY,
  FILTER_FLOOR,
  fmtM,
  loadHistory,
  MA_LEN,
  metrics,
  MEXC_SYMBOL,
  REF,
  simulateDetailed,
  UNIVERSE,
  type Holding,
} from './momentum-detailed';

/**
 * BT-1 (`docs/STRATEGY_BACKTEST_GAPS_PLAN.md`) — фандинг-издержки XS momentum.
 *
 * Бэктест валидации считал фандинг бесплатным. Портфель постоянно держит ~8
 * перп-лонгов и ~8 перп-шортов, фандинг списывается каждые 8ч. Наивное «на
 * нейтральном портфеле фандинг ≈ 0» для momentum сомнительно: лонги — недавние
 * памперы (фандинг задран положительный → лонг ПЛАТИТ), шорты — аутсайдеры в
 * капитуляции (фандинг часто отрицательный → шорт тоже ПЛАТИТ). Здесь считаем,
 * сколько это стоит на исторических ставках.
 *
 * Знак (важно, в плане он записан наоборот): rate > 0 — лонг платит шорту.
 * Значит drag = 0.5/kL × Σ_лонги(rate) − 0.5/kS × Σ_шорты(rate), r_net = r − drag.
 *
 * ГЕЙТ: с фандингом full-period ≥ +15%/год И OOS Sharpe ≥ 0.8.
 */

const STRESS = Number(process.env.BT_FUNDING_STRESS ?? 1.5);

interface SymbolDrag {
  symbol: string;
  paidAsLong: number;
  paidAsShort: number;
}

/**
 * Начисляет фандинг на корзины. Для каждого отрезка t→tNext берутся все
 * списания с fundingTime ∈ (t, tNext] — ровно те, что заплатила бы реальная
 * позиция, открытая на закрытии дня t.
 */
function applyFunding(
  rets: DailyRet[],
  holdings: Holding[],
  fundingBySymbol: Map<string, Funding[]>,
  multiplier: number,
): { rets: DailyRet[]; drags: number[]; bySymbol: Map<string, SymbolDrag> } {
  const holdingByNext = new Map(holdings.map((h) => [h.tNext, h]));
  const bySymbol = new Map<string, SymbolDrag>();
  const drags: number[] = [];
  const out: DailyRet[] = [];

  const sumRates = (symbol: string, from: number, to: number): number => {
    const list = fundingBySymbol.get(symbol);
    if (!list) return 0;
    let s = 0;
    for (const f of list) {
      if (f.t > from && f.t <= to) s += f.rate;
    }
    return s * multiplier;
  };
  const bump = (symbol: string, asLong: number, asShort: number): void => {
    const cur = bySymbol.get(symbol) ?? {
      symbol,
      paidAsLong: 0,
      paidAsShort: 0,
    };
    cur.paidAsLong += asLong;
    cur.paidAsShort += asShort;
    bySymbol.set(symbol, cur);
  };

  for (const r of rets) {
    const h = holdingByNext.get(r.t);
    if (!h || h.longs.length === 0 || h.shorts.length === 0) {
      out.push(r);
      drags.push(0);
      continue;
    }
    let longPay = 0;
    for (const sym of h.longs) {
      const rate = sumRates(sym, h.t, h.tNext);
      longPay += rate;
      bump(sym, (0.5 / h.longs.length) * rate, 0);
    }
    let shortEarn = 0;
    for (const sym of h.shorts) {
      const rate = sumRates(sym, h.t, h.tNext);
      shortEarn += rate;
      bump(sym, 0, (-0.5 / h.shorts.length) * rate);
    }
    const drag =
      (0.5 / h.longs.length) * longPay - (0.5 / h.shorts.length) * shortEarn;
    drags.push(drag);
    out.push({ t: r.t, r: r.r - drag });
  }
  return { rets: out, drags, bySymbol };
}

/** Сколько раз символ, который мы держим, пропадает из данных (BT-8, частота). */
function countHoldingGaps(
  holdings: Holding[],
  closes: Map<string, Map<number, number>>,
): number {
  let gaps = 0;
  for (const h of holdings) {
    for (const sym of [...h.longs, ...h.shorts]) {
      const m = closes.get(sym);
      if (m == null || m.get(h.tNext) == null) gaps += 1;
    }
  }
  return gaps;
}

async function printVenueRateDiff(): Promise<void> {
  console.log('\n' + '='.repeat(84));
  console.log(
    'СВЕРКА ТЕКУЩИХ СТАВОК: MEXC (боевая площадка) vs Binance (прокси истории)',
  );
  console.log('='.repeat(84));
  console.log(
    `${'символ'.padEnd(14)} ${'MEXC'.padStart(10)} ${'Binance'.padStart(10)} ${'Δ п.п.'.padStart(9)}`,
  );
  console.log('-'.repeat(84));
  const deltas: number[] = [];
  for (const symbol of UNIVERSE) {
    const mexcSymbol = MEXC_SYMBOL[symbol] ?? symbol.replace('USDT', '_USDT');
    const [mexc, bin] = await Promise.all([
      fetchMexcFundingRate(mexcSymbol),
      fetchBinanceFundingRate(symbol),
    ]);
    if (mexc == null || bin == null) {
      console.log(
        `${symbol.padEnd(14)} ${(mexc == null ? 'нет' : (mexc * 100).toFixed(4) + '%').padStart(10)} ${(bin == null ? 'нет' : (bin * 100).toFixed(4) + '%').padStart(10)} ${'—'.padStart(9)}`,
      );
      continue;
    }
    const d = (mexc - bin) * 100;
    deltas.push(Math.abs(d));
    console.log(
      `${symbol.padEnd(14)} ${((mexc * 100).toFixed(4) + '%').padStart(10)} ${((bin * 100).toFixed(4) + '%').padStart(10)} ${d.toFixed(4).padStart(9)}`,
    );
  }
  if (deltas.length > 0) {
    const avg = deltas.reduce((s, x) => s + x, 0) / deltas.length;
    console.log('-'.repeat(84));
    console.log(
      `Среднее |Δ| = ${avg.toFixed(4)} п.п. за период (макс ${Math.max(...deltas).toFixed(4)}). ` +
        `Стресс ×${STRESS} в таблице выше покрывает этот разрыв.`,
    );
  }
}

async function main(): Promise<void> {
  const { series, dates, fromMs, toMs, splitMs } = await loadHistory();
  console.log(`\nСимволов: ${series.length}, дней: ${dates.length}\n`);
  assertParityWithCore(series, dates, REF, COST);

  const base = simulateDetailed(series, dates, REF, COST);
  const closes = new Map(series.map((s) => [s.symbol, s.close]));

  console.log('\nЗагрузка истории фандинга (Binance fapi)…');
  const fundingBySymbol = new Map<string, Funding[]>();
  for (const s of series) {
    const f = await fetchFunding(s.symbol, fromMs - 50 * DAY, toMs);
    if (f == null) {
      console.log(
        `  ${s.symbol}: истории фандинга нет — считаем 0 (оптимистично)`,
      );
      continue;
    }
    fundingBySymbol.set(s.symbol, f);
  }
  console.log(`Символов со ставками: ${fundingBySymbol.size}/${series.length}`);

  const withFunding = applyFunding(
    base.rets,
    base.holdings,
    fundingBySymbol,
    1,
  );
  const stressed = applyFunding(
    base.rets,
    base.holdings,
    fundingBySymbol,
    STRESS,
  );

  // Фильтр краха применяем ко ВСЕМ вариантам: боевой профиль — с фильтром.
  const filt = (r: DailyRet[]): DailyRet[] =>
    equityFilterCore(r, MA_LEN, FILTER_FLOOR);
  const oos = (r: DailyRet[]): DailyRet[] => r.filter((x) => x.t >= splitMs);

  const rows: Array<{ name: string; rets: DailyRet[] }> = [
    { name: 'без фандинга (база)', rets: filt(base.rets) },
    { name: 'с фандингом', rets: filt(withFunding.rets) },
    { name: `с фандингом ×${STRESS}`, rets: filt(stressed.rets) },
  ];

  console.log('\n' + '='.repeat(84));
  console.log(
    'BT-1: ФАНДИНГ-ИЗДЕРЖКИ (все варианты — с equity-фильтром краха)',
  );
  console.log('='.repeat(84));
  console.log(`${'вариант'.padEnd(22)} ${'ВЕСЬ ПЕРИОД'.padEnd(28)} OOS`);
  console.log('-'.repeat(84));
  for (const r of rows) {
    console.log(
      `${r.name.padEnd(22)} ${fmtM(metrics(r.rets)).padEnd(28)} ${fmtM(metrics(oos(r.rets)))}`,
    );
  }

  console.log('\nПО ГОДАМ (с фандингом, с фильтром):');
  for (const [y, m] of byYear(filt(withFunding.rets))) {
    console.log(`  ${y}: ${fmtM(m)}`);
  }

  const avgDrag =
    withFunding.drags.reduce((s, x) => s + x, 0) / withFunding.drags.length;
  console.log(
    `\nСредний дневной drag портфеля: ${(avgDrag * 100).toFixed(4)}% ` +
      `(${(avgDrag * 365 * 100).toFixed(2)} п.п./год)`,
  );

  const top = [...withFunding.bySymbol.values()]
    .map((x) => ({ ...x, total: x.paidAsLong + x.paidAsShort }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 5);
  console.log(
    '\nТОП-5 символов по съеденному фандингу (доля эквити за период):',
  );
  for (const x of top) {
    console.log(
      `  ${x.symbol.padEnd(12)} итого ${(x.total * 100).toFixed(2)}%  ` +
        `(как лонг ${(x.paidAsLong * 100).toFixed(2)}%, как шорт ${(x.paidAsShort * 100).toFixed(2)}%)`,
    );
  }

  const gaps = countHoldingGaps(base.holdings, closes);
  const legDays = base.holdings.reduce(
    (s, h) => s + h.longs.length + h.shorts.length,
    0,
  );
  console.log(
    `\nBT-8 (частота): пропусков данных по удерживаемой ноге — ${gaps} из ${legDays} нога-дней ` +
      `(${((gaps / Math.max(1, legDays)) * 100).toFixed(2)}%).`,
  );

  const full = metrics(filt(withFunding.rets));
  const oosM = metrics(oos(filt(withFunding.rets)));
  const pass = full.ann >= 15 && oosM.sharpe >= 0.8;
  console.log('\n' + '='.repeat(84));
  console.log(
    `ГЕЙТ BT-1 (full ann ≥ +15%, OOS Sharpe ≥ 0.8): ${pass ? '✅ ПРОЙДЕН' : '❌ ПРОВАЛЕН'} ` +
      `— full ${full.ann.toFixed(1)}%/год, OOS Sharpe ${oosM.sharpe.toFixed(2)}`,
  );
  console.log('='.repeat(84));

  if (process.env.BT_SKIP_VENUE !== '1') await printVenueRateDiff();
}

void main();
