import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { DrizzleService } from '../drizzle/drizzle.service';
import { spotPosition, SpotPositionRow } from '../drizzle/schema';

export type SpotPositionStatus = 'open' | 'reconcile_pending';

/**
 * Открытая позиция в виде, пригодном для арифметики: numeric-колонки Postgres
 * приезжают строками, и сравнивать их с ценой напрямую нельзя.
 */
export interface SpotPositionState {
  id: string;
  symbol: string;
  status: SpotPositionStatus;
  qtyBase: number;
  avgEntryUsdt: number;
  avgFillPriceUsdt: number;
  peakMarkUsdt: number;
  trailingStopUsdt: number;
  tpPriceUsdt: number;
  slPriceUsdt: number;
  tp1PriceUsdt: number;
  tp2PriceUsdt: number;
  tp1Done: boolean;
  initialStopDistUsdt: number;
  openedAt: Date | null;
  timeStopExtensionUsed: boolean;
  riskPercentAtOpen: number | null;
}

/** Поля сопровождения, которые тик переписывает целиком. */
export interface SpotPositionPatch {
  qtyBase: number;
  avgEntryUsdt: number;
  /** undefined — не трогаем колонку (legacy-вызовы без fill-цены). */
  avgFillPriceUsdt?: number;
  peakMarkUsdt: number;
  trailingStopUsdt: number;
  tpPriceUsdt: number;
  slPriceUsdt: number;
  tp1PriceUsdt: number;
  tp2PriceUsdt: number;
  tp1Done: boolean;
  initialStopDistUsdt: number;
  timeStopExtensionUsed: boolean;
  /** undefined — не трогаем; Date/null — выставляем (открытие/закрытие). */
  openedAt?: Date | null;
  riskPercentAtOpen?: number | null;
}

function num(v: string | null): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function toState(row: SpotPositionRow): SpotPositionState {
  return {
    id: row.id,
    symbol: row.symbol,
    status: row.status === 'reconcile_pending' ? 'reconcile_pending' : 'open',
    qtyBase: num(row.qtyBase),
    avgEntryUsdt: num(row.avgEntryUsdt),
    avgFillPriceUsdt: num(row.avgFillPriceUsdt),
    peakMarkUsdt: num(row.peakMarkUsdt),
    trailingStopUsdt: num(row.trailingStopUsdt),
    tpPriceUsdt: num(row.tpPriceUsdt),
    slPriceUsdt: num(row.slPriceUsdt),
    tp1PriceUsdt: num(row.tp1PriceUsdt),
    tp2PriceUsdt: num(row.tp2PriceUsdt),
    tp1Done: row.tp1Done,
    initialStopDistUsdt: num(row.initialStopDistUsdt),
    openedAt: row.openedAt,
    timeStopExtensionUsed: row.timeStopExtensionUsed,
    riskPercentAtOpen:
      row.riskPercentAtOpen == null ? null : num(row.riskPercentAtOpen),
  };
}

/**
 * Хранилище открытых спот-позиций (§5.2). Единственное место, которое знает, что
 * позиция — строка в БД: сопровождение работает с SpotPositionState.
 *
 * Строка существует ровно пока позиция открыта — закрытие её удаляет. «Ноль
 * строк» и «нет позиции» — одно и то же состояние, отдельного флага нет.
 */
@Injectable()
export class SpotPositionService {
  constructor(private readonly drizzle: DrizzleService) {}

  /** Все позиции под сопровождением, включая reconcile_pending (§5.4.1). */
  async listAll(): Promise<SpotPositionState[]> {
    const rows = await this.drizzle.db.select().from(spotPosition);
    return rows.map(toState);
  }

  async findBySymbol(symbol: string): Promise<SpotPositionState | null> {
    const row = await this.drizzle.db
      .select()
      .from(spotPosition)
      .where(eq(spotPosition.symbol, symbol))
      .limit(1)
      .then((r) => r[0] ?? null);
    return row ? toState(row) : null;
  }

