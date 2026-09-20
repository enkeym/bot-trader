import 'reflect-metadata';
import type { ConfigService } from '@nestjs/config';
import { CapitalService } from './capital.service';
import type { AuditService } from '../audit/audit.service';
import type { DrizzleService } from '../drizzle/drizzle.service';
import type { MexcFuturesService } from '../mexc/mexc-futures.service';
import { capitalLedger, strategyEquityDaily } from '../drizzle/schema';

/**
 * LIVE-ловушка позднего `/bank` (HR-M7): перевод пришёл на биржу ДО дневного
 * тика, а в ledger записан ПОСЛЕ. Точка кривой уже содержит деньги при
 * `flow = 0`, и без правки TWR получает фальшивый скачок, который следующий
 * тик превращает в фальшивую просадку и ложный circuit breaker.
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

function makeService(tables: Map<unknown, Row[]>) {
  const { drizzle, updated } = makeDrizzle(tables);
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const config = { get: () => undefined } as unknown as ConfigService;
  const futures = {} as unknown as MexcFuturesService;
  const service = new CapitalService(
    config,
    drizzle,
    futures,
    audit as unknown as AuditService,
  );
  return { service, audit, updated };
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
