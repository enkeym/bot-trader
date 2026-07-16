import {
  hasFreeSlot,
  normalizeMaxConcurrentPositions,
  portfolioExposureBudgetUsdt,
} from './portfolio.util';

describe('normalizeMaxConcurrentPositions', () => {
  it('оставляет корректное число слотов', () => {
    expect(normalizeMaxConcurrentPositions(2)).toBe(2);
    expect(normalizeMaxConcurrentPositions(1)).toBe(1);
  });

  it('падает на 1 при 0/отрицательном/мусоре — «не торговать» этим не настраивают', () => {
    expect(normalizeMaxConcurrentPositions(0)).toBe(1);
    expect(normalizeMaxConcurrentPositions(-3)).toBe(1);
    expect(normalizeMaxConcurrentPositions(NaN)).toBe(1);
    expect(normalizeMaxConcurrentPositions(undefined)).toBe(1);
    expect(normalizeMaxConcurrentPositions('нет')).toBe(1);
  });

  it('отбрасывает дробную часть', () => {
    expect(normalizeMaxConcurrentPositions(2.9)).toBe(2);
  });
});

describe('hasFreeSlot', () => {
  it('паритет со старым поведением при одном слоте', () => {
    expect(hasFreeSlot({ openPositions: 0, maxConcurrentPositions: 1 })).toBe(
      true,
    );
    expect(hasFreeSlot({ openPositions: 1, maxConcurrentPositions: 1 })).toBe(
      false,
    );
  });

  it('второй слот свободен, пока открыта одна позиция', () => {
    expect(hasFreeSlot({ openPositions: 1, maxConcurrentPositions: 2 })).toBe(
      true,
    );
    expect(hasFreeSlot({ openPositions: 2, maxConcurrentPositions: 2 })).toBe(
      false,
    );
  });

  it('переполнение слотов (позиций больше лимита) не открывает вход', () => {
    expect(hasFreeSlot({ openPositions: 3, maxConcurrentPositions: 2 })).toBe(
      false,
    );
  });
});

describe('portfolioExposureBudgetUsdt', () => {
  it('считает остаток бюджета от эквити', () => {
    // 40% от 134 = 53.6; занято 25 → свободно 28.6
    expect(
      portfolioExposureBudgetUsdt({
        equityUsdt: 134,
        usedUsdt: 25,
        maxExposurePercent: 40,
      }),
    ).toBeCloseTo(28.6, 6);
  });

  it('на пустом портфеле бюджет — весь лимит', () => {
    expect(
      portfolioExposureBudgetUsdt({
        equityUsdt: 134,
        usedUsdt: 0,
        maxExposurePercent: 40,
      }),
    ).toBeCloseTo(53.6, 6);
  });

  it('лимит выбран → бюджет <= 0 (вход отклоняется, а не режется до нуля)', () => {
    expect(
      portfolioExposureBudgetUsdt({
        equityUsdt: 134,
        usedUsdt: 53.6,
        maxExposurePercent: 40,
      }),
    ).toBeLessThanOrEqual(0);
    expect(
      portfolioExposureBudgetUsdt({
        equityUsdt: 134,
        usedUsdt: 80,
        maxExposurePercent: 40,
      }),
    ).toBeLessThan(0);
  });

  it('0% = лимит выключен → бюджет не ограничен', () => {
    expect(
      portfolioExposureBudgetUsdt({
        equityUsdt: 134,
        usedUsdt: 100,
        maxExposurePercent: 0,
      }),
    ).toBe(Number.POSITIVE_INFINITY);
  });

  it('эквити недоступно/ноль → бюджета нет (fail-closed)', () => {
    expect(
      portfolioExposureBudgetUsdt({
        equityUsdt: 0,
        usedUsdt: 0,
        maxExposurePercent: 40,
      }),
    ).toBe(0);
  });

  it('отрицательная занятая экспозиция не раздувает бюджет', () => {
    expect(
      portfolioExposureBudgetUsdt({
        equityUsdt: 100,
        usedUsdt: -50,
        maxExposurePercent: 40,
      }),
    ).toBeCloseTo(40, 6);
  });
});
