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
