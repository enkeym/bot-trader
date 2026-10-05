import { PortfolioService, type Basket } from './portfolio.service';
import type { RankedSymbol } from './momentum-signal.service';
import {
  isTrancheRebalanceDay,
  nextTrancheDay,
} from '../order/rebalance.service';

/**
 * Транши (HR-M9): портфель из N перекрывающихся корзин.
 *
 * Главное, что проверяется, — не «работает ли», а два инварианта, поломка
 * которых была бы молчаливой: (1) одна корзина обязана дать ровно прежний
 * портфель, (2) сетка ребалансов не должна дрейфовать, иначе каденция уползёт
 * с валидированных 14 дней и все числа BT-10 к проду не относятся.
 */

const CFG = { quantile: 0.33, grossExposure: 1, minLegNotionalUsdt: 0 };
const DAY = 24 * 3_600_000;

function ranked(symbols: string[]): RankedSymbol[] {
  return symbols.map((symbol, i) => ({
    symbol,
    returnPct: (symbols.length - i) / 100,
  }));
}

describe('PortfolioService — перекрывающиеся корзины', () => {
  const svc = new PortfolioService();

  it('одна корзина даёт тот же портфель, что build() (базовый режим не меняется)', () => {
    const syms = ranked(['A', 'B', 'C', 'D', 'E', 'F']);
    const legacy = svc.build(syms, 1000, 1, CFG);
    const k = Math.floor(syms.length * CFG.quantile);
    const basket: Basket = {
      longs: syms.slice(0, k).map((r) => r.symbol),
      shorts: syms.slice(-k).map((r) => r.symbol),
    };

    const tranched = svc.buildFromBaskets([basket], 1000, [1], CFG);

    expect(tranched.grossUsdt).toBeCloseTo(legacy.grossUsdt, 9);
    const norm = (t: typeof legacy) =>
      [...t.legs]
        .sort((a, b) => a.symbol.localeCompare(b.symbol))
        .map((l) => `${l.symbol}:${l.side}:${l.notionalUsdt.toFixed(6)}`);
    expect(norm(tranched)).toEqual(norm(legacy));
  });

  it('символ в одной корзине из трёх весит треть ноги', () => {
    const baskets: Basket[] = [
      { longs: ['A', 'B'], shorts: ['E', 'F'] },
      { longs: ['A', 'B'], shorts: ['E', 'F'] },
      { longs: ['A', 'C'], shorts: ['E', 'F'] },
    ];
    const t = svc.buildFromBaskets(baskets, 900, [1, 1, 1], CFG);
    const leg = (s: string) => t.legs.find((l) => l.symbol === s);

    // Полная нога = 0.5 * 900 / 2 = 225. C есть только в одной корзине из трёх.
    expect(leg('A')?.notionalUsdt).toBeCloseTo(225, 6);
    expect(leg('C')?.notionalUsdt).toBeCloseTo(75, 6);
    expect(leg('B')?.notionalUsdt).toBeCloseTo(150, 6);
  });

  it('встречные ноги схлопываются: лонг в одной корзине и шорт в другой дают нетто', () => {
    const baskets: Basket[] = [
      { longs: ['X', 'A'], shorts: ['E', 'F'] },
      { longs: ['B', 'C'], shorts: ['X', 'F'] },
    ];
    const t = svc.buildFromBaskets(baskets, 800, [1, 1], CFG);
    // X: +200/2 в одной корзине и −200/2 в другой → ровно ноль.
    expect(t.legs.find((l) => l.symbol === 'X')).toBeUndefined();
    // Полное схлопывание — не пыль: иначе диагностика зовёт пополнить банк,
    // хотя перекоса нет и размер банка на ноль не влияет.
    expect(t.droppedDust).toEqual([]);
  });

  it('встречные ноги с float-хвостом тоже не считаются пылью', () => {
    const baskets: Basket[] = [
      { longs: ['X', 'A', 'B'], shorts: ['E', 'F', 'G'] },
      { longs: ['C', 'D', 'H'], shorts: ['X', 'F', 'G'] },
    ];
    // 0.1 + 0.2 ≠ 0.3 во float: нетто X — не ровный ноль, а хвост ~1e-17.
    const t = svc.buildFromBaskets(baskets, 1000, [0.1 + 0.2, 0.3], CFG);

    expect(t.legs.find((l) => l.symbol === 'X')).toBeUndefined();
    expect(t.droppedDust).toEqual([]);
  });

  it('нетто ниже порога по-прежнему уходит в пыль', () => {
    const baskets: Basket[] = [
      { longs: ['X', 'A'], shorts: ['E', 'F'] },
      { longs: ['X', 'C'], shorts: ['B', 'F'] },
    ];
    // Нога корзины = 0.5·400/2 = 100. X и F — по 200 (в обеих корзинах),
    // A, C, E, B — по 100: ниже порога 150 → пыль.
    const t = svc.buildFromBaskets(baskets, 800, [1, 1], {
      ...CFG,
      minLegNotionalUsdt: 150,
    });

    expect(t.droppedDust?.map((d) => d.symbol)).toContain('A');
  });

  it('долларная нейтральность сохраняется при неттинге (HR-M3)', () => {
    const baskets: Basket[] = [
      { longs: ['A', 'B'], shorts: ['E', 'F'] },
      { longs: ['B', 'C'], shorts: ['F', 'G'] },
      { longs: ['C', 'D'], shorts: ['G', 'H'] },
    ];
    const t = svc.buildFromBaskets(baskets, 1200, [1, 1, 1], {
      ...CFG,
      minLegNotionalUsdt: 0,
    });
    const sum = (side: string) =>
      t.legs
        .filter((l) => l.side === side)
        .reduce((s, l) => s + l.notionalUsdt, 0);
    expect(sum('long')).toBeCloseTo(sum('short'), 6);
  });

  it('пустой буфер — портфель пуст, а не построен наугад', () => {
    expect(svc.buildFromBaskets([], 1000, [], CFG).legs).toEqual([]);
  });

  it('экспозиция 0 (фильтр в кэше) обнуляет портфель', () => {
    const baskets: Basket[] = [{ longs: ['A'], shorts: ['F'] }];
    expect(svc.buildFromBaskets(baskets, 1000, [0], CFG).legs).toEqual([]);
  });

  it('равные экспозиции дают ровно тот же портфель, что общий множитель', () => {
    const baskets: Basket[] = [
      { longs: ['A', 'B'], shorts: ['E', 'F'] },
      { longs: ['B', 'C'], shorts: ['F', 'G'] },
      { longs: ['C', 'D'], shorts: ['G', 'H'] },
    ];
    // До пер-траншевого фильтра экспозиция была одна на весь портфель: 0.5
    // на каждой корзине обязано дать тот же размер, что прежние 0.5 на всё.
    const half = svc.buildFromBaskets(baskets, 1200, [0.5, 0.5, 0.5], CFG);
    const full = svc.buildFromBaskets(baskets, 1200, [1, 1, 1], CFG);

    expect(half.grossUsdt).toBeCloseTo(full.grossUsdt / 2, 9);
    for (const leg of half.legs) {
      const twin = full.legs.find((l) => l.symbol === leg.symbol);
      expect(twin?.side).toBe(leg.side);
      expect(leg.notionalUsdt).toBeCloseTo((twin?.notionalUsdt ?? 0) / 2, 9);
    }
  });

  it('в кэше ОДИН транш — портфель теряет его долю, а не строится заново', () => {
    const baskets: Basket[] = [
      { longs: ['A', 'B'], shorts: ['E', 'F'] },
      { longs: ['C', 'D'], shorts: ['G', 'H'] },
    ];
    const both = svc.buildFromBaskets(baskets, 1000, [1, 1], CFG);
    const firstOnly = svc.buildFromBaskets(baskets, 1000, [1, 0], CFG);

    // Ушедший в кэш транш убирает только СВОИ ноги; оставшийся транш держит
    // свою 1/N гросса, а НЕ раздувается на весь банк.
    expect(firstOnly.legs.map((l) => l.symbol).sort()).toEqual([
      'A',
      'B',
      'E',
      'F',
    ]);
    expect(firstOnly.grossUsdt).toBeCloseTo(both.grossUsdt / 2, 9);
    for (const leg of firstOnly.legs) {
      const twin = both.legs.find((l) => l.symbol === leg.symbol);
      expect(leg.notionalUsdt).toBeCloseTo(twin?.notionalUsdt ?? 0, 9);
    }
  });
});

