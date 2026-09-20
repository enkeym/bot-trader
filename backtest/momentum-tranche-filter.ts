import { equityFilterCore, type DailyRet } from './momentum-core';
import {
  assertParityWithCore,
  blend,
  bootstrapPath,
  COST,
  FILTER_FLOOR,
  loadHistory,
  MA_LEN,
  median,
  metrics,
  mulberry32,
  percentile,
  phaseSet,
  REF,
  runBreaker,
  simulateDetailed,
  type LoadedHistory,
} from './momentum-detailed';

/**
 * Шаг 1 плана `docs/STRATEGY_TRANCHE_FILTER_PLAN.md` — ГЕЙТ ИДЕИ «crash-фильтр
 * на каждый транш» (вариант B). Ни строки прод-кода до зелёного гейта.
 *
 * Вариант A (как в проде): транши смешиваются в одну кривую, по ней один
 * фильтр краха решает «в рынке / в кэше» за весь портфель.
 * Вариант B (предложение): каждый транш решает по СВОЕЙ сырой кривой, портфель
 * складывается из траншей с их собственными экспозициями.
 *
 * Почему одной таблицы `momentum-tranches.ts` мало (возражения из плана):
 *  • её вывод — один исторический путь на фазовый набор, а «+27%/год, DD 12%»
 *    когда-то так же не пережили расширения окна → здесь два окна (3 и 5 лет)
 *    и block-bootstrap Монте-Карло;
 *  • `equityFilterCore` не берёт комиссию за флип, а кривая ОДНОГО транша
 *    шумнее блендованной, значит флипов больше → здесь флипы считаются
 *    поимённо и их оборот вычитается из доходности.
 *
 * ГЕЙТ (все четыре пункта, на ОБОИХ окнах):
 *  1. медиана годовых B не ниже A (до издержек флипов);
 *  2. ХУДШАЯ просадка B меньше лимита circuit breaker;
 *  3. преимущество B переживает издержки флипов (медиана net не ниже A);
 *  4. P(breaker сработал за 3 года) по Монте-Карло у B не выше, чем у A.
 * Провал любого пункта на любом окне — идея не внедряется, работа
 * заканчивается записью в `docs/STRATEGY_ALTERNATIVES_EXPLORED.md`.
 *
 * Запуск: npx ts-node backtest/momentum-tranche-filter.ts
 */

/** HR-M11: пустая строка в env — это «не задано», `??` её не подменяет. */
function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const LIMIT_PCT = num('MOM_MAX_EQUITY_DRAWDOWN_PCT', 25);
/** Гросс портфеля в долях банка: столько нотионала оборачивает полный флип. */
const GROSS = num('MOM_GROSS_EXPOSURE', 1.0);
/** Комиссия тейкера на одну сторону — та же величина, что `COST` бэктеста. */
const TAKER_FEE = num('MOM_TAKER_FEE_PCT', 0.06) / 100;
const SHORT_DAYS = num('BT_DAYS', 1095);
const LONG_DAYS = num('BT_LONG_DAYS', 1825);
const PATHS = num('BT_MC_PATHS', 1000);
const BLOCK = num('BT_MC_BLOCK', 21);
const SEED = num('BT_MC_SEED', 20260920);
/** Кандидаты в число траншей. 14 не берём: нога делится ниже любого порога. */
const COUNTS = [1, 2, 3, 5, 7];
/**
 * Запас к лимиту breaker при выборе N: просадка 24.9% формально проходит, но
 * на живых деньгах это ставка на то, что будущее не хуже истории.
 */
const DD_MARGIN_PCT = num('BT_TF_DD_MARGIN', 5);

/**
 * Экспозиция по дням — та же формула, что `equityFilterCore`, но выданная
 * наружу: без неё не посчитать ни флипы, ни их оборот. Совпадение с оракулом
 * проверяется `assertExposureParity` на каждом прогоне (HR-M1).
 */
function exposureSeries(
  rets: DailyRet[],
  maLen: number,
  floor: number,
): number[] {
  const out: number[] = [];
  const eqS: number[] = [];
  let eq = 1;
  for (let i = 0; i < rets.length; i += 1) {
    let exp = 1;
    if (i >= maLen) {
      const ma = eqS.slice(i - maLen, i).reduce((s, x) => s + x, 0) / maLen;
      exp = eqS[i - 1] > ma ? 1 : floor;
    }
    out.push(exp);
    eq *= 1 + rets[i].r;
    eqS.push(eq);
  }
  return out;
}

