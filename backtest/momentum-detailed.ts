import type { KlineCandle } from '../src/market/market-stats.util';
import { fetchHistory } from './mexc-history';
import { simulateCore, type CoreSeries, type DailyRet } from './momentum-core';

/**
 * Общий движок для BT-тестов (`docs/STRATEGY_BACKTEST_GAPS_PLAN.md`): та же
 * симуляция XS momentum, что в `momentum-core.ts::simulateCore`, но с двумя
 * добавками, которых оракулу иметь нельзя:
 *  • ВЫХОД holdings по дням (какие символы держим) — нужен BT-1 (фандинг);
 *  • опции исполнения (лаг сигнала, вход по open, проскальзывание) — BT-2.
 *
 * HR-M1: `momentum-core.ts` — оракул, его НЕ трогаем. Вместо этого держим здесь
 * копию цикла и проверяем `assertParityWithCore()` в начале каждого скрипта:
 * при дефолтных опциях дневные ретёрны обязаны совпадать с оракулом байт-в-байт.
 * Разошлось — значит копия расползлась, и все выводы BT-тестов недействительны.
 */

export const DAY = 24 * 3_600_000;

/**
 * Боевой универсум в Binance-именовании (источник истории — Binance, см.
 * `mexc-history.ts`). Соответствует `MOM_UNIVERSE` из `.env` один-в-один;
 * два символа на MEXC называются иначе — маппинг ниже.
 */
export const UNIVERSE = [
  'BTCUSDT',
  'ETHUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'SOLUSDT',
  'ADAUSDT',
  'DOGEUSDT',
  'LTCUSDT',
  'LINKUSDT',
  'BCHUSDT',
  'ETCUSDT',
  'DOTUSDT',
  'ATOMUSDT',
  'AVAXUSDT',
  'NEARUSDT',
  'FILUSDT',
  'UNIUSDT',
  'AAVEUSDT',
  'INJUSDT',
  'XMRUSDT',
  'ZECUSDT',
  'APTUSDT',
  'ARBUSDT',
  'OPUSDT',
  'SUIUSDT',
  'TRUMPUSDT',
  'ETHFIUSDT',
];

/** Binance-имя → MEXC futures-тикер (совпадает всюду, кроме двух символов). */
export const MEXC_SYMBOL: Record<string, string> = {
  FILUSDT: 'FILECOIN_USDT',
  TRUMPUSDT: 'TRUMPOFFICIAL_USDT',
};

/** Майоры — для раздельного стресса проскальзывания (тонкая книга у альтов). */
export const MAJORS = new Set([
  'BTCUSDT',
  'ETHUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'SOLUSDT',
  'ADAUSDT',
  'DOGEUSDT',
  'LTCUSDT',
  'LINKUSDT',
  'BCHUSDT',
  'ETCUSDT',
  'DOTUSDT',
  'ATOMUSDT',
  'AVAXUSDT',
  'NEARUSDT',
  'FILUSDT',
  'UNIUSDT',
  'AAVEUSDT',
]);

/** Боевые параметры (валидированы; BT-тесты их НЕ подбирают заново). */
export const REF = { lookback: 21, rebalDays: 14, quantile: 0.33 } as const;
export const COST = Number(process.env.MOM_COST ?? 0.0006);
export const MA_LEN = Number(process.env.MOM_EQUITY_MA_DAYS ?? 30);
export const FILTER_FLOOR = Number(process.env.MOM_FILTER_FLOOR ?? 0);

/**
 * На сколько дней последняя свеча символа может отстать от конца окна, прежде
 * чем считать, что источник перестал его отдавать. Недели хватает: сутки-двое
 * отставания даёт обычная дыра в данных, месяцы — делистинг.
 */
export const STALE_HISTORY_DAYS = 7;

export interface Series {
  symbol: string;
  close: Map<number, number>;
  open: Map<number, number>;
}

export interface Cfg {
  lookback: number;
  rebalDays: number;
  quantile: number;
}

/** Корзина, действовавшая на отрезке t → tNext (для начисления фандинга). */
export interface Holding {
  t: number;
  tNext: number;
  longs: string[];
  shorts: string[];
}

