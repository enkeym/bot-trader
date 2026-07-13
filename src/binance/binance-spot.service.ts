import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError } from 'axios';
import { createHmac } from 'crypto';
import type { LotSizeFilter } from './spot-roundtrip.util';

function signQuery(secret: string, queryWithoutSig: string): string {
  return createHmac('sha256', secret).update(queryWithoutSig).digest('hex');
}

/** Параметры для подписи: ключи в алфавитном порядке, как ожидает Binance Spot API. */
function buildSignedQueryString(
  params: Record<string, string | number>,
  secret: string,
): string {
  const keys = Object.keys(params).sort();
  const queryWithoutSig = keys.map((k) => `${k}=${params[k]}`).join('&');
  const signature = signQuery(secret, queryWithoutSig);
  return `${queryWithoutSig}&signature=${signature}`;
}

function isRecvWindowOrTimeError(
  data: {
    code?: number;
    msg?: string;
  } | null,
): boolean {
  if (!data) return false;
  if (data.code === -1021) return true;
  const m = data.msg ?? '';
  return m.includes('recvWindow') || m.includes('Timestamp for this request');
}

export type SpotMarketOrderResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; code?: number };

/** Ответ GET /api/v3/ticker/24hr (публичный). */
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

@Injectable()
export class BinanceSpotService {
  private readonly log = new Logger(BinanceSpotService.name);

  /** Смещение serverTime − Date.now() из GET /api/v3/time (важно для WSL/несинхронных часов). */
  private serverTimeOffsetMs = 0;

  private lastServerSyncAt = 0;

  private syncPromise: Promise<void> | null = null;

  constructor(private readonly config: ConfigService) {}

  private getBaseUrl(): string {
    return (
      this.config.get<string>('binance.spotBaseUrl') ??
      'https://api.binance.com'
    );
  }

  private getCredentials(): { key: string; secret: string } | null {
    const key = this.config.get<string>('binance.apiKey');
    const secret = this.config.get<string>('binance.apiSecret');
    if (!key?.trim() || !secret?.trim()) return null;
    return { key: key.trim(), secret: secret.trim() };
  }

  /** Есть ли ключи для подписанных запросов Spot. */
  spotExecutionAllowed(): boolean {
    return this.getCredentials() != null;
  }

  private recvWindow(): number {
    return this.config.get<number>('binance.recvWindowMs') ?? 60_000;
  }

  /** Timestamp для подписи: по часам Binance, не только по локальным. */
  private signedTimestamp(): number {
    return Date.now() + this.serverTimeOffsetMs;
  }

