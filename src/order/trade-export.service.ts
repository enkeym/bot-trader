import { Injectable } from '@nestjs/common';
import { asc, eq, gte, or } from 'drizzle-orm';
import { DrizzleService } from '../drizzle/drizzle.service';
import {
  auditLog,
  botState,
  capitalLedger,
  futuresPosition,
  orderIntent,
  rebalanceLog,
  strategyEquityDaily,
} from '../drizzle/schema';
import type {
  AuditLogRow,
  CapitalLedgerRow,
  FuturesPositionRow,
  RebalanceLogRow,
  StrategyEquityDailyRow,
} from '../drizzle/schema';

export type TradeExportMeta = {
  generatedAt: string;
  /** Нижняя граница периода выгрузки (включительно) — null означает «за всё время». */
  sinceTs: string | null;
  executionMode: string;
  orderCount: number;
  orderTruncated: boolean;
  auditLogCount: number;
  auditLogTruncated: boolean;
  capitalLedgerCount: number;
  capitalLedgerTruncated: boolean;
  futuresPositionCount: number;
  strategyEquityCount: number;
  rebalanceCount: number;
};

export type AuditLogExportRow = {
  ts: string;
  id: string;
  level: string;
  action: string;
  meta: Record<string, unknown> | null;
};

export type CapitalLedgerExportRow = {
  ts: string;
  id: string;
  kind: string;
  amountUsdt: number;
  declaredEquityUsdt: number;
  exchangeEquityUsdt: number | null;
  note: string | null;
};

/** Одна корзина кольцевого буфера траншей (HR-M9) в выгрузке. */
export type BasketExportRow = {
  longs: string[];
  shorts: string[];
  atMs: number;
  /** Номер лейна; null — корзина старого формата, лейн считается из `atMs`. */
  lane: number | null;
};

/** Снимок состояния бота на момент выгрузки (не история). */
export type BotStateSnapshot = {
  autoTradeEnabled: boolean;
  blockedReason: string | null;
  blockedAt: string | null;
  filterInMarket: boolean;
  lastEquityMa: number | null;
  nextRebalanceAt: string | null;
  /** Теневая корзина — вход crash-фильтра (HR-M6): без неё не сверить кривую strategyIndex. */
  shadowLongs: string[];
  shadowShorts: string[];
  shadowBasketAt: string | null;
  shadowPendingCost: number;
  /**
   * Буфер корзин с номерами лейнов и состояние пер-траншевого фильтра. Без
   * них по выгрузке не сказать, какой транш сидел в кэше, а значит и не сверить
   * форвард с оракулом: размер портфеля становится необъяснимым.
   */
  baskets: BasketExportRow[];
  laneFilterInMarket: boolean[] | null;
  lanePendingCost: number[] | null;
} | null;

/** Отправленный ордер (интент) — по нему видно, что и когда ушло на биржу. */
export type OrderExportRow = {
  ts: string;
  id: string;
  idempotencyKey: string;
  provider: string;
  side: string;
  status: string;
  payload: Record<string, unknown> | null;
};

/**
 * Перп-позиция momentum-стратегии. Выгружаются и закрытые: отдельного журнала
 * сделок по фьючерсу нет, история живёт в самой таблице.
 */
export type FuturesPositionExportRow = {
  symbol: string;
  side: string;
  status: string;
  contracts: number;
  entryPrice: number;
  leverage: number;
  notionalUsdt: number;
  marginUsdt: number;
  liquidationPrice: number | null;
  openedAt: string;
  closedAt: string | null;
  realizedPnlUsdt: number | null;
  fundingCollectedUsdt: number;
};

/**
 * День кривой эквити. Внимание на три разные величины (их нельзя путать в
 * пост-анализе): `equityUsdt` — сырой счёт в USDT; `strategyIndex` — вход
 * crash-фильтра (HR-M2, F8); `twrIndex` — вход circuit breaker, очищенный от
 * пополнений/выводов (F4). `equityMa` — SMA ИМЕННО `strategyIndex`.
 */
export type StrategyEquityExportRow = {
  date: string;
  equityUsdt: number;
  equityMa: number | null;
  strategyIndex: number | null;
  twrIndex: number | null;
  netContributedUsdt: number | null;
  inMarket: boolean;
  exposureApplied: number;
  /**
   * Сырые кривые лейнов и их экспозиции — вход и выход пер-траншевого
   * фильтра. `null` в элементе кривой — данных по лейну не хватило (HR-M8),
   * `null` вместо всего массива — день записан до перехода на лейн-кривые.
   */
  laneIndexes: (number | null)[] | null;
  laneExposure: number[] | null;
};