/** `exposureSeries` × ретёрн обязан давать ровно ряд оракула, иначе всё ниже — мусор. */
function assertExposureParity(rets: DailyRet[]): void {
  const oracle = equityFilterCore(rets, MA_LEN, FILTER_FLOOR);
  const exp = exposureSeries(rets, MA_LEN, FILTER_FLOOR);
  let maxDelta = 0;
  for (let i = 0; i < oracle.length; i += 1) {
    maxDelta = Math.max(maxDelta, Math.abs(oracle[i].r - exp[i] * rets[i].r));
  }
  if (maxDelta > 1e-12) {
    throw new Error(
      `parity: exposureSeries разошлась с equityFilterCore (макс |Δ| = ${maxDelta})`,
    );
  }
}

interface VariantRun {
  /** Ретёрны после фильтра, БЕЗ издержек флипов — как считает оракул сегодня. */
  gross: DailyRet[];
  /** Те же ретёрны за вычетом оборота на входах-выходах фильтра. */
  net: DailyRet[];
  /** Сколько раз экспозиция менялась суммарно по всем лейнам прогона. */
  flips: number;
  /** Сколько лейн-лет прожил прогон: N лейнов × длина окна. Знаменатель флипов. */
  laneYears: number;
}

/**
 * Стоимость смены экспозиции: оборачивается `|Δexp| × гросс лейна`, и это
 * тейкер в обе стороны — сначала закрыть, потом (при возврате) открыть заново.
 * Каждое изменение списывается в свой день, поэтому множителя «×2» тут нет:
 * пара выход→вход даёт ровно `2 × доля гросса × fee`, как в плане.
 */
function flipCost(prev: number, next: number, laneShare: number): number {
  return Math.abs(next - prev) * laneShare * GROSS * TAKER_FEE;
}

/** Вариант A: транши смешаны, фильтр один на портфель. */
function variantA(raw: DailyRet[][], phases: number[]): VariantRun {
  const blended = blend(raw, phases);
  const exp = exposureSeries(blended, MA_LEN, FILTER_FLOOR);
  const gross: DailyRet[] = [];
  const net: DailyRet[] = [];
  let flips = 0;
  let prev = 1;
  for (let i = 0; i < blended.length; i += 1) {
    const r = exp[i] * blended[i].r;
    // Флипает весь портфель разом — оборачивается весь гросс (доля лейна = 1).
    const cost = flipCost(prev, exp[i], 1);
    if (exp[i] !== prev) flips += 1;
    prev = exp[i];
    gross.push({ t: blended[i].t, r });
    net.push({ t: blended[i].t, r: r - cost });
  }
  return {
    gross,
    net,
    flips,
    laneYears: blended.length / 365,
  };
}

/** Вариант B: свой фильтр у каждого транша, портфель — нетто по траншам. */
function variantB(raw: DailyRet[][], phases: number[]): VariantRun {
  const n = phases.length;
  const lanes = phases.map((p) => raw[p]);
  const exps = lanes.map((r) => exposureSeries(r, MA_LEN, FILTER_FLOOR));
  const len = lanes[0].length;
  const gross: DailyRet[] = [];
  const net: DailyRet[] = [];
  const prev = new Array<number>(n).fill(1);
  let flips = 0;
  for (let i = 0; i < len; i += 1) {
    let r = 0;
    let cost = 0;
    for (let j = 0; j < n; j += 1) {
      r += (exps[j][i] * lanes[j][i].r) / n;
      // Лейн держит 1/N портфеля: его флип оборачивает 1/N гросса, не весь.
      cost += flipCost(prev[j], exps[j][i], 1 / n);
      if (exps[j][i] !== prev[j]) flips += 1;
      prev[j] = exps[j][i];
    }
    gross.push({ t: lanes[0][i].t, r });
    net.push({ t: lanes[0][i].t, r: r - cost });
  }
  return { gross, net, flips, laneYears: (n * len) / 365 };
}

