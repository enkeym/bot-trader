import 'reflect-metadata';
import type { ConfigService } from '@nestjs/config';
import { CapitalService } from './capital.service';
import type { AuditService } from '../audit/audit.service';
import type { DrizzleService } from '../drizzle/drizzle.service';
import type { MexcFuturesService } from '../mexc/mexc-futures.service';
import {
  capitalLedger,
  futuresPosition,
  strategyEquityDaily,
} from '../drizzle/schema';

/**
 * Два блока:
 * - HR-M7 — LIVE-ловушка позднего `/bank`: перевод пришёл на биржу ДО дневного
 *   тика, а в ledger записан ПОСЛЕ. Точка кривой уже содержит деньги при
 *   `flow = 0`, и без правки TWR получает фальшивый скачок, который следующий
 *   тик превращает в фальшивую просадку и ложный circuit breaker.
 * - HR-M8 — нереализованный PnL без цены по ноге — это null, а не «ноль»: в
 *   PAPER он кормит точку эквити, TWR и circuit breaker.
 */

interface Row {
  [key: string]: unknown;
}

const DAY = 24 * 60 * 60 * 1000;
const day = (n: number) => new Date(Date.UTC(2026, 8, 1) + n * DAY);

/** In-memory drizzle: только то, что трогает CapitalService.recordEntry. */
function makeDrizzle(tables: Map<unknown, Row[]>) {
  const updated: Array<{ table: unknown; values: Row }> = [];

  const builder = () => {
    let table: unknown = null;
    let limit: number | null = null;
    const b = {
      from(t: unknown) {
        table = t;
        return b;
      },
      where: () => b,
      orderBy: () => b,
      limit(n: number) {
        limit = n;
        return b;
      },
      rows(): Row[] {
        // Копии, как у настоящей БД: результат select не должен меняться
        // задним числом из-за последующего update.
        const all = (tables.get(table) ?? []).map((r) => ({ ...r }));
        // Кривую сервис читает по убыванию даты — «последняя точка» должна быть первой.
        all.sort((x, y) => Number(y.date ?? 0) - Number(x.date ?? 0));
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
        const rows = tables.get(table) ?? [];
        rows.push(values);
        tables.set(table, rows);
        return Promise.resolve();
      },
    }),
    update: (table: unknown) => ({
      set(values: Row) {
        return {
          where() {
            updated.push({ table, values });
            const rows = tables.get(table) ?? [];
            // Единственный update сервиса — последняя точка кривой.
            const last = [...rows].sort(
              (x, y) => Number(y.date ?? 0) - Number(x.date ?? 0),
            )[0];
            if (last) Object.assign(last, values);
            return Promise.resolve();
          },
        };
      },
    }),
  };
  return { drizzle: { db } as unknown as DrizzleService, updated };
}

function makeService(
  tables: Map<unknown, Row[]>,
  futuresOver: Record<string, jest.Mock> = {},
) {
  const { drizzle, updated } = makeDrizzle(tables);
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const config = { get: () => undefined } as unknown as ConfigService;
  const futures = {
    getAssets: jest.fn().mockResolvedValue({ ok: false, error: 'no keys' }),
    getTickers: jest.fn().mockResolvedValue({ ok: true, tickers: new Map() }),
    ...futuresOver,
  };
  const service = new CapitalService(
    config,
    drizzle,
    futures as unknown as MexcFuturesService,
    audit as unknown as AuditService,
  );
  return { service, audit, updated, futures };
}

function openPosition(p: {
  symbol: string;
  side: 'long' | 'short';
  entryPrice: number;
  notionalUsdt: number;
}): Row {
  return { ...p, status: 'open', realizedPnlUsdt: 0 };
}

function tickers(prices: Record<string, number>) {
  return {
    ok: true,
    tickers: new Map(
      Object.entries(prices).map(([symbol, price]) => [
        symbol,
        { symbol, lastPrice: price, fairPrice: price },
      ]),
    ),
  };
}

function ledgerInitial(amountUsdt: number): Row {
  return {
    id: 'l0',
    kind: 'initial',
    amountUsdt: amountUsdt.toFixed(8),
    createdAt: day(0),
  };
}

function point(p: {
  n: number;
  equityUsdt: number;
  netContributedUsdt: number;
  twrIndex: number;
}): Row {
  return {
    id: `p${p.n}`,
    date: day(p.n),
    equityUsdt: p.equityUsdt,
    netContributedUsdt: p.netContributedUsdt,
    twrIndex: p.twrIndex,
  };
}

describe('CapitalService.recordEntry — результат записи', () => {
  it('возвращает id вставленной строки ledger — ключ идемпотентности пересайза', async () => {
    const tables = new Map<unknown, Row[]>([[capitalLedger, []]]);
    const { service } = makeService(tables);

    const out = await service.recordEntry({
      kind: 'initial',
      amountUsdt: 1000,
      declaredUsdt: 1000,
      exchangeEquityUsdt: null,
    });

    const rows = tables.get(capitalLedger) ?? [];
    expect(rows).toHaveLength(1);
    expect(out.entryId).toBe(rows[0].id);
    expect(out.summary.netContributedUsdt).toBe(1000);
  });
});

