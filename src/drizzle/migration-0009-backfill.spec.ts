import * as fs from 'fs';
import * as path from 'path';
import postgres, { Sql } from 'postgres';

/**
 * Бэкфилл миграции 0009 (§5.7.2): позиция переезжает из колонок-синглтона
 * BotState в таблицу SpotPosition. Проверять это можно только настоящим
 * Postgres — бэкфилл целиком живёт в SQL миграции, а не в коде.
 *
 * Прогон: TEST_DATABASE_URL=postgres://... npx jest migration-0009
 * Без переменной сьют пропускается — обычный `npm test` остаётся без БД.
 */

const url = process.env.TEST_DATABASE_URL;
const withDb = url ? describe : describe.skip;

const MIGRATIONS_DIR = path.join(process.cwd(), 'drizzle', 'migrations');

/** Файлы миграций по возрастанию номера: 0000_…sql, 0001_…sql, … */
function migrationFiles(): string[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

async function applyMigration(sql: Sql, file: string): Promise<void> {
  const body = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
  // Тот же разделитель, что использует drizzle-kit при генерации.
  const statements = body
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) await sql.unsafe(stmt);
}

/** Все миграции ДО 0009 — состояние схемы, в котором бот жил до релиза. */
async function applyMigrationsBefore0009(sql: Sql): Promise<void> {
  for (const f of migrationFiles()) {
    if (f.startsWith('0009')) return;
    await applyMigration(sql, f);
  }
}

async function apply0009(sql: Sql): Promise<void> {
  const file = migrationFiles().find((f) => f.startsWith('0009'));
  if (!file) throw new Error('миграция 0009 не найдена');
  await applyMigration(sql, file);
}

/**
 * Чистая схема на каждый тест: миграции не квалифицируют схему, поэтому
 * search_path полностью изолирует прогоны друг от друга и от чужих данных.
 */
