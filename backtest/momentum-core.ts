/**
 * Reference-ядро cross-sectional momentum — ОРАКУЛ для parity-теста.
 * Извлечено из провалидированных momentum-validate.ts / momentum-protect.ts БЕЗ
 * сетевого main(), чтобы продакшн-сервисы можно было сверять с этими же формулами.
 * Менять только синхронно с бэктестом и продакшн-логикой (HR-M1).
 */

export interface CoreSeries {
  symbol: string;
  close: Map<number, number>; // dayMs -> close
}
export interface DailyRet {
  t: number;
  r: number;
}
export interface CoreCfg {
  lookback: number;
  rebalDays: number;
  quantile: number;
}

const DAY = 24 * 3_600_000;

/** Долларно-нейтральный XS momentum: фиксированная корзина между ребалансами. */
export function simulateCore(
  series: CoreSeries[],
  dates: number[],
  cfg: CoreCfg,
  cost: number,
): DailyRet[] {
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
        const changed =
          nL.filter((x) => !longs.includes(x)).length +
          nS.filter((x) => !shorts.includes(x)).length;
        rebalCost = (changed / (nL.length + nS.length)) * 2 * cost || 0;
        longs = nL;
        shorts = nS;
      }
    }
    if (longs.length === 0 || shorts.length === 0) {
      out.push({ t: tNext, r: 0 });
      continue;
    }
    const leg = (arr: string[], dir: number): number => {
      let s = 0;
      let n = 0;
      for (const sym of arr) {
        const m = byName.get(sym);
        const a = m?.get(t);
        const b = m?.get(tNext);
        if (a == null || b == null || a <= 0) continue;
        s += dir * (b / a - 1);
        n += 1;
      }
      return n > 0 ? s / n : 0;
    };
    out.push({
      t: tNext,
      r: 0.5 * leg(longs, 1) + 0.5 * leg(shorts, -1) - rebalCost,
    });
  }
  return out;
}

/**
 * Дни ребаланса при делении капитала на `tranches` перекрывающихся корзин.
 * Инстант j приходится на день `round(j * rebalDays / tranches)`: при 14/3 это
 * 0, 5, 9, 14, 19, 23 — шаги 5/4/5, а КАЖДАЯ корзина живёт ровно `rebalDays`
 * (0→14, 5→19, 9→23). Округление вниз или вверх сломало бы это равенство и
 * сдвинуло каденцию, поэтому правило сетки определено здесь ОДИН раз — прод
 * обязан использовать его же, иначе parity разойдётся (HR-M1).
 */
export function rebalanceDayIndex(
  day: number,
  rebalDays: number,
  tranches: number,
): boolean {
  if (tranches <= 1) return day % rebalDays === 0;
  const j = Math.round((day * tranches) / rebalDays);
  return Math.round((j * rebalDays) / tranches) === day;
}

/**
 * Перекрывающиеся корзины (overlapping portfolios). Держим `tranches` последних
 * корзин по 1/N капитала каждая; на каждом инстанте самая старая вытесняется
 * новой. Это ровно то же, что N под-портфелей со сдвинутыми фазами — просто
 * записанное как кольцевой буфер, а не как N независимых симуляций.
 *
 * Зачем: BT-4 показал, что у ОДНОЙ фазы результат гуляет от +6.8% до +27.1%/год
 * при просадке 9–37%, то есть прод тянет случайный билет. Усреднение по фазам
 * убирает эту ставку (BT-10).
 *
 * `tranches = 1` обязан давать тот же ряд, что `simulateCore` — это инвариант,
 * который проверяется тестом.
 */
