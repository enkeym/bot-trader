import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { DrizzleService } from '../drizzle/drizzle.service';
import { orderIntent, OrderIntentRow } from '../drizzle/schema';

type CreateIdempotentParams = {
  idempotencyKey: string;
  provider: string;
  side: string;
  status: string;
  payload?: Record<string, unknown>;
};

type CreateIdempotentResult = {
  record: OrderIntentRow;
  created: boolean;
};

// PostgreSQL unique constraint violation
const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class OrderIntentService {
  constructor(private readonly drizzle: DrizzleService) {}

  async createIdempotent(
    params: CreateIdempotentParams,
  ): Promise<CreateIdempotentResult> {
    const db = this.drizzle.db;

    const existing = await db
      .select()
      .from(orderIntent)
      .where(eq(orderIntent.idempotencyKey, params.idempotencyKey))
      .limit(1)
      .then((r) => r[0] ?? null);

    if (existing) return { record: existing, created: false };

    try {
      const now = new Date();
      const record = await db
        .insert(orderIntent)
        .values({
          id: randomUUID(),
          idempotencyKey: params.idempotencyKey,
          provider: params.provider,
          side: params.side,
          status: params.status,
          payload: params.payload ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .then((r) => r[0]);

      return { record, created: true };
    } catch (e: unknown) {
      const code =
        e && typeof e === 'object' && 'code' in e
          ? (e as { code?: string }).code
          : undefined;
      if (code === PG_UNIQUE_VIOLATION) {
        const record = await db
          .select()
          .from(orderIntent)
          .where(eq(orderIntent.idempotencyKey, params.idempotencyKey))
          .limit(1)
          .then((r) => {
            if (!r[0]) throw new Error('OrderIntent not found after conflict');
            return r[0];
          });
        return { record, created: false };
      }
      throw e;
    }
  }

  /**
   * Переход статуса интента (PENDING → EXECUTED/FAILED/UNRECONCILED и т.п.)
   * с опциональной заменой payload. Возвращает обновлённую запись.
   */
  async updateById(
    id: string,
    patch: { status: string; payload?: Record<string, unknown> },
  ): Promise<OrderIntentRow> {
    const record = await this.drizzle.db
      .update(orderIntent)
      .set({
        status: patch.status,
        ...(patch.payload !== undefined ? { payload: patch.payload } : {}),
        updatedAt: new Date(),
      })
      .where(eq(orderIntent.id, id))
      .returning()
      .then((r) => r[0]);
    if (!record) throw new Error(`OrderIntent '${id}' not found`);
    return record;
  }
}
