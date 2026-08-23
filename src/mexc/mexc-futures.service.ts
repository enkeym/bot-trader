import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { type AxiosRequestConfig } from 'axios';
import { createHmac } from 'crypto';
import { FuturesExecutionMode } from '../config/env.validation';
import type { KlineCandle } from '../market/market-stats.util';

/**
 * Клиент MEXC **contract** API (фьючерс). Это НЕ spot v3: другой хост
 * (contract.mexc.com), другая схема подписи (заголовки вместо query-параметра
 * signature) и другой формат ответов — свечи приходят колонками, а не массивом
 * массивов, поэтому `parseBinanceKline` тут неприменим.
 *
 * Все методы возвращают result-паттерн: сеть и биржа отказывают штатно, и
 * стратегия должна уметь пропустить символ, а не упасть тиком.
 *
 * Режим исполнения (`futures.executionMode`):
 * - PAPER — публичные данные читаются по-настоящему; приватное ЧТЕНИЕ работает,
 *   если ключи заданы; методы ЗАПИСИ (submitOrder/setLeverage) не уходят на
 *   биржу, а логируются и возвращают синтетический orderId. Так бумажный
 *   прогон использует настоящий рынок, но не может случайно открыть позицию.
 * - TESTNET/LIVE — всё реально; ключи обязательны (проверяется в env.validation).
 */

/** Спеки контракта — без них сайзинг в контрактах невозможен (HR-M3). */
export interface ContractDetail {
  symbol: string;
  /** Сколько базовой монеты в одном контракте (ETH_USDT → 0.01). */
  contractSize: number;
  /** Шаг цены. */
  priceUnit: number;
  /** Шаг объёма в контрактах. */
  volUnit: number;
  /** Минимальный объём в контрактах. */
  minVol: number;
  /** Максимальный объём в контрактах. */
  maxVol: number;
  maxLeverage: number;
}

export interface FuturesPositionInfo {
  symbol: string;
  side: 'long' | 'short';
  /** Объём в КОНТРАКТАХ, как его считает биржа. */
  contracts: number;
  entryPrice: number;
  leverage: number;
  liquidationPrice: number | null;
  /** Нужен для close-ордера и смены плеча по существующей позиции. */
  positionId: number | null;
  /**
   * Реализованный PnL по позиции по данным биржи. Нереализованного PnL в
   * open_positions НЕТ — он уже включён в `getAssets().equityUsdt`, именно
   * оттуда стратегия берёт свою дневную эквити (HR-M2).
   */
  realizedPnlUsdt: number;
}

export interface AccountAssets {
  /** Маржа + нереализованный PnL — то, что стратегия считает своей эквити. */
  equityUsdt: number;
  availableUsdt: number;
}

export interface SubmitOrderParams {
  symbol: string;
  side: 'long' | 'short';
  action: 'open' | 'close';
  /** Объём в контрактах (уже округлён к volUnit и проверен на minVol). */
  contracts: number;
  type: 'market' | 'limit';
  /** Обязателен для limit; для market игнорируется. */
  price?: number;
  leverage: number;
  /** Идемпотентный ключ клиента (externalOid) — сквозной с OrderIntentService. */
  clientOrderId?: string;
}

/** Тикер: марк-цена нужна для конвертации нотионала в контракты. */
export interface FuturesTicker {
  symbol: string;
  lastPrice: number;
  /** Справедливая (mark) цена — по ней биржа считает маржу и ликвидацию. */
  fairPrice: number;
}

export type FuturesResult<T> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code?: number };

/** Ответ без полезной нагрузки (важен только факт успеха). */
export type FuturesVoidResult =
  | { ok: true }
  | { ok: false; error: string; code?: number };

/** Дневные свечи — единственный интервал, который нужен сигналу. */
export type FuturesKlineInterval = '1d' | '4h' | '1h';

