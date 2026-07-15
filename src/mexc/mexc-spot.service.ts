import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosError } from 'axios';
import { createHmac } from 'crypto';
import { floorToDecimals, type LotSizeFilter } from './spot-roundtrip.util';

/** Ошибка MEXC (Binance-совместимый формат): { code, msg }. */
interface MexcErrorEnvelope {
  code?: number;
  msg?: string;
}

/**
 * Подпись MEXC Spot: HMAC_SHA256(secret, queryString), hex в нижнем регистре.
 * queryString — те же параметры (включая timestamp/recvWindow), что уходят в
 * запросе, в том же порядке. Проще схемы Bybit: без доп. префикса ts+key+recvWindow.
 */
export function signMexc(secret: string, queryString: string): string {
  return createHmac('sha256', secret).update(queryString).digest('hex');
}

/**
 * Стабильный queryString: URL-encoded значения (спецсимволы в подписи должны
 * совпадать с фактически отправленным запросом — см. документацию MEXC), разделитель &,
 * без сортировки ключей.
 */
export function toQueryString(params: Record<string, string | number>): string {
  return Object.keys(params)
    .map((k) => `${k}=${encodeURIComponent(params[k])}`)
    .join('&');
}

/** Ошибка рассинхрона времени MEXC (Binance-код -1021, вне recvWindow). */
function isMexcTimeError(err: MexcErrorEnvelope | null): boolean {
  if (!err) return false;
  if (err.code === -1021) return true;
  const m = err.msg ?? '';
  return m.includes('recvWindow') || m.includes('Timestamp for this request');
}

/**
 * Карта известных ошибок MEXC → категория + признак ретраебельности.
 * retryable=true не значит «повторить прямо сейчас» — вызывающий код решает сам
 * (тайм-синк уже ретраится внутри ensureServerTime); здесь — только диагностика,
 * чтобы в логах/аудите различать «подпись невалидна» от «нет средств» от «шаг цены».
 */
export function classifyMexcError(err: MexcErrorEnvelope | null): {
  retryable: boolean;
  category:
    | 'signature'
    | 'balance'
    | 'rate_limit'
    | 'scale'
    | 'oversold'
    | 'time_sync'
    | 'unknown';
} {
  if (!err) return { retryable: false, category: 'unknown' };
  const msg = (err.msg ?? '').toLowerCase();
  if (isMexcTimeError(err)) return { retryable: true, category: 'time_sync' };
  if (err.code === 700002 || msg.includes('signature')) {
    return { retryable: false, category: 'signature' };
  }
  if (
    err.code === 30004 ||
    msg.includes('insufficient') ||
    msg.includes('balance')
  ) {
    return { retryable: false, category: 'balance' };
  }
  if (err.code === 429 || err.code === 418) {
    return { retryable: true, category: 'rate_limit' };
  }
  if (msg.includes('amount scale is invalid')) {
    return { retryable: false, category: 'scale' };
  }
  if (msg.includes('oversold')) {
    return { retryable: false, category: 'oversold' };
  }
  return { retryable: false, category: 'unknown' };
}

export type SpotMarketOrderResult =
  | { ok: true; data: Record<string, unknown> }
  | {
      ok: false;
      error: string;
      code?: number;
      /** Категория ошибки из classifyMexcError — для диагностики в аудите/логах. */
      category?: ReturnType<typeof classifyMexcError>['category'];
    };

/** Ответ, эквивалентный GET /api/v3/ticker/24hr (нормализован). */
export type SpotTicker24hrResult =
  | {
      ok: true;
      lastPrice: number;
      priceChangePercent: number;
      highPrice: number;
      lowPrice: number;
      volume: number;
    }
  | { ok: false; error: string };

interface MexcTickerRow {
  symbol?: string;
  lastPrice?: string;
  priceChangePercent?: string;
  highPrice?: string;
  lowPrice?: string;
  volume?: string;
  quoteVolume?: string;
}

interface MexcBalance {
  asset?: string;
  free?: string;
  locked?: string;
}

interface MexcOrderFill {
  price?: string;
  qty?: string;
  commission?: string;
  commissionAsset?: string;
}

interface MexcOrderRow {
  orderId?: string;
  status?: string;
  executedQty?: string;
  cummulativeQuoteQty?: string;
  fills?: MexcOrderFill[];
}

/**
 * Исход запроса филла:
 * - filled — ордер исполнен (есть количество и сумма);
 * - empty — биржа завершила ордер без исполнения (CANCELED/REJECTED/EXPIRED) —
 *   деньги не потрачены;
 * - unknown — подтверждение не получено: считать ордер НЕИЗВЕСТНЫМ, а не пустым.
 */
