import axios from 'axios';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * История ставок фандинга (Binance fapi) с диском-кэшем. Вынесено из
 * `funding.ts` (исследование funding-arb), потому что тем же рядом пользуется
 * BT-1 — оценка фандинг-издержек momentum-портфеля.
 *
 * Почему Binance, а не MEXC: MEXC contract API отдаёт историю фандинга
 * мелкими страницами и без глубокой ретроспективы. Ставки ликвидных перпов на
 * площадках близки; расхождение проверяется отдельно (`printVenueFundingDiff`).
 */

const CACHE_DIR = join(__dirname, '.cache');
const FAPI = 'https://fapi.binance.com';
const MEXC = process.env.MEXC_FUTURES_BASE_URL ?? 'https://contract.mexc.com';

export interface Funding {
  /** Момент списания фандинга (мс). */
  t: number;
  /** Ставка за период (доля нотионала). rate>0 — лонг платит шорту. */
  rate: number;
}

/**
 * Тянет все ставки в [fromMs, toMs]. `null` — данных нет (символ без перпа или
 * сеть недоступна): вызывающий сам решает, пропускать символ или падать.
 */
export async function fetchFunding(
  symbol: string,
  fromMs: number,
  toMs: number,
): Promise<Funding[] | null> {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
  const cacheFile = join(CACHE_DIR, `funding-${symbol}-${fromMs}-${toMs}.json`);
  if (existsSync(cacheFile))
    return JSON.parse(readFileSync(cacheFile, 'utf8')) as Funding[];

  const out: Funding[] = [];
  let cursor = fromMs;
  let guard = 0;
  try {
    while (cursor < toMs && guard < 60) {
      guard += 1;
      const res = await axios.get(`${FAPI}/fapi/v1/fundingRate`, {
        params: { symbol, startTime: cursor, limit: 1000 },
        timeout: 20_000,
        validateStatus: () => true,
      });
      if (res.status !== 200 || !Array.isArray(res.data)) return null;
      const page = res.data as Array<{
        fundingTime: number;
        fundingRate: string;
      }>;
      if (page.length === 0) break;
      for (const r of page) {
        if (r.fundingTime <= toMs)
          out.push({ t: r.fundingTime, rate: Number(r.fundingRate) });
      }
      const last = page[page.length - 1].fundingTime;
      if (last <= cursor) break;
      cursor = last + 1;
      await new Promise((r) => setTimeout(r, 200));
    }
  } catch {
    return null;
  }
  if (out.length === 0) return null;
  const byT = new Map<number, Funding>();
  for (const f of out) byT.set(f.t, f);
  const sorted = [...byT.values()].sort((a, b) => a.t - b.t);
  writeFileSync(cacheFile, JSON.stringify(sorted));
  return sorted;
}

/** Текущая ставка фандинга MEXC — для разовой сверки прокси Binance с биржей. */
export async function fetchMexcFundingRate(
  mexcSymbol: string,
): Promise<number | null> {
  try {
    const res = await axios.get(
      `${MEXC}/api/v1/contract/funding_rate/${mexcSymbol}`,
      {
        timeout: 15_000,
        validateStatus: () => true,
      },
    );
    if (res.status !== 200) return null;
    const body = res.data as {
      success?: boolean;
      data?: { fundingRate?: number };
    };
    if (!body?.success || body.data?.fundingRate == null) return null;
    return Number(body.data.fundingRate);
  } catch {
    return null;
  }
}

/** Текущая ставка фандинга Binance — вторая половина той же сверки. */
export async function fetchBinanceFundingRate(
  symbol: string,
): Promise<number | null> {
  try {
    const res = await axios.get(`${FAPI}/fapi/v1/premiumIndex`, {
      params: { symbol },
      timeout: 15_000,
      validateStatus: () => true,
    });
    if (res.status !== 200) return null;
    const rate = (res.data as { lastFundingRate?: string })?.lastFundingRate;
    return rate == null ? null : Number(rate);
  } catch {
    return null;
  }
}
