import { Inject, Injectable, Logger } from '@nestjs/common';
import { BinancePublicService } from '../binance/binance-public.service';
import { parseBinanceKline } from '../market/market-stats.util';
import { EXCHANGE_ADAPTER } from './exchange.adapter';
import type {
  CandleInterval,
  CandlesResult,
  ExchangeAdapter,
  Ticker24hResult,
} from './exchange.adapter';

@Injectable()
export class MarketDataAggregator {
  private readonly log = new Logger(MarketDataAggregator.name);

  constructor(
    @Inject(EXCHANGE_ADAPTER)
    private readonly primary: ExchangeAdapter,
    private readonly binance: BinancePublicService,
  ) {}

  async getCandles(p: {
    symbol: string;
    interval: CandleInterval;
    limit: number;
  }): Promise<CandlesResult> {
    const first = await this.primary.getCandles(p);
    if (first.ok) return first;
    this.log.warn(
      `${this.primary.name} klines ${p.symbol} ${p.interval}: ${first.error} — fallback Binance`,
    );
    const fb = await this.binance.getKlines({
      symbol: p.symbol,
      interval: p.interval,
      limit: p.limit,
    });
    if (!fb.ok) {
      return {
        ok: false,
        error: `primary: ${first.error}; fallback: ${fb.error}`,
      };
    }
    const candles = fb.data
      .map(parseBinanceKline)
      .filter((c): c is NonNullable<typeof c> => c != null);
    return { ok: true, candles };
  }

  async getTicker24h(symbol: string): Promise<Ticker24hResult> {
    const first = await this.primary.getTicker24h(symbol);
    if (first.ok) return first;
    this.log.warn(
      `${this.primary.name} ticker24h ${symbol}: ${first.error} — fallback недоступен (Binance ticker не для USDT-only)`,
    );
    return first;
  }
}
