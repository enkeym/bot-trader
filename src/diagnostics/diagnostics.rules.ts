import type {
  AuditEventSnap,
  DiagnosticsReport,
  DiagnosticsSnapshot,
  DiagnosticsSummary,
  Finding,
} from './diagnostics.types';

/**
 * Правила самопроверки — ЧИСТАЯ часть дебага: снимок на вход, список находок на
 * выход, никакого IO.
 *
 * Что именно проверяется — это чек-лист приёмки форварда из
 * `docs/PROD_LAUNCH_PLAN.md` (шаг 2) плюс те инварианты HR-* из `CLAUDE.md`,
 * которые не ловятся ни компилятором, ни parity-тестами: parity сверяет ФОРМУЛУ
 * на одинаковых входных данных, а здесь проверяется, что живой бот день ото дня
 * получает правильные входные данные и вообще шевелится (ровно класс багов F3,
 * F4, F8).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Тик считается зависшим после того же порога, что у watchdog (сутки + запас). */
const TICK_STALE_MS = 26 * 60 * 60 * 1000;
/** Столько одинаковых значений подряд на кривой — уже не совпадение, а F8. */
const CURVE_FROZEN_DAYS = 7;
/** Кривая — числа с плавающей точкой: «равно» с допуском, а не побитово. */
const CURVE_EPS = 1e-12;
/** Перекос ног: 5% — граница из чек-листа приёмки, 15% — уже не нейтральность. */
const SKEW_WARN_PERCENT = 5;
const SKEW_ERROR_PERCENT = 15;
/** Окно, в котором сбои исполнения считаются актуальными. */
const EXECUTION_WINDOW_DAYS = 7;
/** Окно для редких событий (закрытие без цены, пропуск ног). */
const RARE_EVENT_WINDOW_DAYS = 30;
const ORDER_FAIL_ERROR_COUNT = 3;
const NO_PRICE_ERROR_COUNT = 3;
const LEG_SKIP_WARN_COUNT = 2;
/** Доводка — лекарство от единичного сбоя; три за месяц — уже система. */
const TOP_UP_WARN_COUNT = 3;
/** Предупреждаем, когда просадка съела 80% лимита circuit breaker. */
const DRAWDOWN_WARN_RATIO = 0.8;
/**
 * Больше 4 флипов НА ЛЕЙН за месяц — кривая шумит, а комиссии капают. Каждый
 * транш флипает по своей кривой (HR-M12), поэтому порог масштабируется на число
 * траншей: гейт плана намерил ≈33 флипа на лейн-год (≈три в месяц) — это норма,
 * а не тревога.
 */
const FILTER_FLIP_WARN_COUNT_PER_LANE = 4;
/**
 * Расхождение эквити биржи с ожидаемой: % от банка, но не меньше 5 USDT. Шире,
 * чем допуск диалога банка (`CAPITAL_DIFF_TOLERANCE_PCT`=1%), и это намеренно:
 * в LIVE собственный учёт (модельная комиссия, оценочный фандинг) всегда медленно
 * расходится с биржей, и порог в 1% превратил бы предупреждение в постоянный
 * шум — а шумящей диагностике перестают верить.
 */
const EQUITY_DRIFT_PERCENT = 2;
const EQUITY_DRIFT_MIN_USDT = 5;
/** Фандинг, съевший больше 2% банка, — уже статья расходов, а не шум. */
const FUNDING_DRAG_PERCENT = 2;
/** Пропуск дня в кривой — warn, три и больше подряд — дыра в истории фильтра. */
const CURVE_GAP_ERROR_DAYS = 3;
/** Ребаланс просрочен, если не выполнился спустя сутки после срока. */
const REBALANCE_OVERDUE_MS = 25 * 60 * 60 * 1000;

/**
 * Параметры, на которых прогнан бэктест и сверены parity-тесты (HR-M1). Любое
 * расхождение означает, что работает НЕ то, что валидировали, — это не ошибка
 * кода, но пользователь должен об этом знать.
 *
 * Меняешь параметр стратегии — правь и здесь (пятое место из списка HR-M1).
 */
const VALIDATED = {
  universeSize: 27,
  lookbackDays: 21,
  quantile: 0.33,
  rebalanceDays: 14,
  /**
   * 5 перекрывающихся корзин (HR-M9), каждая с crash-фильтром по СВОЕЙ кривой
   * (HR-M12, гейт шага 1 `docs/STRATEGY_TRANCHE_FILTER_PLAN.md`): при 3 худшая
   * просадка за вычетом флипов — 25.0%, впритык к лимиту breaker. Что фильтр
   * ДЕЙСТВИТЕЛЬНО решает по лейн-кривым, а не стоит на бленде, проверяют
   * `laneCurvesUnavailable` и `laneCurveFrozen`. 1 — прежний одно-корзинный режим.
   */
  tranches: 5,
  equityMaDays: 30,
  filterFloor: 0,
  maxLeverage: 3,
  takerFeePercent: 0.06,
  maxEquityDrawdownPercent: 25,
} as const;
/**
 * Гросс — единственный параметр с двумя законными значениями: 0.5 предписан
 * чек-листом на первый месяц LIVE, 1.0 — рабочий. Это не параметр сигнала,
 * бэктест им не ломается.
 */
const VALIDATED_GROSS = [1, 0.5];

type Rule = (s: DiagnosticsSnapshot) => Finding | Finding[] | null;

// --------------------------------------------------------------------
// Хелперы
// --------------------------------------------------------------------

function since(s: DiagnosticsSnapshot, days: number): number {
  return s.nowMs - days * DAY_MS;
}

function eventsOf(
  s: DiagnosticsSnapshot,
  action: string,
  windowDays: number,
): AuditEventSnap[] {
  const from = since(s, windowDays);
  return s.audit.filter((e) => e.action === action && e.tsMs >= from);
}

function num(n: number, digits = 2): string {
  return n.toFixed(digits);
}

/**
 * Строковое поле из `meta` события. Отдельным хелпером, а не сужением типа по
 * месту: `meta` — это `Record<string, unknown>`, и без явной проверки читать из
 * неё нельзя, а повторять проверку в каждом правиле — шум.
 */
function metaString(e: AuditEventSnap | undefined, key: string): string | null {
  const v = e?.meta?.[key];
  return typeof v === 'string' ? v : null;
}

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Сколько последних точек кривой подряд равны последней (0 — точек нет). */
function frozenTail(values: number[]): number {
  if (values.length === 0) return 0;
  const last = values[values.length - 1];
  let same = 1;
  for (let i = values.length - 2; i >= 0; i -= 1) {
    if (Math.abs(values[i] - last) > CURVE_EPS) break;
    same += 1;
  }
  return same;
}

/** Кривая одного лейна по дням снимка, без пропусков. */
function laneValues(s: DiagnosticsSnapshot, lane: number): number[] {
  return s.equityDays
    .map((d) => d.laneIndexes?.[lane] ?? null)
    .filter((x): x is number => x != null);
}

/** Портфель, каким его видит биржа: суммы нотионала по сторонам. */
function legNotionals(s: DiagnosticsSnapshot): {
  long: number;
  short: number;
  skewPercent: number | null;
} {
  let long = 0;
  let short = 0;
  for (const p of s.openPositions) {
    if (p.side === 'short') short += p.notionalUsdt;
    else long += p.notionalUsdt;
  }
  const total = long + short;
  return {
    long,
    short,
    skewPercent: total > 0 ? (Math.abs(long - short) / total) * 100 : null,
  };
}

