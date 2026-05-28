import {
  boolean,
  integer,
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

  activeSymbol: text('activeSymbol'),
  baseAsset: text('baseAsset'),
  quoteAsset: text('quoteAsset'),
  bankCurrency: text('bankCurrency').notNull().default('RUB'),
  bankInitialRub: numeric('bankInitialRub', { precision: 18, scale: 2 }),
  bankCurrentRub: numeric('bankCurrentRub', { precision: 18, scale: 2 }),
  lastPairSwitchAt: timestamp('lastPairSwitchAt', { precision: 3 }),
  consecutiveSkipsCount: integer('consecutiveSkipsCount').notNull().default(0),
  lastTradeAt: timestamp('lastTradeAt', { precision: 3 }),

  updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
});

export const pairSwitchLog = pgTable('PairSwitchLog', {
  id: text('id').primaryKey(),
  fromSymbol: text('fromSymbol'),
  toSymbol: text('toSymbol').notNull(),
  reason: text('reason').notNull(),
  aiAction: text('aiAction'),
  aiConfidence: numeric('aiConfidence', { precision: 5, scale: 2 }),
  aiReason: text('aiReason'),
  candidates: jsonb('candidates'),
  createdAt: timestamp('createdAt', { precision: 3 }).notNull().defaultNow(),
});

export type OrderIntentRow = typeof orderIntent.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;
export type TelegramUserRow = typeof telegramUser.$inferSelect;
export type BotStateRow = typeof botState.$inferSelect;
export type PairSwitchLogRow = typeof pairSwitchLog.$inferSelect;
