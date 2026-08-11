/**
 * Разведка альтернативных/дополняющих стратегий — гон по ТОЙ ЖЕ методике, что и
 * валидированный XS momentum (HR-M1): тот же 27-символьный UNIVERSE, то же
 * 5-летнее окно кэша (1623024000000..1785024000000 — то самое, на котором
 * считались BT-3/BT-7/parity-real), та же комиссия COST, тот же crash-фильтр
 * (equityFilterCore, MA30/floor0). XS-бейзлайн берётся из simulateCore —
 * ОРАКУЛА, а не переписан заново, чтобы не завести вторую копию формулы.
 *
 * Гейт кандидата: OOS(180д) Sharpe > 0.5 И OOS-доходность выше, чем у XS-
 * бейзлайна на ТОМ ЖЕ окне. Не прошёл — печатается ❌ с причиной и в прод не
 * идёт (см. docs/STRATEGY_ALTERNATIVES_EXPLORED.md после прогона).
 */
import { fetchFunding } from './funding-history';
import { fetchHistory } from './mexc-history';
import {
  simulateCore,
  equityFilterCore,
  type CoreSeries,
  type DailyRet,
} from './momentum-core';
import { UNIVERSE } from './momentum-detailed';

const DAY = 24 * 3_600_000;
// Пин на существующий кэш (см. комментарий выше) — сеть в этой песочнице
// геоблокирована для Binance API, а этот диапазон уже полностью закэширован
// для всех 27 символов с прошлых валидированных прогонов.
const FROM_MS = 1623024000000;
const TO_MS = 1785024000000;
const OOS_DAYS = 180;

const LOOKBACK = Number(process.env.MOM_LOOKBACK_DAYS ?? 21);
const REBAL_DAYS = Number(process.env.MOM_REBALANCE_DAYS ?? 14);
const QUANTILE = Number(process.env.MOM_QUANTILE ?? 0.33);
const COST = Number(process.env.MOM_COST ?? 0.0006);
const MA_DAYS = 30;
const FLOOR = 0;

interface Metrics {
  annPct: number;
  sharpe: number;
  maxDdPct: number;
}

function metrics(rets: DailyRet[]): Metrics {
  if (rets.length === 0) return { annPct: 0, sharpe: 0, maxDdPct: 0 };
  const xs = rets.map((r) => r.r);
  let eq = 1;
  let peak = 1;
  let dd = 0;
  for (const r of xs) {
    eq *= 1 + r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, (peak - eq) / peak);
  }
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  const variance = xs.reduce((s, x) => s + (x - mean) ** 2, 0) / xs.length;
  const sd = Math.sqrt(variance);
  return {
    annPct: mean * 365 * 100,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(365) : 0,
    maxDdPct: dd * 100,
  };
}

function splitOos(rets: DailyRet[]): { full: DailyRet[]; oos: DailyRet[] } {
  if (rets.length === 0) return { full: [], oos: [] };
  const cutoff = rets[rets.length - 1].t - OOS_DAYS * DAY;
  return { full: rets, oos: rets.filter((r) => r.t >= cutoff) };
}

/**
 * Time-series momentum: каждый символ независимо лонг/шорт по ЗНАКУ своей
 * lookback-доходности (не по рангу относительно других, как в XS) — та самая
 * конструкция, для которой академические источники находят более сильный
 * эффект в крипте, чем для cross-sectional (см. память
 * trader-strategies-explored). Та же каденция ребаланса и та же схема
 * издержек (turnover × cost), что и у XS-оракула — для честного сравнения.
 */
