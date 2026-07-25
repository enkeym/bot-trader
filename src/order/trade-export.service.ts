import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, eq, gte, inArray, or } from 'drizzle-orm';
import { DrizzleService } from '../drizzle/drizzle.service';
import {
  aiDecision,
  auditLog,
  botState,
  capitalLedger,
  futuresPosition,
  orderIntent,
  rebalanceLog,
  spotPosition,
  strategyEquityDaily,
} from '../drizzle/schema';
import type {
  AiDecisionRow,
  AuditLogRow,
  CapitalLedgerRow,
  FuturesPositionRow,
  RebalanceLogRow,
  SpotPositionRow,
  StrategyEquityDailyRow,
} from '../drizzle/schema';
import { parseSpotExchangeFill } from './balance-telegram.format';
import type { SpotLivePayload } from './simulation.service';

export type TradeExportMeta = {
  generatedAt: string;
  spotSymbol: string;
  spotBaseUrl: string;
  /** Нижняя граница периода выгрузки (включительно) — null означает «за всё время». */
  sinceTs: string | null;
  rowCount: number;
  truncated: boolean;
  aiDecisionCount: number;
  aiDecisionTruncated: boolean;
  auditLogCount: number;
  auditLogTruncated: boolean;
  capitalLedgerCount: number;
  capitalLedgerTruncated: boolean;
};