export interface ExecOpts {
  /** Сколько дней проходит между расчётом ранга и вступлением корзины в силу. */
  signalLagDays?: number;
  /** Вход по open следующего дня вместо close дня сигнала (реальный «00:05 UTC»). */
  fillAtNextOpen?: boolean;
  /** Проскальзывание сверх комиссии, в долях нотионала на сторону. */
  slipRate?: number;
  /** Множитель проскальзывания для не-майоров (тонкая книга MEXC). */
  altSlipMultiplier?: number;
  /** Фаза ребаланса: ребалансируем в дни (d + phase) % rebalDays === 0. */
  phase?: number;
}

export interface DetailedResult {
  rets: DailyRet[];
  holdings: Holding[];
}

/**
 * XS momentum с фиксированной корзиной между ребалансами. При дефолтных опциях
 * — буква-в-букву `simulateCore` (гарантируется `assertParityWithCore`).
 */
export function simulateDetailed(
  series: Series[],
  dates: number[],
  cfg: Cfg,
  cost: number,
  opts: ExecOpts = {},
): DetailedResult {
  const lag = opts.signalLagDays ?? 0;
  const slip = opts.slipRate ?? 0;
  const altMult = opts.altSlipMultiplier ?? 1;
  const phase = opts.phase ?? 0;
  const fillOpen = opts.fillAtNextOpen ?? false;

  const out: DailyRet[] = [];
  const holdings: Holding[] = [];
  const byName = new Map(series.map((s) => [s.symbol, s]));

  let longs: string[] = [];
  let shorts: string[] = [];
  // Отложенная корзина: посчитана в день d, вступает в силу на дне d + lag.
  let pending: { at: number; longs: string[]; shorts: string[] } | null = null;

  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    let rebalCost = 0;
    // Сколько ног меняется на этом дне — определяет и издержки, и то, считается
    // ли день перехода по open (новая корзина работает не с самого закрытия).
    let switched = false;

    if ((d + phase) % cfg.rebalDays === 0) {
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
        pending = { at: d + lag, longs: nL, shorts: nS };
      }
    }

    if (pending != null && d >= pending.at) {
      const nL = pending.longs;
      const nS = pending.shorts;
      const changedL = nL.filter((x) => !longs.includes(x));
      const changedS = nS.filter((x) => !shorts.includes(x));
      const denom = nL.length + nS.length;
      if (denom > 0) {
        // Комиссия — как в оракуле: доля сменившихся ног × 2 × cost.
        // Проскальзывание считаем отдельно, потому что у альтов оно дороже.
        const changed = changedL.length + changedS.length;
        const altChanged = [...changedL, ...changedS].filter(
          (x) => !MAJORS.has(x),
        ).length;
        const majorChanged = changed - altChanged;
        rebalCost = (changed / denom) * 2 * cost;
        rebalCost += ((majorChanged + altChanged * altMult) / denom) * 2 * slip;
        switched = changed > 0;
      }
      longs = nL;
      shorts = nS;
      pending = null;
    }

    if (longs.length === 0 || shorts.length === 0) {
      out.push({ t: tNext, r: 0 });
      continue;
    }

    // Нога: средняя доходность символов за t → tNext. В режиме fillAtNextOpen на
    // дне смены корзины новая позиция берётся не по close(t), а по open(tNext) —
    // так исполняет прод (market-ордер после закрытия дневного бара).
    const leg = (arr: string[], dir: number): number => {
      let s = 0;
      let n = 0;
      for (const sym of arr) {
        const m = byName.get(sym);
        const b = m?.close.get(tNext);
        const a = fillOpen && switched ? m?.open.get(tNext) : m?.close.get(t);
        if (a == null || b == null || a <= 0) continue;
        s += dir * (b / a - 1);
        n += 1;
      }
      return n > 0 ? s / n : 0;
    };

    holdings.push({ t, tNext, longs: [...longs], shorts: [...shorts] });
    out.push({
      t: tNext,
      r: 0.5 * leg(longs, 1) + 0.5 * leg(shorts, -1) - rebalCost,
    });
  }
  return { rets: out, holdings };
}

