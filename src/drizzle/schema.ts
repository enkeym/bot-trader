import {
  boolean,
  index,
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
  /**
   * P0 (SELL_FIX_PLAN §2): фактическая средняя цена ИСПОЛНЕНИЯ входа
   * (cumQuote / executedQty), без «размазанной» по цене пыли и комиссии base.
   * ВСЯ геометрия выхода (SL/TP/активация трейла/initialStopDist) строится ОТ
   * неё, а не от spotAvgEntryUsdt — тот завышен на списанную пыль и сдвигал
   * уровни вверх по шкале реальной цены. spotAvgEntryUsdt остаётся cost basis
   * для расчёта realized PnL. Legacy-позиции: 0 → сопровождение падает обратно
   * на spotAvgEntryUsdt (поведение не хуже прежнего).
   */
  spotAvgFillPriceUsdt: numeric('spotAvgFillPriceUsdt', {
    precision: 18,
    scale: 8,
  })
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
  /**
   * Момент открытия текущей позиции (UTC). Нужен для time-stop (§6.2) и
   * минимального удержания перед мягкой ротацией (P2-4). null — позиции нет.
   */
  positionOpenedAt: timestamp('positionOpenedAt', { precision: 3 }),
  /**
   * P1 (SELL_FIX_PLAN §3.1): AI-гейт time_stop уже продлил дедлайн один раз для
   * ТЕКУЩЕЙ позиции — «максимум одно продление». Сбрасывается в false при
   * открытии новой позиции и при полном закрытии.
   */
  spotTimeStopExtensionUsed: boolean('spotTimeStopExtensionUsed')
    .notNull()
    .default(false),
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

/**
 * Журнал решений ИИ-фильтра входа. Хранится 30 дней (cron-очистка в
 * AiDecisionService) — этого хватает на пост-анализ «SKIP/BUY против факта»
 * и калибровку DEEPSEEK_MIN_CONFIDENCE, но не превращает БД в архив.
 * Отказы модели (consulted=false) пишутся тоже: по ним видно, как часто
 * fail-closed реально блокирует входы и по какой причине.
 */
export const aiDecision = pgTable(
  'AiDecision',
  {
    id: text('id').primaryKey(),
    symbol: text('symbol').notNull(),
    /** true — модель ответила; false — отказ (парсинг/429/таймаут), action=null. */
    consulted: boolean('consulted').notNull(),
    /** BUY | SKIP; null — модель не ответила. */
    action: text('action'),
    confidence: numeric('confidence', { precision: 6, scale: 2 }),
    /** Текст решения либо код отказа (deepseek_parse_failed и т.п.). */
    reason: text('reason'),
    /** Номера сработавших флагов чеклиста — по ним видно, какой флаг чаще убивает входы. */
    flags: jsonb('flags'),
    news: text('news'),
    sources: jsonb('sources'),
    latencyMs: integer('latencyMs'),
    model: text('model'),
    promptTokens: integer('promptTokens'),
    completionTokens: integer('completionTokens'),
    totalTokens: integer('totalTokens'),
    /** Заполняется, только если по этому решению реально был открыт вход. */
    orderIntentId: text('orderIntentId'),
    createdAt: timestamp('createdAt', { precision: 3 }).notNull().defaultNow(),
  },
  (t) => [
    // Очистка по retention и выборки за период идут по createdAt.
    index('AiDecision_createdAt_idx').on(t.createdAt),
    index('AiDecision_symbol_idx').on(t.symbol),
  ],
);

export type OrderIntentRow = typeof orderIntent.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;
export type TelegramUserRow = typeof telegramUser.$inferSelect;
export type BotStateRow = typeof botState.$inferSelect;
export type CapitalLedgerRow = typeof capitalLedger.$inferSelect;
export type AiDecisionRow = typeof aiDecision.$inferSelect;
