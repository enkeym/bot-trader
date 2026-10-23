import 'reflect-metadata';
import type { ConfigService } from '@nestjs/config';
import { Column, Param } from 'drizzle-orm';
import {
  RebalanceService,
  isTrancheRebalanceDay,
  lastCompletedUtcDay,
  nextTrancheDay,
  utcDayStart,
} from './rebalance.service';
import type { AuditService } from '../audit/audit.service';
import type { DrizzleService } from '../drizzle/drizzle.service';
import {
  botState,
  futuresPosition,
  rebalanceLog,
  strategyEquityDaily,
} from '../drizzle/schema';
import type { CapitalService } from '../capital/capital.service';
import type { MexcFuturesService } from '../mexc/mexc-futures.service';
import type { OrderIntentService } from './order-intent.service';
import { CrashFilterService } from '../strategy/crash-filter.service';
import { MomentumSignalService } from '../strategy/momentum-signal.service';
import { PortfolioService } from '../strategy/portfolio.service';

/**
 * Тесты дневного тика: тут проверяется не формула стратегии (для неё есть
 * parity-тесты), а поведение оркестратора вокруг неё — то, чего в бэктесте нет
 * и что уже дважды оказывалось источником молчаливых багов:
 *  • F8 — фильтр обязан считаться по СЫРОЙ кривой стратегии, иначе бот,
 *    однажды ушедший в кэш, не возвращается в рынок никогда;
 *  • F2 — недособранный портфель доводится, а не ждёт две недели;
 *  • BT-8 — исчезнувший символ закрывается без фиктивного PnL;
 *  • фандинг и алерт ликвидации (Фаза 6).
 */

const DAY = 24 * 60 * 60 * 1000;

interface Row {
  [key: string]: unknown;
}

/** In-memory drizzle: важен не SQL, а какие строки увидел и записал сервис. */
function makeDrizzle(tables: Map<unknown, Row[]>) {
  const inserted: Array<{ table: unknown; values: Row }> = [];
  const updated: Array<{ table: unknown; values: Row }> = [];

  const builder = () => {
    let table: unknown = null;
    let limit: number | null = null;
    let sortKey: string | null = null;
    let filter: EqFilter | null = null;
    const b = {
      from(t: unknown) {
        table = t;
        return b;
      },
      where(cond?: unknown) {
        // Понимаем только `eq(table.id, x)` и `eq(table.date, x)`: без этого
        // «точка за сегодня уже есть» была бы истиной при любой непустой кривой.
        // Остальные условия (status, isNotNull) по-прежнему не фильтруют.
        filter = eqFilter(cond);
        return b;
      },
      orderBy: (key?: unknown) => {
        // Все запросы сервиса сортируют по убыванию даты — эмулируем это,
        // чтобы «последняя точка кривой» действительно была последней.
        sortKey = typeof key === 'string' ? key : 'date';
        return b;
      },
      limit(n: number) {
        limit = n;
        return b;
      },
      rows(): Row[] {
        let all = [...(tables.get(table) ?? [])];
        if (filter != null) {
          const { column, value } = filter;
          all = all.filter((r) =>
            column === 'date'
              ? Number(r.date) === Number(value)
              : r[column] === value,
          );
        }
        if (sortKey != null) {
          all.sort((x, y) => {
            const a = x.date ?? x.ts ?? 0;
            const c = y.date ?? y.ts ?? 0;
            return Number(c) - Number(a);
          });
        }
        return limit == null ? all : all.slice(0, limit);
      },
      then<T>(res: (rows: Row[]) => T) {
        return Promise.resolve(res(b.rows()));
      },
    };
    return b;
  };

  const db = {
    select: () => builder(),
    insert: (table: unknown) => ({
      values(values: Row) {
        const push = () => {
          inserted.push({ table, values });
          const rows = tables.get(table) ?? [];
          rows.push(values);
          tables.set(table, rows);
        };
        const chain = {
          onConflictDoNothing() {
            const rows = tables.get(table) ?? [];
            const exists = rows.some(
              (r) =>
                values.date != null && Number(r.date) === Number(values.date),
            );
            if (!exists) push();
            return Promise.resolve();
          },
          then<T>(res: () => T) {
            push();
            return Promise.resolve(res());
          },
        };
        return chain;
      },
    }),
    update: (table: unknown) => ({
      set(values: Row) {
        return {
          where(cond?: unknown) {
            updated.push({ table, values });
            const rows = tables.get(table) ?? [];
            // `eq(table.id, x)` сужаем до одной строки, когда такая есть: дозаполнение
            // кривой правит одну точку, а не всю таблицу. Строки без id (старые
            // фикстуры) обновляются как раньше — все разом.
            const f = eqFilter(cond);
            const target =
              f?.column === 'id' && rows.some((r) => r.id === f.value)
                ? rows.filter((r) => r.id === f.value)
                : rows;
            for (const r of target) Object.assign(r, values);
            return Promise.resolve();
          },
        };
      },
    }),
  };
  return { drizzle: { db } as unknown as DrizzleService, inserted, updated };
}

interface EqFilter {
  column: 'id' | 'date';
  value: unknown;
}

/** Разбор `eq(table.id | table.date, value)`; null — другое условие или без него. */
function eqFilter(cond: unknown): EqFilter | null {
  const chunks = (cond as { queryChunks?: unknown[] } | undefined)?.queryChunks;
  if (!Array.isArray(chunks)) return null;
  const column = chunks.find((c) => c instanceof Column);
  const param = chunks.find((c) => c instanceof Param);
  if (!(column instanceof Column) || !(param instanceof Param)) return null;
  if (column.name !== 'id' && column.name !== 'date') return null;
  return { column: column.name, value: param.value };
}

function makeConfig(over: Record<string, unknown> = {}): ConfigService {
  const map: Record<string, unknown> = {
    'momentum.universe': [
      'A_USDT',
      'B_USDT',
      'C_USDT',
      'D_USDT',
      'E_USDT',
      'F_USDT',
    ],
    'momentum.lookbackDays': 2,
    'momentum.quantile': 0.33,
    'momentum.rebalanceDays': 14,
    'momentum.equityMaDays': 3,
    'momentum.filterFloor': 0,
    'momentum.grossExposure': 1,
    'momentum.maxLeverage': 3,
    'momentum.takerFeePercent': 0.06,
    'momentum.minLegNotionalUsdt': 20,
    'momentum.liquidationAlertPercent': 15,
    'futures.executionMode': 'PAPER',
    ...over,
  };
  return { get: <T>(k: string): T | undefined => map[k] as T } as ConfigService;
}