/**
 * Интервалы contract API названы иначе, чем на споте/Binance. Маппинг точный
 * (без «ближайших» подмен): сигнал строится на дневных барах, и молчаливая
 * подмена гранулярности сместила бы ранг относительно бэктеста.
 */
const INTERVAL_MAP: Record<FuturesKlineInterval, string> = {
  '1d': 'Day1',
  '4h': 'Hour4',
  '1h': 'Min60',
};

/**
 * Коды направления MEXC contract: 1 — открыть лонг, 2 — закрыть шорт,
 * 3 — открыть шорт, 4 — закрыть лонг. Держим таблицей, а не арифметикой по
 * side/action: перепутанный код здесь означает открытие позиции в противоположную
 * сторону вместо закрытия — самая дорогая ошибка во всём клиенте.
 */
const ORDER_SIDE_CODE: Record<
  'long' | 'short',
  Record<'open' | 'close', number>
> = {
  long: { open: 1, close: 4 },
  short: { open: 3, close: 2 },
};

/** 1 — limit, 5 — market (contract API). */
const ORDER_TYPE_CODE: Record<'market' | 'limit', number> = {
  limit: 1,
  market: 5,
};

/** openType: 1 — изолированная маржа, 2 — кросс. Стратегия торгует кроссом. */
const OPEN_TYPE_CROSS = 2;

/** positionType в ответе биржи: 1 — лонг, 2 — шорт. */
const POSITION_TYPE_LONG = 1;

/** «Requests are too frequent» — rate-limit в теле ответа при HTTP 200. */
const MEXC_TOO_FREQUENT_CODE = 510;

interface ContractEnvelope<T> {
  success?: boolean;
  code?: number;
  message?: string;
  data?: T;
}

/** Колоночный формат свечей contract API (time в СЕКУНДАХ). */
interface RawKlineColumns {
  time?: number[];
  open?: number[];
  close?: number[];
  high?: number[];
  low?: number[];
  vol?: number[];
}

@Injectable()
export class MexcFuturesService {
  private readonly log = new Logger(MexcFuturesService.name);

  /** epoch(ms), до которого не бьём биржу — выставляется по 429/418. */
  private rateLimitedUntil = 0;

  constructor(private readonly config: ConfigService) {}

  // --------------------------------------------------------------------
  // Публичные данные (работают всегда, без ключей)
  // --------------------------------------------------------------------

  async getContractDetail(
    symbol: string,
  ): Promise<FuturesResult<{ detail: ContractDetail }>> {
    const res = await this.publicGet<Record<string, unknown>>(
      '/api/v1/contract/detail',
      { symbol },
    );
    if (!res.ok) return res;
    const detail = this.parseContractDetail(res.data);
    if (!detail) {
      return {
        ok: false,
        error: `contract detail ${symbol}: неожиданный ответ`,
      };
    }
    return { ok: true, detail };
  }

  /**
   * Дневные свечи контракта. `limit` — сколько последних баров нужно; contract
   * API не принимает limit, поэтому считаем окно [start, now] сами и режем
   * хвост. Свечи приходят СТАРЫЕ→НОВЫЕ, как их ждёт сигнал.
   */
  async getKlines(
    symbol: string,
    interval: FuturesKlineInterval,
    limit: number,
  ): Promise<FuturesResult<{ candles: KlineCandle[] }>> {
    const seconds = this.intervalSeconds(interval);
    const nowSec = Math.floor(Date.now() / 1000);
    // +2 бара запаса: текущий (незакрытый) и граничный, который биржа может
    // не отдать из-за округления окна.
    const startSec = nowSec - (limit + 2) * seconds;
    const res = await this.publicGet<RawKlineColumns>(
      `/api/v1/contract/kline/${encodeURIComponent(symbol)}`,
      {
        interval: INTERVAL_MAP[interval],
        start: String(startSec),
        end: String(nowSec),
      },
    );
    if (!res.ok) return res;
    const candles = this.parseKlineColumns(res.data);
    if (candles.length === 0) {
      return { ok: false, error: `klines ${symbol}: пустой ответ` };
    }
    return { ok: true, candles: candles.slice(-limit) };
  }

