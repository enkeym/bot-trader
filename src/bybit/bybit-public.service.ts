import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError } from 'axios';

/** Интервалы в стиле Binance — сохранены для совместимости вызывающих сервисов. */
export type BybitKlineInterval =
  | '1m'
  | '3m'
  | '5m'
  | '15m'
  | '30m'
  | '1h'
  | '2h'
  | '4h'
  | '6h'
  | '8h'
  | '12h'
  | '1d'
  | '3d'
  | '1w'
  | '1M';

/** Маппинг Binance-стиля в интервалы Bybit V5 (минуты, либо D/W/M). */
const INTERVAL_MAP: Record<BybitKlineInterval, string> = {
  '1m': '1',
  '3m': '3',
  '5m': '5',
  '15m': '15',
  '30m': '30',
  '1h': '60',
  '2h': '120',
  '4h': '240',
  '6h': '360',
  '8h': '480',
  '12h': '720',
  '1d': 'D',
  '3d': 'D',
  '1w': 'W',
  '1M': 'M',
};

interface BybitEnvelope<T> {
  retCode: number;
  retMsg: string;
  result: T;
}

/**
 * Публичные REST Spot Bybit (без API key): свечи для аналитики рынка.
 */
@Injectable()
export class BybitPublicService {
  private readonly log = new Logger(BybitPublicService.name);

  constructor(private readonly config: ConfigService) {}

  private getBaseUrl(): string {
    return (
      this.config.get<string>('bybit.spotBaseUrl') ?? 'https://api.bybit.com'
    );
  }

  /**
   * GET /v5/market/kline — до 1000 свечей за запрос. Bybit отдаёт свечи
   * НОВЫЕ→СТАРЫЕ, поэтому разворачиваем в СТАРЫЕ→НОВЫЕ (как у Binance), чтобы
   * TA-парсер (parseBinanceKline: индексы [open,high,low,close,volume]) считал
   * EMA/ATR/ADX по правильному порядку. Формат массива Bybit
   * [start,open,high,low,close,volume,turnover] совпадает по индексам 0..5.
   */
  async getKlines(params: {
    symbol: string;
    interval: BybitKlineInterval;
    limit: number;
  }): Promise<
    | { ok: true; data: unknown[][] }
    | { ok: false; error: string; code?: number }
  > {
    const base = this.getBaseUrl().replace(/\/$/, '');
    const symbol = params.symbol.toUpperCase();
    const limit = Math.min(1000, Math.max(1, params.limit));
    const interval = INTERVAL_MAP[params.interval] ?? '60';
    try {
      const res = await axios.get(`${base}/v5/market/kline`, {
        params: {
          category: 'spot',
          symbol,
          interval,
          limit,
        },
        timeout: 15_000,
        validateStatus: () => true,
      });
      if (res.status >= 200 && res.status < 300) {
        const env = res.data as BybitEnvelope<{ list?: unknown[][] }>;
        if (env.retCode === 0 && Array.isArray(env.result?.list)) {
          // Разворачиваем: Bybit newest→oldest → oldest→newest.
          const oldestFirst = [...env.result.list].reverse();
          return { ok: true, data: oldestFirst };
        }
        return {
          ok: false,
          error: env?.retMsg ?? 'kline retCode != 0',
          code: env?.retCode,
        };
      }
      const env = res.data as BybitEnvelope<unknown>;
      return {
        ok: false,
        error: env?.retMsg ?? `HTTP ${res.status}`,
        code: env?.retCode,
      };
    } catch (e) {
      const err = e as AxiosError<BybitEnvelope<unknown>>;
      const m =
        err.response?.data?.retMsg ??
        (e instanceof Error ? e.message : String(e));
      this.log.warn(`klines ${symbol}: ${m}`);
      return { ok: false, error: m };
    }
  }
}
