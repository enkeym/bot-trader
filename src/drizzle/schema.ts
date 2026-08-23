import { sql } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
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

/**
 * Состояние бота — одна строка (id='default'). После миграции на momentum
 * спотовые колонки-синглтоны (геометрия выхода SL/TP/трейл, cooldown'ы, активный
 * символ, anti-martingale риск) удалены: портфель живёт в FuturesPosition, а
 * сопровождения отдельных позиций здесь больше нет вовсе.
 */
export const botState = pgTable('BotState', {
  id: text('id').primaryKey().default('default'),
  autoTradeEnabled: boolean('autoTradeEnabled').notNull().default(false),
  notifyChatId: text('notifyChatId'),
  /**
   * Kill-switch: причина жёсткой блокировки новых входов (equity_drawdown).
   * Не снимается сама — только вручную кнопкой «Включить». Открытые позиции при
   * блокировке продолжают обслуживаться дневным тиком (HR-4).
   */
  blockedReason: text('blockedReason'),
  blockedAt: timestamp('blockedAt', { precision: 3 }),
  /**
   * Момент, с которого circuit breaker считает пик TWR-кривой заново. Ставится
   * ТОЛЬКО при ручном снятии блокировки по просадке (см. `setEnabled`): пока
   * бот стоит без позиций, `twrIndex` физически не двигается, и без сброса
   * якоря разблокировка тут же ловила бы тот же повторный трип на следующем
   * тике (просадка от старого пика всё ещё ≥ лимита). null — сброса не было,
   * breaker считает пик по всей истории, как раньше.
   */
  breakerResetAt: timestamp('breakerResetAt', { precision: 3 }),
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
  /**
   * Теневая корзина (string[]) — та, которую стратегия держала бы при полной
   * экспозиции. Обновляется по расписанию ребаланса ВСЕГДА, даже когда фильтр
   * держит нас в кэше: иначе сырую кривую стратегии не по чему считать (F8).
   */
  shadowLongs: jsonb('shadowLongs'),
  shadowShorts: jsonb('shadowShorts'),
  /** Когда теневая корзина обновлялась в последний раз (шаг MOM_REBALANCE_DAYS). */
  shadowBasketAt: timestamp('shadowBasketAt', { precision: 3 }),
  /**
   * Кольцевой буфер перекрывающихся корзин (транши, HR-M9):
   * `Array<{ longs: string[]; shorts: string[]; atMs: number }>`, не длиннее
   * `MOM_TRANCHES`, самая старая вытесняется новой. По нему строится И целевой
   * портфель (нетто по символу × экспозиция), И теневая кривая — один источник
   * состава вместо двух независимых ранжирований, которые до этого жили на
   * сдвинутых на сутки расписаниях.
   *
   * null — буфер ещё не заведён: читатель обязан деградировать до пары
   * `shadowLongs/shadowShorts` (одна корзина), иначе апгрейд на живой БД
   * обнулил бы состав портфеля и продал бы всё на ровном месте.
   */
  baskets: jsonb('baskets'),
  /**
   * Комиссия смены теневой корзины, которая ещё не вычтена из кривой. В оракуле
   * `rebalCost` уменьшает ретёрн ОТРЕЗКА, начинающегося в день ребаланса, а у нас
   * корзина обновляется после расчёта ретёрна — поэтому переносим на следующий день.
   */
  shadowPendingCost: doublePrecision('shadowPendingCost').notNull().default(0),
  /**
   * TWR-индекс последнего пика, про который уже отправлено уведомление —
   * НЕ сырая equityUsdt (F4/HR-M7): вывод/пополнение банка не должны
   * выглядеть как «упали от пика» (реальный кейс: 1037 → вывод 200 → 837,
   * хотя прибыли бот не терял). Уведомляем не сразу при достижении рекорда,
   * а когда следующий тик уводит TWR НИЖЕ него — иначе каждый мелкий рост
   * от нового пика дублировал бы алерт. null — уведомлений ещё не было.
   */
  notifiedPeakTwrIndex: doublePrecision('notifiedPeakTwrIndex'),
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
 * Позиция на перпе MEXC (cross-sectional momentum). В отличие от прежней
 * спот-таблицы строка НЕ удаляется при закрытии: закрытая позиция остаётся
 * историей сделки (status='closed', closedAt, realizedPnlUsdt) — по ней считается
 * статистика и выгрузка, отдельного журнала сделок по фьючерсу нет.
 *
 * Объём — в КОНТРАКТАХ MEXC, не в базовой монете (HR-M3): пересчёт
 * `contracts = нотионал / (price × contractSize)` живёт в RebalanceService,
 * здесь хранится уже готовое биржевое число, иначе сверка с getPositions()
 * пойдёт по разным единицам.
 *
 * Числа — doublePrecision, а не numeric(18,8) как в CapitalLedger: серия эквити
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
    /**
     * До какого момента фандинг уже начислен. Без этой метки повторный тик
     * за тот же день начислил бы фандинг второй раз. null — ещё не начислялся,
     * отсчёт идёт от `openedAt`.
     */
    lastFundingAt: timestamp('lastFundingAt', { precision: 3 }),
    updatedAt: timestamp('updatedAt', { precision: 3 }).notNull(),
  },
  (t) => [
    // Инвариант «один символ — максимум одна ОТКРЫТАЯ позиция» на уровне БД:
    // гонка двух ребалансов не откроет вторую ногу по той же монете. Индекс
    // частичный, потому что закрытые строки здесь остаются жить как история —
    // без WHERE вторая сделка по символу упала бы на уникальности.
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
    /**
     * СЫРАЯ кривая стратегии (индекс, старт 1.0) — ИМЕННО она вход crash-фильтра,
     * а не `equityUsdt`. Считается по дневному ретёрну теневой корзины и живёт
     * даже когда позиций нет (F8): иначе в кэше кривая замирает, SMA сходится к ней,
     * условие «эквити > SMA» навсегда ложно и возврата в рынок не происходит.
     * null — точка записана до введения теневой кривой.
     */
    strategyIndex: doublePrecision('strategyIndex'),
    /** Чистый внесённый капитал на эту дату (F4): по его изменению видны потоки. */
    netContributedUsdt: doublePrecision('netContributedUsdt'),
    /**
     * TWR-индекс РЕАЛЬНОЙ эквити (старт 1.0), очищенный от пополнений/выводов —
     * вход circuit breaker (F4). По сырой эквити депозит завышал бы пик, а вывод
     * выглядел бы как просадка и ложно дёргал бы аварийный стоп.
     */
    twrIndex: doublePrecision('twrIndex'),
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
export type CapitalLedgerRow = typeof capitalLedger.$inferSelect;
export type FuturesPositionRow = typeof futuresPosition.$inferSelect;
export type StrategyEquityDailyRow = typeof strategyEquityDaily.$inferSelect;
export type RebalanceLogRow = typeof rebalanceLog.$inferSelect;
