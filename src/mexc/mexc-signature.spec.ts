import { createHmac } from 'crypto';
import { signMexc, toQueryString } from './mexc-spot.service';
import { parseSpotExchangeFill } from '../order/balance-telegram.format';

describe('signMexc', () => {
  const secret = 'test-secret';

  it('соответствует HMAC_SHA256(secret, queryString)', () => {
    const qs = 'symbol=BTCUSDT&side=BUY&type=MARKET&timestamp=1700000000000';
    const expected = createHmac('sha256', secret).update(qs).digest('hex');
    expect(signMexc(secret, qs)).toBe(expected);
  });

  it('детерминирован и чувствителен к каждому входу', () => {
    const base = signMexc(secret, 'a=1');
    expect(signMexc(secret, 'a=1')).toBe(base);
    expect(signMexc('other', 'a=1')).not.toBe(base);
    expect(signMexc(secret, 'a=2')).not.toBe(base);
  });

  it('возвращает hex в нижнем регистре (64 символа)', () => {
    expect(signMexc(secret, 'a=1')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('toQueryString', () => {
  it('склеивает пары через & в порядке ключей', () => {
    expect(
      toQueryString({ symbol: 'BTCUSDT', side: 'BUY', orderId: '1' }),
    ).toBe('symbol=BTCUSDT&side=BUY&orderId=1');
  });
});

describe('MEXC fill normalization contract', () => {
  it('parseSpotExchangeFill читает нормализованный ответ MEXC', () => {
    // MexcSpotService.placeMarketOrder кладёт cumExecQty→executedQty,
    // cumExecValue→cummulativeQuoteQty. parseSpotExchangeFill должен их прочитать.
    const normalized = {
      orderId: 'x',
      executedQty: '0.5',
      cummulativeQuoteQty: '75',
      avgPrice: '150',
      status: 'FILLED',
    };
    const r = parseSpotExchangeFill(normalized);
    expect(r.baseQty).toBeCloseTo(0.5, 8);
    expect(r.quoteQty).toBeCloseTo(75, 8);
  });
});
