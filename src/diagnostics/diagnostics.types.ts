/**
 * Типы самопроверки бота. Снимок (`DiagnosticsSnapshot`) — это ПЛОСКИЕ данные,
 * уже вычитанные из БД/конфига: правила (`diagnostics.rules.ts`) не ходят в IO,
 * поэтому каждое из них проверяется тестом на синтетическом снимке, без биржи и
 * без базы.
 */

/** Насколько всё плохо. `error` — повод остановить бота, `warn` — повод следить. */
export type FindingSeverity = 'error' | 'warn';

/**
 * Секции выгрузки (ключи `TradeExportBundle`). Каждая находка перечисляет только
 * те, без которых её нельзя разобрать: смысл дебаг-выгрузки — отдать ИИ
 * относящиеся к проблеме данные, а не весь бандл (`botState` и `meta` идут
 * всегда — это контекст любой проблемы).
 */
export type ExportSection =
  | 'orders'
  | 'auditLog'
  | 'capitalLedger'
  | 'futuresPositions'
  | 'strategyEquity'
  | 'rebalances';

/** Одна найденная проблема. */
export interface Finding {
  /** Машинный ключ — по нему находка узнаётся в выгрузке и в тестах. */
  id: string;
  severity: FindingSeverity;
  /** Короткий заголовок для экрана Telegram. */
  title: string;
  /** Что именно найдено (с числами) и почему это важно для стратегии. */
  detail: string;
  /** Что делать пользователю. Действий у него три: остановить, включить, банк. */
  recommendation: string;
  sections: ExportSection[];
  /**
   * С какого момента данные относятся к проблеме. `null` — период не важен
   * (нужна вся история, например вся кривая эквити).
   */
  sinceMs: number | null;
}

/** Дневная точка кривой эквити. */
export interface EquityDaySnap {
  /** 00:00 UTC дня, к которому относится точка. */
  dateMs: number;
  /** Когда строка реально записана — по ней виден живой тик. */
  createdAtMs: number;
  equityUsdt: number;
  equityMa: number | null;
  /** Сырая кривая стратегии — бленд по корзинам (HR-M6). */
  strategyIndex: number | null;
  /**
   * Сырые кривые КАЖДОГО лейна — настоящий вход crash-фильтра (HR-M12).
   * Элемент `null` — у лейна не было дня (нехватка цен или корзина ещё не
   * заведена); `null` целиком — строка старше перехода на лейн-кривые.
   */
  laneIndexes: (number | null)[] | null;
  /** Кривая, очищенная от вводов/выводов — вход circuit breaker (HR-M7). */
  twrIndex: number | null;
  inMarket: boolean;
}

export interface PositionSnap {
  symbol: string;
  side: string;
  notionalUsdt: number;
  fundingCollectedUsdt: number;
  openedAtMs: number;
}

export interface RebalanceSnap {
  tsMs: number;
  longs: number;
  shorts: number;
  orders: number;
  grossExposureUsdt: number;
  filterInMarket: boolean;
}

/** Событие аудита. `meta` нужна, чтобы объяснить причину, а не только факт. */
export interface AuditEventSnap {
  tsMs: number;
  level: string;
  action: string;
  meta: Record<string, unknown> | null;
}

/** Параметры стратегии на момент проверки (сверяются с валидированными). */
export interface MomentumParamsSnap {
  universeSize: number;
  lookbackDays: number;
  quantile: number;
  rebalanceDays: number;
  /** Число перекрывающихся корзин (HR-M9); 1 — прежний одно-корзинный режим. */
  tranches: number;
  equityMaDays: number;
  filterFloor: number;
  grossExposure: number;
  maxLeverage: number;
  takerFeePercent: number;
  maxEquityDrawdownPercent: number;
  minLegNotionalUsdt: number;
}

export interface BotStateSnap {
  /** false — строки BotState нет вовсе (следствие вайпа БД без рестарта). */
  exists: boolean;
  autoTradeEnabled: boolean;
  blockedReason: string | null;
  /** Сводка: в рынке хотя бы один транш (HR-M12 п.4). */
  filterInMarket: boolean;
  /** Сколько траншей в рынке по своим кривым (из `params.tranches`). */
  lanesInMarket: number;
  nextRebalanceAtMs: number | null;
  shadowBasketAtMs: number | null;
  /** Сколько символов в теневой корзине (лонги + шорты). */
  shadowLegs: number;
}

export interface CapitalSnap {
  entryCount: number;
  netContributedUsdt: number;
  /** Эквити с биржи; null — нет ключей или биржа молчит. */
  equityUsdt: number | null;
  /** Сколько должно быть, если деньги двигала только торговля; null — нет цен по ногам. */
  expectedUsdt: number | null;
  realizedPnlUsdt: number;
}

export interface DiagnosticsSnapshot {
  nowMs: number;
  executionMode: string;
  hasApiKeys: boolean;
  params: MomentumParamsSnap;
  /** Ниже этого банка портфель физически не собирается (docs/STRATEGY.md §1). */
  minWorkingBankUsdt: number;
  botState: BotStateSnap;
  /** По возрастанию даты. */
  equityDays: EquityDaySnap[];
  openPositions: PositionSnap[];
  /** По возрастанию времени. */
  rebalances: RebalanceSnap[];
  /** Только «интересные» события за окно проверки, по возрастанию времени. */
  audit: AuditEventSnap[];
  capital: CapitalSnap;
  /** Пик и текущее значение TWR-индекса — то же, что видит circuit breaker. */
  twr: { peak: number | null; current: number | null };
}

/** Ключевые числа для шапки отчёта — их полезно видеть и когда всё зелено. */
export interface DiagnosticsSummary {
  executionMode: string;
  state: 'ON' | 'OFF' | 'BLOCKED';
  blockedReason: string | null;
  inMarket: boolean;
  /** «В рынке N из M траншей» — шапка читается так же, как `/stats`. */
  lanesInMarket: number;
  tranches: number;
  equityUsdt: number | null;
  netContributedUsdt: number;
  openPositions: number;
  longNotionalUsdt: number;
  shortNotionalUsdt: number;
  /** Перекос ног в % от суммарного нотионала (HR-M3). null — позиций нет. */
  skewPercent: number | null;
  curveDays: number;
  lastCurveDateMs: number | null;
  nextRebalanceAtMs: number | null;
  drawdownPercent: number | null;
  drawdownLimitPercent: number;
}

export interface DiagnosticsReport {
  checkedAtMs: number;
  /** Сколько правил отработало — «проверено N пунктов». */
  checksRun: number;
  findings: Finding[];
  summary: DiagnosticsSummary;
}
