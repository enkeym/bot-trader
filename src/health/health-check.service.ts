import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { GigaChatService } from '../ai/gigachat.service';
import { BankService } from '../bank/bank.service';
import { BinancePublicService } from '../binance/binance-public.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import {
  EXCHANGE_ADAPTER,
  type ExchangeAdapter,
} from '../exchange/exchange.adapter';
import { UsdtRubOracleService } from '../oracle/usdt-rub.service';
import { RedisService } from '../redis/redis.service';

export type HealthStatus = 'ok' | 'warn' | 'fail';

export interface HealthItem {
  name: string;
  status: HealthStatus;
  latencyMs: number;
  detail: string;
}

export interface HealthReport {
  overall: HealthStatus;
  items: HealthItem[];
  takenMs: number;
}

const TIMEOUT_MS = 10_000;

@Injectable()
export class HealthCheckService {
  private readonly log = new Logger(HealthCheckService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly redis: RedisService,
    @Inject(EXCHANGE_ADAPTER) private readonly bybit: ExchangeAdapter,
    private readonly binancePublic: BinancePublicService,
    private readonly ai: GigaChatService,
    private readonly oracle: UsdtRubOracleService,
    private readonly bank: BankService,
  ) {}

  async run(): Promise<HealthReport> {
    const t0 = Date.now();
    const items: HealthItem[] = [];
    items.push(await this.timed('Postgres', () => this.checkPostgres()));
    items.push(await this.timed('Redis', () => this.checkRedis()));
    items.push(
      await this.timed('Bybit (public)', () => this.checkBybitPublic()),
    );
    items.push(
      await this.timed('Bybit (private)', () => this.checkBybitPrivate()),
    );
    items.push(
      await this.timed('Binance fallback', () => this.checkBinancePublic()),
    );
    items.push(await this.timed('GigaChat', () => this.checkGigaChat()));
    items.push(await this.timed('Oracle USDT→RUB', () => this.checkOracle()));
    items.push(await this.timed('Config / банк', () => this.checkConfig()));

    const hasFail = items.some((i) => i.status === 'fail');
    const hasWarn = items.some((i) => i.status === 'warn');
    const overall: HealthStatus = hasFail ? 'fail' : hasWarn ? 'warn' : 'ok';
    return { overall, items, takenMs: Date.now() - t0 };
  }

  private async timed(
    name: string,
    fn: () => Promise<{ status: HealthStatus; detail: string }>,
  ): Promise<HealthItem> {
    const t0 = Date.now();
    try {
      const r = await Promise.race([
        fn(),
        new Promise<{ status: HealthStatus; detail: string }>((_, reject) =>
          setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS),
        ),
      ]);
      return {
        name,
        status: r.status,
        detail: r.detail,
        latencyMs: Date.now() - t0,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        name,
        status: 'fail',
        detail: msg,
        latencyMs: Date.now() - t0,
      };
    }
  }

  private async checkPostgres(): Promise<{
    status: HealthStatus;
    detail: string;
  }> {
    await this.drizzle.db.execute(sql`SELECT 1`);
    return { status: 'ok', detail: 'SELECT 1 ok' };
  }

  private async checkRedis(): Promise<{
    status: HealthStatus;
    detail: string;
  }> {
    const client = this.redis.getClient();
    if (!client) return { status: 'warn', detail: 'redis disabled' };
    const pong = await client.ping();
    return { status: pong === 'PONG' ? 'ok' : 'warn', detail: pong };
  }

  private async checkBybitPublic(): Promise<{
    status: HealthStatus;
    detail: string;
  }> {
    const t = await this.bybit.getTicker24h('BTCUSDT');
    if (!t.ok) return { status: 'fail', detail: t.error };
    return {
      status: 'ok',
      detail: `BTCUSDT last=${t.lastPrice} chg=${t.priceChangePercent.toFixed(2)}%`,
    };
  }

  private async checkBybitPrivate(): Promise<{
    status: HealthStatus;
    detail: string;
  }> {
    const key = this.config.get<string>('bybit.apiKey')?.trim() ?? '';
    const sec = this.config.get<string>('bybit.apiSecret')?.trim() ?? '';
    if (!key || !sec) {
      return { status: 'warn', detail: 'ключи не заданы' };
    }
    const b = await this.bybit.getBalances();
    if (!b.ok) return { status: 'fail', detail: b.error };
    return {
      status: 'ok',
      detail: `активов: ${b.balances.length}`,
    };
  }

  private async checkBinancePublic(): Promise<{
    status: HealthStatus;
    detail: string;
  }> {
    const r = await this.binancePublic.getKlines({
      symbol: 'BTCUSDT',
      interval: '1h',
      limit: 1,
    });
    if (!r.ok) return { status: 'warn', detail: r.error };
    const raw = (r.data[0] as unknown[] | undefined)?.[4];
    const close =
      typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '—';
    return { status: 'ok', detail: `BTCUSDT close=${close}` };
  }

  private async checkGigaChat(): Promise<{
    status: HealthStatus;
    detail: string;
  }> {
    const enabled = this.config.get<boolean>('ai.gigachat.enabled') ?? false;
    const auth = this.config.get<string>('ai.gigachat.auth')?.trim() ?? '';
    if (!enabled || !auth) {
      return { status: 'warn', detail: 'выключен или нет GIGA_AUTH' };
    }
    const r = await this.ai.ping();
    if (r.ok) return { status: 'ok', detail: `${r.latencyMs}ms` };
    return { status: 'fail', detail: r.reason ?? 'unknown' };
  }

  private async checkOracle(): Promise<{
    status: HealthStatus;
    detail: string;
  }> {
    const r = await this.oracle.getUsdtRub();
    if (!(r.rate > 0)) return { status: 'fail', detail: 'rate=0' };
    const status: HealthStatus = r.source === 'static' ? 'warn' : 'ok';
    return {
      status,
      detail: `${r.rate.toFixed(2)} ₽ (${r.source}, age ${r.ageSeconds}s)`,
    };
  }

  private async checkConfig(): Promise<{
    status: HealthStatus;
    detail: string;
  }> {
    const inited = await this.bank.isInitialized();
    if (!inited) {
      return { status: 'warn', detail: 'банк не задан — /bank set <сумма>' };
    }
    const snap = await this.bank.getSnapshot();
    return {
      status: 'ok',
      detail: `банк ${snap.currentRub != null ? snap.currentRub.toFixed(2) : '—'} ₽`,
    };
  }
}
