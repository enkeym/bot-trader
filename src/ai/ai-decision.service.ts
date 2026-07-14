import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { randomUUID } from 'crypto';
import { eq, gte, lt } from 'drizzle-orm';
import { DrizzleService } from '../drizzle/drizzle.service';
import { aiDecision } from '../drizzle/schema';
import type { AiDecision } from './deepseek.service';

/** Сводка по журналу решений за период — основа пост-анализа качества фильтра. */
export interface AiDecisionStats {
  total: number;
  buy: number;
  skip: number;
  /** Отказы модели (consulted=false): fail-closed блокировал вход. */
  failures: number;
  /** Средняя уверенность по отвеченным решениям; null — таких не было. */
  avgConfidence: number | null;
  /** Сколько BUY-решений реально дошли до ордера (есть orderIntentId). */
  buyWithOrder: number;
  /** Частота флагов чеклиста: номер флага → сколько раз сработал. */
  flagCounts: Record<string, number>;
}

const DEFAULT_RETENTION_DAYS = 30;

/**
 * Журнал решений ИИ: запись + retention. Хранение ограничено 30 днями
 * (AI_DECISION_RETENTION_DAYS) — этого хватает, чтобы сопоставить SKIP/BUY с
 * фактическим исходом сделок и откалибровать DEEPSEEK_MIN_CONFIDENCE, но БД не
 * растёт бесконечно. Запись никогда не роняет тик: ошибка вставки только логируется.
 */
@Injectable()
export class AiDecisionService {
  private readonly log = new Logger(AiDecisionService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly config: ConfigService,
  ) {}

  private retentionDays(): number {
    return (
      this.config.get<number>('ai.decisionRetentionDays') ??
      DEFAULT_RETENTION_DAYS
    );
  }

  /**
   * Записать решение. Возвращает id строки, чтобы вызывающий мог привязать её к
   * ордеру через linkOrderIntent, если вход состоялся. Решения из кэша (cached)
   * не пишутся — по этой свече запись уже есть.
   */
  async record(params: {
    symbol: string;
    decision: AiDecision;
  }): Promise<string | null> {
    const { symbol, decision } = params;
    if (decision.cached) return null;

    const id = randomUUID();
    try {
      await this.drizzle.db.insert(aiDecision).values({
        id,
        symbol,
        consulted: decision.consulted,
        action: decision.action,
        confidence:
          decision.confidence != null ? String(decision.confidence) : null,
        reason: decision.reason,
        flags: decision.flags,
        news: decision.news,
        sources: decision.sources.length > 0 ? decision.sources : null,
        latencyMs: decision.latencyMs ?? null,
        model: decision.model ?? null,
        promptTokens: decision.usage?.promptTokens ?? null,
        completionTokens: decision.usage?.completionTokens ?? null,
        totalTokens: decision.usage?.totalTokens ?? null,
        createdAt: new Date(),
      });
      return id;
    } catch (e) {
      // Журнал — диагностика, а не критический путь: тик не должен падать из-за него.
      this.log.error(
        `ai_decision persist failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    }
  }

  /** Привязать записанное решение к ордеру — только если вход реально состоялся. */
  async linkOrderIntent(
    decisionId: string,
    orderIntentId: string,
  ): Promise<void> {
    try {
      await this.drizzle.db
        .update(aiDecision)
        .set({ orderIntentId })
        .where(eq(aiDecision.id, decisionId));
    } catch (e) {
      this.log.error(
        `ai_decision link failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /** Сводка за последние N дней — для отчёта и калибровки порога уверенности. */
  async statsSince(since: Date): Promise<AiDecisionStats> {
    const rows = await this.drizzle.db
      .select()
      .from(aiDecision)
      .where(gte(aiDecision.createdAt, since));

    const stats: AiDecisionStats = {
      total: rows.length,
      buy: 0,
      skip: 0,
      failures: 0,
      avgConfidence: null,
      buyWithOrder: 0,
      flagCounts: {},
    };

    let confSum = 0;
    let confCount = 0;
    for (const r of rows) {
      if (!r.consulted) {
        stats.failures++;
        continue;
      }
      if (r.action === 'BUY') {
        stats.buy++;
        if (r.orderIntentId != null) stats.buyWithOrder++;
      } else if (r.action === 'SKIP') {
        stats.skip++;
      }
      const conf = r.confidence != null ? Number(r.confidence) : NaN;
      if (Number.isFinite(conf)) {
        confSum += conf;
        confCount++;
      }
      if (Array.isArray(r.flags)) {
        for (const f of r.flags as unknown[]) {
          const key = String(f);
          stats.flagCounts[key] = (stats.flagCounts[key] ?? 0) + 1;
        }
      }
    }
    stats.avgConfidence = confCount > 0 ? confSum / confCount : null;
    return stats;
  }

  /**
   * Retention: раз в сутки удаляем решения старше AI_DECISION_RETENTION_DAYS.
   * Индекс по createdAt делает удаление дешёвым.
   */
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async purgeOldDecisions(): Promise<void> {
    const days = this.retentionDays();
    if (!(days > 0)) return;
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60_000);
    try {
      const deleted = await this.drizzle.db
        .delete(aiDecision)
        .where(lt(aiDecision.createdAt, cutoff))
        .returning({ id: aiDecision.id });
      if (deleted.length > 0) {
        this.log.log(
          `AiDecision: удалено ${deleted.length} записей старше ${days} дн.`,
        );
      }
    } catch (e) {
      this.log.error(
        `ai_decision purge failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}