/**
 * Guard от расползания копии с оракулом (HR-M1). Вызывать в начале каждого
 * BT-скрипта: при дефолтных опциях расхождений быть не может.
 */
export function assertParityWithCore(
  series: Series[],
  dates: number[],
  cfg: Cfg,
  cost: number,
): void {
  const core = simulateCore(
    series.map<CoreSeries>((s) => ({ symbol: s.symbol, close: s.close })),
    dates,
    cfg,
    cost,
  );
  const mine = simulateDetailed(series, dates, cfg, cost).rets;
  if (core.length !== mine.length) {
    throw new Error(
      `parity: длина рядов разошлась (core=${core.length}, detailed=${mine.length})`,
    );
  }
  let maxDelta = 0;
  for (let i = 0; i < core.length; i += 1) {
    maxDelta = Math.max(maxDelta, Math.abs(core[i].r - mine[i].r));
  }
  if (maxDelta > 1e-12) {
    throw new Error(
      `parity: копия цикла разошлась с momentum-core (макс |Δ| = ${maxDelta})`,
    );
  }
  console.log(
    `parity с momentum-core: OK (${core.length} дней, макс |Δ| = ${maxDelta.toExponential(1)})`,
  );
}

export interface Metrics {
  ann: number;
  sharpe: number;
  maxDd: number;
  totalPct: number;
  n: number;
}

export function metrics(rets: DailyRet[]): Metrics {
  const a = rets.map((x) => x.r);
  if (a.length === 0) return { ann: 0, sharpe: 0, maxDd: 0, totalPct: 0, n: 0 };
  let eq = 1;
  let peak = 1;
  let dd = 0;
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
    totalPct: (eq - 1) * 100,
    n: a.length,
  };
}

export function fmtM(m: Metrics): string {
  const ann = ((m.ann >= 0 ? '+' : '') + m.ann.toFixed(1) + '%').padStart(7);
  return `${ann}  Sh ${m.sharpe.toFixed(2).padStart(5)}  DD ${m.maxDd.toFixed(0).padStart(2)}%`;
}

/** Разбивка по календарным годам — вердикт «во все годы плюс» проверяется тут. */
export function byYear(rets: DailyRet[]): Array<[number, Metrics]> {
  const map = new Map<number, DailyRet[]>();
  for (const r of rets) {
    const y = new Date(r.t).getUTCFullYear();
    const bucket = map.get(y);
    if (bucket) bucket.push(r);
    else map.set(y, [r]);
  }
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([y, rs]) => [y, metrics(rs)] as [number, Metrics]);
}

export interface BreakerRun {
  /** Индекс дня срабатывания или null, если правило не сработало. */
  trippedAt: number | null;
  /** Эквити на момент остановки (или на конец пути). */
  finalEquity: number;
  maxDdPct: number;
}

/**
 * Правило прода (`MomentumAutoTradeService`): просадка от пика больше лимита →
 * закрыть всё и стоять до ручного снятия. В бэктесте валидации его нет, поэтому
 * прогоняем отдельно (BT-3) и по каждой фазе ребаланса (BT-4).
 */
export function runBreaker(rets: number[], limitPct: number): BreakerRun {
  let eq = 1;
  let peak = 1;
  let dd = 0;
  for (let i = 0; i < rets.length; i += 1) {
    eq *= 1 + rets[i];
    peak = Math.max(peak, eq);
    const cur = ((peak - eq) / peak) * 100;
    dd = Math.max(dd, cur);
    if (cur > limitPct) return { trippedAt: i, finalEquity: eq, maxDdPct: dd };
  }
  return { trippedAt: null, finalEquity: eq, maxDdPct: dd };
}

export interface LoadedHistory {
  series: Series[];
  dates: number[];
  fromMs: number;
  toMs: number;
  splitMs: number;
}

/**
 * Грузит дневную историю универсума. Окно якорится на границу суток UTC (а не
 * на Date.now()), иначе каждый скрипт делал бы собственный ключ кэша и заново
 * тянул те же 27 символов по сети.
 */
