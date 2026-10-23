import 'reflect-metadata';
import type { ConfigService } from '@nestjs/config';
import { MomentumAutoTradeService } from './momentum-auto-trade.service';
import type { AuditService } from '../audit/audit.service';
import type { DrizzleService } from '../drizzle/drizzle.service';
import {
  botState,
  futuresPosition,
  strategyEquityDaily,
} from '../drizzle/schema';
import {
  lastCompletedUtcDay,
  type EquityUpdateOutcome,
  type RebalanceService,
} from '../order/rebalance.service';

jest.mock('axios', () => ({ post: jest.fn().mockResolvedValue({}) }));

interface FakeState {
  autoTradeEnabled: boolean;
  blockedReason: string | null;
  breakerResetAt: Date | null;
  nextRebalanceAt: Date | null;
  filterInMarket: boolean;
  notifyChatId: string | null;
  notifiedPeakTwrIndex: number | null;
}

interface FakeData {
  state: FakeState | null;
  openPositions: number;
  /**
   * Строки эквити; первая — та, что вернётся как «последняя». `twrIndex` —
   * вход circuit breaker (F4): просадка считается по нему, а не по USDT.
   */
  equity: Array<{
    equityUsdt: number;
    equityMa: number | null;
    twrIndex?: number | null;
    date?: Date;
    createdAt: Date;
  }>;
}

/**
 * Минимальный чейнинг drizzle: сервис делает только select/update, и нам важны
 * не SQL-детали, а какие решения принял планировщик.
 */
function makeDrizzle(data: FakeData) {
  const updates: Array<Record<string, unknown>> = [];
  const inserts: Array<{ table: unknown; values: Record<string, unknown> }> =
    [];
  const builder = () => {
    let table: unknown = null;
    const b = {
      from(t: unknown) {
        table = t;
        return b;
      },
      where: () => b,
      orderBy: () => b,
      limit: () => b,
      then<T>(res: (rows: unknown[]) => T) {
        if (table === botState)
          return Promise.resolve(data.state ? [data.state] : []).then(res);
        if (table === futuresPosition) {
          return Promise.resolve(
            Array.from({ length: data.openPositions }, (_, i) => ({
              id: `p${i}`,
            })),
          ).then(res);
        }
        if (table === strategyEquityDaily)
          return Promise.resolve(data.equity).then(res);
        return Promise.resolve([]).then(res);
      },
    };
    return b;
  };
  const db = {
    select: () => builder(),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          updates.push(values);
          return Promise.resolve();
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoNothing: () => {
          inserts.push({ table, values });
          return Promise.resolve();
        },
      }),
    }),
  };
  return { drizzle: { db } as unknown as DrizzleService, updates, inserts };
}

function makeConfig(limitPercent = 20): ConfigService {
  const map: Record<string, unknown> = {
    'momentum.maxEquityDrawdownPercent': limitPercent,
    telegramBotToken: '',
  };
  return { get: <T>(k: string): T | undefined => map[k] as T } as ConfigService;
}

function makeAudit(): { audit: AuditService; log: jest.Mock } {
  const log = jest.fn().mockResolvedValue(undefined);
  return { audit: { log } as unknown as AuditService, log };
}

function makeRebalance(
  equityOutcome: Partial<EquityUpdateOutcome> = {},
): jest.Mocked<
  Pick<
    RebalanceService,
    | 'dailyEquityUpdate'
    | 'executeRebalance'
    | 'closeAllPositions'
    | 'topUpPortfolio'
    | 'resizeToEquity'
    | 'hasEquityPointForLastDay'
  >
> {
  return {
    hasEquityPointForLastDay: jest.fn().mockResolvedValue(true),
    dailyEquityUpdate: jest.fn().mockResolvedValue({
      equityUsdt: 1000,
      exposureMult: 1,
      inMarket: true,
      flippedToCash: false,
      ...equityOutcome,
    }),
    executeRebalance: jest.fn().mockResolvedValue({
      executed: true,
      plans: [],
      targetLongs: [],
      targetShorts: [],
      grossUsdt: 0,
      inMarket: true,
    }),
    closeAllPositions: jest.fn().mockResolvedValue([]),
    topUpPortfolio: jest.fn().mockResolvedValue([]),
    resizeToEquity: jest.fn().mockResolvedValue({
      executed: true,
      plans: [
        { symbol: 'A_USDT', side: 'long', action: 'open', contracts: 3 },
        { symbol: 'E_USDT', side: 'short', action: 'open', contracts: 3 },
      ],
      grossUsdt: 2000,
    }),
  } as never;
}