interface FuturesStub {
  getAssets: jest.Mock;
  getPositions: jest.Mock;
  getKlines: jest.Mock;
  getTicker: jest.Mock;
  getTickers: jest.Mock;
  rateLimitCooldownMs: jest.Mock;
  getFundingRate: jest.Mock;
  getContractDetail: jest.Mock;
  setLeverage: jest.Mock;
  submitOrder: jest.Mock;
}

function makeFutures(over: Partial<FuturesStub> = {}): FuturesStub {
  return {
    getAssets: jest.fn().mockResolvedValue({ ok: false, error: 'no keys' }),
    getPositions: jest.fn().mockResolvedValue({ ok: true, positions: [] }),
    getKlines: jest.fn().mockResolvedValue({ ok: true, candles: [] }),
    getTicker: jest.fn().mockResolvedValue({
      ok: true,
      ticker: { lastPrice: 100, fairPrice: 100 },
    }),
    getTickers: jest.fn((symbols: string[]) =>
      Promise.resolve({
        ok: true,
        tickers: new Map(
          symbols.map((s) => [
            s,
            { symbol: s, lastPrice: 100, fairPrice: 100 },
          ]),
        ),
      }),
    ),
    rateLimitCooldownMs: jest.fn().mockReturnValue(0),
    getFundingRate: jest
      .fn()
      .mockResolvedValue({ ok: true, rate: 0.0001, nextAt: Date.now() }),
    getContractDetail: jest.fn().mockResolvedValue({
      ok: true,
      detail: {
        symbol: 'X_USDT',
        contractSize: 1,
        priceUnit: 0.01,
        volUnit: 1,
        minVol: 1,
        maxVol: 1e6,
        maxLeverage: 200,
      },
    }),
    setLeverage: jest.fn().mockResolvedValue({ ok: true }),
    submitOrder: jest.fn().mockResolvedValue({ ok: true, orderId: 'o1' }),
    ...over,
  };
}

interface Built {
  svc: RebalanceService;
  tables: Map<unknown, Row[]>;
  auditLog: jest.Mock;
  futures: FuturesStub;
  inserted: Array<{ table: unknown; values: Row }>;
  updated: Array<{ table: unknown; values: Row }>;
}

function build(
  p: {
    tables?: Map<unknown, Row[]>;
    config?: ConfigService;
    futures?: FuturesStub;
    /** null — цены не по всем ногам, ожидаемый банк недоступен (HR-M8). */
    expectedUsdt?: number | null;
    netContributedUsdt?: number;
  } = {},
): Built {
  const tables = p.tables ?? new Map<unknown, Row[]>();
  const { drizzle, inserted, updated } = makeDrizzle(tables);
  const auditLog = jest.fn().mockResolvedValue(undefined);
  const futures = p.futures ?? makeFutures();
  const capital = {
    getSnapshot: jest.fn().mockResolvedValue({
      summary: {
        entryCount: 1,
        netContributedUsdt: p.netContributedUsdt ?? 1000,
      },
      expectedUsdt: p.expectedUsdt === undefined ? 1000 : p.expectedUsdt,
    }),
    getSummary: jest.fn().mockResolvedValue({
      entryCount: 1,
      netContributedUsdt: p.netContributedUsdt ?? 1000,
    }),
  } as unknown as CapitalService;
  const orderIntents = {
    createIdempotent: jest
      .fn()
      .mockResolvedValue({ created: true, record: { id: 'i1' } }),
    updateById: jest.fn().mockResolvedValue(undefined),
  } as unknown as OrderIntentService;

  const svc = new RebalanceService(
    p.config ?? makeConfig(),
    drizzle,
    { log: auditLog } as unknown as AuditService,
    futures as unknown as MexcFuturesService,
    capital,
    orderIntents,
    new MomentumSignalService(),
    new PortfolioService(),
    new CrashFilterService(),
  );
  return { svc, tables, auditLog, futures, inserted, updated };
}

/** Свечи с постоянным ростом/падением — ранг детерминирован. */
function klinesFor(symbol: string, drift: number, days = 40) {
  const today = utcDayStart(Date.now());
  const candles = [];
  for (let i = days; i >= 1; i -= 1) {
    const openTime = today - i * DAY;
    const close = 100 * (1 + drift) ** (days - i);
    candles.push({
      openTime,
      open: close,
      high: close,
      low: close,
      close,
      volume: 1,
      closeTime: openTime + DAY - 1,
      quoteVolume: 1,
      trades: 1,
      symbol,
    });
  }
  return candles;
}

function state(over: Row = {}): Row {
  return {
    id: 'default',
    autoTradeEnabled: true,
    blockedReason: null,
    nextRebalanceAt: null,
    filterInMarket: true,
    lastEquityMa: null,
    shadowLongs: null,
    shadowShorts: null,
    shadowBasketAt: null,
    shadowPendingCost: 0,
    ...over,
  };
}

