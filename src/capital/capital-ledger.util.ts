/**
 * Чистая бухгалтерия банка. Отделена от Nest/БД, чтобы её можно было проверить
 * тестами: именно она решает, что считать прибылью, а что — довнесением денег.
 */

/** initial — первая запись банка; deposit/withdrawal — движение денег; sync — только сверка. */
export type CapitalEntryKind = 'initial' | 'deposit' | 'withdrawal' | 'sync';

export interface CapitalEntry {
  kind: CapitalEntryKind;
  /** Сумма операции (USDT), всегда >= 0. Для sync — 0. */
  amountUsdt: number;
  /** Банк, который ввёл пользователь, — уже после операции. */
  declaredEquityUsdt: number;
  createdAt: Date;
}

/** Последнее пополнение или вывод и банк сразу после него. */
export interface CapitalLastFlow {
  kind: 'deposit' | 'withdrawal';
  bankUsdt: number;
  at: Date;
}

export interface CapitalSummary {
  /** Самая первая запись банка — точка отсчёта статистики. 0 = журнал пуст. */
  firstBankUsdt: number;
  firstEntryAt: Date | null;
  /** Вложено − изъято. База для процентов: пополнение не создаёт прибыли. */
  netContributedUsdt: number;
  depositsUsdt: number;
  withdrawalsUsdt: number;
  entryCount: number;
  /**
   * Точка отсчёта прибыли «с последнего движения денег». Прибыль от
   * `netContributedUsdt` тянет убыток, накопленный до пополнения, и по ней не
   * видно, как работает текущий банк. null — после первой записи деньги не
   * двигались, и эта прибыль совпадает с общей.
   */
  lastFlow: CapitalLastFlow | null;
}

export interface CapitalClassification {
  kind: CapitalEntryKind;
  /** Сумма операции (>= 0) для выбранного kind. */
  amountUsdt: number;
  /** Введено − ожидалось. Положительное = денег больше, чем объясняет торговля. */
  deltaUsdt: number;
  /** Разница в пределах допуска — трактуем как результат торговли, а не как деньги. */
  withinTolerance: boolean;
}

const round8 = (n: number): number => Number(n.toFixed(8));

/** Итоги журнала. Записи можно передавать в любом порядке — сортируем по времени сами. */
export function summarizeCapitalLedger(
  entries: CapitalEntry[],
): CapitalSummary {
  const sorted = [...entries].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );

  let deposits = 0;
  let withdrawals = 0;
  let firstBankUsdt = 0;
  let firstEntryAt: Date | null = null;
  let lastFlow: CapitalLastFlow | null = null;

  for (const e of sorted) {
    const amount = Number.isFinite(e.amountUsdt) ? Math.abs(e.amountUsdt) : 0;
    if (e.kind === 'initial') {
      if (firstEntryAt == null) {
        firstBankUsdt = amount;
        firstEntryAt = e.createdAt;
      }
      deposits += amount;
    } else if (e.kind === 'deposit') {
      deposits += amount;
    } else if (e.kind === 'withdrawal') {
      withdrawals += amount;
    }
    if (e.kind === 'deposit' || e.kind === 'withdrawal') {
      lastFlow = {
        kind: e.kind,
        bankUsdt: round8(e.declaredEquityUsdt),
        at: e.createdAt,
      };
    }
  }

  return {
    firstBankUsdt: round8(firstBankUsdt),
    firstEntryAt,
    netContributedUsdt: round8(deposits - withdrawals),
    depositsUsdt: round8(deposits),
    withdrawalsUsdt: round8(withdrawals),
    entryCount: sorted.length,
    lastFlow,
  };
}

/**
 * Ожидаемый банк: сколько должно быть на счёте, если единственный источник движения
 * денег — торговля бота. Расхождение с фактически введённой суммой и есть депозит/вывод.
 */
export function expectedEquityUsdt(p: {
  netContributedUsdt: number;
  realizedPnlUsdt: number;
  unrealizedPnlUsdt: number;
}): number {
  const sum =
    p.netContributedUsdt + p.realizedPnlUsdt + (p.unrealizedPnlUsdt || 0);
  return Number.isFinite(sum) ? round8(sum) : 0;
}

/**
 * Что означает введённая пользователем сумма банка.
 *
 * Пустой журнал → initial: первая запись задаёт точку отсчёта, сравнивать не с чем.
 * Иначе сравниваем с ожидаемым банком: излишек — это довнесённые деньги (deposit),
 * недостача — изъятые (withdrawal), а разница в пределах допуска — шум торговли
 * (комиссии, проскальзывание) и капитал не двигает.
 */
