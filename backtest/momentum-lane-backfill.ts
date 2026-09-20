import { readFileSync, writeFileSync } from 'fs';
import configuration from '../src/config/configuration';
import {
  isTrancheRebalanceDay,
  nextFreeLane,
  utcDayStart,
} from '../src/order/rebalance.service';
import { MomentumSignalService } from '../src/strategy/momentum-signal.service';
import { fetchMexcHistory } from './mexc-history';
import { DAY } from './momentum-detailed';

/**
 * Бэкфилл лейн-кривых (шаг 8 `docs/STRATEGY_TRANCHE_FILTER_PLAN.md`).
 *
 * До перехода на пер-траншевый crash-фильтр бот вёл только общую кривую
 * `strategyIndex`; кривые лейнов (`laneIndexes`) в уже записанных строках
 * `strategyEquityDaily` пусты, и фильтр после деплоя стоял бы на общей кривой
 * всё окно SMA (`lane_curves_unavailable`). Скрипт восстанавливает историю
 * каждого лейна задним числом по правилам прода (`updateShadowCurve`):
 *  • корзины заводятся по абсолютной сетке `isTrancheRebalanceDay`, на прогреве
 *    буфера — каждый день; ранг — `MomentumSignalService.rank` прода;
 *  • лейн — слот кольца: новая корзина наследует номер вытесненной, на
 *    прогреве — `nextFreeLane`;
 *  • ретёрн лейна — `basketDailyReturn` его корзины минус ЕГО комиссия смены
 *    (полная ставка), общей кривой — среднее по корзинам минус 1/N;
 *  • нехватка цен по ноге — `null` за день, не 0 (HR-M8).
 *
 * Цены — с contract-API MEXC, откуда их брал бот (`loadDailyCloses`), а не из
 * Binance-кэша бэктеста: критерий — общая кривая реплея совпадает с
 * `strategyIndex` бота с Δ<1e-9 на КАЖДОМ дне, и это единственное
 * доказательство, что состав корзин и ряд цен восстановлены буква в букву.
 * Не совпало — SQL не пишется, бэкфилл не применяется (план, шаг 8).
 *
 * Запуск: FWD_EXPORT=backtest/.forward/export.ndjson npx ts-node backtest/momentum-lane-backfill.ts
 *   FWD_EXPORT — NDJSON-выгрузка бота («🗄 Всё время»), окно и эталон берутся
 *     из неё. Живой БД скрипт не касается.
 *   MOM_* — конфиг прода за окно выгрузки (число траншей, lookback, комиссия):
 *     читается тем же `configuration()`, что и бот, с теми же дефолтами.
 *     MOM_TRANCHES — сколько корзин бот держал, КОГДА писал эти строки, а не
 *     сколько будет после шага 9.
 *   LANE_BACKFILL_OUT — куда писать SQL при успехе
 *     (по умолчанию backtest/.forward/lane-backfill.sql). Применяется на
 *     шаге 10 ПОСЛЕ миграции 0016 и ДО первого тика нового образа:
 *     docker compose exec -T postgres psql -U trader -d trader -v ON_ERROR_STOP=1 -f - < backtest/.forward/lane-backfill.sql
 */

const FWD_EXPORT = process.env.FWD_EXPORT ?? 'backtest/.forward/export.ndjson';
const OUT_PATH =
  process.env.LANE_BACKFILL_OUT ?? 'backtest/.forward/lane-backfill.sql';
/** Порог совпадения с кривой бота: расчёт на тех же числах даёт равенство до ulp. */
const TOLERANCE = 1e-9;
/** Столько дней истории нужно до первого asOf: lookback ранга плюс запас, как в `loadDailyCloses`. */
const HISTORY_MARGIN_DAYS = 5;
/** Порог покрытия ноги ценами — зеркало `LEG_MIN_COVERAGE` прода. */
const LEG_MIN_COVERAGE = 0.75;
/** Минимум символов в ранге, ниже которого прод корзину не заводит. */
const MIN_RANKED = 6;

type Closes = Map<string, Map<number, number>>;