function state(over: Partial<FakeState> = {}): FakeState {
  return {
    autoTradeEnabled: true,
    blockedReason: null,
    breakerResetAt: null,
    nextRebalanceAt: null,
    filterInMarket: true,
    notifyChatId: null,
    notifiedPeakTwrIndex: null,
    ...over,
  };
}

function build(
  data: Partial<FakeData>,
  rebalance = makeRebalance(),
  limit = 20,
) {
  const full: FakeData = {
    state: state(),
    openPositions: 0,
    equity: [],
    ...data,
  };
  const { drizzle, updates, inserts } = makeDrizzle(full);
  const { audit, log } = makeAudit();
  const svc = new MomentumAutoTradeService(
    makeConfig(limit),
    drizzle,
    audit,
    rebalance as unknown as RebalanceService,
  );
  return { svc, rebalance, updates, inserts, auditLog: log };
}

describe('MomentumAutoTradeService — инициализация состояния', () => {
  it('onModuleInit создаёт строку BotState, если её нет (после clean-data)', async () => {
    // Регресс на баг 2026-07-25: TRUNCATE сносит строку целиком, а весь
    // остальной код работает через UPDATE ... WHERE id='default'. Такой UPDATE
    // по отсутствующей строке не падает — молча обновляет 0 записей, из-за чего
    // autoTradeEnabled никогда не становился true и тик всегда выходил на
    // «автоторговля выключена».
    const { svc, inserts } = build({ state: null });
    await svc.onModuleInit();
    expect(inserts).toHaveLength(1);
    expect(inserts[0].table).toBe(botState);
    expect(inserts[0].values).toMatchObject({
      id: 'default',
      autoTradeEnabled: false,
    });
  });

  it('повторный запуск не перетирает существующее состояние', async () => {
    // onConflictDoNothing: уже включённая автоторговля переживает рестарт.
    const { svc, inserts } = build({
      state: state({ autoTradeEnabled: true }),
    });
    await svc.onModuleInit();
    expect(inserts).toHaveLength(1);
    const status = await svc.getRuntimeStatus();
    expect(status.state).toBe('ON');
  });
});