describe('CapitalService.recordEntry — поздний /bank после тика (HR-M7)', () => {
  it('точка уже с деньгами → поток относится к ней, TWR очищается от скачка', async () => {
    // Банк 1500, точка 1: 1500 (индекс 0.9). Перевод 1500 пришёл до тика,
    // точка 2 снята с 3000 при flow = 0 → фальшивый индекс 1.8.
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
      [
        strategyEquityDaily,
        [
          point({
            n: 1,
            equityUsdt: 1500,
            netContributedUsdt: 1500,
            twrIndex: 0.9,
          }),
          point({
            n: 2,
            equityUsdt: 3000,
            netContributedUsdt: 1500,
            twrIndex: 1.8,
          }),
        ],
      ],
    ]);
    const { service, audit, updated } = makeService(tables);

    await service.recordEntry({
      kind: 'deposit',
      amountUsdt: 1500,
      declaredUsdt: 2990,
      exchangeEquityUsdt: 2990,
    });

    const last = tables.get(strategyEquityDaily)!.find((r) => r.id === 'p2')!;
    expect(updated).toHaveLength(1);
    expect(last.netContributedUsdt).toBe(3000);
    // Торговли между точками не было: (3000 − 1500) / 1500 − 1 = 0.
    expect(last.twrIndex).toBeCloseTo(0.9, 9);
    expect(audit.log).toHaveBeenCalledWith(
      'warn',
      'twr_flow_reattributed',
      expect.objectContaining({ flowUsdt: 1500, twrIndexBefore: 1.8 }),
    );
  });

  it('обычный порядок (/bank до тика): точка без денег → кривую не трогаем', async () => {
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
      [
        strategyEquityDaily,
        [
          point({
            n: 1,
            equityUsdt: 1500,
            netContributedUsdt: 1500,
            twrIndex: 0.9,
          }),
          point({
            n: 2,
            equityUsdt: 1490,
            netContributedUsdt: 1500,
            twrIndex: 0.894,
          }),
        ],
      ],
    ]);
    const { service, audit, updated } = makeService(tables);

    await service.recordEntry({
      kind: 'deposit',
      amountUsdt: 1500,
      declaredUsdt: 2990,
      exchangeEquityUsdt: 2990,
    });

    expect(updated).toHaveLength(0);
    expect(audit.log).not.toHaveBeenCalledWith(
      'warn',
      'twr_flow_reattributed',
      expect.anything(),
    );
  });

  it('вывод, снятый тиком до записи: фальшивая просадка убирается', async () => {
    // 3000 → вывели 1500 до тика; точка 2 снята с 1500 при flow = 0 → индекс 0.5.
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(3000)]],
      [
        strategyEquityDaily,
        [
          point({
            n: 1,
            equityUsdt: 3000,
            netContributedUsdt: 3000,
            twrIndex: 1,
          }),
          point({
            n: 2,
            equityUsdt: 1500,
            netContributedUsdt: 3000,
            twrIndex: 0.5,
          }),
        ],
      ],
    ]);
    const { service } = makeService(tables);

    await service.recordEntry({
      kind: 'withdrawal',
      amountUsdt: 1500,
      declaredUsdt: 1510,
      exchangeEquityUsdt: 1510,
    });

    const last = tables.get(strategyEquityDaily)!.find((r) => r.id === 'p2')!;
    expect(last.netContributedUsdt).toBe(1500);
    expect(last.twrIndex).toBeCloseTo(1, 9);
  });

  it('PAPER без биржевой эквити: ловушки нет, кривую не трогаем', async () => {
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
      [
        strategyEquityDaily,
        [
          point({
            n: 1,
            equityUsdt: 1500,
            netContributedUsdt: 1500,
            twrIndex: 0.9,
          }),
          point({
            n: 2,
            equityUsdt: 3000,
            netContributedUsdt: 1500,
            twrIndex: 1.8,
          }),
        ],
      ],
    ]);
    const { service, updated } = makeService(tables);

    await service.recordEntry({
      kind: 'deposit',
      amountUsdt: 1500,
      declaredUsdt: 3000,
      exchangeEquityUsdt: null,
    });

    expect(updated).toHaveLength(0);
  });

  it('последняя точка уже учла другой поток → её TWR не наш, не трогаем', async () => {
    // netContributedUsdt точки (2000) ≠ банку до этой записи (1500).
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
      [
        strategyEquityDaily,
        [
          point({
            n: 1,
            equityUsdt: 1500,
            netContributedUsdt: 1500,
            twrIndex: 0.9,
          }),
          point({
            n: 2,
            equityUsdt: 3000,
            netContributedUsdt: 2000,
            twrIndex: 1.2,
          }),
        ],
      ],
    ]);
    const { service, updated } = makeService(tables);

    await service.recordEntry({
      kind: 'deposit',
      amountUsdt: 1500,
      declaredUsdt: 2990,
      exchangeEquityUsdt: 2990,
    });

    expect(updated).toHaveLength(0);
  });

  it('единственная точка кривой — править нечего', async () => {
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
      [
        strategyEquityDaily,
        [
          point({
            n: 1,
            equityUsdt: 3000,
            netContributedUsdt: 1500,
            twrIndex: 1,
          }),
        ],
      ],
    ]);
    const { service, updated } = makeService(tables);

    await service.recordEntry({
      kind: 'deposit',
      amountUsdt: 1500,
      declaredUsdt: 2990,
      exchangeEquityUsdt: 2990,
    });

    expect(updated).toHaveLength(0);
  });
});

