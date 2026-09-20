import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, asc, desc, eq, gte, inArray } from 'drizzle-orm';
import { MomentumAutoTradeService } from '../autotrade/momentum-auto-trade.service';
import { CapitalService } from '../capital/capital.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import {
  auditLog,
  botState,
  futuresPosition,
  rebalanceLog,
  strategyEquityDaily,
} from '../drizzle/schema';
import { asFlagVector } from '../order/rebalance.service';
import {
  TradeExportService,
  type TradeExportBundle,
} from '../order/trade-export.service';
import { formatExportCaption } from './diagnostics.format';
import { evaluateDiagnostics } from './diagnostics.rules';
import type {
  AuditEventSnap,
  DiagnosticsReport,
  DiagnosticsSnapshot,
  ExportSection,
} from './diagnostics.types';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Глубина истории для правил: месяц событий + запас на окно средней. */
const AUDIT_WINDOW_DAYS = 30;
const EQUITY_HISTORY_DAYS = 120;
const REBALANCE_HISTORY_COUNT = 6;

/**
 * События, по которым что-то проверяется. Список явный, а не «весь аудит»:
 * `equity_snapshot` пишется каждые полчаса и утопил бы выборку, а правилам он не
 * нужен — состояние эквити читается из самой кривой.
 *
 * HR-3: это ключи, по которым события находят. Переименовал событие в коде —
 * поправь и здесь, иначе проверка молча перестанет что-либо находить.
 */
const WATCHED_ACTIONS = [
  'momentum_tick_failed',
  'momentum_watchdog_stale',
  'crash_filter_flip',
  'circuit_breaker',
  'order_failed',
  'position_closed_no_price',
  'position_reconciled',
  'liquidation_warning',
  'leg_below_min',
  'rebalance_skipped',
  'portfolio_topped_up',
  'resize_skipped',
  'resize_failed',
  'prices_incomplete',
  'shadow_return_unavailable',
  // HR-M12: фильтр стоит на общей кривой, пока лейн-кривые не набрали окно;
  // пересайз после флипа одного лейна — доказательство, что выход не ждал ребаланса (HR-4).
  'lane_curves_unavailable',
  'portfolio_resized',
];

/** Файл выгрузки: секции, которые всегда идут вместе с находками. */
const ALWAYS_EXPORTED: ExportSection[] = ['auditLog'];

export interface FocusedExport {
  fileName: string;
  content: string;
  caption: string;
}

/**
 * Самопроверка бота («дебаг-кнопка»). Оркестратор: собирает снимок состояния из
 * БД и конфига, отдаёт его чистым правилам (`diagnostics.rules.ts`) и умеет
 * собрать выгрузку JSON ТОЛЬКО по найденным проблемам — чтобы на разбор уходил
 * не весь бандл, а относящиеся к делу данные.
 *
 * Только чтение: ни одна проверка ничего не меняет и никуда не отправляет
 * ордера. Нажать кнопку безопасно в любом состоянии бота.
 */
