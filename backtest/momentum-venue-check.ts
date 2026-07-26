import axios from 'axios';
import {
  DAY,
  loadHistory,
  MEXC_SYMBOL,
  REF,
  UNIVERSE,
  type Series,
} from './momentum-detailed';

/**
 * BT-6 (`docs/STRATEGY_BACKTEST_GAPS_PLAN.md`) — расхождение источников данных.
 *
 * Валидация и parity построены на дневках Binance; прод считает сигнал по
 * дневкам MEXC futures. Цены «практически идентичны», но ранг — ПОРЯДКОВАЯ
 * статистика: символы у границы квантили могут поменяться местами, и корзина
 * прода разойдётся с той, что валидировали. Меряем, насколько.
 *
 * ГЕЙТ: пересечение корзин (Jaccard) ≥ ~85% в среднем.
 */

const MEXC = process.env.MEXC_FUTURES_BASE_URL ?? 'https://contract.mexc.com';
const DAYS = Number(process.env.BT_VENUE_DAYS ?? 120);

interface MexcKlineResponse {
  success: boolean;
  data?: { time?: number[]; close?: number[] };
}

/** Дневные закрытия MEXC futures: колоночный формат, time — в СЕКУНДАХ. */
async function fetchMexcDaily(
  mexcSymbol: string,
  fromMs: number,
  toMs: number,
): Promise<Map<number, number> | null> {
  const res = await axios.get(`${MEXC}/api/v1/contract/kline/${mexcSymbol}`, {
    params: {
      interval: 'Day1',
      start: Math.floor(fromMs / 1000),
      end: Math.floor(toMs / 1000),
    },
    timeout: 20_000,
    validateStatus: () => true,
  });
  if (res.status !== 200) return null;
  const body = res.data as MexcKlineResponse;
  if (!body.success || !body.data?.time || !body.data.close) return null;
  const out = new Map<number, number>();
  body.data.time.forEach((sec, i) => {
    const close = body.data?.close?.[i];
    if (close != null) out.set(sec * 1000, close);
  });
  return out;
}

function rankAt(
  closes: Map<string, Map<number, number>>,
  asOf: number,
  lookback: number,
): string[] {
  const scored: Array<{ sym: string; sig: number }> = [];
  for (const [sym, m] of closes) {
    const now = m.get(asOf);
    const past = m.get(asOf - lookback * DAY);
    if (now == null || past == null || past <= 0) continue;
    scored.push({ sym, sig: now / past - 1 });
  }
  scored.sort((a, b) => b.sig - a.sig);
  return scored.map((x) => x.sym);
}

function jaccard(a: string[], b: string[]): number {
  const sa = new Set(a);
  const sb = new Set(b);
  const inter = [...sa].filter((x) => sb.has(x)).length;
  const union = new Set([...a, ...b]).size;
  return union > 0 ? inter / union : 1;
}

