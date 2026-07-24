import axios from 'axios';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseBinanceKline,
  type KlineCandle,
} from '../src/market/market-stats.util';

/**
 * Оффлайн-загрузка исторических свечей для бэктеста.
 * Источник — публичный Binance /api/v3/klines: тот же формат массива, что и MEXC
 * (parseBinanceKline парсит оба), но с реальной глубиной истории и поддержкой
 * startTime. MEXC-эндпоинт отдаёт лишь ~500 последних свечей — для бэктеста мало.
 * Цены ликвидных USDT-пар на Binance/MEXC практически идентичны.
 * Свечи кэшируются на диск, чтобы повторные прогоны не били по API.
 */

const BASE_URL = process.env.BT_KLINES_BASE_URL ?? 'https://api.binance.com';
const CACHE_DIR = join(__dirname, '.cache');

export type McInterval = '1h' | '4h' | '1d';
const INTERVAL_MS: Record<McInterval, number> = {
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
  '1d': 24 * 60 * 60_000,
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchPage(
  symbol: string,
  interval: McInterval,
  startTime: number,
): Promise<unknown[][]> {
  const res = await axios.get(`${BASE_URL}/api/v3/klines`, {
    params: { symbol, interval, limit: 1000, startTime },
    timeout: 20_000,
    validateStatus: () => true,
  });
  if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
    const msg =
      res.data && typeof res.data === 'object' && 'msg' in res.data
        ? String((res.data as { msg: unknown }).msg)
        : `HTTP ${res.status}`;
    throw new Error(`klines ${symbol} ${interval}: ${msg}`);
  }
  return res.data as unknown[][];
}

/**
 * Тянет свечи [fromMs, toMs] постранично и парсит в KlineCandle тем же
 * parseBinanceKline, что использует прод — формат идентичен.
 */
export async function fetchHistory(
  symbol: string,
  interval: McInterval,
  fromMs: number,
  toMs: number,
): Promise<KlineCandle[]> {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
  const cacheFile = join(
    CACHE_DIR,
    `${symbol}-${interval}-${fromMs}-${toMs}.json`,
  );
  if (existsSync(cacheFile)) {
    return JSON.parse(readFileSync(cacheFile, 'utf8')) as KlineCandle[];
  }

  const step = INTERVAL_MS[interval];
  const out: KlineCandle[] = [];
  let cursor = fromMs;
  let guard = 0;
  while (cursor < toMs && guard < 200) {
    guard += 1;
    const page = await fetchPage(symbol, interval, cursor);
    if (page.length === 0) break;
    const parsed = page
      .map(parseBinanceKline)
      .filter((c): c is KlineCandle => c != null && c.openTime <= toMs);
    out.push(...parsed);
    const lastOpen = Number(page[page.length - 1][0]);
    if (!Number.isFinite(lastOpen) || lastOpen + step <= cursor) break;
    cursor = lastOpen + step;
    await sleep(250); // вежливость к rate-limit
  }

  // Дедуп по openTime (пагинация может дать перехлёст) + сортировка старые→новые.
  const byTime = new Map<number, KlineCandle>();
  for (const c of out) byTime.set(c.openTime, c);
  const candles = [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
  writeFileSync(cacheFile, JSON.stringify(candles));
  return candles;
}
