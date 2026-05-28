import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  EXCHANGE_ADAPTER,
  type ExchangeAdapter,
  type TopPair,
} from '../exchange/exchange.adapter';
import { MarketDataAggregator } from '../exchange/market-data.aggregator';
import { adxLast, atrLast, rsi } from '../strategy/ta.service';
import type { KlineCandle } from '../market/market-stats.util';

export interface PairCandidateMetrics {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  lastPrice: number;
  priceChangePct24h: number;
  quoteVolume24h: number;
  atrPercent1h: number;
  adx14_1h: number;
  rsi14_1h: number;
  adx14_4h: number;
  score: number;
}

interface ScanResult {
  candidates: PairCandidateMetrics[];
  inspected: number;
  filteredOut: number;
}

@Injectable()
export class PairScannerService {
  private readonly log = new Logger(PairScannerService.name);

  constructor(
    private readonly config: ConfigService,
    @Inject(EXCHANGE_ADAPTER) private readonly exchange: ExchangeAdapter,
    private readonly marketData: MarketDataAggregator,
  ) {}

  async scanCandidates(activeSymbol: string): Promise<ScanResult> {
    const topLimit = this.config.get<number>('pairScanner.topLimit') ?? 50;
    const finalK = this.config.get<number>('pairScanner.finalK') ?? 8;
    const blacklist = this.config.get<string[]>('pairScanner.blacklist') ?? [];
    const blacklistSet = new Set([...blacklist, activeSymbol.toUpperCase()]);

    const top = await this.exchange.getTopByQuoteVolume({
      quote: 'USDT',
      limit: topLimit,
    });
    if (!top.ok) {
      this.log.warn(`getTopByQuoteVolume failed: ${top.error}`);
      return { candidates: [], inspected: 0, filteredOut: 0 };
    }

    const pre = top.pairs.filter((p) => !blacklistSet.has(p.symbol));
    const minQuoteVol =
      this.config.get<number>('pairScanner.minQuoteVolUsdt') ?? 5_000_000;
    const filteredByVol = pre.filter((p) => p.quoteVolume24h >= minQuoteVol);

    const concurrency = this.config.get<number>('pairScanner.concurrency') ?? 5;
    const enriched = await this.enrichInChunks(filteredByVol, concurrency);

    const atrMin = this.config.get<number>('pairScanner.atrPctMin') ?? 0.4;
    const atrMax = this.config.get<number>('pairScanner.atrPctMax') ?? 5;
    const adxMin = this.config.get<number>('pairScanner.adxMin') ?? 18;
    const priceAbsMax =
      this.config.get<number>('pairScanner.priceChangeAbsMax') ?? 15;

    const passed = enriched.filter(
      (c) =>
        Number.isFinite(c.atrPercent1h) &&
        c.atrPercent1h >= atrMin &&
        c.atrPercent1h <= atrMax &&
        Number.isFinite(c.adx14_1h) &&
        c.adx14_1h >= adxMin &&
        Math.abs(c.priceChangePct24h) <= priceAbsMax,
    );

    const scored = passed
      .map((c) => ({ ...c, score: this.score(c, atrMax) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, finalK);

    return {
      candidates: scored,
      inspected: enriched.length,
      filteredOut: enriched.length - passed.length,
    };
  }

  private async enrichInChunks(
    pairs: TopPair[],
    concurrency: number,
  ): Promise<PairCandidateMetrics[]> {
    const out: PairCandidateMetrics[] = [];
    const chunkSize = Math.max(1, concurrency);
    for (let i = 0; i < pairs.length; i += chunkSize) {
      const chunk = pairs.slice(i, i + chunkSize);
      const results = await Promise.all(chunk.map((p) => this.enrichOne(p)));
      for (const r of results) if (r) out.push(r);
    }
    return out;
  }

  private async enrichOne(p: TopPair): Promise<PairCandidateMetrics | null> {
    const [c1h, c4h] = await Promise.all([
      this.marketData.getCandles({
        symbol: p.symbol,
        interval: '1h',
        limit: 200,
      }),
      this.marketData.getCandles({
        symbol: p.symbol,
        interval: '4h',
        limit: 100,
      }),
    ]);
    if (!c1h.ok || !c4h.ok) return null;
    if (c1h.candles.length < 60 || c4h.candles.length < 30) return null;

    const closes1h = c1h.candles.map((k: KlineCandle) => k.close);
    const lastClose = closes1h[closes1h.length - 1];
    if (!(lastClose > 0)) return null;

    const atr1h = atrLast(c1h.candles, 14);
    const atrPercent1h = Number.isFinite(atr1h)
      ? (atr1h / lastClose) * 100
      : NaN;
    const adx1h = adxLast(c1h.candles, 14);
    const adx4h = adxLast(c4h.candles, 14);
    const rsiArr1h = rsi(closes1h, 14);
    const rsi1h = rsiArr1h[rsiArr1h.length - 1] ?? NaN;

    return {
      symbol: p.symbol,
      baseAsset: p.baseAsset,
      quoteAsset: p.quoteAsset,
      lastPrice: p.lastPrice,
      priceChangePct24h: p.priceChangePercent24h,
      quoteVolume24h: p.quoteVolume24h,
      atrPercent1h,
      adx14_1h: adx1h,
      rsi14_1h: rsi1h,
      adx14_4h: adx4h,
      score: 0,
    };
  }

  private score(c: PairCandidateMetrics, atrMax: number): number {
    const adxNorm = Math.min(1, c.adx14_1h / 50);
    const atrNorm = Math.min(1, c.atrPercent1h / atrMax);
    const volNorm = Math.min(1, Math.log10(Math.max(1, c.quoteVolume24h)) / 9);
    return 100 * (0.4 * adxNorm + 0.3 * atrNorm + 0.3 * volNorm);
  }
}