describe('MomentumAutoTradeService — повтор дневного тика', () => {
  it('точки за вчера нет — тик повторяется и пишет momentum_tick_retry', async () => {
    const rebalance = makeRebalance();
    rebalance.hasEquityPointForLastDay.mockResolvedValue(false);
    const { svc, auditLog } = build({}, rebalance);

    await svc.retryDailyTick();

    expect(auditLog).toHaveBeenCalledWith('warn', 'momentum_tick_retry', {
      date: new Date(lastCompletedUtcDay()).toISOString().slice(0, 10),
    });
    expect(rebalance.dailyEquityUpdate).toHaveBeenCalledTimes(1);
  });

  it('точка за вчера есть — повтора нет', async () => {
    const { svc, rebalance, auditLog } = build({});

    await svc.retryDailyTick();

    expect(rebalance.dailyEquityUpdate).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('автоторговля выключена и позиций нет — повтор не тратит запросы', async () => {
    const rebalance = makeRebalance();
    rebalance.hasEquityPointForLastDay.mockResolvedValue(false);
    const { svc } = build(
      { state: state({ autoTradeEnabled: false }), openPositions: 0 },
      rebalance,
    );

    await svc.retryDailyTick();

    expect(rebalance.dailyEquityUpdate).not.toHaveBeenCalled();
  });
});

describe('MomentumAutoTradeService — дневной тик', () => {
  it('автоторговля выключена и позиций нет — тик не тратит запросы', async () => {
    const { svc, rebalance } = build({
      state: state({ autoTradeEnabled: false }),
      openPositions: 0,
    });
    await svc.dailyTick();
    expect(rebalance.dailyEquityUpdate).not.toHaveBeenCalled();
    expect(rebalance.executeRebalance).not.toHaveBeenCalled();
  });

  it('автоторговля выключена, но позиции открыты — защита работает, входы нет (HR-4)', async () => {
    const { svc, rebalance } = build({
      state: state({ autoTradeEnabled: false }),
      openPositions: 3,
    });
    await svc.dailyTick();
    expect(rebalance.dailyEquityUpdate).toHaveBeenCalledTimes(1);
    expect(rebalance.executeRebalance).not.toHaveBeenCalled();
  });

  it('kill-switch активен — эквити считаем, ребаланс не делаем', async () => {
    const { svc, rebalance } = build({
      state: state({ blockedReason: 'unreconciled_fill' }),
      openPositions: 2,
    });
    await svc.dailyTick();
    expect(rebalance.dailyEquityUpdate).toHaveBeenCalledTimes(1);
    expect(rebalance.executeRebalance).not.toHaveBeenCalled();
  });

  it('флип фильтра в кэш — ребаланс в тот же тик не запускается', async () => {
    const rebalance = makeRebalance({ inMarket: false, flippedToCash: true });
    const { svc } = build({ openPositions: 2 }, rebalance);
    await svc.dailyTick();
    expect(rebalance.executeRebalance).not.toHaveBeenCalled();
  });

  it('срок ребаланса не наступил — корзину не пересчитываем, но доводим портфель (F2)', async () => {
    const rebalance = makeRebalance();
    const { svc } = build(
      {
        state: state({
          nextRebalanceAt: new Date(Date.now() + 5 * 86_400_000),
        }),
        openPositions: 2,
      },
      rebalance,
    );
    await svc.dailyTick();
    expect(rebalance.executeRebalance).not.toHaveBeenCalled();
    // Доводка — это не новая корзина, а добор ног прежнего ребаланса,
    // упавших при исполнении: без неё портфель две недели ненейтрален.
    expect(rebalance.topUpPortfolio).toHaveBeenCalledTimes(1);
  });

  it('первый запуск (nextRebalanceAt пуст) ребалансирует сразу', async () => {
    const rebalance = makeRebalance();
    const { svc } = build(
      { state: state({ nextRebalanceAt: null }) },
      rebalance,
    );
    await svc.dailyTick();
    expect(rebalance.executeRebalance).toHaveBeenCalledTimes(1);
  });

  it('наступивший срок ребаланса запускает исполнение', async () => {
    const rebalance = makeRebalance();
    const { svc } = build(
      { state: state({ nextRebalanceAt: new Date(Date.now() - 1000) }) },
      rebalance,
    );
    await svc.dailyTick();
    expect(rebalance.executeRebalance).toHaveBeenCalledTimes(1);
  });
});

describe('MomentumAutoTradeService — circuit breaker', () => {
  /**
   * Кривая для breaker — именно TWR-индекс (F4). Порядок как у запроса:
   * первый элемент — самая свежая точка.
   */
  const curve = (indices: number[], equityUsdt = 1000) =>
    indices.map((twrIndex) => ({
      equityUsdt,
      equityMa: null,
      twrIndex,
      createdAt: new Date(),
    }));

  /** Как `curve`, но с явной датой точки — нужно проверять `breakerResetAt`. */
  const curveWithDates = (
    points: Array<{ twrIndex: number; date: Date }>,
    equityUsdt = 1000,
  ) =>
    points.map((p) => ({
      equityUsdt,
      equityMa: null,
      twrIndex: p.twrIndex,
      date: p.date,
      createdAt: p.date,
    }));

  it('просадка выше лимита закрывает позиции и блокирует входы', async () => {
    // Пик индекса 1.0, текущий 0.7 → просадка 30% при лимите 20%.
    const rebalance = makeRebalance({ equityUsdt: 700 });
    const { svc, updates } = build(
      { openPositions: 4, equity: curve([0.7, 1.0]) },
      rebalance,
    );
    await svc.dailyTick();
    expect(rebalance.closeAllPositions).toHaveBeenCalledWith('equity_drawdown');
    expect(rebalance.executeRebalance).not.toHaveBeenCalled();
    expect(updates.some((u) => u.blockedReason === 'equity_drawdown')).toBe(
      true,
    );
  });

  it('просадка в пределах лимита ничего не блокирует', async () => {
    const rebalance = makeRebalance({ equityUsdt: 900 });
    const { svc, updates } = build(
      { openPositions: 4, equity: curve([0.9, 1.0]) },
      rebalance,
    );
    await svc.dailyTick();
    expect(rebalance.closeAllPositions).not.toHaveBeenCalled();
    expect(updates.some((u) => u.blockedReason === 'equity_drawdown')).toBe(
      false,
    );
  });

  it('вывод денег не дёргает breaker: смотрим на TWR, а не на USDT (F4)', async () => {
    // Эквити упала с 1000 до 400 — но из-за вывода, а не убытка: TWR не упал.
    const rebalance = makeRebalance({ equityUsdt: 400 });
    const { svc, updates } = build(
      { openPositions: 4, equity: curve([1.01, 1.0], 400) },
      rebalance,
    );
    await svc.dailyTick();
    expect(rebalance.closeAllPositions).not.toHaveBeenCalled();
    expect(updates.some((u) => u.blockedReason === 'equity_drawdown')).toBe(
      false,
    );
  });

  it('breaker не срабатывает повторно, если уже заблокировано', async () => {
    const rebalance = makeRebalance({ equityUsdt: 500 });
    const { svc } = build(
      {
        state: state({ blockedReason: 'equity_drawdown' }),
        openPositions: 4,
        equity: curve([0.5, 1.0]),
      },
      rebalance,
    );
    await svc.dailyTick();
    expect(rebalance.closeAllPositions).not.toHaveBeenCalled();
  });

  it('после ручной разблокировки не ловит старый пик повторно (якорь breakerResetAt)', async () => {
    // Регресс 2026-08-06: без якоря пик 1.0 остаётся в силе навсегда — бот
    // стоит без позиций, TWR не двигается, и первый же тик после снятия
    // блокировки видит ту же просадку 30% и тут же блокирует снова. С якорем
    // на момент разблокировки (08:00) в расчёт идёт только свежая точка после
    // него — просадка от неё самой к себе 0%.
    const resetAt = new Date('2026-08-05T08:00:00Z');
    const oldPeak = { twrIndex: 1.0, date: new Date('2026-07-29T00:00:00Z') };
    const trippedPoint = {
      twrIndex: 0.7,
      date: new Date('2026-08-04T00:00:00Z'),
    };
    const freshPoint = {
      twrIndex: 0.7,
      date: new Date('2026-08-06T00:00:00Z'),
    };
    const rebalance = makeRebalance({ equityUsdt: 700 });
    const { svc, updates } = build(
      {
        state: state({ blockedReason: null, breakerResetAt: resetAt }),
        openPositions: 4,
        equity: curveWithDates([freshPoint, trippedPoint, oldPeak]),
      },
      rebalance,
    );
    await svc.dailyTick();
    expect(rebalance.closeAllPositions).not.toHaveBeenCalled();
    expect(updates.some((u) => u.blockedReason === 'equity_drawdown')).toBe(
      false,
    );
  });

  it('новая просадка после сброса всё равно триггерит breaker — защита не исчезает', async () => {
    const resetAt = new Date('2026-08-05T08:00:00Z');
    const newPeak = { twrIndex: 1.0, date: new Date('2026-08-06T00:00:00Z') };
    const newTrip = { twrIndex: 0.7, date: new Date('2026-08-10T00:00:00Z') };
    const rebalance = makeRebalance({ equityUsdt: 700 });
    const { svc, updates } = build(
      {
        state: state({ blockedReason: null, breakerResetAt: resetAt }),
        openPositions: 4,
        equity: curveWithDates([newTrip, newPeak]),
      },
      rebalance,
    );
    await svc.dailyTick();
    expect(rebalance.closeAllPositions).toHaveBeenCalledWith('equity_drawdown');
    expect(updates.some((u) => u.blockedReason === 'equity_drawdown')).toBe(
      true,
    );
  });

  it('лимит 0 = выключен', async () => {
    const rebalance = makeRebalance({ equityUsdt: 100 });
    const { svc } = build(
      { openPositions: 4, equity: curve([0.1, 1.0]) },
      rebalance,
      0,
    );
    await svc.dailyTick();
    expect(rebalance.closeAllPositions).not.toHaveBeenCalled();
  });
});

describe('MomentumAutoTradeService — подтверждённый пик эквити', () => {
  // Мок select по strategyEquityDaily не сортирует — он просто отдаёт массив
  // как есть, а сервис берёт points[0] как «сегодня» (orderBy(desc(date)) в
  // проде это гарантирует). Первый элемент массива — всегда сегодняшняя точка.
  const point = (twrIndex: number, equityUsdt: number) => ({
    equityUsdt,
    equityMa: null,
    twrIndex,
    createdAt: new Date(),
  });

  it('сегодня новый рекорд TWR — уведомление не шлём, ждём подтверждения спадом', async () => {
    const rebalance = makeRebalance({ equityUsdt: 1100 });
    const { svc, updates, auditLog } = build(
      { equity: [point(1.1, 1100)] },
      rebalance,
    );
    await svc.dailyTick();
    expect(updates.some((u) => 'notifiedPeakTwrIndex' in u)).toBe(false);
    expect(auditLog).not.toHaveBeenCalledWith(
      'info',
      'equity_peak_confirmed',
      expect.anything(),
    );
  });

  it('просадка от неподтверждённого пика — уведомляем один раз и запоминаем пик', async () => {
    const rebalance = makeRebalance({ equityUsdt: 837 });
    const { svc, updates, auditLog } = build(
      {
        state: state({ notifiedPeakTwrIndex: null }),
        equity: [point(0.9, 837), point(1.0, 1037)],
      },
      rebalance,
    );
    await svc.dailyTick();
    expect(updates.some((u) => u.notifiedPeakTwrIndex === 1.0)).toBe(true);
    expect(auditLog).toHaveBeenCalledWith(
      'info',
      'equity_peak_confirmed',
      expect.objectContaining({ peakEquityUsdt: 1037, equityUsdt: 837 }),
    );
  });

  it('вывод банка (сырая эквити упала, TWR — нет) не считается спадом от пика', async () => {
    // Регресс на реальный кейс: банк 1037 → вывели 200 → 837. Сырыми USDT это
    // выглядит как просадка на 200, но по TWR (netContributedUsdt учитывает
    // вывод) дневная доходность 0% — значит настоящего спада от пика не было,
    // уведомление слать нельзя (иначе следующий алерт ждал бы возврата к 1037
    // сырыми деньгами, а не роста прибыли).
    const rebalance = makeRebalance({ equityUsdt: 837 });
    const { svc, updates, auditLog } = build(
      {
        state: state({ notifiedPeakTwrIndex: null }),
        equity: [point(1.0, 837), point(1.0, 1037)],
      },
      rebalance,
    );
    await svc.dailyTick();
    expect(updates.some((u) => 'notifiedPeakTwrIndex' in u)).toBe(false);
    expect(auditLog).not.toHaveBeenCalledWith(
      'info',
      'equity_peak_confirmed',
      expect.anything(),
    );
  });

  it('тот же пик уже подтверждён — повторно на следующий день просадки не уведомляем', async () => {
    const rebalance = makeRebalance({ equityUsdt: 800 });
    const { svc, updates, auditLog } = build(
      {
        state: state({ notifiedPeakTwrIndex: 1.0 }),
        equity: [point(0.85, 800), point(1.0, 1000)],
      },
      rebalance,
    );
    await svc.dailyTick();
    expect(updates.some((u) => 'notifiedPeakTwrIndex' in u)).toBe(false);
    expect(auditLog).not.toHaveBeenCalledWith(
      'info',
      'equity_peak_confirmed',
      expect.anything(),
    );
  });

  it('новый пик TWR выше прежнего подтверждённого — уведомляем снова', async () => {
    const rebalance = makeRebalance({ equityUsdt: 1100 });
    const { svc, updates, auditLog } = build(
      {
        state: state({ notifiedPeakTwrIndex: 1.0 }),
        equity: [point(1.1, 1100), point(1.2, 1200)],
      },
      rebalance,
    );
    await svc.dailyTick();
    expect(updates.some((u) => u.notifiedPeakTwrIndex === 1.2)).toBe(true);
    expect(auditLog).toHaveBeenCalledWith(
      'info',
      'equity_peak_confirmed',
      expect.objectContaining({ peakEquityUsdt: 1200 }),
    );
  });
});

describe('MomentumAutoTradeService — getStatus: просадка по TWR, не по USDT', () => {
  const point = (twrIndex: number, equityUsdt: number) => ({
    equityUsdt,
    equityMa: null,
    twrIndex,
    createdAt: new Date(),
  });

  it('пополнение банка (эквити выросла, TWR — нет) не обнуляет просадку и не становится пиком', async () => {
    // Регресс 2026-09-20: банк 1500 → пополнение до ~3000 при TWR 0.917.
    // По сырой USDT-кривой 3000 стал бы новым пиком с просадкой 0%, хотя
    // стратегия всё ещё на 8,3% ниже своего максимума.
    const { svc } = build({
      equity: [point(0.917, 3000), point(1.0, 1500)],
    });

    const status = await svc.getStatus();

    expect(status.drawdownPercent).toBeCloseTo(8.3, 1);
    expect(status.peakEquityUsdt).toBeCloseTo(3000 / 0.917, 2);
  });

  it('вывод банка (эквити упала, TWR — нет) не выглядит просадкой', async () => {
    const { svc } = build({
      equity: [point(1.0, 800), point(1.0, 1000)],
    });

    const status = await svc.getStatus();

    expect(status.drawdownPercent).toBe(0);
    expect(status.peakEquityUsdt).toBe(800);
  });

  it('точки до сброса breaker не участвуют в пике — как у самого breaker', async () => {
    const resetAt = new Date('2026-09-10T00:00:00Z');
    const { svc } = build({
      state: state({ breakerResetAt: resetAt }),
      equity: [
        { ...point(0.9, 900), date: new Date('2026-09-12T00:00:00Z') },
        { ...point(1.2, 1200), date: new Date('2026-09-01T00:00:00Z') },
      ],
    });

    const status = await svc.getStatus();

    expect(status.drawdownPercent).toBe(0);
  });

  it('без точек кривой просадка и пик неизвестны, а не нули', async () => {
    const { svc } = build({ equity: [] });

    const status = await svc.getStatus();

    expect(status.drawdownPercent).toBeNull();
    expect(status.peakEquityUsdt).toBeNull();
  });
});

describe('MomentumAutoTradeService — setEnabled', () => {
  it('снятие drawdown-блокировки сбрасывает якорь breaker (breakerResetAt)', async () => {
    const { svc, updates } = build({
      state: state({
        autoTradeEnabled: false,
        blockedReason: 'equity_drawdown',
      }),
    });
    await svc.setEnabled(true);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      autoTradeEnabled: true,
      blockedReason: null,
    });
    expect(updates[0].breakerResetAt).toBeInstanceOf(Date);
  });

  it('обычное включение без блокировки якорь breaker не трогает', async () => {
    const { svc, updates } = build({
      state: state({ autoTradeEnabled: false, blockedReason: null }),
    });
    await svc.setEnabled(true);
    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty('breakerResetAt');
  });

  it('выключение якорь breaker не трогает', async () => {
    const { svc, updates } = build({
      state: state({ autoTradeEnabled: true, blockedReason: null }),
    });
    await svc.setEnabled(false);
    expect(updates[0]).not.toHaveProperty('breakerResetAt');
  });
});