/** Просадка по TWR — ровно то число, по которому срабатывает circuit breaker. */
function twrDrawdownPercent(s: DiagnosticsSnapshot): number | null {
  const { peak, current } = s.twr;
  if (peak == null || current == null || peak <= 0) return null;
  return ((peak - current) / peak) * 100;
}

/** Банк для оценок «мало/много»: биржа, иначе ожидаемый по журналу капитала. */
function bankBaseUsdt(s: DiagnosticsSnapshot): number | null {
  if (s.capital.equityUsdt != null && s.capital.equityUsdt > 0) {
    return s.capital.equityUsdt;
  }
  return s.capital.expectedUsdt != null && s.capital.expectedUsdt > 0
    ? s.capital.expectedUsdt
    : null;
}

/** Тик обязан идти, пока есть что защищать ИЛИ пока торговля разрешена (HR-4). */
function tickExpected(s: DiagnosticsSnapshot): boolean {
  return s.botState.autoTradeEnabled || s.openPositions.length > 0;
}

// --------------------------------------------------------------------
// Правила: жив ли бот
// --------------------------------------------------------------------

const botStateMissing: Rule = (s) =>
  s.botState.exists
    ? null
    : {
        id: 'bot_state_missing',
        severity: 'error',
        title: 'Нет строки состояния бота',
        detail:
          'Таблица BotState пуста — так бывает после вайпа базы без перезапуска. ' +
          'Все обновления состояния идут через UPDATE по этой строке и молча ничего ' +
          'не делают: автоторговля не включится, ребаланс не запланируется.',
        recommendation:
          'Перезапустить бота (строка создаётся при старте), затем заново ввести банк.',
        sections: ['auditLog'],
        sinceMs: null,
      };

const curveEmpty: Rule = (s) => {
  if (s.equityDays.length > 0 || !tickExpected(s)) return null;
  return {
    id: 'curve_empty',
    severity: 'warn',
    title: 'Кривая эквити пуста',
    detail:
      // Под словом «нет точек» два случая: бот только запущен и бот молчал
      // дольше окна выборки — формулировка честна для обоих.
      'Бот включён, но свежих дневных точек кривой нет ни одной. Пока точек нет, ' +
      'crash-фильтр и аварийный стоп сравнивать не с чем — они бездействуют.',
    recommendation:
      'Если банк введён — дождаться ближайшего тика в 00:05 UTC (или нажать «⚡ Тик сейчас»). ' +
      'Если точек не появится и после тика — прислать выгрузку.',
    sections: ['auditLog', 'capitalLedger'],
    sinceMs: null,
  };
};

const tickStale: Rule = (s) => {
  const last = s.equityDays.at(-1);
  if (!last || !tickExpected(s)) return null;
  const ageMs = s.nowMs - last.createdAtMs;
  if (ageMs <= TICK_STALE_MS) return null;
  const hours = Math.floor(ageMs / (60 * 60 * 1000));
  return {
    id: 'tick_stale',
    severity: 'error',
    title: 'Дневной тик не выполняется',
    detail:
      `Последняя запись кривой сделана ${hours} ч назад (порог — 26 ч). ` +
      `Открыто позиций: ${s.openPositions.length}. Дневной тик — это то, что ` +
      'считает эквити, двигает crash-фильтр и проверяет аварийный стоп: пока он ' +
      'молчит, портфель стоит без защиты.',
    recommendation:
      'Остановить бота и прислать выгрузку — скорее всего упал планировщик или контейнер.',
    sections: ['auditLog', 'strategyEquity', 'futuresPositions'],
    sinceMs: since(s, RARE_EVENT_WINDOW_DAYS),
  };
};

const tickFailures: Rule = (s) => {
  const events = eventsOf(s, 'momentum_tick_failed', EXECUTION_WINDOW_DAYS);
  if (events.length === 0) return null;
  const reason = metaString(events.at(-1), 'error') ?? 'без текста';
  return {
    id: 'tick_failed',
    severity: 'error',
    title: 'Дневной тик падал с ошибкой',
    detail:
      `За ${EXECUTION_WINDOW_DAYS} дней тик упал ${events.length} раз(а). ` +
      `Последняя причина: ${reason}. Упавший тик означает день без обновления ` +
      'кривой и без проверки предохранителей.',
    recommendation:
      'Прислать выгрузку. Если падения повторяются каждый день — остановить бота.',
    sections: ['auditLog', 'strategyEquity'],
    sinceMs: since(s, EXECUTION_WINDOW_DAYS),
  };
};

const watchdogStale: Rule = (s) => {
  const events = eventsOf(s, 'momentum_watchdog_stale', EXECUTION_WINDOW_DAYS);
  if (events.length === 0) return null;
  return {
    id: 'watchdog_stale',
    severity: 'error',
    title: 'Сторож фиксировал зависший тик',
    detail:
      `Сторож ${events.length} раз(а) за ${EXECUTION_WINDOW_DAYS} дней сообщал, что ` +
      'дневной тик не выполнялся дольше 26 часов при открытых позициях.',
    recommendation: 'Остановить бота и прислать выгрузку.',
    sections: ['auditLog', 'strategyEquity', 'futuresPositions'],
    sinceMs: since(s, EXECUTION_WINDOW_DAYS),
  };
};

// --------------------------------------------------------------------
// Правила: кривая стратегии (вход crash-фильтра, HR-M6 / баг F8)
// --------------------------------------------------------------------

const curveFrozen: Rule = (s) => {
  const values = s.equityDays
    .map((d) => d.strategyIndex)
    .filter((x): x is number => x != null);
  if (values.length < CURVE_FROZEN_DAYS) return null;
  const same = frozenTail(values);
  if (same < CURVE_FROZEN_DAYS) return null;
  const last = values[values.length - 1];
  return {
    id: 'curve_frozen',
    severity: 'error',
    title: 'Кривая стратегии замерла',
    detail:
      `Индекс стратегии не менялся ${same} дней подряд (значение ${num(last, 4)}). ` +
      'Общая кривая — бленд всех корзин: замерла она — значит, не двигается ни одна, ' +
      'и кривые траншей, по которым решает crash-фильтр, стоят тоже. На замершей ' +
      'кривой условие возврата в рынок не выполнится никогда, и бот останется в кэше навсегда.',
    recommendation:
      'Остановить бота и прислать выгрузку — теневые корзины не обновляются.',
    sections: ['strategyEquity', 'auditLog', 'rebalances'],
    sinceMs: null,
  };
};

/**
 * То же по кривой КАЖДОГО лейна (HR-M12): фильтр транша решает по ней, а не по
 * бленду. Замершая кривая одного лейна запирает в кэше именно его, а общая при
 * этом продолжает двигаться и `curve_frozen` не сработает.
 */
const laneCurveFrozen: Rule = (s) => {
  if (s.params.tranches <= 1) return null;
  const frozen: string[] = [];
  for (let lane = 0; lane < s.params.tranches; lane += 1) {
    const values = laneValues(s, lane);
    if (values.length < CURVE_FROZEN_DAYS) continue;
    const same = frozenTail(values);
    if (same >= CURVE_FROZEN_DAYS) frozen.push(`${lane} (${same} дн.)`);
  }
  if (frozen.length === 0) return null;
  return {
    id: 'lane_curve_frozen',
    severity: 'error',
    title: 'Кривая транша замерла',
    detail:
      `Не двигается кривая транша ${frozen.join(', ')} из ${s.params.tranches}. ` +
      'Каждый транш решает «в рынке / в кэше» по своей кривой: замершая держит его ' +
      'в текущем состоянии навсегда — в кэше без возврата или в рынке без защиты.',
    recommendation:
      'Остановить бота и прислать выгрузку — корзина этого транша не обновляется.',
    sections: ['strategyEquity', 'auditLog', 'rebalances'],
    sinceMs: null,
  };
};

