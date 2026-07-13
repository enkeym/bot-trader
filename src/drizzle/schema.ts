import {
  boolean,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';

export const orderIntent = pgTable('OrderIntent', {
  id: text('id').primaryKey(),
  idempotencyKey: text('idempotencyKey').notNull().unique(),
  provider: text('provider').notNull(),
  side: text('side').notNull(),
  status: text('status').notNull(),
  payload: jsonb('payload'),
  createdAt: timestamp('createdAt', { precision: 3 }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
});

export const auditLog = pgTable('AuditLog', {
  id: text('id').primaryKey(),
  level: text('level').notNull(),
  action: text('action').notNull(),
  meta: jsonb('meta'),
  createdAt: timestamp('createdAt', { precision: 3 }).notNull().defaultNow(),
});

export const telegramUser = pgTable(
  'TelegramUser',
  {
    id: text('id').primaryKey(),
    telegramId: text('telegramId').notNull(),
    tonConnected: boolean('tonConnected').notNull().default(false),
    accessPaid: boolean('accessPaid').notNull().default(false),
    createdAt: timestamp('createdAt', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (t) => [unique('TelegramUser_telegramId_key').on(t.telegramId)],
);

export const botState = pgTable('BotState', {
  id: text('id').primaryKey().default('default'),
  autoTradeEnabled: boolean('autoTradeEnabled').notNull().default(false),
  notifyChatId: text('notifyChatId'),
  spotTrackedBtc: numeric('spotTrackedBtc', { precision: 18, scale: 8 })
    .notNull()
    .default('0'),
  spotAvgEntryUsdt: numeric('spotAvgEntryUsdt', { precision: 18, scale: 8 })
    .notNull()
    .default('0'),
  spotRoundtripPeakMarkUsdt: numeric('spotRoundtripPeakMarkUsdt', {
    precision: 18,
    scale: 8,
  })
    .notNull()
    .default('0'),
  spotTrailingStopUsdt: numeric('spotTrailingStopUsdt', {
    precision: 18,
    scale: 8,
  })
    .notNull()
    .default('0'),
  spotTpPriceUsdt: numeric('spotTpPriceUsdt', { precision: 18, scale: 8 })
    .notNull()
    .default('0'),
  spotSlPriceUsdt: numeric('spotSlPriceUsdt', { precision: 18, scale: 8 })
    .notNull()
    .default('0'),
  spotTp1PriceUsdt: numeric('spotTp1PriceUsdt', { precision: 18, scale: 8 })
    .notNull()
    .default('0'),
  spotTp2PriceUsdt: numeric('spotTp2PriceUsdt', { precision: 18, scale: 8 })
    .notNull()
    .default('0'),
  spotTp1Done: boolean('spotTp1Done').notNull().default(false),
  spotInitialStopDistUsdt: numeric('spotInitialStopDistUsdt', {
    precision: 18,
    scale: 8,
  })
    .notNull()
    .default('0'),
  spotRoundtripLastSellAt: timestamp('spotRoundtripLastSellAt', {
    precision: 3,
  }),
  lossStreakAckFingerprint: text('lossStreakAckFingerprint'),
  lossStreakPauseUntilAt: timestamp('lossStreakPauseUntilAt', { precision: 3 }),
  /** Символ активной/выбранной позиции (мультивалютная ротация). */
  activeSymbol: text('activeSymbol'),
  /** Пауза сканера, когда ни один кандидат не прошёл отбор. */
  searchCooldownUntilAt: timestamp('searchCooldownUntilAt', { precision: 3 }),
  /** Карта символ → epoch(ms) до окончания бана после убытка по нему. */
  symbolCooldowns: jsonb('symbolCooldowns'),
  /**
   * Anti-martingale: текущий риск на сделку (% от эквити). Растёт после прибыли,
   * откатывается после убытка. null = ещё не инициализирован → RISK_BASE_PERCENT.
   */
  currentRiskPercent: numeric('currentRiskPercent', {
    precision: 6,
    scale: 3,
  }),
  /**
   * Kill-switch: причина жёсткой блокировки новых входов (equity_drawdown,
   * unreconciled_fill). Не снимается сама — только вручную кнопкой «Включить».
   * Открытая позиция при блокировке продолжает сопровождаться (SL/TP/трейлинг).
   */
  blockedReason: text('blockedReason'),
  blockedAt: timestamp('blockedAt', { precision: 3 }),
  updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
});

/**
 * Журнал капитала: единственный источник правды по «банку». Прибыль считается как
 * `эквити − чистый вложенный капитал`, поэтому пополнение (deposit) не создаёт
 * фиктивной прибыли, а вывод (withdrawal) — фиктивного убытка.
 */
export const capitalLedger = pgTable('CapitalLedger', {
  id: text('id').primaryKey(),
  /** initial — первая запись банка; deposit/withdrawal — движение денег; sync — только сверка. */
  kind: text('kind').notNull(),
  /** Сумма операции (USDT): initial и deposit — вложено, withdrawal — изъято, sync — 0. */
  amountUsdt: numeric('amountUsdt', { precision: 18, scale: 8 })
    .notNull()
    .default('0'),
  /** Банк, который ввёл пользователь при запуске. */
  declaredEquityUsdt: numeric('declaredEquityUsdt', {
    precision: 18,
    scale: 8,
  }).notNull(),
  /** Эквити по данным биржи на момент записи. null — нет ключей / биржа недоступна. */
  exchangeEquityUsdt: numeric('exchangeEquityUsdt', {
    precision: 18,
    scale: 8,
  }),
  /** Telegram-id админа, сделавшего запись. */
  telegramId: text('telegramId'),
  note: text('note'),
  createdAt: timestamp('createdAt', { precision: 3 }).notNull().defaultNow(),
});

export type OrderIntentRow = typeof orderIntent.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;
export type TelegramUserRow = typeof telegramUser.$inferSelect;
export type BotStateRow = typeof botState.$inferSelect;
export type CapitalLedgerRow = typeof capitalLedger.$inferSelect;
