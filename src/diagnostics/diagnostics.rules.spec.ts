import { evaluateDiagnostics } from './diagnostics.rules';
import { formatDiagnosticsReport } from './diagnostics.format';
import type {
  AuditEventSnap,
  DiagnosticsSnapshot,
  EquityDaySnap,
  PositionSnap,
} from './diagnostics.types';

/**
 * Правила самопроверки — чистые, поэтому проверяются на синтетическом снимке без
 * БД и биржи. База тестов — ЗДОРОВЫЙ бот: каждый тест ломает ровно одну вещь и
 * ждёт ровно одну находку. Так тест ловит не только «правило сработало», но и
 * «правило не орёт на исправном боте» — ложная тревога в этом инструменте хуже
 * молчания: пользователь перестанет ему верить.
 */

const DAY = 24 * 60 * 60 * 1000;
/** 2026-08-01 12:00 UTC — полдень, чтобы утренняя точка кривой была свежей. */
const NOW = Date.UTC(2026, 7, 1, 12, 0, 0);
const LAST_CURVE_DAY = Date.UTC(2026, 7, 1);
/** Валидированное число траншей — у каждого своя кривая (HR-M12). */
const TRANCHES = 5;

function curve(days: number): EquityDaySnap[] {
  const out: EquityDaySnap[] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const dateMs = LAST_CURVE_DAY - i * DAY;
    const step = days - i;
    out.push({
      dateMs,
      // Тик пишет точку в 00:05 UTC того же дня.
      createdAtMs: dateMs + 5 * 60 * 1000,
      equityUsdt: 600 + step,
      equityMa: 1.01,
      strategyIndex: 1 + step * 0.001,
      // Кривые лейнов двигаются каждый день, каждая своим шагом.
      laneIndexes: Array.from(
        { length: TRANCHES },
        (_, lane) => 1 + step * 0.001 * (lane + 1),
      ),
      twrIndex: 1 + step * 0.001,
      inMarket: true,
    });
  }
  return out;
}

function legs(): PositionSnap[] {
  const out: PositionSnap[] = [];
  for (let i = 0; i < 8; i += 1) {
    for (const side of ['long', 'short']) {
      out.push({
        symbol: `SYM${i}${side}_USDT`,
        side,
        notionalUsdt: 37.5,
        fundingCollectedUsdt: 0,
        openedAtMs: NOW - 8 * DAY,
      });
    }
  }
  return out;
}

function healthy(): DiagnosticsSnapshot {
  const lastRebalanceMs = NOW - 8 * DAY;
  return {
    nowMs: NOW,
    executionMode: 'PAPER',
    hasApiKeys: false,
    params: {
      universeSize: 27,
      lookbackDays: 21,
      quantile: 0.33,
      rebalanceDays: 14,
      tranches: TRANCHES,
      equityMaDays: 30,
      filterFloor: 0,
      grossExposure: 1,
      maxLeverage: 3,
      takerFeePercent: 0.06,
      maxEquityDrawdownPercent: 25,
      minLegNotionalUsdt: 20,
    },
    minWorkingBankUsdt: 320,
    botState: {
      exists: true,
      autoTradeEnabled: true,
      blockedReason: null,
      filterInMarket: true,
      lanesInMarket: TRANCHES,
      nextRebalanceAtMs: NOW + 6 * DAY,
      shadowBasketAtMs: lastRebalanceMs,
      shadowLegs: 16,
    },
    equityDays: curve(40),
    openPositions: legs(),
    rebalances: [
      {
        tsMs: lastRebalanceMs - 14 * DAY,
        longs: 8,
        shorts: 8,
        orders: 16,
        grossExposureUsdt: 600,
        filterInMarket: true,
      },
      {
        tsMs: lastRebalanceMs,
        longs: 8,
        shorts: 8,
        orders: 4,
        grossExposureUsdt: 600,
        filterInMarket: true,
      },
    ],
    audit: [],
    capital: {
      entryCount: 1,
      netContributedUsdt: 500,
      equityUsdt: 600,
      expectedUsdt: 600,
      realizedPnlUsdt: 100,
    },
    twr: { peak: 1.04, current: 1.04 },
  };
}