/**
 * День с РОВНО нулевым ретёрном — подпись потерянных цен, а не спокойного рынка.
 * Долларно-нейтральная корзина из 16 имён физически не даёт 0.000000 за сутки;
 * зато ровно это записывалось, когда биржа не отдала свечи по ноге целиком.
 * `curveFrozen` такое не ловит: он ищет ПОДРЯД идущие одинаковые значения, а
 * пропуски одиночные и разбросаны. Ошибка односторонняя — в просадке она
 * завышает кривую, по которой crash-фильтр решает, уходить ли в кэш.
 */
const curveZeroDays: Rule = (s) => {
  const values = s.equityDays
    .slice(-s.params.equityMaDays)
    .map((d) => d.strategyIndex)
    .filter((x): x is number => x != null);
  if (values.length < 3) return null;
  let zeros = 0;
  for (let i = 1; i < values.length; i += 1) {
    if (
      values[i - 1] > 0 &&
      Math.abs(values[i] / values[i - 1] - 1) < CURVE_EPS
    )
      zeros += 1;
  }
  if (zeros === 0) return null;
  return {
    id: 'curve_zero_days',
    severity: 'error',
    title: 'В кривой стратегии есть дни с нулевым движением',
    detail:
      `В окне средней ${zeros} дн. с ретёрном ровно 0.000%. Корзина из 16 монет так ` +
      'не ходит — это признак того, что цены за день не доехали и день записан ' +
      'как «рынок стоял». Реальные убытки таких дней в кривую не попали, поэтому ' +
      'crash-фильтр видит её лучше, чем она есть, и может не увести в кэш вовремя.',
    recommendation:
      'Прислать выгрузку. Чистое решение — перезапуск форварда с вайпом данных ' +
      '(make prepare-live), иначе испорченные дни останутся в окне средней.',
    sections: ['strategyEquity', 'auditLog'],
    sinceMs: null,
  };
};

const curveGaps: Rule = (s) => {
  const from = since(s, RARE_EVENT_WINDOW_DAYS);
  const recent = s.equityDays.filter((d) => d.dateMs >= from);
  if (recent.length < 2) return null;
  let missing = 0;
  let maxGapDays = 0;
  for (let i = 1; i < recent.length; i += 1) {
    const gap = Math.round((recent[i].dateMs - recent[i - 1].dateMs) / DAY_MS);
    if (gap > 1) {
      missing += gap - 1;
      maxGapDays = Math.max(maxGapDays, gap - 1);
    }
  }
  if (missing === 0) return null;
  const severity = maxGapDays >= CURVE_GAP_ERROR_DAYS ? 'error' : 'warn';
  return {
    id: 'curve_gaps',
    severity,
    title: 'В кривой стратегии есть пропущенные дни',
    detail:
      `За ${RARE_EVENT_WINDOW_DAYS} дней пропущено ${missing} дн. (самая длинная дыра — ` +
      `${maxGapDays} дн.). Средняя кривой считается по последним ${s.params.equityMaDays} точкам: ` +
      'дыры смещают её, и решения фильтра перестают совпадать с проверенными на бэктесте.',
    // У дыры две причины, и одна из них — действие самого владельца (бота
    // выключали). Советовать ему «остановить бота» в таком случае — шум, после
    // которого перестают читать все остальные находки.
    recommendation:
      `Если в эти дни бота останавливали вы — всё в порядке, дыра уйдёт из расчёта ` +
      `средней через ${s.params.equityMaDays} дн. Если не останавливали — прислать выгрузку.`,
    sections: ['strategyEquity', 'auditLog'],
    sinceMs: from,
  };
};

const curveMissingIndex: Rule = (s) => {
  const window = s.equityDays.slice(-s.params.equityMaDays);
  // Самая первая точка ВСЕЙ истории закономерно без индекса: на первом тике
  // теневой корзины ещё нет (baskets=[] → dailyRet=null в updateShadowCurve) —
  // это разовый бутстрап, а не порча данных. Настоящая проблема — null
  // где-то ПОСЛЕ него (нехватка цен по ногам, см. shadow_return_unavailable).
  const firstEverDateMs = s.equityDays[0]?.dateMs ?? null;
  const missing = window.filter(
    (d) => d.strategyIndex == null && d.dateMs !== firstEverDateMs,
  ).length;
  if (missing === 0) return null;
  return {
    id: 'curve_missing_index',
    severity: 'warn',
    title: 'Часть точек кривой записана без индекса стратегии',
    detail:
      `В окне средней (${window.length} точек) ${missing} без значения индекса, помимо ` +
      'ожидаемой самой первой точки бутстрапа. Такая точка появляется, когда за день не ' +
      'хватило цен по теневой корзине — она выбрасывается из средней, и та считается по ' +
      'укороченной серии, а фильтр работает не как в бэктесте.',
    recommendation:
      'Прислать выгрузку — рядом с этой датой смотреть события shadow_return_unavailable/prices_incomplete.',
    sections: ['strategyEquity', 'auditLog'],
    sinceMs: null,
  };
};

/**
 * Пропуск в кривой лейна — как `curveMissingIndex`, но полейнно: у лейнов свои
 * символы, и нехватка цен по одной ноге дырявит один лейн, оставляя бленд целым.
 * Первая точка лейна закономерно пуста (корзина заводится ПОСЛЕ расчёта ретёрна,
 * см. `updateShadowCurve`); дыра — пропуск ПОСЛЕ первого значения. Лейн без
 * единой точки — не дыра, а прогрев; его ловит `laneCurvesUnavailable`.
 */
const laneCurveMissingIndex: Rule = (s) => {
  if (s.params.tranches <= 1) return null;
  const window = s.equityDays.slice(-s.params.equityMaDays);
  const holes: string[] = [];
  for (let lane = 0; lane < s.params.tranches; lane += 1) {
    const first = s.equityDays.find((d) => d.laneIndexes?.[lane] != null);
    if (first == null) continue;
    const missing = window.filter(
      (d) => d.dateMs > first.dateMs && (d.laneIndexes?.[lane] ?? null) == null,
    ).length;
    if (missing > 0) holes.push(`транш ${lane} — ${missing}`);
  }
  if (holes.length === 0) return null;
  return {
    id: 'lane_curve_missing_index',
    severity: 'warn',
    title: 'В кривой транша есть точки без значения',
    detail:
      `В окне средней (${window.length} точек) пропуски: ${holes.join('; ')}. ` +
      'Пропущенная точка выбрасывается из средней этого транша, и его фильтр ' +
      'решает по укороченной серии — не так, как в бэктесте.',
    recommendation:
      'Прислать выгрузку — рядом с этими датами смотреть shadow_return_unavailable с номером лейна.',
    sections: ['strategyEquity', 'auditLog'],
    sinceMs: null,
  };
};

/**
 * Фильтр стоит на общей кривой — деградация из HR-M12 п.1: ни у одного лейна нет
 * окна SMA. После деплоя с бэкфиллом лейн-кривых этого события быть не должно:
 * пока оно есть, бот защищён как до перехода — с той самой просадкой за лимитом.
 */