/** Один ребаланс: что стратегия хотела и что реально отправила. */
export type RebalanceExportRow = {
  ts: string;
  targetLongs: string[];
  targetShorts: string[];
  ordersPlaced: Record<string, unknown>[];
  grossExposureUsdt: number;
  filterInMarket: boolean;
  executionMode: string;
};

export type TradeExportBundle = {
  meta: TradeExportMeta;
  orders: OrderExportRow[];
  auditLog: AuditLogExportRow[];
  capitalLedger: CapitalLedgerExportRow[];
  botState: BotStateSnapshot;
  futuresPositions: FuturesPositionExportRow[];
  strategyEquity: StrategyEquityExportRow[];
  rebalances: RebalanceExportRow[];
};

const DEFAULT_MAX_ORDERS = 5000;
const DEFAULT_MAX_AUDIT_LOG = 5000;
const DEFAULT_MAX_CAPITAL_LEDGER = 1000;
/**
 * Кривая эквити — по строке на день; трёх лет с запасом хватает, чтобы
 * восстановить решения фильтра за весь срок жизни бота.
 */
const DEFAULT_MAX_EQUITY_DAYS = 1200;
const DEFAULT_MAX_REBALANCES = 500;
const DEFAULT_MAX_FUTURES_POSITIONS = 2000;

/**
 * Выгрузка состояния и истории бота одним bundle (JSON/NDJSON) — вход для
 * пост-анализа. После миграции на momentum состав сменился полностью: спотовых
 * сделок и решений ИИ больше нет, вместо них — позиции на перпе, кривая эквити
 * и журнал ребалансов (HR-2: новая stateful-таблица добавляется и сюда, и в
 * TRUNCATE-список Makefile).
 */
@Injectable()
export class TradeExportService {
  constructor(private readonly drizzle: DrizzleService) {}

  async buildBundle(
    opts: { maxRows?: number; since?: Date } = {},
  ): Promise<TradeExportBundle> {
    const maxRows = opts.maxRows ?? DEFAULT_MAX_ORDERS;
    // Без since фильтруем от эпохи — эквивалентно «за всё время», но без
    // ветвления типов .where(SQL | undefined) в каждом запросе ниже.
    const since = opts.since ?? new Date(0);

    const [
      orderRows,
      auditRows,
      ledgerRows,
      stateRows,
      futuresRows,
      equityRows,
      rebalanceRows,
    ] = await Promise.all([
      this.drizzle.db
        .select()
        .from(orderIntent)
        .where(gte(orderIntent.createdAt, since))
        .orderBy(asc(orderIntent.createdAt))
        .limit(maxRows + 1),
      this.drizzle.db
        .select()
        .from(auditLog)
        .where(gte(auditLog.createdAt, since))
        .orderBy(asc(auditLog.createdAt))
        .limit(DEFAULT_MAX_AUDIT_LOG + 1),
      // Журнал капитала не режем по периоду: без стартовой записи банка
      // выгрузку не с чем сверить (вложенный капитал считается с initial).
      this.drizzle.db
        .select()
        .from(capitalLedger)
        .orderBy(asc(capitalLedger.createdAt))
        .limit(DEFAULT_MAX_CAPITAL_LEDGER + 1),
      this.drizzle.db
        .select()
        .from(botState)
        .where(eq(botState.id, 'default'))
        .limit(1),
      // Закрытые позиции режем по периоду, ОТКРЫТЫЕ берём всегда: позиция,
      // открытая до начала окна выгрузки, всё равно часть текущего портфеля —
      // без неё выгрузка показала бы неполный и не нейтральный портфель.
      this.drizzle.db
        .select()
        .from(futuresPosition)
        .where(
          or(
            eq(futuresPosition.status, 'open'),
            gte(futuresPosition.openedAt, since),
          ),
        )
        .orderBy(asc(futuresPosition.openedAt))
        .limit(DEFAULT_MAX_FUTURES_POSITIONS),
      // Эквити берём ЦЕЛИКОМ, без since: решение crash-фильтра опирается на SMA
      // за MOM_EQUITY_MA_DAYS — обрезанная серия делает его решения
      // невоспроизводимыми по выгрузке.
      this.drizzle.db
        .select()
        .from(strategyEquityDaily)
        .orderBy(asc(strategyEquityDaily.date))
        .limit(DEFAULT_MAX_EQUITY_DAYS),
      this.drizzle.db
        .select()
        .from(rebalanceLog)
        .where(gte(rebalanceLog.ts, since))
        .orderBy(asc(rebalanceLog.ts))
        .limit(DEFAULT_MAX_REBALANCES),
    ]);

    const orderTruncated = orderRows.length > maxRows;
    const orders = (
      orderTruncated ? orderRows.slice(0, maxRows) : orderRows
    ).map((r) => this.normalizeOrder(r));

    const auditLogTruncated = auditRows.length > DEFAULT_MAX_AUDIT_LOG;
    const auditLogEntries = (
      auditLogTruncated ? auditRows.slice(0, DEFAULT_MAX_AUDIT_LOG) : auditRows
    ).map((r) => this.normalizeAuditLog(r));

    const capitalLedgerTruncated =
      ledgerRows.length > DEFAULT_MAX_CAPITAL_LEDGER;
    const capitalLedgerEntries = (
      capitalLedgerTruncated
        ? ledgerRows.slice(0, DEFAULT_MAX_CAPITAL_LEDGER)
        : ledgerRows
    ).map((r) => this.normalizeCapitalLedger(r));

    const futuresPositions = futuresRows.map((r) =>
      this.normalizeFuturesPosition(r),
    );
    const strategyEquity = equityRows.map((r) => this.normalizeEquityDay(r));
    const rebalances = rebalanceRows.map((r) => this.normalizeRebalance(r));

    return {
      meta: {
        generatedAt: new Date().toISOString(),
        sinceTs: since.getTime() > 0 ? since.toISOString() : null,
        // Режим берём из последнего ребаланса, а не из конфига: выгрузка должна
        // отражать, чем данные БЫЛИ получены, а не как настроен бот сейчас.
        executionMode: rebalances.at(-1)?.executionMode ?? 'unknown',
        orderCount: orders.length,
        orderTruncated,
        auditLogCount: auditLogEntries.length,
        auditLogTruncated,
        capitalLedgerCount: capitalLedgerEntries.length,
        capitalLedgerTruncated,
        futuresPositionCount: futuresPositions.length,
        strategyEquityCount: strategyEquity.length,
        rebalanceCount: rebalances.length,
      },
      orders,
      auditLog: auditLogEntries,
      capitalLedger: capitalLedgerEntries,
      botState: this.normalizeBotState(stateRows[0]),
      futuresPositions,
      strategyEquity,
      rebalances,
    };
  }