function ids(s: DiagnosticsSnapshot): string[] {
  return evaluateDiagnostics(s).findings.map((f) => f.id);
}

function event(
  action: string,
  tsMs: number,
  meta: Record<string, unknown> | null = null,
): AuditEventSnap {
  return { tsMs, level: 'error', action, meta };
}

describe('evaluateDiagnostics', () => {
  it('на исправном боте не находит ничего', () => {
    const report = evaluateDiagnostics(healthy());
    expect(report.findings).toEqual([]);
    expect(report.checksRun).toBeGreaterThan(20);
  });

  it('замершая кривая стратегии — ошибка (баг F8)', () => {
    const s = healthy();
    // Последние 8 дней индекс не двигается: ровно то, как выглядит F8.
    for (const d of s.equityDays.slice(-8)) d.strategyIndex = 1.04;
    expect(ids(s)).toContain('curve_frozen');
  });

  it('null в самой первой точке истории — ожидаемый бутстрап, не тревога', () => {
    const s = healthy();
    // Первый тик после включения бота: теневой корзины ещё нет, поэтому
    // индекс для самого первого дня закономерно null (updateShadowCurve).
    s.equityDays[0].strategyIndex = null;
    expect(ids(s)).not.toContain('curve_missing_index');
  });

  it('null не в первой точке истории — реальная дыра, предупреждение', () => {
    const s = healthy();
    // Пропуск цен по ногам где-то посреди истории — это уже не бутстрап.
    s.equityDays[s.equityDays.length - 3].strategyIndex = null;
    expect(ids(s)).toContain('curve_missing_index');
  });

  it('замершая кривая ОДНОГО транша — ошибка, даже если общая двигается (HR-M12)', () => {
    const s = healthy();
    // Бленд живой — остальные четыре лейна его двигают, а фильтр лейна 2 решает
    // по замершей серии: старое правило по бленду этого не видит.
    for (const d of s.equityDays.slice(-8)) d.laneIndexes![2] = 1.02;
    const found = ids(s);
    expect(found).toContain('lane_curve_frozen');
    expect(found).not.toContain('curve_frozen');
  });

  it('первая точка лейна без значения — прогрев, не дыра', () => {
    const s = healthy();
    // Корзина лейна 4 заведена позже остальных: до неё его кривой не было вовсе.
    for (const d of s.equityDays.slice(0, 20)) d.laneIndexes![4] = null;
    expect(ids(s)).not.toContain('lane_curve_missing_index');
  });

  it('null после первой точки лейна — дыра в кривой транша', () => {
    const s = healthy();
    // Общая кривая цела (цены остальных корзин доехали), дыра только у лейна 1.
    s.equityDays[s.equityDays.length - 3].laneIndexes![1] = null;
    const found = ids(s);
    expect(found).toContain('lane_curve_missing_index');
    expect(found).not.toContain('curve_missing_index');
  });

  it('фильтр на общей кривой (lane_curves_unavailable) — предупреждение', () => {
    const s = healthy();
    s.audit = [event('lane_curves_unavailable', NOW - DAY)];
    expect(ids(s)).toContain('lane_curves_unavailable');
  });

  it('флип транша в кэш без пересборки тем же тиком — ошибка (HR-4)', () => {
    const s = healthy();
    const flipAt = NOW - DAY;
    const flip = event('crash_filter_flip', flipAt, {
      to: 'cash',
      lane: 2,
      lanesInMarket: 4,
    });
    s.audit = [flip];
    expect(ids(s)).toContain('lane_flip_without_resize');

    // Тот же флип, но следом пересайз именно этого лейна — норма.
    s.audit = [
      flip,
      event('portfolio_resized', flipAt + 60_000, {
        resizeReason: 'crash_filter_flip',
        lanes: [2],
      }),
    ];
    expect(ids(s)).not.toContain('lane_flip_without_resize');

    // Ушли ВСЕ транши — позиции закрываются целиком, пересайза не бывает.
    s.audit = [
      event('crash_filter_flip', flipAt, {
        to: 'cash',
        lane: 2,
        lanesInMarket: 0,
      }),
    ];
    expect(ids(s)).not.toContain('lane_flip_without_resize');
  });

  it('порог частых флипов считается на транш, а не на портфель', () => {
    const s = healthy();
    const flips = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        event('crash_filter_flip', NOW - (i + 1) * 3_600_000, {
          to: 'market',
          lane: i % TRANCHES,
          lanesInMarket: TRANCHES,
        }),
      );
    // По три возврата на лейн за месяц — норма для пяти независимых кривых.
    s.audit = flips(15);
    expect(ids(s)).not.toContain('filter_flip_churn');
    s.audit = flips(21);
    expect(ids(s)).toContain('filter_flip_churn');
  });

  it('при одном транше правила лейнов молчат (HR-M9 п.4)', () => {
    const s = healthy();
    s.params.tranches = 1;
    s.botState.lanesInMarket = 1;
    for (const d of s.equityDays) d.laneIndexes = null;
    s.audit = [event('lane_curves_unavailable', NOW - DAY)];
    const found = ids(s);
    expect(found).not.toContain('lane_curves_unavailable');
    expect(found).not.toContain('lane_curve_frozen');
    expect(found).not.toContain('lane_curve_missing_index');
  });

  it('молчащий тик при открытых позициях — ошибка', () => {
    const s = healthy();
    s.nowMs = NOW + 3 * DAY;
    expect(ids(s)).toContain('tick_stale');
  });

  it('выключенный бот без позиций не считается зависшим', () => {
    const s = healthy();
    s.nowMs = NOW + 3 * DAY;
    s.botState.autoTradeEnabled = false;
    s.openPositions = [];
    expect(ids(s)).not.toContain('tick_stale');
  });

  it('пропуск дней в кривой попадает в находки', () => {
    const s = healthy();
    // Убираем три дня подряд из середины последнего месяца.
    s.equityDays.splice(s.equityDays.length - 5, 3);
    const found = evaluateDiagnostics(s).findings.find(
      (f) => f.id === 'curve_gaps',
    );
    expect(found?.severity).toBe('error');
  });

  it('перекос ног ловится по нотионалу, а не по числу позиций', () => {
    const s = healthy();
    s.openPositions[0].notionalUsdt = 90; // ≈8% перекоса при равном числе ног
    const found = evaluateDiagnostics(s).findings.find(
      (f) => f.id === 'neutrality_skew',
    );
    expect(found?.severity).toBe('warn');
  });

  it('сильный перекос — уже ошибка, а не предупреждение', () => {
    const s = healthy();
    s.openPositions[0].notionalUsdt = 150; // ≈16%
    const found = evaluateDiagnostics(s).findings.find(
      (f) => f.id === 'neutrality_skew',
    );
    expect(found?.severity).toBe('error');
  });

  it('фильтр в кэше с открытыми позициями — ошибка (HR-4)', () => {
    const s = healthy();
    s.botState.filterInMarket = false;
    expect(ids(s)).toContain('filter_cash_but_positions_open');
  });

  it('сработавший аварийный стоп показывается отдельно', () => {
    const s = healthy();
    s.botState.blockedReason = 'equity_drawdown';
    s.twr = { peak: 1.4, current: 1.0 };
    const report = evaluateDiagnostics(s);
    expect(report.findings[0].id).toBe('breaker_tripped');
    expect(report.findings[0].severity).toBe('error');
  });

  it('просадка рядом с лимитом — предупреждение, а не стоп', () => {
    const s = healthy();
    s.twr = { peak: 1.4, current: 1.11 }; // ≈20.7% при лимите 25%
    const found = evaluateDiagnostics(s).findings.find(
      (f) => f.id === 'drawdown_near_limit',
    );
    expect(found?.severity).toBe('warn');
  });

  it('изменённый параметр стратегии виден как расхождение с бэктестом', () => {
    const s = healthy();
    s.params.quantile = 0.5;
    const found = evaluateDiagnostics(s).findings.find(
      (f) => f.id === 'config_drift',
    );
    expect(found?.detail).toContain('0.5');
  });

  it('гросс 0.5 расхождением не считается — он предписан чек-листом', () => {
    const s = healthy();
    s.params.grossExposure = 0.5;
    expect(ids(s)).not.toContain('config_drift');
  });

  it('банк ниже минимального — предупреждение с понятной причиной', () => {
    const s = healthy();
    s.capital.equityUsdt = 200;
    s.capital.expectedUsdt = 200;
    expect(ids(s)).toContain('bank_below_min');
  });

  it('незадекларированный ввод/вывод виден как расхождение банка', () => {
    const s = healthy();
    s.capital.equityUsdt = 700; // ожидалось 600
    expect(ids(s)).toContain('equity_drift');
  });

  it('мелкое расхождение банка тревогой не считается', () => {
    const s = healthy();
    s.capital.equityUsdt = 605; // комиссии и фандинг, а не движение денег
    expect(ids(s)).not.toContain('equity_drift');
  });

  it('выключенный бот с открытыми позициями предупреждает явно', () => {
    const s = healthy();
    // Кнопка «Выключить автоторговлю» не закрывает портфель — владелец должен
    // узнать об этом от бота, а не из просадки.
    s.botState.autoTradeEnabled = false;
    expect(ids(s)).toEqual(['stopped_with_open_positions']);
  });

  it('ни разу не выполнявшийся ребаланс — ошибка, а не тишина', () => {
    const s = healthy();
    s.rebalances = [];
    expect(ids(s)).toContain('rebalance_never_ran');
  });

  it('в первый день работы ребаланс ещё не требуют', () => {
    const s = healthy();
    s.rebalances = [];
    s.equityDays = s.equityDays.slice(-1);
    expect(ids(s)).not.toContain('rebalance_never_ran');
  });

  it('каденция траншей (14/5 → 2–3 дн.) дрейфом не считается', () => {
    const s = healthy();
    const proto = s.rebalances[0];
    const t = NOW - DAY;
    s.rebalances = [
      { ...proto, tsMs: t - 5 * DAY },
      { ...proto, tsMs: t - 3 * DAY },
      { ...proto, tsMs: t },
    ];
    expect(ids(s)).not.toContain('rebalance_drift');
  });

  it('первый интервал после включения (вне сетки траншей) не считается дрейфом', () => {
    const s = healthy();
    const proto = s.rebalances[0];
    // Стартовый ребаланс на включении, затем первый день сетки — всего 2 записи.
    s.rebalances = [
      { ...proto, tsMs: NOW - 4 * DAY },
      { ...proto, tsMs: NOW - DAY },
    ];
    expect(ids(s)).not.toContain('rebalance_drift');
  });

  it('ребаланс вне сетки траншей — предупреждение', () => {
    const s = healthy();
    const proto = s.rebalances[0];
    const t = NOW - DAY;
    s.rebalances = [
      { ...proto, tsMs: t - 20 * DAY },
      { ...proto, tsMs: t - 10 * DAY },
      { ...proto, tsMs: t },
    ];
    expect(ids(s)).toContain('rebalance_drift');
  });

  it('серия отказов биржи повышает уровень до ошибки', () => {
    const s = healthy();
    s.audit = [
      event('order_failed', NOW - 2 * DAY),
      event('order_failed', NOW - DAY),
      event('order_failed', NOW - 3600_000),
    ];
    const found = evaluateDiagnostics(s).findings.find(
      (f) => f.id === 'order_failed',
    );
    expect(found?.severity).toBe('error');
  });

  it('единичный отказ биржи — только предупреждение', () => {
    const s = healthy();
    s.audit = [event('order_failed', NOW - DAY)];
    const found = evaluateDiagnostics(s).findings.find(
      (f) => f.id === 'order_failed',
    );
    expect(found?.severity).toBe('warn');
  });

  it('старые события за пределами окна не учитываются', () => {
    const s = healthy();
    s.audit = [event('order_failed', NOW - 60 * DAY)];
    expect(ids(s)).not.toContain('order_failed');
  });

  it('частые доводки портфеля — признак системного сбоя исполнения', () => {
    const s = healthy();
    s.audit = [
      event('portfolio_topped_up', NOW - 20 * DAY),
      event('portfolio_topped_up', NOW - 10 * DAY),
      event('portfolio_topped_up', NOW - DAY),
    ];
    expect(ids(s)).toContain('portfolio_topped_up');
  });

  it('ноги ниже минимума биржи зовут пополнить банк', () => {
    const s = healthy();
    s.audit = [
      event('leg_below_min', NOW - 2 * DAY, {
        skipReason: 'net_dust',
        notionalUsdt: 3.2,
      }),
      event('leg_below_min', NOW - DAY, { skipReason: 'below_min_vol' }),
    ];

    expect(ids(s)).toContain('leg_below_min');
  });

  it('полностью схлопнувшиеся встречные ноги траншей пополнения банка не требуют', () => {
    const s = healthy();
    s.audit = [
      event('leg_below_min', NOW - 2 * DAY, {
        skipReason: 'net_dust',
        notionalUsdt: 0,
      }),
      event('leg_below_min', NOW - DAY, {
        skipReason: 'net_dust',
        notionalUsdt: 0,
      }),
    ];

    expect(ids(s)).not.toContain('leg_below_min');
  });

  it('единичная доводка нормой считается и не показывается', () => {
    const s = healthy();
    s.audit = [event('portfolio_topped_up', NOW - DAY)];
    expect(ids(s)).not.toContain('portfolio_topped_up');
  });

  it('снятый аварийный стоп виден по истории, а не только по состоянию', () => {
    const s = healthy();
    s.audit = [event('circuit_breaker', NOW - 5 * DAY)];
    expect(ids(s)).toContain('circuit_breaker_history');
  });

  it('пока стоп ещё активен, история не дублирует текущее состояние', () => {
    const s = healthy();
    s.botState.blockedReason = 'equity_drawdown';
    s.audit = [event('circuit_breaker', NOW - DAY)];
    const found = ids(s);
    expect(found).toContain('breaker_tripped');
    expect(found).not.toContain('circuit_breaker_history');
  });

  it('дыра в кривой не советует останавливать бота, если его останавливали сами', () => {
    const s = healthy();
    s.equityDays.splice(s.equityDays.length - 5, 3);
    const found = evaluateDiagnostics(s).findings.find(
      (f) => f.id === 'curve_gaps',
    );
    expect(found?.recommendation).toContain('останавливали вы');
  });

  it('просроченный ребаланс — ошибка', () => {
    const s = healthy();
    s.botState.nextRebalanceAtMs = NOW - 2 * DAY;
    expect(ids(s)).toContain('rebalance_overdue');
  });

  it('боевой режим без ключей — ошибка', () => {
    const s = healthy();
    s.executionMode = 'LIVE';
    expect(ids(s)).toContain('live_without_keys');
  });

  it('ошибки всегда идут раньше предупреждений', () => {
    const s = healthy();
    s.botState.filterInMarket = false; // ошибка
    s.params.quantile = 0.5; // предупреждение
    const severities = evaluateDiagnostics(s).findings.map((f) => f.severity);
    expect(severities.indexOf('error')).toBeLessThan(
      severities.indexOf('warn'),
    );
  });

  it('каждая находка знает, что выгружать и с какого момента', () => {
    const s = healthy();
    s.audit = [event('order_failed', NOW - DAY)];
    const found = evaluateDiagnostics(s).findings.find(
      (f) => f.id === 'order_failed',
    );
    expect(found?.sections).toContain('orders');
    expect(found?.sinceMs).not.toBeNull();
  });
});

describe('formatDiagnosticsReport', () => {
  it('на исправном боте — зелёная галочка и сводка', () => {
    const text = formatDiagnosticsReport(evaluateDiagnostics(healthy()));
    expect(text).toContain('✅ Всё корректно работает');
    expect(text).toContain('Режим: PAPER');
    expect(text).toContain('Проверено');
  });

  it('при ошибке показывает причину и рекомендацию', () => {
    const s = healthy();
    s.botState.filterInMarket = false;
    const text = formatDiagnosticsReport(evaluateDiagnostics(s));
    expect(text).toContain('🛑');
    expect(text).toContain('➡️');
    expect(text).not.toContain('✅ Всё корректно работает');
  });

  it('в сообщение помещается ограниченное число находок', () => {
    const s = healthy();
    s.botState.exists = false;
    s.botState.filterInMarket = false;
    s.params.quantile = 0.5;
    const text = formatDiagnosticsReport(evaluateDiagnostics(s));
    expect(text.length).toBeLessThan(4000);
  });
});
