import {
  AiExitMultipliers,
  clampAiExitParams,
  clampRiskPercent,
  nextRiskPercent,
  RiskLadder,
  riskSizingDenominatorPercent,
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

describe('riskSizingDenominatorPercent (P1-2: издержки в риск-модели)', () => {
  it('добавляет комиссии круга и буфер слиппеджа к slPercent', () => {
    expect(
      riskSizingDenominatorPercent({
        slPercent: 0.74,
        roundtripFeePercent: 0.2,
        slippageBufferPercent: 0.1,
      }),
    ).toBeCloseTo(1.04);
  });

  it('узкий стоп: издержки поднимают знаменатель на ~40% → объём меньше', () => {
    const bare = riskSizingDenominatorPercent({
      slPercent: 0.74,
      roundtripFeePercent: 0,
      slippageBufferPercent: 0,
    });
    const withCosts = riskSizingDenominatorPercent({
      slPercent: 0.74,
      roundtripFeePercent: 0.2,
      slippageBufferPercent: 0.1,
    });
    // Объём ∝ 1/знаменатель → больший знаменатель = меньший объём.
    expect(withCosts).toBeGreaterThan(bare);
    expect(bare / withCosts).toBeCloseTo(0.7115, 3);
  });

  it('невалидные/отрицательные издержки игнорируются', () => {
    expect(
      riskSizingDenominatorPercent({
        slPercent: 1.5,
        roundtripFeePercent: NaN,
        slippageBufferPercent: -1,
      }),
    ).toBe(1.5);
  });
});

describe('clampAiExitParams (P2-3: ИИ предлагает, код зажимает)', () => {
  const defaults: AiExitMultipliers = {
    slAtrMult: 1.0,
    tp1AtrMult: 1.5,
    tp2AtrMult: 3.5,
  };

  it('нет предложений (все null) → дефолты, applied=false', () => {
    const r = clampAiExitParams({
      proposed: { slAtrMult: null, tp1AtrMult: null, tp2AtrMult: null },
      defaults,
    });
    expect(r).toEqual({ ...defaults, applied: false });
  });

  it('валидная тройка → применяется как есть', () => {
    const r = clampAiExitParams({
      proposed: { slAtrMult: 2.0, tp1AtrMult: 3.0, tp2AtrMult: 4.5 },
      defaults,
    });
    expect(r.applied).toBe(true);
    expect(r.slAtrMult).toBe(2.0);
    expect(r.tp1AtrMult).toBe(3.0);
    expect(r.tp2AtrMult).toBe(4.5);
  });

  it('слишком узкий SL (0.2) зажимается к нижней границе 1.0', () => {
    const r = clampAiExitParams({
      proposed: { slAtrMult: 0.2, tp1AtrMult: null, tp2AtrMult: null },
      defaults,
    });
    expect(r.slAtrMult).toBe(1.0);
  });

  it('слишком широкий SL (5.0) зажимается к верхней границе 2.5, но ломает R:R → откат', () => {
    // sl=2.5, tp1(default 1.5) < sl*1.2=3.0 → инвариант нарушен → полный откат.
    const r = clampAiExitParams({
      proposed: { slAtrMult: 5.0, tp1AtrMult: null, tp2AtrMult: null },
      defaults,
    });
    expect(r).toEqual({ ...defaults, applied: false });
  });

  it('tp1 ≥ tp2 → полный откат к дефолтам', () => {
    const r = clampAiExitParams({
      proposed: { slAtrMult: 1.5, tp1AtrMult: 3.0, tp2AtrMult: 2.5 },
      defaults,
    });
    expect(r).toEqual({ ...defaults, applied: false });
  });

  it('мусорные значения (NaN) трактуются как null для своего поля', () => {
    const r = clampAiExitParams({
      proposed: { slAtrMult: NaN, tp1AtrMult: 2.0, tp2AtrMult: 4.0 },
      defaults,
    });
    // sl=default 1.0, tp1=2.0, tp2=4.0; tp1>=sl*1.2 (1.2) и tp1<tp2 → ok.
    expect(r.applied).toBe(true);
    expect(r.slAtrMult).toBe(1.0);
    expect(r.tp1AtrMult).toBe(2.0);
    expect(r.tp2AtrMult).toBe(4.0);
  });
});