function simulateTS(
  series: CoreSeries[],
  dates: number[],
  cost: number,
  phaseOffset = 0,
): DailyRet[] {
  const out: DailyRet[] = [];
  let longs: string[] = [];
  let shorts: string[] = [];
  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    let rebalCost = 0;
    if ((d + phaseOffset) % REBAL_DAYS === 0) {
      const nL: string[] = [];
      const nS: string[] = [];
      for (const s of series) {
        const cNow = s.close.get(t);
        const cPast = s.close.get(t - LOOKBACK * DAY);
        if (cNow == null || cPast == null || cPast <= 0) continue;
        const sig = cNow / cPast - 1;
        if (sig > 0) nL.push(s.symbol);
        else if (sig < 0) nS.push(s.symbol);
      }
      const changed =
        nL.filter((x) => !longs.includes(x)).length +
        nS.filter((x) => !shorts.includes(x)).length;
      const total = nL.length + nS.length;
      rebalCost = total > 0 ? (changed / total) * 2 * cost : 0;
      longs = nL;
      shorts = nS;
    }
    if (longs.length === 0 && shorts.length === 0) {
      out.push({ t: tNext, r: 0 });
      continue;
    }
    const leg = (arr: string[], dir: number): number => {
      let sum = 0;
      let n = 0;
      for (const sym of arr) {
        const s = series.find((x) => x.symbol === sym);
        const a = s?.close.get(t);
        const b = s?.close.get(tNext);
        if (a == null || b == null || a <= 0) continue;
        sum += dir * (b / a - 1);
        n += 1;
      }
      return n > 0 ? sum / n : 0;
    };
    const legs = (longs.length > 0 ? 1 : 0) + (shorts.length > 0 ? 1 : 0);
    const w = legs > 0 ? 1 / legs : 0;
    out.push({
      t: tNext,
      r:
        w * (longs.length > 0 ? leg(longs, 1) : 0) +
        w * (shorts.length > 0 ? leg(shorts, -1) : 0) -
        rebalCost,
    });
  }
  return out;
}

/**
 * XS+TS combined: внутри XS-корзины (топ/низ квантиль по относительному
 * моментуму) оставляем только имена, у которых знак АБСОЛЮТНОГО (TS) моментума
 * совпадает с направлением ноги — операционализация вывода из литературы, что
 * комбинация XS+TS сильнее любой из них по отдельности.
 */
function simulateXsPlusTs(
  series: CoreSeries[],
  dates: number[],
  cfg: { lookback: number; rebalDays: number; quantile: number },
  cost: number,
  phaseOffset = 0,
): DailyRet[] {
  const out: DailyRet[] = [];
  let longs: string[] = [];
  let shorts: string[] = [];
  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    let rebalCost = 0;
    if ((d + phaseOffset) % cfg.rebalDays === 0) {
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
        // Абсолютный momentum = тот же sig (та же lookback-доходность) — знак
        // ранга и знак абсолютной доходности здесь одно и то же поле, фильтр
        // отсекает верхний квантиль с ОТРИЦАТЕЛЬНОЙ абсолютной доходностью
        // (слабый рынок — «лучшие из плохих») и нижний квантиль с
        // ПОЛОЖИТЕЛЬНОЙ (сильный рынок — «худшие из хороших»).
        const nL = scored
          .slice(0, k)
          .filter((x) => x.sig > 0)
          .map((x) => x.sym);
        const nS = scored
          .slice(-k)
          .filter((x) => x.sig < 0)
          .map((x) => x.sym);
        const changed =
          nL.filter((x) => !longs.includes(x)).length +
          nS.filter((x) => !shorts.includes(x)).length;
        const total = nL.length + nS.length;
        rebalCost = total > 0 ? (changed / total) * 2 * cost : 0;
        longs = nL;
        shorts = nS;
      }
    }
    if (longs.length === 0 || shorts.length === 0) {
      out.push({ t: tNext, r: 0 });
      continue;
    }
    const leg = (arr: string[], dir: number): number => {
      let sum = 0;
      let n = 0;
      for (const sym of arr) {
        const s = series.find((x) => x.symbol === sym);
        const a = s?.close.get(t);
        const b = s?.close.get(tNext);
        if (a == null || b == null || a <= 0) continue;
        sum += dir * (b / a - 1);
        n += 1;
      }
      return n > 0 ? sum / n : 0;
    };
    out.push({
      t: tNext,
      r: 0.5 * leg(longs, 1) + 0.5 * leg(shorts, -1) - rebalCost,
    });
  }
  return out;
}

