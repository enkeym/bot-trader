import type { ConfigService } from '@nestjs/config';

/**
 * Значения стратегии — копия боевого .env на момент бэктеста. Единый источник:
 * меняешь тут — меняется и вход (через fake ConfigService для RegimeService),
 * и геометрия выхода (движок читает EXIT напрямую). Держи синхронно с .env.
 */
export const STRATEGY = {
  emaFast: 20,
  emaSlow: 50,
  emaLong: 200,
  atrPeriod: 14,
  atrSlMult: 1.5,
  atrTp1Mult: 2.0,
  atrTp2Mult: 3.5,
  tp1SellFraction: 0.5,
  atrTrailActivationMult: 0.7,
  trailDistMultBeforeTp1: 1.0,
  trailDistMultAfterTp1: 1.2,
  swingLookback4h: 12,
  minAtrPercent: 0.8,
  volumeConfirmation: true,
  ema50Slope4hLookback: 6,
  pullbackEmaBufferPct: 0.25,
  maxSlPercent: 3.0,
  minScore: 55,
  breakoutLookback: 20,
  momentumEntryEnabled: true,
  maxEntryReturn24hPct: 8,
  maxEntryAboveEma20Atr: 1.5,
  rsiEntryMax: 70,
  minEntryAdx: 20,
  momentumLookback: 24,
  // выходы
  spotTakerFeePercent: 0.1,
  minNetTpPercent: 0.5,
  emergencyFloorPct: 4.5,
  // Переключаемы через env для экспериментов (дефолт = боевой .env).
  timeStopHours: Number(process.env.BT_TIMESTOP_HOURS ?? 8),
  givebackEnabled: (process.env.BT_GIVEBACK ?? 'true') === 'true',
  givebackActivationR: 0.5,
} as const;

/**
 * Fake ConfigService: RegimeService дергает только config.get(key). Отдаём те же
 * значения, что и .env, чтобы evaluateBuySetup работал буква-в-букву как в проде.
 * maxKlineAgeMinutes=0 — гейт stale_klines выключен (в бэктесте свечи «старые»).
 */
export function makeConfigService(): ConfigService {
  const map: Record<string, number | boolean | string> = {
    'strategy.emaFast': STRATEGY.emaFast,
    'strategy.emaSlow': STRATEGY.emaSlow,
    'strategy.emaLong': STRATEGY.emaLong,
    'strategy.atrPeriod': STRATEGY.atrPeriod,
    'strategy.atrSlMult': STRATEGY.atrSlMult,
    'strategy.atrTp1Mult': STRATEGY.atrTp1Mult,
    'strategy.atrTp2Mult': STRATEGY.atrTp2Mult,
    'strategy.swingLookback4h': STRATEGY.swingLookback4h,
    'strategy.minAtrPercent': STRATEGY.minAtrPercent,
    'strategy.maxKlineAgeMinutes': 0,
    'strategy.volumeConfirmation': STRATEGY.volumeConfirmation,
    'strategy.ema50Slope4hLookback': STRATEGY.ema50Slope4hLookback,
    'strategy.pullbackEmaBufferPct': STRATEGY.pullbackEmaBufferPct,
    'strategy.maxSlPercent': STRATEGY.maxSlPercent,
    'strategy.minScore': STRATEGY.minScore,
    'strategy.breakoutLookback': STRATEGY.breakoutLookback,
    'strategy.momentumEntryEnabled': STRATEGY.momentumEntryEnabled,
    'strategy.maxEntryReturn24hPct': STRATEGY.maxEntryReturn24hPct,
    'strategy.maxEntryAboveEma20Atr': STRATEGY.maxEntryAboveEma20Atr,
    'strategy.rsiEntryMax': STRATEGY.rsiEntryMax,
    'strategy.minEntryAdx': STRATEGY.minEntryAdx,
    'scanner.momentumLookback': STRATEGY.momentumLookback,
  };
  const get = <T>(key: string): T | undefined => map[key] as T | undefined;
  return { get } as unknown as ConfigService;
}

/** Ликвидная корзина альтов (то, что реально попадает в сканер). */
export const SYMBOLS = [
  'SOLUSDT',
  'ADAUSDT',
  'INJUSDT',
  'XMRUSDT',
  'ZECUSDT',
  'AVAXUSDT',
  'LINKUSDT',
  'DOGEUSDT',
  'LTCUSDT',
  'ATOMUSDT',
  'DOTUSDT',
  'NEARUSDT',
  'APTUSDT',
  'ARBUSDT',
  'OPUSDT',
  'SUIUSDT',
  'TRUMPUSDT',
  'ETHFIUSDT',
];