interface LaneBasket {
  longs: string[];
  shorts: string[];
  atMs: number;
  lane: number;
}

interface LanePoint {
  asOf: number;
  /** Общая кривая: ретёрн дня и индекс, как `strategyIndex` бота; null — нет цен. */
  ret: number | null;
  index: number | null;
  /** По лейнам: ретёрн дня и индекс; null — у этого лейна нет корзины или цен. */
  laneRets: (number | null)[];
  laneIndexes: (number | null)[];
  /** Число корзин, ДЕРЖАВШИХСЯ в этот день (до ротации). */
  held: number;
  rebalanced: boolean;
}

interface LaneReplay {
  points: LanePoint[];
  /** Буфер и долги по комиссии ПОСЛЕ последнего дня — то, что лежит в `botState`. */
  baskets: LaneBasket[];
  pendingCost: number;
  lanePendingCost: number[];
}

interface BotEquityRow {
  asOf: number;
  strategyIndex: number | null;
  laneIndexes: (number | null)[] | null;
}

interface BotStateRow {
  shadowLongs: string[];
  shadowShorts: string[];
  shadowBasketAt: number | null;
  shadowPendingCost: number;
  /** Буфер корзин — в выгрузке только у образа с шагом 3 и новее. */
  baskets: Array<{ longs: string[]; shorts: string[]; atMs: number }> | null;
}

function fmt(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((x): x is string => typeof x === 'string')
    : [];
}

function nullableNumbers(value: unknown): (number | null)[] | null {
  return Array.isArray(value)
    ? value.map((x) => (typeof x === 'number' && Number.isFinite(x) ? x : null))
    : null;
}

function loadExport(path: string): {
  curve: BotEquityRow[];
  state: BotStateRow;
} {
  const curve: BotEquityRow[] = [];
  let state: BotStateRow | null = null;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Record<string, unknown>;
    if (row._type === 'strategyEquity' && typeof row.date === 'string') {
      curve.push({
        asOf: Date.parse(row.date),
        strategyIndex:
          typeof row.strategyIndex === 'number' ? row.strategyIndex : null,
        laneIndexes: nullableNumbers(row.laneIndexes),
      });
    } else if (row._type === 'botState') {
      const rawBaskets = Array.isArray(row.baskets) ? row.baskets : null;
      state = {
        shadowLongs: stringList(row.shadowLongs),
        shadowShorts: stringList(row.shadowShorts),
        shadowBasketAt:
          typeof row.shadowBasketAt === 'string'
            ? Date.parse(row.shadowBasketAt)
            : null,
        shadowPendingCost:
          typeof row.shadowPendingCost === 'number' ? row.shadowPendingCost : 0,
        baskets: rawBaskets
          ? rawBaskets.flatMap((b: unknown) => {
              if (b == null || typeof b !== 'object') return [];
              const r = b as Record<string, unknown>;
              return [
                {
                  longs: stringList(r.longs),
                  shorts: stringList(r.shorts),
                  atMs: typeof r.atMs === 'number' ? r.atMs : 0,
                },
              ];
            })
          : null,
      };
    }
  }
  if (curve.length === 0) {
    throw new Error(`${path}: в выгрузке нет строк strategyEquity`);
  }
  if (!state) throw new Error(`${path}: в выгрузке нет строки botState`);
  return { curve: curve.sort((a, b) => a.asOf - b.asOf), state };
}

/** Дневные закрытия прода: ключ — `utcDayStart(openTime)`, как в `loadDailyCloses`. */
async function loadProdCloses(
  universe: string[],
  fromMs: number,
  toMs: number,
): Promise<Closes> {
  const out: Closes = new Map();
  for (const symbol of universe) {
    const candles = await fetchMexcHistory(symbol, '1d', fromMs, toMs);
    const byDay = new Map<number, number>();
    for (const c of candles) byDay.set(utcDayStart(c.openTime), c.close);
    if (byDay.size > 0) out.set(symbol, byDay);
    else console.log(`  ${symbol}: свечи не пришли — символ выпадает из ранга`);
  }
  return out;
}

