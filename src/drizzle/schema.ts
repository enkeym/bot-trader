import { sql } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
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
   * §5.4.6: карта символ → epoch(ms) последней продажи по нему. Заменяет
   * глобальный spotRoundtripLastSellAt при мультипозиционности — иначе продажа
   * по одному символу блокировала бы вход по другому. spotRoundtripLastSellAt
   * остаётся на один релиз для отката и как источник бэкфилла.
   */
  symbolLastSellAt: jsonb('symbolLastSellAt'),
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
  /**
   * Momentum: момент следующего ребаланса (шаг MOM_REBALANCE_DAYS). Хранится в
   * БД, а не считается от «сегодня», чтобы рестарт процесса не сдвигал сетку
   * ребалансов — иначе частые перезапуски дали бы оборот выше валидированного.
   * null — стратегия ещё ни разу не ребалансировалась (первый тик сделает это).
   */
  nextRebalanceAt: timestamp('nextRebalanceAt', { precision: 3 }),
  /** Momentum: последнее решение crash-фильтра (true = в рынке). */
  filterInMarket: boolean('filterInMarket').notNull().default(true),
  /** Momentum: последняя посчитанная SMA эквити; null — истории не хватает. */
  lastEquityMa: doublePrecision('lastEquityMa'),
  updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
});

/**
 * Открытая спот-позиция. Заменяет колонки-синглтон в BotState: пока позиция была
 * одна на весь бот, они работали, но два слота (MAX_CONCURRENT_POSITIONS) в одну
 * строку не помещаются. Инвариант «один символ — одна позиция» (никакого
 * усреднения/пирамидинга) держит частичный уникальный индекс ниже, а не код.
 *
 * Строка живёт ровно столько, сколько позиция: закрытие (полный выход, пыль,
 * ротация) удаляет её. История сделок лежит в OrderIntent — здесь только
 * актуальное состояние сопровождения.
 */
