import { ConfigService } from '@nestjs/config';
import { BybitSpotService } from '../bybit/bybit-spot.service';
import { CapitalService } from '../capital/capital.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { RiskService } from './risk.service';

type EquityResult =
  | { ok: true; equityUsdt: number }
  | { ok: false; error: string };

const makeRisk = (p: {
  maxDrawdownPercent: number;
  baseline: number | null;
  equityResults: EquityResult[];
}) => {
  const config = {
    get: (key: string) =>
      key === 'autoTrade.maxEquityDrawdownPercent'
        ? p.maxDrawdownPercent
        : undefined,
  } as unknown as ConfigService;
  const capital = {
    getBaselineUsdt: () => Promise.resolve(p.baseline),
  } as unknown as CapitalService;
  const queue = [...p.equityResults];
  const spot = {
    getSpotEquityUsdt: () =>
      Promise.resolve(queue.shift() ?? { ok: false, error: 'exhausted' }),
  } as unknown as BybitSpotService;
  const drizzle = {} as DrizzleService;
  return new RiskService(config, drizzle, spot, capital);
};

describe('RiskService.checkAutotradeCircuitBreakers', () => {
  it('просадка ниже порога → блокировка с цифрами для алерта', async () => {
    const risk = makeRisk({
      maxDrawdownPercent: 15,
      baseline: 1000,
      equityResults: [{ ok: true, equityUsdt: 800 }],
    });
    const res = await risk.checkAutotradeCircuitBreakers();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('equity_drawdown_vs_baseline');
      expect(res.details).toEqual({
        baselineUsdt: 1000,
        equityUsdt: 800,
        floorUsdt: 850,
        maxDrawdownPercent: 15,
      });
    }
  });

  it('эквити выше порога → ok', async () => {
    const risk = makeRisk({
      maxDrawdownPercent: 15,
      baseline: 1000,
      equityResults: [{ ok: true, equityUsdt: 900 }],
    });
    expect((await risk.checkAutotradeCircuitBreakers()).ok).toBe(true);
  });

  it('банк не введён → проверка пропускается (гейт закрывает входы отдельно)', async () => {
    const risk = makeRisk({
      maxDrawdownPercent: 15,
      baseline: null,
      equityResults: [],
    });
    expect((await risk.checkAutotradeCircuitBreakers()).ok).toBe(true);
  });

  it('fail-closed: 3 подряд ошибки API → equity_check_failed', async () => {
    const err: EquityResult = { ok: false, error: 'timeout' };
    const risk = makeRisk({
      maxDrawdownPercent: 15,
      baseline: 1000,
      equityResults: [err, err, err, err],
    });
    expect((await risk.checkAutotradeCircuitBreakers()).ok).toBe(true);
    expect((await risk.checkAutotradeCircuitBreakers()).ok).toBe(true);
    const third = await risk.checkAutotradeCircuitBreakers();
    expect(third.ok).toBe(false);
    if (!third.ok) expect(third.reason).toBe('equity_check_failed');
  });

  it('успешный ответ сбрасывает счётчик ошибок', async () => {
    const err: EquityResult = { ok: false, error: 'timeout' };
    const okRes: EquityResult = { ok: true, equityUsdt: 990 };
    const risk = makeRisk({
      maxDrawdownPercent: 15,
      baseline: 1000,
      equityResults: [err, err, okRes, err, err],
    });
    await risk.checkAutotradeCircuitBreakers(); // 1-я ошибка
    await risk.checkAutotradeCircuitBreakers(); // 2-я ошибка
    expect((await risk.checkAutotradeCircuitBreakers()).ok).toBe(true); // успех — сброс
    await risk.checkAutotradeCircuitBreakers(); // снова 1-я ошибка
    // 2-я ошибка после сброса — ещё не порог
    expect((await risk.checkAutotradeCircuitBreakers()).ok).toBe(true);
  });
});