  async countAll(): Promise<number> {
    const rows = await this.drizzle.db
      .select({ id: spotPosition.id })
      .from(spotPosition);
    return rows.length;
  }

  /**
   * Записать состояние позиции по символу. Уникальный индекс по (symbol) делает
   * вставку дубля по той же монете невозможной — инвариант «один символ — одна
   * позиция» держит БД, а не эта проверка existing (она лишь выбирает
   * INSERT/UPDATE).
   */
  async save(symbol: string, patch: SpotPositionPatch): Promise<void> {
    const now = new Date();
    const values = {
      symbol,
      qtyBase: patch.qtyBase.toFixed(8),
      avgEntryUsdt: patch.avgEntryUsdt.toFixed(8),
      ...(patch.avgFillPriceUsdt !== undefined
        ? { avgFillPriceUsdt: patch.avgFillPriceUsdt.toFixed(8) }
        : {}),
      peakMarkUsdt: patch.peakMarkUsdt.toFixed(8),
      trailingStopUsdt: patch.trailingStopUsdt.toFixed(8),
      tpPriceUsdt: patch.tpPriceUsdt.toFixed(8),
      slPriceUsdt: patch.slPriceUsdt.toFixed(8),
      tp1PriceUsdt: patch.tp1PriceUsdt.toFixed(8),
      tp2PriceUsdt: patch.tp2PriceUsdt.toFixed(8),
      tp1Done: patch.tp1Done,
      initialStopDistUsdt: patch.initialStopDistUsdt.toFixed(8),
      timeStopExtensionUsed: patch.timeStopExtensionUsed,
      ...(patch.openedAt !== undefined ? { openedAt: patch.openedAt } : {}),
      ...(patch.riskPercentAtOpen !== undefined
        ? {
            riskPercentAtOpen:
              patch.riskPercentAtOpen === null
                ? null
                : patch.riskPercentAtOpen.toFixed(3),
          }
        : {}),
      updatedAt: now,
    };

    const existing = await this.drizzle.db
      .select({ id: spotPosition.id })
      .from(spotPosition)
      .where(eq(spotPosition.symbol, symbol))
      .limit(1)
      .then((r) => r[0] ?? null);

    if (existing) {
      await this.drizzle.db
        .update(spotPosition)
        .set(values)
        .where(eq(spotPosition.id, existing.id));
      return;
    }

    await this.drizzle.db
      .insert(spotPosition)
      .values({ id: randomUUID(), status: 'open', ...values, createdAt: now });
  }

  /** Позиция закрыта — строки больше нет. */
  async remove(symbol: string): Promise<void> {
    await this.drizzle.db
      .delete(spotPosition)
      .where(eq(spotPosition.symbol, symbol));
  }

  /**
   * §5.4.1: неподтверждённый fill помечает КОНКРЕТНУЮ позицию. Гейт новых входов
   * остаётся глобальным, но остальные позиции продолжают сопровождаться.
   */
  async setStatus(symbol: string, status: SpotPositionStatus): Promise<void> {
    await this.drizzle.db
      .update(spotPosition)
      .set({ status, updatedAt: new Date() })
      .where(eq(spotPosition.symbol, symbol));
  }

  async findReconcilePending(): Promise<SpotPositionState | null> {
    const row = await this.drizzle.db
      .select()
      .from(spotPosition)
      .where(eq(spotPosition.status, 'reconcile_pending'))
      .limit(1)
      .then((r) => r[0] ?? null);
    return row ? toState(row) : null;
  }

  /**
   * Символы, по которым уже есть позиция — кандидат исключается до вызова ИИ
   * (§5.3.2). Статус НЕ фильтруем: reconcile_pending означает, что монета у нас
   * на руках (и хуже — состояние по ней неясно), поэтому вход по ней запрещён
   * тем более.
   */
  async openSymbols(): Promise<Set<string>> {
    const rows = await this.drizzle.db
      .select({ symbol: spotPosition.symbol })
      .from(spotPosition);
    return new Set(rows.map((r) => r.symbol));
  }
}