async function main(): Promise<void> {
  const toMs = Math.floor(Date.now() / DAY) * DAY;
  const fromMs = toMs - (DAYS + REF.lookback + 5) * DAY;

  // Binance — из того же кэша, что и вся валидация (полное окно: короткое
  // загрузчик отбрасывает по порогу «мало истории», да и кэш уже прогрет).
  const { series } = await loadHistory();
  const binance = new Map<string, Map<number, number>>(
    series.map((s: Series) => [s.symbol, s.close]),
  );

  console.log(`\nЗагрузка дневок MEXC (${UNIVERSE.length} символов)…`);
  const mexc = new Map<string, Map<number, number>>();
  for (const symbol of UNIVERSE) {
    const mexcSymbol = MEXC_SYMBOL[symbol] ?? symbol.replace('USDT', '_USDT');
    const m = await fetchMexcDaily(mexcSymbol, fromMs, toMs);
    if (m == null || m.size < DAYS / 2) {
      console.log(`  ${symbol} (${mexcSymbol}): нет данных — пропуск`);
      continue;
    }
    mexc.set(symbol, m);
    await new Promise((r) => setTimeout(r, 120));
  }
  console.log(
    `Символов с обоих источников: ${[...mexc.keys()].filter((s) => binance.has(s)).length}`,
  );

  // Даты ребаланса: каждые rebalDays дней назад от последнего завершённого дня.
  const rebalDates: number[] = [];
  for (let d = toMs - DAY; d > toMs - DAYS * DAY; d -= REF.rebalDays * DAY) {
    rebalDates.push(d);
  }
  rebalDates.reverse();

  console.log('\n' + '='.repeat(84));
  console.log('BT-6: КОРЗИНЫ ПО ДАННЫМ MEXC vs BINANCE НА ДАТЫ РЕБАЛАНСА');
  console.log('='.repeat(84));
  console.log(
    `${'дата'.padEnd(12)} ${'N'.padStart(3)} ${'Jaccard лонги'.padStart(14)} ${'Jaccard шорты'.padStart(14)} ${'макс |Δранга|'.padStart(14)}`,
  );
  console.log('-'.repeat(84));

  const jl: number[] = [];
  const js: number[] = [];
  let maxRankDelta = 0;
  let borderSwaps = 0;

  for (const date of rebalDates) {
    const rb = rankAt(binance, date, REF.lookback);
    const rm = rankAt(mexc, date, REF.lookback);
    const common = rb.filter((s) => rm.includes(s));
    if (common.length < 6) continue;
    const kB = Math.max(1, Math.floor(rb.length * REF.quantile));
    const kM = Math.max(1, Math.floor(rm.length * REF.quantile));
    const longsB = rb.slice(0, kB);
    const shortsB = rb.slice(-kB);
    const longsM = rm.slice(0, kM);
    const shortsM = rm.slice(-kM);

    const jLong = jaccard(longsB, longsM);
    const jShort = jaccard(shortsB, shortsM);
    jl.push(jLong);
    js.push(jShort);

    let dmax = 0;
    for (const sym of common) {
      const d = Math.abs(rb.indexOf(sym) - rm.indexOf(sym));
      dmax = Math.max(dmax, d);
    }
    maxRankDelta = Math.max(maxRankDelta, dmax);
    // Граничная перестановка: символ попал в корзину по одному источнику и не попал по другому.
    borderSwaps +=
      longsB.filter((x) => !longsM.includes(x)).length +
      shortsB.filter((x) => !shortsM.includes(x)).length;

    console.log(
      `${new Date(date).toISOString().slice(0, 10).padEnd(12)} ${String(common.length).padStart(3)} ` +
        `${(jLong * 100).toFixed(0).padStart(13)}% ${(jShort * 100).toFixed(0).padStart(13)}% ${String(dmax).padStart(14)}`,
    );
  }

  const avg = (a: number[]): number =>
    a.length ? a.reduce((s, x) => s + x, 0) / a.length : 1;
  const avgAll = (avg(jl) + avg(js)) / 2;
  console.log('-'.repeat(84));
  console.log(
    `Среднее пересечение: лонги ${(avg(jl) * 100).toFixed(1)}%, шорты ${(avg(js) * 100).toFixed(1)}%, ` +
      `итого ${(avgAll * 100).toFixed(1)}%. Макс |Δ ранга| = ${maxRankDelta}, граничных перестановок ${borderSwaps}.`,
  );
  console.log(
    jl.length === 0
      ? 'ГЕЙТ BT-6: ⚠️ НЕ ПРОВЕРЕН — ни одной даты с данными обоих источников'
      : `ГЕЙТ BT-6 (пересечение ≥ 85%): ${avgAll >= 0.85 ? '✅ ПРОЙДЕН' : '❌ ПРОВАЛЕН'} (${jl.length} дат)`,
  );
  console.log('='.repeat(84));
}

void main();