  buildNdjson(bundle: TradeExportBundle): string {
    const lines = [
      JSON.stringify({ _type: 'meta', ...bundle.meta }),
      ...(bundle.botState
        ? [JSON.stringify({ _type: 'botState', ...bundle.botState })]
        : []),
      ...bundle.futuresPositions.map((p) =>
        JSON.stringify({ _type: 'futuresPosition', ...p }),
      ),
      ...bundle.strategyEquity.map((e) =>
        JSON.stringify({ _type: 'strategyEquity', ...e }),
      ),
      ...bundle.rebalances.map((r) =>
        JSON.stringify({ _type: 'rebalance', ...r }),
      ),
      ...bundle.orders.map((o) => JSON.stringify({ _type: 'order', ...o })),
      ...bundle.auditLog.map((a) =>
        JSON.stringify({ _type: 'auditLog', ...a }),
      ),
      ...bundle.capitalLedger.map((c) =>
        JSON.stringify({ _type: 'capitalLedger', ...c }),
      ),
    ];
    return lines.join('\n');
  }

  private normalizeOrder(r: {
    id: string;
    idempotencyKey: string;
    provider: string;
    side: string;
    status: string;
    payload: unknown;
    createdAt: Date;
  }): OrderExportRow {
    return {
      ts: r.createdAt.toISOString(),
      id: r.id,
      idempotencyKey: r.idempotencyKey,
      provider: r.provider,
      side: r.side,
      status: r.status,
      payload:
        typeof r.payload === 'object' &&
        r.payload !== null &&
        !Array.isArray(r.payload)
          ? (r.payload as Record<string, unknown>)
          : null,
    };
  }

  private normalizeFuturesPosition(
    r: FuturesPositionRow,
  ): FuturesPositionExportRow {
    return {
      symbol: r.symbol,
      side: r.side,
      status: r.status,
      contracts: r.contracts,
      entryPrice: r.entryPrice,
      leverage: r.leverage,
      notionalUsdt: r.notionalUsdt,
      marginUsdt: r.marginUsdt,
      liquidationPrice: r.liquidationPrice,
      openedAt: r.openedAt.toISOString(),
      closedAt: r.closedAt?.toISOString() ?? null,
      realizedPnlUsdt: r.realizedPnlUsdt,
      fundingCollectedUsdt: r.fundingCollectedUsdt,
    };
  }

  private normalizeEquityDay(
    r: StrategyEquityDailyRow,
  ): StrategyEquityExportRow {
    return {
      date: r.date.toISOString(),
      equityUsdt: r.equityUsdt,
      equityMa: r.equityMa,
      strategyIndex: r.strategyIndex,
      twrIndex: r.twrIndex,
      netContributedUsdt: r.netContributedUsdt,
      inMarket: r.inMarket,
      exposureApplied: r.exposureApplied,
      laneIndexes: this.asNullableNumberArray(r.laneIndexes),
      laneExposure: this.asNumberArray(r.laneExposure),
    };
  }

