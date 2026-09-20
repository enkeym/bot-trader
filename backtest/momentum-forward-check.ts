import { readFileSync } from 'fs';
import { isTrancheRebalanceDay } from '../src/order/rebalance.service';
import { simulateTranchedCore, type CoreSeries } from './momentum-core';
import {
  COST,
  DAY,
  loadHistory,
  MEXC_SYMBOL,
  REF,
  UNIVERSE,
  type Series,
} from './momentum-detailed';

/**
 * Форвард-реплей: что стратегия ДОЛЖНА была показать за окно PAPER-форварда,
 * если бы считалась по тем же правилам, что прод (`RebalanceService`):
 *  • сетка траншей абсолютная, от эпохи (`isTrancheRebalanceDay`), а не от
 *    начала массива дат, как в оракуле;
 *  • пока буфер корзин не полон, новая корзина заводится КАЖДЫЙ день
 *    (`updateShadowCurve`: `baskets.length < tranches`);
 *  • комиссия смены корзины вычитается из ретёрна следующего дня.
 *
 * Зачем: parity-тесты сверяют формулу на одном ряде, а форвард отвечает на
 * другой вопрос — «минус на счёте это рынок или баг?». Сравниваешь колонку
 * `index` с `strategyEquityDaily.strategyIndex` из выгрузки бота: расхождение
 * больше долей процента — баг в проде (цены, покрытие, состав корзины), а
 * совпадение при минусе — стратегия честно отработала плохой отрезок.
 *
 * Вторая часть — контекст: как часто за 5 лет истории случалось окно такой же
 * длины с результатом не лучше форварда. Это ответ «насколько плохой месяц».
 *
 * Запуск: FWD_START=2026-08-23 npx ts-node backtest/momentum-forward-check.ts
 *   FWD_START — календарный день ПЕРВОГО тика бота (asOf = день до него).
 *   FWD_END   — последний завершённый день (по умолчанию вчера UTC).
 *   MOM_TRANCHES — число траншей (по умолчанию 3).
 *   FWD_EXPORT — путь к NDJSON-выгрузке бота («🗄 Всё время» в Telegram):
 *     тогда печатается сверка по дням «реплей / strategyIndex бота / twrIndex
 *     бота», дни с |Δ| > FWD_TOLERANCE (0.5%) помечены. Без FWD_START/FWD_END
 *     окно берётся из самой выгрузки.
 *
 *   FWD_EXPORT=backtest/.forward/export.ndjson npx ts-node backtest/momentum-forward-check.ts
 */

const TRANCHES = Number(process.env.MOM_TRANCHES ?? 3);
const FWD_EXPORT = process.env.FWD_EXPORT;
const FWD_START = process.env.FWD_START ?? (FWD_EXPORT ? null : '2026-08-23');
const FWD_END = process.env.FWD_END;
/** Порог расхождения индексов, выше которого день считается подозрительным. */
const FWD_TOLERANCE = Number(process.env.FWD_TOLERANCE ?? 0.005);

interface Basket {
  longs: string[];
  shorts: string[];
  atMs: number;
}

interface ReplayPoint {
  asOf: number;
  ret: number | null;
  index: number;
  rebalanced: boolean;
  baskets: number;
  /** Нетто-портфель по буферу ПОСЛЕ ротации — то, чем бот торгует следующим тиком. */
  netLongs: string[];
  netShorts: string[];
}

/** Нетто-стороны по корзинам: знак суммы равновзвешенных ног (зеркало `buildFromBaskets`). */
function netSides(baskets: Basket[]): { longs: string[]; shorts: string[] } {
  const net = new Map<string, number>();
  for (const b of baskets) {
    for (const s of b.longs) net.set(s, (net.get(s) ?? 0) + 1 / b.longs.length);
    for (const s of b.shorts)
      net.set(s, (net.get(s) ?? 0) - 1 / b.shorts.length);
  }
  const longs: string[] = [];
  const shorts: string[] = [];
  for (const [s, w] of net) {
    if (w > 1e-12) longs.push(s);
    else if (w < -1e-12) shorts.push(s);
  }
  return { longs: longs.sort(), shorts: shorts.sort() };
}