@Injectable()
export class DiagnosticsService {
  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly capital: CapitalService,
    private readonly autoTrade: MomentumAutoTradeService,
    private readonly tradeExport: TradeExportService,
  ) {}

  async run(): Promise<DiagnosticsReport> {
    return evaluateDiagnostics(await this.collect());
  }

  /**
   * Выгрузка под конкретный отчёт: период — самая ранняя дата среди находок
   * (`null` у любой из них означает «нужна вся история»), секции — объединение
   * того, что запросили находки. Сами находки кладутся в начало файла: тот, кто
   * будет разбирать, должен сначала увидеть, что искать.
   */
  async buildFocusedExport(report: DiagnosticsReport): Promise<FocusedExport> {
    const sections = new Set<ExportSection>(ALWAYS_EXPORTED);
    let sinceMs: number | null = Number.POSITIVE_INFINITY;
    for (const f of report.findings) {
      for (const s of f.sections) sections.add(s);
      if (f.sinceMs == null) sinceMs = null;
      else if (sinceMs != null) sinceMs = Math.min(sinceMs, f.sinceMs);
    }
    if (sinceMs === Number.POSITIVE_INFINITY) sinceMs = null;

    const bundle = await this.tradeExport.buildBundle({
      since: sinceMs == null ? undefined : new Date(sinceMs),
    });
    const focused = this.pickSections(bundle, sections);

    const head = [
      JSON.stringify({
        _type: 'diagnosticsMeta',
        checkedAt: new Date(report.checkedAtMs).toISOString(),
        checksRun: report.checksRun,
        errors: report.findings.filter((f) => f.severity === 'error').length,
        warnings: report.findings.filter((f) => f.severity === 'warn').length,
        sections: [...sections],
        sinceTs: sinceMs == null ? null : new Date(sinceMs).toISOString(),
        summary: report.summary,
      }),
      ...report.findings.map((f) =>
        JSON.stringify({ _type: 'diagnostic', ...f }),
      ),
    ];
    const content = [...head, this.tradeExport.buildNdjson(focused)].join('\n');

    return {
      fileName: `bot-debug-${new Date(report.checkedAtMs).toISOString().slice(0, 10)}.ndjson`,
      content,
      caption: formatExportCaption({
        errors: report.findings.filter((f) => f.severity === 'error').length,
        warns: report.findings.filter((f) => f.severity === 'warn').length,
        sinceMs,
        rowCounts: [
          { section: 'позиции', count: focused.futuresPositions.length },
          { section: 'ребалансы', count: focused.rebalances.length },
          { section: 'дни эквити', count: focused.strategyEquity.length },
          { section: 'ордера', count: focused.orders.length },
          { section: 'аудит', count: focused.auditLog.length },
          { section: 'банк', count: focused.capitalLedger.length },
        ],
      }),
    };
  }

  // --------------------------------------------------------------------

  /**
   * Снимок состояния. Всё, что читается здесь, — только чтение; эквити берётся
   * тем же путём, что и в `/stats` (биржа, иначе расчёт по журналу капитала),
   * чтобы дебаг и отчёт не расходились в числах.
   */
  private async collect(): Promise<DiagnosticsSnapshot> {
    const nowMs = Date.now();
    const equityFrom = new Date(nowMs - EQUITY_HISTORY_DAYS * DAY_MS);
    const auditFrom = new Date(nowMs - AUDIT_WINDOW_DAYS * DAY_MS);

    const [state, equityRows, positions, rebalances, auditRows, twrRows, cap] =
      await Promise.all([
        this.drizzle.db
          .select()
          .from(botState)
          .where(eq(botState.id, 'default'))
          .limit(1)
          .then((r) => r[0] ?? null),
        this.drizzle.db
          .select()
          .from(strategyEquityDaily)
          .where(gte(strategyEquityDaily.date, equityFrom))
          .orderBy(asc(strategyEquityDaily.date)),
        this.drizzle.db
          .select()
          .from(futuresPosition)
          .where(eq(futuresPosition.status, 'open')),
        this.drizzle.db
          .select()
          .from(rebalanceLog)
          .orderBy(desc(rebalanceLog.ts))
          .limit(REBALANCE_HISTORY_COUNT),
        this.drizzle.db
          .select()
          .from(auditLog)
          .where(
            and(
              gte(auditLog.createdAt, auditFrom),
              inArray(auditLog.action, WATCHED_ACTIONS),
            ),
          )
          .orderBy(asc(auditLog.createdAt)),
        // TWR — по ВСЕЙ кривой, а не по окну: пик просадки circuit breaker
        // считает от начала жизни стратегии (HR-M7).
        this.drizzle.db
          .select({ twrIndex: strategyEquityDaily.twrIndex })
          .from(strategyEquityDaily)
          .orderBy(asc(strategyEquityDaily.date)),
        this.capital.getSnapshot(),
      ]);

    const twrValues = twrRows
      .map((r) => r.twrIndex)
      .filter((x): x is number => x != null && x > 0);

    const tranches = Math.max(1, this.cfgNum('momentum.tranches', 5));
    const filterInMarket = state?.filterInMarket ?? true;

    return {
      nowMs,
      executionMode:
        this.config.get<string>('futures.executionMode') ?? 'PAPER',
      hasApiKeys: Boolean(this.config.get<string>('futures.apiKey')?.trim()),
      params: {
        universeSize: (this.config.get<string[]>('momentum.universe') ?? [])
          .length,
        lookbackDays: this.cfgNum('momentum.lookbackDays', 21),
        quantile: this.cfgNum('momentum.quantile', 0.33),
        rebalanceDays: this.cfgNum('momentum.rebalanceDays', 14),
        tranches,
        equityMaDays: this.cfgNum('momentum.equityMaDays', 30),
        filterFloor: this.cfgNum('momentum.filterFloor', 0),
        grossExposure: this.cfgNum('momentum.grossExposure', 1),
        maxLeverage: this.cfgNum('momentum.maxLeverage', 3),
        takerFeePercent: this.cfgNum('momentum.takerFeePercent', 0.06),
        maxEquityDrawdownPercent: this.cfgNum(
          'momentum.maxEquityDrawdownPercent',
          25,
        ),
        minLegNotionalUsdt: this.cfgNum('momentum.minLegNotionalUsdt', 20),
      },
      minWorkingBankUsdt: this.autoTrade.minWorkingBankUsdt,
      botState: {
        exists: state != null,
        autoTradeEnabled: state?.autoTradeEnabled ?? false,
        blockedReason: state?.blockedReason ?? null,
        filterInMarket,
        // То же чтение вектора, что у тика и `/stats`: пустой лейн берёт сводку.
        lanesInMarket: asFlagVector(
          state?.laneFilterInMarket,
          tranches,
          filterInMarket,
        ).filter(Boolean).length,
        nextRebalanceAtMs: state?.nextRebalanceAt?.getTime() ?? null,
        shadowBasketAtMs: state?.shadowBasketAt?.getTime() ?? null,
        shadowLegs:
          countSymbols(state?.shadowLongs) + countSymbols(state?.shadowShorts),
      },
      equityDays: equityRows.map((r) => ({
        dateMs: r.date.getTime(),
        createdAtMs: r.createdAt.getTime(),
        equityUsdt: r.equityUsdt,
        equityMa: r.equityMa,
        strategyIndex: r.strategyIndex,
        laneIndexes: laneIndexesOf(r.laneIndexes),
        twrIndex: r.twrIndex,
        inMarket: r.inMarket,
      })),
      openPositions: positions.map((p) => ({
        symbol: p.symbol,
        side: p.side,
        notionalUsdt: p.notionalUsdt,
        fundingCollectedUsdt: p.fundingCollectedUsdt,
        openedAtMs: p.openedAt.getTime(),
      })),
      rebalances: rebalances
        .map((r) => ({
          tsMs: r.ts.getTime(),
          longs: countSymbols(r.targetLongs),
          shorts: countSymbols(r.targetShorts),
          orders: Array.isArray(r.ordersPlaced) ? r.ordersPlaced.length : 0,
          grossExposureUsdt: r.grossExposureUsdt,
          filterInMarket: r.filterInMarket,
        }))
        // Запрос отдаёт свежие первыми, правила читают по возрастанию времени.
        .reverse(),
      audit: auditRows.map(
        (r): AuditEventSnap => ({
          tsMs: r.createdAt.getTime(),
          level: r.level,
          action: r.action,
          meta:
            typeof r.meta === 'object' &&
            r.meta !== null &&
            !Array.isArray(r.meta)
              ? (r.meta as Record<string, unknown>)
              : null,
        }),
      ),
      capital: {
        entryCount: cap.summary.entryCount,
        netContributedUsdt: cap.summary.netContributedUsdt,
        equityUsdt: cap.equityUsdt,
        expectedUsdt: cap.expectedUsdt,
        realizedPnlUsdt: cap.realizedPnlUsdt,
      },
      twr: {
        peak: twrValues.length > 0 ? Math.max(...twrValues) : null,
        current: twrValues.at(-1) ?? null,
      },
    };
  }

  private cfgNum(key: string, fallback: number): number {
    const v = this.config.get<number>(key);
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  /**
   * Оставляет в бандле только запрошенные секции и пересчитывает счётчики в
   * `meta`: счётчик, не совпадающий с содержимым файла, читается как «данные
   * потерялись», а не как «секция не запрашивалась».
   */
  private pickSections(
    bundle: TradeExportBundle,
    sections: Set<ExportSection>,
  ): TradeExportBundle {
    const orders = sections.has('orders') ? bundle.orders : [];
    const audit = sections.has('auditLog') ? bundle.auditLog : [];
    const ledger = sections.has('capitalLedger') ? bundle.capitalLedger : [];
    const futures = sections.has('futuresPositions')
      ? bundle.futuresPositions
      : [];
    const equity = sections.has('strategyEquity') ? bundle.strategyEquity : [];
    const rebalances = sections.has('rebalances') ? bundle.rebalances : [];
    return {
      // botState — снимок состояния, идёт всегда: это контекст любой проблемы.
      meta: {
        ...bundle.meta,
        orderCount: orders.length,
        orderTruncated: sections.has('orders') && bundle.meta.orderTruncated,
        auditLogCount: audit.length,
        auditLogTruncated:
          sections.has('auditLog') && bundle.meta.auditLogTruncated,
        capitalLedgerCount: ledger.length,
        capitalLedgerTruncated:
          sections.has('capitalLedger') && bundle.meta.capitalLedgerTruncated,
        futuresPositionCount: futures.length,
        strategyEquityCount: equity.length,
        rebalanceCount: rebalances.length,
      },
      orders,
      auditLog: audit,
      capitalLedger: ledger,
      botState: bundle.botState,
      futuresPositions: futures,
      strategyEquity: equity,
      rebalances,
    };
  }
}

/**
 * Лейн-кривые из jsonb. Не массив — строка старше перехода (`null`); внутри
 * массива всё, что не число, остаётся `null`: правила считают пропуски, и подмена
 * пропуска числом спрятала бы ровно то, что они ищут (HR-M8).
 */
function laneIndexesOf(raw: unknown): (number | null)[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.map((x: unknown) =>
    typeof x === 'number' && Number.isFinite(x) ? x : null,
  );
}

/** Длина jsonb-массива символов; всё, что не массив строк, считается пустым. */
function countSymbols(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  return raw.filter((x): x is string => typeof x === 'string').length;
}