/**
 * Обобщённый XS-симулятор с подменяемым сигналом ранжирования — раунд 2
 * кандидатов (risk-adjusted momentum, low-vol anomaly, short-term reversal).
 * Механика корзины/издержек/каденции — та же, что в simulateCore, отличается
 * ТОЛЬКО score: лонг топ-квантиль по score, шорт нижний.
 */
function simulateXsBy(
  series: CoreSeries[],
  dates: number[],
  cfg: { rebalDays: number; quantile: number },
  cost: number,
  score: (s: CoreSeries, t: number) => number | null,
  phaseOffset = 0,
): DailyRet[] {
  const out: DailyRet[] = [];
  let longs: string[] = [];
  let shorts: string[] = [];
  const byName = new Map(series.map((s) => [s.symbol, s.close]));
  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    let rebalCost = 0;
    if ((d + phaseOffset) % cfg.rebalDays === 0) {
      const scored: Array<{ sym: string; sig: number }> = [];
      for (const s of series) {
        const sig = score(s, t);
        if (sig == null || !Number.isFinite(sig)) continue;
        scored.push({ sym: s.symbol, sig });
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
      let sum = 0;
      let n = 0;
      for (const sym of arr) {
        const m = byName.get(sym);
        const a = m?.get(t);
        const b = m?.get(tNext);
        if (a == null || b == null || a <= 0) continue;
        sum += dir * (b / a - 1);
        n += 1;
      }
      return n > 0 ? sum / n : 0;
    };
    out.push({
      t: tNext,
      r: 0.5 * leg(longs, 1) + 0.5 * leg(shorts, -1) - rebalCost,
    });
  }
  return out;
}