interface Row {
  n: number;
  /** Годовые по фазовым наборам: до и после издержек флипов. */
  annGross: number[];
  annNet: number[];
  ddNet: number[];
  trips: number;
  sets: number;
  flipsPerLaneYear: number[];
  /** Дневные net-ряды всех наборов — источники для Монте-Карло. */
  sources: number[][];
}

function emptyRow(n: number): Row {
  return {
    n,
    annGross: [],
    annNet: [],
    ddNet: [],
    trips: 0,
    sets: 0,
    flipsPerLaneYear: [],
    sources: [],
  };
}

function collect(row: Row, run: VariantRun): void {
  const mGross = metrics(run.gross);
  const mNet = metrics(run.net);
  row.annGross.push(mGross.ann);
  row.annNet.push(mNet.ann);
  row.ddNet.push(mNet.maxDd);
  row.flipsPerLaneYear.push(run.flips / run.laneYears);
  row.sets += 1;
  row.sources.push(run.net.map((x) => x.r));
  if (
    runBreaker(
      run.net.map((x) => x.r),
      LIMIT_PCT,
    ).trippedAt != null
  ) {
    row.trips += 1;
  }
}

/** Все уникальные фазовые наборы для N — каждый набор это один возможный старт бота. */
function uniquePhaseSets(n: number): number[][] {
  const seen = new Set<string>();
  const out: number[][] = [];
  for (let off = 0; off < REF.rebalDays; off += 1) {
    const set = phaseSet(off, n);
    const key = set.join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(set);
  }
  return out;
}

function summarise(label: string, rows: Row[]): void {
  console.log(`\n${'='.repeat(100)}`);
  console.log(label);
  console.log('='.repeat(100));
  console.log(
    `${'траншей'.padEnd(9)} ${'годовых net: мин…медиана…макс'.padEnd(32)} ` +
      `${'net−gross'.padEnd(11)} ${'просадка net: медиана / ХУДШАЯ'.padEnd(31)} ` +
      `${`breaker@${LIMIT_PCT}%`.padEnd(12)} флипов/лейн-год`,
  );
  console.log('-'.repeat(100));
  for (const r of rows) {
    const lo = Math.min(...r.annNet);
    const hi = Math.max(...r.annNet);
    const drag = median(r.annNet) - median(r.annGross);
    const dd = `${median(r.ddNet).toFixed(1)}% / ${Math.max(...r.ddNet).toFixed(1)}%`;
    console.log(
      `${String(r.n).padEnd(9)} ` +
        `${`${lo.toFixed(1)}% … ${median(r.annNet).toFixed(1)}% … ${hi.toFixed(1)}%`.padEnd(32)} ` +
        `${`${drag.toFixed(2)} п.п.`.padEnd(11)} ${dd.padEnd(31)} ` +
        `${`${r.trips}/${r.sets}`.padEnd(12)} ${median(r.flipsPerLaneYear).toFixed(1)}`,
    );
  }
}

interface BootstrapStats {
  /** Доля путей (%), на которых breaker сработал бы за 3 года. */
  tripPct: number;
  /** 95-й перцентиль максимальной просадки по тем же путям. */
  ddP95: number;
}

/** Один проход бутстрапа: и вероятность breaker, и хвост просадок — по одним путям. */
function bootstrapStats(sources: number[][], seed: number): BootstrapStats {
  const rng = mulberry32(seed);
  const horizon = 365 * 3;
  const dds: number[] = [];
  let tripped = 0;
  for (let p = 0; p < PATHS; p += 1) {
    const path = bootstrapPath(sources, horizon, BLOCK, rng);
    if (runBreaker(path, LIMIT_PCT).trippedAt != null) tripped += 1;
    dds.push(metrics(path.map((r, i) => ({ t: i, r }))).maxDd);
  }
  return { tripPct: (tripped / PATHS) * 100, ddP95: percentile(dds, 0.95) };
}

interface WindowResult {
  label: string;
  a: Map<number, Row>;
  b: Map<number, Row>;
  tripA: Map<number, number>;
  tripB: Map<number, number>;
  ddP95B: Map<number, number>;
}