  async getTicker(
    symbol: string,
  ): Promise<FuturesResult<{ ticker: FuturesTicker }>> {
    const res = await this.publicGet<Record<string, unknown>>(
      '/api/v1/contract/ticker',
      { symbol },
    );
    if (!res.ok) return res;
    const lastPrice = this.num(res.data?.lastPrice);
    const fairPrice = this.num(res.data?.fairPrice) || lastPrice;
    if (!(lastPrice > 0)) {
      return { ok: false, error: `ticker ${symbol}: нет цены` };
    }
    return { ok: true, ticker: { symbol, lastPrice, fairPrice } };
  }

  /**
   * Тикеры пачкой: `/contract/ticker` БЕЗ параметра `symbol` отдаёт весь рынок
   * одним ответом. Цикл по символам с отдельным запросом на каждый упирается в
   * code 510 («too frequent»), а он взводит глобальную паузу на 60с — то есть
   * ломает не только сам цикл, но и любой запрос данных, который пойдёт следом
   * (дневной тик в том числе). Один запрос такой пары не создаёт.
   */
  async getTickers(
    symbols: string[],
  ): Promise<FuturesResult<{ tickers: Map<string, FuturesTicker> }>> {
    const res = await this.publicGet<Record<string, unknown>[]>(
      '/api/v1/contract/ticker',
      {},
    );
    if (!res.ok) return res;
    if (!Array.isArray(res.data)) {
      return { ok: false, error: 'ticker: ожидался массив' };
    }
    const want = new Set(symbols);
    const tickers = new Map<string, FuturesTicker>();
    for (const row of res.data) {
      const symbol = typeof row?.symbol === 'string' ? row.symbol : null;
      if (symbol == null || !want.has(symbol)) continue;
      const lastPrice = this.num(row.lastPrice);
      const fairPrice = this.num(row.fairPrice) || lastPrice;
      if (!(lastPrice > 0)) continue;
      tickers.set(symbol, { symbol, lastPrice, fairPrice });
    }
    return { ok: true, tickers };
  }

  /**
   * Текущая ставка фандинга. По долларно-нейтральному портфелю нетто около
   * нуля, но в PnL она входит и логируется.
   */
  async getFundingRate(
    symbol: string,
  ): Promise<FuturesResult<{ rate: number; nextAt: number }>> {
    const res = await this.publicGet<Record<string, unknown>>(
      `/api/v1/contract/funding_rate/${encodeURIComponent(symbol)}`,
      {},
    );
    if (!res.ok) return res;
    const rate = this.num(res.data?.fundingRate);
    const nextAt = this.num(res.data?.nextSettleTime);
    return { ok: true, rate, nextAt };
  }

  // --------------------------------------------------------------------
  // Приватные данные (нужны ключи; в PAPER читаются, если ключи есть)
  // --------------------------------------------------------------------

  async getAssets(): Promise<FuturesResult<{ assets: AccountAssets }>> {
    const res = await this.privateRequest<Record<string, unknown>[]>(
      'GET',
      '/api/v1/private/account/assets',
      {},
    );
    if (!res.ok) return res;
    const usdt = (res.data ?? []).find(
      (a) => this.str(a?.currency).toUpperCase() === 'USDT',
    );
    if (!usdt) return { ok: false, error: 'assets: нет USDT-кошелька' };
    return {
      ok: true,
      assets: {
        equityUsdt: this.num(usdt.equity),
        availableUsdt: this.num(usdt.availableBalance),
      },
    };
  }