export type SpotOrderFillOutcome = 'filled' | 'empty' | 'unknown';

export interface SpotOrderFill {
  cumExecQty: string;
  cumExecValue: string;
  avgPrice: string;
  orderStatus: string;
  /** Суммарная комиссия ордера: для spot BUY — в base-монете, для SELL — в quote. */
  cumExecFee: string;
  outcome: SpotOrderFillOutcome;
  /** Причина последней неудачной попытки опроса при outcome='unknown' (для логов/аудита). */
  diagnostic?: string;
}

/** Статусы MEXC, при которых ордер завершён без исполнения. */
const TERMINAL_EMPTY_STATUSES = new Set(['CANCELED', 'REJECTED', 'EXPIRED']);

type GetLotSizeFilterResult =
  | {
      ok: true;
      lot: LotSizeFilter;
      minNotionalQuote: number;
      baseAsset: string;
      quoteAsset: string;
      /** Кол-во знаков после запятой, допустимое MEXC для quoteOrderQty (scale). */
      quoteAssetPrecision: number;
      /** Доля (не проценты), например 0.0005 = 0.05%. Живьём подтверждено на MEXC. */
      takerCommissionRate?: number;
      /** Результат отдан из кэша (валидные — 1ч), а не свежим запросом. */
      cached?: boolean;
    }
  | { ok: false; error: string; cached?: boolean };

@Injectable()
export class MexcSpotService {
  private readonly log = new Logger(MexcSpotService.name);

  /** Смещение serverTime − Date.now() из GET /api/v3/time. */
  private serverTimeOffsetMs = 0;

  private lastServerSyncAt = 0;

  private syncPromise: Promise<void> | null = null;

  /** epoch(ms), до которого не бьём MEXC — выставляется по 429/418 (см. rateLimitGuard). */
  private rateLimitedUntil = 0;

  /**
   * Кэш getLotSizeFilter по символу: валидные результаты — EXCHANGE_INFO_TTL_MS,
   * невалидные (символ не найден/битые фильтры) — EXCHANGE_INFO_ERROR_TTL_MS.
   * Снимает и лишние запросы exchangeInfo на каждый тик, и повторный WARN-спам
   * по одним и тем же «битым» символам (см. lot_filter_failed в аудите).
   */
  private readonly exchangeInfoCache = new Map<
    string,
    { expiresAt: number; result: GetLotSizeFilterResult }
  >();
  private readonly EXCHANGE_INFO_TTL_MS = 60 * 60_000;
  private readonly EXCHANGE_INFO_ERROR_TTL_MS = 15 * 60_000;

  constructor(private readonly config: ConfigService) {}

  private getBaseUrl(): string {
    return (
      this.config.get<string>('mexc.spotBaseUrl') ?? 'https://api.mexc.com'
    );
  }

  private getCredentials(): { key: string; secret: string } | null {
    const key = this.config.get<string>('mexc.apiKey');
    const secret = this.config.get<string>('mexc.apiSecret');
    if (!key?.trim() || !secret?.trim()) return null;
    return { key: key.trim(), secret: secret.trim() };
  }

  /** Есть ли ключи для подписанных запросов Spot. */
  spotExecutionAllowed(): boolean {
    return this.getCredentials() != null;
  }

  private recvWindow(): number {
    return this.config.get<number>('mexc.recvWindowMs') ?? 5_000;
  }

