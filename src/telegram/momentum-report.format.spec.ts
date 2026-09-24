import {
  formatHistoryReport,
  formatPortfolioReport,
  formatWithdrawalReport,
  positionPnlUsdt,
  type PortfolioReportInput,
  type ReportPosition,
  type WithdrawalReportInput,
} from './momentum-report.format';

function pos(over: Partial<ReportPosition> = {}): ReportPosition {
  return {
    symbol: 'BTC_USDT',
    side: 'long',
    contracts: 10,
    entryPrice: 100,
    notionalUsdt: 1000,
    markPrice: 110,
    ...over,
  };
}

function input(over: Partial<PortfolioReportInput> = {}): PortfolioReportInput {
  return {
    state: 'ON',
    blockReason: null,
    inMarket: true,
    lanesInMarket: 1,
    tranches: 1,
    equityUsdt: 1100,
    equityMa: 1050,
    peakEquityUsdt: 1200,
    drawdownPercent: 8.33,
    netContributedUsdt: 1000,
    lastFlow: null,
    realizedPnlUsdt: 50,
    nextRebalanceAt: new Date('2026-08-01T00:00:00Z'),
    executionMode: 'PAPER',
    positions: [],
    now: new Date('2026-07-25T00:00:00Z'),
    ...over,
  };
}

describe('positionPnlUsdt', () => {
  it('лонг растёт вместе с ценой, шорт — против неё', () => {
    expect(positionPnlUsdt(pos())).toBeCloseTo(100, 8);
    expect(positionPnlUsdt(pos({ side: 'short' }))).toBeCloseTo(-100, 8);
  });

  it('нет марк-цены — PnL не оценивается, а не считается нулём', () => {
    // Ноль означал бы «позиция в безубытке», это ложная информация в отчёте.
    expect(positionPnlUsdt(pos({ markPrice: null }))).toBeNull();
    expect(positionPnlUsdt(pos({ markPrice: 0 }))).toBeNull();
    expect(positionPnlUsdt(pos({ entryPrice: 0 }))).toBeNull();
  });
});

describe('formatPortfolioReport', () => {
  it('показывает состояние, банк и отсутствие позиций', () => {
    const text = formatPortfolioReport(input());
    expect(text).toContain('Работает · в рынке');
    expect(text).toContain('Позиций нет');
    expect(text).toContain('PAPER');
  });

  it('блокировка объясняется человеческим языком', () => {
    const text = formatPortfolioReport(
      input({ state: 'BLOCKED', blockReason: 'equity_drawdown' }),
    );
    expect(text).toContain('Заблокирован');
    expect(text).toContain('просадка эквити превысила лимит');
  });

  it('фильтр в кэше виден в первой строке', () => {
    const text = formatPortfolioReport(
      input({ inMarket: false, lanesInMarket: 0 }),
    );
    expect(text).toContain('фильтр в кэше');
    expect(text).toContain('Crash-фильтр: в кэше');
  });

  it('при нескольких траншах фильтр показывает долю в рынке (HR-M12)', () => {
    // Транш в кэше при остальных в рынке — штатно: портфель меньше полного, и
    // владелец должен видеть это без выгрузки.
    const text = formatPortfolioReport(
      input({ inMarket: true, lanesInMarket: 3, tranches: 5 }),
    );
    expect(text).toContain('Crash-фильтр: в рынке 3 из 5 траншей');

    const cash = formatPortfolioReport(
      input({ inMarket: false, lanesInMarket: 0, tranches: 5 }),
    );
    expect(cash).toContain('Crash-фильтр: в кэше (0 из 5 траншей)');
  });

  it('перекос ног помечается как нарушение нейтральности', () => {
    // Лонгов на 1000, шортов на 500 — портфель уже не долларно-нейтрален,
    // это меняет профиль риска и должно быть видно в отчёте (HR-M3).
    const text = formatPortfolioReport(
      input({
        positions: [
          pos({ symbol: 'A_USDT', side: 'long', notionalUsdt: 1000 }),
          pos({ symbol: 'B_USDT', side: 'short', notionalUsdt: 500 }),
        ],
      }),
    );
    expect(text).toContain('перекос');
  });

  it('сбалансированный портфель не помечается перекосом', () => {
    const text = formatPortfolioReport(
      input({
        positions: [
          pos({ symbol: 'A_USDT', side: 'long', notionalUsdt: 1000 }),
          pos({ symbol: 'B_USDT', side: 'short', notionalUsdt: 1000 }),
        ],
      }),
    );
    expect(text).not.toContain('перекос');
    expect(text).toContain('1 лонг / 1 шорт');
  });

  it('прибыль с последнего пополнения — рядом с общей, от банка после него', () => {
    // Прод 2026-09-24: вложено 6076,83, банк 6062,66 — общая −14,17, но с
    // пополнения до 6000 это +62,66, и без этой строки экран читается как баг.
    const text = formatPortfolioReport(
      input({
        equityUsdt: 6062.66,
        netContributedUsdt: 6076.83,
        lastFlow: {
          kind: 'deposit',
          bankUsdt: 6000,
          at: new Date('2026-09-22T17:29:46Z'),
        },
      }),
    );

    expect(text).toContain('Прибыль: 🔴 −14,17 USDT');
    expect(text).toMatch(
      /↳ с пополнения 2026-09-22 \(банк 6\s000,00\): 🟢 \+62,66 USDT \(\+1,04%\)/,
    );
  });

  it('без пополнений и выводов, и при недоступной эквити строки «с пополнения» нет', () => {
    const flow = {
      kind: 'withdrawal' as const,
      bankUsdt: 900,
      at: new Date('2026-07-20T00:00:00Z'),
    };

    expect(formatPortfolioReport(input())).not.toContain('↳');
    expect(
      formatPortfolioReport(input({ equityUsdt: null, lastFlow: flow })),
    ).not.toContain('↳');
    expect(formatPortfolioReport(input({ lastFlow: flow }))).toContain(
      '↳ с вывода 2026-07-20',
    );
  });

  it('нейтральность и сумма ноги считаются по марк-цене, а не по цене входа', () => {
    // Транши подравнивают ноги частично, по текущей цене: лонг, набранный по
    // 100 и выросший до 110, равен шорту на 1100 по рынку. По цене входа
    // (1000 vs 1100) это был бы ложный «перекос 9,1%».
    const text = formatPortfolioReport(
      input({
        positions: [
          pos({ symbol: 'A_USDT', side: 'long', notionalUsdt: 1000 }),
          pos({
            symbol: 'B_USDT',
            side: 'short',
            notionalUsdt: 1100,
            entryPrice: 110,
          }),
        ],
      }),
    );

    expect(text).not.toContain('перекос');
    // ru-RU разделяет разряды неразрывным пробелом — `\s` ловит и его.
    expect(text).toMatch(/A_USDT · 10 конт\. · 1\s100,00 USDT/);
  });

  it('нога без цены показывается как «PnL н/д»', () => {
    const text = formatPortfolioReport(
      input({ positions: [pos({ markPrice: null })] }),
    );
    expect(text).toContain('PnL н/д');
  });

  it('срок ребаланса считается от переданного «сейчас»', () => {
    const text = formatPortfolioReport(input());
    expect(text).toContain('через 7 д');
  });

  it('первый запуск — ребаланс при следующем тике', () => {
    const text = formatPortfolioReport(input({ nextRebalanceAt: null }));
    expect(text).toContain('при следующем тике');
  });

  it('недоступная эквити не превращается в 0', () => {
    const text = formatPortfolioReport(input({ equityUsdt: null }));
    expect(text).toContain('н/д');
  });
});