  async getPositions(): Promise<
    FuturesResult<{ positions: FuturesPositionInfo[] }>
  > {
    const res = await this.privateRequest<Record<string, unknown>[]>(
      'GET',
      '/api/v1/private/position/open_positions',
      {},
    );
    if (!res.ok) return res;
    const positions = (res.data ?? [])
      .map((p) => this.parsePosition(p))
      .filter((p): p is FuturesPositionInfo => p !== null)
      // Нулевые остатки биржа иногда отдаёт как «позиции» — для diff это шум,
      // из-за которого ребаланс слал бы close по несуществующей ноге.
      .filter((p) => p.contracts > 0);
    return { ok: true, positions };
  }

  // --------------------------------------------------------------------
  // Запись (в PAPER не уходит на биржу)
  // --------------------------------------------------------------------

  async setLeverage(
    symbol: string,
    leverage: number,
    side: 'long' | 'short',
  ): Promise<FuturesVoidResult> {
    if (this.isPaper()) {
      this.log.log(`PAPER setLeverage ${symbol} ${side} ×${leverage}`);
      return { ok: true };
    }
    const res = await this.privateRequest<unknown>(
      'POST',
      '/api/v1/private/position/change_leverage',
      {
        symbol,
        leverage,
        openType: OPEN_TYPE_CROSS,
        positionType: side === 'long' ? 1 : 2,
      },
    );
    if (!res.ok) return res;
    return { ok: true };
  }

  async submitOrder(
    p: SubmitOrderParams,
  ): Promise<FuturesResult<{ orderId: string }>> {
    const sideCode = ORDER_SIDE_CODE[p.side][p.action];
    if (p.type === 'limit' && !(p.price != null && p.price > 0)) {
      return { ok: false, error: 'limit-ордер без цены' };
    }
    if (!(p.contracts > 0)) {
      return {
        ok: false,
        error: `объём ${p.contracts} контрактов некорректен`,
      };
    }
    if (this.isPaper()) {
      // Синтетический id с префиксом: в логах и RebalanceLog бумажный ордер
      // должен быть отличим от биржевого без обращения к executionMode.
      const orderId = `paper-${p.symbol}-${p.action}-${p.side}-${Date.now()}`;
      this.log.log(
        `PAPER submitOrder ${p.action} ${p.side} ${p.symbol} vol=${p.contracts} type=${p.type} → ${orderId}`,
      );
      return { ok: true, orderId };
    }
    const body: Record<string, unknown> = {
      symbol: p.symbol,
      vol: p.contracts,
      side: sideCode,
      type: ORDER_TYPE_CODE[p.type],
      openType: OPEN_TYPE_CROSS,
      leverage: p.leverage,
    };
    if (p.type === 'limit') body.price = p.price;
    if (p.clientOrderId) body.externalOid = p.clientOrderId;

    const res = await this.privateRequest<unknown>(
      'POST',
      '/api/v1/private/order/submit',
      body,
    );
    if (!res.ok) return res;
    const orderId = this.orderIdOf(res.data);
    if (!orderId)
      return { ok: false, error: 'submitOrder: биржа не вернула orderId' };
    return { ok: true, orderId };
  }

  // --------------------------------------------------------------------
  // Внутреннее
  // --------------------------------------------------------------------

  private isPaper(): boolean {
    return this.executionMode() === FuturesExecutionMode.PAPER;
  }

  private executionMode(): FuturesExecutionMode {
    return (
      this.config.get<FuturesExecutionMode>('futures.executionMode') ??
      FuturesExecutionMode.PAPER
    );
  }

  private baseUrl(): string {
    return (
      this.config.get<string>('futures.baseUrl') ?? 'https://contract.mexc.com'
    ).replace(/\/$/, '');
  }

  private intervalSeconds(interval: FuturesKlineInterval): number {
    if (interval === '1d') return 86_400;
    if (interval === '4h') return 14_400;
    return 3_600;
  }

  /**
   * Сколько осталось до конца паузы по rate-limit (0 — паузы нет). Нужно
   * вызывающему, который обязан ДОБРАТЬ данные, а не смириться с их отсутствием:
   * пропуск цен в дневном тике портит кривую стратегии молча.
   */
  rateLimitCooldownMs(): number {
    return Math.max(0, this.rateLimitedUntil - Date.now());
  }

