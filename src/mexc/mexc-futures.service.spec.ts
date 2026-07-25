import 'reflect-metadata';
import { createHmac } from 'crypto';
import axios from 'axios';
import type { ConfigService } from '@nestjs/config';
import {
  MexcFuturesService,
  signMexcContract,
  toContractQueryString,
} from './mexc-futures.service';
import { FuturesExecutionMode } from '../config/env.validation';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

function makeConfig(over: Record<string, unknown> = {}): ConfigService {
  const map: Record<string, unknown> = {
    'futures.baseUrl': 'https://contract.mexc.com',
    'futures.apiKey': 'key',
    'futures.apiSecret': 'secret',
    'futures.executionMode': FuturesExecutionMode.LIVE,
    ...over,
  };
  return { get: <T>(k: string): T | undefined => map[k] as T } as ConfigService;
}

/** Успешный конверт contract API. */
function okEnvelope(data: unknown) {
  return { status: 200, headers: {}, data: { success: true, code: 0, data } };
}

describe('signMexcContract / toContractQueryString', () => {
  it('подпись = HMAC_SHA256(secret, apiKey + reqTime + paramString)', () => {
    const payload = 'key1700000000000symbol=BTC_USDT';
    expect(signMexcContract('secret', payload)).toBe(
      createHmac('sha256', 'secret').update(payload).digest('hex'),
    );
  });

  it('query-строка сортируется по ключу и выбрасывает пустые значения', () => {
    expect(
      toContractQueryString({ symbol: 'BTC_USDT', end: 2, start: 1, x: null }),
    ).toBe('end=2&start=1&symbol=BTC_USDT');
  });
});

