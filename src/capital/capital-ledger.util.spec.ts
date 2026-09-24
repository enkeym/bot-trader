import {
  CapitalEntry,
  capitalPnl,
  classifyCapitalDeclaration,
  expectedEquityUsdt,
  parseBankAmount,
  pointAlreadyIncludesFlow,
  signedFlowUsdt,
  summarizeCapitalLedger,
  twrStep,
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
      {
        kind: 'initial',
        amountUsdt: 100,
        declaredEquityUsdt: 100,
        createdAt: at('2026-01-01'),
      },
      {
        kind: 'deposit',
        amountUsdt: 50,
        declaredEquityUsdt: 150,
        createdAt: at('2026-02-01'),
      },
    ];
    const s = summarizeCapitalLedger(entries);
    expect(s.firstBankUsdt).toBe(100);
    expect(s.netContributedUsdt).toBe(150);
    expect(s.firstEntryAt).toEqual(at('2026-01-01'));
  });

  it('вывод уменьшает вложенный капитал, sync — нет', () => {
    const s = summarizeCapitalLedger([
      {
        kind: 'initial',
        amountUsdt: 100,
        declaredEquityUsdt: 100,
        createdAt: at('2026-01-01'),
      },
      {
        kind: 'withdrawal',
        amountUsdt: 30,
        declaredEquityUsdt: 75,
        createdAt: at('2026-02-01'),
      },
      {
        kind: 'sync',
        amountUsdt: 0,
        declaredEquityUsdt: 80,
        createdAt: at('2026-03-01'),
      },
    ]);
    expect(s.netContributedUsdt).toBe(70);
    expect(s.withdrawalsUsdt).toBe(30);
    expect(s.entryCount).toBe(3);
  });

  it('lastFlow — банк после последнего пополнения или вывода; initial и sync его не задают', () => {
    // Прод 2026-09: «сделай 1500» → «3000» → «6000». Банк 6000 после
    // последнего пополнения — точка отсчёта, а не сверка после него.
    const entries: CapitalEntry[] = [
      {
        kind: 'initial',
        amountUsdt: 1500,
        declaredEquityUsdt: 1500,
        createdAt: at('2026-08-23'),
      },
      {
        kind: 'deposit',
        amountUsdt: 3040.4,
        declaredEquityUsdt: 6000,
        createdAt: at('2026-09-22'),
      },
      {
        kind: 'deposit',
        amountUsdt: 1536.42,
        declaredEquityUsdt: 3000,
        createdAt: at('2026-09-20'),
      },
      {
        kind: 'sync',
        amountUsdt: 0,
        declaredEquityUsdt: 6050,
        createdAt: at('2026-09-23'),
      },
    ];

    const s = summarizeCapitalLedger(entries);

    expect(s.lastFlow).toEqual({
      kind: 'deposit',
      bankUsdt: 6000,
      at: at('2026-09-22'),
    });
    expect(
      summarizeCapitalLedger([entries[0], entries[3]]).lastFlow,
    ).toBeNull();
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

describe('signedFlowUsdt', () => {
  it.each([
    ['deposit', 50, 50],
    ['withdrawal', 50, -50],
    ['initial', 100, 0],
    ['sync', 0, 0],
  ] as const)('%s %s → %s', (kind, amount, flow) => {
    expect(signedFlowUsdt(kind, amount)).toBe(flow);
  });
});

describe('twrStep', () => {
  it('поток денег не создаёт ретёрна', () => {
    // Было 1000, долили 500, торговли не было: индекс не двигается.
    expect(
      twrStep({
        prevEquityUsdt: 1000,
        prevIndex: 0.9,
        equityUsdt: 1500,
        flowUsdt: 500,
      }),
    ).toBeCloseTo(0.9, 9);
  });

  it('торговый ретёрн считается от эквити до потока', () => {
    // 1000 → 1560 при потоке 500: торговля дала (1560−500)/1000 − 1 = +6%.
    expect(
      twrStep({
        prevEquityUsdt: 1000,
        prevIndex: 1,
        equityUsdt: 1560,
        flowUsdt: 500,
      }),
    ).toBeCloseTo(1.06, 9);
  });
});

describe('pointAlreadyIncludesFlow', () => {
  it('биржа ≈ точка → поток уже в точке (поздний /bank)', () => {
    // Тик снял 3000 после перевода 1500; сейчас на бирже 2990.
    expect(
      pointAlreadyIncludesFlow({
        pointEquityUsdt: 3000,
        exchangeEquityUsdt: 2990,
        flowUsdt: 1500,
      }),
    ).toBe(true);
  });

  it('биржа ≈ точка + поток → поток ещё не в точке (обычный порядок)', () => {
    expect(
      pointAlreadyIncludesFlow({
        pointEquityUsdt: 1500,
        exchangeEquityUsdt: 2990,
        flowUsdt: 1500,
      }),
    ).toBe(false);
  });

  it('вывод: точка уже без денег, если биржа ниже точки на сумму вывода', () => {
    expect(
      pointAlreadyIncludesFlow({
        pointEquityUsdt: 1500,
        exchangeEquityUsdt: 1490,
        flowUsdt: -1500,
      }),
    ).toBe(true);
    expect(
      pointAlreadyIncludesFlow({
        pointEquityUsdt: 3000,
        exchangeEquityUsdt: 1490,
        flowUsdt: -1500,
      }),
    ).toBe(false);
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