function utcDay(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

function fmt(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function pct(x: number): string {
  return `${(x * 100).toFixed(2)}%`;
}

/** Зеркало `RebalanceService.updateShadowCurve` без БД и биржи. */
function replayProd(
  series: Series[],
  firstAsOf: number,
  lastAsOf: number,
): ReplayPoint[] {
  const byName = new Map(series.map((s) => [s.symbol, s.close]));
  const baskets: Basket[] = [];
  let pendingCost = 0;
  let index = 1;
  const out: ReplayPoint[] = [];

  const legReturn = (symbols: string[], asOf: number): number | null => {
    let sum = 0;
    let n = 0;
    for (const symbol of symbols) {
      const m = byName.get(symbol);
      const now = m?.get(asOf);
      const past = m?.get(asOf - DAY);
      if (now == null || past == null || past <= 0) continue;
      sum += now / past - 1;
      n += 1;
    }
    return n >= Math.ceil(symbols.length * 0.75) && n > 0 ? sum / n : null;
  };

  for (let asOf = firstAsOf; asOf <= lastAsOf; asOf += DAY) {
    // 1. Ретёрн прошедшего дня по корзинам, которые держали вчера.
    let ret: number | null = null;
    if (baskets.length > 0) {
      let sum = 0;
      let ok = true;
      for (const b of baskets) {
        const lr = legReturn(b.longs, asOf);
        const sr = legReturn(b.shorts, asOf);
        if (lr == null || sr == null) {
          ok = false;
          break;
        }
        sum += 0.5 * lr - 0.5 * sr;
      }
      if (ok) {
        ret = sum / baskets.length - pendingCost;
        pendingCost = 0;
      }
    }
    if (ret != null) index *= 1 + ret;

    // 2. Ротация буфера — ПОСЛЕ ретёрна (иначе lookahead).
    const due =
      baskets.length < TRANCHES ||
      isTrancheRebalanceDay(asOf, REF.rebalDays, TRANCHES);
    let rebalanced = false;
    if (due) {
      const scored: Array<{ sym: string; sig: number }> = [];
      for (const s of series) {
        const cNow = s.close.get(asOf);
        const cPast = s.close.get(asOf - REF.lookback * DAY);
        if (cNow == null || cPast == null || cPast <= 0) continue;
        scored.push({ sym: s.symbol, sig: cNow / cPast - 1 });
      }
      if (
        scored.length >= Math.ceil(UNIVERSE.length * 0.75) &&
        scored.length >= 6
      ) {
        scored.sort((a, b) => b.sig - a.sig);
        const k = Math.max(1, Math.floor(scored.length * REF.quantile));
        const nL = scored.slice(0, k).map((x) => x.sym);
        const nS = scored.slice(-k).map((x) => x.sym);
        const evicted = baskets.length >= TRANCHES ? baskets[0] : null;
        const changed =
          nL.filter((x) => !(evicted?.longs ?? []).includes(x)).length +
          nS.filter((x) => !(evicted?.shorts ?? []).includes(x)).length;
        pendingCost =
          ((changed / (nL.length + nS.length)) * 2 * COST) /
          Math.max(1, TRANCHES);
        if (evicted) baskets.shift();
        baskets.push({ longs: nL, shorts: nS, atMs: asOf });
        rebalanced = true;
      }
    }
    const net = netSides(baskets);
    out.push({
      asOf,
      ret,
      index,
      rebalanced,
      baskets: baskets.length,
      netLongs: net.longs,
      netShorts: net.shorts,
    });
  }
  return out;
}

/** Точка кривой бота из выгрузки (`strategyEquityDaily`). */
interface BotPoint {
  asOf: number;
  strategyIndex: number | null;
  twrIndex: number | null;
  equityUsdt: number;
}

/** Ребаланс бота из выгрузки (`rebalanceLog`), символы уже в именах кэша. */
interface BotRebalance {
  /** asOf буфера, по которому торговали: тик дня G+1 исполняет состав дня G. */
  asOf: number;
  longs: string[];
  shorts: string[];
}

interface BotExport {
  curve: BotPoint[];
  rebalances: BotRebalance[];
}

/** MEXC-тикер → имя кэша (`FILECOIN_USDT` → `FILUSDT`, `BTC_USDT` → `BTCUSDT`). */
const CACHE_SYMBOL = new Map(
  Object.entries(MEXC_SYMBOL).map(([cache, mexc]) => [mexc, cache]),
);
function toCacheSymbol(mexc: string): string {
  return CACHE_SYMBOL.get(mexc) ?? mexc.replace('_', '');
}

function symbolList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((x): x is string => typeof x === 'string')
        .map(toCacheSymbol)
        .sort()
    : [];
}

/**
 * Выгрузка `/export` (NDJSON). Кривая — строки `_type: 'strategyEquity'`:
 * `date` точки — тот же asOf (последний завершённый день UTC), что и у реплея,
 * поэтому сверка идёт по дате один к одному. Ребалансы — `_type: 'rebalance'`:
 * `ts` — момент сделки, состав относится к asOf предыдущего дня (HR-M9 п.2).
 */
function loadBotExport(path: string): BotExport {
  const curve: BotPoint[] = [];
  const rebalances: BotRebalance[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Record<string, unknown>;
    if (row._type === 'strategyEquity' && typeof row.date === 'string') {
      curve.push({
        asOf: Date.parse(row.date),
        strategyIndex:
          typeof row.strategyIndex === 'number' ? row.strategyIndex : null,
        twrIndex: typeof row.twrIndex === 'number' ? row.twrIndex : null,
        equityUsdt: typeof row.equityUsdt === 'number' ? row.equityUsdt : 0,
      });
    } else if (row._type === 'rebalance' && typeof row.ts === 'string') {
      rebalances.push({
        asOf: Math.floor(Date.parse(row.ts) / DAY) * DAY - DAY,
        longs: symbolList(row.targetLongs),
        shorts: symbolList(row.targetShorts),
      });
    }
  }
  return {
    curve: curve.sort((a, b) => a.asOf - b.asOf),
    rebalances: rebalances.sort((a, b) => a.asOf - b.asOf),
  };
}

/**
 * Состав на ребалансах: нетто-портфель бота против нетто-портфеля реплея на тот
 * же asOf. Критерий приёмки форварда — пересечение ≥ 85% (docs/PROD_LAUNCH_PLAN.md
 * шаг 2, как в BT-6). Ниже — ранг считался по другим данным (покрытие ноги,
 * другие закрытия) или по другому расписанию.
 */
function compareComposition(
  replay: ReplayPoint[],
  rebalances: BotRebalance[],
): void {
  if (rebalances.length === 0) return;
  const replayByDay = new Map(replay.map((p) => [p.asOf, p]));
  const overlap = (a: string[], b: string[]): string => {
    const setB = new Set(b);
    const common = a.filter((x) => setB.has(x)).length;
    const base = Math.max(a.length, b.length);
    return `${common}/${base}${base > 0 ? ` (${pct(common / base)})` : ''}`;
  };
  console.log('\nСостав на ребалансах бота (нетто, бот ∩ реплей / max):');
  console.log(
    `${'asOf'.padEnd(11)} ${'лонги'.padStart(16)} ${'шорты'.padStart(16)}  лишние у бота / нет у бота`,
  );
  for (const r of rebalances) {
    const p = replayByDay.get(r.asOf);
    if (!p) {
      console.log(`${fmt(r.asOf).padEnd(11)} вне окна реплея`);
      continue;
    }
    const botAll = new Set([...r.longs, ...r.shorts]);
    const repAll = new Set([...p.netLongs, ...p.netShorts]);
    const extra = [...botAll].filter((s) => !repAll.has(s));
    const absent = [...repAll].filter((s) => !botAll.has(s));
    console.log(
      `${fmt(r.asOf).padEnd(11)} ${overlap(r.longs, p.netLongs).padStart(16)} ${overlap(r.shorts, p.netShorts).padStart(16)}  ${extra.join(',') || '—'} / ${absent.join(',') || '—'}`,
    );
  }
}

/**
 * Сверка реплея с кривой бота по дням. Оба индекса нормируются к 1.0 на
 * первом общем дне, где у бота уже есть strategyIndex (первая точка после
 * запуска идёт без него). Смотрим две величины:
 *  • Δ индекса — накопленное расхождение (куда уехали);
 *  • Δ дневного ретёрна — в какой именно день (где искать баг: цены, покрытие
 *    ноги, состав корзины, пропуск/дозаполнение).
 * `twrIndex` — TWR счёта: включает комиссии исполнения и фандинг, поэтому от
 * сырого индекса стратегии отстаёт штатно; печатается для контекста.
 */
function compareWithBot(replay: ReplayPoint[], bot: BotPoint[]): void {
  const replayByDay = new Map(replay.map((p) => [p.asOf, p]));
  const anchorIdx = bot.findIndex(
    (b) => b.strategyIndex != null && replayByDay.has(b.asOf),
  );
  const anchor = anchorIdx >= 0 ? bot[anchorIdx] : undefined;
  if (!anchor || anchor.strategyIndex == null) {
    console.log(
      '\nСверка с выгрузкой: у бота нет ни одной точки strategyIndex в окне реплея.',
    );
    return;
  }
  // Цепочка бота начинается с 1.0 (`(prevIndex ?? 1) * (1 + ret)`), если до
  // первой точки с индексом была только первая точка запуска без индекса.
  // Тогда нормируем на день ДО неё — так первый день бота тоже сверяется, а не
  // съедается нормировкой.
  const chainStart =
    anchorIdx === 0 || (anchorIdx === 1 && bot[0].strategyIndex == null);
  const replayPrev = replayByDay.get(anchor.asOf - DAY);
  const [replayAnchor, botAnchor, anchorDay] =
    chainStart && replayPrev
      ? [replayPrev.index, 1, anchor.asOf - DAY]
      : [
          replayByDay.get(anchor.asOf)!.index,
          anchor.strategyIndex,
          anchor.asOf,
        ];

  console.log(
    `\nСверка с выгрузкой бота (нормировка к 1.0 на ${fmt(anchorDay)}, порог ${pct(FWD_TOLERANCE)})`,
  );
  console.log(
    `${'asOf'.padEnd(11)} ${'реплей'.padStart(8)} ${'бот'.padStart(8)} ${'Δ инд.'.padStart(8)} ${'Δ рет.'.padStart(8)} ${'twr бота'.padStart(9)}  флаг`,
  );

  let flagged = 0;
  let missing = 0;
  let maxAbs = 0;
  let prevReplay: number | null = anchorDay < anchor.asOf ? 1 : null;
  let prevBot: number | null = prevReplay;
  for (const b of bot) {
    const r = replayByDay.get(b.asOf);
    if (!r || b.asOf < anchor.asOf) continue;
    const rIdx = r.index / replayAnchor;
    const bIdx = b.strategyIndex == null ? null : b.strategyIndex / botAnchor;
    const twr = b.twrIndex == null ? 'n/a' : b.twrIndex.toFixed(4);

    if (bIdx == null) {
      // Пропуск у бота — не «ноль» (HR-M8): день без данных виден отдельно, а
      // цепочка ретёрнов для следующего дня не рвётся.
      missing += 1;
      console.log(
        `${fmt(b.asOf).padEnd(11)} ${rIdx.toFixed(4).padStart(8)} ${'n/a'.padStart(8)} ${''.padStart(8)} ${''.padStart(8)} ${twr.padStart(9)}  ∅ нет индекса`,
      );
      prevReplay = rIdx;
      continue;
    }

    const dIdx = bIdx / rIdx - 1;
    const dRet =
      prevReplay != null && prevBot != null
        ? bIdx / prevBot - rIdx / prevReplay
        : null;
    maxAbs = Math.max(maxAbs, Math.abs(dIdx));
    const flags: string[] = [];
    if (Math.abs(dIdx) > FWD_TOLERANCE) flags.push('индекс');
    if (dRet != null && Math.abs(dRet) > FWD_TOLERANCE) flags.push('день');
    if (r.rebalanced) flags.push('●');
    if (flags.some((f) => f !== '●')) flagged += 1;
    console.log(
      `${fmt(b.asOf).padEnd(11)} ${rIdx.toFixed(4).padStart(8)} ${bIdx.toFixed(4).padStart(8)} ${pct(dIdx).padStart(8)} ${(dRet == null ? '' : pct(dRet)).padStart(8)} ${twr.padStart(9)}  ${flags.length > 0 ? '! ' + flags.join(' ') : ''}`,
    );
    prevReplay = rIdx;
    prevBot = bIdx;
  }

  const lastBot = [...bot].reverse().find((b) => b.strategyIndex != null);
  const lastReplay = lastBot ? replayByDay.get(lastBot.asOf) : undefined;
  console.log(
    `\nИтог сверки: макс. |Δ индекса| ${pct(maxAbs)}, дней за порогом ${flagged}, дней без индекса у бота ${missing}.`,
  );
  if (lastBot?.strategyIndex != null && lastReplay) {
    console.log(
      `  На ${fmt(lastBot.asOf)}: реплей ${pct(lastReplay.index / replayAnchor - 1)}, бот ${pct(lastBot.strategyIndex / botAnchor - 1)}` +
        (lastBot.twrIndex != null
          ? `, TWR счёта ${pct(lastBot.twrIndex - 1)}`
          : ''),
    );
  }
  console.log(
    flagged === 0
      ? '  Расхождений нет — прод считает то же, что оракул; минус, если он есть, это рынок.'
      : '  Дни с флагом «день» — где именно разошлись: смотри prices_incomplete / shadow_return_* / leg_below_min в аудите за эту дату.',
  );
}

/** Максимальная просадка индекса от пика, в долях. */
function maxDrawdown(indexes: number[]): number {
  let peak = -Infinity;
  let dd = 0;
  for (const x of indexes) {
    peak = Math.max(peak, x);
    dd = Math.max(dd, 1 - x / peak);
  }
  return dd;
}

async function main(): Promise<void> {
  const exported = FWD_EXPORT ? loadBotExport(FWD_EXPORT) : null;
  const bot = exported?.curve ?? null;
  if (bot && bot.length === 0) {
    throw new Error(`${FWD_EXPORT}: в выгрузке нет строк strategyEquity`);
  }
  // Окно — из выгрузки, если явно не задано: первая точка бота и есть asOf
  // первого тика (у неё ещё нет индекса — корзина только заводится).
  const firstAsOf = FWD_START
    ? utcDay(FWD_START) - DAY
    : bot![0].strategyIndex == null
      ? bot![0].asOf
      : bot![0].asOf - DAY;
  const lastAsOf = FWD_END
    ? utcDay(FWD_END)
    : bot
      ? bot[bot.length - 1].asOf
      : Math.floor(Date.now() / DAY) * DAY - DAY;
  const windowDays = Math.round((lastAsOf - firstAsOf) / DAY);

  // 5 лет истории: и для реплея (хвост), и для распределения окон.
  const { series, dates } = await loadHistory(1825, 180);
  console.log(`Символов: ${series.length}, дней истории: ${dates.length}`);

  // ---- 1. Реплей окна форварда по правилам прода ----
  const replay = replayProd(series, firstAsOf, lastAsOf);
  console.log(
    `\nФорвард-реплей ${fmt(firstAsOf)} → ${fmt(lastAsOf)} (${windowDays} дн., траншей ${TRANCHES}, сетка прода)`,
  );
  console.log(
    `${'asOf'.padEnd(11)} ${'ретёрн'.padStart(8)} ${'индекс'.padStart(8)}  корзин  ребаланс`,
  );
  for (const p of replay) {
    console.log(
      `${fmt(p.asOf).padEnd(11)} ${(p.ret == null ? 'n/a' : pct(p.ret)).padStart(8)} ${p.index.toFixed(4).padStart(8)}  ${String(p.baskets).padStart(6)}  ${p.rebalanced ? '●' : ''}`,
    );
  }
  const last = replay[replay.length - 1];
  const gaps = replay.filter((p) => p.ret == null && p.baskets > 0).length;
  console.log(
    `\nИтог реплея: индекс ${last.index.toFixed(4)} (${pct(last.index - 1)}), макс. просадка ${pct(maxDrawdown(replay.map((p) => p.index)))}, дней без данных: ${gaps}`,
  );
  if (bot && exported) {
    compareWithBot(replay, bot);
    compareComposition(replay, exported.rebalances);
  } else {
    console.log(
      'Сверь с strategyEquityDaily.strategyIndex у бота (FWD_EXPORT=<выгрузка.ndjson> делает это само): совпадение в пределах ~0.5% — прод считает верно, минус = рынок.',
    );
  }

  // Контекст рынка: майоры за то же окно.
  for (const sym of ['BTCUSDT', 'ETHUSDT']) {
    const m = series.find((s) => s.symbol === sym)?.close;
    const a = m?.get(firstAsOf);
    const b = m?.get(lastAsOf);
    if (a != null && b != null)
      console.log(`  ${sym} за окно: ${pct(b / a - 1)}`);
  }

  // ---- 2. Насколько типичен такой отрезок за 5 лет ----
  const core: CoreSeries[] = series.map((s) => ({
    symbol: s.symbol,
    close: s.close,
  }));
  const rets = simulateTranchedCore(core, dates, REF, COST, TRANCHES);
  const idx: number[] = [1];
  for (const r of rets) idx.push(idx[idx.length - 1] * (1 + r.r));

  const windows: number[] = [];
  for (let i = 0; i + windowDays < idx.length; i += 1) {
    windows.push(idx[i + windowDays] / idx[i] - 1);
  }
  const target = last.index - 1;
  const notBetter = windows.filter((w) => w <= target).length;
  const sorted = [...windows].sort((a, b) => a - b);
  const q = (p: number): number => sorted[Math.floor((sorted.length - 1) * p)];
  console.log(
    `\nОкна по ${windowDays} дн. за ${Math.round(dates.length / 365)} лет (оракул, ${TRANCHES} транш.): всего ${windows.length}`,
  );
  console.log(
    `  квантили: 5% ${pct(q(0.05))} · 25% ${pct(q(0.25))} · медиана ${pct(q(0.5))} · 75% ${pct(q(0.75))} · 95% ${pct(q(0.95))}`,
  );
  console.log(
    `  окон с результатом ≤ ${pct(target)}: ${notBetter} (${((100 * notBetter) / windows.length).toFixed(1)}%)`,
  );
  console.log(
    `  худшее окно: ${pct(sorted[0])}, лучшее: ${pct(sorted[sorted.length - 1])}`,
  );
  const ann = idx[idx.length - 1] ** (365 / (idx.length - 1)) - 1;
  console.log(
    `  вся история: ${pct(idx[idx.length - 1] - 1)} итого, ${pct(ann)}/год, макс. просадка ${pct(maxDrawdown(idx))}`,
  );
}

void main();