/** Один прогон окна: таблицы A и B плюс Монте-Карло вероятности breaker. */
function runWindow(label: string, history: LoadedHistory): WindowResult {
  const { series, dates } = history;
  const first = new Date(dates[0]).toISOString().slice(0, 10);
  const last = new Date(dates[dates.length - 1]).toISOString().slice(0, 10);
  console.log(
    `\n${label}: символов ${series.length}, дней ${dates.length} (${first} … ${last})`,
  );
  // HR-M1: движок обязан совпадать с оракулом, иначе выводы недействительны.
  assertParityWithCore(series, dates, REF, COST);

  // Сырые (без фильтра) ретёрны каждой фазы — кривая отдельного транша.
  // Комиссия ребаланса здесь ПОЛНАЯ: транш меняет всю свою корзину целиком,
  // делить её на число траншей (как делает общая кривая) тут было бы враньём
  // в пользу идеи — ровно то, на что указывает возражение плана.
  const raw: DailyRet[][] = [];
  for (let p = 0; p < REF.rebalDays; p += 1) {
    raw.push(simulateDetailed(series, dates, REF, COST, { phase: p }).rets);
  }
  assertExposureParity(raw[0]);

  const a = new Map<number, Row>();
  const b = new Map<number, Row>();
  for (const n of COUNTS) {
    const rowA = emptyRow(n);
    const rowB = emptyRow(n);
    for (const set of uniquePhaseSets(n)) {
      collect(rowA, variantA(raw, set));
      collect(rowB, variantB(raw, set));
    }
    a.set(n, rowA);
    b.set(n, rowB);
  }

  summarise(
    `${label} — ВАРИАНТ A: один crash-фильтр на портфель (как в проде)`,
    [...a.values()],
  );
  summarise(`${label} — ВАРИАНТ B: свой crash-фильтр у каждого транша`, [
    ...b.values(),
  ]);

  const tripA = new Map<number, number>();
  const tripB = new Map<number, number>();
  const ddP95B = new Map<number, number>();
  console.log(
    `\nМонте-Карло (${PATHS} путей × 3 года, блок ${BLOCK}д, seed ${SEED}, источник — ${label}):`,
  );
  console.log(
    `${'траншей'.padEnd(9)} ${`P(breaker@${LIMIT_PCT}%) A`.padEnd(20)} ` +
      `${`P(breaker@${LIMIT_PCT}%) B`.padEnd(20)} просадка B: 95-й перц.`,
  );
  console.log('-'.repeat(100));
  for (const n of COUNTS) {
    // Seed зависит от N, но не от варианта: A и B получают ОДИН набор путей,
    // иначе разница вероятностей окажется шумом генератора.
    const statsA = bootstrapStats((a.get(n) as Row).sources, SEED + n);
    const statsB = bootstrapStats((b.get(n) as Row).sources, SEED + n);
    tripA.set(n, statsA.tripPct);
    tripB.set(n, statsB.tripPct);
    ddP95B.set(n, statsB.ddP95);
    console.log(
      `${String(n).padEnd(9)} ${`${statsA.tripPct.toFixed(1)}%`.padEnd(20)} ` +
        `${`${statsB.tripPct.toFixed(1)}%`.padEnd(20)} ${statsB.ddP95.toFixed(1)}%`,
    );
  }

  return { label, a, b, tripA, tripB, ddP95B };
}

interface GateVerdict {
  n: number;
  /** Пункты гейта 1…4 по порядку плана. */
  checks: boolean[];
  worstDd: number;
}

function judge(n: number, windows: WindowResult[]): GateVerdict {
  const rowsA = windows.map((w) => w.a.get(n) as Row);
  const rowsB = windows.map((w) => w.b.get(n) as Row);
  const worstDd = Math.max(...rowsB.map((r) => Math.max(...r.ddNet)));
  return {
    n,
    checks: [
      rowsB.every(
        (r, i) => median(r.annGross) >= median(rowsA[i].annGross) - 1e-9,
      ),
      worstDd < LIMIT_PCT,
      rowsB.every((r, i) => median(r.annNet) >= median(rowsA[i].annNet) - 1e-9),
      windows.every(
        (w) => (w.tripB.get(n) as number) <= (w.tripA.get(n) as number) + 1e-9,
      ),
    ],
    worstDd,
  };
}

