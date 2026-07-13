import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { BybitPublicService } from './bybit-public.service';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const cfg = {
  get: () => 'https://api.bybit.com',
} as unknown as ConfigService;

describe('BybitPublicService.getKlines', () => {
  beforeEach(() => mockedAxios.get.mockReset());

  it('разворачивает свечи новые→старые в старые→новые и маппит интервал 4h→240', async () => {
    // Bybit отдаёт свечи новыми первыми.
    const newestFirst = [
      ['3000', '3', '3', '3', '3', '1', '3'],
      ['2000', '2', '2', '2', '2', '1', '2'],
      ['1000', '1', '1', '1', '1', '1', '1'],
    ];
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { retCode: 0, retMsg: 'OK', result: { list: newestFirst } },
    } as never);

    const svc = new BybitPublicService(cfg);
    const res = await svc.getKlines({
      symbol: 'solusdt',
      interval: '4h',
      limit: 100,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      // Старые→новые: openTime по возрастанию.
      expect(res.data.map((c) => c[0])).toEqual(['1000', '2000', '3000']);
    }
    const call = mockedAxios.get.mock.calls[0];
    const params = (call[1] as { params: Record<string, unknown> }).params;
    expect(params).toMatchObject({
      category: 'spot',
      symbol: 'SOLUSDT',
      interval: '240',
      limit: 100,
    });
  });

  it('маппит 1h→60', async () => {
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { retCode: 0, retMsg: 'OK', result: { list: [] } },
    } as never);
    const svc = new BybitPublicService(cfg);
    await svc.getKlines({ symbol: 'BTCUSDT', interval: '1h', limit: 10 });
    const params = (
      mockedAxios.get.mock.calls[0][1] as { params: Record<string, unknown> }
    ).params;
    expect(params.interval).toBe('60');
  });

  it('retCode != 0 → ok:false', async () => {
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { retCode: 10001, retMsg: 'bad', result: {} },
    } as never);
    const svc = new BybitPublicService(cfg);
    const res = await svc.getKlines({
      symbol: 'BTCUSDT',
      interval: '1h',
      limit: 10,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe('bad');
  });
});
