import { ConfigService } from '@nestjs/config';
import { AiDecisionService } from '../ai/ai-decision.service';
import { DeepSeekService } from '../ai/deepseek.service';
import { AuditService } from '../audit/audit.service';
import { CapitalService } from '../capital/capital.service';
import { DrizzleService } from '../drizzle/drizzle.service';
import { MexcSpotService } from '../mexc/mexc-spot.service';
import { OrderIntentService } from './order-intent.service';
import { RegimeService } from '../strategy/regime.service';
import { RiskService } from '../risk/risk.service';
import { SimulationService } from './simulation.service';
import { SpotPositionService } from './spot-position.service';
import { SymbolScannerService } from '../strategy/symbol-scanner.service';

/**
 * EXIT_RISK_FIX (2026-07-20): хард-стопы (stop_loss/emergency_drawdown) должны
 * пытаться исполниться даже при активном sell-backoff — иначе транзиентный сбой
 * SELL глушил бы свежий стоп-лосс на обвале до 60 минут. Мягкие выходы
 * (time_stop и пр.) под backoff по-прежнему подавляются.
 */

const SYMBOL = 'FOOUSDT';

function makeSim(p: {
  config?: Record<string, unknown>;
  balancesOk?: boolean;
}) {
  const audits: string[] = [];
  let balancesCalls = 0;

  const config = {
    get: (key: string) => p.config?.[key],
  } as unknown as ConfigService;

  const audit = {
    log: (_lvl: string, action: string) => {
      audits.push(action);
      return Promise.resolve();
    },
  } as unknown as AuditService;

  const binanceSpot = {
    getAccountBalances: () => {
      balancesCalls += 1;
      // ok:false → метод выходит сразу после гейта backoff (managementFailed),
      // но сам факт вызова доказывает, что хард-стоп прошёл мимо backoff.
      return Promise.resolve(
        p.balancesOk === true
          ? { ok: true, balances: [] }
          : { ok: false, error: 'stub' },
      );
    },
  } as unknown as MexcSpotService;

  const sim = new SimulationService(
    {} as RiskService,
    {} as OrderIntentService,
    audit,
    config,
    {} as DrizzleService,
    binanceSpot,
    {} as RegimeService,
    {} as DeepSeekService,
    {} as AiDecisionService,
    {} as SymbolScannerService,
    {} as CapitalService,
    {} as SpotPositionService,
  );

  // Взводим активный backoff для символа (приватное состояние реестра неудач SELL).
  (
    sim as unknown as {
      sellFailureState: Map<
        string,
        { count: number; nextAttemptAt: number; alerted: boolean }
      >;
    }
  ).sellFailureState.set(SYMBOL, {
    count: 5,
    nextAttemptAt: Date.now() + 300_000,
    alerted: true,
  });

  return {
    sim,
    audits,
    balancesCalls: () => balancesCalls,
  };
}

interface ManageParams {
  symbol: string;
  spotBaseUrl: string;
  isTestnet: boolean;
  executionMode: string | undefined;
  markPrice: number;
  peakMark: number;
  tracked: number;
  avgEntry: number;
  avgFillPrice: number;
  tpPrice: number;
  slPrice: number;
  tp1Price: number;
  tp2Price: number;
  tp1Done: boolean;
  initialStopDist: number;
  trailStop: number;
  baseAsset: string;
  quoteAsset: string;
  lot: { minQty: number; stepSize: number };
  minNotionalQuote: number;
  positionOpenedAt: Date | null;
  timeStopExtensionUsed: boolean;
  isFullTick: boolean;
}

function baseParams(over: Partial<ManageParams>): ManageParams {
  return {
    symbol: SYMBOL,
    spotBaseUrl: 'https://api.mexc.com',
    isTestnet: false,
    executionMode: undefined,
    markPrice: 100,
    peakMark: 100,
    tracked: 1,
    avgEntry: 100,
    avgFillPrice: 100,
    tpPrice: 0,
    slPrice: 95,
    tp1Price: 102,
    tp2Price: 110,
    tp1Done: false,
    initialStopDist: 5,
    trailStop: 0,
    baseAsset: 'FOO',
    quoteAsset: 'USDT',
    lot: { minQty: 0, stepSize: 0 },
    minNotionalQuote: 0,
    positionOpenedAt: null,
    timeStopExtensionUsed: false,
    isFullTick: true,
    ...over,
  };
}

// Приватный метод — вызываем через приведение типа.
function callManage(sim: SimulationService, params: ManageParams) {
  return (
    sim as unknown as {
      manageOpenPosition: (p: ManageParams) => Promise<unknown>;
    }
  ).manageOpenPosition(params);
}

describe('sell-backoff: хард-стопы минуют backoff', () => {
  it('stop_loss при активном backoff → попытка SELL (backoff не подавляет)', async () => {
    const s = makeSim({
      config: {
        'strategy.spotTakerFeePercent': 0.1,
        'strategy.minNetTpPercent': 0.5,
        'mexc.roundtripEmergencyDrawdownPercent': 4.5,
        'strategy.trailDistMultAfterTp1': 1.2,
      },
    });
    // markPrice ниже slPrice → stop_loss.
    await callManage(s.sim, baseParams({ markPrice: 94 }));

    expect(s.audits).not.toContain('sell_backoff_active');
    // Дошли до получения баланса — значит гейт backoff пройден.
    expect(s.balancesCalls()).toBe(1);
  });

  it('emergency_drawdown при активном backoff → попытка SELL', async () => {
    const s = makeSim({
      config: {
        'strategy.spotTakerFeePercent': 0.1,
        'strategy.minNetTpPercent': 0.5,
        'mexc.roundtripEmergencyDrawdownPercent': 4.5,
        'strategy.trailDistMultAfterTp1': 1.2,
      },
    });
    // Цена выше SL (нет stop_loss), но просадка от пика > emergencyPct (~7.8%).
    await callManage(
      s.sim,
      baseParams({ markPrice: 97, slPrice: 90, peakMark: 130 }),
    );

    expect(s.audits).not.toContain('sell_backoff_active');
    expect(s.balancesCalls()).toBe(1);
  });

  it('мягкий выход (time_stop) при активном backoff → подавлён', async () => {
    const s = makeSim({
      config: {
        'strategy.spotTakerFeePercent': 0.1,
        'strategy.minNetTpPercent': 0.5,
        'mexc.roundtripEmergencyDrawdownPercent': 4.5,
        'strategy.trailDistMultAfterTp1': 1.2,
        'strategy.timeStopHours': 8,
      },
    });
    // markPrice = entry: ни SL, ни emergency, ни TP не срабатывают; позиция старая
    // → evaluateTimeAndRotationExit вернёт time_stop (мягкий выход).
    await callManage(
      s.sim,
      baseParams({
        markPrice: 100,
        positionOpenedAt: new Date(Date.now() - 100 * 3_600_000),
      }),
    );

    expect(s.audits).toContain('sell_backoff_active');
    // До баланса не дошли — backoff подавил мягкий выход.
    expect(s.balancesCalls()).toBe(0);
  });
});
