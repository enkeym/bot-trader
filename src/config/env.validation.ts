import { plainToInstance } from 'class-transformer';
import {
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  validateSync,
} from 'class-validator';

export enum ExecutionMode {
  AUTO_EXCHANGE_ONLY = 'AUTO_EXCHANGE_ONLY',
  REQUIRE_HUMAN_BANK_CONFIRM = 'REQUIRE_HUMAN_BANK_CONFIRM',
}

class EnvironmentVariables {
  @IsOptional()
  @IsString()
  NODE_ENV?: string;

  @IsOptional()
  @IsNumber()
  PORT?: number;

  @IsString()
  DATABASE_URL!: string;

  @IsOptional()
  @IsString()
  REDIS_URL?: string;

  @IsString()
  TELEGRAM_BOT_TOKEN!: string;

  @IsOptional()
  @IsString()
  BYBIT_API_KEY?: string;

  @IsOptional()
  @IsString()
  BYBIT_API_SECRET?: string;

  @IsOptional()
  @IsString()
  BYBIT_BASE_URL?: string;

  @IsOptional()
  @IsString()
  BYBIT_ACCOUNT_TYPE?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  BYBIT_RECV_WINDOW_MS?: number;

  @IsEnum(ExecutionMode)
  EXECUTION_MODE!: ExecutionMode;

  @IsNumber()
  @Min(0)
  MAX_NOTIONAL_USDT!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MAX_DAILY_SPOT_TRADES?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  SPOT_TAKER_FEE_PERCENT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  RISK_PER_TRADE_PERCENT?: number;

  @IsOptional()
  @IsString()
  TRADING_WINDOW_UTC?: string;

  @IsOptional()
  @IsString()
  TRADING_DAYS_UTC?: string;

  @IsOptional()
  @IsString()
  GIGA_AUTH?: string;

  @IsOptional()
  @IsString()
  GIGA_SCOPE?: string;

  @IsOptional()
  @IsString()
  GIGA_MODEL?: string;

  @IsOptional()
  @IsString()
  GIGA_OAUTH_URL?: string;

  @IsOptional()
  @IsString()
  GIGA_CHAT_URL?: string;

  @IsOptional()
  @IsString()
  GIGA_CA_PATH?: string;

  @IsOptional()
  @IsString()
  BINANCE_PUBLIC_KLINES_URL?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MIN_ATR_PERCENT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MAX_BUY_SLIPPAGE_PCT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  STRATEGY_MIN_SCORE?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  ATR_TP1_MULT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  ATR_TP2_MULT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  TP1_SELL_FRACTION?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  EMA50_4H_SLOPE_LOOKBACK?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PULLBACK_EMA_BUFFER_PCT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MAX_SL_PERCENT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  BANK_POSITION_CAP_PCT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  INITIAL_BANK_DEFAULT_RUB?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  DAILY_MAX_LOSS_RUB?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  USDT_RUB_CACHE_SEC?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  USDT_RUB_STATIC_FALLBACK?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  CBR_SPREAD_PERCENT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PAIR_SCANNER_TOP_LIMIT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PAIR_SCANNER_FINAL_K?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PAIR_SCANNER_MIN_QUOTE_VOL_USDT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PAIR_SCANNER_ATR_PCT_MIN?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PAIR_SCANNER_ATR_PCT_MAX?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PAIR_SCANNER_ADX_MIN?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PAIR_SCANNER_PRICE_CHANGE_ABS_MAX?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PAIR_SCANNER_CONCURRENCY?: number;

  @IsOptional()
  @IsString()
  PAIR_SCANNER_BLACKLIST?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  AI_PAIR_MIN_CONFIDENCE?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  AUTO_SWITCH_SKIP_THRESHOLD?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  AUTO_SWITCH_COOLDOWN_MS?: number;
}

export function validateEnv(config: Record<string, unknown>) {
  const coerce: Record<string, unknown> = { ...config };
  if (coerce.EXECUTION_MODE == null)
    coerce.EXECUTION_MODE = ExecutionMode.AUTO_EXCHANGE_ONLY;
  if (coerce.MAX_NOTIONAL_USDT == null) coerce.MAX_NOTIONAL_USDT = '20';
  if (coerce.MAX_DAILY_SPOT_TRADES == null)
    coerce.MAX_DAILY_SPOT_TRADES = undefined;
  if (coerce.SPOT_TAKER_FEE_PERCENT == null)
    coerce.SPOT_TAKER_FEE_PERCENT = '0.1';
  if (coerce.RISK_PER_TRADE_PERCENT == null)
    coerce.RISK_PER_TRADE_PERCENT = '1';
  if (coerce.PORT !== undefined) coerce.PORT = Number(coerce.PORT);

  const numeric = [
    'MAX_NOTIONAL_USDT',
    'SPOT_TAKER_FEE_PERCENT',
    'RISK_PER_TRADE_PERCENT',
    'MIN_ATR_PERCENT',
    'MAX_BUY_SLIPPAGE_PCT',
    'STRATEGY_MIN_SCORE',
    'ATR_TP1_MULT',
    'ATR_TP2_MULT',
    'TP1_SELL_FRACTION',
    'EMA50_4H_SLOPE_LOOKBACK',
    'PULLBACK_EMA_BUFFER_PCT',
    'MAX_SL_PERCENT',
    'BYBIT_RECV_WINDOW_MS',
    'BANK_POSITION_CAP_PCT',
    'INITIAL_BANK_DEFAULT_RUB',
    'DAILY_MAX_LOSS_RUB',
    'USDT_RUB_CACHE_SEC',
    'USDT_RUB_STATIC_FALLBACK',
    'CBR_SPREAD_PERCENT',
    'PAIR_SCANNER_TOP_LIMIT',
    'PAIR_SCANNER_FINAL_K',
    'PAIR_SCANNER_MIN_QUOTE_VOL_USDT',
    'PAIR_SCANNER_ATR_PCT_MIN',
    'PAIR_SCANNER_ATR_PCT_MAX',
    'PAIR_SCANNER_ADX_MIN',
    'PAIR_SCANNER_PRICE_CHANGE_ABS_MAX',
    'PAIR_SCANNER_CONCURRENCY',
    'AI_PAIR_MIN_CONFIDENCE',
    'AUTO_SWITCH_SKIP_THRESHOLD',
    'AUTO_SWITCH_COOLDOWN_MS',
  ] as const;
  for (const k of numeric) {
    if (coerce[k] !== undefined) coerce[k] = Number(coerce[k]);
  }
  if (coerce.MAX_DAILY_SPOT_TRADES !== undefined)
    coerce.MAX_DAILY_SPOT_TRADES = Number(coerce.MAX_DAILY_SPOT_TRADES);

  const validated = plainToInstance(EnvironmentVariables, coerce, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });
  if (errors.length > 0) {
    throw new Error(errors.toString());
  }
  return validated;
}