async function freshSchema(name: string): Promise<Sql> {
  const admin = postgres(url as string, { max: 1 });
  try {
    await admin.unsafe(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await admin.unsafe(`CREATE SCHEMA "${name}"`);
  } finally {
    await admin.end();
  }
  return postgres(url as string, {
    max: 1,
    connection: { search_path: `"${name}"` },
  });
}

type PositionRow = {
  symbol: string;
  status: string;
  qtyBase: string;
  avgEntryUsdt: string;
  avgFillPriceUsdt: string;
  tp1Done: boolean;
  slPriceUsdt: string;
  initialStopDistUsdt: string;
  openedAt: Date | null;
  timeStopExtensionUsed: boolean;
  riskPercentAtOpen: string | null;
};

withDb('миграция 0009: бэкфилл позиции из BotState', () => {
  let sql: Sql;

  afterEach(async () => {
    await sql?.end();
  });

  const positions = () =>
    sql<PositionRow[]>`SELECT * FROM "SpotPosition"` as unknown as Promise<
      PositionRow[]
    >;

  it('открытая позиция переезжает в SpotPosition со всеми полями', async () => {
    sql = await freshSchema('mig0009_open');
    await applyMigrationsBefore0009(sql);
    const openedAt = new Date('2026-07-15T10:00:00.000Z');
    await sql`
      INSERT INTO "BotState" (
        "id", "activeSymbol", "spotTrackedBtc", "spotAvgEntryUsdt",
        "spotAvgFillPriceUsdt", "spotRoundtripPeakMarkUsdt",
        "spotTrailingStopUsdt", "spotTpPriceUsdt", "spotSlPriceUsdt",
        "spotTp1PriceUsdt", "spotTp2PriceUsdt", "spotTp1Done",
        "spotInitialStopDistUsdt", "positionOpenedAt",
        "spotTimeStopExtensionUsed", "currentRiskPercent", "updatedAt"
      ) VALUES (
        'default', 'ETHFIUSDT', 12.5, 1.6, 1.62, 1.8,
        0, 2.2, 1.44, 1.92, 2.2, true, 0.18, ${openedAt},
        true, 0.75, now()
      )
    `;

    await apply0009(sql);

    const rows = await positions();
    expect(rows).toHaveLength(1);
    const pos = rows[0];
    expect(pos.symbol).toBe('ETHFIUSDT');
    expect(pos.status).toBe('open');
    expect(Number(pos.qtyBase)).toBe(12.5);
    expect(Number(pos.avgEntryUsdt)).toBe(1.6);
    // Геометрия считается от реальной fill-цены — она обязана пережить переезд.
    expect(Number(pos.avgFillPriceUsdt)).toBe(1.62);
    expect(Number(pos.slPriceUsdt)).toBe(1.44);
    expect(Number(pos.initialStopDistUsdt)).toBe(0.18);
    expect(pos.tp1Done).toBe(true);
    // Без openedAt позиция осталась бы без time-stop и висела вечно. Сверяем с
    // тем, что реально лежит в legacy-колонке, а не с исходным Date: колонка
    // объявлена timestamp БЕЗ зоны, и драйвер вернёт одинаково смещённое
    // значение для обеих — предмет проверки здесь перенос, а не round-trip.
    const [legacy] = (await sql`
      SELECT "positionOpenedAt" FROM "BotState"
    `) as unknown as Array<{ positionOpenedAt: Date | null }>;
    expect(pos.openedAt).not.toBeNull();
    expect(pos.openedAt?.getTime()).toBe(legacy.positionOpenedAt?.getTime());
    expect(pos.timeStopExtensionUsed).toBe(true);
    // Снимок anti-martingale на момент входа (§5.4.5).
    expect(Number(pos.riskPercentAtOpen)).toBe(0.75);
  });

  it('legacy-колонки НЕ обнуляются — иначе откат откроет вторую позицию поверх монет', async () => {
    sql = await freshSchema('mig0009_legacy');
    await applyMigrationsBefore0009(sql);
    await sql`
      INSERT INTO "BotState" ("id", "activeSymbol", "spotTrackedBtc",
        "spotAvgEntryUsdt", "updatedAt")
      VALUES ('default', 'ETHFIUSDT', 12.5, 1.6, now())
    `;

    await apply0009(sql);

    const [state] = (await sql`
      SELECT "spotTrackedBtc", "activeSymbol" FROM "BotState"
    `) as unknown as Array<{ spotTrackedBtc: string; activeSymbol: string }>;
    expect(Number(state.spotTrackedBtc)).toBe(12.5);
    expect(state.activeSymbol).toBe('ETHFIUSDT');
  });

  it('позиции нет (spotTrackedBtc=0) — переносить нечего', async () => {
    sql = await freshSchema('mig0009_flat');
    await applyMigrationsBefore0009(sql);
    await sql`
      INSERT INTO "BotState" ("id", "activeSymbol", "spotTrackedBtc", "updatedAt")
      VALUES ('default', 'ETHFIUSDT', 0, now())
    `;

    await apply0009(sql);

    expect(await positions()).toHaveLength(0);
  });

  it('tracked>0 без activeSymbol — переносить некуда, строка не создаётся', async () => {
    sql = await freshSchema('mig0009_nosymbol');
    await applyMigrationsBefore0009(sql);
    await sql`
      INSERT INTO "BotState" ("id", "spotTrackedBtc", "updatedAt")
      VALUES ('default', 12.5, now())
    `;

    await apply0009(sql);

    expect(await positions()).toHaveLength(0);
  });

  it('пустая БД (свежая установка) — миграция проходит без позиций', async () => {
    sql = await freshSchema('mig0009_empty');
    await applyMigrationsBefore0009(sql);

    await apply0009(sql);

    expect(await positions()).toHaveLength(0);
  });

  it('уникальный индекс не даёт двум строкам на один символ', async () => {
    sql = await freshSchema('mig0009_unique');
    await applyMigrationsBefore0009(sql);
    await apply0009(sql);
    await sql`
      INSERT INTO "SpotPosition" ("id", "symbol", "status", "updatedAt")
      VALUES ('a', 'ETHFIUSDT', 'open', now())
    `;

    // §8.2 п.1: индекс безусловный — 'open' поверх 'reconcile_pending' по той же
    // монете тоже должен отбиваться, иначе получим две строки на одну позицию.
    await expect(sql`
      INSERT INTO "SpotPosition" ("id", "symbol", "status", "updatedAt")
      VALUES ('b', 'ETHFIUSDT', 'reconcile_pending', now())
    `).rejects.toThrow();
  });
});