export async function loadHistory(
  days = Number(process.env.BT_DAYS ?? 1095),
  testDays = Number(process.env.BT_TEST_DAYS ?? 180),
  symbols: string[] = UNIVERSE,
): Promise<LoadedHistory> {
  const toMs = Math.floor(Date.now() / DAY) * DAY;
  const fromMs = toMs - days * DAY;
  const splitMs = toMs - testDays * DAY;
  const series: Series[] = [];
  const stale: string[] = [];
  for (const symbol of symbols) {
    try {
      const c = await fetchHistory(symbol, '1d', fromMs - 50 * DAY, toMs);
      if (c.length < 200) {
        console.log(`  ${symbol}: мало истории (${c.length}д) — пропуск`);
        continue;
      }
      const lastMs = c[c.length - 1].openTime;
      if (lastMs < toMs - STALE_HISTORY_DAYS * DAY) {
        stale.push(
          `${symbol} (до ${new Date(lastMs).toISOString().slice(0, 10)})`,
        );
      }
      series.push({
        symbol,
        close: new Map(c.map((x: KlineCandle) => [x.openTime, x.close])),
        open: new Map(c.map((x: KlineCandle) => [x.openTime, x.open])),
      });
    } catch (e) {
      console.log(
        `  ${symbol}: ошибка — ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  if (stale.length > 0) {
    console.log(
      [
        `\n  ВНИМАНИЕ: история обрывается задолго до конца окна — ${stale.join(', ')}.`,
        '  Символ остаётся в MOM_UNIVERSE прода, но в ранге оракула его нет:',
        '  источник перестал его отдавать (делистинг). Лечится записью в',
        '  MEXC_HISTORY_SYMBOL (backtest/mexc-history.ts), а НЕ удалением из UNIVERSE.\n',
      ].join('\n'),
    );
  }
  const dates = [...new Set(series.flatMap((s) => [...s.close.keys()]))].sort(
    (a, b) => a - b,
  );
  return { series, dates, fromMs, toMs, splitMs };
}

// ── Статистика, фазы и бутстрап: общее для BT-скриптов ──────────────────────
// Раньше эти функции жили копиями в momentum-tranches.ts и momentum-montecarlo.ts.
// Копия статистики — тот же класс ошибки, что копия цикла симуляции (HR-M1):
// разойдутся — и два скрипта напечатают несравнимые числа под одними именами.

export function median(values: number[]): number {
  const a = [...values].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 === 0 ? (a[mid - 1] + a[mid]) / 2 : a[mid];
}

/** Перцентиль по ближайшему рангу: `q` в долях (0.05 — 5-й перцентиль). */
export function percentile(values: number[], q: number): number {
  const a = [...values].sort((x, y) => x - y);
  const idx = Math.min(
    a.length - 1,
    Math.max(0, Math.round(q * (a.length - 1))),
  );
  return a[idx];
}

/**
 * Фазы одного транш-набора: `n` сдвигов, разложенных по циклу как можно ровнее.
 * Зеркало сетки оракула (`rebalanceDayIndex`): инстант i приходится на
 * `round(i * cycle / n)`, поэтому набор фаз и дни ребаланса прода описывают одно
 * и то же расписание. Иное сопоставление развело бы parity.
 */
export function phaseSet(
  offset: number,
  n: number,
  cycle: number = REF.rebalDays,
): number[] {
  const out = new Set<number>();
  for (let i = 0; i < n; i += 1) {
    out.add((offset + Math.round((i * cycle) / n)) % cycle);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Дневной ретёрн портфеля из равных долей — среднее по траншам. Веса держатся
 * равными (капитал перекладывается между траншами при каждом ребалансе), иначе
 * со временем портфель сползёт в тот транш, которому повезло, и мы вернёмся к
 * ставке на одну фазу.
 */
export function blend(perPhase: DailyRet[][], phases: number[]): DailyRet[] {
  const len = perPhase[phases[0]].length;
  const out: DailyRet[] = [];
  for (let i = 0; i < len; i += 1) {
    let s = 0;
    for (const p of phases) s += perPhase[p][i].r;
    out.push({ t: perPhase[phases[0]][i].t, r: s / phases.length });
  }
  return out;
}

/** Детерминированный PRNG — прогон воспроизводим (как в momentum-universe.ts). */
export function mulberry32(seed: number): () => number {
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
export function bootstrapPath(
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