describe('F8 — crash-фильтр считается по СЫРОЙ кривой стратегии', () => {
  it('замороженная эквити счёта не запирает бота в кэше навсегда', async () => {
    // Ситуация после ухода в кэш: позиций нет, эквити счёта — константа 1000
    // три дня подряд. По ней «эквити > SMA» ложно всегда (SMA = той же
    // константе), и старая реализация больше никогда не вернулась бы в рынок.
    // Теневой индекс за те же дни РАСТЁТ — значит стратегия снова работает и
    // фильтр обязан вернуть экспозицию.
    const today = utcDayStart(Date.now());
    const tables = new Map<unknown, Row[]>([
      [
        botState,
        [
          state({
            filterInMarket: false,
            shadowLongs: ['A_USDT'],
            shadowShorts: ['F_USDT'],
            shadowBasketAt: new Date(today - DAY),
          }),
        ],
      ],
      [
        strategyEquityDaily,
        [
          {
            date: new Date(today - 4 * DAY),
            equityUsdt: 1000,
            strategyIndex: 0.95,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
          {
            date: new Date(today - 3 * DAY),
            equityUsdt: 1000,
            strategyIndex: 0.97,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
          {
            date: new Date(today - 2 * DAY),
            equityUsdt: 1000,
            strategyIndex: 1.05,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
        ],
      ],
      [futuresPosition, []],
    ]);
    const futures = makeFutures({
      getKlines: jest.fn().mockImplementation((symbol: string) =>
        Promise.resolve({
          ok: true,
          // A растёт (лонг в плюсе), F падает (шорт в плюсе) — сырой ретёрн > 0.
          candles: klinesFor(symbol, symbol === 'A_USDT' ? 0.01 : -0.01),
        }),
      ),
    });
    const { svc } = build({ tables, futures });

    const out = await svc.dailyEquityUpdate();
    expect(out.inMarket).toBe(true);
    expect(out.exposureMult).toBe(1);
  });

  it('падающая сырая кривая уводит в кэш и закрывает позиции (HR-4)', async () => {
    const today = utcDayStart(Date.now());
    const tables = new Map<unknown, Row[]>([
      [
        botState,
        [
          state({
            filterInMarket: true,
            shadowLongs: ['A_USDT'],
            shadowShorts: ['F_USDT'],
            shadowBasketAt: new Date(today - DAY),
          }),
        ],
      ],
      [
        strategyEquityDaily,
        [
          {
            date: new Date(today - 4 * DAY),
            equityUsdt: 1000,
            strategyIndex: 1.2,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
          {
            date: new Date(today - 3 * DAY),
            equityUsdt: 1000,
            strategyIndex: 1.1,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
          {
            date: new Date(today - 2 * DAY),
            equityUsdt: 1000,
            strategyIndex: 1.0,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
        ],
      ],
      [futuresPosition, []],
    ]);
    const futures = makeFutures({
      getKlines: jest.fn().mockImplementation((symbol: string) =>
        Promise.resolve({
          ok: true,
          // Теперь наоборот: лонг падает, шорт растёт — сырая кривая вниз.
          candles: klinesFor(symbol, symbol === 'A_USDT' ? -0.02 : 0.02),
        }),
      ),
    });
    const { svc, auditLog } = build({ tables, futures });

    const out = await svc.dailyEquityUpdate();
    expect(out.inMarket).toBe(false);
    expect(out.flippedToCash).toBe(true);
    expect(auditLog).toHaveBeenCalledWith(
      'warn',
      'crash_filter_flip',
      expect.objectContaining({ to: 'cash' }),
    );
  });

  it('теневая корзина обновляется по расписанию даже без реальных позиций', async () => {
    const today = utcDayStart(Date.now());
    const tables = new Map<unknown, Row[]>([
      [botState, [state({ shadowBasketAt: new Date(today - 20 * DAY) })]],
      [strategyEquityDaily, []],
      [futuresPosition, []],
    ]);
    const drifts: Record<string, number> = {
      A_USDT: 0.03,
      B_USDT: 0.02,
      C_USDT: 0.01,
      D_USDT: -0.01,
      E_USDT: -0.02,
      F_USDT: -0.03,
    };
    const futures = makeFutures({
      getKlines: jest.fn().mockImplementation((symbol: string) =>
        Promise.resolve({
          ok: true,
          candles: klinesFor(symbol, drifts[symbol] ?? 0),
        }),
      ),
    });
    const { svc, updated } = build({ tables, futures });

    await svc.dailyEquityUpdate();
    const basket = updated.find((u) => u.values.shadowLongs != null);
    expect(basket).toBeDefined();
    expect(basket?.values.shadowLongs).toEqual(['A_USDT']);
    expect(basket?.values.shadowShorts).toEqual(['F_USDT']);
  });
});

describe('Пропавшие цены не выдаются за нулевой день', () => {
  it('нога без цен → индекс null и предупреждение, а не ретёрн 0%', async () => {
    const today = utcDayStart(Date.now());
    const tables = new Map<unknown, Row[]>([
      [
        botState,
        [
          state({
            shadowLongs: ['A_USDT'],
            shadowShorts: ['F_USDT'],
            shadowBasketAt: new Date(today - DAY),
          }),
        ],
      ],
      // Кривая пуста: до фикса пропуск цен давал (null ?? 1) * (1 + 0) = 1,
      // то есть выдуманную точку «день без движения».
      [strategyEquityDaily, []],
      [futuresPosition, []],
    ]);
    // Биржа не отдаёт свечи по шортовой ноге — ретёрн корзины неизвестен.
    const futures = makeFutures({
      getKlines: jest
        .fn()
        .mockImplementation((symbol: string) =>
          Promise.resolve(
            symbol === 'F_USDT'
              ? { ok: false, error: 'code 510' }
              : { ok: true, candles: klinesFor(symbol, 0.01) },
          ),
        ),
    });
    const { svc, auditLog, inserted } = build({ tables, futures });

    await svc.dailyEquityUpdate();

    const point = inserted.find((i) => i.table === strategyEquityDaily);
    expect(point).toBeDefined();
    // Раньше сюда попадало 1.5 (ретёрн 0%) — кривая «не двигалась», хотя
    // рынок двигался, и crash-фильтр получал приукрашенный вход.
    expect(point?.values.strategyIndex).toBeNull();
    expect(auditLog).toHaveBeenCalledWith(
      'warn',
      'shadow_return_unavailable',
      expect.objectContaining({ basketCount: 1 }),
    );
    expect(auditLog).toHaveBeenCalledWith(
      'warn',
      'prices_incomplete',
      expect.objectContaining({ missing: ['F_USDT'] }),
    );
  }, 20_000);

  it('пропущенный день дозаполняется следующим тиком, ретёрн не теряется', async () => {
    const today = utcDayStart(Date.now());
    const tables = new Map<unknown, Row[]>([
      [
        botState,
        [
          state({
            shadowLongs: ['A_USDT'],
            shadowShorts: ['F_USDT'],
            shadowBasketAt: new Date(today - 10 * DAY),
          }),
        ],
      ],
      [
        strategyEquityDaily,
        [
          {
            id: 'known',
            date: new Date(today - 3 * DAY),
            equityUsdt: 1000,
            strategyIndex: 1,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
          // Вчерашний тик цен не дождался — точка есть, индекса нет.
          {
            id: 'gap',
            date: new Date(today - 2 * DAY),
            equityUsdt: 1000,
            strategyIndex: null,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
        ],
      ],
      [futuresPosition, []],
    ]);
    // Лонг +1%/день, шорт −1%/день → корзина даёт ровно +1% каждый день.
    const futures = makeFutures({
      getKlines: jest.fn().mockImplementation((symbol: string) =>
        Promise.resolve({
          ok: true,
          candles: klinesFor(symbol, symbol === 'A_USDT' ? 0.01 : -0.01),
        }),
      ),
    });
    const { svc, auditLog, inserted, tables: t } = build({ tables, futures });

    await svc.dailyEquityUpdate();

    const gap = t.get(strategyEquityDaily)!.find((r) => r.id === 'gap')!;
    expect(gap.strategyIndex).toBeCloseTo(1.01, 9);
    // Без дозаполнения сегодняшняя точка была бы 1 × 1.01 — день выпал бы.
    const point = inserted.find((i) => i.table === strategyEquityDaily);
    expect(point?.values.strategyIndex).toBeCloseTo(1.01 * 1.01, 9);
    expect(auditLog).toHaveBeenCalledWith(
      'info',
      'shadow_return_backfilled',
      expect.objectContaining({
        date: new Date(today - 2 * DAY).toISOString().slice(0, 10),
        basketCount: 1,
      }),
    );
  }, 20_000);

  it('день без строки (тик не узнал эквити) тоже дозаполняется, ретёрн не теряется', async () => {
    // Регресс 15.10.2026: rate-limit в 00:05 → equity_snapshot unavailable →
    // строки за 14.10 нет вовсе. Дозаполнение видело только строки с пустым
    // индексом, и движение 14.10 выпало из кривой фильтра навсегда.
    const today = utcDayStart(Date.now());
    const tables = new Map<unknown, Row[]>([
      [
        botState,
        [
          state({
            shadowLongs: ['A_USDT'],
            shadowShorts: ['F_USDT'],
            shadowBasketAt: new Date(today - 10 * DAY),
          }),
        ],
      ],
      [
        strategyEquityDaily,
        [
          {
            id: 'known',
            date: new Date(today - 3 * DAY),
            equityUsdt: 1000,
            strategyIndex: 1,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
        ],
      ],
      [futuresPosition, []],
    ]);
    const futures = makeFutures({
      getKlines: jest.fn().mockImplementation((symbol: string) =>
        Promise.resolve({
          ok: true,
          candles: klinesFor(symbol, symbol === 'A_USDT' ? 0.01 : -0.01),
        }),
      ),
    });
    const { svc, auditLog, inserted, tables: t } = build({ tables, futures });

    await svc.dailyEquityUpdate();

    const point = inserted.find((i) => i.table === strategyEquityDaily);
    expect(point?.values.strategyIndex).toBeCloseTo(1.01 * 1.01, 9);
    // Точку за пропущенный день не выдумываем: эквити счёта за него неизвестна.
    expect(
      t
        .get(strategyEquityDaily)!
        .some((r) => (r.date as Date).getTime() === today - 2 * DAY),
    ).toBe(false);
    expect(auditLog).toHaveBeenCalledWith(
      'info',
      'shadow_return_backfilled',
      expect.objectContaining({
        date: new Date(today - 2 * DAY).toISOString().slice(0, 10),
        persisted: false,
      }),
    );
  }, 20_000);
});

describe('HR-M8 — эквити без цен по ногам не становится точкой кривой', () => {
  it('expectedUsdt = null → equity_snapshot unavailable, точка не пишется', async () => {
    const today = utcDayStart(Date.now());
    const tables = new Map<unknown, Row[]>([
      [botState, [state()]],
      [
        strategyEquityDaily,
        [
          {
            id: 'p1',
            date: new Date(today - 2 * DAY),
            equityUsdt: 1000,
            strategyIndex: 1,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
        ],
      ],
      [futuresPosition, []],
    ]);
    const { svc, inserted, auditLog } = build({ tables, expectedUsdt: null });

    const out = await svc.dailyEquityUpdate();

    expect(out.equityUsdt).toBeNull();
    expect(
      inserted.find((i) => i.table === strategyEquityDaily),
    ).toBeUndefined();
    expect(auditLog).toHaveBeenCalledWith(
      'warn',
      'equity_snapshot',
      expect.objectContaining({ outcome: 'unavailable' }),
    );
  });
});

describe('F4 — TWR-кривая очищена от денежных потоков', () => {
  it('пополнение банка не превращается в скачок доходности', async () => {
    const today = utcDayStart(Date.now());
    const tables = new Map<unknown, Row[]>([
      [botState, [state()]],
      [
        strategyEquityDaily,
        [
          {
            date: new Date(today - 2 * DAY),
            equityUsdt: 1000,
            strategyIndex: 1,
            twrIndex: 1,
            netContributedUsdt: 1000,
          },
        ],
      ],
      [futuresPosition, []],
    ]);
    // Банк пополнили на 500: эквити 1500, но заработка не было.
    const { svc, inserted } = build({
      tables,
      expectedUsdt: 1500,
      netContributedUsdt: 1500,
    });

    await svc.dailyEquityUpdate();
    const point = inserted.find((i) => i.table === strategyEquityDaily);
    expect(point).toBeDefined();
    expect(point?.values.equityUsdt).toBe(1500);
    // (1500 − 500) / 1000 − 1 = 0 → индекс не сдвинулся.
    expect(point?.values.twrIndex).toBeCloseTo(1, 9);
  });
});

describe('Фаза 6 — фандинг и ликвидация', () => {
  it('фандинг начисляется по 8-часовым периодам, лонг платит при rate > 0', async () => {
    const openedAt = new Date(Date.now() - 24 * 60 * 60 * 1000); // 3 периода
    const tables = new Map<unknown, Row[]>([
      [botState, [state()]],
      [strategyEquityDaily, []],
      [
        futuresPosition,
        [
          {
            id: 'p1',
            symbol: 'A_USDT',
            side: 'long',
            contracts: 10,
            entryPrice: 100,
            leverage: 3,
            notionalUsdt: 1000,
            marginUsdt: 333,
            liquidationPrice: null,
            status: 'open',
            openedAt,
            fundingCollectedUsdt: 0,
            lastFundingAt: null,
          },
        ],
      ],
    ]);
    const { svc, auditLog, updated } = build({ tables });

    await svc.dailyEquityUpdate();
    // rate 0.0001 × нотионал 1000 × 3 периода = 0.3, лонг ПЛАТИТ → минус.
    const funding = updated.find((u) => u.values.fundingCollectedUsdt != null);
    expect(funding?.values.fundingCollectedUsdt).toBeCloseTo(-0.3, 9);
    expect(auditLog).toHaveBeenCalledWith(
      'info',
      'funding_accrued',
      expect.objectContaining({ symbol: 'A_USDT', periods: 3 }),
    );
  });

  it('повторный тик в тот же день не начисляет фандинг второй раз', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [state()]],
      [strategyEquityDaily, []],
      [
        futuresPosition,
        [
          {
            id: 'p1',
            symbol: 'A_USDT',
            side: 'long',
            contracts: 10,
            entryPrice: 100,
            leverage: 3,
            notionalUsdt: 1000,
            marginUsdt: 333,
            liquidationPrice: null,
            status: 'open',
            openedAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
            fundingCollectedUsdt: 0,
            lastFundingAt: new Date(Date.now() - 60 * 1000),
          },
        ],
      ],
    ]);
    const { svc, futures } = build({ tables });

    await svc.dailyEquityUpdate();
    expect(futures.getFundingRate).not.toHaveBeenCalled();
  });

  it('приближение к цене ликвидации даёт отдельное событие аудита', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [state()]],
      [strategyEquityDaily, []],
      [
        futuresPosition,
        [
          {
            id: 'p1',
            symbol: 'A_USDT',
            side: 'long',
            contracts: 10,
            entryPrice: 100,
            leverage: 3,
            notionalUsdt: 1000,
            marginUsdt: 333,
            // Марк 100, ликвидация 95 → 5% < порога 15%.
            liquidationPrice: 95,
            status: 'open',
            openedAt: new Date(),
            fundingCollectedUsdt: 0,
            lastFundingAt: new Date(),
          },
        ],
      ],
    ]);
    const { svc, auditLog } = build({ tables });

    await svc.dailyEquityUpdate();
    expect(auditLog).toHaveBeenCalledWith(
      'error',
      'liquidation_warning',
      expect.objectContaining({ symbol: 'A_USDT' }),
    );
  });
});

describe('F2 — доводка недособранного портфеля', () => {
  const lastRebalance = (over: Row = {}): Row => ({
    id: 'r1',
    ts: new Date(Date.now() - DAY),
    targetLongs: ['A_USDT', 'B_USDT'],
    targetShorts: ['E_USDT', 'F_USDT'],
    ordersPlaced: [],
    grossExposureUsdt: 1000,
    filterInMarket: true,
    executionMode: 'PAPER',
    ...over,
  });

  it('добирает только отсутствующие ноги последнего ребаланса', async () => {
    const tables = new Map<unknown, Row[]>([
      // Буфер корзин держит то, чем торговали: доводка берёт нотионал ноги
      // оттуда, а не делит гросс поровну — при траншах ноги неравные (HR-M9).
      [
        botState,
        [
          state({
            shadowLongs: ['A_USDT', 'B_USDT'],
            shadowShorts: ['E_USDT', 'F_USDT'],
          }),
        ],
      ],
      [rebalanceLog, [lastRebalance()]],
      [
        futuresPosition,
        [
          {
            id: 'p1',
            symbol: 'A_USDT',
            side: 'long',
            contracts: 2,
            entryPrice: 100,
            leverage: 3,
            notionalUsdt: 200,
            marginUsdt: 66,
            liquidationPrice: null,
            status: 'open',
            openedAt: new Date(),
            fundingCollectedUsdt: 0,
          },
        ],
      ],
    ]);
    const { svc, futures } = build({ tables });

    const plans = await svc.topUpPortfolio();
    const symbols = plans.map((p) => p.symbol).sort();
    expect(symbols).toEqual(['B_USDT', 'E_USDT', 'F_USDT']);
    // Существующую ногу A_USDT не трогаем — иначе каждый день шли бы ордера
    // подравнивания на копейки.
    expect(plans.some((p) => p.symbol === 'A_USDT')).toBe(false);
    expect(futures.submitOrder).toHaveBeenCalledTimes(3);
  });

  it('портфель собран полностью — доводка не шлёт ничего', async () => {
    const positions = ['A_USDT', 'B_USDT', 'E_USDT', 'F_USDT'].map(
      (symbol, i) => ({
        id: `p${i}`,
        symbol,
        side: i < 2 ? 'long' : 'short',
        contracts: 2,
        entryPrice: 100,
        leverage: 3,
        notionalUsdt: 200,
        marginUsdt: 66,
        liquidationPrice: null,
        status: 'open',
        openedAt: new Date(),
        fundingCollectedUsdt: 0,
      }),
    );
    const tables = new Map<unknown, Row[]>([
      [botState, [state()]],
      [rebalanceLog, [lastRebalance()]],
      [futuresPosition, positions],
    ]);
    const { svc, futures } = build({ tables });

    expect(await svc.topUpPortfolio()).toEqual([]);
    expect(futures.submitOrder).not.toHaveBeenCalled();
  });

  it('фильтр в кэше — доводка не открывает позиции', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [state()]],
      [rebalanceLog, [lastRebalance({ filterInMarket: false })]],
      [futuresPosition, []],
    ]);
    const { svc, futures } = build({ tables });

    expect(await svc.topUpPortfolio()).toEqual([]);
    expect(futures.submitOrder).not.toHaveBeenCalled();
  });
});

