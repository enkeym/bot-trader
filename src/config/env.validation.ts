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

/**
 * Режим исполнения на фьючерсе. PAPER — план строится и логируется, но
 * ордера не уходят на биржу (Фазы 3 и 5 плана миграции); TESTNET и LIVE —
 * реальные ордера, различаются только контуром биржи/ключами.
 */
export enum FuturesExecutionMode {
  PAPER = 'PAPER',
  TESTNET = 'TESTNET',
  LIVE = 'LIVE',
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
  MEXC_API_KEY?: string;

  @IsOptional()
  @IsString()
  MEXC_API_SECRET?: string;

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
  DAILY_MAX_LOSS_PERCENT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MAX_DAILY_SPOT_TRADES?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  MAX_CONCURRENT_POSITIONS?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  PORTFOLIO_MAX_EXPOSURE_PERCENT?: number;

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

  /** Сколько дней хранится журнал решений ИИ; 0 = очистка выключена. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  AI_DECISION_RETENTION_DAYS?: number;

  /** Отказов ИИ подряд до Telegram-алерта. */
  @IsOptional()
  @IsNumber()
  @Min(1)
  AI_CONSECUTIVE_FAILURE_ALERT?: number;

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

  /** Анти-chase гейт A1: потолок роста за окно моментума (%). 0 = выкл. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  MAX_ENTRY_RETURN_24H_PCT?: number;

  /** Анти-chase гейт A2: потолок отрыва от EMA20 в долях ATR. 0 = выкл. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  MAX_ENTRY_ABOVE_EMA20_ATR?: number;

  /** Анти-chase гейт A3: жёсткий потолок RSI(1h) входа. 0 = выкл. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  RSI_ENTRY_MAX?: number;

  /** Анти-chase гейт A4: пол по ADX(1h) на входе. 0 = выкл. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  MIN_ENTRY_ADX?: number;

  /** B1: потолок доходности кандидата сканера (%). 0 = выкл. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  SCANNER_MAX_RETURN_PCT?: number;

  /** B1: потолок ATR% кандидата сканера. 0 = выкл. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  SCANNER_MAX_ATR_PERCENT?: number;

  /** B4: минимальный возраст листинга (сутки). 0 = выкл. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  SCANNER_MIN_SYMBOL_AGE_DAYS?: number;

  // --- Cross-sectional momentum (docs/STRATEGY.md) ---

  /** Список MEXC futures тикеров через запятую, формат {BASE}_USDT. */
  @IsOptional()
  @IsString()
  MOM_UNIVERSE?: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  MOM_LOOKBACK_DAYS?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MOM_QUANTILE?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  MOM_REBALANCE_DAYS?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  MOM_EQUITY_MA_DAYS?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MOM_FILTER_FLOOR?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MOM_GROSS_EXPOSURE?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  MOM_MAX_LEVERAGE?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MOM_TAKER_FEE_PCT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MOM_MIN_LEG_NOTIONAL_USDT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MOM_MAX_EQUITY_DRAWDOWN_PCT?: number;

  @IsOptional()
  @IsEnum(FuturesExecutionMode)
  FUTURES_EXECUTION_MODE?: FuturesExecutionMode;

  @IsOptional()
  @IsString()
  MEXC_FUTURES_BASE_URL?: string;

  @IsOptional()
  @IsString()
  MEXC_FUTURES_API_KEY?: string;

  @IsOptional()
  @IsString()
  MEXC_FUTURES_API_SECRET?: string;
}

export function validateEnv(config: Record<string, unknown>) {
  const coerce: Record<string, unknown> = { ...config };
  if (coerce.EXECUTION_MODE == null)
    coerce.EXECUTION_MODE = ExecutionMode.AUTO_EXCHANGE_ONLY;
  if (coerce.MAX_NOTIONAL_USDT == null) coerce.MAX_NOTIONAL_USDT = '0';
  if (coerce.DAILY_MAX_LOSS_USDT == null) coerce.DAILY_MAX_LOSS_USDT = '0';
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
    'DAILY_MAX_LOSS_PERCENT',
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
    'AI_DECISION_RETENTION_DAYS',
    'AI_CONSECUTIVE_FAILURE_ALERT',
    'MAX_CONCURRENT_POSITIONS',
    'PORTFOLIO_MAX_EXPOSURE_PERCENT',
    'MAX_ENTRY_RETURN_24H_PCT',
    'MAX_ENTRY_ABOVE_EMA20_ATR',
    'RSI_ENTRY_MAX',
    'MIN_ENTRY_ADX',
    'SCANNER_MAX_RETURN_PCT',
    'SCANNER_MAX_ATR_PERCENT',
    'SCANNER_MIN_SYMBOL_AGE_DAYS',
    'MOM_LOOKBACK_DAYS',
    'MOM_QUANTILE',
    'MOM_REBALANCE_DAYS',
    'MOM_EQUITY_MA_DAYS',
    'MOM_FILTER_FLOOR',
    'MOM_GROSS_EXPOSURE',
    'MOM_MAX_LEVERAGE',
    'MOM_TAKER_FEE_PCT',
    'MOM_MIN_LEG_NOTIONAL_USDT',
    'MOM_MAX_EQUITY_DRAWDOWN_PCT',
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
  assertCrossFieldConsistency(validated);
  return validated;
}

