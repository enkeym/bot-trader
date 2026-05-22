import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { drizzle, PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export type DrizzleDb = PostgresJsDatabase<typeof schema>;

@Injectable()
export class DrizzleService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DrizzleService.name);
  private client!: postgres.Sql;
  db!: DrizzleDb;

  async onModuleInit() {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL не задан');

    this.client = postgres(url);
    this.db = drizzle(this.client, { schema });
    this.logger.log('Drizzle: подключение к БД');
  }

  async onModuleDestroy() {
    await this.client?.end();
  }
}