describe('MexcFuturesService', () => {
  beforeEach(() => jest.clearAllMocks());

  it('getContractDetail разбирает спеки контракта', async () => {
    mockedAxios.request.mockResolvedValueOnce(
      okEnvelope({
        symbol: 'ETH_USDT',
        contractSize: 0.01,
        priceUnit: 0.01,
        volUnit: 1,
        minVol: 1,
        maxVol: 1_000_000,
        maxLeverage: 200,
      }),
    );
    const svc = new MexcFuturesService(makeConfig());
    const r = await svc.getContractDetail('ETH_USDT');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.detail.contractSize).toBe(0.01);
    expect(r.detail.minVol).toBe(1);
  });

  it('getKlines переводит колонки и СЕКУНДЫ в миллисекунды', async () => {
    // Формат contract API — колонки, а не массив массивов. Время в секундах:
    // забытое ×1000 увело бы весь lookback на полвека назад.
    mockedAxios.request.mockResolvedValueOnce(
      okEnvelope({
        time: [1_700_000_000, 1_700_086_400],
        open: [100, 110],
        high: [120, 130],
        low: [90, 100],
        close: [110, 120],
        vol: [1, 2],
      }),
    );
    const svc = new MexcFuturesService(makeConfig());
    const r = await svc.getKlines('BTC_USDT', '1d', 10);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.candles).toHaveLength(2);
    expect(r.candles[0].openTime).toBe(1_700_000_000_000);
    expect(r.candles[1].close).toBe(120);
  });

  it('getKlines режет хвостом до limit', async () => {
    mockedAxios.request.mockResolvedValueOnce(
      okEnvelope({
        time: [1, 2, 3, 4],
        open: [1, 2, 3, 4],
        high: [1, 2, 3, 4],
        low: [1, 2, 3, 4],
        close: [1, 2, 3, 4],
        vol: [0, 0, 0, 0],
      }),
    );
    const svc = new MexcFuturesService(makeConfig());
    const r = await svc.getKlines('BTC_USDT', '1d', 2);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.candles.map((c) => c.close)).toEqual([3, 4]);
  });

  it('getPositions выбрасывает нулевые остатки и читает сторону', async () => {
    mockedAxios.request.mockResolvedValueOnce(
      okEnvelope([
        {
          positionId: 1,
          symbol: 'BTC_USDT',
          positionType: 1,
          holdVol: 10,
          holdAvgPrice: 50000,
          leverage: 3,
          liquidatePrice: 30000,
          realised: 5,
        },
        {
          positionId: 2,
          symbol: 'ETH_USDT',
          positionType: 2,
          holdVol: 0,
          holdAvgPrice: 3000,
          leverage: 3,
        },
      ]),
    );
    const svc = new MexcFuturesService(makeConfig());
    const r = await svc.getPositions();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.positions).toHaveLength(1);
    expect(r.positions[0]).toMatchObject({
      symbol: 'BTC_USDT',
      side: 'long',
      contracts: 10,
      positionId: 1,
    });
  });

  it('getAssets берёт именно USDT-кошелёк', async () => {
    mockedAxios.request.mockResolvedValueOnce(
      okEnvelope([
        { currency: 'BTC', equity: 1, availableBalance: 1 },
        { currency: 'USDT', equity: 1234.5, availableBalance: 1000 },
      ]),
    );
    const svc = new MexcFuturesService(makeConfig());
    const r = await svc.getAssets();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.assets.equityUsdt).toBe(1234.5);
    expect(r.assets.availableUsdt).toBe(1000);
  });

  it('приватный запрос подписан заголовками, а не query-параметром', async () => {
    mockedAxios.request.mockResolvedValueOnce(
      okEnvelope([{ currency: 'USDT', equity: 1, availableBalance: 1 }]),
    );
    const svc = new MexcFuturesService(makeConfig());
    await svc.getAssets();
    const cfg = mockedAxios.request.mock.calls[0][0] as {
      headers?: Record<string, string>;
      url?: string;
    };
    expect(cfg.headers?.ApiKey).toBe('key');
    expect(cfg.headers?.['Request-Time']).toMatch(/^\d+$/);
    expect(cfg.headers?.Signature).toMatch(/^[0-9a-f]{64}$/);
    expect(cfg.url).not.toContain('signature=');
  });

  it('коды сторон: открыть лонг=1, закрыть лонг=4, открыть шорт=3, закрыть шорт=2', async () => {
    // Перепутанный код здесь открывает позицию в противоположную сторону
    // вместо закрытия — поэтому проверяем все четыре комбинации явно.
    const svc = new MexcFuturesService(makeConfig());
    const expected: Array<['long' | 'short', 'open' | 'close', number]> = [
      ['long', 'open', 1],
      ['long', 'close', 4],
      ['short', 'open', 3],
      ['short', 'close', 2],
    ];
    for (const [side, action, code] of expected) {
      mockedAxios.request.mockResolvedValueOnce(okEnvelope('order-1'));
      const r = await svc.submitOrder({
        symbol: 'BTC_USDT',
        side,
        action,
        contracts: 5,
        type: 'market',
        leverage: 3,
      });
      expect(r.ok).toBe(true);
      const cfg = mockedAxios.request.mock.calls.at(-1)?.[0] as {
        data?: Record<string, unknown>;
      };
      expect(cfg.data).toMatchObject({ side: code, type: 5, vol: 5 });
    }
  });

  it('PAPER не отправляет ордер на биржу и не требует ключей', async () => {
    const svc = new MexcFuturesService(
      makeConfig({
        'futures.executionMode': FuturesExecutionMode.PAPER,
        'futures.apiKey': '',
        'futures.apiSecret': '',
      }),
    );
    const r = await svc.submitOrder({
      symbol: 'BTC_USDT',
      side: 'long',
      action: 'open',
      contracts: 5,
      type: 'market',
      leverage: 3,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.orderId).toMatch(/^paper-/);
    expect(mockedAxios.request.mock.calls).toHaveLength(0);

    const lev = await svc.setLeverage('BTC_USDT', 3, 'long');
    expect(lev.ok).toBe(true);
    expect(mockedAxios.request.mock.calls).toHaveLength(0);
  });

  it('без ключей приватное чтение отказывает явным кодом, а не молча нулём', async () => {
    const svc = new MexcFuturesService(
      makeConfig({ 'futures.apiKey': '', 'futures.apiSecret': '' }),
    );
    const r = await svc.getAssets();
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBe('futures_keys_missing');
    expect(mockedAxios.request.mock.calls).toHaveLength(0);
  });

  it('ошибка биржи (success=false) превращается в result-ошибку', async () => {
    mockedAxios.request.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: {
        success: false,
        code: 602,
        message: 'Signature verification failed',
      },
    });
    const svc = new MexcFuturesService(makeConfig());
    const r = await svc.getPositions();
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe(602);
    expect(r.error).toMatch(/Signature/);
  });

  it('code 510 при HTTP 200 тоже взводит паузу', async () => {
    // Проверено вживую: contract API отдаёт «too frequent» как HTTP 200 с
    // code=510, а не 429 — без этой ветки цикл по 27 символам долбил бы биржу.
    mockedAxios.request.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: {
        success: false,
        code: 510,
        message: 'Requests are too frequent, please try again later',
      },
    });
    const svc = new MexcFuturesService(makeConfig());
    await svc.getTicker('BTC_USDT');
    const second = await svc.getTicker('ETH_USDT');
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error).toMatch(/rate-limit/);
    expect(mockedAxios.request.mock.calls).toHaveLength(1);
  });

  it('limit без цены и нулевой объём отклоняются до сети', async () => {
    const svc = new MexcFuturesService(makeConfig());
    const noPrice = await svc.submitOrder({
      symbol: 'BTC_USDT',
      side: 'long',
      action: 'open',
      contracts: 1,
      type: 'limit',
      leverage: 3,
    });
    expect(noPrice.ok).toBe(false);
    const zeroVol = await svc.submitOrder({
      symbol: 'BTC_USDT',
      side: 'long',
      action: 'open',
      contracts: 0,
      type: 'market',
      leverage: 3,
    });
    expect(zeroVol.ok).toBe(false);
    expect(mockedAxios.request.mock.calls).toHaveLength(0);
  });

  it('429 включает паузу: следующий запрос не идёт в сеть', async () => {
    mockedAxios.request.mockResolvedValueOnce({
      status: 429,
      headers: { 'retry-after': '30' },
      data: {},
    });
    const svc = new MexcFuturesService(makeConfig());
    const first = await svc.getTicker('BTC_USDT');
    expect(first.ok).toBe(false);
    const second = await svc.getTicker('BTC_USDT');
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error).toMatch(/rate-limit/);
    expect(mockedAxios.request.mock.calls).toHaveLength(1);
  });
});