  /** Timestamp для подписи: по часам MEXC, не только по локальным. */
  private signedTimestamp(): number {
    return Date.now() + this.serverTimeOffsetMs;
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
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

  /** Синхронизация с GET /api/v3/time; кэш ~1 мин, при ошибке -1021 — принудительно. */
  private async ensureServerTime(force = false): Promise<void> {
    const now = Date.now();
    if (
      !force &&
      now - this.lastServerSyncAt < 60_000 &&
      this.lastServerSyncAt > 0
    ) {
      return;
    }
    if (this.syncPromise) {
      await this.syncPromise;
      return;
    }
    this.syncPromise = (async () => {
      const guard = this.rateLimitGuard();
      if (guard) {
        this.log.warn(guard);
        return;
      }
      const base = this.getBaseUrl().replace(/\/$/, '');
      // Разовый таймаут не должен срывать ордер — 2 попытки с коротким бэкоффом.
      const attempts = 2;
      for (let i = 0; i < attempts; i++) {
        try {
          const res = await axios.get(`${base}/api/v3/time`, {
            timeout: 10_000,
            validateStatus: () => true,
          });
          this.noteRateLimit(res.status, res.headers);
          if (res.status >= 200 && res.status < 300) {
            const serverTime = (res.data as { serverTime?: number }).serverTime;
            if (typeof serverTime === 'number') {
              this.serverTimeOffsetMs = serverTime - Date.now();
              this.lastServerSyncAt = Date.now();
              return;
            }
          }
          this.log.warn(
            `GET /api/v3/time неожиданный ответ: HTTP ${res.status}`,
          );
        } catch (e) {
          this.log.warn(
            `GET /api/v3/time (попытка ${i + 1}/${attempts}): ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        if (i < attempts - 1) await this.sleep(400);
      }
    })();
    try {
      await this.syncPromise;
    } finally {
      this.syncPromise = null;
    }
  }

  /** Подписанный queryString: params + timestamp/recvWindow + signature. */
  private signedQuery(
    cred: { key: string; secret: string },
    params: Record<string, string | number>,
  ): string {
    const full: Record<string, string | number> = {
      ...params,
      recvWindow: this.recvWindow(),
      timestamp: this.signedTimestamp(),
    };
    const qs = toQueryString(full);
    const signature = signMexc(cred.secret, qs);
    return `${qs}&signature=${signature}`;
  }

  /**
   * Рыночный ордер Spot.
   * BUY — по quoteOrderQty (USDT).
   * SELL — по quantity (базовый актив).
   * Ответ create НЕ содержит executedQty/cummulativeQuoteQty (создание
   * асинхронно) → детали филла добираются через fetchOrderFill.
   */
  async placeMarketOrder(params: {
    symbol: string;
    side: 'BUY' | 'SELL';
    quoteOrderQty?: number;
    quantity?: number;
  }): Promise<SpotMarketOrderResult> {
    const cred = this.getCredentials();
    if (!cred) {
      return { ok: false, error: 'Нет MEXC_API_KEY / MEXC_API_SECRET' };
    }
    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };

    const base: Record<string, string | number> = {
      symbol: params.symbol,
      side: params.side,
      type: 'MARKET',
    };
    if (params.side === 'BUY') {
      // P2.1 (SELL_FIX_PLAN §4): caller может задать base-quantity вместо
      // quoteOrderQty (меньше пыли от грубого stepSize) — приоритет у quantity,
      // если передан явно; quoteOrderQty остаётся дефолтным путём.
      if (params.quantity != null && params.quantity > 0) {
        const qty = floorToDecimals(params.quantity, 8);
        if (qty <= 0) {
          return { ok: false, error: 'BUY: quantity после округления ≤ 0' };
        }
        base.quantity = qty;
      } else {
        if (params.quoteOrderQty == null || params.quoteOrderQty <= 0) {
          return {
            ok: false,
            error: 'BUY требует quoteOrderQty > 0 или quantity > 0',
          };
        }
        // floor, не round: toFixed(8) мог округлить ВВЕРХ последний знак и увести
        // сумму за пределы scale, допустимого для символа (caller уже floor'ит по
        // quoteAssetPrecision — здесь лишь защитный повторный floor, не toFixed).
        const qty = floorToDecimals(params.quoteOrderQty, 8);
        if (qty <= 0) {
          return {
            ok: false,
            error: 'BUY: quoteOrderQty после округления ≤ 0',
          };
        }
        base.quoteOrderQty = qty;
      }
    } else {
      if (params.quantity == null || params.quantity <= 0) {
        return { ok: false, error: 'SELL требует quantity > 0' };
      }
      const qty = floorToDecimals(params.quantity, 8);
      if (qty <= 0) {
        return { ok: false, error: 'SELL: quantity после округления ≤ 0' };
      }
      base.quantity = qty;
    }

    await this.ensureServerTime();
    const url = `${this.getBaseUrl().replace(/\/$/, '')}/api/v3/order`;

    const doPost = async () => {
      const qs = this.signedQuery(cred, base);
      const res = await axios.post(`${url}?${qs}`, null, {
        headers: {
          'X-MEXC-APIKEY': cred.key,
          'Content-Type': 'application/json',
        },
        timeout: 30_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(res.status, res.headers);
      return res;
    };

    try {
      let res = await doPost();
      let err = res.data as MexcErrorEnvelope;
      if ((res.status < 200 || res.status >= 300) && isMexcTimeError(err)) {
        this.lastServerSyncAt = 0;
        await this.ensureServerTime(true);
        res = await doPost();
        err = res.data as MexcErrorEnvelope;
      }
      if (res.status >= 200 && res.status < 300) {
        const orderId = (res.data as { orderId?: string | number })?.orderId;
        if (orderId == null) {
          return { ok: false, error: 'MEXC не вернул orderId' };
        }
        const fill = await this.fetchOrderFill(
          cred,
          params.symbol,
          String(orderId),
          params.side,
        );
        return {
          ok: true,
          data: {
            orderId: String(orderId),
            executedQty: fill.cumExecQty,
            cummulativeQuoteQty: fill.cumExecValue,
            avgPrice: fill.avgPrice,
            status: fill.orderStatus,
            cumExecFee: fill.cumExecFee,
            fillOutcome: fill.outcome,
            diagnostic: fill.diagnostic,
          },
        };
      }
      return {
        ok: false,
        error: err?.msg ?? `HTTP ${res.status}`,
        code: err?.code,
        category: classifyMexcError(err).category,
      };
    } catch (e) {
      const axErr = e as AxiosError<MexcErrorEnvelope>;
      const data = axErr.response?.data;
      return {
        ok: false,
        error: data?.msg ?? axErr.message ?? 'Unknown error',
        code: data?.code,
        category: classifyMexcError(data ?? null).category,
      };
    }
  }

  /**
   * Добор деталей исполнения market-ордера: создание асинхронно, поэтому
   * поллим GET /api/v3/order, пока не увидим executedQty > 0.
   * Если так и не дождались — возвращаем нули с orderId (позиция не теряется:
   * вызывающий фиксирует ордер и может добрать филл на следующем тике).
   */
  /**
   * GET /api/v3/order (Query Order) НЕ содержит fills[] (подтверждено доком
   * MEXC — только Query Order отличается от Binance в этом) → cumExecFee из
   * него всегда 0. Фолбэк: оценить комиссию по живому takerCommission из
   * exchangeInfo (см. A0.2 аудита). BUY — комиссия в base-монете (execQty),
   * SELL — в quote (quoteQty). Если ставку получить не удалось — 0, как раньше.
   */
  private async estimateFee(
    symbol: string,
    side: 'BUY' | 'SELL',
    execQty: number,
    quoteQty: number,
  ): Promise<number> {
    const filter = await this.getLotSizeFilter(symbol);
    if (!filter.ok || filter.takerCommissionRate == null) return 0;
    const base = side === 'BUY' ? execQty : quoteQty;
    return base * filter.takerCommissionRate;
  }

  private async fetchOrderFill(
    cred: { key: string; secret: string },
    symbol: string,
    orderId: string,
    side: 'BUY' | 'SELL',
  ): Promise<SpotOrderFill> {
    const attempts = 10;
    let lastError: string | null = null;
    for (let i = 0; i < attempts; i++) {
      const { row, error } = await this.queryOrder(cred, symbol, orderId);
      if (error) {
        lastError = error;
        this.log.debug(
          `queryOrder ${orderId} (${symbol}) попытка ${i + 1}/${attempts}: ${error}`,
        );
      }
      if (row) {
        const execQty = Number(row.executedQty ?? '0');
        if (execQty > 0) {
          const quoteQty = row.cummulativeQuoteQty ?? '0';
          const avgPrice =
            execQty > 0 && Number(quoteQty) > 0
              ? String(Number(quoteQty) / execQty)
              : '';
          let cumExecFee = (row.fills ?? []).reduce(
            (sum, f) => sum + (Number(f.commission ?? '0') || 0),
            0,
          );
          if (cumExecFee === 0) {
            cumExecFee = await this.estimateFee(
              symbol,
              side,
              execQty,
              Number(quoteQty) || 0,
            );
          }
          return {
            cumExecQty: row.executedQty ?? '0',
            cumExecValue: quoteQty,
            avgPrice,
            orderStatus: row.status ?? '',
            cumExecFee: String(cumExecFee),
            outcome: 'filled',
          };
        }
        // Ордер завершён без исполнения — деньги не списаны, это не «нули по таймауту».
        if (TERMINAL_EMPTY_STATUSES.has(row.status ?? '')) {
          return {
            cumExecQty: '0',
            cumExecValue: '0',
            avgPrice: '',
            orderStatus: row.status ?? '',
            cumExecFee: '0',
            outcome: 'empty',
          };
        }
      }
      // Экспоненциальный backoff: суммарно ≈ 15 с ожидания филла.
      await this.sleep(Math.min(2_000, Math.round(300 * 1.35 ** i)));
    }
    this.log.warn(
      `Филл ордера ${orderId} (${symbol}) не подтверждён за ${attempts} попыток — outcome=unknown` +
        (lastError ? `, последняя ошибка: ${lastError}` : ''),
    );
    return {
      cumExecQty: '0',
      cumExecValue: '0',
      avgPrice: '',
      orderStatus: '',
      cumExecFee: '0',
      outcome: 'unknown',
      diagnostic: lastError ?? undefined,
    };
  }

  /**
   * Публичная досверка филла по orderId — для reconciliation на следующих тиках,
   * когда placeMarketOrder вернул fillOutcome=unknown.
   */
  async getOrderFill(
    symbol: string,
    orderId: string,
    side: 'BUY' | 'SELL',
  ): Promise<{ ok: false; error: string } | ({ ok: true } & SpotOrderFill)> {
    const cred = this.getCredentials();
    if (!cred) {
      return { ok: false, error: 'Нет MEXC_API_KEY / MEXC_API_SECRET' };
    }
    const fill = await this.fetchOrderFill(cred, symbol, orderId, side);
    return { ok: true, ...fill };
  }

  private async queryOrder(
    cred: { key: string; secret: string },
    symbol: string,
    orderId: string,
  ): Promise<{ row: MexcOrderRow | null; error: string | null }> {
    const guardMsg = this.rateLimitGuard();
    if (guardMsg) return { row: null, error: guardMsg };
    const base = this.getBaseUrl().replace(/\/$/, '');
    try {
      await this.ensureServerTime();
      const qs = this.signedQuery(cred, { symbol, orderId });
      const res = await axios.get(`${base}/api/v3/order?${qs}`, {
        headers: { 'X-MEXC-APIKEY': cred.key },
        timeout: 15_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(res.status, res.headers);
      if (res.status >= 200 && res.status < 300) {
        return { row: res.data as MexcOrderRow, error: null };
      }
      const err = res.data as MexcErrorEnvelope;
      return {
        row: null,
        error: `HTTP ${res.status}${err?.code != null ? ` code=${err.code}` : ''}${err?.msg ? ` msg=${err.msg}` : ''}`,
      };
    } catch (e) {
      const axErr = e as AxiosError<MexcErrorEnvelope>;
      if (axErr.response) {
        const err = axErr.response.data;
        return {
          row: null,
          error: `HTTP ${axErr.response.status}${err?.code != null ? ` code=${err.code}` : ''}${err?.msg ? ` msg=${err.msg}` : ''}`,
        };
      }
      return { row: null, error: axErr.message ?? 'network_error' };
    }
  }

  /** Балансы Spot-аккаунта (GET /api/v3/account), нормализованы под общий контракт. */
  async getAccountBalances(): Promise<
    | {
        ok: true;
        balances: Array<{ asset: string; free: string; locked: string }>;
      }
    | { ok: false; error: string }
  > {
    const cred = this.getCredentials();
    if (!cred) {
      return { ok: false, error: 'Нет MEXC_API_KEY / MEXC_API_SECRET' };
    }
    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };
    const base = this.getBaseUrl().replace(/\/$/, '');

    const fetchOnce = async () => {
      await this.ensureServerTime();
      const qs = this.signedQuery(cred, {});
      const res = await axios.get(`${base}/api/v3/account?${qs}`, {
        headers: { 'X-MEXC-APIKEY': cred.key },
        timeout: 30_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(res.status, res.headers);
      return res;
    };

    try {
      let res = await fetchOnce();
      let err = res.data as MexcErrorEnvelope;
      if ((res.status < 200 || res.status >= 300) && isMexcTimeError(err)) {
        this.lastServerSyncAt = 0;
        await this.ensureServerTime(true);
        res = await fetchOnce();
        err = res.data as MexcErrorEnvelope;
      }
      if (res.status >= 200 && res.status < 300) {
        const data = res.data as { balances?: MexcBalance[] };
        const balances = (data.balances ?? []).map((b) => ({
          asset: b.asset ?? '',
          free: b.free ?? '0',
          locked: b.locked ?? '0',
        }));
        return { ok: true, balances };
      }
      return { ok: false, error: err?.msg ?? `HTTP ${res.status}` };
    } catch (e) {
      const axErr = e as AxiosError<MexcErrorEnvelope>;
      return {
        ok: false,
        error: axErr.response?.data?.msg ?? axErr.message ?? 'Unknown error',
      };
    }
  }

  /** Все цены Spot одним запросом (GET /api/v3/ticker/price без symbol). */
  private async getAllTickerPrices(): Promise<
    { ok: true; prices: Map<string, number> } | { ok: false; error: string }
  > {
    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };
    const base = this.getBaseUrl().replace(/\/$/, '');
    try {
      const res = await axios.get(`${base}/api/v3/ticker/price`, {
        timeout: 20_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(res.status, res.headers);
      if (res.status < 200 || res.status >= 300) {
        const err = res.data as MexcErrorEnvelope;
        return { ok: false, error: err?.msg ?? `HTTP ${res.status}` };
      }
      const rows = res.data as Array<{ symbol?: string; price?: string }>;
      if (!Array.isArray(rows)) {
        return { ok: false, error: 'Неожиданный ответ ticker/price' };
      }
      const prices = new Map<string, number>();
      for (const r of rows) {
        const n = r.price != null ? parseFloat(r.price) : NaN;
        if (r.symbol && Number.isFinite(n) && n > 0) prices.set(r.symbol, n);
      }
      return { ok: true, prices };
    } catch (e) {
      const err = e as AxiosError<MexcErrorEnvelope>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /**
   * Эквити всего Spot-счёта в USDT — база для статистики банка. MEXC не отдаёт
   * готовый totalEquity (в отличие от Bybit UNIFIED), поэтому считаем по ВСЕМ
   * активам: баланс × цена к USDT (фолбэк через *BTC-пару). Активы без пары —
   * пыль/делистинг — пропускаем.
   */
  async getSpotEquityUsdt(): Promise<
    { ok: true; equityUsdt: number } | { ok: false; error: string }
  > {
    const bal = await this.getAccountBalances();
    if (!bal.ok) return { ok: false, error: bal.error };

    const tickers = await this.getAllTickerPrices();
    if (!tickers.ok) return { ok: false, error: tickers.error };

    const { prices } = tickers;
    const btcUsdt = prices.get('BTCUSDT') ?? NaN;
    let equity = 0;

    for (const b of bal.balances) {
      const total = parseFloat(b.free) + parseFloat(b.locked);
      if (!Number.isFinite(total) || total <= 0) continue;

      if (b.asset === 'USDT') {
        equity += total;
        continue;
      }
      const direct = prices.get(`${b.asset}USDT`);
      if (direct != null) {
        equity += total * direct;
        continue;
      }
      const viaBtc = prices.get(`${b.asset}BTC`);
      if (viaBtc != null && Number.isFinite(btcUsdt)) {
        equity += total * viaBtc * btcUsdt;
        continue;
      }
      this.log.debug(
        `getSpotEquityUsdt: актив ${b.asset} пропущен из подсчёта эквити (нет пары *USDT/*BTC), total=${total}`,
      );
    }

    return { ok: true, equityUsdt: Number(equity.toFixed(8)) };
  }

  /** Публичный тикер (без ключей). */
  async getTickerPrice(
    symbol: string,
  ): Promise<{ ok: true; price: number } | { ok: false; error: string }> {
    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };
    const base = this.getBaseUrl().replace(/\/$/, '');
    const sym = symbol.trim().toUpperCase();
    try {
      const res = await axios.get(`${base}/api/v3/ticker/price`, {
        params: { symbol: sym },
        timeout: 15_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(res.status, res.headers);
      if (res.status >= 200 && res.status < 300) {
        const p = (res.data as { price?: string }).price;
        const n = p != null ? parseFloat(String(p)) : NaN;
        if (Number.isFinite(n) && n > 0) {
          return { ok: true, price: n };
        }
      }
      const err = res.data as MexcErrorEnvelope;
      return { ok: false, error: err?.msg ?? `HTTP ${res.status}` };
    } catch (e) {
      const err = e as AxiosError<MexcErrorEnvelope>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /**
   * Публичная сводка 24h по символу (GET /api/v3/ticker/24hr). Важно: у MEXC
   * (в отличие от настоящего Binance) priceChangePercent — ДОЛЯ (0.05 = 5%),
   * а не готовый процент — проверено вживую на SOLUSDT, поэтому ×100.
   */
  async getTicker24hr(symbol: string): Promise<SpotTicker24hrResult> {
    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };
    const base = this.getBaseUrl().replace(/\/$/, '');
    const sym = symbol.trim().toUpperCase();
    try {
      const res = await axios.get(`${base}/api/v3/ticker/24hr`, {
        params: { symbol: sym },
        timeout: 15_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(res.status, res.headers);
      if (res.status >= 200 && res.status < 300) {
        const d = res.data as MexcTickerRow;
        const lastPrice = d.lastPrice != null ? parseFloat(d.lastPrice) : NaN;
        const priceChangePercent =
          d.priceChangePercent != null
            ? parseFloat(d.priceChangePercent) * 100
            : NaN;
        const highPrice = d.highPrice != null ? parseFloat(d.highPrice) : NaN;
        const lowPrice = d.lowPrice != null ? parseFloat(d.lowPrice) : NaN;
        const volume = d.volume != null ? parseFloat(d.volume) : NaN;
        if (
          Number.isFinite(lastPrice) &&
          lastPrice > 0 &&
          Number.isFinite(priceChangePercent) &&
          Number.isFinite(highPrice) &&
          Number.isFinite(lowPrice) &&
          Number.isFinite(volume)
        ) {
          return {
            ok: true,
            lastPrice,
            priceChangePercent,
            highPrice,
            lowPrice,
            volume,
          };
        }
      }
      const err = res.data as MexcErrorEnvelope;
      return { ok: false, error: err?.msg ?? `HTTP ${res.status}` };
    } catch (e) {
      const err = e as AxiosError<MexcErrorEnvelope>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /**
   * LOT_SIZE / min notional для символа (GET /api/v3/exchangeInfo). У MEXC нет
   * отдельного объекта LOT_SIZE-фильтра (в отличие от Binance/Bybit) — шаг и
   * минимальный лот заданы полем baseSizePrecision прямо на символе, минимальный
   * notional — quoteAmountPrecision. Проверено на SOLUSDT.
   */
  async getLotSizeFilter(symbol: string): Promise<GetLotSizeFilterResult> {
    const sym = symbol.trim().toUpperCase();

    const cached = this.exchangeInfoCache.get(sym);
    if (cached && cached.expiresAt > Date.now()) {
      return { ...cached.result, cached: true };
    }

    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };
    const base = this.getBaseUrl().replace(/\/$/, '');
    const defaultMinNotional = 5;

    const cacheError = (error: string): GetLotSizeFilterResult => {
      const result: GetLotSizeFilterResult = { ok: false, error };
      this.exchangeInfoCache.set(sym, {
        expiresAt: Date.now() + this.EXCHANGE_INFO_ERROR_TTL_MS,
        result,
      });
      return result;
    };

    try {
      const res = await axios.get(`${base}/api/v3/exchangeInfo`, {
        params: { symbol: sym },
        timeout: 15_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(res.status, res.headers);
      if (res.status < 200 || res.status >= 300) {
        const err = res.data as MexcErrorEnvelope;
        // Сетевые/HTTP ошибки не блэклистим — транзиентны, ретраим на след. тике.
        return { ok: false, error: err?.msg ?? `HTTP ${res.status}` };
      }
      const data = res.data as {
        symbols?: Array<{
          symbol: string;
          baseAsset?: string;
          quoteAsset?: string;
          baseSizePrecision?: string;
          /** Кол-во знаков после запятой базового актива — фолбэк для шага лота. */
          baseAssetPrecision?: number;
          quoteAmountPrecision?: string;
          /** minNotional именно для MARKET-ордеров (бот шлёт только MARKET). */
          quoteAmountPrecisionMarket?: string;
          quoteAssetPrecision?: number;
          takerCommission?: string;
        }>;
      };
      const s = data.symbols?.find((x) => x.symbol === sym);
      if (!s) {
        return cacheError(`Символ ${sym} не найден в exchangeInfo`);
      }

      // Шаг лота: baseSizePrecision → фолбэк baseAssetPrecision → фолбэк 1
      // (целые единицы — консервативно: SELL просто округлится к меньшему).
      let step =
        s.baseSizePrecision != null ? parseFloat(s.baseSizePrecision) : NaN;
      if (!(Number.isFinite(step) && step > 0)) {
        if (
          typeof s.baseAssetPrecision === 'number' &&
          s.baseAssetPrecision >= 0
        ) {
          step = 10 ** -s.baseAssetPrecision;
          this.log.warn(
            `exchangeInfo: baseSizePrecision невалиден для ${sym}, fallback на baseAssetPrecision=${s.baseAssetPrecision} → step=${step}`,
          );
        } else {
          step = 1;
          this.log.warn(
            `exchangeInfo: baseSizePrecision и baseAssetPrecision недоступны для ${sym}, fallback step=1`,
          );
        }
      }

      // minNotional: для MARKET-ордеров — quoteAmountPrecisionMarket, иначе
      // фолбэк на quoteAmountPrecision (LIMIT), иначе дефолт.
      const rawMarketN =
        s.quoteAmountPrecisionMarket != null
          ? parseFloat(s.quoteAmountPrecisionMarket)
          : NaN;
      const rawLimitN =
        s.quoteAmountPrecision != null
          ? parseFloat(s.quoteAmountPrecision)
          : NaN;
      const rawN =
        Number.isFinite(rawMarketN) && rawMarketN > 0 ? rawMarketN : rawLimitN;
      const quoteAsset = (s.quoteAsset ?? 'USDT').trim();
      const baseAsset = (s.baseAsset ?? '').trim();
      const minNotionalQuote =
        Number.isFinite(rawN) && rawN > 0 ? rawN : defaultMinNotional;
      if (!(Number.isFinite(rawN) && rawN > 0)) {
        this.log.debug(
          `exchangeInfo: quoteAmountPrecisionMarket/quoteAmountPrecision не найден для ${sym}, используем ${defaultMinNotional} (${quoteAsset})`,
        );
      }
      if (!baseAsset) {
        return cacheError(`baseAsset не задан для ${sym}`);
      }
      const takerCommissionRate =
        s.takerCommission != null ? parseFloat(s.takerCommission) : NaN;
      // quoteAssetPrecision — кол-во знаков после запятой для quoteOrderQty.
      // Без него MEXC отвечает 'amount scale is invalid' на слишком дробную сумму.
      const quoteAssetPrecision =
        Number.isFinite(s.quoteAssetPrecision) &&
        (s.quoteAssetPrecision as number) >= 0
          ? (s.quoteAssetPrecision as number)
          : 8;
      // Отдельного minQty у MEXC нет — минимум равен шагу лота.
      const result: GetLotSizeFilterResult = {
        ok: true,
        lot: { minQty: step, stepSize: step },
        minNotionalQuote,
        baseAsset,
        quoteAsset,
        quoteAssetPrecision,
        takerCommissionRate: Number.isFinite(takerCommissionRate)
          ? takerCommissionRate
          : undefined,
      };
      this.exchangeInfoCache.set(sym, {
        expiresAt: Date.now() + this.EXCHANGE_INFO_TTL_MS,
        result,
      });
      return result;
    } catch (e) {
      const err = e as AxiosError<MexcErrorEnvelope>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }

  /**
   * Вселенная спота для сканера: все торгуемые *USDT-пары с оборотом 24ч.
   * Два публичных запроса: exchangeInfo (список торгуемых) + ticker/24hr (обороты).
   */
  async getUsdtSpotUniverse(): Promise<
    | { ok: true; tickers: Array<{ symbol: string; quoteVolume: number }> }
    | { ok: false; error: string }
  > {
    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };
    const base = this.getBaseUrl().replace(/\/$/, '');
    try {
      const infoRes = await axios.get(`${base}/api/v3/exchangeInfo`, {
        timeout: 20_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(infoRes.status, infoRes.headers);
      if (infoRes.status < 200 || infoRes.status >= 300) {
        const err = infoRes.data as MexcErrorEnvelope;
        return { ok: false, error: err?.msg ?? `HTTP ${infoRes.status}` };
      }
      const info = infoRes.data as {
        symbols?: Array<{
          symbol: string;
          quoteAsset?: string;
          isSpotTradingAllowed?: boolean;
          status?: string;
          tradeSideType?: number;
          permissions?: string[];
        }>;
      };
      // Roundtrip-стратегии нужны ОБЕ стороны (BUY на входе, SELL на выходе):
      // status='1' (online) и tradeSideType=1 (All) — иначе placeMarketOrder
      // может упасть именно на выходе, когда деньги уже вложены (см. A0.6 аудита).
      const tradable = new Set(
        (info.symbols ?? [])
          .filter(
            (s) =>
              s.quoteAsset === 'USDT' &&
              s.isSpotTradingAllowed !== false &&
              s.status === '1' &&
              s.tradeSideType === 1 &&
              (s.permissions == null || s.permissions.includes('SPOT')),
          )
          .map((s) => s.symbol),
      );
      if (tradable.size === 0) {
        return { ok: false, error: 'Нет торгуемых *USDT пар в exchangeInfo' };
      }

      const tickRes = await axios.get(`${base}/api/v3/ticker/24hr`, {
        timeout: 20_000,
        validateStatus: () => true,
      });
      this.noteRateLimit(tickRes.status, tickRes.headers);
      if (tickRes.status < 200 || tickRes.status >= 300) {
        const err = tickRes.data as MexcErrorEnvelope;
        return { ok: false, error: err?.msg ?? `HTTP ${tickRes.status}` };
      }
      const rows = tickRes.data as MexcTickerRow[];
      const tickers = (Array.isArray(rows) ? rows : [])
        .filter((r): r is MexcTickerRow & { symbol: string } =>
          Boolean(r.symbol && tradable.has(r.symbol)),
        )
        .map((r) => ({
          symbol: r.symbol,
          quoteVolume: r.quoteVolume != null ? parseFloat(r.quoteVolume) : NaN,
        }))
        .filter((t) => Number.isFinite(t.quoteVolume) && t.quoteVolume > 0);

      return { ok: true, tickers };
    } catch (e) {
      const err = e as AxiosError<MexcErrorEnvelope>;
      return {
        ok: false,
        error: err.response?.data?.msg ?? err.message ?? 'Unknown error',
      };
    }
  }
}