/** Решение ИИ (в т.ч. SKIP) — не только те, что привели к сделке. */
export type AiDecisionExportRow = {
  ts: string;
  id: string;
  symbol: string;
  consulted: boolean;
  action: 'BUY' | 'SKIP' | null;
  confidence: number | null;
  reason: string | null;
  flags: number[] | null;
  news: string | null;
  sources: string[] | null;
  latencyMs: number | null;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  orderIntentId: string | null;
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

/** Снимок текущего риск-состояния бота на момент выгрузки (не история). */
export type BotStateSnapshot = {
  autoTradeEnabled: boolean;
  activeSymbol: string | null;
  currentRiskPercent: number | null;
  lossStreakPauseUntilAt: string | null;
  searchCooldownUntilAt: string | null;
  symbolCooldowns: Record<string, number> | null;
  blockedReason: string | null;
  blockedAt: string | null;
  positionOpenedAt: string | null;
} | null;

export type NormalizedTradeRow = {
  ts: string;
  id: string;
  idempotencyKey: string;
  provider: string;
  side: string;
  status: string;
  symbol?: string;
  spotSide?: 'BUY' | 'SELL';
  /** Сумма в валюте котировки пары */
  quoteQty?: number;
  baseQty?: number;
  roundtrip?: Record<string, unknown>;
  exitKind?: string;
  exchangeOrderId?: string | number | null;
  ai?: {
    consulted: boolean;
    action: 'BUY' | 'SKIP' | null;
    confidence: number | null;
    reason: string;
  };
  error?: string;
};

/** Открытая позиция на момент выгрузки (§5.5). */
export type SpotPositionSnapshot = {
  symbol: string;
  status: string;
  qtyBase: number;
  avgEntryUsdt: number;
  avgFillPriceUsdt: number;
  slPriceUsdt: number;
  tp1PriceUsdt: number;
  tp2PriceUsdt: number;
  tp1Done: boolean;
  trailingStopUsdt: number;
  openedAt: string | null;
  riskPercentAtOpen: number | null;
};

/**
 * Перп-позиция momentum-стратегии. В отличие от спота выгружаются и закрытые:
 * журнала сделок по фьючерсу нет, история живёт в самой таблице.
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

/** День кривой эквити стратегии — вход crash-фильтра (HR-M2). */
export type StrategyEquityExportRow = {
  date: string;
  equityUsdt: number;
  equityMa: number | null;
  inMarket: boolean;
  exposureApplied: number;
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
  trades: NormalizedTradeRow[];
  aiDecisions: AiDecisionExportRow[];
  auditLog: AuditLogExportRow[];
  capitalLedger: CapitalLedgerExportRow[];
  botState: BotStateSnapshot;
  positions: SpotPositionSnapshot[];
  futuresPositions: FuturesPositionExportRow[];
  strategyEquity: StrategyEquityExportRow[];
  rebalances: RebalanceExportRow[];
};

const DEFAULT_MAX_ROWS = 5000;
const DEFAULT_MAX_AI_DECISIONS = 5000;
const DEFAULT_MAX_AUDIT_LOG = 2000;
/**
 * Этап D: тики сопровождения и отказы входа тянем отдельным лимитом: общая
 * обрезка на 2000 оставляла без тиков большинство сделок недели, а без них
 * нельзя восстановить пик прибыли и причины отказов гейтов.
 */
const TICK_AUDIT_ACTIONS = ['tick_hold_position', 'tick_skip_regime'];
const DEFAULT_MAX_TICK_AUDIT_LOG = 5000;
const DEFAULT_MAX_CAPITAL_LEDGER = 1000;
/**
 * Кривая эквити — по строке на день, трёх лет с запасом хватает, чтобы
 * восстановить решения фильтра за весь срок жизни бота.
 */
const DEFAULT_MAX_EQUITY_DAYS = 1200;
const DEFAULT_MAX_REBALANCES = 500;
const DEFAULT_MAX_FUTURES_POSITIONS = 2000;

@Injectable()
export class TradeExportService {
  constructor(
    private readonly drizzle: DrizzleService,
    private readonly config: ConfigService,
  ) {}

  async buildBundle(
    opts: { maxRows?: number; since?: Date } = {},
  ): Promise<TradeExportBundle> {
    const maxRows = opts.maxRows ?? DEFAULT_MAX_ROWS;
    // Без since фильтруем от эпохи — эквивалентно «за всё время», но без
    // ветвления типов .where(SQL | undefined) в каждом запросе ниже.
    const since = opts.since ?? new Date(0);
    const spotSymbol = this.config.get<string>('mexc.spotSymbol') ?? 'SOLUSDT';
    const spotBaseUrl =
      this.config.get<string>('mexc.spotBaseUrl') ?? 'https://api.mexc.com';

    const [
      rows,
      aiRows,
      auditRows,
      tickAuditRows,
      ledgerRows,
      stateRows,
      positionRows,
      futuresRows,
      equityRows,
      rebalanceRows,
    ] = await Promise.all([
      this.drizzle.db
        .select()
        .from(orderIntent)
        .where(
          and(
            inArray(orderIntent.provider, ['binance', 'binance_spot']),
            gte(orderIntent.createdAt, since),
          ),
        )
        .orderBy(asc(orderIntent.createdAt))
        .limit(maxRows + 1),
      this.drizzle.db
        .select()
        .from(aiDecision)
        .where(gte(aiDecision.createdAt, since))
        .orderBy(asc(aiDecision.createdAt))
        .limit(DEFAULT_MAX_AI_DECISIONS + 1),
      this.drizzle.db
        .select()
        .from(auditLog)
        .where(gte(auditLog.createdAt, since))
        .orderBy(asc(auditLog.createdAt))
        .limit(DEFAULT_MAX_AUDIT_LOG + 1),
      this.drizzle.db
        .select()
        .from(auditLog)
        .where(
          and(
            gte(auditLog.createdAt, since),
            inArray(auditLog.action, TICK_AUDIT_ACTIONS),
          ),
        )
        .orderBy(asc(auditLog.createdAt))
        .limit(DEFAULT_MAX_TICK_AUDIT_LOG + 1),
      // Журнал капитала не режем по периоду: без стартовой записи банка
      // выгрузку не с чем сверить (§ вложенный капитал считается с initial).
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
      this.drizzle.db.select().from(spotPosition),
      // Закрытые позиции режем по периоду, ОТКРЫТЫЕ берём всегда: позиция,
      // открытая до начала окна выгрузки, всё равно часть текущего портфеля — без
      // неё выгрузка показала бы неполный и не долларно-нейтральный портфель.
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
      // Эквити берём ЦЕЛИКОМ, без since: решение crash-фильтра опирается на
      // SMA за MOM_EQUITY_MA_DAYS — обрезанная серия делает его решения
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

    const truncated = rows.length > maxRows;
    const trades = (truncated ? rows.slice(0, maxRows) : rows).map((r) =>
      this.normalizeRow(r, spotSymbol),
    );

    const aiDecisionTruncated = aiRows.length > DEFAULT_MAX_AI_DECISIONS;
    const aiDecisions = (
      aiDecisionTruncated ? aiRows.slice(0, DEFAULT_MAX_AI_DECISIONS) : aiRows
    ).map((r) => this.normalizeAiDecision(r));

    const auditLogTruncated = auditRows.length > DEFAULT_MAX_AUDIT_LOG;
    const tickAuditTruncated =
      tickAuditRows.length > DEFAULT_MAX_TICK_AUDIT_LOG;
    // Два запроса пересекаются по строкам — дедуплицируем по id и восстанавливаем
    // хронологический порядок: потребитель выгрузки читает её как ленту.
    const mergedAudit = new Map<string, AuditLogRow>();
    for (const r of auditLogTruncated
      ? auditRows.slice(0, DEFAULT_MAX_AUDIT_LOG)
      : auditRows) {
      mergedAudit.set(r.id, r);
    }
    for (const r of tickAuditTruncated
      ? tickAuditRows.slice(0, DEFAULT_MAX_TICK_AUDIT_LOG)
      : tickAuditRows) {
      mergedAudit.set(r.id, r);
    }
    const auditLogEntries = [...mergedAudit.values()]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((r) => this.normalizeAuditLog(r));

    const capitalLedgerTruncated =
      ledgerRows.length > DEFAULT_MAX_CAPITAL_LEDGER;
    const capitalLedgerEntries = (
      capitalLedgerTruncated
        ? ledgerRows.slice(0, DEFAULT_MAX_CAPITAL_LEDGER)
        : ledgerRows
    ).map((r) => this.normalizeCapitalLedger(r));

    const botStateSnapshot = this.normalizeBotState(stateRows[0]);
    const positions = positionRows.map((r) => this.normalizePosition(r));
    const futuresPositions = futuresRows.map((r) =>
      this.normalizeFuturesPosition(r),
    );
    const strategyEquity = equityRows.map((r) => this.normalizeEquityDay(r));
    const rebalances = rebalanceRows.map((r) => this.normalizeRebalance(r));

    return {
      meta: {
        generatedAt: new Date().toISOString(),
        spotSymbol,
        spotBaseUrl,
        sinceTs: since.getTime() > 0 ? since.toISOString() : null,
        rowCount: trades.length,
        truncated,
        aiDecisionCount: aiDecisions.length,
        aiDecisionTruncated,
        auditLogCount: auditLogEntries.length,
        auditLogTruncated: auditLogTruncated || tickAuditTruncated,
        capitalLedgerCount: capitalLedgerEntries.length,
        capitalLedgerTruncated,
      },
      trades,
      aiDecisions,
      auditLog: auditLogEntries,
      capitalLedger: capitalLedgerEntries,
      botState: botStateSnapshot,
      positions,
      futuresPositions,
      strategyEquity,
      rebalances,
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
      inMarket: r.inMarket,
      exposureApplied: r.exposureApplied,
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

  /** jsonb типизирован как unknown — сужаем без any и без доверия к содержимому. */
  private asStringArray(v: unknown): string[] {
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string')
      : [];
  }

  private asRecordArray(v: unknown): Record<string, unknown>[] {
    return Array.isArray(v)
      ? v.filter(
          (x): x is Record<string, unknown> =>
            typeof x === 'object' && x !== null && !Array.isArray(x),
        )
      : [];
  }

  private normalizePosition(r: SpotPositionRow): SpotPositionSnapshot {
    return {
      symbol: r.symbol,
      status: r.status,
      qtyBase: Number(r.qtyBase),
      avgEntryUsdt: Number(r.avgEntryUsdt),
      avgFillPriceUsdt: Number(r.avgFillPriceUsdt),
      slPriceUsdt: Number(r.slPriceUsdt),
      tp1PriceUsdt: Number(r.tp1PriceUsdt),
      tp2PriceUsdt: Number(r.tp2PriceUsdt),
      tp1Done: r.tp1Done,
      trailingStopUsdt: Number(r.trailingStopUsdt),
      openedAt: r.openedAt?.toISOString() ?? null,
      riskPercentAtOpen:
        r.riskPercentAtOpen == null ? null : Number(r.riskPercentAtOpen),
    };
  }

  private normalizeAiDecision(r: AiDecisionRow): AiDecisionExportRow {
    return {
      ts: r.createdAt.toISOString(),
      id: r.id,
      symbol: r.symbol,
      consulted: r.consulted,
      action: r.action === 'BUY' || r.action === 'SKIP' ? r.action : null,
      confidence: r.confidence != null ? Number(r.confidence) : null,
      reason: r.reason,
      flags: Array.isArray(r.flags) ? (r.flags as number[]) : null,
      news: r.news,
      sources: Array.isArray(r.sources) ? (r.sources as string[]) : null,
      latencyMs: r.latencyMs,
      model: r.model,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      totalTokens: r.totalTokens,
      orderIntentId: r.orderIntentId,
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
          activeSymbol: string | null;
          currentRiskPercent: string | null;
          lossStreakPauseUntilAt: Date | null;
          searchCooldownUntilAt: Date | null;
          symbolCooldowns: unknown;
          blockedReason: string | null;
          blockedAt: Date | null;
          positionOpenedAt: Date | null;
        }
      | undefined,
  ): BotStateSnapshot {
    if (!s) return null;
    return {
      autoTradeEnabled: s.autoTradeEnabled,
      activeSymbol: s.activeSymbol,
      currentRiskPercent:
        s.currentRiskPercent != null ? Number(s.currentRiskPercent) : null,
      lossStreakPauseUntilAt: s.lossStreakPauseUntilAt?.toISOString() ?? null,
      searchCooldownUntilAt: s.searchCooldownUntilAt?.toISOString() ?? null,
      symbolCooldowns:
        (s.symbolCooldowns as Record<string, number> | null) ?? null,
      blockedReason: s.blockedReason,
      blockedAt: s.blockedAt?.toISOString() ?? null,
      positionOpenedAt: s.positionOpenedAt?.toISOString() ?? null,
    };
  }

  buildNdjson(bundle: TradeExportBundle): string {
    const lines = [
      JSON.stringify({ _type: 'meta', ...bundle.meta }),
      ...(bundle.botState
        ? [JSON.stringify({ _type: 'botState', ...bundle.botState })]
        : []),
      ...bundle.trades.map((t) => JSON.stringify({ _type: 'trade', ...t })),
      ...bundle.aiDecisions.map((d) =>
        JSON.stringify({ _type: 'aiDecision', ...d }),
      ),
      ...bundle.auditLog.map((a) =>
        JSON.stringify({ _type: 'auditLog', ...a }),
      ),
      ...bundle.capitalLedger.map((c) =>
        JSON.stringify({ _type: 'capitalLedger', ...c }),
      ),
    ];
    return lines.join('\n');
  }

  private normalizeRow(
    r: {
      id: string;
      idempotencyKey: string;
      provider: string;
      side: string;
      status: string;
      payload: unknown;
      createdAt: Date;
    },
    defaultSymbol: string,
  ): NormalizedTradeRow {
    const base: NormalizedTradeRow = {
      ts: r.createdAt.toISOString(),
      id: r.id,
      idempotencyKey: r.idempotencyKey,
      provider: r.provider,
      side: r.side,
      status: r.status,
    };

    if (r.provider === 'binance_spot') {
      const p = r.payload as SpotLivePayload | null;
      const ex = p?.exchangeResponse;
      const { baseQty, quoteQty } = parseSpotExchangeFill(ex);
      const rawOid = ex && typeof ex === 'object' ? ex['orderId'] : undefined;
      const exchangeOrderId =
        typeof rawOid === 'string' || typeof rawOid === 'number'
          ? rawOid
          : null;
      return {
        ...base,
        symbol: p?.spot?.symbol ?? defaultSymbol,
        spotSide: p?.spot?.side,
        quoteQty: Number.isFinite(quoteQty) ? quoteQty : undefined,
        baseQty: Number.isFinite(baseQty) ? baseQty : undefined,
        roundtrip:
          p?.roundtrip != null
            ? (p.roundtrip as Record<string, unknown>)
            : undefined,
        exitKind: p?.roundtrip?.exitKind,
        exchangeOrderId,
        ai: p?.ai,
        error: p?.error,
      };
    }

    return base;
  }
}
