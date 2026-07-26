import { loadSpecs, type ContractSpec } from './mexc-specs';
import {
  assertParityWithCore,
  COST,
  FILTER_FLOOR,
  loadHistory,
  MA_LEN,
  REF,
  simulateDetailed,
  type Series,
} from './momentum-detailed';

/**
 * BT-5 (`docs/STRATEGY_BACKTEST_GAPS_PLAN.md`) — дискретизация в контракты и
 * минимальный банк.
 *
 * Бэктест валидации взвешивает ноги дробно. Прод округляет объём в КОНТРАКТЫ
 * (`volUnit`/`minVol` конкретного символа) и выбрасывает ноги ниже
 * `MOM_MIN_LEG_NOTIONAL_USDT`. На малом банке это ломает и равновес, и долларную
 * нейтральность (HR-M3). «$500–600 практический минимум» из `docs/STRATEGY.md`
 * выведен статически из минимумов — здесь он проверяется динамически.
 *
 * ГЕЙТ: зафиксировать банк, где деградация ann ≤ 3 п.п./год и разрыв
 * нейтральности ≤ 10% гросса.
 */

const BANKS = (process.env.BT_BANKS ?? '300,500,1000,2000,5000')
  .split(',')
  .map((x) => Number(x));
const GROSS = Number(process.env.MOM_GROSS_EXPOSURE ?? 1.0);
const MIN_LEG = Number(process.env.MOM_MIN_LEG_NOTIONAL_USDT ?? 20);

interface Leg {
  symbol: string;
  dir: 1 | -1;
  /** Контракты (0 при дробном режиме — там держим нотионал напрямую). */
  contracts: number;
  entry: number;
  notional: number;
}

/** Сайзинг прода: `RebalanceService.contractsFor` — round к volUnit, кап maxVol. */
function contractsFor(
  notionalUsdt: number,
  price: number,
  spec: ContractSpec,
): number {
  if (price <= 0 || spec.contractSize <= 0) return 0;
  const raw = notionalUsdt / (price * spec.contractSize);
  const step = spec.volUnit > 0 ? spec.volUnit : 1;
  const rounded = Math.round(raw / step) * step;
  const capped = Math.min(rounded, spec.maxVol);
  return Number(capped.toFixed(8));
}

interface RunResult {
  dailyRets: number[];
  /** Средний |Σлонг − Σшорт| / гросс по дням ребаланса. */
  imbalance: number;
  /** Доля ног, отброшенных как слишком мелкие. */
  droppedPct: number;
  finalEquity: number;
}

/**
 * Долларная симуляция портфеля. `discrete=false` — идеальный бэктест (дробные
 * ноги, ничего не отбрасывается); `discrete=true` — как исполняет прод.
 */
