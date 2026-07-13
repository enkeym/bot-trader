import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError } from 'axios';
import { createHmac } from 'crypto';
import type { LotSizeFilter } from './spot-roundtrip.util';

/** Конверт ответа Bybit V5. */
interface BybitEnvelope<T> {
  retCode: number;
  retMsg: string;
  result: T;
  time?: number;
}

/**
 * Подпись Bybit V5: HMAC_SHA256(secret, timestamp + apiKey + recvWindow + payload),
 * hex в нижнем регистре. payload — queryString для GET, сырое тело для POST.
 */
export function signBybit(
  secret: string,
  timestamp: number,
  apiKey: string,
  recvWindow: number,
  payload: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}${apiKey}${recvWindow}${payload}`)
    .digest('hex');
}

/** Стабильный queryString: значения как есть, разделитель &, без сортировки. */
export function toQueryString(params: Record<string, string | number>): string {
  return Object.keys(params)
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

/** Ошибка рассинхрона времени Bybit (timestamp вне recv_window). */
function isBybitTimeError(retCode: number): boolean {
  return retCode === 10002;
}

export type SpotMarketOrderResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; code?: number };

/** Ответ, эквивалентный GET /api/v3/ticker/24hr Binance (нормализован). */
export type SpotTicker24hrResult =
  | {
      ok: true;
      lastPrice: number;
      priceChangePercent: number;
      highPrice: number;
      lowPrice: number;
      volume: number;
    }
  | { ok: false; error: string };

interface BybitTickerRow {
  symbol?: string;
  lastPrice?: string;
  price24hPcnt?: string;
  highPrice24h?: string;
  lowPrice24h?: string;
  volume24h?: string;
  turnover24h?: string;
}

interface BybitWalletCoin {
  coin?: string;
  walletBalance?: string;
  free?: string;
  availableToWithdraw?: string;
  locked?: string;
  usdValue?: string;
}

interface BybitOrderRow {
  orderId?: string;
  orderStatus?: string;
  cumExecQty?: string;
  cumExecValue?: string;
  avgPrice?: string;
  cumExecFee?: string;
}

/**
 * Исход запроса филла:
 * - filled — ордер исполнен (есть количество и сумма);
 * - empty — биржа завершила ордер без исполнения (Cancelled/Rejected) — деньги не потрачены;
 * - unknown — подтверждение не получено: считать ордер НЕИЗВЕСТНЫМ, а не пустым.
 */
export type SpotOrderFillOutcome = 'filled' | 'empty' | 'unknown';

export interface SpotOrderFill {
  cumExecQty: string;
  cumExecValue: string;
  avgPrice: string;
  orderStatus: string;
  /** Суммарная комиссия ордера: для spot BUY — в base-монете, для SELL — в quote. */
  cumExecFee: string;
  outcome: SpotOrderFillOutcome;
}

/** Статусы Bybit, при которых ордер завершён без исполнения. */
const TERMINAL_EMPTY_STATUSES = new Set([
  'Cancelled',
  'Rejected',
  'Deactivated',
]);

@Injectable()
export class BybitSpotService {
  private readonly log = new Logger(BybitSpotService.name);

  /** Смещение serverTime − Date.now() из GET /v5/market/time (важно для WSL/несинхронных часов). */
  private serverTimeOffsetMs = 0;

  private lastServerSyncAt = 0;

  private syncPromise: Promise<void> | null = null;

  constructor(private readonly config: ConfigService) {}

  private getBaseUrl(): string {
    return (
      this.config.get<string>('bybit.spotBaseUrl') ?? 'https://api.bybit.com'
    );
  }

  private getCredentials(): { key: string; secret: string } | null {
    const key = this.config.get<string>('bybit.apiKey');
    const secret = this.config.get<string>('bybit.apiSecret');
    if (!key?.trim() || !secret?.trim()) return null;
    return { key: key.trim(), secret: secret.trim() };
  }

  /** Есть ли ключи для подписанных запросов Spot. */
  spotExecutionAllowed(): boolean {
    return this.getCredentials() != null;
  }

  private recvWindow(): number {
    return this.config.get<number>('bybit.recvWindowMs') ?? 5_000;
  }

  /** Timestamp для подписи: по часам Bybit, не только по локальным. */
  private signedTimestamp(): number {
    return Date.now() + this.serverTimeOffsetMs;
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  /** Синхронизация с GET /v5/market/time; кэш ~1 мин, при ошибке 10002 — принудительно. */
  private async ensureServerTime(force = false): Promise<void> {
    const now = Date.now();
    if (
      !force &&
      now - this.lastServerSyncAt < 60_000 &&
      this.lastServerSyncAt > 0
    ) {
      return;
    }
    if (this.syncPromise) {
      await this.syncPromise;
      return;
    }
    this.syncPromise = (async () => {
      const base = this.getBaseUrl().replace(/\/$/, '');
      try {
        const res = await axios.get(`${base}/v5/market/time`, {
          timeout: 10_000,
          validateStatus: () => true,
        });
        if (res.status >= 200 && res.status < 300) {
          const data = res.data as BybitEnvelope<{
            timeSecond?: string;
            timeNano?: string;
          }>;
          // Верхнеуровневое `time` (мс) точнее для смещения.
          const ms =
            typeof data.time === 'number'
              ? data.time
              : data.result?.timeSecond != null
                ? Number(data.result.timeSecond) * 1000
                : NaN;
          if (Number.isFinite(ms)) {
            this.serverTimeOffsetMs = ms - Date.now();
            this.lastServerSyncAt = Date.now();
            return;
          }
        }
        this.log.warn(
          `GET /v5/market/time неожиданный ответ: HTTP ${res.status}`,
        );
      } catch (e) {
        this.log.warn(
          `GET /v5/market/time: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    })();
    try {
      await this.syncPromise;
    } finally {
      this.syncPromise = null;
    }
  }

  /** Заголовки для подписанного запроса. payload — queryString (GET) или тело (POST). */
  private signedHeaders(
    cred: { key: string; secret: string },
    payload: string,
  ): Record<string, string> {
    const timestamp = this.signedTimestamp();
    const recvWindow = this.recvWindow();
    const sign = signBybit(
      cred.secret,
      timestamp,
      cred.key,
      recvWindow,
      payload,
    );
    return {
      'X-BAPI-API-KEY': cred.key,
      'X-BAPI-TIMESTAMP': String(timestamp),
      'X-BAPI-RECV-WINDOW': String(recvWindow),
      'X-BAPI-SIGN': sign,
      'Content-Type': 'application/json',
    };
  }

  /**
   * Рыночный ордер Spot (Bybit V5 `category=spot`).
   * BUY — по quoteOrderQty (USDT, marketUnit=quoteCoin).
   * SELL — по quantity (базовый актив, marketUnit=baseCoin).
   * Ответ create содержит только orderId → добираем филл через историю ордеров.
   */
  async placeMarketOrder(params: {
    symbol: string;
    side: 'BUY' | 'SELL';
    quoteOrderQty?: number;
    quantity?: number;
  }): Promise<SpotMarketOrderResult> {
    const cred = this.getCredentials();
    if (!cred) {
      return { ok: false, error: 'Нет BYBIT_API_KEY / BYBIT_API_SECRET' };
    }

    const body: Record<string, string> = {
      category: 'spot',
      symbol: params.symbol,
      orderType: 'Market',
    };
    if (params.side === 'BUY') {
      if (params.quoteOrderQty == null || params.quoteOrderQty <= 0) {
        return { ok: false, error: 'BUY требует quoteOrderQty > 0' };
      }
      body.side = 'Buy';
      body.marketUnit = 'quoteCoin';
      body.qty = Number(params.quoteOrderQty.toFixed(8)).toString();
    } else {
      if (params.quantity == null || params.quantity <= 0) {
        return { ok: false, error: 'SELL требует quantity > 0' };
      }
      body.side = 'Sell';
      body.marketUnit = 'baseCoin';
      body.qty = Number(params.quantity.toFixed(8)).toString();
    }

    await this.ensureServerTime();
    const base = this.getBaseUrl().replace(/\/$/, '');

    const doPost = async () => {
      const raw = JSON.stringify(body);
      return axios.post(`${base}/v5/order/create`, raw, {
        headers: this.signedHeaders(cred, raw),
        timeout: 30_000,
        validateStatus: () => true,
      });
    };

    try {
      let res = await doPost();
      let env = res.data as BybitEnvelope<{ orderId?: string }>;
      if (res.status < 200 || res.status >= 300 || env?.retCode !== 0) {
        if (isBybitTimeError(env?.retCode)) {
          this.lastServerSyncAt = 0;
          await this.ensureServerTime(true);
          res = await doPost();
          env = res.data as BybitEnvelope<{ orderId?: string }>;
        }
      }
      if (res.status >= 200 && res.status < 300 && env?.retCode === 0) {
        const orderId = env.result?.orderId;
        if (!orderId) {
          return { ok: false, error: 'Bybit не вернул orderId' };
        }
        const fill = await this.fetchOrderFill(cred, params.symbol, orderId);
        return {
          ok: true,
          data: {
            orderId,
            // Нормализация под parseSpotExchangeFill (Binance-поля).
            executedQty: fill.cumExecQty,
            cummulativeQuoteQty: fill.cumExecValue,
            avgPrice: fill.avgPrice,
            status: fill.orderStatus,
            cumExecFee: fill.cumExecFee,
            fillOutcome: fill.outcome,
          },
        };
      }
      return {
        ok: false,
        error: env?.retMsg ?? `HTTP ${res.status}`,
        code: env?.retCode,
      };
    } catch (e) {
      const err = e as AxiosError<BybitEnvelope<unknown>>;
      const data = err.response?.data;
      return {
        ok: false,
        error: data?.retMsg ?? err.message ?? 'Unknown error',
        code: data?.retCode,
      };
    }
  }

  /**
   * Добор деталей исполнения market-ордера: создание асинхронно, поэтому
   * поллим историю (и realtime как фолбэк), пока не увидим cumExecQty > 0.
   * Если так и не дождались — возвращаем нули с orderId (позиция не теряется:
   * вызывающий фиксирует ордер и может добрать филл на следующем тике).
   */
  private async fetchOrderFill(
    cred: { key: string; secret: string },
    symbol: string,
    orderId: string,
  ): Promise<SpotOrderFill> {
    const base = this.getBaseUrl().replace(/\/$/, '');
    const attempts = 10;
    for (let i = 0; i < attempts; i++) {
      for (const path of ['/v5/order/realtime', '/v5/order/history']) {
        const row = await this.queryOrder(cred, base, path, symbol, orderId);
        if (!row) continue;
        if (Number(row.cumExecQty ?? '0') > 0) {
          return {
            cumExecQty: row.cumExecQty ?? '0',
            cumExecValue: row.cumExecValue ?? '0',
            avgPrice: row.avgPrice ?? '',
            orderStatus: row.orderStatus ?? '',
            cumExecFee: row.cumExecFee ?? '0',
            outcome: 'filled',
          };
        }
        // Ордер завершён без исполнения — деньги не списаны, это не «нули по таймауту».
        if (TERMINAL_EMPTY_STATUSES.has(row.orderStatus ?? '')) {
          return {
            cumExecQty: '0',
            cumExecValue: '0',
            avgPrice: '',
            orderStatus: row.orderStatus ?? '',
            cumExecFee: '0',
            outcome: 'empty',
          };
        }
      }
      // Экспоненциальный backoff: суммарно ≈ 15 с ожидания филла.
      await this.sleep(Math.min(2_000, Math.round(300 * 1.35 ** i)));
    }
    this.log.warn(
      `Филл ордера ${orderId} (${symbol}) не подтверждён за ${attempts} попыток — outcome=unknown`,
    );
    return {
      cumExecQty: '0',
      cumExecValue: '0',
      avgPrice: '',
      orderStatus: '',
      cumExecFee: '0',
      outcome: 'unknown',
    };
  }

  /**
   * Публичная досверка филла по orderId — для reconciliation на следующих тиках,
   * когда placeMarketOrder вернул fillOutcome=unknown.
   */
  async getOrderFill(
    symbol: string,
    orderId: string,
  ): Promise<{ ok: false; error: string } | ({ ok: true } & SpotOrderFill)> {
    const cred = this.getCredentials();
    if (!cred) {
      return { ok: false, error: 'Нет BYBIT_API_KEY / BYBIT_API_SECRET' };
    }
    const fill = await this.fetchOrderFill(cred, symbol, orderId);
    return { ok: true, ...fill };
  }

  private async queryOrder(
    cred: { key: string; secret: string },
    base: string,
    path: string,
    symbol: string,
    orderId: string,
  ): Promise<BybitOrderRow | null> {
    const query = toQueryString({ category: 'spot', symbol, orderId });
    try {
      await this.ensureServerTime();
      const res = await axios.get(`${base}${path}?${query}`, {
        headers: this.signedHeaders(cred, query),
        timeout: 15_000,
        validateStatus: () => true,
      });
      if (res.status >= 200 && res.status < 300) {
        const env = res.data as BybitEnvelope<{ list?: BybitOrderRow[] }>;
        if (env.retCode === 0) {
          return (
            env.result?.list?.find((o) => o.orderId === orderId) ??
            env.result?.list?.[0] ??
            null
          );
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Балансы UNIFIED-аккаунта, нормализованы под Binance ({asset, free, locked}). */
  async getAccountBalances(): Promise<
    | {
        ok: true;
        balances: Array<{ asset: string; free: string; locked: string }>;
      }
    | { ok: false; error: string }
  > {
    const cred = this.getCredentials();
    if (!cred) {
      return { ok: false, error: 'Нет BYBIT_API_KEY / BYBIT_API_SECRET' };
    }
    const wallet = await this.fetchWallet(cred);
    if (!wallet.ok) return { ok: false, error: wallet.error };

    const balances = wallet.coins.map((c) => {
      const walletBalance = parseFloat(c.walletBalance ?? '0');
      const avail = c.availableToWithdraw?.trim()
        ? parseFloat(c.availableToWithdraw)
        : c.free?.trim()
          ? parseFloat(c.free)
          : walletBalance;
      const free = Number.isFinite(avail) ? avail : 0;
      const locked = Math.max(0, walletBalance - free);
      return {
        asset: c.coin ?? '',
        free: String(free),
        locked: String(locked),
      };
    });
    return { ok: true, balances };
  }

  /** Общий запрос кошелька UNIFIED: список монет и totalEquity (USD). */
  private async fetchWallet(cred: {
    key: string;
    secret: string;
  }): Promise<
    | { ok: true; coins: BybitWalletCoin[]; totalEquity: number }
    | { ok: false; error: string }
  > {
    const base = this.getBaseUrl().replace(/\/$/, '');
    const query = toQueryString({ accountType: 'UNIFIED' });
    try {
      await this.ensureServerTime();
      let res = await axios.get(`${base}/v5/account/wallet-balance?${query}`, {
        headers: this.signedHeaders(cred, query),
        timeout: 30_000,
        validateStatus: () => true,
      });
      let env = res.data as BybitEnvelope<{
        list?: Array<{ totalEquity?: string; coin?: BybitWalletCoin[] }>;
      }>;
      if (isBybitTimeError(env?.retCode)) {
        this.lastServerSyncAt = 0;
        await this.ensureServerTime(true);
        res = await axios.get(`${base}/v5/account/wallet-balance?${query}`, {
          headers: this.signedHeaders(cred, query),
          timeout: 30_000,
          validateStatus: () => true,
        });
        env = res.data as BybitEnvelope<{
          list?: Array<{ totalEquity?: string; coin?: BybitWalletCoin[] }>;
        }>;
      }
      if (res.status < 200 || res.status >= 300 || env?.retCode !== 0) {
        return { ok: false, error: env?.retMsg ?? `HTTP ${res.status}` };
      }
      const acc = env.result?.list?.[0];
      return {
        ok: true,
        coins: acc?.coin ?? [],
        totalEquity: parseFloat(acc?.totalEquity ?? 'NaN'),
      };
    } catch (e) {
      const err = e as AxiosError<BybitEnvelope<unknown>>;
      return {
        ok: false,
        error: err.response?.data?.retMsg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /** Все цены Spot одним запросом (GET /v5/market/tickers?category=spot). */
  async getAllTickerPrices(): Promise<
    { ok: true; prices: Map<string, number> } | { ok: false; error: string }
  > {
    const rows = await this.fetchTickers();
    if (!rows.ok) return { ok: false, error: rows.error };
    const prices = new Map<string, number>();
    for (const r of rows.list) {
      const n = r.lastPrice != null ? parseFloat(r.lastPrice) : NaN;
      if (r.symbol && Number.isFinite(n) && n > 0) prices.set(r.symbol, n);
    }
    return { ok: true, prices };
  }

  /**
   * Юниверс спота для сканера: все *USDT-пары с оборотом за 24ч (turnover24h —
   * quote-объём). Совместимо с контрактом BinanceSpotService.getUsdtSpotUniverse.
   */
  async getUsdtSpotUniverse(): Promise<
    | { ok: true; tickers: Array<{ symbol: string; quoteVolume: number }> }
    | { ok: false; error: string }
  > {
    const rows = await this.fetchTickers();
    if (!rows.ok) return { ok: false, error: rows.error };
    const tickers = rows.list
      .filter((r): r is BybitTickerRow & { symbol: string } =>
        Boolean(r.symbol?.endsWith('USDT')),
      )
      .map((r) => ({
        symbol: r.symbol,
        quoteVolume: r.turnover24h != null ? parseFloat(r.turnover24h) : NaN,
      }))
      .filter((t) => Number.isFinite(t.quoteVolume) && t.quoteVolume > 0);
    return { ok: true, tickers };
  }

  /**
   * Эквити всего аккаунта в USDT — база для статистики банка. Bybit UNIFIED
   * отдаёт готовый totalEquity (USD ≈ USDT); фолбэк — сумма usdValue монет.
   */
  async getSpotEquityUsdt(): Promise<
    { ok: true; equityUsdt: number } | { ok: false; error: string }
  > {
    const cred = this.getCredentials();
    if (!cred) {
      return { ok: false, error: 'Нет BYBIT_API_KEY / BYBIT_API_SECRET' };
    }
    const wallet = await this.fetchWallet(cred);
    if (!wallet.ok) return { ok: false, error: wallet.error };

    if (Number.isFinite(wallet.totalEquity) && wallet.totalEquity >= 0) {
      return { ok: true, equityUsdt: Number(wallet.totalEquity.toFixed(8)) };
    }
    let equity = 0;
    for (const c of wallet.coins) {
      const usd = parseFloat(c.usdValue ?? 'NaN');
      if (Number.isFinite(usd)) equity += usd;
    }
    return { ok: true, equityUsdt: Number(equity.toFixed(8)) };
  }

  /** Публичный тикер (без ключей). */
  async getTickerPrice(
    symbol: string,
  ): Promise<{ ok: true; price: number } | { ok: false; error: string }> {
    const sym = symbol.trim().toUpperCase();
    const rows = await this.fetchTickers(sym);
    if (!rows.ok) return { ok: false, error: rows.error };
    const row = rows.list.find((r) => r.symbol === sym) ?? rows.list[0];
    const n = row?.lastPrice != null ? parseFloat(row.lastPrice) : NaN;
    if (Number.isFinite(n) && n > 0) return { ok: true, price: n };
    return { ok: false, error: `Нет цены для ${sym}` };
  }

  /** Публичная сводка 24h по символу (нормализована под Binance ticker/24hr). */
  async getTicker24hr(symbol: string): Promise<SpotTicker24hrResult> {
    const sym = symbol.trim().toUpperCase();
    const rows = await this.fetchTickers(sym);
    if (!rows.ok) return { ok: false, error: rows.error };
    const d = rows.list.find((r) => r.symbol === sym) ?? rows.list[0];
    if (!d) return { ok: false, error: `Нет тикера для ${sym}` };
    const lastPrice = d.lastPrice != null ? parseFloat(d.lastPrice) : NaN;
    // Bybit price24hPcnt — доля (0.05 = 5%); приводим к процентам Binance.
    const priceChangePercent =
      d.price24hPcnt != null ? parseFloat(d.price24hPcnt) * 100 : NaN;
    const highPrice = d.highPrice24h != null ? parseFloat(d.highPrice24h) : NaN;
    const lowPrice = d.lowPrice24h != null ? parseFloat(d.lowPrice24h) : NaN;
    const volume = d.volume24h != null ? parseFloat(d.volume24h) : NaN;
    if (
      Number.isFinite(lastPrice) &&
      lastPrice > 0 &&
      Number.isFinite(priceChangePercent) &&
      Number.isFinite(highPrice) &&
      Number.isFinite(lowPrice) &&
      Number.isFinite(volume)
    ) {
      return {
        ok: true,
        lastPrice,
        priceChangePercent,
        highPrice,
        lowPrice,
        volume,
      };
    }
    return { ok: false, error: `Неполный тикер для ${sym}` };
  }

  private async fetchTickers(
    symbol?: string,
  ): Promise<
    { ok: true; list: BybitTickerRow[] } | { ok: false; error: string }
  > {
    const base = this.getBaseUrl().replace(/\/$/, '');
    try {
      const res = await axios.get(`${base}/v5/market/tickers`, {
        params: symbol ? { category: 'spot', symbol } : { category: 'spot' },
        timeout: 20_000,
        validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300) {
        const env = res.data as BybitEnvelope<unknown>;
        return { ok: false, error: env?.retMsg ?? `HTTP ${res.status}` };
      }
      const env = res.data as BybitEnvelope<{ list?: BybitTickerRow[] }>;
      if (env.retCode !== 0) {
        return { ok: false, error: env.retMsg ?? 'tickers retCode != 0' };
      }
      return { ok: true, list: env.result?.list ?? [] };
    } catch (e) {
      const err = e as AxiosError<BybitEnvelope<unknown>>;
      return {
        ok: false,
        error: err.response?.data?.retMsg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /** Лот-фильтр символа (GET /v5/market/instruments-info?category=spot). */
  async getLotSizeFilter(symbol: string): Promise<
    | {
        ok: true;
        lot: LotSizeFilter;
        minNotionalQuote: number;
        baseAsset: string;
        quoteAsset: string;
      }
    | { ok: false; error: string }
  > {
    const base = this.getBaseUrl().replace(/\/$/, '');
    const sym = symbol.trim().toUpperCase();
    const defaultMinNotional = 5;
    try {
      const res = await axios.get(`${base}/v5/market/instruments-info`, {
        params: { category: 'spot', symbol: sym },
        timeout: 15_000,
        validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300) {
        const env = res.data as BybitEnvelope<unknown>;
        return { ok: false, error: env?.retMsg ?? `HTTP ${res.status}` };
      }
      const env = res.data as BybitEnvelope<{
        list?: Array<{
          symbol?: string;
          baseCoin?: string;
          quoteCoin?: string;
          lotSizeFilter?: {
            basePrecision?: string;
            minOrderQty?: string;
            minOrderAmt?: string;
          };
        }>;
      }>;
      if (env.retCode !== 0) {
        return { ok: false, error: env.retMsg ?? 'instruments retCode != 0' };
      }
      const s = env.result?.list?.find((x) => x.symbol === sym);
      if (!s) {
        return {
          ok: false,
          error: `Символ ${sym} не найден в instruments-info`,
        };
      }
      const minQty =
        s.lotSizeFilter?.minOrderQty != null
          ? parseFloat(s.lotSizeFilter.minOrderQty)
          : NaN;
      const stepSize =
        s.lotSizeFilter?.basePrecision != null
          ? parseFloat(s.lotSizeFilter.basePrecision)
          : NaN;
      if (
        !Number.isFinite(minQty) ||
        !Number.isFinite(stepSize) ||
        minQty <= 0 ||
        stepSize <= 0
      ) {
        return {
          ok: false,
          error: `lotSizeFilter не найден или невалиден для ${sym}`,
        };
      }
      const rawN =
        s.lotSizeFilter?.minOrderAmt != null
          ? parseFloat(s.lotSizeFilter.minOrderAmt)
          : NaN;
      const quoteAsset = (s.quoteCoin ?? 'USDT').trim();
      const baseAsset = (s.baseCoin ?? '').trim();
      const minNotionalQuote =
        Number.isFinite(rawN) && rawN > 0 ? rawN : defaultMinNotional;
      if (!baseAsset) {
        return { ok: false, error: `baseCoin не задан для ${sym}` };
      }
      return {
        ok: true,
        lot: { minQty, stepSize },
        minNotionalQuote,
        baseAsset,
        quoteAsset,
      };
    } catch (e) {
      const err = e as AxiosError<BybitEnvelope<unknown>>;
      return {
        ok: false,
        error: err.response?.data?.retMsg ?? err.message ?? 'Unknown error',
      };
    }
  }
}