const laneCurvesUnavailable: Rule = (s) => {
  if (s.params.tranches <= 1) return null;
  const events = eventsOf(s, 'lane_curves_unavailable', EXECUTION_WINDOW_DAYS);
  if (events.length === 0) return null;
  return {
    id: 'lane_curves_unavailable',
    severity: 'warn',
    title: 'Crash-фильтр решает по общей кривой, а не по траншам',
    detail:
      `${events.length} дн. из последних ${EXECUTION_WINDOW_DAYS} ни у одного из ${s.params.tranches} траншей ` +
      `не было кривой длиной в окно средней (${s.params.equityMaDays} дн.), и фильтр работал ` +
      'как до перехода — одной кривой на весь портфель. Защита не выключена, но худшая ' +
      'просадка в таком режиме на истории выходила за лимит аварийного стопа.',
    recommendation:
      'Если бот только что обновлён — прислать выгрузку: восстановление кривых траншей не ' +
      'применилось. Если база новая — дождаться, пока кривые наберут окно.',
    sections: ['strategyEquity', 'auditLog'],
    sinceMs: since(s, EXECUTION_WINDOW_DAYS),
  };
};

const twrMissing: Rule = (s) => {
  const last = s.equityDays.at(-1);
  if (!last || last.twrIndex != null) return null;
  return {
    id: 'twr_missing',
    severity: 'warn',
    title: 'Аварийный стоп не видит просадку',
    detail:
      'В последней точке кривой нет TWR-индекса — именно по нему считается просадка ' +
      'от пика. Без него circuit breaker не сработает при обвале.',
    recommendation: 'Прислать выгрузку.',
    sections: ['strategyEquity', 'capitalLedger'],
    sinceMs: null,
  };
};

const shadowBasketStale: Rule = (s) => {
  if (!s.botState.exists) return null;
  const { shadowBasketAtMs, shadowLegs } = s.botState;
  if (s.equityDays.length < 2) return null;
  if (shadowBasketAtMs == null || shadowLegs === 0) {
    return {
      id: 'shadow_basket_empty',
      severity: 'error',
      title: 'Теневая корзина пуста',
      detail:
        'Теневая корзина — это то, чем двигается кривая стратегии, даже когда позиций ' +
        'нет. Пустая корзина означает, что кривая замрёт и фильтр запрёт бота в кэше.',
      recommendation: 'Остановить бота и прислать выгрузку.',
      sections: ['strategyEquity', 'rebalances', 'auditLog'],
      sinceMs: null,
    };
  }
  const ageDays = (s.nowMs - shadowBasketAtMs) / DAY_MS;
  // Допуск +2 дня к периоду ребаланса: корзина обновляется дневным тиком, и
  // один сдвинувшийся тик не должен считаться поломкой.
  if (ageDays <= s.params.rebalanceDays + 2) return null;
  return {
    id: 'shadow_basket_stale',
    severity: 'warn',
    title: 'Теневая корзина давно не обновлялась',
    detail:
      `Последнее обновление ${Math.floor(ageDays)} дн. назад при периоде ребаланса ` +
      `${s.params.rebalanceDays} дн. Кривая стратегии считается по устаревшей корзине.`,
    recommendation: 'Прислать выгрузку.',
    sections: ['strategyEquity', 'rebalances'],
    sinceMs: since(s, RARE_EVENT_WINDOW_DAYS),
  };
};

// --------------------------------------------------------------------
// Правила: предохранители
// --------------------------------------------------------------------

const breakerTripped: Rule = (s) => {
  const reason = s.botState.blockedReason;
  if (reason == null) return null;
  const dd = twrDrawdownPercent(s);
  return {
    id: 'breaker_tripped',
    severity: 'error',
    title: 'Сработал аварийный стоп — бот заблокирован',
    detail:
      `Причина: ${reason}` +
      (dd != null ? ` · просадка ${num(dd, 1)}% от пика` : '') +
      `, лимит ${s.params.maxEquityDrawdownPercent}%. Все позиции закрыты, новые входы ` +
      'запрещены. Сам он не разблокируется — это защита от цикла «закрыли — снова открыли».',
    recommendation:
      'Прислать выгрузку до разблокировки. Снятие — только вручную кнопкой включения с вводом банка.',
    sections: [
      'strategyEquity',
      'futuresPositions',
      'auditLog',
      'capitalLedger',
    ],
    sinceMs: null,
  };
};

const drawdownNearLimit: Rule = (s) => {
  const limit = s.params.maxEquityDrawdownPercent;
  if (limit <= 0 || s.botState.blockedReason != null) return null;
  const dd = twrDrawdownPercent(s);
  if (dd == null || dd < limit * DRAWDOWN_WARN_RATIO) return null;
  return {
    id: 'drawdown_near_limit',
    severity: 'warn',
    title: 'Просадка подошла к аварийному стопу',
    detail:
      `Просадка ${num(dd, 1)}% от пика при лимите ${limit}%. Это ещё в пределах ожиданий ` +
      'стратегии (медиана исторической просадки — 17%, хвост до 30%), но при достижении ' +
      'лимита бот закроет всё и встанет до ручного снятия.',
    recommendation:
      'Ничего не делать. Просадка — нормальная часть стратегии; выводить деньги на просадке нельзя.',
    sections: ['strategyEquity', 'capitalLedger'],
    sinceMs: null,
  };
};

/**
 * Сработавший и УЖЕ СНЯТЫЙ аварийный стоп: в `BotState` от него не остаётся следа
 * (разблокировка чистит `blockedReason`), поэтому история читается только из
 * аудита. Без этого правила месяц с двумя аварийными остановками выглядел бы
 * так же, как спокойный.
 */
const breakerHistory: Rule = (s) => {
  if (s.botState.blockedReason != null) return null;
  const events = eventsOf(s, 'circuit_breaker', RARE_EVENT_WINDOW_DAYS);
  if (events.length === 0) return null;
  return {
    id: 'circuit_breaker_history',
    severity: 'warn',
    title: 'Аварийный стоп срабатывал за последний месяц',
    detail:
      `${events.length} срабатываний за ${RARE_EVENT_WINDOW_DAYS} дней, сейчас бот разблокирован. ` +
      `Каждое — это просадка больше ${s.params.maxEquityDrawdownPercent}% от пика и полное ` +
      'закрытие портфеля с фиксацией убытка.',
    recommendation:
      'Если вы сами перезапускали бота после просадки — делать ничего не нужно. ' +
      'Если не понимаете, откуда взялась просадка — прислать выгрузку.',
    sections: [
      'strategyEquity',
      'futuresPositions',
      'auditLog',
      'capitalLedger',
    ],
    sinceMs: since(s, RARE_EVENT_WINDOW_DAYS),
  };
};

const filterCashWithPositions: Rule = (s) => {
  if (s.botState.filterInMarket || s.openPositions.length === 0) return null;
  return {
    id: 'filter_cash_but_positions_open',
    severity: 'error',
    title: 'Фильтр в кэше, но позиции открыты',
    detail:
      `Crash-фильтр держит стратегию вне рынка, а на счёте ${s.openPositions.length} позиций. ` +
      'Уход в кэш обязан закрывать портфель тем же тиком — именно на этом держится ' +
      'сокращение просадки. Значит, закрытие не прошло.',
    recommendation:
      'Остановить бота и прислать выгрузку — позиции не защищены.',
    sections: ['futuresPositions', 'auditLog', 'orders', 'strategyEquity'],
    sinceMs: since(s, EXECUTION_WINDOW_DAYS),
  };
};

