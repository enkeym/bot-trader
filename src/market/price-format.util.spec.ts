import { fmtPrice } from './price-format.util';

describe('fmtPrice', () => {
  it('цены ≥ 1 — привычные 2 знака', () => {
    expect(fmtPrice(123.456)).toBe('123.46');
    expect(fmtPrice(1)).toBe('1.00');
    expect(fmtPrice(60250.1)).toBe('60250.10');
  });

  it('дешёвые монеты не превращаются в 0.00 (баг toFixed(2))', () => {
    expect(fmtPrice(0.0000123)).toBe('0.0000123');
    expect(fmtPrice(0.00001234567)).toBe('0.000012346');
    expect(fmtPrice(0.5)).toBe('0.5');
    expect(fmtPrice(0.987654)).toBe('0.98765');
  });

  it('разные низкие цены дают разные строки (ключ кэша ИИ различает сетапы)', () => {
    expect(fmtPrice(0.0000123)).not.toBe(fmtPrice(0.0000125));
  });

  it('краевые значения', () => {
    expect(fmtPrice(0)).toBe('0');
    expect(fmtPrice(NaN)).toBe('—');
    expect(fmtPrice(Infinity)).toBe('—');
    expect(fmtPrice(-0.0000123)).toBe('-0.0000123');
    expect(fmtPrice(-2.5)).toBe('-2.50');
  });
});