export const spotPosition = pgTable(
  'SpotPosition',
  {
    id: text('id').primaryKey(),
    symbol: text('symbol').notNull(),
    /**
     * open — обычное сопровождение; reconcile_pending — по этой позиции есть
     * неподтверждённый fill (§5.4.1). Kill-switch новых входов глобальный, но
     * остальные позиции продолжают сопровождаться (SL/TP/трейл).
     */
    status: text('status').notNull().default('open'),
    qtyBase: numeric('qtyBase', { precision: 18, scale: 8 })
      .notNull()
      .default('0'),
    /** Cost basis для realized PnL (включает списанную пыль и комиссию base). */
    avgEntryUsdt: numeric('avgEntryUsdt', { precision: 18, scale: 8 })
      .notNull()
      .default('0'),
    /**
     * P0 (SELL_FIX_PLAN §2): фактическая цена ИСПОЛНЕНИЯ входа (cumQuote /
     * executedQty). ВСЯ геометрия выхода строится от неё, а не от avgEntryUsdt.
     * 0 у бэкфилленных legacy-позиций → fallback на avgEntryUsdt.
     */
    avgFillPriceUsdt: numeric('avgFillPriceUsdt', { precision: 18, scale: 8 })
      .notNull()
      .default('0'),
    peakMarkUsdt: numeric('peakMarkUsdt', { precision: 18, scale: 8 })
      .notNull()
      .default('0'),
    trailingStopUsdt: numeric('trailingStopUsdt', { precision: 18, scale: 8 })
      .notNull()
      .default('0'),
    tpPriceUsdt: numeric('tpPriceUsdt', { precision: 18, scale: 8 })
      .notNull()
      .default('0'),
    slPriceUsdt: numeric('slPriceUsdt', { precision: 18, scale: 8 })
      .notNull()
      .default('0'),
    tp1PriceUsdt: numeric('tp1PriceUsdt', { precision: 18, scale: 8 })
      .notNull()
      .default('0'),
    tp2PriceUsdt: numeric('tp2PriceUsdt', { precision: 18, scale: 8 })
      .notNull()
      .default('0'),
    tp1Done: boolean('tp1Done').notNull().default(false),
    initialStopDistUsdt: numeric('initialStopDistUsdt', {
      precision: 18,
      scale: 8,
    })
      .notNull()
      .default('0'),
    /** Момент открытия (UTC) — time-stop (§6.2) и минимальное удержание до ротации. */
    openedAt: timestamp('openedAt', { precision: 3 }),
    /**
     * P1 (SELL_FIX_PLAN §3.1): AI-гейт time_stop уже продлил дедлайн один раз
     * для ЭТОЙ позиции — «максимум одно продление».
     */
    timeStopExtensionUsed: boolean('timeStopExtensionUsed')
      .notNull()
      .default(false),
    /**
     * §5.4.5: снимок anti-martingale риска на момент входа. Глобальный
     * currentRiskPercent меняется при закрытии ЧУЖОЙ сделки — открытые позиции
     * это не пересчитывает.
     */
    riskPercentAtOpen: numeric('riskPercentAtOpen', { precision: 6, scale: 3 }),
    createdAt: timestamp('createdAt', { precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (t) => [
    // Инвариант «один символ — одна позиция» на уровне БД: гонка двух тиков не
    // сможет открыть второй вход по той же монете. Условия по status здесь
    // намеренно НЕТ: строка живёт ровно пока живёт позиция, а частичный индекс
    // (WHERE status='open') пропустил бы вставку 'open' поверх
    // 'reconcile_pending' — то есть две строки на одну монету.
    uniqueIndex('SpotPosition_symbol_key').on(t.symbol),
    index('SpotPosition_status_idx').on(t.status),
  ],
);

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

/**
 * Позиция на перпе MEXC (cross-sectional momentum). В отличие от SpotPosition
 * строка НЕ удаляется при закрытии: закрытая позиция остаётся историей сделки
 * (status='closed', closedAt, realizedPnlUsdt) — по ней считается статистика и
 * выгрузка, отдельного журнала сделок для фьючерса нет.
 *
 * Объём — в КОНТРАКТАХ MEXC, не в базовой монете (HR-M3): пересчёт
 * `contracts = нотионал / (price × contractSize)` живёт в RebalanceService,
 * здесь хранится уже готовое биржевое число, иначе сверка с getPositions()
 * пойдёт по разным единицам.
 *
 * Числа — doublePrecision, а не numeric(18,8) как в спот-таблицах: серия эквити
 * и нотионалы уходят прямо в чистые сервисы (CrashFilterService ждёт number[]),
 * а numeric в drizzle возвращается строкой. Каждое parseFloat на пути фильтра —
 * это риск рассинхрона с бэктестом (HR-M1/HR-M2), поэтому тип совпадает с тем,
 * чем считает reference-ядро.
 */
export const futuresPosition = pgTable(
  'FuturesPosition',
  {
    id: text('id').primaryKey(),
    /** MEXC futures тикер, формат {BASE}_USDT (BTC_USDT, FILECOIN_USDT). */
    symbol: text('symbol').notNull(),
    /** 'long' | 'short'. One-way режим: обе стороны по одному символу невозможны. */
    side: text('side').notNull(),
    contracts: doublePrecision('contracts').notNull(),
    entryPrice: doublePrecision('entryPrice').notNull(),
    leverage: doublePrecision('leverage').notNull(),
    notionalUsdt: doublePrecision('notionalUsdt').notNull(),
    marginUsdt: doublePrecision('marginUsdt').notNull(),
    /** null — биржа не отдала (или PAPER). Алерт при приближении цены к нему. */
    liquidationPrice: doublePrecision('liquidationPrice'),
    /** 'open' | 'closed'. */
    status: text('status').notNull().default('open'),
    openedAt: timestamp('openedAt', { precision: 3 }).notNull().defaultNow(),
    closedAt: timestamp('closedAt', { precision: 3 }),
    realizedPnlUsdt: doublePrecision('realizedPnlUsdt'),
    /** Накопленный фандинг по позиции (плюс — получили, минус — заплатили). */
    fundingCollectedUsdt: doublePrecision('fundingCollectedUsdt')
      .notNull()
      .default(0),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (t) => [
    // Инвариант «один символ — максимум одна ОТКРЫТАЯ позиция» на уровне БД:
    // гонка двух ребалансов не откроет вторую ногу по той же монете. Индекс
    // частичный (в отличие от SpotPosition), потому что закрытые строки здесь
    // остаются жить как история — без WHERE вторая сделка по символу упала бы.
    uniqueIndex('FuturesPosition_symbol_open_key')
      .on(t.symbol)
      .where(sql`"status" = 'open'`),
    index('FuturesPosition_status_idx').on(t.status),
    index('FuturesPosition_openedAt_idx').on(t.openedAt),
  ],
);

/**
 * Дневная кривая эквити САМОЙ стратегии — вход crash-фильтра (docs/STRATEGY.md §5).
 * Фильтр сравнивает вчерашнюю эквити со своей SMA(MOM_EQUITY_MA_DAYS) и решает
 * «в рынке / в кэше». Отсюда два инварианта, которые держит БД, а не код:
 *
 * 1. `date` — уникальна. Дубль одного дня сместил бы SMA (день посчитан дважды)
 *    и продакшн разошёлся бы с бэктестом при том же ценовом ряде (HR-M2).
 * 2. `date` — полночь UTC того дня, к которому относится эквити, а не момент
 *    записи (для него есть createdAt). Иначе «вчера» зависело бы от времени
 *    запуска тика.
 */
export const strategyEquityDaily = pgTable(
  'StrategyEquityDaily',
  {
    id: text('id').primaryKey(),
    /** 00:00 UTC дня, к которому относится эквити. */
    date: timestamp('date', { precision: 3 }).notNull(),
    equityUsdt: doublePrecision('equityUsdt').notNull(),
    /** SMA(MOM_EQUITY_MA_DAYS) на этот день; null — истории ещё не хватает. */
    equityMa: doublePrecision('equityMa'),
    /** Решение фильтра на СЛЕДУЮЩИЙ день (по данным до вчера, без lookahead). */
    inMarket: boolean('inMarket').notNull(),
    /** Применённый множитель экспозиции: 1 или MOM_FILTER_FLOOR. */
    exposureApplied: doublePrecision('exposureApplied').notNull(),
    createdAt: timestamp('createdAt', { precision: 3 }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('StrategyEquityDaily_date_key').on(t.date)],
);

/**
 * История ребалансов: что стратегия хотела (targetLongs/targetShorts) и что
 * реально отправила (ordersPlaced). Нужна для разбора расхождений «план vs
 * биржа» и для форвард-фазы, где ордера ещё не шлются (executionMode=PAPER).
 */
export const rebalanceLog = pgTable(
  'RebalanceLog',
  {
    id: text('id').primaryKey(),
    ts: timestamp('ts', { precision: 3 }).notNull().defaultNow(),
    /** string[] — символы лонг-ноги целевого портфеля. */
    targetLongs: jsonb('targetLongs').notNull(),
    /** string[] — символы шорт-ноги. */
    targetShorts: jsonb('targetShorts').notNull(),
    /** OrderPlan[] — минимальный набор ордеров из diff. */
    ordersPlaced: jsonb('ordersPlaced').notNull(),
    grossExposureUsdt: doublePrecision('grossExposureUsdt').notNull(),
    filterInMarket: boolean('filterInMarket').notNull(),
    /**
     * PAPER | TESTNET | LIVE на момент ребаланса. Без этого поля бумажный план
     * в логе неотличим от живого исполнения — а именно на этом сравнении
     * строится приёмка Фаз 3–5 плана миграции.
     */
    executionMode: text('executionMode').notNull(),
  },
  (t) => [index('RebalanceLog_ts_idx').on(t.ts)],
);

export type OrderIntentRow = typeof orderIntent.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;
export type TelegramUserRow = typeof telegramUser.$inferSelect;
export type BotStateRow = typeof botState.$inferSelect;
export type SpotPositionRow = typeof spotPosition.$inferSelect;
export type CapitalLedgerRow = typeof capitalLedger.$inferSelect;
export type AiDecisionRow = typeof aiDecision.$inferSelect;
export type FuturesPositionRow = typeof futuresPosition.$inferSelect;
export type StrategyEquityDailyRow = typeof strategyEquityDaily.$inferSelect;
export type RebalanceLogRow = typeof rebalanceLog.$inferSelect;