describe('MomentumAutoTradeService — watchdog', () => {
  it('без открытых позиций молчит', async () => {
    const { svc, auditLog } = build({ openPositions: 0, equity: [] });
    await svc.watchdog();
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('позиции открыты, а тика не было — алертит', async () => {
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const { svc, auditLog } = build({
      openPositions: 3,
      equity: [{ equityUsdt: 1000, equityMa: null, createdAt: old }],
    });
    await svc.watchdog();
    expect(auditLog).toHaveBeenCalledWith(
      'error',
      'momentum_watchdog_stale',
      expect.objectContaining({ openPositions: 3 }),
    );
  });

  it('свежий тик — алерта нет', async () => {
    const { svc, auditLog } = build({
      openPositions: 3,
      equity: [{ equityUsdt: 1000, equityMa: null, createdAt: new Date() }],
    });
    await svc.watchdog();
    expect(auditLog).not.toHaveBeenCalled();
  });
});

describe('MomentumAutoTradeService — пересайз под новый банк (HR-M9 п.6)', () => {
  const LEDGER_ID = 'led-1';
  const inFiveDays = () => new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);

  it('работающий бот с ребалансом не сегодня — пересайз по id записи ledger', async () => {
    const { svc, rebalance } = build({
      state: state({ nextRebalanceAt: inFiveDays() }),
    });

    const out = await svc.applyCapitalChange(LEDGER_ID);

    expect(rebalance.resizeToEquity).toHaveBeenCalledWith(LEDGER_ID);
    expect(out).toEqual({ applied: true, orders: 2, grossUsdt: 2000 });
  });

  it.each([
    ['выключен', state({ autoTradeEnabled: false }), 'autotrade_off'],
    ['заблокирован', state({ blockedReason: 'equity_drawdown' }), 'blocked'],
    [
      'ребаланс уже на ближайшем тике',
      state({ nextRebalanceAt: null }),
      'rebalance_due',
    ],
  ])(
    'бот %s — ордеров нет, причина %s в ответе и в аудите',
    async (_label, st, reason) => {
      const { svc, rebalance, auditLog } = build({ state: st });

      const out = await svc.applyCapitalChange(LEDGER_ID);

      expect(rebalance.resizeToEquity).not.toHaveBeenCalled();
      expect(out).toMatchObject({ applied: false, reason });
      expect(auditLog).toHaveBeenCalledWith('info', 'resize_skipped', {
        reason,
        ledgerEntryId: LEDGER_ID,
      });
    },
  );

  it('пока идёт дневной тик — пересайз не запускается', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const rebalance = makeRebalance();
    rebalance.dailyEquityUpdate.mockImplementation(async () => {
      await gate;
      return {
        equityUsdt: 1000,
        exposureMult: 1,
        laneExposure: [1],
        inMarket: true,
        flippedToCash: false,
      };
    });
    const { svc, auditLog } = build(
      { state: state({ nextRebalanceAt: inFiveDays() }) },
      rebalance,
    );
    const tick = svc.dailyTick();

    const out = await svc.applyCapitalChange(LEDGER_ID);
    release();
    await tick;

    expect(out).toMatchObject({ applied: false, reason: 'tick_running' });
    expect(rebalance.resizeToEquity).not.toHaveBeenCalled();
    expect(auditLog).toHaveBeenCalledWith('info', 'resize_skipped', {
      reason: 'tick_running',
      ledgerEntryId: LEDGER_ID,
    });
  });

  it('пересайз пропущен самим сервисом (в кэше) — причина пробрасывается', async () => {
    const rebalance = makeRebalance();
    rebalance.resizeToEquity.mockResolvedValue({
      executed: false,
      reason: 'in_cash',
      plans: [],
      grossUsdt: 0,
    });
    const { svc, auditLog } = build(
      { state: state({ nextRebalanceAt: inFiveDays() }) },
      rebalance,
    );

    const out = await svc.applyCapitalChange(LEDGER_ID);

    expect(out).toMatchObject({ applied: false, reason: 'in_cash', orders: 0 });
    // Свой отказ resizeToEquity аудитит сам — второе событие задвоило бы его.
    expect(auditLog).not.toHaveBeenCalledWith(
      expect.anything(),
      'resize_skipped',
      expect.anything(),
    );
  });

  it('исключение в пересайзе не роняет запись банка: failed + аудит, тик не заперт', async () => {
    const rebalance = makeRebalance();
    rebalance.resizeToEquity.mockRejectedValue(new Error('boom'));
    const { svc, auditLog } = build(
      { state: state({ nextRebalanceAt: inFiveDays() }) },
      rebalance,
    );

    const out = await svc.applyCapitalChange(LEDGER_ID);

    expect(out).toMatchObject({ applied: false, reason: 'failed' });
    expect(auditLog).toHaveBeenCalledWith(
      'error',
      'resize_failed',
      expect.objectContaining({ ledgerEntryId: LEDGER_ID, error: 'boom' }),
    );
    // Флаг тика снят — следующий дневной тик не увидит «предыдущий ещё идёт».
    await svc.dailyTick();
    expect(rebalance.dailyEquityUpdate).toHaveBeenCalled();
  });
});