describe('formatHistoryReport', () => {
  it('пустая история читается без ошибок', () => {
    const text = formatHistoryReport({ closed: [], rebalances: [] });
    expect(text).toContain('Закрытых позиций пока нет');
    expect(text).toContain('Ребалансов ещё не было');
  });

  it('считает итог и число прибыльных позиций', () => {
    const text = formatHistoryReport({
      closed: [
        {
          symbol: 'A_USDT',
          side: 'long',
          closedAt: new Date('2026-07-20T10:00:00Z'),
          realizedPnlUsdt: 30,
          notionalUsdt: 500,
        },
        {
          symbol: 'B_USDT',
          side: 'short',
          closedAt: new Date('2026-07-21T10:00:00Z'),
          realizedPnlUsdt: -10,
          notionalUsdt: 500,
        },
      ],
      rebalances: [
        {
          ts: new Date('2026-07-11T00:05:00Z'),
          longs: 8,
          shorts: 8,
          orders: 16,
          executionMode: 'PAPER',
        },
      ],
    });
    expect(text).toContain('Закрыто позиций: 2');
    expect(text).toContain('прибыльных 1');
    expect(text).toContain('+20,00 USDT');
    expect(text).toContain('8L/8S');
  });
});

function withdrawalInput(
  over: Partial<WithdrawalReportInput> = {},
): WithdrawalReportInput {
  return {
    equityUsdt: 1300,
    peakEquityUsdt: 1300,
    // «Голый» математический пол (как возвращает autoTrade.minWorkingBankUsdt) —
    // отчёт сам удваивает его до практического минимума (docs/STRATEGY.md §1).
    minWorkingBankUsdt: 300,
    maxDrawdownPercent: 25,
    drawdownPercent: 0,
    totalWithdrawnUsdt: 0,
    netContributedUsdt: 1000,
    ...over,
  };
}

