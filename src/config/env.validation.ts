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
  BINANCE_API_KEY?: string;

  @IsOptional()
  @IsString()
  BINANCE_API_SECRET?: string;

  @IsEnum(ExecutionMode)
  EXECUTION_MODE!: ExecutionMode;

  @IsNumber()
  @Min(0)
  MAX_NOTIONAL_USDT!: number;

  @IsNumber()
  @Min(0)
  DAILY_MAX_LOSS_USDT!: number;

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
  @IsNumber()
  @Min(0)
  RISK_BASE_PERCENT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  RISK_MIN_PERCENT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  RISK_MAX_PERCENT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  RISK_WIN_MULT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  RISK_LOSS_MULT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MAX_NOTIONAL_EQUITY_PERCENT?: number;

  @IsOptional()
  @IsString()
  TRADING_WINDOW_UTC?: string;

  @IsOptional()
  @IsString()
  TRADING_DAYS_UTC?: string;

  @IsOptional()
  @IsString()
  TRADING_WINDOW_MSK?: string;

  @IsOptional()
  @IsString()
  TRADING_DAYS_MSK?: string;

  @IsOptional()
  @IsString()
  DEEPSEEK_API_KEY?: string;

  @IsOptional()
  @IsString()
  DEEPSEEK_MODEL?: string;

  @IsOptional()
  @IsString()
  DEEPSEEK_BASE_URL?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  DEEPSEEK_MIN_CONFIDENCE?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  DEEPSEEK_MAX_TOKENS?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  DEEPSEEK_TIMEOUT_MS?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  AI_MIN_CONFIDENCE_AFTER_LOSS?: number;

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
}

export function validateEnv(config: Record<string, unknown>) {
  const coerce: Record<string, unknown> = { ...config };
  if (coerce.EXECUTION_MODE == null)
    coerce.EXECUTION_MODE = ExecutionMode.AUTO_EXCHANGE_ONLY;
  if (coerce.MAX_NOTIONAL_USDT == null) coerce.MAX_NOTIONAL_USDT = '0';
  if (coerce.DAILY_MAX_LOSS_USDT == null) coerce.DAILY_MAX_LOSS_USDT = '50';
  if (coerce.MAX_DAILY_SPOT_TRADES == null)
    coerce.MAX_DAILY_SPOT_TRADES = undefined;
  if (coerce.SPOT_TAKER_FEE_PERCENT == null)
    coerce.SPOT_TAKER_FEE_PERCENT = '0.1';
  if (coerce.RISK_PER_TRADE_PERCENT == null)
    coerce.RISK_PER_TRADE_PERCENT = '1';
  if (coerce.PORT !== undefined) coerce.PORT = Number(coerce.PORT);

  const numeric = [
    'MAX_NOTIONAL_USDT',
    'DAILY_MAX_LOSS_USDT',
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
    'RISK_BASE_PERCENT',
    'RISK_MIN_PERCENT',
    'RISK_MAX_PERCENT',
    'RISK_WIN_MULT',
    'RISK_LOSS_MULT',
    'MAX_NOTIONAL_EQUITY_PERCENT',
    'DEEPSEEK_MIN_CONFIDENCE',
    'DEEPSEEK_MAX_TOKENS',
    'DEEPSEEK_TIMEOUT_MS',
    'AI_MIN_CONFIDENCE_AFTER_LOSS',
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
