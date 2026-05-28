import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError, type AxiosRequestConfig } from 'axios';
import { createHmac } from 'crypto';
import type { KlineCandle } from '../market/market-stats.util';
import {
  CandleInterval,
  CandlesResult,
  ExchangeAdapter,
  InstrumentInfoResult,
  MarketOrderParams,
  MarketOrderResult,
  Ticker24hResult,
  TickerPriceResult,
  TopPair,
  BalancesResult,
} from './exchange.adapter';

type BybitEnvelope<T> = {
  retCode: number;
  retMsg: string;
  result: T;
  time?: number;
};

type BybitKlineRow = [string, string, string, string, string, string, string];
type BybitTickerRow = {
  symbol: string;
  lastPrice: string;
  prevPrice24h?: string;
  price24hPcnt: string;
  highPrice24h: string;
  lowPrice24h: string;
  volume24h: string;
  turnover24h: string;
};
type BybitInstrument = {
  symbol: string;
  baseCoin: string;
  quoteCoin: string;
  lotSizeFilter?: {
    basePrecision?: string;
    minOrderQty?: string;
    minOrderAmt?: string;
    quotePrecision?: string;
  };
};
type BybitWalletCoin = {
  coin: string;
  walletBalance?: string;
  free?: string;
  availableToWithdraw?: string;
  locked?: string;
};

const INTERVAL_MAP: Record<CandleInterval, string> = {
  '1h': '60',
  '4h': '240',
};

const REQUEST_TIMEOUT_MS = 15_000;
const TRADE_TIMEOUT_MS = 30_000;

@Injectable()
export class BybitSpotService implements ExchangeAdapter {
  readonly name = 'bybit';
  private readonly log = new Logger(BybitSpotService.name);

  constructor(private readonly config: ConfigService) {}

  private baseUrl(): string {
    return (
      this.config.get<string>('bybit.baseUrl') ?? 'https://api.bybit.com'
    ).replace(/\/$/, '');
  }

  private recvWindow(): number {
    return Math.min(
      60_000,
      Math.max(5_000, this.config.get<number>('bybit.recvWindowMs') ?? 10_000),
    );
  }

  private credentials(): { key: string; secret: string } | null {
    const key = this.config.get<string>('bybit.apiKey')?.trim();
    const secret = this.config.get<string>('bybit.apiSecret')?.trim();
    if (!key || !secret) return null;
    return { key, secret };
  }

  spotExecutionAllowed(): boolean {
    return this.credentials() != null;
  }

  private sign(payload: string, secret: string): string {
    return createHmac('sha256', secret).update(payload).digest('hex');
  }

  private signedHeaders(
    payload: string,
    cred: { key: string; secret: string },
  ): Record<string, string> {
    const timestamp = String(Date.now());
    const recv = String(this.recvWindow());
    const sig = this.sign(
      `${timestamp}${cred.key}${recv}${payload}`,
      cred.secret,
    );
    return {
      'X-BAPI-API-KEY': cred.key,
      'X-BAPI-TIMESTAMP': timestamp,
      'X-BAPI-RECV-WINDOW': recv,
      'X-BAPI-SIGN': sig,
      'X-BAPI-SIGN-TYPE': '2',
    };
  }