  /** Guard перед сетевым запросом: недавний rate-limit — не бьём биржу зря. */
  private rateLimitGuard(): string | null {
    if (this.rateLimitedUntil > Date.now()) {
      return `MEXC futures rate-limit: пауза запросов до ${new Date(this.rateLimitedUntil).toISOString()}`;
    }
    return null;
  }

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
      `MEXC futures HTTP ${status} — пауза запросов на ${Math.round(ms / 1000)}с`,
    );
  }

  private async publicGet<T>(
    path: string,
    params: Record<string, string>,
  ): Promise<FuturesResult<{ data: T | undefined }>> {
    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };
    return this.request<T>({
      method: 'GET',
      url: `${this.baseUrl()}${path}`,
      params,
    });
  }

  /**
   * Подпись contract API: HMAC_SHA256(secret, apiKey + reqTime + paramString),
   * где paramString — отсортированная query-строка для GET и JSON тела для POST.
   * Ключ и время идут заголовками (ApiKey / Request-Time), а не в query, — этим
   * схема и отличается от spot v3.
   */
  private async privateRequest<T>(
    method: 'GET' | 'POST',
    path: string,
    payload: Record<string, unknown>,
  ): Promise<FuturesResult<{ data: T | undefined }>> {
    const guard = this.rateLimitGuard();
    if (guard) return { ok: false, error: guard };

    const apiKey = this.config.get<string>('futures.apiKey') ?? '';
    const apiSecret = this.config.get<string>('futures.apiSecret') ?? '';
    if (!apiKey || !apiSecret) {
      // В PAPER это штатная ситуация (ключей может не быть вовсе) — вызывающий
      // сам решает, брать ли эквити из виртуального банка.
      return { ok: false, error: 'futures_keys_missing' };
    }

    const reqTime = String(Date.now());
    const paramString =
      method === 'GET'
        ? toContractQueryString(payload)
        : JSON.stringify(payload);
    const signature = signMexcContract(
      apiSecret,
      `${apiKey}${reqTime}${paramString}`,
    );
    const headers = {
      ApiKey: apiKey,
      'Request-Time': reqTime,
      Signature: signature,
      'Content-Type': 'application/json',
    };

    return this.request<T>(
      method === 'GET'
        ? {
            method,
            url: `${this.baseUrl()}${path}`,
            headers,
            // Строка запроса ОБЯЗАНА байт-в-байт совпасть с той, что ушла в
            // подпись: сериализатор axios пересортировал/закодировал бы её по-своему
            // и биржа ответила бы Signature verification failed.
            params: payload,
            paramsSerializer: () => paramString,
          }
        : { method, url: `${this.baseUrl()}${path}`, headers, data: payload },
    );
  }

  private async request<T>(
    cfg: AxiosRequestConfig,
  ): Promise<FuturesResult<{ data: T | undefined }>> {
    try {
      const res = await axios.request<ContractEnvelope<T>>({
        timeout: 15_000,
        validateStatus: () => true,
        ...cfg,
      });
      this.noteRateLimit(res.status, res.headers);
      const body = res.data;
      if (res.status >= 200 && res.status < 300 && body?.success !== false) {
        return { ok: true, data: body?.data };
      }
      // Проверено вживую (2026-07-25): при частых запросах contract API отвечает
      // HTTP 200 с code=510 «Requests are too frequent», а не 429. Без этой ветки
      // пауза не взводится и цикл по 27 символам долбит биржу вхолостую.
      if (body?.code === MEXC_TOO_FREQUENT_CODE) {
        this.rateLimitedUntil = Date.now() + 60_000;
        this.log.warn('MEXC futures code 510 (too frequent) — пауза 60с');
      }
      return {
        ok: false,
        error: body?.message ?? `HTTP ${res.status}`,
        code: body?.code,
      };
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      this.log.warn(`${cfg.method} ${cfg.url}: ${m}`);
      return { ok: false, error: m };
    }
  }

  private parseContractDetail(raw: unknown): ContractDetail | null {
    // При запросе с symbol биржа отдаёт объект, без symbol — массив. Берём
    // первый элемент, чтобы метод не ломался при смене формата ответа.
    const obj = Array.isArray(raw)
      ? (raw[0] as Record<string, unknown> | undefined)
      : (raw as Record<string, unknown> | undefined);
    if (!obj || typeof obj !== 'object') return null;
    const symbol = this.str(obj.symbol);
    const contractSize = this.num(obj.contractSize);
    if (!symbol || !(contractSize > 0)) return null;
    return {
      symbol,
      contractSize,
      priceUnit: this.num(obj.priceUnit),
      volUnit: this.num(obj.volUnit) || 1,
      minVol: this.num(obj.minVol) || 1,
      maxVol: this.num(obj.maxVol) || Number.POSITIVE_INFINITY,
      maxLeverage: this.num(obj.maxLeverage) || 1,
    };
  }

  private parseKlineColumns(raw: RawKlineColumns | undefined): KlineCandle[] {
    if (!raw?.time || !Array.isArray(raw.time)) return [];
    const out: KlineCandle[] = [];
    for (let i = 0; i < raw.time.length; i++) {
      const close = this.num(raw.close?.[i]);
      if (!(close > 0)) continue;
      out.push({
        // contract API отдаёт время в СЕКУНДАХ — в миллисекунды, иначе весь
        // расчёт lookback уедет на полвека назад.
        openTime: this.num(raw.time[i]) * 1000,
        open: this.num(raw.open?.[i]),
        high: this.num(raw.high?.[i]),
        low: this.num(raw.low?.[i]),
        close,
        volume: this.num(raw.vol?.[i]),
      });
    }
    return out;
  }

  private parsePosition(
    raw: Record<string, unknown>,
  ): FuturesPositionInfo | null {
    const symbol = this.str(raw?.symbol);
    if (!symbol) return null;
    const contracts = this.num(raw.holdVol);
    const positionId = this.num(raw.positionId);
    return {
      symbol,
      side:
        this.num(raw.positionType) === POSITION_TYPE_LONG ? 'long' : 'short',
      contracts,
      entryPrice: this.num(raw.holdAvgPrice),
      leverage: this.num(raw.leverage) || 1,
      liquidationPrice: this.numOrNull(raw.liquidatePrice),
      realizedPnlUsdt: this.num(raw.realised),
      positionId: positionId > 0 ? positionId : null,
    };
  }

  private orderIdOf(data: unknown): string | null {
    if (typeof data === 'string' || typeof data === 'number') {
      return String(data);
    }
    if (data && typeof data === 'object') {
      const id = this.str((data as Record<string, unknown>).orderId);
      if (id) return id;
    }
    return null;
  }

  /**
   * Строка из недоверенного JSON биржи. Именно так, а не String(v): объект в
   * поле дал бы «[object Object]» и symbol/orderId молча стали бы мусором,
   * который потом ушёл бы в ордер.
   */
  private str(v: unknown): string {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'bigint') return String(v);
    return '';
  }

  private num(v: unknown): number {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  private numOrNull(v: unknown): number | null {
    if (v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
}

/**
 * Подпись contract API. Отдельная от `signMexc` (spot): там подписывается голая
 * query-строка, здесь — конкатенация apiKey + reqTime + paramString.
 */
export function signMexcContract(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Query-строка для подписи: ключи отсортированы по возрастанию, значения не
 * URL-кодируются (так их считает биржа при проверке подписи). Пустые значения
 * выбрасываются — иначе подпись считается по одной строке, а отправляется другая.
 */
export function toContractQueryString(params: Record<string, unknown>): string {
  return Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null)
    .sort()
    .map((k) => `${k}=${String(params[k])}`)
    .join('&');
}
