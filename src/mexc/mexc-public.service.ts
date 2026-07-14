import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';

/** Интервалы в стиле Binance — сохранены для совместимости вызывающих сервисов. */
export type MexcKlineInterval =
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

/**
 * Маппинг Binance-стиля в интервалы MEXC Spot. Проверены вживую только '1h'→'60m'
 * и '4h'→'4h' (единственные реально используемые стратегией — regime.service
 * на 4h, остальная TA на 1h). Остальные — best-effort по короткому формату MEXC,
 * не гарантированы: если понадобятся, свериться с /api/v3/klines перед боевым
 * использованием.
 */
const INTERVAL_MAP: Record<MexcKlineInterval, string> = {
  '1m': '1m',
  '3m': '5m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '1h': '60m',
  '2h': '4h',
  '4h': '4h',
  '6h': '8h',
  '8h': '8h',
  '12h': '8h',
  '1d': '1d',
  '3d': '1d',
  '1w': '1W',
  '1M': '1M',
};

interface MexcErrorEnvelope {
  code?: number;
  msg?: string;
}

/**
 * Публичные REST Spot MEXC (без API key): свечи для аналитики рынка.
 */
@Injectable()
export class MexcPublicService {
  private readonly log = new Logger(MexcPublicService.name);

  constructor(private readonly config: ConfigService) {}

  private getBaseUrl(): string {
    return (
      this.config.get<string>('mexc.spotBaseUrl') ?? 'https://api.mexc.com'
    );
  }

  /**
   * GET /api/v3/klines — до 1000 свечей за запрос. В отличие от Bybit, MEXC
   * уже отдаёт свечи СТАРЫЕ→НОВЫЕ (проверено вживую), поэтому разворот не нужен —
   * TA-парсер (parseBinanceKline) ожидает именно такой порядок.
   */
  async getKlines(params: {
    symbol: string;
    interval: MexcKlineInterval;
    limit: number;
  }): Promise<
    | { ok: true; data: unknown[][] }
    | { ok: false; error: string; code?: number }
  > {
    const base = this.getBaseUrl().replace(/\/$/, '');
    const symbol = params.symbol.toUpperCase();
    const limit = Math.min(1000, Math.max(1, params.limit));
    const interval = INTERVAL_MAP[params.interval] ?? '60m';
    try {
      const res = await axios.get(`${base}/api/v3/klines`, {
        params: { symbol, interval, limit },
        timeout: 15_000,
        validateStatus: () => true,
      });
      if (res.status >= 200 && res.status < 300 && Array.isArray(res.data)) {
        return { ok: true, data: res.data as unknown[][] };
      }
      const err = res.data as MexcErrorEnvelope;
      return {
        ok: false,
        error: err?.msg ?? `HTTP ${res.status}`,
        code: err?.code,
      };
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      this.log.warn(`klines ${symbol}: ${m}`);
      return { ok: false, error: m };
    }
  }
}