const filterFlipChurn: Rule = (s) => {
  const flips = eventsOf(s, 'crash_filter_flip', RARE_EVENT_WINDOW_DAYS);
  const tranches = Math.max(1, s.params.tranches);
  const limit = FILTER_FLIP_WARN_COUNT_PER_LANE * tranches;
  if (flips.length <= limit) return null;
  return {
    id: 'filter_flip_churn',
    severity: 'warn',
    title: 'Фильтр слишком часто входит и выходит',
    detail:
      `${flips.length} переключений траншей «рынок ↔ кэш» за ${RARE_EVENT_WINDOW_DAYS} дней ` +
      `при норме до ${limit} (по ${FILTER_FLIP_WARN_COUNT_PER_LANE} на каждый из ${tranches} траншей). ` +
      'Каждое переключение — пересборка доли портфеля и комиссии, а частые ' +
      'переключения означают, что кривые траншей колеблются вокруг своих средних.',
    recommendation:
      'Прислать выгрузку — стоит посмотреть на кривые и издержки.',
    sections: ['strategyEquity', 'auditLog', 'futuresPositions'],
    sinceMs: since(s, RARE_EVENT_WINDOW_DAYS),
  };
};

/**
 * Флип ЧАСТИ траншей в кэш обязан пересобрать портфель тем же тиком (HR-4,
 * HR-M12 п.2): без пересайза транш в кэше стоит в рынке до ребаланса, и просадка
 * возвращается к уровню до перехода. Повтора на следующий день нет: флип — это
 * переход состояния, и сорвавшийся пересайз (нет цен по ноге) никто не доделает.
 * Флип ВСЕХ траншей закрывает позиции целиком — его ловит `filterCashWithPositions`.
 */
const laneFlipWithoutResize: Rule = (s) => {
  if (s.params.tranches <= 1) return null;
  const resizes = eventsOf(
    s,
    'portfolio_resized',
    EXECUTION_WINDOW_DAYS,
  ).filter((e) => metaString(e, 'resizeReason') === 'crash_filter_flip');
  const unresized = eventsOf(s, 'crash_filter_flip', EXECUTION_WINDOW_DAYS)
    .filter((e) => {
      const lanesLeft = e.meta?.lanesInMarket;
      return (
        metaString(e, 'to') === 'cash' &&
        typeof e.meta?.lane === 'number' &&
        typeof lanesLeft === 'number' &&
        lanesLeft > 0
      );
    })
    .filter((flip) => {
      const lane = flip.meta?.lane;
      return !resizes.some((r) => {
        const lanes = r.meta?.lanes;
        return (
          r.tsMs >= flip.tsMs &&
          day(r.tsMs) === day(flip.tsMs) &&
          Array.isArray(lanes) &&
          lanes.includes(lane)
        );
      });
    });
  if (unresized.length === 0) return null;
  const last = unresized[unresized.length - 1];
  return {
    id: 'lane_flip_without_resize',
    severity: 'error',
    title: 'Транш ушёл в кэш, но портфель не пересобран',
    detail:
      `${unresized.length} флип(а) траншей в кэш за ${EXECUTION_WINDOW_DAYS} дней без пересборки ` +
      `портфеля тем же тиком, последний — транш ${String(last.meta?.lane)} ${day(last.tsMs)}. ` +
      'Уход транша в кэш обязан уменьшить портфель сразу — именно на этом держится ' +
      'сокращение просадки. Пока пересборки нет, его ноги стоят в рынке без защиты.',
    recommendation:
      'Прислать выгрузку — рядом с флипом смотреть prices_incomplete и resize_skipped.',
    sections: ['auditLog', 'futuresPositions', 'orders', 'strategyEquity'],
    sinceMs: since(s, EXECUTION_WINDOW_DAYS),
  };
};

// --------------------------------------------------------------------
// Правила: портфель
// --------------------------------------------------------------------

const neutralitySkew: Rule = (s) => {
  const { long, short, skewPercent } = legNotionals(s);
  if (skewPercent == null || skewPercent <= SKEW_WARN_PERCENT) return null;
  const severity = skewPercent > SKEW_ERROR_PERCENT ? 'error' : 'warn';
  return {
    id: 'neutrality_skew',
    severity,
    title: 'Портфель перекошен в одну сторону',
    detail:
      `Лонги ${num(long)} USDT против шортов ${num(short)} USDT — перекос ${num(skewPercent, 1)}% ` +
      `(норма — меньше ${SKEW_WARN_PERCENT}%). Стратегия зарабатывает на разнице между ногами, ` +
      'а не на направлении рынка: перекос превращает её в ставку на рост или падение.',
    recommendation:
      severity === 'error'
        ? 'Остановить бота и прислать выгрузку — портфель больше не нейтрален.'
        : 'Прислать выгрузку; чаще всего перекос закроется доводкой на следующем тике.',
    sections: ['futuresPositions', 'rebalances', 'orders', 'auditLog'],
    sinceMs: since(s, EXECUTION_WINDOW_DAYS),
  };
};

const portfolioIncomplete: Rule = (s) => {
  const last = s.rebalances.at(-1);
  if (
    !last ||
    !last.filterInMarket ||
    !s.botState.filterInMarket ||
    !s.botState.autoTradeEnabled ||
    s.botState.blockedReason != null
  ) {
    return null;
  }
  const wanted = last.longs + last.shorts;
  if (wanted === 0) return null;
  const open = s.openPositions.length;
  if (open >= wanted) return null;
  const severity = open === 0 ? 'error' : 'warn';
  return {
    id: 'portfolio_incomplete',
    severity,
    title:
      open === 0
        ? 'Портфель пуст, хотя должен быть набран'
        : 'Портфель набран не полностью',
    detail:
      `Последний ребаланс (${day(last.tsMs)}) планировал ${wanted} ног, реально открыто ${open}. ` +
      'Недостающие ноги ломают равновесие лонгов и шортов; бот пытается добрать их ' +
      'следующим дневным тиком.',
    recommendation:
      severity === 'error'
        ? 'Остановить бота и прислать выгрузку — ордера не проходят.'
        : 'Проверить ещё раз завтра. Если дыра сохранится второй день — прислать выгрузку.',
    sections: ['futuresPositions', 'rebalances', 'orders', 'auditLog'],
    sinceMs: last.tsMs,
  };
};

/**
 * Ежедневная доводка (F2) — лекарство от единичного непрошедшего ордера. Сам
 * факт её работы — норма; регулярность — признак, что исполнение ломается
 * систематически, а портфель большую часть времени неполный.
 */
const portfolioToppedUpOften: Rule = (s) => {
  const events = eventsOf(s, 'portfolio_topped_up', RARE_EVENT_WINDOW_DAYS);
  if (events.length < TOP_UP_WARN_COUNT) return null;
  return {
    id: 'portfolio_topped_up',
    severity: 'warn',
    title: 'Портфель приходится добирать слишком часто',
    detail:
      `${events.length} доводок за ${RARE_EVENT_WINDOW_DAYS} дней. Доводка добирает ноги, которые ` +
      'не открылись на ребалансе: разовая — это норма, регулярная означает, что ордера ' +
      'не проходят систематически и портфель большую часть времени неполный.',
    recommendation: 'Прислать выгрузку.',
    sections: ['orders', 'auditLog', 'rebalances', 'futuresPositions'],
    sinceMs: since(s, RARE_EVENT_WINDOW_DAYS),
  };
};