/** Зеркало `RebalanceService.basketDailyReturn`. */
function basketDailyReturn(
  closes: Closes,
  basket: Pick<LaneBasket, 'longs' | 'shorts'>,
  dayMs: number,
): number | null {
  const legReturn = (symbols: string[]): number | null => {
    let sum = 0;
    let n = 0;
    for (const symbol of symbols) {
      const byDay = closes.get(symbol);
      const now = byDay?.get(dayMs);
      const past = byDay?.get(dayMs - DAY);
      if (now == null || past == null || past <= 0) continue;
      sum += now / past - 1;
      n += 1;
    }
    return n >= Math.ceil(symbols.length * LEG_MIN_COVERAGE) && n > 0
      ? sum / n
      : null;
  };
  const lr = legReturn(basket.longs);
  const sr = legReturn(basket.shorts);
  if (lr == null || sr == null) return null;
  return 0.5 * lr - 0.5 * sr;
}

/**
 * Зеркало `RebalanceService.updateShadowCurve` с лейнами, без БД и биржи.
 * Порядок дня: ретёрн по вчерашним корзинам → индексы → ротация буфера.
 */
function replayLanes(
  closes: Closes,
  cfg: ReturnType<typeof configuration>['momentum'],
  firstAsOf: number,
  lastAsOf: number,
): LaneReplay {
  const signal = new MomentumSignalService();
  const tranches = Math.max(1, cfg.tranches);
  const baskets: LaneBasket[] = [];
  let pendingCost = 0;
  let lanePending = new Array<number>(tranches).fill(0);
  let index: number | null = null;
  const laneIndex = new Array<number | null>(tranches).fill(null);
  const points: LanePoint[] = [];

  for (let asOf = firstAsOf; asOf <= lastAsOf; asOf += DAY) {
    // 1. Ретёрн прошедшего дня: общий — null, если хоть у одной корзины нет
    // цен; лейн — независимо, по своей корзине.
    const laneRets = new Array<number | null>(tranches).fill(null);
    let rawSum = 0;
    let allPriced = baskets.length > 0;
    for (const b of baskets) {
      const raw = basketDailyReturn(closes, b, asOf);
      if (raw == null) allPriced = false;
      else rawSum += raw;
      laneRets[b.lane] = raw == null ? null : raw - lanePending[b.lane];
    }
    const ret = allPriced ? rawSum / baskets.length - pendingCost : null;
    if (ret != null) index = (index ?? 1) * (1 + ret);
    // В строку дня лейн без ретёрна пишется как null, а не как вчерашнее
    // значение: `laneIndexSeries` прода собирает серию из ненулевых точек, и
    // повтор дал бы лишний «плоский» день в окне SMA. Последнее значение
    // лейн тянет из предыдущих строк (`backfillShadowGaps`).
    const rowLanes = new Array<number | null>(tranches).fill(null);
    for (let lane = 0; lane < tranches; lane += 1) {
      const r = laneRets[lane];
      if (r == null) continue;
      laneIndex[lane] = (laneIndex[lane] ?? 1) * (1 + r);
      rowLanes[lane] = laneIndex[lane];
    }
    // Долг списан вместе с ретёрном; не было ретёрна — остаётся на завтра.
    // Общий и полейнный счёт независимы: у одного транша цены есть, у другого нет.
    if (ret != null) pendingCost = 0;
    lanePending = lanePending.map((c, lane) =>
      laneRets[lane] != null ? 0 : c,
    );

    // 2. Ротация буфера — ПОСЛЕ ретёрна (иначе lookahead).
    const held = baskets.length;
    const due =
      tranches > 1
        ? baskets.length < tranches ||
          isTrancheRebalanceDay(asOf, cfg.rebalanceDays, tranches)
        : baskets.length === 0 ||
          asOf >=
            utcDayStart(baskets[baskets.length - 1].atMs) +
              cfg.rebalanceDays * DAY;
    let rebalanced = false;
    if (due) {
      const ranked = signal.rank(closes, asOf, cfg.lookbackDays);
      const enough =
        ranked.length >= Math.ceil(cfg.universe.length * LEG_MIN_COVERAGE) &&
        ranked.length >= MIN_RANKED;
      if (enough) {
        const k = Math.max(1, Math.floor(ranked.length * cfg.quantile));
        const nextLongs = ranked.slice(0, k).map((r) => r.symbol);
        const nextShorts = ranked.slice(-k).map((r) => r.symbol);
        const evicted = baskets.length >= tranches ? baskets[0] : null;
        const changed =
          nextLongs.filter((s) => !(evicted?.longs ?? []).includes(s)).length +
          nextShorts.filter((s) => !(evicted?.shorts ?? []).includes(s)).length;
        const denom = nextLongs.length + nextShorts.length;
        const laneCost =
          denom > 0 ? (changed / denom) * 2 * (cfg.takerFeePercent / 100) : 0;
        const lane =
          evicted?.lane ??
          nextFreeLane(
            baskets.map((b) => b.lane),
            tranches,
          );
        if (evicted) baskets.shift();
        baskets.push({
          longs: nextLongs,
          shorts: nextShorts,
          atMs: asOf,
          lane,
        });
        pendingCost = laneCost / tranches;
        lanePending[lane] = laneCost;
        rebalanced = true;
      }
    }

    points.push({
      asOf,
      ret,
      index,
      laneRets,
      laneIndexes: rowLanes,
      held,
      rebalanced,
    });
  }
  return { points, baskets, pendingCost, lanePendingCost: lanePending };
}

