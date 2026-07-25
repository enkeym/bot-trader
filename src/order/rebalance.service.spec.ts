import 'reflect-metadata';
import {
  RebalanceService,
  contractsFor,
  lastCompletedUtcDay,
  utcDayStart,
  type OrderPlan,
} from './rebalance.service';
import type {
  ContractDetail,
  FuturesPositionInfo,
} from '../mexc/mexc-futures.service';
import type { TargetLeg } from '../strategy/portfolio.service';

/**
 * diff — чистая функция, ей не нужны ни БД, ни биржа. Инстанс собираем с
 * заглушками: конструктор ничего не делает с зависимостями.
 */
function makeService(): RebalanceService {
  const stub = {} as never;
  return new RebalanceService(
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
    stub,
  );
}

function detail(over: Partial<ContractDetail> = {}): ContractDetail {
  return {
    symbol: 'X_USDT',
    contractSize: 0.01,
    priceUnit: 0.01,
    volUnit: 1,
    minVol: 1,
    maxVol: 1_000_000,
    maxLeverage: 200,
    ...over,
  };
}

function position(
  symbol: string,
  side: 'long' | 'short',
  contracts: number,
): FuturesPositionInfo {
  return {
    symbol,
    side,
    contracts,
    entryPrice: 100,
    leverage: 3,
    liquidationPrice: null,
    positionId: null,
    realizedPnlUsdt: 0,
  };
}

function leg(
  symbol: string,
  side: 'long' | 'short',
  notionalUsdt: number,
): TargetLeg {
  return { symbol, side, notionalUsdt };
}

describe('contractsFor — нотионал в контракты (HR-M3)', () => {
  it('объём считается в КОНТРАКТАХ, а не в базовой монете', () => {
    // ETH ~1856, contractSize 0.01 → 1 контракт ≈ $18.56.
    // $100 нотионала ≈ 5.39 контракта → округление к шагу 1 = 5.
    expect(contractsFor(100, 1856, detail({ contractSize: 0.01 }))).toBe(5);
  });

  it('уважает шаг объёма', () => {
    // Нотионал $100 при цене 100 = 1 контракт, шаг 10 → округляется в 0
    // (такая нога дальше отсекается по minVol, а не шлётся битым ордером).
    expect(
      contractsFor(100, 100, detail({ contractSize: 1, volUnit: 10 })),
    ).toBe(0);
    // $1600 = 16 контрактов → ближайший кратный шагу 10 = 20.
    expect(
      contractsFor(1600, 100, detail({ contractSize: 1, volUnit: 10 })),
    ).toBe(20);
  });

  it('дробный шаг не оставляет хвостов плавающей точки', () => {
    const v = contractsFor(30, 100, detail({ contractSize: 1, volUnit: 0.1 }));
    expect(v).toBe(0.3);
  });

  it('ограничен максимальным объёмом контракта', () => {
    expect(
      contractsFor(1e9, 100, detail({ contractSize: 1, maxVol: 500 })),
    ).toBe(500);
  });

  it('битые входные данные дают 0, а не NaN', () => {
    expect(contractsFor(100, 0, detail())).toBe(0);
    expect(contractsFor(100, 50, detail({ contractSize: 0 }))).toBe(0);
  });
});

describe('lastCompletedUtcDay — точка без lookahead', () => {
  it('возвращает полночь ПРЕДЫДУЩЕГО дня UTC', () => {
    const now = Date.UTC(2026, 6, 25, 0, 5); // 25 июля, 00:05 UTC
    expect(lastCompletedUtcDay(now)).toBe(Date.UTC(2026, 6, 24));
  });

  it('в течение дня не «подсматривает» текущий незакрытый бар', () => {
    const morning = lastCompletedUtcDay(Date.UTC(2026, 6, 25, 1, 0));
    const evening = lastCompletedUtcDay(Date.UTC(2026, 6, 25, 23, 59));
    expect(morning).toBe(evening);
  });

  it('utcDayStart режет время до полуночи', () => {
    expect(utcDayStart(Date.UTC(2026, 6, 25, 13, 37))).toBe(
      Date.UTC(2026, 6, 25),
    );
  });
});