/**
 * Cross-field проверки: перепутанные значения риска/тейков молча ломают
 * сайзинг и anti-martingale — лучше упасть на старте с понятной ошибкой.
 */
function assertCrossFieldConsistency(env: EnvironmentVariables): void {
  const problems: string[] = [];

  const riskMin = env.RISK_MIN_PERCENT;
  const riskMax = env.RISK_MAX_PERCENT;
  const riskBase = env.RISK_BASE_PERCENT ?? env.RISK_PER_TRADE_PERCENT;
  if (riskMin != null && riskMax != null && riskMin > riskMax) {
    problems.push(
      `RISK_MIN_PERCENT (${riskMin}) > RISK_MAX_PERCENT (${riskMax})`,
    );
  }
  if (riskBase != null && riskMin != null && riskBase < riskMin) {
    problems.push(
      `RISK_BASE_PERCENT (${riskBase}) < RISK_MIN_PERCENT (${riskMin})`,
    );
  }
  if (riskBase != null && riskMax != null && riskBase > riskMax) {
    problems.push(
      `RISK_BASE_PERCENT (${riskBase}) > RISK_MAX_PERCENT (${riskMax})`,
    );
  }
  if (env.RISK_WIN_MULT != null && env.RISK_WIN_MULT <= 1) {
    problems.push(
      `RISK_WIN_MULT (${env.RISK_WIN_MULT}) должен быть > 1 (рост риска после прибыли)`,
    );
  }
  if (env.RISK_LOSS_MULT != null && env.RISK_LOSS_MULT >= 1) {
    problems.push(
      `RISK_LOSS_MULT (${env.RISK_LOSS_MULT}) должен быть < 1 (откат риска после убытка)`,
    );
  }
  if (
    env.ATR_TP1_MULT != null &&
    env.ATR_TP2_MULT != null &&
    env.ATR_TP1_MULT >= env.ATR_TP2_MULT
  ) {
    problems.push(
      `ATR_TP1_MULT (${env.ATR_TP1_MULT}) должен быть < ATR_TP2_MULT (${env.ATR_TP2_MULT})`,
    );
  }
  if (
    env.TP1_SELL_FRACTION != null &&
    (env.TP1_SELL_FRACTION <= 0 || env.TP1_SELL_FRACTION >= 1)
  ) {
    problems.push(
      `TP1_SELL_FRACTION (${env.TP1_SELL_FRACTION}) должен быть в (0, 1)`,
    );
  }
  if (
    env.DEEPSEEK_MIN_CONFIDENCE != null &&
    env.AI_MIN_CONFIDENCE_AFTER_LOSS != null &&
    env.DEEPSEEK_MIN_CONFIDENCE > env.AI_MIN_CONFIDENCE_AFTER_LOSS
  ) {
    problems.push(
      `DEEPSEEK_MIN_CONFIDENCE (${env.DEEPSEEK_MIN_CONFIDENCE}) > AI_MIN_CONFIDENCE_AFTER_LOSS (${env.AI_MIN_CONFIDENCE_AFTER_LOSS}) — порог после убытка должен быть строже`,
    );
  }
  for (const [key, value] of [
    ['DEEPSEEK_MIN_CONFIDENCE', env.DEEPSEEK_MIN_CONFIDENCE],
    ['AI_MIN_CONFIDENCE_AFTER_LOSS', env.AI_MIN_CONFIDENCE_AFTER_LOSS],
  ] as const) {
    if (value != null && value > 100) {
      problems.push(`${key} (${value}) не может быть больше 100`);
    }
  }

  // Анти-chase гейты (§4 плана прибыльности): молча бессмысленные значения
  // отключают отбор входов, ради которого они и введены.
  if (env.RSI_ENTRY_MAX != null && env.RSI_ENTRY_MAX > 100) {
    problems.push(
      `RSI_ENTRY_MAX (${env.RSI_ENTRY_MAX}) должен быть в (0, 100]`,
    );
  }
  if (env.MIN_ENTRY_ADX != null && env.MIN_ENTRY_ADX > 100) {
    problems.push(
      `MIN_ENTRY_ADX (${env.MIN_ENTRY_ADX}) должен быть в [0, 100]`,
    );
  }
  // Гейт входа строже порога сканера: если сканер пропускает больше, чем
  // гейт, часть слотов оценки гарантированно сгорает на отказах A1.
  if (
    env.MAX_ENTRY_RETURN_24H_PCT != null &&
    env.MAX_ENTRY_RETURN_24H_PCT > 0 &&
    env.SCANNER_MAX_RETURN_PCT != null &&
    env.SCANNER_MAX_RETURN_PCT > 0 &&
    env.MAX_ENTRY_RETURN_24H_PCT > env.SCANNER_MAX_RETURN_PCT
  ) {
    problems.push(
      `MAX_ENTRY_RETURN_24H_PCT (${env.MAX_ENTRY_RETURN_24H_PCT}) > SCANNER_MAX_RETURN_PCT (${env.SCANNER_MAX_RETURN_PCT}) — гейт входа не должен быть мягче отбора сканера`,
    );
  }

  assertMomentumConsistency(env, problems);

  if (problems.length > 0) {
    throw new Error(`Некорректный .env:\n- ${problems.join('\n- ')}`);
  }
}

