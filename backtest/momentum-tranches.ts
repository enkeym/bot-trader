import { equityFilterCore, type DailyRet } from './momentum-core';
import {
  assertParityWithCore,
  COST,
  FILTER_FLOOR,
  loadHistory,
  MA_LEN,
  metrics,
  REF,
  runBreaker,
  simulateDetailed,
} from './momentum-detailed';

/**
 * BT-10 — ФАЗА КАК СПОСОБ ИСПОЛНЕНИЯ, а не только проверки.
 *
 * BT-4 показал, что результат сильно зависит от того, в какой день двухнедельки
 * ребалансировать: от +6.8% до +27.1%/год, просадка от 9% до 37%. Прод стартует
 * с произвольного дня — то есть тянет ОДИН билет из этой лотереи и живёт с ним.
 *
 * Идея (стандартная практика моментум-фондов, overlapping portfolios у
 * Jegadeesh–Titman): держать N под-портфелей по 1/N капитала, каждый со своим
 * сдвигом фазы. Тогда фаза перестаёт быть ставкой: портфель получает СРЕДНЕЕ по
 * фазам, а не случайную одну.
 *
 * Что здесь проверяется (и что может идею убить):
 * 1. Медиана доходности не должна просесть — иначе платим за стабильность
 *    доходностью.
 * 2. Разброс между «повезло/не повезло» должен реально упасть.
 * 3. Максимальная просадка — главное. Лимит circuit breaker 25%, а у отдельных
 *    фаз просадка доходила до 37%: если усреднение не срезает хвост, идея
 *    бесполезна именно там, где нужна.
 *
 * Модель издержек КОНСЕРВАТИВНА: каждый транш платит свою комиссию со своего
 * (1/N) нотионала, сумма — та же ставка оборота, что у одного портфеля. Реальный
 * прод торговал бы НЕТТО по символу, и встречные сделки траншей схлопывались бы,
 * то есть издержки были бы НИЖЕ расчётных. Занижать издержки в бэктесте нельзя,
 * завышать — можно.
 *
 * Запуск: npx ts-node backtest/momentum-tranches.ts
 */

const LIMIT_PCT = Number(process.env.MOM_MAX_EQUITY_DRAWDOWN_PCT ?? 25);
const PHASES = REF.rebalDays;

function median(values: number[]): number {
  const a = [...values].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 === 0 ? (a[mid - 1] + a[mid]) / 2 : a[mid];
}