/** Реализованная волатильность (sd дневных ретёрнов) за window дней до t. */
function realizedVol(
  close: Map<number, number>,
  t: number,
  window: number,
): number | null {
  const rets: number[] = [];
  for (let i = 1; i <= window; i += 1) {
    const a = close.get(t - i * DAY);
    const b = close.get(t - (i - 1) * DAY);
    if (a == null || b == null || a <= 0) continue;
    rets.push(b / a - 1);
  }
  if (rets.length < Math.floor(window * 0.8)) return null;
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/**
 * Volatility-scaling поверх ГОТОВОГО ряда дневных ретёрнов стратегии
 * (risk-managed momentum из литературы): плечо = targetVol/realizedVol(20д),
 * зажатое в [0.25, 2]. Издержки на подстройку нотионала не моделируются —
 * оверлей заведомо ОПТИМИСТИЧЕН, и если он не обгоняет бейзлайн даже так,
 * вопрос закрыт.
 */
function volScaleOverlay(rets: DailyRet[], targetDaily: number): DailyRet[] {
  const out: DailyRet[] = [];
  const window = 20;
  for (let i = 0; i < rets.length; i += 1) {
    let mult = 1;
    if (i >= window) {
      const slice = rets.slice(i - window, i).map((x) => x.r);
      const mean = slice.reduce((s, x) => s + x, 0) / window;
      const sd = Math.sqrt(
        slice.reduce((s, x) => s + (x - mean) ** 2, 0) / window,
      );
      if (sd > 0) mult = Math.min(2, Math.max(0.25, targetDaily / sd));
    }
    out.push({ t: rets[i].t, r: mult * rets[i].r });
  }
  return out;
}

/**
 * XS funding carry — ЧИСТО ФЬЮЧЕРСНЫЙ кэрри, в отличие от отклонённого
 * delta-neutral (long-spot/short-perp): спотовая нога не нужна. Ранг по
 * среднему фандингу за lookback: ЛОНГ монет с самым низким/отрицательным
 * фандингом (лонг получает выплату при rate<0), ШОРТ — с самым высоким (шорт
 * получает при rate>0). Дневной ретёрн = ценовой ретёрн корзины + собранный
 * фандинг. Окно короче (фандинг-кэш с 2023-06) — бейзлайн пересчитывается на
 * том же окне.
 */
function simulateFundingCarry(
  series: CoreSeries[],
  dates: number[],
  fundingBySym: Map<string, Map<number, number>>,
  cfg: { lookback: number; rebalDays: number; quantile: number },
  cost: number,
  phaseOffset = 0,
): DailyRet[] {
  const out: DailyRet[] = [];
  let longs: string[] = [];
  let shorts: string[] = [];
  const byName = new Map(series.map((s) => [s.symbol, s.close]));
  const avgFunding = (sym: string, t: number): number | null => {
    const daily = fundingBySym.get(sym);
    if (!daily) return null;
    let sum = 0;
    let n = 0;
    for (let i = 1; i <= cfg.lookback; i += 1) {
      const r = daily.get(t - i * DAY);
      if (r == null) continue;
      sum += r;
      n += 1;
    }
    return n >= Math.floor(cfg.lookback * 0.8) ? sum / n : null;
  };
  for (let d = 0; d < dates.length - 1; d += 1) {
    const t = dates[d];
    const tNext = dates[d + 1];
    let rebalCost = 0;
    if ((d + phaseOffset) % cfg.rebalDays === 0) {
      const scored: Array<{ sym: string; sig: number }> = [];
      for (const s of series) {
        const sig = avgFunding(s.symbol, t);
        if (sig == null) continue;
        scored.push({ sym: s.symbol, sig });
      }
      if (scored.length >= 6) {
        // Высокий фандинг — ШОРТ (получаем выплату), низкий — ЛОНГ.
        scored.sort((a, b) => a.sig - b.sig);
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
      let sum = 0;
      let n = 0;
      for (const sym of arr) {
        const m = byName.get(sym);
        const a = m?.get(t);
        const b = m?.get(tNext);
        if (a == null || b == null || a <= 0) continue;
        // Фандинг дня: лонг получает -rate, шорт получает +rate.
        const f = fundingBySym.get(sym)?.get(t) ?? 0;
        sum += dir * (b / a - 1) - dir * f;
        n += 1;
      }
      return n > 0 ? sum / n : 0;
    };
    out.push({
      t: tNext,
      r: 0.5 * leg(longs, 1) + 0.5 * leg(shorts, -1) - rebalCost,
    });
  }
  return out;
}

async function main(): Promise<void> {
  console.log(
    `Кандидаты на замену/дополнение momentum: universe=${UNIVERSE.length} символов, ` +
      `окно ${new Date(FROM_MS).toISOString().slice(0, 10)}..${new Date(TO_MS).toISOString().slice(0, 10)}, ` +
      `lb=${LOOKBACK}д rebal=${REBAL_DAYS}д cost=${(COST * 100).toFixed(2)}%\n`,
  );

  const series: CoreSeries[] = [];
  for (const symbol of UNIVERSE) {
    const c = await fetchHistory(symbol, '1d', FROM_MS, TO_MS);
    if (c.length < 200) {
      console.log(`  ${symbol}: мало истории (${c.length}д) — пропуск`);
      continue;
    }
    series.push({
      symbol,
      close: new Map(c.map((x) => [x.openTime, x.close])),
    });
  }
  const dates = [...new Set(series.flatMap((s) => [...s.close.keys()]))].sort(
    (a, b) => a - b,
  );
  console.log(`Символов с данными: ${series.length}, дней: ${dates.length}\n`);

  const cfg = { lookback: LOOKBACK, rebalDays: REBAL_DAYS, quantile: QUANTILE };

  // Раунд 2: сигналы на волатильности и фандинге. Фандинг-кэш короче клайнов
  // (с 2023-06) — стратегия на нём сравнивается с бейзлайном на СВОЁМ окне.
  const FUNDING_FROM_MS = 1686096000000;
  const fundingBySym = new Map<string, Map<number, number>>();
  for (const symbol of UNIVERSE) {
    const f = await fetchFunding(symbol, FUNDING_FROM_MS, TO_MS);
    if (f == null) continue;
    // Схлопываем 8-часовые ставки в дневную сумму по началу дня UTC.
    const daily = new Map<number, number>();
    for (const x of f) {
      const day = Math.floor(x.t / DAY) * DAY;
      daily.set(day, (daily.get(day) ?? 0) + x.rate);
    }
    fundingBySym.set(symbol, daily);
  }
  console.log(`Символов с фандингом: ${fundingBySym.size}\n`);

  const momentumScore = (s: CoreSeries, t: number): number | null => {
    const cNow = s.close.get(t);
    const cPast = s.close.get(t - LOOKBACK * DAY);
    if (cNow == null || cPast == null || cPast <= 0) return null;
    return cNow / cPast - 1;
  };
  const baselineRets = simulateCore(series, dates, cfg, COST);
  // Целевая дневная вола для vol-scaling = реализованная вола самого бейзлайна
  // (масштабируем к «своему обычному» риску, а не к произвольной константе).
  const baseVol = (() => {
    const xs = baselineRets.map((x) => x.r);
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
    return Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / xs.length);
  })();

  const candidates: Array<{ name: string; rets: DailyRet[] }> = [
    {
      name: 'XS momentum (оракул, бейзлайн)',
      rets: baselineRets,
    },
    {
      name: 'Risk-adj momentum (ret/vol21)',
      rets: simulateXsBy(series, dates, cfg, COST, (s, t) => {
        const m = momentumScore(s, t);
        const v = realizedVol(s.close, t, LOOKBACK);
        return m == null || v == null || v <= 0 ? null : m / v;
      }),
    },
    {
      name: 'Vol-scaled momentum (overlay на бейзлайн)',
      rets: volScaleOverlay(baselineRets, baseVol),
    },
    {
      name: 'Low-vol anomaly (лонг тихих / шорт шумных)',
      rets: simulateXsBy(series, dates, cfg, COST, (s, t) => {
        const v = realizedVol(s.close, t, 60);
        return v == null ? null : -v;
      }),
    },
    {
      name: 'Short-term reversal (минус ret7)',
      rets: simulateXsBy(series, dates, cfg, COST, (s, t) => {
        const cNow = s.close.get(t);
        const cPast = s.close.get(t - 7 * DAY);
        if (cNow == null || cPast == null || cPast <= 0) return null;
        return -(cNow / cPast - 1);
      }),
    },
    {
      name: 'XS funding carry (окно с 2023-06)',
      rets: simulateFundingCarry(series, dates, fundingBySym, cfg, COST),
    },
    {
      name: 'XS momentum на окне фандинга (справка)',
      rets: simulateCore(
        series,
        dates.filter((t) => t >= FUNDING_FROM_MS),
        cfg,
        COST,
      ),
    },
    {
      name: 'TS momentum (per-asset trend)',
      rets: simulateTS(series, dates, COST),
    },
    {
      name: 'XS+TS combined (фильтр по знаку абс. momentum)',
      rets: simulateXsPlusTs(series, dates, cfg, COST),
    },
  ];

  console.log('='.repeat(100));
  console.log(
    `${'вариант'.padEnd(46)} ${'FULL: год%  Sharpe  maxDD'.padEnd(26)} OOS(${OOS_DAYS}д): год%  Sharpe  maxDD   вердикт`,
  );
  console.log('-'.repeat(100));

  const fmt = (m: Metrics) =>
    `${(m.annPct >= 0 ? '+' : '') + m.annPct.toFixed(1)}%`.padStart(7) +
    `  ${m.sharpe.toFixed(2).padStart(5)}  ${m.maxDdPct.toFixed(0).padStart(3)}%`;

  let baselineOosAnn = 0;
  for (const { name, rets } of candidates) {
    const filtered = equityFilterCore(rets, MA_DAYS, FLOOR);
    const { full, oos } = splitOos(filtered);
    const mFull = metrics(full);
    const mOos = metrics(oos);
    if (name.includes('оракул')) baselineOosAnn = mOos.annPct;
    const isRef = name.includes('оракул') || name.includes('справка');
    const beatsBaseline = mOos.annPct > baselineOosAnn;
    const pass = mOos.sharpe > 0.5 && (isRef || beatsBaseline);
    const verdict = isRef
      ? name.includes('оракул')
        ? '(бейзлайн)'
        : '(справка)'
      : pass
        ? '✅ обгоняет'
        : mOos.sharpe <= 0.5
          ? '❌ OOS Sharpe≤0.5'
          : '❌ хуже бейзлайна';
    console.log(
      `${name.padEnd(46)} ${fmt(mFull).padEnd(26)} ${fmt(mOos)}   ${verdict}`,
    );
  }
  console.log(
    '\nБейзлайн = crash-filtered XS momentum на ВАЛИДИРОВАННЫХ параметрах ' +
      '(lb21/rebal14/q0.33/MA30), тот же оракул, что в проде. ✅ значит кандидат ' +
      'обошёл его по годовой доходности OOS-периода И держит Sharpe>0.5 — это ' +
      'сигнал «стоит углублять», а НЕ основание для замены прод-стратегии: полный ' +
      'гейт (BT-1..BT-9 style + forward) обязателен перед любым переключением (HR-M1).',
  );

  // BT-4-style проверка устойчивости по фазе ребаланса: единственный прогон
  // выше (offset=0) — ОДНА фаза из REBAL_DAYS возможных, и именно на этом
  // споткнулась исходная XS momentum ("+27%/12%" оказались удачей одной фазы,
  // честная картина — медиана по всем фазам). Кандидат, хороший только на
  // offset=0, не прошёл проверку.
  console.log(`\n${'='.repeat(100)}`);
  console.log(
    `Устойчивость по фазе ребаланса (offset 0..${REBAL_DAYS - 1}, FULL период, без OOS-среза):`,
  );
  console.log('-'.repeat(100));
  for (const cand of [
    {
      name: 'TS momentum',
      run: (o: number) => simulateTS(series, dates, COST, o),
    },
    {
      name: 'XS+TS combined',
      run: (o: number) => simulateXsPlusTs(series, dates, cfg, COST, o),
    },
    {
      name: 'Risk-adj momentum',
      run: (o: number) =>
        simulateXsBy(
          series,
          dates,
          cfg,
          COST,
          (s, t) => {
            const m = momentumScore(s, t);
            const v = realizedVol(s.close, t, LOOKBACK);
            return m == null || v == null || v <= 0 ? null : m / v;
          },
          o,
        ),
    },
    {
      name: 'Low-vol anomaly',
      run: (o: number) =>
        simulateXsBy(
          series,
          dates,
          cfg,
          COST,
          (s, t) => {
            const v = realizedVol(s.close, t, 60);
            return v == null ? null : -v;
          },
          o,
        ),
    },
    {
      name: 'Short-term reversal',
      run: (o: number) =>
        simulateXsBy(
          series,
          dates,
          cfg,
          COST,
          (s, t) => {
            const cNow = s.close.get(t);
            const cPast = s.close.get(t - 7 * DAY);
            if (cNow == null || cPast == null || cPast <= 0) return null;
            return -(cNow / cPast - 1);
          },
          o,
        ),
    },
    {
      name: 'XS funding carry',
      run: (o: number) =>
        simulateFundingCarry(series, dates, fundingBySym, cfg, COST, o),
    },
  ]) {
    const perPhase = Array.from({ length: REBAL_DAYS }, (_, o) =>
      metrics(equityFilterCore(cand.run(o), MA_DAYS, FLOOR)),
    );
    const anns = perPhase.map((m) => m.annPct).sort((a, b) => a - b);
    const dds = perPhase.map((m) => m.maxDdPct).sort((a, b) => a - b);
    const median = (arr: number[]) => arr[Math.floor(arr.length / 2)];
    const positivePhases = anns.filter((a) => a > 0).length;
    console.log(
      `${cand.name.padEnd(20)} год%: мин ${anns[0].toFixed(1).padStart(6)}  медиана ${median(anns).toFixed(1).padStart(6)}  макс ${anns[anns.length - 1].toFixed(1).padStart(6)}  |  ` +
        `maxDD%: мин ${dds[0].toFixed(0).padStart(3)}  медиана ${median(dds).toFixed(0).padStart(3)}  макс ${dds[dds.length - 1].toFixed(0).padStart(3)}  |  ` +
        `фаз в плюсе: ${positivePhases}/${REBAL_DAYS}`,
    );
  }
  console.log(
    '\nСправка: у самой XS momentum на этом же universe по BT-4 медиана 16.9%/год, ' +
      'просадка по фазам 9–37% (см. docs/STRATEGY.md §7.1) — ориентир для сравнения.',
  );
}

void main();