  /** Синхронизация с GET /api/v3/time; кэш ~1 мин, при ошибке -1021 — принудительно. */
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
        const res = await axios.get(`${base}/api/v3/time`, {
          timeout: 10_000,
          validateStatus: () => true,
        });
        if (res.status >= 200 && res.status < 300) {
          const serverTime = (res.data as { serverTime?: number }).serverTime;
          if (typeof serverTime === 'number') {
            this.serverTimeOffsetMs = serverTime - Date.now();
            this.lastServerSyncAt = Date.now();
            return;
          }
        }
        this.log.warn(`GET /api/v3/time неожиданный ответ: HTTP ${res.status}`);
      } catch (e) {
        this.log.warn(
          `GET /api/v3/time: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    })();
    try {
      await this.syncPromise;
    } finally {
      this.syncPromise = null;
    }
  }

  /**
   * Рыночный ордер Spot.
   * BUY — через quoteOrderQty (USDT для пары *USDT).
   * SELL — через quantity (базовый актив).
   */
  async placeMarketOrder(params: {
    symbol: string;
    side: 'BUY' | 'SELL';
    quoteOrderQty?: number;
    quantity?: number;
  }): Promise<SpotMarketOrderResult> {
    const cred = this.getCredentials();
    if (!cred) {
      return { ok: false, error: 'Нет BINANCE_API_KEY / BINANCE_API_SECRET' };
    }

    if (params.side === 'BUY') {
      if (params.quoteOrderQty == null || params.quoteOrderQty <= 0) {
        return { ok: false, error: 'BUY требует quoteOrderQty > 0' };
      }
    } else {
      if (params.quantity == null || params.quantity <= 0) {
        return { ok: false, error: 'SELL требует quantity > 0' };
      }
    }

    await this.ensureServerTime();
    const timestamp = this.signedTimestamp();
    const baseParams: Record<string, string | number> = {
      symbol: params.symbol,
      side: params.side,
      type: 'MARKET',
      timestamp,
      recvWindow: this.recvWindow(),
    };

    if (params.side === 'BUY') {
      baseParams.quoteOrderQty = Number(
        (params.quoteOrderQty as number).toFixed(8),
      );
    } else {
      baseParams.quantity = Number((params.quantity as number).toFixed(8));
    }

    const doPost = async () => {
      const queryString = buildSignedQueryString(baseParams, cred.secret);
      const url = `${this.getBaseUrl().replace(/\/$/, '')}/api/v3/order`;
      return axios.post(`${url}?${queryString}`, null, {
        headers: { 'X-MBX-APIKEY': cred.key },
        timeout: 30_000,
        validateStatus: () => true,
      });
    };

    try {
      let res = await doPost();
      if (
        res.status >= 400 &&
        isRecvWindowOrTimeError(res.data as { code?: number; msg?: string })
      ) {
        this.lastServerSyncAt = 0;
        await this.ensureServerTime(true);
        baseParams.timestamp = this.signedTimestamp();
        res = await doPost();
      }
      if (res.status >= 200 && res.status < 300) {
        return { ok: true, data: res.data as Record<string, unknown> };
      }
      const data = res.data as { code?: number; msg?: string };
      return {
        ok: false,
        error: data?.msg ?? `HTTP ${res.status}`,
        code: data?.code,
      };
    } catch (e) {
      const err = e as AxiosError<{ code?: number; msg?: string }>;
      const data = err.response?.data;
      return {
        ok: false,
        error: data?.msg ?? err.message ?? 'Unknown error',
        code: data?.code,
      };
    }
  }

  /** Балансы Spot-аккаунта (GET /api/v3/account). */
  async getAccountBalances(): Promise<
    | {
        ok: true;
        balances: Array<{ asset: string; free: string; locked: string }>;
      }
    | { ok: false; error: string }
  > {
    const cred = this.getCredentials();
    if (!cred) {
      return { ok: false, error: 'Нет BINANCE_API_KEY / BINANCE_API_SECRET' };
    }

    const base = this.getBaseUrl().replace(/\/$/, '');
    const params: Record<string, string | number> = {
      recvWindow: this.recvWindow(),
      timestamp: this.signedTimestamp(),
    };

    const fetchOnce = async () => {
      await this.ensureServerTime();
      params.timestamp = this.signedTimestamp();
      const queryString = buildSignedQueryString(params, cred.secret);
      return axios.get(`${base}/api/v3/account?${queryString}`, {
        headers: { 'X-MBX-APIKEY': cred.key },
        timeout: 30_000,
        validateStatus: () => true,
      });
    };

    try {
      let res = await fetchOnce();
      if (
        res.status >= 400 &&
        isRecvWindowOrTimeError(res.data as { code?: number; msg?: string })
      ) {
        this.lastServerSyncAt = 0;
        await this.ensureServerTime(true);
        res = await fetchOnce();
      }
      if (res.status >= 200 && res.status < 300) {
        const data = res.data as {
          balances?: Array<{ asset: string; free: string; locked: string }>;
        };
        return { ok: true, balances: data.balances ?? [] };
      }
      const err = res.data as { msg?: string };
      return { ok: false, error: err?.msg ?? `HTTP ${res.status}` };
    } catch (e) {
      const err = e as AxiosError<{ msg?: string }>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /** Все цены Spot одним запросом (GET /api/v3/ticker/price без symbol). */
  async getAllTickerPrices(): Promise<
    { ok: true; prices: Map<string, number> } | { ok: false; error: string }
  > {
    const base = this.getBaseUrl().replace(/\/$/, '');
    try {
      const res = await axios.get(`${base}/api/v3/ticker/price`, {
        timeout: 20_000,
        validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300) {
        const err = res.data as { msg?: string };
        return { ok: false, error: err?.msg ?? `HTTP ${res.status}` };
      }
      const rows = res.data as Array<{ symbol?: string; price?: string }>;
      if (!Array.isArray(rows)) {
        return { ok: false, error: 'Неожиданный ответ ticker/price' };
      }
      const prices = new Map<string, number>();
      for (const r of rows) {
        const n = r.price != null ? parseFloat(r.price) : NaN;
        if (r.symbol && Number.isFinite(n) && n > 0) prices.set(r.symbol, n);
      }
      return { ok: true, prices };
    } catch (e) {
      const err = e as AxiosError<{ msg?: string }>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /**
   * Эквити всего Spot-счёта в USDT — база для статистики банка. Считаем по ВСЕМ
   * активам (не только по активной паре): иначе монета, купленная вне бота или
   * оставшаяся от прошлой пары, выпадет из банка и исказит PnL.
   * Активы без пары к USDT/BTC (пыль, делистинг) пропускаем.
   */
  async getSpotEquityUsdt(): Promise<
    { ok: true; equityUsdt: number } | { ok: false; error: string }
  > {
    const bal = await this.getAccountBalances();
    if (!bal.ok) return { ok: false, error: bal.error };

    const tickers = await this.getAllTickerPrices();
    if (!tickers.ok) return { ok: false, error: tickers.error };

    const { prices } = tickers;
    const btcUsdt = prices.get('BTCUSDT') ?? NaN;
    let equity = 0;

    for (const b of bal.balances) {
      const total = parseFloat(b.free) + parseFloat(b.locked);
      if (!Number.isFinite(total) || total <= 0) continue;

      if (b.asset === 'USDT') {
        equity += total;
        continue;
      }
      const direct = prices.get(`${b.asset}USDT`);
      if (direct != null) {
        equity += total * direct;
        continue;
      }
      const viaBtc = prices.get(`${b.asset}BTC`);
      if (viaBtc != null && Number.isFinite(btcUsdt)) {
        equity += total * viaBtc * btcUsdt;
      }
    }

    return { ok: true, equityUsdt: Number(equity.toFixed(8)) };
  }

  /** Публичный тикер (без ключей). Та же база, что и Spot (testnet или prod). */
  async getTickerPrice(
    symbol: string,
  ): Promise<{ ok: true; price: number } | { ok: false; error: string }> {
    const base = this.getBaseUrl().replace(/\/$/, '');
    const sym = symbol.trim().toUpperCase();
    try {
      const res = await axios.get(`${base}/api/v3/ticker/price`, {
        params: { symbol: sym },
        timeout: 15_000,
        validateStatus: () => true,
      });
      if (res.status >= 200 && res.status < 300) {
        const p = (res.data as { price?: string }).price;
        const n = p != null ? parseFloat(String(p)) : NaN;
        if (Number.isFinite(n) && n > 0) {
          return { ok: true, price: n };
        }
      }
      const err = res.data as { msg?: string };
      return {
        ok: false,
        error: err?.msg ?? `HTTP ${res.status}`,
      };
    } catch (e) {
      const err = e as AxiosError<{ msg?: string }>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /** Публичная сводка 24h по символу (GET /api/v3/ticker/24hr). */
  async getTicker24hr(symbol: string): Promise<SpotTicker24hrResult> {
    const base = this.getBaseUrl().replace(/\/$/, '');
    const sym = symbol.trim().toUpperCase();
    try {
      const res = await axios.get(`${base}/api/v3/ticker/24hr`, {
        params: { symbol: sym },
        timeout: 15_000,
        validateStatus: () => true,
      });
      if (res.status >= 200 && res.status < 300) {
        const d = res.data as {
          lastPrice?: string;
          priceChangePercent?: string;
          highPrice?: string;
          lowPrice?: string;
          volume?: string;
        };
        const lastPrice = d.lastPrice != null ? parseFloat(d.lastPrice) : NaN;
        const priceChangePercent =
          d.priceChangePercent != null ? parseFloat(d.priceChangePercent) : NaN;
        const highPrice = d.highPrice != null ? parseFloat(d.highPrice) : NaN;
        const lowPrice = d.lowPrice != null ? parseFloat(d.lowPrice) : NaN;
        const volume = d.volume != null ? parseFloat(d.volume) : NaN;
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
      }
      const err = res.data as { msg?: string };
      return {
        ok: false,
        error: err?.msg ?? `HTTP ${res.status}`,
      };
    } catch (e) {
      const err = e as AxiosError<{ msg?: string }>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /**
   * LOT_SIZE и min notional для символа (публичный exchangeInfo).
   * minNotionalQuote — в валюте котировки (USDT, RUB, …).
   */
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
      const res = await axios.get(`${base}/api/v3/exchangeInfo`, {
        params: { symbol: sym },
        timeout: 15_000,
        validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300) {
        const err = res.data as { msg?: string };
        return { ok: false, error: err?.msg ?? `HTTP ${res.status}` };
      }
      const data = res.data as {
        symbols?: Array<{
          symbol: string;
          baseAsset?: string;
          quoteAsset?: string;
          filters?: Array<{
            filterType?: string;
            minQty?: string;
            stepSize?: string;
            minNotional?: string;
          }>;
        }>;
      };
      const s = data.symbols?.find((x) => x.symbol === sym);
      if (!s) {
        return { ok: false, error: `Символ ${sym} не найден в exchangeInfo` };
      }
      const lotF = s.filters?.find((f) => f.filterType === 'LOT_SIZE');
      const minQty = lotF?.minQty != null ? parseFloat(lotF.minQty) : NaN;
      const stepSize = lotF?.stepSize != null ? parseFloat(lotF.stepSize) : NaN;
      if (
        !Number.isFinite(minQty) ||
        !Number.isFinite(stepSize) ||
        minQty <= 0 ||
        stepSize <= 0
      ) {
        return {
          ok: false,
          error: `LOT_SIZE не найден или невалиден для ${sym}`,
        };
      }
      const notionalF = s.filters?.find(
        (f) => f.filterType === 'NOTIONAL' || f.filterType === 'MIN_NOTIONAL',
      );
      const rawN =
        notionalF?.minNotional != null
          ? parseFloat(notionalF.minNotional)
          : NaN;
      const quoteAsset = (s.quoteAsset ?? 'USDT').trim();
      const baseAsset = (s.baseAsset ?? '').trim();
      const minNotionalQuote =
        Number.isFinite(rawN) && rawN > 0 ? rawN : defaultMinNotional;
      if (!(Number.isFinite(rawN) && rawN > 0)) {
        this.log.debug(
          `exchangeInfo: minNotional не найден для ${sym}, используем ${defaultMinNotional} (${quoteAsset})`,
        );
      }
      if (!baseAsset) {
        return { ok: false, error: `baseAsset не задан для ${sym}` };
      }
      return {
        ok: true,
        lot: { minQty, stepSize },
        minNotionalQuote,
        baseAsset,
        quoteAsset,
      };
    } catch (e) {
      const err = e as AxiosError<{ msg?: string }>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /**
   * Вселенная для сканера: все TRADING *USDT спот-пары с оборотом 24ч.
   * Два публичных запроса: exchangeInfo (список торгуемых) + ticker/24hr (обороты).
   */
  async getUsdtSpotUniverse(): Promise<
    | {
        ok: true;
        tickers: Array<{
          symbol: string;
          quoteVolume: number;
          lastPrice: number;
          priceChangePercent: number;
        }>;
      }
    | { ok: false; error: string }
  > {
    const base = this.getBaseUrl().replace(/\/$/, '');
    try {
      const infoRes = await axios.get(`${base}/api/v3/exchangeInfo`, {
        timeout: 20_000,
        validateStatus: () => true,
      });
      if (infoRes.status < 200 || infoRes.status >= 300) {
        const err = infoRes.data as { msg?: string };
        return { ok: false, error: err?.msg ?? `HTTP ${infoRes.status}` };
      }
      const info = infoRes.data as {
        symbols?: Array<{
          symbol: string;
          status?: string;
          quoteAsset?: string;
          isSpotTradingAllowed?: boolean;
        }>;
      };
      const tradable = new Set(
        (info.symbols ?? [])
          .filter(
            (s) =>
              s.status === 'TRADING' &&
              s.quoteAsset === 'USDT' &&
              s.isSpotTradingAllowed !== false,
          )
          .map((s) => s.symbol),
      );
      if (tradable.size === 0) {
        return { ok: false, error: 'Нет торгуемых *USDT пар в exchangeInfo' };
      }

      const tickRes = await axios.get(`${base}/api/v3/ticker/24hr`, {
        timeout: 20_000,
        validateStatus: () => true,
      });
      if (tickRes.status < 200 || tickRes.status >= 300) {
        const err = tickRes.data as { msg?: string };
        return { ok: false, error: err?.msg ?? `HTTP ${tickRes.status}` };
      }
      const rows = tickRes.data as Array<{
        symbol?: string;
        quoteVolume?: string;
        lastPrice?: string;
        priceChangePercent?: string;
      }>;
      const tickers = (Array.isArray(rows) ? rows : [])
        .filter((r) => r.symbol != null && tradable.has(r.symbol))
        .map((r) => ({
          symbol: r.symbol as string,
          quoteVolume: parseFloat(r.quoteVolume ?? '0'),
          lastPrice: parseFloat(r.lastPrice ?? '0'),
          priceChangePercent: parseFloat(r.priceChangePercent ?? '0'),
        }))
        .filter((r) => Number.isFinite(r.quoteVolume) && r.lastPrice > 0);

      return { ok: true, tickers };
    } catch (e) {
      const err = e as AxiosError<{ msg?: string }>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }
}
