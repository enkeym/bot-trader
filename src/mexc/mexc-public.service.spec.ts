import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { MexcPublicService } from './mexc-public.service';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const cfg = {
  get: () => 'https://api.mexc.com',
} as unknown as ConfigService;

describe('MexcPublicService.getKlines', () => {
  beforeEach(() => mockedAxios.get.mockReset());

  it('не разворачивает свечи (MEXC уже отдаёт старые→новые) и маппит интервал 4h→4h', async () => {
    const oldestFirst = [
      ['1000', '1', '1', '1', '1', '1', '1', '1'],
      ['2000', '2', '2', '2', '2', '1', '2', '2'],
      ['3000', '3', '3', '3', '3', '1', '3', '3'],
    ];
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: oldestFirst,
    } as never);

    const svc = new MexcPublicService(cfg);
    const res = await svc.getKlines({
      symbol: 'solusdt',
      interval: '4h',
      limit: 100,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.map((c) => c[0])).toEqual(['1000', '2000', '3000']);
    }
    const call = mockedAxios.get.mock.calls[0];
    const params = (call[1] as { params: Record<string, unknown> }).params;
    expect(params).toMatchObject({
      symbol: 'SOLUSDT',
      interval: '4h',
      limit: 100,
    });
  });

  it('маппит 1h→60m', async () => {
    mockedAxios.get.mockResolvedValue({ status: 200, data: [] } as never);
    const svc = new MexcPublicService(cfg);
    await svc.getKlines({ symbol: 'BTCUSDT', interval: '1h', limit: 10 });
    const params = (
      mockedAxios.get.mock.calls[0][1] as { params: Record<string, unknown> }
    ).params;
    expect(params.interval).toBe('60m');
  });

  it('ошибка биржи (не массив) → ok:false', async () => {
    mockedAxios.get.mockResolvedValue({
      status: 400,
      data: { code: -1121, msg: 'Invalid symbol.' },
    } as never);
    const svc = new MexcPublicService(cfg);
    const res = await svc.getKlines({
      symbol: 'BTCUSDT',
      interval: '1h',
      limit: 10,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe('Invalid symbol.');
  });
});