describe('CapitalService.getSnapshot — нереализованный PnL без цены = null (HR-M8)', () => {
  const positions = () => [
    openPosition({
      symbol: 'A_USDT',
      side: 'long',
      entryPrice: 100,
      notionalUsdt: 500,
    }),
    openPosition({
      symbol: 'B_USDT',
      side: 'short',
      entryPrice: 10,
      notionalUsdt: 500,
    }),
  ];

  it('цены по всем ногам одним пакетным запросом → сумма и ожидаемый банк', async () => {
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
      [futuresPosition, positions()],
    ]);
    const { service, futures, audit } = makeService(tables, {
      getTickers: jest
        .fn()
        .mockResolvedValue(tickers({ A_USDT: 110, B_USDT: 9 })),
    });

    const snap = await service.getSnapshot();

    // Лонг +10% на 500 = +50, шорт −10% на 500 = +50.
    expect(snap.unrealizedPnlUsdt).toBeCloseTo(100, 8);
    expect(snap.expectedUsdt).toBeCloseTo(1600, 8);
    expect(futures.getTickers).toHaveBeenCalledTimes(1);
    expect(futures.getTickers).toHaveBeenCalledWith(['A_USDT', 'B_USDT']);
    expect(audit.log).not.toHaveBeenCalledWith(
      'warn',
      'prices_incomplete',
      expect.anything(),
    );
  });

  it('пакетный запрос отказал → null и prices_incomplete, а не «ноль»', async () => {
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
      [futuresPosition, positions()],
    ]);
    const { service, audit } = makeService(tables, {
      getTickers: jest.fn().mockResolvedValue({ ok: false, error: 'code 510' }),
    });

    const snap = await service.getSnapshot();

    expect(snap.unrealizedPnlUsdt).toBeNull();
    expect(snap.expectedUsdt).toBeNull();
    expect(audit.log).toHaveBeenCalledWith(
      'warn',
      'prices_incomplete',
      expect.objectContaining({ stage: 'unrealized_pnl', error: 'code 510' }),
    );
  });

  it('нет цены по одной ноге → null целиком, частичная сумма не считается', async () => {
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
      [futuresPosition, positions()],
    ]);
    const { service, audit } = makeService(tables, {
      getTickers: jest.fn().mockResolvedValue(tickers({ A_USDT: 110 })),
    });

    const snap = await service.getSnapshot();

    expect(snap.unrealizedPnlUsdt).toBeNull();
    expect(snap.expectedUsdt).toBeNull();
    expect(audit.log).toHaveBeenCalledWith(
      'warn',
      'prices_incomplete',
      expect.objectContaining({
        stage: 'unrealized_pnl',
        missing: ['B_USDT'],
      }),
    );
  });

  it('открытых позиций нет → 0 без похода в биржу', async () => {
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
    ]);
    const { service, futures } = makeService(tables);

    const snap = await service.getSnapshot();

    expect(snap.unrealizedPnlUsdt).toBe(0);
    expect(snap.expectedUsdt).toBe(1500);
    expect(futures.getTickers).not.toHaveBeenCalled();
  });

  it('previewDeclaration без ожидаемого банка не классифицирует сумму', async () => {
    const tables = new Map<unknown, Row[]>([
      [capitalLedger, [ledgerInitial(1500)]],
      [futuresPosition, positions()],
    ]);
    const { service } = makeService(tables, {
      getTickers: jest.fn().mockResolvedValue({ ok: false, error: 'code 510' }),
    });

    const preview = await service.previewDeclaration(3000);

    expect(preview.classification).toBeNull();
    expect(preview.expectedUsdt).toBeNull();
  });

  it('первая запись банка классифицируется и без цен', async () => {
    const tables = new Map<unknown, Row[]>([[futuresPosition, positions()]]);
    const { service } = makeService(tables, {
      getTickers: jest.fn().mockResolvedValue({ ok: false, error: 'code 510' }),
    });

    const preview = await service.previewDeclaration(1500);

    expect(preview.classification?.kind).toBe('initial');
  });
});
