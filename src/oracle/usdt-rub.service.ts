import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { RedisService } from '../redis/redis.service';

const CACHE_KEY = 'oracle:usdt_rub:v1';
const REQUEST_TIMEOUT_MS = 8_000;

export type OracleResult = {
  rate: number;
  source: 'redis' | 'bybit_p2p' | 'cbr' | 'static';
  ageSeconds: number;
};

type CbrResponse = {
  Valute?: { USD?: { Value?: number } };
};

type BybitP2pResponse = {
  result?: {
    items?: Array<{ price?: string }>;
  };
};

@Injectable()
export class UsdtRubOracleService {
  private readonly log = new Logger(UsdtRubOracleService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {}

  private cacheTtlSec(): number {
    return Math.max(
      60,
      this.config.get<number>('oracle.usdtRubCacheSec') ?? 300,
    );
  }

  private staticFallback(): number {
    return this.config.get<number>('oracle.usdtRubStaticFallback') ?? 100;
  }

  private cbrSpread(): number {
    return this.config.get<number>('oracle.cbrSpreadPercent') ?? 1.5;
  }

  async getUsdtRub(): Promise<OracleResult> {
    const cached = await this.redis.getJson<{ rate: number; at: number }>(
      CACHE_KEY,
    );
    if (cached && Number.isFinite(cached.rate) && cached.rate > 0) {
      return {
        rate: cached.rate,
        source: 'redis',
        ageSeconds: Math.floor((Date.now() - cached.at) / 1000),
      };
    }

    const fromBybit = await this.fetchBybitP2p();
    if (fromBybit > 0) {
      await this.persist(fromBybit);
      return { rate: fromBybit, source: 'bybit_p2p', ageSeconds: 0 };
    }

    const fromCbr = await this.fetchCbr();
    if (fromCbr > 0) {
      await this.persist(fromCbr);
      return { rate: fromCbr, source: 'cbr', ageSeconds: 0 };
    }

    return { rate: this.staticFallback(), source: 'static', ageSeconds: 0 };
  }

  private async persist(rate: number): Promise<void> {
    try {
      await this.redis.setJson(
        CACHE_KEY,
        { rate, at: Date.now() },
        this.cacheTtlSec(),
      );
    } catch (e) {
      this.log.warn(`oracle cache: ${e instanceof Error ? e.message : e}`);
    }
  }

  private async fetchBybitP2p(): Promise<number> {
    const url =
      'https://api2.bybit.com/fiat/otc/item/online?userId=&tokenId=USDT&currencyId=RUB&payment=&side=1&size=20&page=1';
    try {
      const res = await axios.get<BybitP2pResponse>(url, {
        timeout: REQUEST_TIMEOUT_MS,
        validateStatus: () => true,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      });
      if (res.status < 200 || res.status >= 300) return 0;
      const items = res.data?.result?.items ?? [];
      const prices = items
        .map((it) => parseFloat(String(it.price ?? '')))
        .filter((n) => Number.isFinite(n) && n > 0)
        .sort((a, b) => a - b);
      if (prices.length === 0) return 0;
      const top = prices.slice(0, Math.min(5, prices.length));
      const sum = top.reduce((a, b) => a + b, 0);
      return sum / top.length;
    } catch (e) {
      this.log.warn(`bybit p2p oracle: ${e instanceof Error ? e.message : e}`);
      return 0;
    }
  }

  private async fetchCbr(): Promise<number> {
    const url = 'https://www.cbr-xml-daily.ru/daily_json.js';
    try {
      const res = await axios.get<CbrResponse>(url, {
        timeout: REQUEST_TIMEOUT_MS,
        validateStatus: () => true,
      });
      if (res.status < 200 || res.status >= 300) return 0;
      const usd = res.data?.Valute?.USD?.Value;
      if (!Number.isFinite(usd) || (usd as number) <= 0) return 0;
      return (usd as number) * (1 + this.cbrSpread() / 100);
    } catch (e) {
      this.log.warn(`cbr oracle: ${e instanceof Error ? e.message : e}`);
      return 0;
    }
  }
}