/** Фазы одного транш-набора: N сдвигов, разложенных по циклу как можно ровнее. */
function phaseSet(offset: number, n: number): number[] {
  const out = new Set<number>();
  for (let i = 0; i < n; i += 1) {
    out.add((offset + Math.round((i * PHASES) / n)) % PHASES);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Дневной ретёрн портфеля из равных долей — среднее по траншам. Веса держатся
 * равными (капитал перекладывается между траншами при каждом ребалансе), иначе
 * со временем портфель сползёт в тот транш, которому повезло, и мы вернёмся к
 * ставке на одну фазу.
 */
function blend(perPhase: DailyRet[][], phases: number[]): DailyRet[] {
  const len = perPhase[phases[0]].length;
  const out: DailyRet[] = [];
  for (let i = 0; i < len; i += 1) {
    let s = 0;
    for (const p of phases) s += perPhase[p][i].r;
    out.push({ t: perPhase[phases[0]][i].t, r: s / phases.length });
  }
  return out;
}

interface Row {
  n: number;
  anns: number[];
  sharpes: number[];
  dds: number[];
  trips: number;
  sets: number;
}

function summarise(label: string, rows: Row[]): void {
  console.log(`\n${'='.repeat(92)}`);
  console.log(label);
  console.log('='.repeat(92));
  console.log(
    `${'траншей'.padEnd(9)} ${'годовых: мин…медиана…макс'.padEnd(32)} ${'разброс'.padEnd(10)} ${'просадка: медиана / ХУДШАЯ'.padEnd(28)} breaker@${LIMIT_PCT}%`,
  );
  console.log('-'.repeat(92));
  for (const r of rows) {
    const lo = Math.min(...r.anns);
    const hi = Math.max(...r.anns);
    const range = `${(hi - lo).toFixed(1)} п.п.`;
    const ddTxt = `${median(r.dds).toFixed(1)}% / ${Math.max(...r.dds).toFixed(1)}%`;
    console.log(
      `${String(r.n).padEnd(9)} ` +
        `${`${lo.toFixed(1)}% … ${median(r.anns).toFixed(1)}% … ${hi.toFixed(1)}%`.padEnd(32)} ` +
        `${range.padEnd(10)} ${ddTxt.padEnd(28)} ${r.trips}/${r.sets}`,
    );
  }
}

async function main(): Promise<void> {
  const { series, dates } = await loadHistory();
  console.log(`\nСимволов: ${series.length}, дней: ${dates.length}`);
  // HR-M1: движок BT-тестов обязан совпадать с оракулом, иначе выводы недействительны.
  assertParityWithCore(series, dates, REF, COST);

  // Сырые (без фильтра краха) ретёрны каждой из 14 фаз.
  const raw: DailyRet[][] = [];
  for (let p = 0; p < PHASES; p += 1) {
    raw.push(simulateDetailed(series, dates, REF, COST, { phase: p }).rets);
  }

  const counts = [1, 2, 3, 5, 7, 14];
  const blended: Row[] = [];
  const perTranche: Row[] = [];

  for (const n of counts) {
    const seen = new Set<string>();
    const rowA: Row = { n, anns: [], sharpes: [], dds: [], trips: 0, sets: 0 };
    const rowB: Row = { n, anns: [], sharpes: [], dds: [], trips: 0, sets: 0 };
    for (let off = 0; off < PHASES; off += 1) {
      const set = phaseSet(off, n);
      const key = set.join(',');
      if (seen.has(key)) continue;
      seen.add(key);

      // (A) как в проде: один crash-фильтр на весь портфель, поверх смешанной кривой.
      const a = equityFilterCore(blend(raw, set), MA_LEN, FILTER_FLOOR);
      // (B) свой фильтр у каждого транша, затем смешение.
      const b = blend(
        raw.map((r) => equityFilterCore(r, MA_LEN, FILTER_FLOOR)),
        set,
      );

      for (const [row, rets] of [
        [rowA, a],
        [rowB, b],
      ] as Array<[Row, DailyRet[]]>) {
        const m = metrics(rets);
        row.anns.push(m.ann);
        row.sharpes.push(m.sharpe);
        row.dds.push(m.maxDd);
        row.sets += 1;
        if (
          runBreaker(
            rets.map((x) => x.r),
            LIMIT_PCT,
          ).trippedAt != null
        ) {
          row.trips += 1;
        }
      }
    }
    blended.push(rowA);
    perTranche.push(rowB);
  }

  summarise(
    'BT-10 (A): один crash-фильтр на портфель — минимальное изменение прода',
    blended,
  );
  summarise('BT-10 (B): свой crash-фильтр у каждого транша', perTranche);

  const base = blended[0];
  const best = blended[blended.length - 1];
  console.log(`\n${'-'.repeat(92)}`);
  console.log(
    `Медиана Sharpe: 1 транш ${median(base.sharpes).toFixed(2)} → ${best.n} траншей ${median(best.sharpes).toFixed(2)}`,
  );
  console.log(
    'ГЕЙТ идеи: (1) медиана доходности не ниже базовой, (2) разброс по фазам заметно уже,\n' +
      `(3) ХУДШАЯ просадка уходит под лимит breaker ${LIMIT_PCT}%. Провал любого пункта — идея не внедряется.`,
  );

  // Практический предел: нотионал ноги делится между траншами.
  const equity = Number(process.env.BT_EQUITY ?? 1000);
  const k = Math.max(1, Math.floor(series.length * REF.quantile));
  const minLeg = Number(process.env.MOM_MIN_LEG_NOTIONAL_USDT ?? 20);
  console.log(
    `\nСайзинг при банке ${equity} USDT (k=${k} ног/сторону, гросс 1.0), порог ноги ${minLeg} USDT:`,
  );
  for (const n of counts) {
    const perLeg = (0.5 * equity) / k / n;
    console.log(
      `  ${String(n).padStart(2)} траншей → ${perLeg.toFixed(1)} USDT/ногу ${perLeg >= minLeg ? '✅' : '❌ ниже порога'}`,
    );
  }
  console.log(
    'Это верхняя оценка проблемы: транши держат пересекающиеся корзины, и на бирже\n' +
      'позиция по символу НЕТТО, то есть крупнее отдельного слайса. Порог нужно\n' +
      'проверять по нетто-ноге, а не по слайсу транша.',
  );
}

void main();