  private async publicGet<T>(
    path: string,
    params: Record<string, string | number>,
  ): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
    try {
      const res = await axios.get<BybitEnvelope<T>>(
        `${this.baseUrl()}${path}`,
        {
          params,
          timeout: REQUEST_TIMEOUT_MS,
          validateStatus: () => true,
        },
      );
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, error: `HTTP ${res.status}` };
      }
      if (res.data.retCode !== 0) {
        return {
          ok: false,
          error: res.data.retMsg || `retCode ${res.data.retCode}`,
        };
      }
      return { ok: true, data: res.data.result };
    } catch (e) {
      const err = e as AxiosError;
      return { ok: false, error: err.message };
    }
  }

  async getCandles(p: {
    symbol: string;
    interval: CandleInterval;
    limit: number;
  }): Promise<CandlesResult> {
    const limit = Math.min(1000, Math.max(1, p.limit));
    const res = await this.publicGet<{ list: BybitKlineRow[] }>(
      '/v5/market/kline',
      {
        category: 'spot',
        symbol: p.symbol.toUpperCase(),
        interval: INTERVAL_MAP[p.interval],
        limit,
      },
    );
    if (!res.ok) return { ok: false, error: res.error };
    const list = res.data.list ?? [];
    const candles: KlineCandle[] = list
      .map((r) => parseBybitKline(r))
      .filter((c): c is KlineCandle => c != null)
      .sort((a, b) => a.openTime - b.openTime);
    return { ok: true, candles };
  }

  async getTickerPrice(symbol: string): Promise<TickerPriceResult> {
    const t = await this.getTicker24h(symbol);
    if (!t.ok) return { ok: false, error: t.error };
    return { ok: true, price: t.lastPrice };
  }

  async getTicker24h(symbol: string): Promise<Ticker24hResult> {
    const res = await this.publicGet<{ list: BybitTickerRow[] }>(
      '/v5/market/tickers',
      { category: 'spot', symbol: symbol.toUpperCase() },
    );
    if (!res.ok) return { ok: false, error: res.error };
    const row = res.data.list?.[0];
    if (!row) return { ok: false, error: `тикер ${symbol} не найден` };
    return mapTicker(row);
  }

  async getInstrumentInfo(symbol: string): Promise<InstrumentInfoResult> {
    const res = await this.publicGet<{ list: BybitInstrument[] }>(
      '/v5/market/instruments-info',
      { category: 'spot', symbol: symbol.toUpperCase() },
    );
    if (!res.ok) return { ok: false, error: res.error };
    const it = res.data.list?.[0];
    if (!it) return { ok: false, error: `instrument ${symbol} не найден` };
    const stepSize = parseFloat(it.lotSizeFilter?.basePrecision ?? '');
    const minQty = parseFloat(it.lotSizeFilter?.minOrderQty ?? '');
    const minAmt = parseFloat(it.lotSizeFilter?.minOrderAmt ?? '');
    if (
      !Number.isFinite(stepSize) ||
      !Number.isFinite(minQty) ||
      stepSize <= 0
    ) {
      return { ok: false, error: `LOT_SIZE невалиден для ${symbol}` };
    }
    return {
      ok: true,
      lot: { minQty, stepSize },
      minNotionalQuote: Number.isFinite(minAmt) && minAmt > 0 ? minAmt : 5,
      baseAsset: it.baseCoin,
      quoteAsset: it.quoteCoin,
    };
  }

  async getBalances(): Promise<BalancesResult> {
    const cred = this.credentials();
    if (!cred) return { ok: false, error: 'Нет BYBIT_API_KEY/SECRET' };

    const params: Record<string, string | number> = {
      accountType: this.config.get<string>('bybit.accountType') ?? 'UNIFIED',
    };
    const qs = Object.entries(params)
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    const headers = this.signedHeaders(qs, cred);

    try {
      const res = await axios.get(
        `${this.baseUrl()}/v5/account/wallet-balance?${qs}`,
        {
          headers,
          timeout: TRADE_TIMEOUT_MS,
          validateStatus: () => true,
        },
      );
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, error: `HTTP ${res.status}` };
      }
      const env = res.data as BybitEnvelope<{
        list?: Array<{ coin?: BybitWalletCoin[] }>;
      }>;
      if (env.retCode !== 0) {
        return { ok: false, error: env.retMsg || `retCode ${env.retCode}` };
      }
      const coins = env.result.list?.[0]?.coin ?? [];
      const balances = coins.map((c) => {
        const free = c.availableToWithdraw ?? c.free ?? '0';
        const wallet = parseFloat(c.walletBalance ?? '0');
        const freeNum = parseFloat(free);
        const locked =
          Number.isFinite(wallet) && Number.isFinite(freeNum)
            ? Math.max(0, wallet - freeNum)
            : parseFloat(c.locked ?? '0');
        return {
          asset: c.coin,
          free,
          locked: Number.isFinite(locked) ? String(locked) : '0',
        };
      });
      return { ok: true, balances };
    } catch (e) {
      const err = e as AxiosError;
      return { ok: false, error: err.message };
    }
  }

  async placeMarketOrder(p: MarketOrderParams): Promise<MarketOrderResult> {
    const cred = this.credentials();
    if (!cred) return { ok: false, error: 'Нет BYBIT_API_KEY/SECRET' };

    const symbol = p.symbol.toUpperCase();
    const side = p.side === 'BUY' ? 'Buy' : 'Sell';

    let qty: number;
    let marketUnit: 'quoteCoin' | 'baseCoin';
    if (p.side === 'BUY') {
      if (!(p.quoteOrderQty && p.quoteOrderQty > 0)) {
        return { ok: false, error: 'BUY требует quoteOrderQty > 0' };
      }
      qty = Number(p.quoteOrderQty.toFixed(8));
      marketUnit = 'quoteCoin';
    } else {
      if (!(p.quantity && p.quantity > 0)) {
        return { ok: false, error: 'SELL требует quantity > 0' };
      }
      qty = Number(p.quantity.toFixed(8));
      marketUnit = 'baseCoin';
    }

    const body = {
      category: 'spot' as const,
      symbol,
      side,
      orderType: 'Market' as const,
      qty: String(qty),
      marketUnit,
    };
    const bodyStr = JSON.stringify(body);
    const headers = {
      ...this.signedHeaders(bodyStr, cred),
      'Content-Type': 'application/json',
    };

    try {
      const res = await axios.post(
        `${this.baseUrl()}/v5/order/create`,
        bodyStr,
        {
          headers,
          timeout: TRADE_TIMEOUT_MS,
          validateStatus: () => true,
        } as AxiosRequestConfig,
      );
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, error: `HTTP ${res.status}` };
      }
      const env = res.data as BybitEnvelope<Record<string, unknown>>;
      if (env.retCode !== 0) {
        return {
          ok: false,
          error: env.retMsg || `retCode ${env.retCode}`,
          code: env.retCode,
        };
      }
      const orderId = (env.result as { orderId?: string })?.orderId ?? '';
      const fill = await this.pollOrderFill(orderId, symbol, cred);
      const enriched: Record<string, unknown> = {
        ...env.result,
        orderId,
        symbol,
        side: p.side,
        status: fill.status,
        executedQty: String(fill.cumExecQty),
        cummulativeQuoteQty: String(fill.cumExecValue),
      };
      return { ok: true, data: enriched };
    } catch (e) {
      const err = e as AxiosError;
      return { ok: false, error: err.message };
    }
  }

  private async pollOrderFill(
    orderId: string,
    symbol: string,
    cred: { key: string; secret: string },
  ): Promise<{ cumExecQty: number; cumExecValue: number; status: string }> {
    if (!orderId) {
      return { cumExecQty: 0, cumExecValue: 0, status: 'Unknown' };
    }
    const qs = `category=spot&orderId=${encodeURIComponent(orderId)}&symbol=${symbol}`;
    let last = { cumExecQty: 0, cumExecValue: 0, status: 'New' };
    for (let i = 0; i < 8; i++) {
      await sleep(i === 0 ? 250 : 400);
      const headers = this.signedHeaders(qs, cred);
      try {
        const res = await axios.get(
          `${this.baseUrl()}/v5/order/realtime?${qs}`,
          {
            headers,
            timeout: REQUEST_TIMEOUT_MS,
            validateStatus: () => true,
          },
        );
        if (res.status < 200 || res.status >= 300) continue;
        const env = res.data as BybitEnvelope<{
          list?: Array<{
            orderStatus?: string;
            cumExecQty?: string;
            cumExecValue?: string;
          }>;
        }>;
        if (env.retCode !== 0) continue;
        const row = env.result.list?.[0];
        if (!row) continue;
        last = {
          cumExecQty: parseFloat(row.cumExecQty ?? '0') || 0,
          cumExecValue: parseFloat(row.cumExecValue ?? '0') || 0,
          status: row.orderStatus ?? 'Unknown',
        };
        if (
          last.status === 'Filled' ||
          last.status === 'Cancelled' ||
          last.status === 'Rejected'
        ) {
          return last;
        }
      } catch {
        /* retry */
      }
    }
    return last;
  }

  async getTopByQuoteVolume(p: {
    quote: string;
    limit: number;
  }): Promise<{ ok: true; pairs: TopPair[] } | { ok: false; error: string }> {
    const res = await this.publicGet<{ list: BybitTickerRow[] }>(
      '/v5/market/tickers',
      { category: 'spot' },
    );
    if (!res.ok) return { ok: false, error: res.error };
    const quote = p.quote.toUpperCase();
    const pairs: TopPair[] = [];
    for (const row of res.data.list ?? []) {
      const sym = row.symbol.toUpperCase();
      if (!sym.endsWith(quote)) continue;
      const lastPrice = parseFloat(row.lastPrice);
      const turnover = parseFloat(row.turnover24h);
      if (!Number.isFinite(lastPrice) || !Number.isFinite(turnover)) continue;
      const baseAsset = sym.slice(0, sym.length - quote.length);
      pairs.push({
        symbol: sym,
        baseAsset,
        quoteAsset: quote,
        lastPrice,
        priceChangePercent24h: parseFloat(row.price24hPcnt) * 100,
        quoteVolume24h: turnover,
      });
    }
    pairs.sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);
    return { ok: true, pairs: pairs.slice(0, Math.max(1, p.limit)) };
  }
}