/**
 * Инварианты momentum-стратегии. Отдельно от спот-проверок: эти значения
 * задают сам профиль риска, и большинство поломок тут НЕ падают, а тихо
 * меняют стратегию на другую (не ту, что валидировали — HR-M1).
 */
function assertMomentumConsistency(
  env: EnvironmentVariables,
  problems: string[],
): void {
  // quantile > 0.5 — лонговая и шортовая трети начали бы пересекаться: один
  // символ в обеих ногах одновременно. На one-way режиме MEXC это не просто
  // странно, а невозможно — вторая нога просто закроет первую.
  if (
    env.MOM_QUANTILE != null &&
    (env.MOM_QUANTILE <= 0 || env.MOM_QUANTILE > 0.5)
  ) {
    problems.push(`MOM_QUANTILE (${env.MOM_QUANTILE}) должен быть в (0, 0.5]`);
  }
  // floor — множитель экспозиции, а не процент: 1 = фильтр ничего не делает.
  if (env.MOM_FILTER_FLOOR != null && env.MOM_FILTER_FLOOR > 1) {
    problems.push(
      `MOM_FILTER_FLOOR (${env.MOM_FILTER_FLOOR}) должен быть в [0, 1] (множитель экспозиции, не процент)`,
    );
  }
  if (env.MOM_GROSS_EXPOSURE != null && env.MOM_GROSS_EXPOSURE <= 0) {
    problems.push(
      `MOM_GROSS_EXPOSURE (${env.MOM_GROSS_EXPOSURE}) должен быть > 0`,
    );
  }
  // Гросс выше плеча — маржи физически не хватит на весь портфель, часть
  // ног отклонит биржа — и портфель перестанет быть долларно-нейтральным
  // (HR-M3), а это источник низкой корреляции с рынком.
  if (
    env.MOM_GROSS_EXPOSURE != null &&
    env.MOM_MAX_LEVERAGE != null &&
    env.MOM_GROSS_EXPOSURE > env.MOM_MAX_LEVERAGE
  ) {
    problems.push(
      `MOM_GROSS_EXPOSURE (${env.MOM_GROSS_EXPOSURE}) > MOM_MAX_LEVERAGE (${env.MOM_MAX_LEVERAGE}) — маржи не хватит на весь портфель`,
    );
  }
  if (
    env.MOM_MAX_EQUITY_DRAWDOWN_PCT != null &&
    env.MOM_MAX_EQUITY_DRAWDOWN_PCT > 100
  ) {
    problems.push(
      `MOM_MAX_EQUITY_DRAWDOWN_PCT (${env.MOM_MAX_EQUITY_DRAWDOWN_PCT}) не может быть больше 100`,
    );
  }
  // Любой режим кроме PAPER требует ключей: иначе бот поднимется «боевым»,
  // но каждый ордер будет падать на подписи — портфель останется наполовину
  // собранным и ненейтральным.
  if (
    env.FUTURES_EXECUTION_MODE != null &&
    env.FUTURES_EXECUTION_MODE !== FuturesExecutionMode.PAPER &&
    (!env.MEXC_FUTURES_API_KEY || !env.MEXC_FUTURES_API_SECRET)
  ) {
    problems.push(
      `FUTURES_EXECUTION_MODE=${env.FUTURES_EXECUTION_MODE} требует MEXC_FUTURES_API_KEY и MEXC_FUTURES_API_SECRET`,
    );
  }
}
