import {
  CapitalEntry,
  capitalPnl,
  classifyCapitalDeclaration,
  expectedEquityUsdt,
  parseBankAmount,
  summarizeCapitalLedger,
} from './capital-ledger.util';

const at = (iso: string) => new Date(iso);

describe('summarizeCapitalLedger', () => {
  it('пустой журнал — нулевой банк', () => {
    const s = summarizeCapitalLedger([]);
    expect(s.firstBankUsdt).toBe(0);
    expect(s.netContributedUsdt).toBe(0);
    expect(s.firstEntryAt).toBeNull();
  });

  it('пополнение увеличивает вложенный капитал, но не трогает первый банк', () => {
    const entries: CapitalEntry[] = [
      { kind: 'initial', amountUsdt: 100, createdAt: at('2026-01-01') },
      { kind: 'deposit', amountUsdt: 50, createdAt: at('2026-02-01') },
    ];
    const s = summarizeCapitalLedger(entries);
    expect(s.firstBankUsdt).toBe(100);
    expect(s.netContributedUsdt).toBe(150);
    expect(s.firstEntryAt).toEqual(at('2026-01-01'));
  });

  it('вывод уменьшает вложенный капитал, sync — нет', () => {
    const s = summarizeCapitalLedger([
      { kind: 'initial', amountUsdt: 100, createdAt: at('2026-01-01') },
      { kind: 'withdrawal', amountUsdt: 30, createdAt: at('2026-02-01') },
      { kind: 'sync', amountUsdt: 0, createdAt: at('2026-03-01') },
    ]);
    expect(s.netContributedUsdt).toBe(70);
    expect(s.withdrawalsUsdt).toBe(30);
    expect(s.entryCount).toBe(3);
  });
});

describe('classifyCapitalDeclaration', () => {
  const base = { tolerancePercent: 1, minToleranceUsdt: 1 };

  it('пустой журнал — первая запись банка', () => {
    const c = classifyCapitalDeclaration({
      ...base,
      declaredUsdt: 500,
      expectedUsdt: 0,
      hasPriorEntries: false,
    });
    expect(c.kind).toBe('initial');
    expect(c.amountUsdt).toBe(500);
  });

  it('сумма больше ожидаемой — пополнение на разницу, а не прибыль', () => {
    // Вложено 100, бот заработал 10 → ожидаем 110. Пользователь ввёл 300.
    const c = classifyCapitalDeclaration({
      ...base,
      declaredUsdt: 300,
      expectedUsdt: 110,
      hasPriorEntries: true,
    });
    expect(c.kind).toBe('deposit');
    expect(c.amountUsdt).toBe(190);
  });

  it('сумма меньше ожидаемой — вывод средств', () => {
    const c = classifyCapitalDeclaration({
      ...base,
      declaredUsdt: 60,
      expectedUsdt: 110,
      hasPriorEntries: true,
    });
    expect(c.kind).toBe('withdrawal');
    expect(c.amountUsdt).toBe(50);
  });

  it('мелкое расхождение — шум торговли, капитал не двигаем', () => {
    const c = classifyCapitalDeclaration({
      ...base,
      declaredUsdt: 110.4,
      expectedUsdt: 110,
      hasPriorEntries: true,
    });
    expect(c.kind).toBe('sync');
    expect(c.amountUsdt).toBe(0);
    expect(c.withinTolerance).toBe(true);
  });

  it('на большом банке допуск считается в процентах', () => {
    // 1% от 10 000 = 100 → расхождение 80 ещё шум.
    const c = classifyCapitalDeclaration({
      ...base,
      declaredUsdt: 10_080,
      expectedUsdt: 10_000,
      hasPriorEntries: true,
    });
    expect(c.kind).toBe('sync');
  });
});

describe('expectedEquityUsdt', () => {
  it('вложено + реализованный + нереализованный PnL', () => {
    expect(
      expectedEquityUsdt({
        netContributedUsdt: 100,
        realizedPnlUsdt: 12.5,
        unrealizedPnlUsdt: -2.5,
      }),
    ).toBe(110);
  });
});

describe('capitalPnl', () => {
  it('прибыль считается от вложенного капитала', () => {
    const r = capitalPnl({ equityUsdt: 165, netContributedUsdt: 150 });
    expect(r.pnlUsdt).toBe(15);
    expect(r.pnlPercent).toBeCloseTo(10, 6);
  });

  it('после пополнения процент не раздувается', () => {
    // Было 100 → заработали 10 (10%). Долили 50: банк 150, эквити 160.
    const r = capitalPnl({ equityUsdt: 160, netContributedUsdt: 150 });
    expect(r.pnlUsdt).toBe(10);
    expect(r.pnlPercent).toBeCloseTo(6.6667, 3);
  });

  it('нулевой банк — процента нет', () => {
    expect(
      capitalPnl({ equityUsdt: 10, netContributedUsdt: 0 }).pnlPercent,
    ).toBeNull();
  });
});

describe('parseBankAmount', () => {
  it.each([
    ['1000', 1000],
    ['1 234,56', 1234.56],
    ['1234.56 USDT', 1234.56],
    ['$500', 500],
  ])('парсит %s', (raw, expected) => {
    expect(parseBankAmount(raw)).toBe(expected);
  });

  it.each(['', 'abc', '-100', '0', '1,2,3'])('отвергает %s', (raw) => {
    expect(parseBankAmount(raw)).toBeNull();
  });
});
