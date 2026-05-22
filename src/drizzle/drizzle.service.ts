import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { drizzle, PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import * as schema from './schema';

export type DrizzleDb = PostgresJsDatabase<typeof schema>;

@Injectable()
export class DrizzleService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DrizzleService.name);
  private migrationClient!: postgres.Sql;
  private queryClient!: postgres.Sql;
  db!: DrizzleDb;

  async onModuleInit() {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL не задан');

    // Отдельный клиент для миграций (max: 1 соединение — требование drizzle migrator)
    this.migrationClient = postgres(url, { max: 1 });
    this.queryClient = postgres(url);
    this.db = drizzle(this.queryClient, { schema });

    const migDb = drizzle(this.migrationClient, { schema });
    await migrate(migDb, { migrationsFolder: 'drizzle/migrations' });
    this.logger.log('Drizzle: миграции применены');
  }

  async onModuleDestroy() {
    await this.queryClient?.end();
    await this.migrationClient?.end();
  }
}