  private normalizeRebalance(r: RebalanceLogRow): RebalanceExportRow {
    return {
      ts: r.ts.toISOString(),
      targetLongs: this.asStringArray(r.targetLongs),
      targetShorts: this.asStringArray(r.targetShorts),
      ordersPlaced: this.asRecordArray(r.ordersPlaced),
      grossExposureUsdt: r.grossExposureUsdt,
      filterInMarket: r.filterInMarket,
      executionMode: r.executionMode,
    };
  }

  private normalizeAuditLog(r: AuditLogRow): AuditLogExportRow {
    return {
      ts: r.createdAt.toISOString(),
      id: r.id,
      level: r.level,
      action: r.action,
      meta: (r.meta as Record<string, unknown> | null) ?? null,
    };
  }

  private normalizeCapitalLedger(r: CapitalLedgerRow): CapitalLedgerExportRow {
    return {
      ts: r.createdAt.toISOString(),
      id: r.id,
      kind: r.kind,
      amountUsdt: Number(r.amountUsdt),
      declaredEquityUsdt: Number(r.declaredEquityUsdt),
      exchangeEquityUsdt:
        r.exchangeEquityUsdt != null ? Number(r.exchangeEquityUsdt) : null,
      note: r.note,
    };
  }

  private normalizeBotState(
    s:
      | {
          autoTradeEnabled: boolean;
          blockedReason: string | null;
          blockedAt: Date | null;
          filterInMarket: boolean;
          lastEquityMa: number | null;
          nextRebalanceAt: Date | null;
          shadowLongs: unknown;
          shadowShorts: unknown;
          shadowBasketAt: Date | null;
          shadowPendingCost: number;
          baskets: unknown;
          laneFilterInMarket: unknown;
          lanePendingCost: unknown;
        }
      | undefined,
  ): BotStateSnapshot {
    if (!s) return null;
    return {
      autoTradeEnabled: s.autoTradeEnabled,
      blockedReason: s.blockedReason,
      blockedAt: s.blockedAt?.toISOString() ?? null,
      filterInMarket: s.filterInMarket,
      lastEquityMa: s.lastEquityMa,
      nextRebalanceAt: s.nextRebalanceAt?.toISOString() ?? null,
      shadowLongs: this.asStringArray(s.shadowLongs),
      shadowShorts: this.asStringArray(s.shadowShorts),
      shadowBasketAt: s.shadowBasketAt?.toISOString() ?? null,
      shadowPendingCost: s.shadowPendingCost,
      baskets: this.asBasketArray(s.baskets),
      laneFilterInMarket: this.asBooleanArray(s.laneFilterInMarket),
      lanePendingCost: this.asNumberArray(s.lanePendingCost),
    };
  }

  /** jsonb типизирован как unknown — сужаем без any и без доверия к содержимому. */
  private asStringArray(v: unknown): string[] {
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string')
      : [];
  }

  /** Массив чисел из jsonb; не массив — `null`, чтобы «поля нет» не выглядело как пустое. */
  private asNumberArray(v: unknown): number[] | null {
    if (!Array.isArray(v)) return null;
    return v.map((x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0));
  }

  /** То же, но пропуск остаётся `null`, а не превращается в 0 (HR-M8). */
  private asNullableNumberArray(v: unknown): (number | null)[] | null {
    if (!Array.isArray(v)) return null;
    return v.map((x) =>
      typeof x === 'number' && Number.isFinite(x) ? x : null,
    );
  }

  private asBooleanArray(v: unknown): boolean[] | null {
    if (!Array.isArray(v)) return null;
    return v.map((x) => x === true);
  }

  private asBasketArray(v: unknown): BasketExportRow[] {
    if (!Array.isArray(v)) return [];
    const out: BasketExportRow[] = [];
    for (const item of v) {
      if (typeof item !== 'object' || item === null || Array.isArray(item))
        continue;
      const b = item as Record<string, unknown>;
      out.push({
        longs: this.asStringArray(b.longs),
        shorts: this.asStringArray(b.shorts),
        atMs: typeof b.atMs === 'number' ? b.atMs : 0,
        lane: typeof b.lane === 'number' ? b.lane : null,
      });
    }
    return out;
  }

  private asRecordArray(v: unknown): Record<string, unknown>[] {
    return Array.isArray(v)
      ? v.filter(
          (x): x is Record<string, unknown> =>
            typeof x === 'object' && x !== null && !Array.isArray(x),
        )
      : [];
  }
}