describe('BT-8 — механика исчезновения символа', () => {
  it('закрытие без марк-цены не пишет фиктивный PnL, а логирует деградацию', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [state()]],
      [rebalanceLog, []],
      [
        futuresPosition,
        [
          {
            id: 'p1',
            symbol: 'GONE_USDT',
            side: 'long',
            contracts: 10,
            entryPrice: 100,
            leverage: 3,
            notionalUsdt: 1000,
            marginUsdt: 333,
            liquidationPrice: null,
            status: 'open',
            openedAt: new Date(),
            fundingCollectedUsdt: 0,
          },
        ],
      ],
    ]);
    // Делистинг: ни klines, ни тикера по символу больше нет.
    const futures = makeFutures({
      getTicker: jest.fn().mockResolvedValue({ ok: false, error: 'not found' }),
      getTickers: jest.fn().mockResolvedValue({ ok: true, tickers: new Map() }),
      getContractDetail: jest
        .fn()
        .mockResolvedValue({ ok: false, error: 'not found' }),
    });
    const { svc, auditLog, updated } = build({ tables, futures });

    await svc.closeAllPositions('delisted');
    expect(auditLog).toHaveBeenCalledWith(
      'error',
      'position_closed_no_price',
      expect.objectContaining({ symbol: 'GONE_USDT' }),
    );
    // Строка закрыта, но realizedPnlUsdt не выдуман из цены 0.
    const close = updated.find((u) => u.values.status === 'closed');
    expect(close).toBeDefined();
    expect(close?.values.realizedPnlUsdt).toBeUndefined();
  });

  it('символ, выпавший из универсума, всё равно закрывается', () => {
    // Позиция есть, в целевом портфеле символа нет → diff строит close-план.
    const { svc } = build();
    const { plans } = svc.diff(
      [
        {
          symbol: 'GONE_USDT',
          side: 'long',
          contracts: 7,
          entryPrice: 100,
          leverage: 3,
          liquidationPrice: null,
          positionId: null,
          realizedPnlUsdt: 0,
        },
      ],
      [],
      new Map(),
      new Map(),
    );
    expect(plans).toEqual([
      { symbol: 'GONE_USDT', side: 'long', action: 'close', contracts: 7 },
    ]);
  });
});

