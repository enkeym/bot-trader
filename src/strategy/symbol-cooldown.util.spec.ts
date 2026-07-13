import { computeSymbolCooldownUntil } from './symbol-cooldown.util';

const base = {
  now: 1_000_000,
  reentryCooldownMs: 900_000,
  lossCooldownMs: 3_600_000,
};

describe('computeSymbolCooldownUntil', () => {
  it('прибыль → короткий нейтральный cooldown', () => {
    expect(computeSymbolCooldownUntil({ ...base, realizedPnl: 12.5 })).toBe(
      base.now + base.reentryCooldownMs,
    );
  });

  it('убыток → длинный бан', () => {
    expect(computeSymbolCooldownUntil({ ...base, realizedPnl: -5 })).toBe(
      base.now + base.lossCooldownMs,
    );
  });

  it('безубыток (pnl=0) → короткий нейтральный cooldown, не длинный бан', () => {
    expect(computeSymbolCooldownUntil({ ...base, realizedPnl: 0 })).toBe(
      base.now + base.reentryCooldownMs,
    );
  });

  it('NaN трактуется как убыток (консервативно)', () => {
    expect(computeSymbolCooldownUntil({ ...base, realizedPnl: NaN })).toBe(
      base.now + base.lossCooldownMs,
    );
  });
});
