import axios from 'axios';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseBinanceKline,
  type KlineCandle,
} from '../src/market/market-stats.util';

/**
 * Оффлайн-загрузка исторических свечей для бэктеста.
 * Источник по умолчанию — публичный Binance /api/v3/klines: тот же формат
 * массива, что и у спота MEXC (parseBinanceKline парсит оба), но с реальной
 * глубиной истории и поддержкой startTime.
 * Цены ликвидных USDT-пар на Binance/MEXC практически идентичны.
 * Свечи кэшируются на диск, чтобы повторные прогоны не били по API.
 *
 * Исключение — символы из `MEXC_HISTORY_SYMBOL`: их Binance больше не отдаёт,
 * и история берётся с contract-API MEXC, где ими торгует прод.
 */

const BASE_URL = process.env.BT_KLINES_BASE_URL ?? 'https://api.binance.com';
const MEXC_BASE_URL =
  process.env.BT_MEXC_KLINES_BASE_URL ?? 'https://contract.mexc.com';
const CACHE_DIR = join(__dirname, '.cache');

export type McInterval = '1h' | '4h' | '1d';
const INTERVAL_MS: Record<McInterval, number> = {
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
  '1d': 24 * 60 * 60_000,
};

/**
 * Символы универсума, историю которых берём не с Binance, а с MEXC futures:
 * Binance их делистнул, и его `/klines` отдаёт ряд, обрывающийся на дате
 * делистинга. Ключ — имя в `UNIVERSE` (Binance-нотация), значение — тикер
 * contract-API.
 *
 * XMR снят с торгов на Binance 20.02.2024. Кэш обрывался на этой дате, символ
 * молча выпадал из ранга оракула за последние два с половиной года — и при
 * этом оставался в `MOM_UNIVERSE` прода. Так и вскрылось: в сверке форварда
 * 20.09.2026 XMR был «лишним» у бота на всех семи ребалансах окна.
 */
const MEXC_HISTORY_SYMBOL: Record<string, string> = { XMRUSDT: 'XMR_USDT' };

/**
 * Интервалы contract-API названы иначе, чем на Binance. Зеркало `INTERVAL_MAP`
 * из `src/mexc/mexc-futures.service.ts` — импортировать оттуда нельзя, это
 * Nest-сервис с DI, который бэктест-скрипту тянуть незачем.
 */
const MEXC_INTERVAL: Record<McInterval, string> = {
  '1h': 'Min60',
  '4h': 'Hour4',
  '1d': 'Day1',
};

/** Ответ contract-kline: колонки вместо строк, время в СЕКУНДАХ. */
interface MexcKlineColumns {
  time?: unknown[];
  open?: unknown[];
  high?: unknown[];
  low?: unknown[];
  close?: unknown[];
  vol?: unknown[];
}

/**
 * Метка источника в имени кэш-файла. У Binance её нет: иначе полтысячи уже
 * скачанных файлов пришлось бы качать заново. Читается и тестами, которые
 * ищут кэш по символу (`momentum-parity-real.spec.ts`).
 */
export function historySourceTag(symbol: string): string {
  return MEXC_HISTORY_SYMBOL[symbol] ? '.mexc' : '';
}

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

/** Страница contract-kline MEXC: до ~2000 баров за запрос, колонками. */
async function fetchMexcPage(
  symbol: string,
  interval: McInterval,
  fromMs: number,
  toMs: number,
): Promise<KlineCandle[]> {
  const res = await axios.get<{ message?: string; data?: MexcKlineColumns }>(
    `${MEXC_BASE_URL}/api/v1/contract/kline/${encodeURIComponent(symbol)}`,
    {
      params: {
        interval: MEXC_INTERVAL[interval],
        start: String(Math.floor(fromMs / 1000)),
        end: String(Math.floor(toMs / 1000)),
      },
      timeout: 20_000,
      validateStatus: () => true,
    },
  );
  const cols = res.data?.data;
  if (res.status < 200 || res.status >= 300 || !Array.isArray(cols?.time)) {
    const msg = res.data?.message ?? `HTTP ${res.status}`;
    throw new Error(`mexc klines ${symbol} ${interval}: ${msg}`);
  }
  const out: KlineCandle[] = [];
  for (let i = 0; i < cols.time.length; i += 1) {
    const open = Number(cols.open?.[i]);
    const high = Number(cols.high?.[i]);
    const low = Number(cols.low?.[i]);
    const close = Number(cols.close?.[i]);
    // Тот же фильтр, что у parseBinanceKline: бар с нечисловой ценой не
    // «нулевой день», а отсутствующий — иначе он молча уедет в ряд.
    if (!(close > 0) || ![open, high, low].every((x) => Number.isFinite(x))) {
      continue;
    }
    out.push({
      // contract API отдаёт время в СЕКУНДАХ — иначе lookback уедет на полвека.
      openTime: Number(cols.time[i]) * 1000,
      open,
      high,
      low,
      close,
      volume: Number(cols.vol?.[i]) || 0,
    });
  }
  return out;
}