describe('HR-M9 — срок ребаланса совпадает с ротацией буфера корзин', () => {
  const drifts: Record<string, number> = {
    A_USDT: 0.03,
    B_USDT: 0.02,
    C_USDT: 0.01,
    D_USDT: -0.01,
    E_USDT: -0.02,
    F_USDT: -0.03,
  };

  const buildWithBasket = (tranches: number) => {
    const tables = new Map<unknown, Row[]>([
      [
        botState,
        [
          state({
            shadowLongs: ['A_USDT', 'B_USDT'],
            shadowShorts: ['E_USDT', 'F_USDT'],
            shadowBasketAt: new Date(lastCompletedUtcDay()),
          }),
        ],
      ],
      [strategyEquityDaily, []],
      [futuresPosition, []],
      [rebalanceLog, []],
    ]);
    const futures = makeFutures({
      getKlines: jest.fn().mockImplementation((symbol: string) =>
        Promise.resolve({
          ok: true,
          candles: klinesFor(symbol, drifts[symbol] ?? 0),
        }),
      ),
    });
    return build({
      tables,
      futures,
      config: makeConfig({ 'momentum.tranches': tranches }),
    });
  };

  const scheduledAt = (updated: Built['updated']): number => {
    const row = updated.find((u) => u.values.nextRebalanceAt != null);
    expect(row).toBeDefined();
    return (row?.values.nextRebalanceAt as Date).getTime();
  };

  it('при траншах срок — тик, у которого asOf попадает на сетку (баг 2026-09-19)', async () => {
    const { svc, updated } = buildWithBasket(3);

    await svc.executeRebalance();

    // Тик в назначенный день видит asOf = next − 1 сутки; именно этот день
    // обязан быть грид-днём — тогда буфер ротируется и сделка идёт по НОВОЙ
    // корзине. Раньше на сетку попадал сам next: сделка шла на сутки раньше
    // ротации и торговала прежний состав (сетка 14/3 = шаги 5-4-5, два
    // грид-дня подряд невозможны — старая формула тут всегда красная).
    const next = scheduledAt(updated);
    const asOfAtNext = lastCompletedUtcDay(next + 5 * 60 * 1000);
    expect(isTrancheRebalanceDay(asOfAtNext, 14, 3)).toBe(true);
    expect(asOfAtNext).toBeGreaterThan(lastCompletedUtcDay());
    // Ближайший такой день, а не следующий за ним: транш нельзя пропустить.
    expect(asOfAtNext).toBe(nextTrancheDay(lastCompletedUtcDay(), 14, 3));
  });

  it('одна корзина: срок через rebalanceDays от сегодняшней полуночи, как раньше', async () => {
    const { svc, updated } = buildWithBasket(1);

    await svc.executeRebalance();

    expect(scheduledAt(updated)).toBe(utcDayStart(Date.now()) + 14 * DAY);
  });
});