const legCountBelowExpected: Rule = (s) => {
  const last = s.rebalances.at(-1);
  if (!last || !last.filterInMarket) return null;
  const expectedK = Math.max(
    1,
    Math.floor(s.params.universeSize * s.params.quantile),
  );
  if (last.longs >= expectedK && last.shorts >= expectedK) return null;
  return {
    id: 'leg_count_below_expected',
    severity: 'warn',
    title: 'В корзину попало меньше монет, чем должно',
    detail:
      `Ребаланс ${day(last.tsMs)} взял ${last.longs} лонгов и ${last.shorts} шортов, ` +
      `а из ${s.params.universeSize} монет ожидается по ${expectedK}. Значит, часть монет не отдала ` +
      'историю цен и выпала из отбора — корзина стала уже, а разброс доходностей, ' +
      'на котором стратегия зарабатывает, меньше.',
    recommendation:
      'Прислать выгрузку — вероятно, биржа не отдаёт свечи по части монет.',
    sections: ['rebalances', 'auditLog'],
    sinceMs: last.tsMs,
  };
};

/**
 * Выключение автоторговли НЕ закрывает позиции (`setEnabled(false)` только
 * гасит флаг) — для владельца это самое неочевидное место во всём боте:
 * кнопка «выключить» читается как «выйти из рынка», а деньги остаются в позициях.
 */
const stoppedWithOpenPositions: Rule = (s) => {
  if (s.botState.autoTradeEnabled || s.openPositions.length === 0) return null;
  const total = s.openPositions.reduce((sum, p) => sum + p.notionalUsdt, 0);
  return {
    id: 'stopped_with_open_positions',
    severity: 'warn',
    title: 'Автоторговля выключена, но позиции открыты',
    detail:
      `Открыто ${s.openPositions.length} ног на ${num(total)} USDT. Выключение запрещает только ` +
      'НОВЫЕ ребалансы и позиции не закрывает. Защита при этом работает (дневной тик ' +
      'считает эквити и держит аварийный стоп), но корзина стареет: она собрана по ' +
      'сигналу, который больше не обновляется.',
    recommendation:
      'Если это короткая пауза — делать ничего не нужно. Если хотели выйти в деньги ' +
      'полностью — прислать выгрузку: отдельной кнопки «закрыть всё» у бота нет.',
    sections: ['futuresPositions', 'strategyEquity', 'auditLog'],
    sinceMs: null,
  };
};

const bankBelowMinimum: Rule = (s) => {
  const base = bankBaseUsdt(s);
  if (base == null || s.minWorkingBankUsdt <= 0) return null;
  if (base >= s.minWorkingBankUsdt) return null;
  return {
    id: 'bank_below_min',
    severity: 'warn',
    title: 'Банка не хватает на полный портфель',
    detail:
      `Банк ${num(base)} USDT при минимуме ${num(s.minWorkingBankUsdt)} USDT для текущего набора ` +
      'монет. Ноги, которые не дотягивают до минимального объёма биржи, просто не ' +
      'открываются — портфель собирается частично и перестаёт быть нейтральным.',
    recommendation:
      'Пополнить банк до 500–600 USDT (комфортно — 1000) и задекларировать пополнение кнопкой банка.',
    sections: ['capitalLedger', 'rebalances', 'auditLog'],
    sinceMs: null,
  };
};

const fundingDrag: Rule = (s) => {
  const base = bankBaseUsdt(s);
  if (base == null || s.openPositions.length === 0) return null;
  const funding = s.openPositions.reduce(
    (sum, p) => sum + p.fundingCollectedUsdt,
    0,
  );
  const limit = -(base * FUNDING_DRAG_PERCENT) / 100;
  if (funding >= limit) return null;
  return {
    id: 'funding_drag',
    severity: 'warn',
    title: 'Фандинг съедает заметную часть банка',
    detail:
      `По открытым позициям накоплено ${num(funding)} USDT фандинга — это ` +
      `${num((Math.abs(funding) / base) * 100, 1)}% банка. Фандинг платится каждые 8 часов за ` +
      'удержание позиции; ожидаемый эффект стратегии — доли процента в год.',
    recommendation: 'Прислать выгрузку — стоит проверить состав корзины.',
    sections: ['futuresPositions', 'auditLog'],
    sinceMs: since(s, RARE_EVENT_WINDOW_DAYS),
  };
};

// --------------------------------------------------------------------
// Правила: исполнение
// --------------------------------------------------------------------

const orderFailures: Rule = (s) => {
  const events = eventsOf(s, 'order_failed', EXECUTION_WINDOW_DAYS);
  if (events.length === 0) return null;
  const severity = events.length >= ORDER_FAIL_ERROR_COUNT ? 'error' : 'warn';
  const last = events.at(-1);
  const symbol = metaString(last, 'symbol') ?? '—';
  const error = metaString(last, 'error') ?? 'без текста';
  return {
    id: 'order_failed',
    severity,
    title: 'Биржа отклоняла ордера',
    detail:
      `${events.length} неудачных ордеров за ${EXECUTION_WINDOW_DAYS} дней. Последний: ${symbol} — ${error}. ` +
      'Непрошедший ордер оставляет портфель без ноги до следующей доводки.',
    recommendation:
      severity === 'error'
        ? 'Остановить бота и прислать выгрузку.'
        : 'Прислать выгрузку — единичные отказы бот добирает сам.',
    sections: ['orders', 'auditLog', 'futuresPositions', 'rebalances'],
    sinceMs: since(s, EXECUTION_WINDOW_DAYS),
  };
};

const closeWithoutPrice: Rule = (s) => {
  const events = eventsOf(
    s,
    'position_closed_no_price',
    RARE_EVENT_WINDOW_DAYS,
  );
  if (events.length === 0) return null;
  const severity = events.length >= NO_PRICE_ERROR_COUNT ? 'error' : 'warn';
  return {
    id: 'position_closed_no_price',
    severity,
    title: 'Позиции закрывались без цены',
    detail:
      `${events.length} закрытий без марк-цены за ${RARE_EVENT_WINDOW_DAYS} дней. Прибыль по таким ` +
      'сделкам не записана вовсе (это лучше, чем записать неверную), поэтому ' +
      'статистика прибыли занижена. Норма — единичные случаи.',
    recommendation:
      'Прислать выгрузку — вероятно, проблема с данными по монете.',
    sections: ['futuresPositions', 'auditLog', 'orders'],
    sinceMs: since(s, RARE_EVENT_WINDOW_DAYS),
  };
};

const liquidationWarning: Rule = (s) => {
  const events = eventsOf(s, 'liquidation_warning', EXECUTION_WINDOW_DAYS);
  if (events.length === 0) return null;
  const symbol = metaString(events.at(-1), 'symbol') ?? '—';
  return {
    id: 'liquidation_warning',
    severity: 'error',
    title: 'Цена подошла к ликвидации позиции',
    detail:
      `${events.length} предупреждений за ${EXECUTION_WINDOW_DAYS} дней, последнее по ${symbol}. ` +
      'Ликвидация одной ноги ломает равновесие портфеля и означает реальный убыток ' +
      'сверх плана стратегии.',
    recommendation: 'Остановить бота и прислать выгрузку.',
    sections: ['futuresPositions', 'auditLog', 'orders'],
    sinceMs: since(s, EXECUTION_WINDOW_DAYS),
  };
};