async function main(): Promise<void> {
  const short = await loadHistory(SHORT_DAYS);
  const long = await loadHistory(LONG_DAYS);
  const windows = [
    runWindow(`ОКНО ${SHORT_DAYS}д`, short),
    runWindow(`ОКНО ${LONG_DAYS}д`, long),
  ];

  console.log(`\n${'='.repeat(100)}`);
  console.log('ГЕЙТ ШАГА 1 (все пункты на ОБОИХ окнах)');
  console.log('='.repeat(100));
  console.log(
    '  (1) медиана годовых B не ниже A до издержек флипов\n' +
      `  (2) ХУДШАЯ просадка B меньше лимита breaker ${LIMIT_PCT}%\n` +
      '  (3) медиана годовых B не ниже A ПОСЛЕ издержек флипов\n' +
      '  (4) P(breaker за 3 года) по Монте-Карло у B не выше, чем у A',
  );
  console.log('-'.repeat(100));
  const verdicts = COUNTS.map((n) => judge(n, windows));
  const mark = (ok: boolean): string => (ok ? '✅' : '❌');
  for (const v of verdicts) {
    console.log(
      `  ${String(v.n).padStart(2)} траншей: ` +
        v.checks.map((c, i) => `(${i + 1}) ${mark(c)}`).join('  ') +
        `   худшая просадка B ${v.worstDd.toFixed(1)}%`,
    );
  }

  const passed = verdicts.filter((v) => v.checks.every(Boolean) && v.n > 1);
  console.log(`\n${'='.repeat(100)}`);
  if (passed.length === 0) {
    console.log(
      'ГЕЙТ ПРОВАЛЕН: ни одно N не прошло все четыре пункта на обоих окнах.\n' +
        'По плану работа на этом заканчивается — вариант B записывается в\n' +
        'docs/STRATEGY_ALTERNATIVES_EXPLORED.md с причиной, прод не трогаем.',
    );
    console.log('='.repeat(100));
    return;
  }

  // Правило выбора: наименьшее N с запасом к лимиту. Меньше траншей — крупнее
  // нога и меньше шансов упереться в MOM_MIN_LEG_NOTIONAL_USDT; запас нужен,
  // потому что худшая просадка измерена на прошлом, а торговать придётся в
  // будущем.
  const safe = passed.filter((v) => v.worstDd <= LIMIT_PCT - DD_MARGIN_PCT);
  const chosen = (safe.length > 0 ? safe : passed)[0];
  console.log(
    `ГЕЙТ ПРОЙДЕН. Прошли: ${passed.map((v) => v.n).join(', ')}.\n` +
      `ВЫБРАНО N = ${chosen.n} — наименьшее из прошедших` +
      (safe.length > 0
        ? ` с запасом ≥${DD_MARGIN_PCT} п.п. к лимиту ${LIMIT_PCT}%`
        : ` (запаса ≥${DD_MARGIN_PCT} п.п. нет ни у кого — берём просто прошедшее)`) +
      `, худшая просадка ${chosen.worstDd.toFixed(1)}%.`,
  );

  // Сайзинг: выбранное N обязано быть исполнимым на реальном банке, иначе
  // «лучшая» конфигурация окажется той, которой нельзя торговать.
  const equity = num('BT_EQUITY', 1000);
  const minLeg = num('MOM_MIN_LEG_NOTIONAL_USDT', 20);
  // Ног на сторону — как считает оракул: квантиль от числа символов с историей.
  const k = Math.max(1, Math.floor(short.series.length * REF.quantile));
  console.log(
    `\nСайзинг при банке ${equity} USDT (k=${k} ног/сторону, гросс ${GROSS}), порог ноги ${minLeg} USDT:`,
  );
  for (const n of COUNTS) {
    const perLeg = (0.5 * equity * GROSS) / k / n;
    console.log(
      `  ${String(n).padStart(2)} траншей → ${perLeg.toFixed(1)} USDT/ногу ` +
        `${perLeg >= minLeg ? '✅' : '❌ ниже порога (нужен банк крупнее)'}`,
    );
  }
  const minEquity = (minLeg * k * chosen.n) / (0.5 * GROSS);
  console.log(
    `Для N = ${chosen.n} слайс ноги дорастает до порога при банке ${minEquity.toFixed(0)} USDT —\n` +
      'это ВЕРХНЯЯ оценка требования: транши держат пересекающиеся корзины, а на бирже\n' +
      'позиция по символу нетто, то есть крупнее отдельного слайса транша.',
  );
  console.log('='.repeat(100));
}

void main();
