import type { KlineCandle } from '../market/market-stats.util';
import type { LotSizeFilter } from '../binance/spot-roundtrip.util';

export type CandleInterval = '1h' | '4h';

export type CandlesResult =
  | { ok: true; candles: KlineCandle[] }
  | { ok: false; error: string };

export type Ticker24hResult =
  | {
      ok: true;
      lastPrice: number;
      priceChangePercent: number;
      highPrice: number;
      lowPrice: number;
      volume: number;
      quoteVolume: number;
    }
  | { ok: false; error: string };

export type TickerPriceResult =
  | { ok: true; price: number }
  | { ok: false; error: string };

export type InstrumentInfoResult =
  | {
      ok: true;
      lot: LotSizeFilter;
      minNotionalQuote: number;
      baseAsset: string;
      quoteAsset: string;
    }
  | { ok: false; error: string };

export type BalancesResult =
  | {
      ok: true;
      balances: Array<{ asset: string; free: string; locked: string }>;
    }
  | { ok: false; error: string };

export type MarketOrderParams = {
  symbol: string;
  side: 'BUY' | 'SELL';
  quoteOrderQty?: number;
  quantity?: number;
};

export type MarketOrderResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; code?: number };

export type TopPair = {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  lastPrice: number;
  priceChangePercent24h: number;
  quoteVolume24h: number;
};

export interface ExchangeAdapter {
  readonly name: string;
  spotExecutionAllowed(): boolean;
  getCandles(params: {
    symbol: string;
    interval: CandleInterval;
    limit: number;
  }): Promise<CandlesResult>;
  getTickerPrice(symbol: string): Promise<TickerPriceResult>;
  getTicker24h(symbol: string): Promise<Ticker24hResult>;
  getInstrumentInfo(symbol: string): Promise<InstrumentInfoResult>;
  getBalances(): Promise<BalancesResult>;
  placeMarketOrder(params: MarketOrderParams): Promise<MarketOrderResult>;
  getTopByQuoteVolume(params: {
    quote: string;
    limit: number;
  }): Promise<{ ok: true; pairs: TopPair[] } | { ok: false; error: string }>;
}

export const EXCHANGE_ADAPTER = Symbol('ExchangeAdapter');
