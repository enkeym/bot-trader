import { createHmac } from 'crypto';
import { signBybit, toQueryString } from './bybit-spot.service';
import { parseSpotExchangeFill } from '../order/balance-telegram.format';

describe('signBybit', () => {
  const secret = 'test-secret';
  const apiKey = 'test-key';
  const recvWindow = 5000;
  const ts = 1700000000000;

  it('соответствует HMAC_SHA256(secret, ts+key+recvWindow+payload)', () => {
    const payload = 'category=spot&symbol=BTCUSDT';
    const expected = createHmac('sha256', secret)
      .update(`${ts}${apiKey}${recvWindow}${payload}`)
      .digest('hex');
    expect(signBybit(secret, ts, apiKey, recvWindow, payload)).toBe(expected);
  });

  it('детерминирован и чувствителен к каждому входу', () => {
    const base = signBybit(secret, ts, apiKey, recvWindow, 'a=1');
    expect(signBybit(secret, ts, apiKey, recvWindow, 'a=1')).toBe(base);
    expect(signBybit('other', ts, apiKey, recvWindow, 'a=1')).not.toBe(base);
    expect(signBybit(secret, ts + 1, apiKey, recvWindow, 'a=1')).not.toBe(base);
    expect(signBybit(secret, ts, 'k2', recvWindow, 'a=1')).not.toBe(base);
    expect(signBybit(secret, ts, apiKey, 6000, 'a=1')).not.toBe(base);
    expect(signBybit(secret, ts, apiKey, recvWindow, 'a=2')).not.toBe(base);
  });

  it('возвращает hex в нижнем регистре (64 символа)', () => {
    expect(signBybit(secret, ts, apiKey, recvWindow, 'a=1')).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });
});

describe('toQueryString', () => {
  it('склеивает пары через & в порядке ключей', () => {
    expect(
      toQueryString({ category: 'spot', symbol: 'BTCUSDT', orderId: '1' }),
    ).toBe('category=spot&symbol=BTCUSDT&orderId=1');
  });
});

describe('Bybit fill normalization contract', () => {
  it('parseSpotExchangeFill читает нормализованный ответ Bybit', () => {
    // BybitSpotService.placeMarketOrder кладёт cumExecQty→executedQty,
    // cumExecValue→cummulativeQuoteQty. parseSpotExchangeFill должен их прочитать.
    const normalized = {
      orderId: 'x',
      executedQty: '0.5',
      cummulativeQuoteQty: '75',
      avgPrice: '150',
      status: 'Filled',
    };
    const r = parseSpotExchangeFill(normalized);
    expect(r.baseQty).toBeCloseTo(0.5, 8);
    expect(r.quoteQty).toBeCloseTo(75, 8);
  });
});