export function classifyCapitalDeclaration(p: {
  declaredUsdt: number;
  expectedUsdt: number;
  hasPriorEntries: boolean;
  /** Допуск в % от ожидаемого банка. */
  tolerancePercent: number;
  /** Нижняя граница допуска в USDT — на малых банках процент вырождается. */
  minToleranceUsdt: number;
}): CapitalClassification {
  const declared = round8(Math.max(0, p.declaredUsdt));

  if (!p.hasPriorEntries) {
    return {
      kind: 'initial',
      amountUsdt: declared,
      deltaUsdt: 0,
      withinTolerance: true,
    };
  }

  const delta = round8(declared - p.expectedUsdt);
  const tolerance = Math.max(
    p.minToleranceUsdt,
    (Math.abs(p.expectedUsdt) * p.tolerancePercent) / 100,
  );

  if (Math.abs(delta) <= tolerance) {
    return {
      kind: 'sync',
      amountUsdt: 0,
      deltaUsdt: delta,
      withinTolerance: true,
    };
  }

  return {
    kind: delta > 0 ? 'deposit' : 'withdrawal',
    amountUsdt: round8(Math.abs(delta)),
    deltaUsdt: delta,
    withinTolerance: false,
  };
}

/** Парсит сумму из сообщения Telegram: «1 234,56», «1234.56 USDT», «$1000». */
export function parseBankAmount(raw: string): number | null {
  // \s в JS покрывает и неразрывные пробелы (Zs), которые шлют мобильные клиенты.
  const cleaned = raw
    .replace(/\s/g, '')
    .replace(/(usdt|usd|\$|₮)/gi, '')
    .replace(',', '.');
  if (cleaned === '' || !/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n <= 0) return null;
  return round8(n);
}

/** Движение денег записи со знаком: пополнение > 0, вывод < 0, sync/initial — 0. */
export function signedFlowUsdt(
  kind: CapitalEntryKind,
  amountUsdt: number,
): number {
  const amount = Number.isFinite(amountUsdt) ? Math.abs(amountUsdt) : 0;
  if (kind === 'deposit') return amount;
  if (kind === 'withdrawal') return -amount;
  return 0;
}

/**
 * Шаг TWR-индекса: дневной ретёрн, очищенный от потока денег
 * (`(E_t − ΔC_t) / E_{t−1} − 1`, HR-M7). Одна формула на запись точки в тике
 * и на её пересчёт при поздней записи банка — иначе два расчёта разойдутся.
 */
export function twrStep(p: {
  prevEquityUsdt: number;
  prevIndex: number;
  equityUsdt: number;
  flowUsdt: number;
}): number {
  const ret = (p.equityUsdt - p.flowUsdt) / p.prevEquityUsdt - 1;
  return p.prevIndex * (1 + ret);
}

/**
 * Содержит ли последняя точка кривой уже этот поток денег (LIVE-ловушка
 * позднего `/bank`, HR-M7). Деньги на бирже появляются раньше записи в
 * ledger, и если дневной тик успел снять эквити между ними, точка уже
 * включает поток при `flow = 0` — TWR получает фальшивый скачок, а следующий
 * тик вычитает поток из дня без движения.
 *
 * Различаем по текущей биржевой эквити: с момента точки её двигала либо
 * только торговля (точка уже с потоком, `X ≈ E`), либо торговля и поток
 * (`X ≈ E + flow`). Берём ближайшую гипотезу. Спорна она лишь когда поток
 * сопоставим с дневным ходом стратегии — но тогда и искажение TWR такого же
 * масштаба, а не ложный circuit breaker.
 */
export function pointAlreadyIncludesFlow(p: {
  pointEquityUsdt: number;
  exchangeEquityUsdt: number;
  /** Со знаком: пополнение > 0, вывод < 0. */
  flowUsdt: number;
}): boolean {
  const ifIncluded = Math.abs(p.exchangeEquityUsdt - p.pointEquityUsdt);
  const ifPending = Math.abs(
    p.exchangeEquityUsdt - (p.pointEquityUsdt + p.flowUsdt),
  );
  return ifIncluded < ifPending;
}

/** Прибыль от банка: сколько заработано сверх вложенного и в каких процентах. */
export function capitalPnl(p: {
  equityUsdt: number;
  netContributedUsdt: number;
}): { pnlUsdt: number; pnlPercent: number | null } {
  const pnlUsdt = round8(p.equityUsdt - p.netContributedUsdt);
  const pnlPercent =
    p.netContributedUsdt > 0 ? (pnlUsdt / p.netContributedUsdt) * 100 : null;
  return { pnlUsdt, pnlPercent };
}
