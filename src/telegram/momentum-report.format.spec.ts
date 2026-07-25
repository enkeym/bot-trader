import {
  formatHistoryReport,
  formatPortfolioReport,
  positionPnlUsdt,
  type PortfolioReportInput,
  type ReportPosition,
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
    equityUsdt: 1100,
    equityMa: 1050,
    peakEquityUsdt: 1200,
    drawdownPercent: 8.33,
    netContributedUsdt: 1000,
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
    const text = formatPortfolioReport(input({ inMarket: false }));
    expect(text).toContain('фильтр в кэше');
    expect(text).toContain('Crash-фильтр: в кэше');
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
