import {
  clampRiskPercent,
  nextRiskPercent,
  RiskLadder,
} from './risk-sizing.util';

const ladder: RiskLadder = {
  base: 1,
  min: 0.5,
  max: 2,
  winMult: 1.25,
  lossMult: 0.5,
};

describe('nextRiskPercent (anti-martingale)', () => {
  it('растит риск после прибыли и упирается в потолок', () => {
    let risk = ladder.base;
    for (let i = 0; i < 10; i++) {
      risk = nextRiskPercent({ prev: risk, realizedPnl: 12.5, ladder });
    }
    expect(risk).toBe(ladder.max);
  });

  it('первая прибыль даёт ровно winMult', () => {
    expect(nextRiskPercent({ prev: 1, realizedPnl: 1, ladder })).toBeCloseTo(
      1.25,
    );
  });

  it('убыток режет риск и не опускает ниже пола', () => {
    let risk = ladder.max;
    risk = nextRiskPercent({ prev: risk, realizedPnl: -5, ladder });
    expect(risk).toBeCloseTo(1);
    risk = nextRiskPercent({ prev: risk, realizedPnl: -5, ladder });
    expect(risk).toBe(ladder.min);
    risk = nextRiskPercent({ prev: risk, realizedPnl: -5, ladder });
    expect(risk).toBe(ladder.min);
  });

  it('нулевой PnL трактуется как убыток (консервативно)', () => {
    expect(nextRiskPercent({ prev: 1, realizedPnl: 0, ladder })).toBeCloseTo(
      0.5,
    );
  });

  it('битое сохранённое значение откатывается в границы лестницы', () => {
    expect(clampRiskPercent(NaN, ladder)).toBe(ladder.base);
    expect(clampRiskPercent(99, ladder)).toBe(ladder.max);
    expect(clampRiskPercent(0, ladder)).toBe(ladder.min);
  });
});