function sameList(a: string[], b: string[]): boolean {
  const sortedB = [...b].sort();
  return (
    a.length === b.length && [...a].sort().every((x, i) => x === sortedB[i])
  );
}

function sqlLiteral(value: unknown): string {
  return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
}

async function main(): Promise<void> {
  const cfg = configuration().momentum;
  const tranches = Math.max(1, cfg.tranches);
  const { curve, state } = loadExport(FWD_EXPORT);

  // Окно — из выгрузки: первая точка без индекса и есть asOf первого тика
  // (корзина только заводится), иначе цепочка началась днём раньше.
  const firstAsOf =
    curve[0].strategyIndex == null ? curve[0].asOf : curve[0].asOf - DAY;
  const lastAsOf = curve[curve.length - 1].asOf;
  console.log(
    `Окно ${fmt(firstAsOf)} → ${fmt(lastAsOf)} (${Math.round((lastAsOf - firstAsOf) / DAY) + 1} дн.), траншей ${tranches}, lookback ${cfg.lookbackDays}, комиссия ${cfg.takerFeePercent}%`,
  );

  const closes = await loadProdCloses(
    cfg.universe,
    firstAsOf - (cfg.lookbackDays + HISTORY_MARGIN_DAYS) * DAY,
    lastAsOf,
  );
  console.log(`Цены MEXC: ${closes.size} из ${cfg.universe.length} символов`);

  const replay = replayLanes(closes, cfg, firstAsOf, lastAsOf);
  const byDay = new Map(replay.points.map((p) => [p.asOf, p]));

  // ---- A. Общая кривая реплея против strategyIndex бота ----
  console.log(
    `\n${'asOf'.padEnd(11)} ${'бот'.padStart(10)} ${'реплей'.padStart(10)} ${'Δ'.padStart(9)}  ${'лейны'.padEnd(tranches * 9)} ● флаг`,
  );
  let mismatched = 0;
  let matched = 0;
  let botGaps = 0;
  const updates: Array<{ row: BotEquityRow; lanes: (number | null)[] }> = [];
  for (const row of curve) {
    const p = byDay.get(row.asOf);
    if (!p) {
      console.log(`${fmt(row.asOf).padEnd(11)} вне окна реплея`);
      mismatched += 1;
      continue;
    }
    const lanesStr = p.laneIndexes
      .map((x) => (x == null ? 'n/a' : x.toFixed(4)).padStart(8))
      .join(' ');
    if (row.strategyIndex == null) {
      // Пропуск у бота — не «ноль» (HR-M8): строку не трогаем, лейны в неё
      // не пишем — прод дозаполнит её сам, если цены появятся.
      botGaps += 1;
      console.log(
        `${fmt(row.asOf).padEnd(11)} ${'n/a'.padStart(10)} ${(p.index == null ? 'n/a' : p.index.toFixed(6)).padStart(10)} ${''.padStart(9)}  ${lanesStr} ${p.rebalanced ? '●' : ' '} ∅ нет индекса у бота`,
      );
      continue;
    }
    const delta = p.index == null ? null : p.index - row.strategyIndex;
    const ok = delta != null && Math.abs(delta) <= TOLERANCE;
    if (ok) {
      matched += 1;
      updates.push({ row, lanes: p.laneIndexes });
    } else {
      mismatched += 1;
    }
    console.log(
      `${fmt(row.asOf).padEnd(11)} ${row.strategyIndex.toFixed(6).padStart(10)} ${(p.index == null ? 'n/a' : p.index.toFixed(6)).padStart(10)} ${(delta == null ? 'n/a' : delta.toExponential(1)).padStart(9)}  ${lanesStr} ${p.rebalanced ? '●' : ' '} ${ok ? '' : '! расхождение'}`,
    );
  }

  // ---- B. Тождество бленда: при полном буфере среднее ретёрнов лейнов ----
  // равно ретёрну общей кривой (оба списывают одну комиссию: лейн — полную
  // по своей корзине, общая — 1/N). На прогреве буфера (держится n < N
  // корзин) общая кривая всё равно делит комиссию на N, а бленд — на n:
  // расхождение ровно laneCost·(1/n − 1/N), и это свойство прода, не ошибка.
  let blendBroken = 0;
  let warmupDays = 0;
  for (const p of replay.points) {
    if (p.ret == null || p.held === 0) continue;
    const lanes = p.laneRets.filter((r): r is number => r != null);
    if (lanes.length !== p.held) continue;
    const blend = lanes.reduce((s, r) => s + r, 0) / lanes.length;
    if (p.held < tranches) {
      warmupDays += 1;
      continue;
    }
    if (Math.abs(blend - p.ret) > TOLERANCE) {
      blendBroken += 1;
      console.log(
        `  ${fmt(p.asOf)}: бленд лейнов ${blend.toExponential(6)} ≠ общий ретёрн ${p.ret.toExponential(6)}`,
      );
    }
  }

  // ---- C. Хвост реплея против botState ----
  const newest = replay.baskets[replay.baskets.length - 1];
  const stateErrors: string[] = [];
  if (!newest) {
    stateErrors.push('реплей не завёл ни одной корзины');
  } else {
    if (state.shadowBasketAt !== newest.atMs) {
      stateErrors.push(
        `shadowBasketAt бота ${state.shadowBasketAt == null ? 'null' : fmt(state.shadowBasketAt)} ≠ ${fmt(newest.atMs)} у реплея`,
      );
    }
    if (
      !sameList(state.shadowLongs, newest.longs) ||
      !sameList(state.shadowShorts, newest.shorts)
    ) {
      stateErrors.push(
        `свежая корзина бота (${state.shadowLongs.join(',')} / ${state.shadowShorts.join(',')}) ≠ реплея (${newest.longs.join(',')} / ${newest.shorts.join(',')})`,
      );
    }
    if (Math.abs(state.shadowPendingCost - replay.pendingCost) > TOLERANCE) {
      stateErrors.push(
        `shadowPendingCost бота ${state.shadowPendingCost} ≠ ${replay.pendingCost} у реплея`,
      );
    }
    if (state.baskets) {
      const same =
        state.baskets.length === replay.baskets.length &&
        state.baskets.every((b, i) => {
          const r = replay.baskets[i];
          return (
            b.atMs === r.atMs &&
            sameList(b.longs, r.longs) &&
            sameList(b.shorts, r.shorts)
          );
        });
      if (!same) stateErrors.push('буфер корзин бота ≠ буферу реплея');
    }
  }

  // ---- D. Лейны, которые бот уже записал сам (образ после шага 5) ----
  let laneConflicts = 0;
  for (const { row, lanes } of updates) {
    if (!row.laneIndexes) continue;
    for (let lane = 0; lane < tranches; lane += 1) {
      const bot = row.laneIndexes[lane] ?? null;
      const rep = lanes[lane];
      if (bot == null && rep == null) continue;
      if (bot == null || rep == null || Math.abs(bot - rep) > TOLERANCE) {
        laneConflicts += 1;
        console.log(
          `  ${fmt(row.asOf)} лейн ${lane}: у бота ${bot ?? 'null'}, у реплея ${rep ?? 'null'}`,
        );
      }
    }
  }

  console.log(
    `\nИтог: совпало дней ${matched}, расхождений ${mismatched}, дней без индекса у бота ${botGaps}; ` +
      `бленд при полном буфере нарушен на ${blendBroken} дн., дней прогрева ${warmupDays}; ` +
      `конфликтов с уже записанными лейнами ${laneConflicts}.`,
  );
  for (const e of stateErrors) console.log(`  botState: ${e}`);

  const applicable =
    mismatched === 0 &&
    blendBroken === 0 &&
    laneConflicts === 0 &&
    stateErrors.length === 0 &&
    updates.length > 0 &&
    newest != null;
  if (!applicable) {
    console.log(
      '\nБэкфилл НЕ применять: реплей не воспроизводит кривую бота буква в букву. ' +
        'Дни с флагом — где искать: цены ноги (свечи MEXC пересчитаны?), пропущенный тик, другой MOM_TRANCHES за окно. ' +
        'Иначе — рестарт форварда (план, шаг 8).',
    );
    process.exitCode = 1;
    return;
  }

  // ---- SQL: каждая строка защищена своим strategyIndex, botState — датой и ----
  // составом буфера; DO-блок падает, если хоть один UPDATE не нашёл ровно
  // одну строку — тогда транзакция откатывается целиком.
  const lines: string[] = [
    `-- Бэкфилл лейн-кривых, ${new Date().toISOString()}, из ${FWD_EXPORT}`,
    `-- Окно ${fmt(firstAsOf)} → ${fmt(lastAsOf)}, траншей ${tranches}. Применять ПОСЛЕ миграции 0016 и ДО первого тика нового образа.`,
    'BEGIN;',
    'DO $$',
    'DECLARE n integer;',
    'BEGIN',
  ];
  for (const { row, lanes } of updates) {
    const date = new Date(row.asOf).toISOString();
    lines.push(
      `  UPDATE "StrategyEquityDaily" SET "laneIndexes" = ${sqlLiteral(lanes)} WHERE "date" = '${date}' AND abs("strategyIndex" - ${row.strategyIndex}) < ${TOLERANCE};`,
      '  GET DIAGNOSTICS n = ROW_COUNT;',
      `  IF n <> 1 THEN RAISE EXCEPTION 'StrategyEquityDaily ${fmt(row.asOf)}: обновлено % строк вместо 1', n; END IF;`,
    );
  }
  const bufferGuard = replay.baskets.map(({ longs, shorts, atMs }) => ({
    longs,
    shorts,
    atMs,
  }));
  lines.push(
    `  UPDATE "BotState" SET "baskets" = ${sqlLiteral(replay.baskets)}, "lanePendingCost" = ${sqlLiteral(replay.lanePendingCost)}, "updatedAt" = now()` +
      ` WHERE "id" = 'default' AND "shadowBasketAt" = '${new Date(newest.atMs).toISOString()}'` +
      ` AND "baskets" @> ${sqlLiteral(bufferGuard)} AND jsonb_array_length("baskets") = ${replay.baskets.length};`,
    '  GET DIAGNOSTICS n = ROW_COUNT;',
    `  IF n <> 1 THEN RAISE EXCEPTION 'BotState: буфер корзин не совпал с реплеем (обновлено % строк)', n; END IF;`,
    'END $$;',
    'COMMIT;',
    '',
  );
  writeFileSync(OUT_PATH, lines.join('\n'));
  console.log(
    `\nБэкфилл применим: ${updates.length} строк кривой + буфер корзин (лейны ${replay.baskets.map((b) => `${fmt(b.atMs)}→${b.lane}`).join(', ')}).\nSQL записан в ${OUT_PATH}.`,
  );
}

void main();