describe('RebalanceService.diff', () => {
  const svc = makeService();
  const details = new Map<string, ContractDetail>([
    ['A_USDT', detail({ symbol: 'A_USDT', contractSize: 1 })],
    ['B_USDT', detail({ symbol: 'B_USDT', contractSize: 1 })],
    ['C_USDT', detail({ symbol: 'C_USDT', contractSize: 1 })],
  ]);
  const marks = new Map<string, number>([
    ['A_USDT', 100],
    ['B_USDT', 100],
    ['C_USDT', 100],
  ]);

  it('пустая цель при открытых позициях = закрыть всё', () => {
    const { plans } = svc.diff(
      [position('A_USDT', 'long', 10), position('B_USDT', 'short', 5)],
      [],
      details,
      marks,
    );
    expect(plans).toEqual<OrderPlan[]>([
      { symbol: 'A_USDT', side: 'long', action: 'close', contracts: 10 },
      { symbol: 'B_USDT', side: 'short', action: 'close', contracts: 5 },
    ]);
  });

  it('неизменная корзина не порождает ни одного ордера (минимальность)', () => {
    const { plans } = svc.diff(
      [position('A_USDT', 'long', 10), position('B_USDT', 'short', 10)],
      [leg('A_USDT', 'long', 1000), leg('B_USDT', 'short', 1000)],
      details,
      marks,
    );
    expect(plans).toEqual([]);
  });

  it('смена стороны = закрытие плюс открытие, а не «переворот» одним ордером', () => {
    // На one-way режиме отправить только open противоположной стороны — значит
    // закрыть старую позицию частично и остаться с непонятным остатком.
    const { plans } = svc.diff(
      [position('A_USDT', 'long', 10)],
      [leg('A_USDT', 'short', 1000)],
      details,
      marks,
    );
    expect(plans).toEqual<OrderPlan[]>([
      { symbol: 'A_USDT', side: 'long', action: 'close', contracts: 10 },
      { symbol: 'A_USDT', side: 'short', action: 'open', contracts: 10 },
    ]);
  });

  it('закрытия идут раньше открытий — маржа освобождается до входа', () => {
    const { plans } = svc.diff(
      [position('A_USDT', 'long', 10)],
      [leg('B_USDT', 'long', 1000)],
      details,
      marks,
    );
    expect(plans.map((p) => p.action)).toEqual(['close', 'open']);
  });

  it('подравнивает размер, если разница не меньше minVol', () => {
    const { plans } = svc.diff(
      [position('A_USDT', 'long', 10)],
      [leg('A_USDT', 'long', 1500)],
      details,
      marks,
    );
    expect(plans).toEqual<OrderPlan[]>([
      { symbol: 'A_USDT', side: 'long', action: 'open', contracts: 5 },
    ]);
  });

  it('микро-расхождение ниже minVol не гоняет ордера ради комиссий', () => {
    const bigStep = new Map<string, ContractDetail>([
      ['A_USDT', detail({ symbol: 'A_USDT', contractSize: 1, minVol: 5 })],
    ]);
    const { plans } = svc.diff(
      [position('A_USDT', 'long', 10)],
      [leg('A_USDT', 'long', 1200)], // хочется 12, держим 10, разница 2 < minVol 5
      bigStep,
      marks,
    );
    expect(plans).toEqual([]);
  });

  it('нога ниже minVol не отправляется и попадает в skipped', () => {
    const strict = new Map<string, ContractDetail>([
      ['A_USDT', detail({ symbol: 'A_USDT', contractSize: 1, minVol: 100 })],
    ]);
    const { plans, skipped } = svc.diff(
      [],
      [leg('A_USDT', 'long', 500)], // 5 контрактов при minVol 100
      strict,
      marks,
    );
    expect(plans).toEqual([]);
    expect(skipped).toEqual([{ symbol: 'A_USDT', reason: 'below_min_vol' }]);
  });

  it('нет спек или цены — нога пропускается с указанием причины', () => {
    const { plans, skipped } = svc.diff(
      [],
      [leg('A_USDT', 'long', 1000), leg('Z_USDT', 'long', 1000)],
      details,
      new Map([['Z_USDT', 100]]),
    );
    expect(plans).toEqual([]);
    expect(skipped).toEqual([
      { symbol: 'A_USDT', reason: 'no_price' },
      { symbol: 'Z_USDT', reason: 'no_detail' },
    ]);
  });

  it('портфель из двух ног строится долларно-нейтрально по контрактам', () => {
    // Равные нотионалы при равной цене → равные объёмы в обе стороны.
    const { plans } = svc.diff(
      [],
      [leg('A_USDT', 'long', 1000), leg('B_USDT', 'short', 1000)],
      details,
      marks,
    );
    const longs = plans.filter((p) => p.side === 'long');
    const shorts = plans.filter((p) => p.side === 'short');
    expect(longs[0].contracts).toBe(shorts[0].contracts);
  });
});