const legsSkipped: Rule = (s) => {
  // `net_dust` с нулевым нотионалом — встречные ноги траншей, схлопнувшиеся
  // полностью: перекоса нет, банк ни при чём. Такие события писались до
  // фикса `buildFromBaskets` и ещё месяц лежат в окне — не считаем их.
  const events = eventsOf(s, 'leg_below_min', RARE_EVENT_WINDOW_DAYS).filter(
    (e) =>
      !(
        metaString(e, 'skipReason') === 'net_dust' && e.meta?.notionalUsdt === 0
      ),
  );
  if (events.length < LEG_SKIP_WARN_COUNT) return null;
  return {
    id: 'leg_below_min',
    severity: 'warn',
    title: 'Часть ног не открывалась из-за малого объёма',
    detail:
      `${events.length} пропущенных ног за ${RARE_EVENT_WINDOW_DAYS} дней: рассчитанный объём ниже ` +
      'минимума биржи. Каждая пропущенная нога — это перекос портфеля.',
    recommendation:
      'Пополнить банк и задекларировать пополнение кнопкой банка; прислать выгрузку.',
    sections: ['auditLog', 'rebalances', 'capitalLedger'],
    sinceMs: since(s, RARE_EVENT_WINDOW_DAYS),
  };
};

const rebalanceSkipped: Rule = (s) => {
  const events = eventsOf(s, 'rebalance_skipped', RARE_EVENT_WINDOW_DAYS);
  if (events.length === 0) return null;
  const reason = metaString(events.at(-1), 'reason') ?? 'не указана';
  return {
    id: 'rebalance_skipped',
    severity: 'warn',
    title: 'Ребаланс пропускался',
    detail:
      `${events.length} пропусков за ${RARE_EVENT_WINDOW_DAYS} дней, последняя причина: ${reason}. ` +
      '«equity_unavailable» означает, что бот не смог узнать размер банка, ' +
      '«not_enough_symbols» — что бирже не хватило истории цен.',
    recommendation: 'Прислать выгрузку.',
    sections: ['auditLog', 'rebalances', 'capitalLedger'],
    sinceMs: since(s, RARE_EVENT_WINDOW_DAYS),
  };
};

const positionsReconciled: Rule = (s) => {
  const events = eventsOf(s, 'position_reconciled', EXECUTION_WINDOW_DAYS);
  if (events.length === 0) return null;
  return {
    id: 'position_reconciled',
    severity: 'warn',
    title: 'Позиции на бирже расходились с записями бота',
    detail:
      `${events.length} расхождений за ${EXECUTION_WINDOW_DAYS} дней — бот подправил свою таблицу ` +
      'по данным биржи. Разовое расхождение бывает при обрыве связи в момент ордера; ' +
      'регулярное означает, что часть сделок проходит мимо учёта.',
    recommendation: 'Прислать выгрузку.',
    sections: ['futuresPositions', 'orders', 'auditLog'],
    sinceMs: since(s, EXECUTION_WINDOW_DAYS),
  };
};

// --------------------------------------------------------------------
// Правила: расписание ребаланса
// --------------------------------------------------------------------

const rebalanceDrift: Rule = (s) => {
  // Первый ребаланс — на включении бота, он почти всегда вне сетки траншей
  // (HR-M9): интервал от него до второго о дрейфе ничего не говорит. Нужны
  // минимум две полные каденции подряд.
  if (s.rebalances.length < 3) return null;
  const a = s.rebalances[s.rebalances.length - 2];
  const b = s.rebalances[s.rebalances.length - 1];
  const gapDays = Math.round((b.tsMs - a.tsMs) / DAY_MS);
  // Сетка траншей абсолютна от эпохи с дробным шагом rebalanceDays/tranches
  // (при 14/3 ≈ 4.67) — реальные интервалы округляются до соседних целых.
  const expected = s.params.rebalanceDays / Math.max(1, s.params.tranches);
  if (gapDays >= Math.floor(expected) && gapDays <= Math.ceil(expected)) {
    return null;
  }
  if (Math.abs(gapDays - expected) < 1) return null;
  const planned = Number.isInteger(expected)
    ? `${expected}`
    : `~${expected.toFixed(1)}`;
  return {
    id: 'rebalance_drift',
    severity: 'warn',
    title: 'Ребаланс идёт не по расписанию',
    detail:
      `Между двумя последними ребалансами ${gapDays} дн. при плановых ${planned}. ` +
      'Сдвиг расписания меняет оборот и издержки относительно проверенной на истории версии.',
    recommendation: 'Прислать выгрузку.',
    sections: ['rebalances', 'auditLog'],
    sinceMs: a.tsMs,
  };
};

/**
 * Первый же тик после включения обязан сделать ребаланс (`nextRebalanceAt = null`
 * трактуется как «пора сейчас»). Пустой журнал ребалансов при живой кривой
 * — слепая зона для `rebalance_overdue`: там `nextRebalanceAt` ещё null, и проверка
 * пропускается — бот выглядел бы исправным, ни разу не собрав портфель.
 */
const rebalanceNeverRan: Rule = (s) => {
  if (!s.botState.autoTradeEnabled || s.botState.blockedReason != null) {
    return null;
  }
  // Две точки кривой = тик отработал минимум дважды: в первый день жаловаться рано.
  if (s.rebalances.length > 0 || s.equityDays.length < 2) return null;
  return {
    id: 'rebalance_never_ran',
    severity: 'error',
    title: 'Ребаланс ни разу не выполнялся',
    detail:
      `Бот работает уже ${s.equityDays.length} дн., но в журнале ребалансов пусто. ` +
      'Портфель собирается именно ребалансом — без него стратегия не торгует вовсе, ' +
      'даже если всё остальное выглядит живым.',
    recommendation:
      'Прислать выгрузку — стратегия не дошла до сборки портфеля.',
    sections: ['rebalances', 'auditLog', 'capitalLedger', 'strategyEquity'],
    sinceMs: null,
  };
};

const rebalanceOverdue: Rule = (s) => {
  const next = s.botState.nextRebalanceAtMs;
  if (
    next == null ||
    !s.botState.autoTradeEnabled ||
    s.botState.blockedReason != null
  ) {
    return null;
  }
  const lateMs = s.nowMs - next;
  if (lateMs < REBALANCE_OVERDUE_MS) return null;
  return {
    id: 'rebalance_overdue',
    severity: 'error',
    title: 'Ребаланс просрочен',
    detail:
      `Ребаланс был запланирован на ${day(next)}, прошло ${Math.floor(lateMs / DAY_MS)} дн. ` +
      'Пока он не выполнился, портфель держит старую корзину — стратегия работает по ' +
      'устаревшему сигналу.',
    recommendation: 'Остановить бота и прислать выгрузку.',
    sections: ['rebalances', 'auditLog', 'strategyEquity'],
    sinceMs: next,
  };
};

// --------------------------------------------------------------------
// Правила: конфигурация и режим
// --------------------------------------------------------------------

const liveWithoutKeys: Rule = (s) => {
  if (s.executionMode === 'PAPER' || s.hasApiKeys) return null;
  return {
    id: 'live_without_keys',
    severity: 'error',
    title: 'Боевой режим без ключей биржи',
    detail:
      `Режим исполнения ${s.executionMode}, но ключи MEXC не заданы. Ордера уйти не могут, ` +
      'а бот считает, что торгует по-настоящему.',
    recommendation: 'Остановить бота — нужны ключи в настройках сервера.',
    sections: ['auditLog', 'orders'],
    sinceMs: null,
  };
};

