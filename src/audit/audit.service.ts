import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DrizzleService } from '../drizzle/drizzle.service';
import { auditLog } from '../drizzle/schema';

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly drizzle: DrizzleService) {}

  async log(
    level: 'info' | 'warn' | 'error',
    action: string,
    meta?: Record<string, unknown>,
  ) {
    const line = { action, ...meta };
    if (level === 'error') this.logger.error(JSON.stringify(line));
    else if (level === 'warn') this.logger.warn(JSON.stringify(line));
    else this.logger.log(JSON.stringify(line));

    try {
      await this.drizzle.db.insert(auditLog).values({
        id: randomUUID(),
        level,
        action,
        meta: meta ?? null,
        createdAt: new Date(),
      });
    } catch (e) {
      this.logger.error(`audit persist failed: ${e}`);
    }
  }
}
