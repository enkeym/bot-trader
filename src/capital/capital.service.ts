import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { asc, desc, eq } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { MexcFuturesService } from '../mexc/mexc-futures.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import {
  capitalLedger,
  futuresPosition,
  strategyEquityDaily,
} from '../drizzle/schema';
import {
  CapitalClassification,
  CapitalEntryKind,
  CapitalSummary,
  capitalPnl,
  classifyCapitalDeclaration,
  expectedEquityUsdt,
  pointAlreadyIncludesFlow,
  signedFlowUsdt,
  summarizeCapitalLedger,
  twrStep,
} from './capital-ledger.util';

/** Допуск сравнения `netContributedUsdt` точки с ledger: обе стороны округлены до 8 знаков. */
const NET_MATCH_TOLERANCE_USDT = 1e-6;

/** Полная картина банка на текущий момент. */
export interface CapitalSnapshot {
  summary: CapitalSummary;
  /**
   * Эквити фьючерс-счёта в USDT (маржа + нереализованный PnL).
   * null — нет ключей или биржа недоступна.
   */
  equityUsdt: number | null;
  /** Заработано ботом по закрытым позициям. */
  realizedPnlUsdt: number;
  /** Бумажный PnL открытого портфеля. */
  unrealizedPnlUsdt: number;
  /** Сколько должно быть на счёте, если деньги двигала только торговля. */
  expectedUsdt: number;
  /** Прибыль от банка: эквити − вложенный капитал. */
  pnlUsdt: number | null;
  pnlPercent: number | null;
}

export interface CapitalDeclarationPreview {
  classification: CapitalClassification;
  equityUsdt: number | null;
  expectedUsdt: number;
  summary: CapitalSummary;
}

/**
 * Банк бота: журнал вводов/выводов и точка отсчёта статистики.
 * Прибыль = эквити − чистый вложенный капитал, поэтому пополнение счёта не
 * выглядит как прибыль, а вывод — как убыток.
 */