/** Постраничный обход Binance: парсинг тем же parseBinanceKline, что у прода. */
async function fetchBinanceCandles(
  symbol: string,
  interval: McInterval,
  fromMs: number,
  toMs: number,
): Promise<KlineCandle[]> {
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
  return out;
}

/** То же для MEXC: курсор двигаем по последнему пришедшему бару. */
async function fetchMexcCandles(
  symbol: string,
  interval: McInterval,
  fromMs: number,
  toMs: number,
): Promise<KlineCandle[]> {
  const step = INTERVAL_MS[interval];
  const out: KlineCandle[] = [];
  let cursor = fromMs;
  let guard = 0;
  while (cursor < toMs && guard < 200) {
    guard += 1;
    const page = await fetchMexcPage(symbol, interval, cursor, toMs);
    if (page.length === 0) break;
    out.push(...page.filter((c) => c.openTime <= toMs));
    const lastOpen = page[page.length - 1].openTime;
    if (lastOpen + step <= cursor) break;
    cursor = lastOpen + step;
    await sleep(250); // вежливость к rate-limit
  }
  return out;
}

/**
 * Тянет свечи [fromMs, toMs] постранично из источника, закреплённого за
 * символом, и кэширует результат на диск. Метка источника входит в имя файла:
 * смена источника обязана дать новый кэш, иначе прогон молча пойдёт на старых
 * (оборванных) данных.
 */
export async function fetchHistory(
  symbol: string,
  interval: McInterval,
  fromMs: number,
  toMs: number,
): Promise<KlineCandle[]> {
  const mexcSymbol = MEXC_HISTORY_SYMBOL[symbol];
  return cachedCandles(
    `${symbol}${historySourceTag(symbol)}-${interval}-${fromMs}-${toMs}.json`,
    () =>
      mexcSymbol
        ? fetchMexcCandles(mexcSymbol, interval, fromMs, toMs)
        : fetchBinanceCandles(symbol, interval, fromMs, toMs),
  );
}

/** Кэш на диске вокруг загрузчика: дедуп по openTime (пагинация может дать перехлёст) + сортировка старые→новые. */
async function cachedCandles(
  fileName: string,
  load: () => Promise<KlineCandle[]>,
): Promise<KlineCandle[]> {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
  const cacheFile = join(CACHE_DIR, fileName);
  if (existsSync(cacheFile)) {
    return JSON.parse(readFileSync(cacheFile, 'utf8')) as KlineCandle[];
  }
  const byTime = new Map<number, KlineCandle>();
  for (const c of await load()) byTime.set(c.openTime, c);
  const candles = [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
  writeFileSync(cacheFile, JSON.stringify(candles));
  return candles;
}

/**
 * Свечи contract-API MEXC по тикеру ПРОДА (`FILECOIN_USDT`), с тем же кэшем.
 * Нужны там, где ряд должен совпасть с тем, что видел бот, до последнего знака
 * (бэкфилл лейн-кривых): Binance для этого не годится — «практически
 * идентичные» цены дают расхождение индекса в третьем-четвёртом знаке.
 */
export async function fetchMexcHistory(
  mexcSymbol: string,
  interval: McInterval,
  fromMs: number,
  toMs: number,
): Promise<KlineCandle[]> {
  return cachedCandles(
    `${mexcSymbol}.mexc-${interval}-${fromMs}-${toMs}.json`,
    () => fetchMexcCandles(mexcSymbol, interval, fromMs, toMs),
  );
}
