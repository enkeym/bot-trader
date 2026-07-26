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
 * BT-3 (`docs/STRATEGY_BACKTEST_GAPS_PLAN.md`) — circuit breaker внутри
 * симуляции + Монте-Карло просадок.
 *
 * У прода есть правило, которого нет в бэктесте: просадка эквити >
 * `MOM_MAX_EQUITY_DRAWDOWN_PCT` от пика → закрыть всё и СТОЯТЬ до ручного
 * снятия (`MomentumAutoTradeService`). Профиль «+27%/год, DD 12%» посчитан так,
 * будто breaker не существует. Если P(DD > лимита) не мала — реальная система с
 * заметной вероятностью самовыключается навсегда, и валидированные числа к ней
 * не относятся.
 *
 * Метод: (1) прогон breaker по историческому пути; (2) block-bootstrap дневных
 * ретёрнов (блоки 21д — сохраняют автокорреляцию momentum-серии) для
 * распределения ann/Sharpe/maxDD и вероятностей срабатывания.
 *
 * ГЕЙТ: P(trip@20% за 3 года) ≤ ~15%.
 */

// 25 — боевое значение после этого же теста (было 20, см. §BT-3 плана).
const LIMIT_PCT = Number(process.env.MOM_MAX_EQUITY_DRAWDOWN_PCT ?? 25);
const PATHS = Number(process.env.BT_MC_PATHS ?? 1000);
const BLOCK = Number(process.env.BT_MC_BLOCK ?? 21);
const SEED = Number(process.env.BT_MC_SEED ?? 20260726);

