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

/**
 * Интервалы, для которых у MEXC REST нет точного эквивалента — подмена на
 * ближайший доступный (подтверждено live curl: 2h/6h/12h/3d/3m возвращают
 * -1121 Invalid interval). Сейчас реальные вызывающие просят только 1h/4h,
 * но при появлении нового вызова с этими значениями нужно предупреждать,
 * а не молча отдавать данные другой гранулярности.
 */
const INEXACT_INTERVALS = new Set<MexcKlineInterval>([
  '2h',
  '6h',
  '12h',
  '3d',
  '3m',
]);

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

  /** epoch(ms), до которого не бьём MEXC — выставляется по 429/418. */
  private rateLimitedUntil = 0;

  constructor(private readonly config: ConfigService) {}

  private getBaseUrl(): string {
    return (
      this.config.get<string>('mexc.spotBaseUrl') ?? 'https://api.mexc.com'
    );
  }

  /** Guard перед сетевым запросом: недавний 429/418 — не бьём биржу зря. */
  private rateLimitGuard(): string | null {
    if (this.rateLimitedUntil > Date.now()) {
      return `MEXC rate-limit: пауза запросов до ${new Date(this.rateLimitedUntil).toISOString()}`;
    }
    return null;
  }

  /**
   * HTTP 429 (Too Many Requests) / 418 (connection ban, может расти до 3 суток) —
   * уважаем Retry-After (секунды), иначе дефолтный кулдаун 60с.
   */
  private noteRateLimit(status: number, headers: unknown): void {
    if (status !== 429 && status !== 418) return;
    const raw = (headers as Record<string, unknown> | undefined)?.[
      'retry-after'
    ];
    const seconds = raw != null ? Number(raw) : NaN;
    const ms =
      Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 60_000;
    this.rateLimitedUntil = Date.now() + ms;
    this.log.warn(
      `MEXC HTTP ${status} — пауза запросов на ${Math.round(ms / 1000)}с (до ${new Date(this.rateLimitedUntil).toISOString()})`,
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
    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };
    const base = this.getBaseUrl().replace(/\/$/, '');
    const symbol = params.symbol.toUpperCase();
    const limit = Math.min(1000, Math.max(1, params.limit));
    const interval = INTERVAL_MAP[params.interval] ?? '60m';
    if (INEXACT_INTERVALS.has(params.interval)) {
      this.log.warn(
        `Интервал ${params.interval} не поддерживается MEXC REST напрямую — используется приближение ${interval}`,
      );
    }
    try {
      const res = await axios.get(`${base}/api/v3/klines`, {
        params: { symbol, interval, limit },
        timeout: 15_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(res.status, res.headers);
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