function runPortfolio(
  series: Series[],
  dates: number[],
  holdingsByT: Map<number, { longs: string[]; shorts: string[] }>,
  exposureByT: Map<number, number>,
  specs: Map<string, ContractSpec>,
  bank: number,
  discrete: boolean,
): RunResult {
  const byName = new Map(series.map((s) => [s.symbol, s]));
  let equity = bank;
  let legs: Leg[] = [];
  let prevBasket = '';
  const dailyRets: number[] = [];
  const imbalances: number[] = [];
  let legsWanted = 0;
  let legsDropped = 0;

  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    const target = holdingsByT.get(t);

    // Фильтр краха — готовое решение по СЫРОЙ кривой стратегии (как в оракуле).
    // Считать его по ФАКТИЧЕСКОЙ кривой портфеля нельзя: в кэше она замирает,
    // окно SMA заполняется одним и тем же числом, и условие «эквити > SMA» больше
    // никогда не выполняется — возврата в рынок не происходит (находка F8).
    const exposure = exposureByT.get(t) ?? 1;

    const basketKey =
      target == null || exposure === 0
        ? 'CASH'
        : `${target.longs.join(',')}|${target.shorts.join(',')}|${exposure}`;

    if (basketKey !== prevBasket) {
      // Комиссия: закрываем старые ноги и открываем новые (round-trip разнесён).
      let turnover = 0;
      for (const leg of legs) turnover += leg.notional;
      const newLegs: Leg[] = [];
      if (target != null && exposure > 0) {
        const k = Math.max(target.longs.length, target.shorts.length);
        const perLeg = (0.5 * GROSS * equity * exposure) / Math.max(1, k);
        const build = (symbols: string[], dir: 1 | -1): void => {
          for (const symbol of symbols) {
            legsWanted += 1;
            const price = byName.get(symbol)?.close.get(t);
            const spec = specs.get(symbol);
            if (price == null || price <= 0 || spec == null) {
              legsDropped += 1;
              continue;
            }
            if (!discrete) {
              newLegs.push({
                symbol,
                dir,
                contracts: 0,
                entry: price,
                notional: perLeg,
              });
              turnover += perLeg;
              continue;
            }
            // Грубый порог PortfolioService — до конвертации в контракты.
            if (perLeg < MIN_LEG) {
              legsDropped += 1;
              continue;
            }
            const contracts = contractsFor(perLeg, price, spec);
            if (contracts < spec.minVol || contracts <= 0) {
              legsDropped += 1;
              continue;
            }
            const notional = contracts * price * spec.contractSize;
            newLegs.push({ symbol, dir, contracts, entry: price, notional });
            turnover += notional;
          }
        };
        build(target.longs, 1);
        build(target.shorts, -1);

        const longSum = newLegs
          .filter((l) => l.dir === 1)
          .reduce((s, l) => s + l.notional, 0);
        const shortSum = newLegs
          .filter((l) => l.dir === -1)
          .reduce((s, l) => s + l.notional, 0);
        const gross = longSum + shortSum;
        if (gross > 0) imbalances.push(Math.abs(longSum - shortSum) / gross);
      }
      equity -= (turnover * COST) / 1; // COST — доля нотионала на сторону
      legs = newLegs;
      prevBasket = basketKey;
    }

    // Дневной PnL по удерживаемым ногам.
    let pnl = 0;
    for (const leg of legs) {
      const s = byName.get(leg.symbol);
      const a = s?.close.get(t);
      const b = s?.close.get(tNext);
      if (a == null || b == null || a <= 0) continue;
      const ret = b / a - 1;
      pnl += leg.dir * ret * leg.notional;
      // Нотионал ноги = контракты × цена × contractSize — растёт вместе с ценой
      // независимо от стороны (шорт на растущей цене теряет деньги, но его экспозиция растёт).
      leg.notional *= 1 + ret;
    }
    const prevEquity = equity;
    equity += pnl;
    dailyRets.push(prevEquity > 0 ? (equity - prevEquity) / prevEquity : 0);
  }

  return {
    dailyRets,
    imbalance:
      imbalances.length > 0
        ? imbalances.reduce((s, x) => s + x, 0) / imbalances.length
        : 0,
    droppedPct: legsWanted > 0 ? (legsDropped / legsWanted) * 100 : 0,
    finalEquity: equity,
  };
}

function annPct(dailyRets: number[]): number {
  if (dailyRets.length === 0) return 0;
  const m = dailyRets.reduce((s, x) => s + x, 0) / dailyRets.length;
  return m * 365 * 100;
}