/** Детерминированный PRNG — прогон воспроизводим (как в momentum-universe.ts). */
function mulberry32(seed: number): () => number {
  let s = seed;
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Block-bootstrap: склеиваем путь из случайных блоков подряд идущих дней.
 * Источников может быть несколько (по одному на фазу ребаланса) — тогда блок
 * берётся из случайной фазы: прод стартует с произвольного дня, а фаза сильно
 * меняет глубину просадки (BT-4).
 */
function bootstrapPath(
  sources: number[][],
  len: number,
  block: number,
  rng: () => number,
): number[] {
  const out: number[] = [];
  while (out.length < len) {
    const src = sources[Math.floor(rng() * sources.length) % sources.length];
    const start = Math.floor(rng() * Math.max(1, src.length - block));
    for (let i = 0; i < block && out.length < len; i += 1) {
      out.push(src[(start + i) % src.length]);
    }
  }
  return out;
}

function pct(values: number[], q: number): number {
  const a = [...values].sort((x, y) => x - y);
  const idx = Math.min(
    a.length - 1,
    Math.max(0, Math.round(q * (a.length - 1))),
  );
  return a[idx];
}

async function main(): Promise<void> {
  const { series, dates } = await loadHistory();
  console.log(`\nСимволов: ${series.length}, дней: ${dates.length}\n`);
  assertParityWithCore(series, dates, REF, COST);

  const raw = simulateDetailed(series, dates, REF, COST).rets;
  const filtered: DailyRet[] = equityFilterCore(raw, MA_LEN, FILTER_FLOOR);
  const daily = filtered.map((x) => x.r);
  const hist = metrics(filtered);

  // Пул по ВСЕМ фазам ребаланса: реальный бот стартует с произвольного дня, а
  // BT-4 показал, что фаза меняет просадку в разы. Бутстрап только по фазе 0
  // даёт слишком добрую картинку — считаем гейт по фаза-агностичному пулу.
  const phasePool: number[][] = [];
  for (let phase = 0; phase < REF.rebalDays; phase += 1) {
    const r = simulateDetailed(series, dates, REF, COST, { phase }).rets;
    phasePool.push(equityFilterCore(r, MA_LEN, FILTER_FLOOR).map((x) => x.r));
  }

  console.log('='.repeat(88));
  console.log(
    'BT-3.1: BREAKER НА ИСТОРИЧЕСКОМ ПУТИ (после equity-фильтра краха)',
  );
  console.log('='.repeat(88));
  console.log(
    `Исторический путь: ${hist.ann.toFixed(1)}%/год, Sharpe ${hist.sharpe.toFixed(2)}, maxDD ${hist.maxDd.toFixed(1)}%, дней ${hist.n}`,
  );
  for (const limit of [15, 20, 25]) {
    const r = runBreaker(daily, limit);
    if (r.trippedAt == null) {
      console.log(
        `  лимит ${limit}%: НЕ сработал (макс. просадка ${r.maxDdPct.toFixed(1)}%)`,
      );
    } else {
      const d = new Date(filtered[r.trippedAt].t).toISOString().slice(0, 10);
      console.log(
        `  лимит ${limit}%: сработал на дне ${r.trippedAt} (${d}), эквити ${(r.finalEquity * 100 - 100).toFixed(1)}%`,
      );
    }
  }

  // ── Монте-Карло ───────────────────────────────────────────────────────────
  const rng = mulberry32(SEED);
  const horizon = 365 * 3;
  const anns: number[] = [];
  const sharpes: number[] = [];
  const dds: number[] = [];
  const yearlyLoss: number[] = [];
  const tripByLimit = new Map<number, number>([
    [15, 0],
    [20, 0],
    [25, 0],
  ]);
  let tripFirst6m = 0;

  for (let p = 0; p < PATHS; p += 1) {
    const path = bootstrapPath(phasePool, horizon, BLOCK, rng);
    const m = metrics(path.map((r, i) => ({ t: i, r })));
    anns.push(m.ann);
    sharpes.push(m.sharpe);
    dds.push(m.maxDd);
    // Доля убыточных календарных лет внутри пути (365-дневные окна).
    for (let y = 0; y + 365 <= path.length; y += 365) {
      const win = path.slice(y, y + 365);
      const eq = win.reduce((s, r) => s * (1 + r), 1);
      yearlyLoss.push(eq < 1 ? 1 : 0);
    }
    for (const limit of tripByLimit.keys()) {
      const br = runBreaker(path, limit);
      if (br.trippedAt != null) {
        tripByLimit.set(limit, (tripByLimit.get(limit) ?? 0) + 1);
        if (limit === LIMIT_PCT && br.trippedAt < 182) tripFirst6m += 1;
      }
    }
  }

  const share = (n: number): string => ((n / PATHS) * 100).toFixed(1) + '%';
  console.log('\n' + '='.repeat(88));
  console.log(
    `BT-3.2: BLOCK-BOOTSTRAP (${PATHS} путей × 3 года, блок ${BLOCK}д, все ${REF.rebalDays} фаз, seed ${SEED})`,
  );
  console.log('='.repeat(88));
  console.log(
    `  годовая доходность:  медиана ${pct(anns, 0.5).toFixed(1)}%   ` +
      `5-й перц. ${pct(anns, 0.05).toFixed(1)}%   95-й ${pct(anns, 0.95).toFixed(1)}%`,
  );
  console.log(
    `  Sharpe:              медиана ${pct(sharpes, 0.5).toFixed(2)}    ` +
      `5-й перц. ${pct(sharpes, 0.05).toFixed(2)}    95-й ${pct(sharpes, 0.95).toFixed(2)}`,
  );
  console.log(
    `  макс. просадка:      медиана ${pct(dds, 0.5).toFixed(1)}%   ` +
      `95-й перц. ${pct(dds, 0.95).toFixed(1)}%`,
  );
  console.log(
    `  P(maxDD > 15%) = ${share(dds.filter((x) => x > 15).length)}   ` +
      `P(> 20%) = ${share(dds.filter((x) => x > 20).length)}   ` +
      `P(> 25%) = ${share(dds.filter((x) => x > 25).length)}`,
  );
  const lossShare =
    yearlyLoss.length > 0
      ? (yearlyLoss.reduce((s, x) => s + x, 0) / yearlyLoss.length) * 100
      : 0;
  console.log(`  P(убыточный год) = ${lossShare.toFixed(1)}%`);
  console.log('');
  for (const [limit, n] of [...tripByLimit.entries()].sort(
    (a, b) => a[0] - b[0],
  )) {
    console.log(`  P(breaker@${limit}% сработал за 3 года) = ${share(n)}`);
  }
  console.log(
    `  P(breaker@${LIMIT_PCT}% сработал в первые 6 мес) = ${share(tripFirst6m)}`,
  );

  // ── Вердикт и рекомендация лимита ─────────────────────────────────────────
  const tripAtLimit = tripByLimit.get(LIMIT_PCT) ?? 0;
  const tripPct = (tripAtLimit / PATHS) * 100;
  const pass = tripPct <= 15;
  console.log('\n' + '='.repeat(88));
  console.log(
    `ГЕЙТ BT-3 (P(trip@${LIMIT_PCT}% за 3 года) ≤ 15%): ${pass ? '✅ ПРОЙДЕН' : '❌ ПРОВАЛЕН'} — ${tripPct.toFixed(1)}%`,
  );
  if (!pass) {
    const rec = [20, 25, 30, 35].find(
      (l) =>
        ((tripByLimit.get(l) ??
          runBreakerShare(phasePool, l, PATHS, BLOCK, SEED, horizon)) /
          PATHS) *
          100 <=
        15,
    );
    console.log(
      rec != null
        ? `  Рекомендация: поднять лимит до ${rec}% ЛИБО заменить «стоп навсегда» на ` +
            `«стоп до возврата эквити выше SMA» (синхронно: код + env + docs, HR-1/HR-M1).`
        : `  Рекомендация: правило «стоп навсегда» несовместимо с профилем стратегии — ` +
            `менять на «стоп до возврата эквити выше SMA».`,
    );
  }
  console.log('='.repeat(88));
}

/** Доля путей со срабатыванием для лимита, которого нет в основной таблице. */
function runBreakerShare(
  sources: number[][],
  limit: number,
  paths: number,
  block: number,
  seed: number,
  horizon: number,
): number {
  const rng = mulberry32(seed + limit);
  let n = 0;
  for (let p = 0; p < paths; p += 1) {
    const path = bootstrapPath(sources, horizon, block, rng);
    if (runBreaker(path, limit).trippedAt != null) n += 1;
  }
  return n;
}

void main();