const configDrift: Rule = (s) => {
  const p = s.params;
  const diffs: string[] = [];
  const check = (name: string, actual: number, expected: number): void => {
    if (Math.abs(actual - expected) > 1e-9) {
      diffs.push(`${name}: ${actual} вместо ${expected}`);
    }
  };
  check('размер набора монет', p.universeSize, VALIDATED.universeSize);
  check('окно доходности, дн', p.lookbackDays, VALIDATED.lookbackDays);
  check('доля корзины', p.quantile, VALIDATED.quantile);
  check('период ребаланса, дн', p.rebalanceDays, VALIDATED.rebalanceDays);
  check('перекрывающихся корзин', p.tranches, VALIDATED.tranches);
  check('средняя эквити, дн', p.equityMaDays, VALIDATED.equityMaDays);
  check('экспозиция в кэше', p.filterFloor, VALIDATED.filterFloor);
  check('плечо', p.maxLeverage, VALIDATED.maxLeverage);
  check('комиссия, %', p.takerFeePercent, VALIDATED.takerFeePercent);
  check(
    'лимит просадки, %',
    p.maxEquityDrawdownPercent,
    VALIDATED.maxEquityDrawdownPercent,
  );
  if (!VALIDATED_GROSS.some((g) => Math.abs(p.grossExposure - g) < 1e-9)) {
    diffs.push(
      `загрузка банка: ${p.grossExposure} вместо ${VALIDATED_GROSS.join(' или ')}`,
    );
  }
  if (diffs.length === 0) return null;
  return {
    id: 'config_drift',
    severity: 'warn',
    title: 'Настройки отличаются от проверенных на истории',
    detail:
      `Расхождения: ${diffs.join('; ')}. Бэктест и сверочные тесты прогнаны на других ` +
      'значениях — значит, работает не та стратегия, которую проверяли.',
    recommendation:
      'Прислать выгрузку: либо вернуть значения, либо перепроверить стратегию на истории.',
    sections: ['rebalances', 'strategyEquity'],
    sinceMs: null,
  };
};

// --------------------------------------------------------------------
// Правила: банк
// --------------------------------------------------------------------

const bankNotInitialized: Rule = (s) => {
  if (s.capital.entryCount > 0) return null;
  if (!s.botState.autoTradeEnabled && s.openPositions.length === 0) return null;
  return {
    id: 'bank_not_initialized',
    severity: 'error',
    title: 'Банк не введён',
    detail:
      'В журнале капитала нет ни одной записи. Без точки отсчёта бот не знает размер ' +
      'банка: в бумажном режиме он не сможет посчитать эквити, а вся статистика прибыли ' +
      'будет пустой.',
    recommendation: 'Нажать кнопку банка и ввести текущую сумму на счёте.',
    sections: ['capitalLedger', 'auditLog'],
    sinceMs: null,
  };
};

const equityDrift: Rule = (s) => {
  const { equityUsdt, expectedUsdt, entryCount } = s.capital;
  if (
    equityUsdt == null ||
    entryCount === 0 ||
    expectedUsdt == null ||
    expectedUsdt <= 0
  ) {
    return null;
  }
  const diff = Math.abs(equityUsdt - expectedUsdt);
  const tolerance = Math.max(
    (expectedUsdt * EQUITY_DRIFT_PERCENT) / 100,
    EQUITY_DRIFT_MIN_USDT,
  );
  if (diff <= tolerance) return null;
  return {
    id: 'equity_drift',
    severity: 'warn',
    title: 'Сумма на бирже не сходится с расчётной',
    detail:
      `На бирже ${num(equityUsdt)} USDT, по расчёту бота должно быть ${num(expectedUsdt)} USDT ` +
      `(разница ${num(diff)}). Две причины: либо деньги вводились/выводились мимо бота ` +
      '(тогда он примет их за прибыль или убыток), либо собственный учёт сделок ' +
      'разошёлся с биржей.',
    recommendation:
      'Были вводы/выводы — нажать кнопку банка и подтвердить текущую сумму. ' +
      'Не было — прислать выгрузку.',
    sections: ['capitalLedger', 'futuresPositions', 'strategyEquity'],
    sinceMs: null,
  };
};

// --------------------------------------------------------------------
// Сборка
// --------------------------------------------------------------------

/**
 * Порядок важен: находки выводятся группами по важности, а внутри группы — в
 * порядке этого списка, от «бот не работает» к «работает не так».
 */
const RULES: Rule[] = [
  botStateMissing,
  bankNotInitialized,
  breakerTripped,
  curveEmpty,
  tickStale,
  tickFailures,
  watchdogStale,
  curveFrozen,
  laneCurveFrozen,
  shadowBasketStale,
  curveZeroDays,
  curveGaps,
  curveMissingIndex,
  laneCurveMissingIndex,
  laneCurvesUnavailable,
  twrMissing,
  filterCashWithPositions,
  laneFlipWithoutResize,
  rebalanceNeverRan,
  rebalanceOverdue,
  liveWithoutKeys,
  liquidationWarning,
  orderFailures,
  closeWithoutPrice,
  positionsReconciled,
  neutralitySkew,
  portfolioIncomplete,
  portfolioToppedUpOften,
  legCountBelowExpected,
  rebalanceDrift,
  filterFlipChurn,
  breakerHistory,
  drawdownNearLimit,
  stoppedWithOpenPositions,
  bankBelowMinimum,
  legsSkipped,
  rebalanceSkipped,
  fundingDrag,
  equityDrift,
  configDrift,
];

function buildSummary(s: DiagnosticsSnapshot): DiagnosticsSummary {
  const { long, short, skewPercent } = legNotionals(s);
  const last = s.equityDays.at(-1);
  return {
    executionMode: s.executionMode,
    state: s.botState.blockedReason
      ? 'BLOCKED'
      : s.botState.autoTradeEnabled
        ? 'ON'
        : 'OFF',
    blockedReason: s.botState.blockedReason,
    inMarket: s.botState.filterInMarket,
    lanesInMarket: s.botState.lanesInMarket,
    tranches: s.params.tranches,
    equityUsdt: s.capital.equityUsdt ?? last?.equityUsdt ?? null,
    netContributedUsdt: s.capital.netContributedUsdt,
    openPositions: s.openPositions.length,
    longNotionalUsdt: long,
    shortNotionalUsdt: short,
    skewPercent,
    curveDays: s.equityDays.length,
    lastCurveDateMs: last?.dateMs ?? null,
    nextRebalanceAtMs: s.botState.nextRebalanceAtMs,
    drawdownPercent: twrDrawdownPercent(s),
    drawdownLimitPercent: s.params.maxEquityDrawdownPercent,
  };
}

/** Прогон всех правил по снимку. Чистая функция — вся суть дебага здесь. */
export function evaluateDiagnostics(
  snapshot: DiagnosticsSnapshot,
): DiagnosticsReport {
  const findings: Finding[] = [];
  for (const rule of RULES) {
    const res = rule(snapshot);
    if (res == null) continue;
    if (Array.isArray(res)) findings.push(...res);
    else findings.push(res);
  }
  // Ошибки всегда выше предупреждений; внутри группы — порядок RULES.
  const ordered = [
    ...findings.filter((f) => f.severity === 'error'),
    ...findings.filter((f) => f.severity === 'warn'),
  ];
  return {
    checkedAtMs: snapshot.nowMs,
    checksRun: RULES.length,
    findings: ordered,
    summary: buildSummary(snapshot),
  };
}