describe('HR-M9 п.6 — пересайз портфеля под новый банк', () => {
  const LEDGER_ID = 'led-1';
  const today = utcDayStart(Date.now());

  /** Одна корзина A,B / E,F: при цене 100 и банке E нога = E/4 контрактов. */
  const basketState = (over: Row = {}): Row =>
    state({
      shadowLongs: ['A_USDT', 'B_USDT'],
      shadowShorts: ['E_USDT', 'F_USDT'],
      shadowBasketAt: new Date(today - DAY),
      nextRebalanceAt: new Date(today + 5 * DAY),
      ...over,
    });

  const openPos = (
    symbol: string,
    side: 'long' | 'short',
    contracts: number,
  ): Row => ({
    id: `p-${symbol}`,
    symbol,
    side,
    contracts,
    entryPrice: 100,
    leverage: 3,
    notionalUsdt: 100 * contracts,
    marginUsdt: (100 * contracts) / 3,
    liquidationPrice: null,
    status: 'open',
    openedAt: new Date(today - DAY),
    fundingCollectedUsdt: 0,
  });

  /** Портфель на 2 контракта в ноге — собран под банк 800. */
  const heldPortfolio = (): Row[] => [
    openPos('A_USDT', 'long', 2),
    openPos('B_USDT', 'long', 2),
    openPos('E_USDT', 'short', 2),
    openPos('F_USDT', 'short', 2),
  ];

  it('пополнение: доливает каждую ногу до размера под новый банк, не ранжируя заново', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [basketState()]],
      [futuresPosition, heldPortfolio()],
      [strategyEquityDaily, []],
    ]);
    const { svc, futures, inserted, updated } = build({
      tables,
      expectedUsdt: 2000,
    });

    const out = await svc.resizeToEquity(LEDGER_ID);

    expect(out.executed).toBe(true);
    // 2000 / 4 ноги = 500 USDT = 5 контрактов; держим 2 → долить 3 в ту же сторону.
    expect(out.plans).toHaveLength(4);
    for (const plan of out.plans) {
      expect(plan.action).toBe('open');
      expect(plan.contracts).toBe(3);
    }
    expect(out.plans.find((p) => p.symbol === 'E_USDT')?.side).toBe('short');
    expect(futures.submitOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        clientOrderId: `rebal:resize:${LEDGER_ID}:A_USDT:open:long`,
      }),
    );
    // Это не ребаланс: ранг не считается, точка кривой и буфер корзин не трогаются.
    expect(futures.getKlines).not.toHaveBeenCalled();
    expect(inserted.some((i) => i.table === strategyEquityDaily)).toBe(false);
    expect(updated.some((u) => u.table === botState)).toBe(false);
  });

  it('вывод: закрывает часть каждой ноги, сторону не меняет', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [basketState()]],
      [futuresPosition, heldPortfolio()],
      [strategyEquityDaily, []],
    ]);
    const { svc } = build({ tables, expectedUsdt: 400 });

    const out = await svc.resizeToEquity(LEDGER_ID);

    // 400 / 4 = 100 USDT = 1 контракт; держим 2 → закрыть 1.
    expect(out.plans).toHaveLength(4);
    for (const plan of out.plans) {
      expect(plan.action).toBe('close');
      expect(plan.contracts).toBe(1);
    }
    expect(out.plans.find((p) => p.symbol === 'A_USDT')?.side).toBe('long');
  });

  it('фильтр в кэше — ни одного ордера, причина in_cash', async () => {
    const falling = [1.2, 1.1, 1.0].map((strategyIndex, i) => ({
      id: `e${i}`,
      date: new Date(today - (4 - i) * DAY),
      equityUsdt: 1000,
      strategyIndex,
      twrIndex: 1,
      netContributedUsdt: 1000,
    }));
    const tables = new Map<unknown, Row[]>([
      [botState, [basketState({ filterInMarket: false })]],
      [futuresPosition, []],
      [strategyEquityDaily, falling],
    ]);
    const { svc, futures, auditLog } = build({ tables, expectedUsdt: 2000 });

    const out = await svc.resizeToEquity(LEDGER_ID);

    expect(out).toMatchObject({ executed: false, reason: 'in_cash' });
    expect(futures.submitOrder).not.toHaveBeenCalled();
    expect(auditLog).toHaveBeenCalledWith(
      'info',
      'resize_skipped',
      expect.objectContaining({ reason: 'in_cash', ledgerEntryId: LEDGER_ID }),
    );
  });

  it('нет цены по одной ноге — ни одного ордера, а не пересайз половины портфеля', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [basketState()]],
      [futuresPosition, heldPortfolio()],
      [strategyEquityDaily, []],
    ]);
    const futures = makeFutures({
      getTickers: jest.fn((symbols: string[]) =>
        Promise.resolve({
          ok: true,
          tickers: new Map(
            symbols
              .filter((s) => s !== 'F_USDT')
              .map((s) => [s, { symbol: s, lastPrice: 100, fairPrice: 100 }]),
          ),
        }),
      ),
    });
    const { svc, auditLog } = build({ tables, futures, expectedUsdt: 2000 });

    const out = await svc.resizeToEquity(LEDGER_ID);

    expect(out).toMatchObject({ executed: false, reason: 'prices_incomplete' });
    expect(futures.submitOrder).not.toHaveBeenCalled();
    expect(auditLog).toHaveBeenCalledWith(
      'warn',
      'prices_incomplete',
      expect.objectContaining({ stage: 'resize', missing: ['F_USDT'] }),
    );
  });

  it('эквити недоступна (HR-M8) — ни одного ордера', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [basketState()]],
      [futuresPosition, heldPortfolio()],
      [strategyEquityDaily, []],
    ]);
    const { svc, futures } = build({ tables, expectedUsdt: null });

    const out = await svc.resizeToEquity(LEDGER_ID);

    expect(out).toMatchObject({
      executed: false,
      reason: 'equity_unavailable',
    });
    expect(futures.submitOrder).not.toHaveBeenCalled();
  });
});