describe('formatWithdrawalReport', () => {
  it('считает буферную сумму и доступный вывод, без формулы в тексте', () => {
    // Buffer = 600 / (1 − 0.25) = 800; SafeWithdrawal = 1300 − 800 = 500;
    // netContributed = 1000 → profit = 300; recommended = min(500, 300) = 300.
    const text = formatWithdrawalReport(withdrawalInput());
    expect(text).toContain('Доступный вывод');
    expect(text).toContain('Банк сейчас:');
    expect(text).toContain('(Буфер 800,00 USDT)');
    expect(text).toContain('Безопасно от просадки: 500,00 USDT');
    expect(text).toContain('Чистая прибыль (без тела депозита): 300,00 USDT');
    expect(text).toContain('Рекомендуется к выводу: 300,00 USDT');
    expect(text).toContain('Процент просадки: 0,0%');
    expect(text).not.toContain('(ВЫВОД НЕ РЕКОМЕНДУЕТСЯ)');
    expect(text).not.toContain('÷');
    expect(text).not.toContain('Формула');
    expect(text).not.toContain('circuit breaker');
  });

  it('рекомендация не превышает буфер, даже если прибыль больше', () => {
    // netContributed = 600 → profit = 900; SafeWithdrawal = 1500 − 800 = 700.
    // Буфер защищает от просадки сильнее, чем позволяет чистая прибыль.
    const text = formatWithdrawalReport(
      withdrawalInput({
        equityUsdt: 1500,
        peakEquityUsdt: 1500,
        netContributedUsdt: 600,
      }),
    );
    expect(text).toContain('Чистая прибыль (без тела депозита): 900,00 USDT');
    expect(text).toContain('Рекомендуется к выводу: 700,00 USDT');
  });

  it('рекомендация не превышает чистую прибыль, даже если буфер позволяет больше', () => {
    // netContributed = 1400 → profit = 100; SafeWithdrawal = 1500 − 800 = 700.
    // Прибыль меньше буфера — вывод не должен трогать вложенное тело депозита.
    const text = formatWithdrawalReport(
      withdrawalInput({
        equityUsdt: 1500,
        peakEquityUsdt: 1500,
        netContributedUsdt: 1400,
      }),
    );
    expect(text).toContain('Безопасно от просадки: 700,00 USDT');
    expect(text).toContain('Рекомендуется к выводу: 100,00 USDT');
  });

  it('банк ниже пика — процент просадки помечен «ВЫВОД НЕ РЕКОМЕНДУЕТСЯ», сумма и история скрыты', () => {
    const text = formatWithdrawalReport(
      withdrawalInput({
        equityUsdt: 1000,
        peakEquityUsdt: 1300,
        drawdownPercent: 23.1,
        totalWithdrawnUsdt: 443,
      }),
    );
    expect(text).toContain('Процент просадки: 23,1% (ВЫВОД НЕ РЕКОМЕНДУЕТСЯ)');
    expect(text).not.toContain('Можно вывести сейчас');
    expect(text).not.toContain('Выведено всего с начала торговли');
  });

  it('после пополнения банк выше старого пика в USDT, но TWR в просадке — вывод не рекомендуется', () => {
    // Регресс 2026-09-20: 1500 → пополнение до 3000 при просадке индекса 8,3%.
    // Сравнение «эквити < пик» здесь молчит (3000 > любого прежнего пика),
    // а стратегия всё ещё ниже своего максимума.
    const text = formatWithdrawalReport(
      withdrawalInput({
        equityUsdt: 3000,
        peakEquityUsdt: 1510,
        drawdownPercent: 8.3,
        netContributedUsdt: 3036,
      }),
    );
    expect(text).toContain('Процент просадки: 8,3% (ВЫВОД НЕ РЕКОМЕНДУЕТСЯ)');
    expect(text).not.toContain('Рекомендуется к выводу');
  });

  it('показывает сколько уже выведено с начала торговли', () => {
    const text = formatWithdrawalReport(
      withdrawalInput({ totalWithdrawnUsdt: 443 }),
    );
    expect(text).toContain('Выведено всего с начала торговли: 443,00 USDT');
  });

  it('выключенный лимит просадки (0) не делит на ноль — берёт 30% из бэктеста', () => {
    // Buffer = 600 / (1 − 0.30) ≈ 857.14.
    const text = formatWithdrawalReport(
      withdrawalInput({ maxDrawdownPercent: 0 }),
    );
    expect(text).toContain('857,14 USDT');
  });

  it('буфер считается от практического минимума (×2 от голого пола), а не от голого пола', () => {
    // bare=300 → practical=600 → buffer = 600/0.75 = 800, а не 300/0.75=400.
    const text = formatWithdrawalReport(
      withdrawalInput({ minWorkingBankUsdt: 300 }),
    );
    expect(text).toContain('(Буфер 800,00 USDT)');
    expect(text).not.toContain('(Буфер 400,00 USDT)');
  });

  it('банк на пике, но ниже буфера — вывод 0, а не отрицательное число', () => {
    // equity == peak → не в просадке, строка суммы не скрывается.
    const text = formatWithdrawalReport(
      withdrawalInput({ equityUsdt: 700, peakEquityUsdt: 700 }),
    );
    expect(text).toContain('Рекомендуется к выводу: 0,00 USDT');
  });

  it('недоступная эквити не превращается в 0', () => {
    const text = formatWithdrawalReport(withdrawalInput({ equityUsdt: null }));
    expect(text).toContain('недоступна');
  });
});