function parseBybitKline(row: BybitKlineRow): KlineCandle | null {
  if (!Array.isArray(row) || row.length < 6) return null;
  const openTime = Number(row[0]);
  const open = Number(row[1]);
  const high = Number(row[2]);
  const low = Number(row[3]);
  const close = Number(row[4]);
  const volume = Number(row[5]);
  if (![open, high, low, close].every(Number.isFinite)) return null;
  if (!Number.isFinite(openTime)) return null;
  return {
    openTime,
    open,
    high,
    low,
    close,
    volume: Number.isFinite(volume) ? volume : 0,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function mapTicker(row: BybitTickerRow): Ticker24hResult {
  const lastPrice = parseFloat(row.lastPrice);
  const pct = parseFloat(row.price24hPcnt) * 100;
  const highPrice = parseFloat(row.highPrice24h);
  const lowPrice = parseFloat(row.lowPrice24h);
  const volume = parseFloat(row.volume24h);
  const quoteVolume = parseFloat(row.turnover24h);
  if (
    ![lastPrice, pct, highPrice, lowPrice, volume, quoteVolume].every(
      Number.isFinite,
    ) ||
    lastPrice <= 0
  ) {
    return { ok: false, error: 'некорректные поля тикера' };
  }
  return {
    ok: true,
    lastPrice,
    priceChangePercent: pct,
    highPrice,
    lowPrice,
    volume,
    quoteVolume,
  };
}