describe('HR-M12 — crash-фильтр решает по кривой КАЖДОГО лейна', () => {
  const today = utcDayStart(Date.now());

  /** Два лейна: 0 = A/F, 1 = B/E. Растущий A и падающий F двигают лейн 0 вверх. */
  const twoLaneState = (over: Row = {}): Row =>
    state({
      baskets: [
        {
          longs: ['A_USDT'],
          shorts: ['F_USDT'],
          atMs: today - 2 * DAY,
          lane: 0,
        },
        { longs: ['B_USDT'], shorts: ['E_USDT'], atMs: today - DAY, lane: 1 },
      ],
      laneFilterInMarket: [true, true],
      nextRebalanceAt: new Date(today + 5 * DAY),
      ...over,
    });

  /** Точки кривой за три дня: общая и по лейнам. */
  const curve = (
    strategyIndex: number[],
    laneIndexes?: Array<(number | null)[]>,
  ): Row[] =>
    strategyIndex.map((idx, i) => ({
      id: `e${i}`,
      date: new Date(today - (4 - i) * DAY),
      equityUsdt: 1000,
      strategyIndex: idx,
      laneIndexes: laneIndexes?.[i] ?? null,
      twrIndex: 1,
      netContributedUsdt: 1000,
    }));

  const openPos = (symbol: string, side: 'long' | 'short'): Row => ({
    id: `p-${symbol}`,
    symbol,
    side,
    contracts: 2,
    entryPrice: 100,
    leverage: 3,
    notionalUsdt: 200,
    marginUsdt: 200 / 3,
    liquidationPrice: null,
    status: 'open',
    openedAt: new Date(today - DAY),
    fundingCollectedUsdt: 0,
  });
  const heldPortfolio = (): Row[] => [
    openPos('A_USDT', 'long'),
    openPos('F_USDT', 'short'),
    openPos('B_USDT', 'long'),
    openPos('E_USDT', 'short'),
  ];

  /** Свечи по дрейфам символов; символы вне карты стоят на месте. */
  const futuresWithDrifts = (drifts: Record<string, number>): FuturesStub =>
    makeFutures({
      getKlines: jest.fn().mockImplementation((symbol: string) =>
        Promise.resolve({
          ok: true,
          candles: klinesFor(symbol, drifts[symbol] ?? 0),
        }),
      ),
    });

  const FALLING = [1.2, 1.1, 1.0];
  const RISING = [0.95, 0.97, 1.05];
  const config = () => makeConfig({ 'momentum.tranches': 2 });

  it('флип ОДНОГО лейна не закрывает портфель, а пересайзит его тем же тиком (HR-4)', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [twoLaneState()]],
      [
        strategyEquityDaily,
        curve(
          [1.05, 1.03, 1.02],
          FALLING.map((f, i) => [f, RISING[i]]),
        ),
      ],
      [futuresPosition, heldPortfolio()],
    ]);
    // Лейн 0 (A/F) падает дальше, лейн 1 (B/E) растёт.
    const futures = futuresWithDrifts({
      A_USDT: -0.02,
      F_USDT: 0.02,
      B_USDT: 0.01,
      E_USDT: -0.01,
    });
    const { svc, auditLog } = build({ tables, futures, config: config() });

    const out = await svc.dailyEquityUpdate();

    expect(out.laneExposure).toEqual([0, 1]);
    expect(out.inMarket).toBe(true);
    expect(out.flippedToCash).toBe(false);
    expect(auditLog).toHaveBeenCalledWith(
      'warn',
      'crash_filter_flip',
      expect.objectContaining({ to: 'cash', lane: 0, lanesInMarket: 1 }),
    );
    expect(auditLog).not.toHaveBeenCalledWith(
      'warn',
      'crash_filter_flip',
      expect.objectContaining({ lane: 1 }),
    );
    // Ноги ушедшего лейна закрываются, ноги живого — остаются.
    const closed = futures.submitOrder.mock.calls
      .map((c: [{ clientOrderId: string }]) => c[0].clientOrderId)
      .filter((id: string) => id.includes(':close:'));
    expect(closed).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^rebal:flip:\d{4}-\d{2}-\d{2}:0:A_USDT:close:/),
        expect.stringMatching(/^rebal:flip:\d{4}-\d{2}-\d{2}:0:F_USDT:close:/),
      ]),
    );
    expect(closed.some((id: string) => /B_USDT|E_USDT/.test(id))).toBe(false);
    expect(auditLog).toHaveBeenCalledWith(
      'warn',
      'portfolio_resized',
      expect.objectContaining({
        resizeReason: 'crash_filter_flip',
        lanes: [0],
      }),
    );
    expect(auditLog).not.toHaveBeenCalledWith(
      'warn',
      'lane_curves_unavailable',
      expect.anything(),
    );
  });

  it('флип ВСЕХ лейнов закрывает позиции целиком', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [twoLaneState()]],
      [
        strategyEquityDaily,
        curve(
          FALLING,
          FALLING.map((f) => [f, f]),
        ),
      ],
      [futuresPosition, heldPortfolio()],
    ]);
    const futures = futuresWithDrifts({
      A_USDT: -0.02,
      F_USDT: 0.02,
      B_USDT: -0.02,
      E_USDT: 0.02,
    });
    const { svc, auditLog } = build({ tables, futures, config: config() });

    const out = await svc.dailyEquityUpdate();

    expect(out.laneExposure).toEqual([0, 0]);
    expect(out.inMarket).toBe(false);
    expect(out.flippedToCash).toBe(true);
    for (const lane of [0, 1]) {
      expect(auditLog).toHaveBeenCalledWith(
        'warn',
        'crash_filter_flip',
        expect.objectContaining({ to: 'cash', lane, lanesInMarket: 0 }),
      );
    }
    expect(auditLog).not.toHaveBeenCalledWith(
      'warn',
      'portfolio_resized',
      expect.anything(),
    );
    const closed = futures.submitOrder.mock.calls
      .map((c: [{ symbol: string; clientOrderId: string }]) => c[0])
      .filter((o: { clientOrderId: string }) =>
        o.clientOrderId.includes(':close:'),
      )
      .map((o: { symbol: string }) => o.symbol)
      .sort();
    expect(closed).toEqual(['A_USDT', 'B_USDT', 'E_USDT', 'F_USDT']);
  });

  it('нет цен по ноге одного лейна → его точка null, соседний лейн считается (HR-M8)', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [twoLaneState()]],
      [
        strategyEquityDaily,
        curve(
          RISING,
          RISING.map((r) => [r, r]),
        ),
      ],
      [futuresPosition, []],
    ]);
    const futures = makeFutures({
      getKlines: jest
        .fn()
        .mockImplementation((symbol: string) =>
          Promise.resolve(
            symbol === 'E_USDT'
              ? { ok: false, error: 'code 510' }
              : { ok: true, candles: klinesFor(symbol, 0.01) },
          ),
        ),
    });
    const { svc, auditLog, inserted } = build({
      tables,
      futures,
      config: config(),
    });

    await svc.dailyEquityUpdate();

    const point = inserted.find((i) => i.table === strategyEquityDaily);
    expect(point).toBeDefined();
    const laneIndexes = point?.values.laneIndexes as (number | null)[];
    expect(typeof laneIndexes[0]).toBe('number');
    expect(laneIndexes[1]).toBeNull();
    expect(auditLog).toHaveBeenCalledWith(
      'warn',
      'shadow_return_unavailable',
      expect.objectContaining({ lane: 1 }),
    );
  }, 20_000);

  it('лейн-кривых нет → решает общая кривая и пишется lane_curves_unavailable', async () => {
    const tables = new Map<unknown, Row[]>([
      [botState, [twoLaneState()]],
      // Точки без laneIndexes — база младше перехода, бэкфилл не прошёл.
      [strategyEquityDaily, curve(FALLING)],
      [futuresPosition, heldPortfolio()],
    ]);
    const futures = futuresWithDrifts({
      A_USDT: -0.02,
      F_USDT: 0.02,
      B_USDT: 0.01,
      E_USDT: -0.01,
    });
    const { svc, auditLog } = build({ tables, futures, config: config() });

    const out = await svc.dailyEquityUpdate();

    // Прежнее поведение: падающая общая кривая уводит в кэш ВСЕ лейны —
    // даже лейн 1, который по своей (ещё не набранной) кривой растёт.
    expect(out.laneExposure).toEqual([0, 0]);
    expect(out.flippedToCash).toBe(true);
    expect(auditLog).toHaveBeenCalledWith(
      'warn',
      'lane_curves_unavailable',
      // Три точки в БД плюс сегодняшняя — окно SMA(3) у общей кривой набрано.
      expect.objectContaining({ tranches: 2, blendedPoints: 4 }),
    );
  });

  it('MOM_TRANCHES=1 с лейн-кривой: прежнее решение без деградации (HR-M9 п.4)', async () => {
    const tables = new Map<unknown, Row[]>([
      [
        botState,
        [
          state({
            baskets: [
              {
                longs: ['A_USDT'],
                shorts: ['F_USDT'],
                atMs: today - DAY,
                lane: 0,
              },
            ],
            laneFilterInMarket: [true],
          }),
        ],
      ],
      [
        strategyEquityDaily,
        curve(
          FALLING,
          FALLING.map((f) => [f]),
        ),
      ],
      [futuresPosition, []],
    ]);
    const futures = futuresWithDrifts({ A_USDT: -0.02, F_USDT: 0.02 });
    const { svc, auditLog } = build({
      tables,
      futures,
      config: makeConfig({ 'momentum.tranches': 1 }),
    });

    const out = await svc.dailyEquityUpdate();

    expect(out.laneExposure).toEqual([0]);
    expect(out.inMarket).toBe(false);
    expect(out.flippedToCash).toBe(true);
    expect(auditLog).not.toHaveBeenCalledWith(
      'warn',
      'lane_curves_unavailable',
      expect.anything(),
    );
  });

  it('на прогреве буфера долг лейна списывается один раз, а не за каждый день ребаланса', async () => {
    // Вчера завели корзину лейна 0 и отложили её комиссию; сегодня буфер всё
    // ещё не полон (1 из 3), тик снова идёт в ветку ребаланса и заводит лейн 1.
    // Долг лейна 0 уже вычтен из его сегодняшнего ретёрна — в сохранённом
    // векторе он обязан обнулиться, иначе завтра лейн заплатит ту же комиссию
    // второй раз (найдено бэкфиллом шага 8: реплей не сходился с прод-кривой).
    const laneFee = 2 * (0.06 / 100);
    const tables = new Map<unknown, Row[]>([
      [
        botState,
        [
          state({
            baskets: [
              {
                longs: ['A_USDT'],
                shorts: ['F_USDT'],
                atMs: today - 2 * DAY,
                lane: 0,
              },
            ],
            laneFilterInMarket: [true, true, true],
            lanePendingCost: [laneFee, 0, 0],
            shadowPendingCost: laneFee / 3,
          }),
        ],
      ],
      [
        strategyEquityDaily,
        curve(
          RISING,
          RISING.map((r) => [r, null, null]),
        ),
      ],
      [futuresPosition, []],
    ]);
    const futures = futuresWithDrifts({
      A_USDT: 0.02,
      F_USDT: -0.02,
      B_USDT: 0.01,
      E_USDT: -0.01,
    });
    const { svc } = build({
      tables,
      futures,
      config: makeConfig({ 'momentum.tranches': 3 }),
    });

    await svc.dailyEquityUpdate();

    const saved = tables.get(botState)?.[0];
    expect(saved?.baskets).toHaveLength(2);
    const lanePending = saved?.lanePendingCost as number[];
    // Лейн 0 — погашен; новый лейн 1 — полная ставка смены корзины (2 из 2 ног).
    expect(lanePending[0]).toBe(0);
    expect(lanePending[1]).toBeCloseTo(laneFee, 12);
    expect(lanePending[2]).toBe(0);
  });
});