async function main(): Promise<void> {
  const { series, dates } = await loadHistory();
  console.log(`\nСимволов: ${series.length}, дней: ${dates.length}\n`);
  assertParityWithCore(series, dates, REF, COST);

  const snap = await loadSpecs();
  const specs = new Map(snap.specs.map((s) => [s.symbol, s]));
  console.log(
    `Спеки контрактов: ${specs.size} символов, снапшот ${snap.takenAt.slice(0, 10)}`,
  );

  // Минимальный нотионал ноги по каждому контракту на дату снапшота.
  const mins = snap.specs
    .map((s) => ({
      symbol: s.symbol,
      minNotional: s.minVol * s.contractSize * s.lastPrice,
    }))
    .sort((a, b) => b.minNotional - a.minNotional);
  console.log('\nХудшие минимумы ноги (minVol × contractSize × цена):');
  for (const m of mins.slice(0, 5)) {
    console.log(`  ${m.symbol.padEnd(12)} $${m.minNotional.toFixed(2)}`);
  }
  const worst = mins[0];
  const k = Math.max(1, Math.floor(specs.size * REF.quantile));
  console.log(
    `Голый пол при k=${k} на сторону (${2 * k} плечей) и gross=${GROSS}: ` +
      `$${((worst.minNotional * 2 * k) / GROSS).toFixed(0)} (худший символ ${worst.symbol})`,
  );

  const sim = simulateDetailed(series, dates, REF, COST);
  const holdingsByT = new Map(
    sim.holdings.map((h) => [h.t, { longs: h.longs, shorts: h.shorts }]),
  );
  // Экспозиция по дням — та же формула, что в `equityFilterCore`: решение по СЫРОЙ
  // кривой стратегии (она движется даже когда мы в кэше), а не по кривой счёта.
  const exposureByT = new Map<number, number>();
  {
    const eqS: number[] = [];
    let eq = 1;
    for (let i = 0; i < sim.rets.length; i += 1) {
      let exp = 1;
      if (i >= MA_LEN) {
        const ma = eqS.slice(i - MA_LEN, i).reduce((s, x) => s + x, 0) / MA_LEN;
        exp = eqS[i - 1] > ma ? 1 : FILTER_FLOOR;
      }
      exposureByT.set(dates[i], exp);
      eq *= 1 + sim.rets[i].r;
      eqS.push(eq);
    }
  }

  console.log('\n' + '='.repeat(92));
  console.log('BT-5: ДИСКРЕТИЗАЦИЯ В КОНТРАКТЫ ПО РАЗМЕРУ БАНКА');
  console.log('='.repeat(92));
  console.log(
    `${'банк'.padStart(7)}  ${'идеал %/год'.padStart(12)}  ${'контракты %/год'.padStart(16)}  ${'деградация'.padStart(11)}  ${'перекос ног'.padStart(12)}  ${'ног отброшено'.padStart(14)}`,
  );
  console.log('-'.repeat(92));

  let recommended: number | null = null;
  for (const bank of BANKS) {
    const ideal = runPortfolio(
      series,
      dates,
      holdingsByT,
      exposureByT,
      specs,
      bank,
      false,
    );
    const real = runPortfolio(
      series,
      dates,
      holdingsByT,
      exposureByT,
      specs,
      bank,
      true,
    );
    const idealAnn = annPct(ideal.dailyRets);
    const realAnn = annPct(real.dailyRets);
    const degr = idealAnn - realAnn;
    const ok = Math.abs(degr) <= 3 && real.imbalance <= 0.1;
    if (ok && recommended == null) recommended = bank;
    console.log(
      `${('$' + bank).padStart(7)}  ${idealAnn.toFixed(1).padStart(12)}  ${realAnn.toFixed(1).padStart(16)}  ` +
        `${(degr >= 0 ? '−' : '+') + Math.abs(degr).toFixed(1) + ' п.п.'.padStart(2)}`.padStart(
          13,
        ) +
        `  ${(real.imbalance * 100).toFixed(1).padStart(11)}%  ${real.droppedPct.toFixed(1).padStart(13)}%${ok ? ' ✅' : ''}`,
    );
  }
  console.log('-'.repeat(92));
  console.log(
    recommended != null
      ? `ГЕЙТ BT-5 (деградация ≤ 3 п.п./год, перекос ≤ 10% гросса): ✅ минимальный банк — $${recommended}`
      : `ГЕЙТ BT-5: ❌ ни один из банков ${BANKS.join('/')} не удержал критерии — нужен банк больше`,
  );
  console.log('='.repeat(92));
}

void main();
