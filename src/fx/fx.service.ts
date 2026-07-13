import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';

/**
 * Курс USDT/RUB для витрины банка. Учёт банка всегда в USDT — рубли только для
 * отображения. Сервис никогда не бросает: при недоступности источника вернёт
 * null, и рублёвая строка в отчётах просто скрывается (торговля не зависит от FX).
 *
 * Bybit-спот не котирует пару USDTRUB, поэтому «живой» курс подключается извне:
 * опциональный публичный JSON-эндпоинт (FX_USDT_RUB_URL) с числовым полем, либо
 * статический USDT_RUB_RATE из .env.
 */
@Injectable()
export class FxService {
  private readonly log = new Logger(FxService.name);
  private cached: { rate: number; at: number } | null = null;

  constructor(private readonly config: ConfigService) {}

  private staticRate(): number {
    const r = this.config.get<number>('fx.usdtRubRate') ?? 0;
    return Number.isFinite(r) && r > 0 ? r : 0;
  }

  private cacheTtlMs(): number {
    return (this.config.get<number>('fx.cacheTtlSec') ?? 600) * 1000;
  }

  /** Текущий курс USDT/RUB или null, если недоступен и статический не задан. */
  async getUsdtRubRate(): Promise<number | null> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < this.cacheTtlMs()) {
      return this.cached.rate;
    }
    const live = await this.fetchLiveRate();
    const rate = live ?? this.staticRate();
    if (rate > 0) {
      this.cached = { rate, at: now };
      return rate;
    }
    return null;
  }

  /** Перевод суммы USDT в рубли, либо null если курс недоступен. */
  async toRub(amountUsdt: number): Promise<number | null> {
    const rate = await this.getUsdtRubRate();
    if (rate == null || !Number.isFinite(amountUsdt)) return null;
    return amountUsdt * rate;
  }

  private async fetchLiveRate(): Promise<number | null> {
    const url = this.config.get<string>('fx.usdtRubUrl')?.trim();
    if (!url) return null;
    const field = this.config.get<string>('fx.usdtRubField')?.trim() || 'price';
    try {
      const res = await axios.get(url, {
        timeout: 8_000,
        validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300) return null;
      const body = res.data as Record<string, unknown> | null;
      const raw = body?.[field];
      const n = typeof raw === 'string' ? parseFloat(raw) : Number(raw ?? NaN);
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch (e) {
      this.log.warn(`FX ${url}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }
}