@Injectable()
export class CapitalService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(CapitalService.name);
  private equitySnapshotTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly drizzle: DrizzleService,
    private readonly futures: MexcFuturesService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    const intervalMs =
      this.config.get<number>('capital.equitySnapshotIntervalMs') ?? 0;
    if (intervalMs <= 0) return;
    this.equitySnapshotTimer = setInterval(() => {
      this.takeEquitySnapshot().catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        this.log.warn(`equity snapshot: ${msg}`);
      });
    }, intervalMs);
  }

  onModuleDestroy() {
    if (this.equitySnapshotTimer) clearInterval(this.equitySnapshotTimer);
  }

  /**
   * Периодический снимок эквити в audit log — независимо от ручных записей
   * CapitalLedger (те редки: только вводы/выводы/сверка). Без снимков нельзя
   * посчитать просадку/Sharpe по кривой эквити в выгрузке (§ export analysis).
   * null-эквити (нет ключей/биржа недоступна) не пишем — не завышаем шум.
   */
  private async takeEquitySnapshot(): Promise<void> {
    const snap = await this.getSnapshot();
    if (snap.equityUsdt == null) return;
    await this.audit.log('info', 'equity_snapshot', {
      equityUsdt: snap.equityUsdt,
      netContributedUsdt: snap.summary.netContributedUsdt,
      realizedPnlUsdt: snap.realizedPnlUsdt,
      unrealizedPnlUsdt: snap.unrealizedPnlUsdt,
      pnlUsdt: snap.pnlUsdt,
      pnlPercent: snap.pnlPercent,
    });
  }

  private get tolerancePercent(): number {
    return this.config.get<number>('capital.diffTolerancePercent') ?? 1;
  }

  private get minToleranceUsdt(): number {
    return this.config.get<number>('capital.minToleranceUsdt') ?? 1;
  }

  async getSummary(): Promise<CapitalSummary> {
    const rows = await this.drizzle.db
      .select({
        kind: capitalLedger.kind,
        amountUsdt: capitalLedger.amountUsdt,
        createdAt: capitalLedger.createdAt,
      })
      .from(capitalLedger)
      .orderBy(asc(capitalLedger.createdAt));

    return summarizeCapitalLedger(
      rows.map((r) => ({
        kind: r.kind as CapitalEntryKind,
        amountUsdt: Number(r.amountUsdt),
        createdAt: r.createdAt,
      })),
    );
  }

  /**
   * База для процентов и для порога просадки. Журнал приоритетнее env:
   * STATS_EQUITY_BASELINE_USDT остаётся только для счетов, где банк ещё не введён.
   */
  async getBaselineUsdt(): Promise<number | null> {
    const summary = await this.getSummary();
    if (summary.netContributedUsdt > 0) return summary.netContributedUsdt;
    return this.config.get<number | null>('stats.equityBaselineQuote') ?? null;
  }

  async isBankInitialized(): Promise<boolean> {
    const summary = await this.getSummary();
    return summary.entryCount > 0;
  }

  async getSnapshot(): Promise<CapitalSnapshot> {
    const [summary, realizedPnlUsdt, unrealizedPnlUsdt, equity] =
      await Promise.all([
        this.getSummary(),
        this.getRealizedPnlUsdt(),
        this.getUnrealizedPnlUsdt(),
        // Эквити фьючерс-счёта уже включает нереализованный PnL позиций.
        // Ключей нет — метод сам вернёт futures_keys_missing, отдельной
        // проверки «разрешено ли исполнение» тут не нужно.
        this.futures.getAssets(),
      ]);

    const equityUsdt = equity.ok ? equity.assets.equityUsdt : null;
    if (!equity.ok) {
      this.log.warn(`Эквити недоступно: ${equity.error}`);
    }

    const expectedUsdt = expectedEquityUsdt({
      netContributedUsdt: summary.netContributedUsdt,
      realizedPnlUsdt,
      unrealizedPnlUsdt,
    });

    const pnl =
      equityUsdt != null
        ? capitalPnl({
            equityUsdt,
            netContributedUsdt: summary.netContributedUsdt,
          })
        : null;

    return {
      summary,
      equityUsdt,
      realizedPnlUsdt,
      unrealizedPnlUsdt,
      expectedUsdt,
      pnlUsdt: pnl?.pnlUsdt ?? null,
      pnlPercent: pnl?.pnlPercent ?? null,
    };
  }

  /**
   * Что означает введённая сумма: первая запись банка, пополнение, вывод или сверка.
   * Ничего не пишет — решение подтверждает пользователь.
   */
  async previewDeclaration(
    declaredUsdt: number,
  ): Promise<CapitalDeclarationPreview> {
    const snap = await this.getSnapshot();
    const classification = classifyCapitalDeclaration({
      declaredUsdt,
      expectedUsdt: snap.expectedUsdt,
      hasPriorEntries: snap.summary.entryCount > 0,
      tolerancePercent: this.tolerancePercent,
      minToleranceUsdt: this.minToleranceUsdt,
    });
    return {
      classification,
      equityUsdt: snap.equityUsdt,
      expectedUsdt: snap.expectedUsdt,
      summary: snap.summary,
    };
  }

  async recordEntry(p: {
    kind: CapitalEntryKind;
    amountUsdt: number;
    declaredUsdt: number;
    exchangeEquityUsdt: number | null;
    telegramId?: string;
    note?: string;
  }): Promise<CapitalSummary> {
    await this.drizzle.db.insert(capitalLedger).values({
      id: randomUUID(),
      kind: p.kind,
      amountUsdt: Math.abs(p.amountUsdt).toFixed(8),
      declaredEquityUsdt: p.declaredUsdt.toFixed(8),
      exchangeEquityUsdt: p.exchangeEquityUsdt?.toFixed(8) ?? null,
      telegramId: p.telegramId ?? null,
      note: p.note ?? null,
      createdAt: new Date(),
    });

    const summary = await this.getSummary();
    await this.audit.log('info', 'capital_entry_recorded', {
      kind: p.kind,
      amountUsdt: p.amountUsdt,
      declaredUsdt: p.declaredUsdt,
      exchangeEquityUsdt: p.exchangeEquityUsdt,
      netContributedUsdt: summary.netContributedUsdt,
    });

    const flowUsdt = signedFlowUsdt(p.kind, p.amountUsdt);
    if (flowUsdt !== 0 && p.exchangeEquityUsdt != null) {
      // Ledger уже записан — сбой правки кривой не должен выглядеть для
      // пользователя как несостоявшаяся запись банка.
      try {
        await this.reattributeLateFlow({
          flowUsdt,
          exchangeEquityUsdt: p.exchangeEquityUsdt,
          netContributedUsdt: summary.netContributedUsdt,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.log.warn(`twr reattribute: ${msg}`);
      }
    }
    return summary;
  }

  /**
   * LIVE-ловушка позднего `/bank` (HR-M7): деньги пришли на биржу до дневного
   * тика, а в ledger записаны после него. Тик уже снял точку с новой эквити
   * при `flow = 0` — TWR получил фальшивый скачок, а следующий тик вычел бы
   * поток из дня без движения и мог сорвать circuit breaker на ровном месте.
   *
   * Если по биржевой эквити видно, что последняя точка уже содержит поток,
   * относим его к ней: переписываем `netContributedUsdt` и пересчитываем
   * `twrIndex` той же формулой, что и тик. Читатели пика (`twrCurve`)
   * считают максимум по таблице заново, отдельного сброса им не нужно.
   * В PAPER без ключей биржевой эквити нет, и ловушки нет: эквити тика —
   * это сам ledger.
   */
  private async reattributeLateFlow(p: {
    flowUsdt: number;
    exchangeEquityUsdt: number;
    netContributedUsdt: number;
  }): Promise<void> {
    const [last, prev] = await this.drizzle.db
      .select({
        id: strategyEquityDaily.id,
        date: strategyEquityDaily.date,
        equityUsdt: strategyEquityDaily.equityUsdt,
        netContributedUsdt: strategyEquityDaily.netContributedUsdt,
        twrIndex: strategyEquityDaily.twrIndex,
      })
      .from(strategyEquityDaily)
      .orderBy(desc(strategyEquityDaily.date))
      .limit(2);
    // Первая точка кривой — индекс 1.0 без ретёрна, править в ней нечего.
    if (last == null || prev == null) return;
    if (prev.twrIndex == null || !(prev.equityUsdt > 0)) return;
    // Точка уже учла другой поток после себя — её TWR не наш, не трогаем.
    const netBefore = p.netContributedUsdt - p.flowUsdt;
    if (
      last.netContributedUsdt == null ||
      Math.abs(last.netContributedUsdt - netBefore) > NET_MATCH_TOLERANCE_USDT
    ) {
      return;
    }
    if (
      !pointAlreadyIncludesFlow({
        pointEquityUsdt: last.equityUsdt,
        exchangeEquityUsdt: p.exchangeEquityUsdt,
        flowUsdt: p.flowUsdt,
      })
    ) {
      return;
    }

    const twrIndex = twrStep({
      prevEquityUsdt: prev.equityUsdt,
      prevIndex: prev.twrIndex,
      equityUsdt: last.equityUsdt,
      flowUsdt: p.flowUsdt,
    });
    await this.drizzle.db
      .update(strategyEquityDaily)
      .set({ netContributedUsdt: p.netContributedUsdt, twrIndex })
      .where(eq(strategyEquityDaily.id, last.id));
    await this.audit.log('warn', 'twr_flow_reattributed', {
      date: last.date.toISOString().slice(0, 10),
      flowUsdt: p.flowUsdt,
      equityUsdt: last.equityUsdt,
      exchangeEquityUsdt: p.exchangeEquityUsdt,
      twrIndexBefore: last.twrIndex,
      twrIndexAfter: twrIndex,
    });
  }

  /**
   * Реализованный PnL по закрытым перп-позициям. Источник — сама таблица
   * позиций, а не payload ордеров: у фьючерса закрытая позиция — это и есть
   * сделка, а один ордер может закрывать её лишь частично.
   */
  private async getRealizedPnlUsdt(): Promise<number> {
    const rows = await this.drizzle.db
      .select({ realizedPnlUsdt: futuresPosition.realizedPnlUsdt })
      .from(futuresPosition);

    let sum = 0;
    for (const r of rows) {
      if (r.realizedPnlUsdt != null && Number.isFinite(r.realizedPnlUsdt)) {
        sum += r.realizedPnlUsdt;
      }
    }
    return Number(sum.toFixed(8));
  }

  /**
   * Нереализованный PnL по открытому портфелю. Считается через нотионал,
   * а не через контракты: `notional × (mark/entry − 1) × направление` даёт то
   * же число, но не требует спек контракта (contractSize уже зашит в нотионал
   * на момент входа) — на один сетевой запрос на символ меньше.
   *
   * Читаем таблицу напрямую, а не через RebalanceService: OrderModule
   * импортирует CapitalModule, и обратная зависимость замкнула бы цикл.
   */
  private async getUnrealizedPnlUsdt(): Promise<number> {
    const rows = await this.drizzle.db
      .select({
        symbol: futuresPosition.symbol,
        side: futuresPosition.side,
        entryPrice: futuresPosition.entryPrice,
        notionalUsdt: futuresPosition.notionalUsdt,
      })
      .from(futuresPosition)
      .where(eq(futuresPosition.status, 'open'));

    let total = 0;
    for (const r of rows) {
      if (!(r.entryPrice > 0) || !(r.notionalUsdt > 0)) continue;
      const tick = await this.futures.getTicker(r.symbol);
      // Цена недоступна — считаем вклад позиции нулевым, а не роняем весь расчёт:
      // это оценка для отчёта, эквити берётся с биржи отдельно.
      if (!tick.ok) continue;
      const mark = tick.ticker.fairPrice || tick.ticker.lastPrice;
      if (!(mark > 0)) continue;
      const dir = r.side === 'short' ? -1 : 1;
      total += r.notionalUsdt * (mark / r.entryPrice - 1) * dir;
    }
    return Number(total.toFixed(8));
  }
}