export function simulateTranchedCore(
  series: CoreSeries[],
  dates: number[],
  cfg: CoreCfg,
  cost: number,
  tranches: number,
): DailyRet[] {
  const out: DailyRet[] = [];
  const byName = new Map(series.map((s) => [s.symbol, s.close]));
  /** Кольцевой буфер: не длиннее `tranches`, самая старая вытесняется. */
  const baskets: Array<{ longs: string[]; shorts: string[] }> = [];

  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    let rebalCost = 0;

    if (rebalanceDayIndex(d, cfg.rebalDays, tranches)) {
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
        // Оборот считается против ВЫТЕСНЯЕМОЙ корзины: именно её позиции
        // заменяются новыми, а остальные транши в этот день не трогаются.
        const evicted = baskets.length >= tranches ? baskets[0] : null;
        const changed =
          nL.filter((x) => !(evicted?.longs ?? []).includes(x)).length +
          nS.filter((x) => !(evicted?.shorts ?? []).includes(x)).length;
        rebalCost =
          ((changed / (nL.length + nS.length)) * 2 * cost) / tranches || 0;
        if (evicted) baskets.shift();
        baskets.push({ longs: nL, shorts: nS });
      }
    }

    if (baskets.length === 0) {
      out.push({ t: tNext, r: 0 });
      continue;
    }
    const leg = (arr: string[], dir: number): number => {
      let s = 0;
      let n = 0;
      for (const sym of arr) {
        const m = byName.get(sym);
        const a = m?.get(t);
        const b = m?.get(tNext);
        if (a == null || b == null || a <= 0) continue;
        s += dir * (b / a - 1);
        n += 1;
      }
      return n > 0 ? s / n : 0;
    };
    // Каждая корзина весит 1/N. Позиции на бирже нетто по символу, но на
    // ДОХОДНОСТЬ неттинг не влияет: встречные ноги дают 0 и так, и так.
    let r = 0;
    for (const b of baskets) {
      if (b.longs.length === 0 || b.shorts.length === 0) continue;
      r += (0.5 * leg(b.longs, 1) + 0.5 * leg(b.shorts, -1)) / baskets.length;
    }
    out.push({ t: tNext, r: r - rebalCost });
  }
  return out;
}

/** Фильтр краха по собственной эквити: экспозиция по SMA (данные до вчера). */
export function equityFilterCore(
  rets: DailyRet[],
  maLen: number,
  floor: number,
): DailyRet[] {
  const out: DailyRet[] = [];
  const eqS: number[] = [];
  let eq = 1;
  for (let i = 0; i < rets.length; i += 1) {
    let exp = 1;
    if (i >= maLen) {
      const ma = eqS.slice(i - maLen, i).reduce((s, x) => s + x, 0) / maLen;
      exp = eqS[i - 1] > ma ? 1 : floor;
    }
    out.push({ t: rets[i].t, r: exp * rets[i].r });
    eq *= 1 + rets[i].r;
    eqS.push(eq);
  }
  return out;
}

/**
 * Экспозиция ОДНОЙ сырой кривой по дням — то же правило, что внутри
 * `equityFilterCore`, но выданное наружу: пер-траншевому фильтру нужны сами
 * экспозиции (их пишет прод, по ним считается оборот флипов), а не только
 * готовый ретёрн. `equityFilterCore` остаётся точкой сверки: произведение
 * экспозиции на ретёрн обязано давать его ряд день в день.
 */
export function exposureCore(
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

export interface LaneFilterResult {
  /** Ретёрн портфеля: сумма лейнов с их экспозициями, каждый весом 1/N. */
  rets: DailyRet[];
  /** Экспозиция каждого лейна по дням — ряд на лейн, в порядке входа. */
  exposures: number[][];
}

/**
 * Фильтр краха НА КАЖДЫЙ ТРАНШ (`docs/STRATEGY_TRANCHE_FILTER_PLAN.md`):
 * лейн решает «в рынке / в кэше» по СВОЕЙ сырой кривой, портфель складывается
 * из лейнов с их собственными экспозициями.
 *
 * Отличие от `equityFilterCore` по бленду — не косметическое: блендованная
 * кривая усредняет просадку лейнов и выводит из рынка либо всё сразу, либо
 * ничего, тогда как здесь в кэш уходит именно тот транш, чья корзина сыпется.
 *
 * `lanes.length === 1` обязан давать ровно `equityFilterCore` — это тот же
 * инвариант, что `MOM_TRANCHES=1` у прода (HR-M9 п.4).
 *
 * Издержек флипа тут нет: вход фильтра — СЫРАЯ кривая лейна (HR-M6), а
 * комиссия за выход в кэш платится на бирже и живёт в эквити счёта, не в ней.
 * Бэктест считает эту комиссию отдельно, поверх `exposures`.
 */
export function laneFilterCore(
  lanes: DailyRet[][],
  maLen: number,
  floor: number,
): LaneFilterResult {
  const exposures = lanes.map((lane) => exposureCore(lane, maLen, floor));
  const n = lanes.length;
  const rets: DailyRet[] = [];
  for (let i = 0; i < lanes[0].length; i += 1) {
    let r = 0;
    for (let j = 0; j < n; j += 1) r += (exposures[j][i] * lanes[j][i].r) / n;
    rets.push({ t: lanes[0][i].t, r });
  }
  return { rets, exposures };
}
