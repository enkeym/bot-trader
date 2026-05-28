import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { eq } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { botState } from '../drizzle/schema';
import { UsdtRubOracleService } from '../oracle/usdt-rub.service';

const BOT_STATE_ID = 'default';

export type BankSnapshot = {
  initialRub: number | null;
  currentRub: number | null;
  currency: string;
};

@Injectable()
export class BankService {
  private readonly log = new Logger(BankService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly oracle: UsdtRubOracleService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  async getSnapshot(): Promise<BankSnapshot> {
    const row = await this.drizzle.db
      .select({
        bankInitialRub: botState.bankInitialRub,
        bankCurrentRub: botState.bankCurrentRub,
        bankCurrency: botState.bankCurrency,
      })
      .from(botState)
      .where(eq(botState.id, BOT_STATE_ID))
      .limit(1)
      .then((r) => r[0] ?? null);
    return {
      initialRub:
        row?.bankInitialRub != null ? Number(row.bankInitialRub) : null,
      currentRub:
        row?.bankCurrentRub != null ? Number(row.bankCurrentRub) : null,
      currency: row?.bankCurrency ?? 'RUB',
    };
  }

  async isInitialized(): Promise<boolean> {
    const snap = await this.getSnapshot();
    return snap.initialRub != null && snap.initialRub > 0;
  }

  async setInitial(amountRub: number): Promise<void> {
    if (!(amountRub > 0) || !Number.isFinite(amountRub)) {
      throw new Error('Сумма банка должна быть положительной');
    }
    const value = amountRub.toFixed(2);
    const now = new Date();
    await this.drizzle.db
      .insert(botState)
      .values({
        id: BOT_STATE_ID,
        bankInitialRub: value,
        bankCurrentRub: value,
        bankCurrency: 'RUB',
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: botState.id,
        set: {
          bankInitialRub: value,
          bankCurrentRub: value,
          bankCurrency: 'RUB',
          updatedAt: now,
        },
      });
    await this.audit.log('info', 'bank_initialized', { amountRub });
  }

  async reset(): Promise<void> {
    const now = new Date();
    await this.drizzle.db
      .insert(botState)
      .values({
        id: BOT_STATE_ID,
        bankInitialRub: null,
        bankCurrentRub: null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: botState.id,
        set: {
          bankInitialRub: null,
          bankCurrentRub: null,
          updatedAt: now,
        },
      });
    await this.audit.log('info', 'bank_reset', {});
  }

  async applyPnlQuote(realizedPnlQuote: number): Promise<void> {
    if (!Number.isFinite(realizedPnlQuote) || realizedPnlQuote === 0) return;
    const rate = (await this.oracle.getUsdtRub()).rate;
    if (!(rate > 0)) {
      this.log.warn('oracle rate=0, пропускаю обновление банка');
      return;
    }
    const deltaRub = realizedPnlQuote * rate;
    const snap = await this.getSnapshot();
    if (snap.currentRub == null) return;
    const next = Math.max(0, snap.currentRub + deltaRub);
    const now = new Date();
    await this.drizzle.db
      .update(botState)
      .set({ bankCurrentRub: next.toFixed(2), updatedAt: now })
      .where(eq(botState.id, BOT_STATE_ID));
  }

  /**
   * Потолок позиции в quote-валюте (USDT) через конверсию RUB→USDT.
   * 0 если банк не инициализирован — вызовут установку через /bank set.
   */
  async getPositionCapQuote(): Promise<number> {
    const snap = await this.getSnapshot();
    if (snap.currentRub == null || snap.currentRub <= 0) return 0;
    const pct = Math.max(
      1,
      Math.min(100, this.config.get<number>('bank.positionCapPct') ?? 25),
    );
    const capRub = (snap.currentRub * pct) / 100;
    const rate = (await this.oracle.getUsdtRub()).rate;
    if (!(rate > 0)) return 0;
    return capRub / rate;
  }
}