describe('Сетка ребалансов при траншах', () => {
  it('каденция не дрейфует: 3 транша дают ровно 3 инстанта на 14 дней', () => {
    let count = 0;
    for (let day = 0; day < 14 * 40; day += 1) {
      if (isTrancheRebalanceDay(day * DAY, 14, 3)) count += 1;
    }
    // 40 циклов по 14 дней → ровно 3 инстанта на цикл, без накопления сдвига.
    expect(count).toBe(40 * 3);
  });

  it('каждая корзина живёт ровно rebalanceDays', () => {
    const days: number[] = [];
    for (let day = 0; day < 60; day += 1) {
      if (isTrancheRebalanceDay(day * DAY, 14, 3)) days.push(day);
    }
    // Корзина, заведённая на инстанте i, вытесняется на инстанте i+3.
    for (let i = 0; i + 3 < days.length; i += 1) {
      expect(days[i + 3] - days[i]).toBe(14);
    }
  });

  it('nextTrancheDay всегда строго вперёд и попадает на сетку', () => {
    let t = 0;
    for (let i = 0; i < 30; i += 1) {
      const next = nextTrancheDay(t, 14, 3);
      expect(next).toBeGreaterThan(t);
      expect(isTrancheRebalanceDay(next, 14, 3)).toBe(true);
      t = next;
    }
  });

  it('шаг сетки короче периода ребаланса ровно во столько раз, сколько траншей', () => {
    const days: number[] = [];
    for (let day = 0; day < 140; day += 1) {
      if (isTrancheRebalanceDay(day * DAY, 14, 7)) days.push(day);
    }
    expect(days.length).toBe(70);
    for (let i = 1; i < days.length; i += 1) {
      expect(days[i] - days[i - 1]).toBe(2);
    }
  });
});
