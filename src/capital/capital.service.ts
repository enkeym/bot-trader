import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { and, asc, eq } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { MexcSpotService } from '../mexc/mexc-spot.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { capitalLedger, orderIntent, spotPosition } from '../drizzle/schema';
import {
  CapitalClassification,
  CapitalEntryKind,
  CapitalSummary,
  capitalPnl,
  classifyCapitalDeclaration,
  expectedEquityUsdt,
  summarizeCapitalLedger,
} from './capital-ledger.util';

/** Только та часть payload ордера, которая нужна для PnL. */
type SellPayloadPnl = {
  spot?: { side?: string };
  roundtrip?: { realizedPnlUsdtEstimate?: number | null };
};

/** Полная картина банка на текущий момент. */
export interface CapitalSnapshot {
  summary: CapitalSummary;
  /** Эквити всего Spot-счёта в USDT. null — нет ключей или биржа недоступна. */
  equityUsdt: number | null;
  /** Заработано ботом по закрытым сделкам. */
  realizedPnlUsdt: number;
  /** Бумажный PnL открытой позиции. */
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
    // Адаптер биржи MEXC (историческое имя поля сохранено ради минимального диффа).
    private readonly binanceSpot: MexcSpotService,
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
        this.binanceSpot.spotExecutionAllowed()
          ? this.binanceSpot.getSpotEquityUsdt()
          : Promise.resolve({ ok: false as const, error: 'Нет ключей API' }),
      ]);

    const equityUsdt = equity.ok ? equity.equityUsdt : null;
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
    return summary;
  }

  /** Суммарный реализованный PnL бота по закрытым сделкам (EXECUTED SELL). */
  private async getRealizedPnlUsdt(): Promise<number> {
    const rows = await this.drizzle.db
      .select({ payload: orderIntent.payload })
      .from(orderIntent)
      .where(
        and(
          eq(orderIntent.provider, 'binance_spot'),
          eq(orderIntent.status, 'EXECUTED'),
        ),
      );

    let sum = 0;
    for (const r of rows) {
      const p = r.payload as SellPayloadPnl | null;
      if (p?.spot?.side !== 'SELL') continue;
      const rp = p.roundtrip?.realizedPnlUsdtEstimate;
      if (rp != null && Number.isFinite(rp)) sum += rp;
    }
    return Number(sum.toFixed(8));
  }

  /** Бумажный PnL открытой позиции по текущей цене. */
  /**
   * Нереализованный PnL по всем открытым позициям. Читаем таблицу напрямую, а
   * не через SpotPositionService: OrderModule импортирует CapitalModule, и
   * обратная зависимость замкнула бы цикл.
   */
  private async getUnrealizedPnlUsdt(): Promise<number> {
    const rows = await this.drizzle.db
      .select({
        symbol: spotPosition.symbol,
        tracked: spotPosition.qtyBase,
        avgEntry: spotPosition.avgEntryUsdt,
      })
      .from(spotPosition);

    let total = 0;
    for (const r of rows) {
      const tracked = Number(r.tracked ?? 0);
      const avgEntry = Number(r.avgEntry ?? 0);
      if (!(tracked > 0) || !(avgEntry > 0)) continue;
      const tick = await this.binanceSpot.getTickerPrice(r.symbol);
      // Цена недоступна — считаем вклад позиции нулевым, а не роняем весь расчёт:
      // это оценка для отчёта, эквити берётся с биржи отдельно.
      if (!tick.ok) continue;
      total += tracked * (tick.price - avgEntry);
    }
    return Number(total.toFixed(8));
  }
}
