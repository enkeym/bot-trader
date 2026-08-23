import { plainToInstance } from 'class-transformer';
import {
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  validateSync,
} from 'class-validator';

/**
 * Режим исполнения на фьючерсе. PAPER — план строится и логируется, но ордера
 * не уходят на биржу (Фазы 3 и 5 плана миграции); TESTNET и LIVE — реальные
 * ордера, различаются только контуром биржи/ключами.
 */
export enum FuturesExecutionMode {
  PAPER = 'PAPER',
  TESTNET = 'TESTNET',
  LIVE = 'LIVE',
}

/**
 * Проверяется только то, что реально читает `configuration.ts`. Переменная без
 * маппинга в конфиг для кода не существует (HR-1), поэтому валидировать её
 * бессмысленно — она лишь создаёт иллюзию настройки.
 */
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
  TELEGRAM_ALERT_CHAT_ID?: string;

  @IsOptional()
  @IsString()
  ADMIN_TELEGRAM_IDS?: string;

  @IsOptional()
  @IsString()
  PUBLIC_BASE_URL?: string;

  // --- Витрина рынка и банк (не торговля) ---

  @IsOptional()
  @IsString()
  MEXC_BASE_URL?: string;

  @IsOptional()
  @IsString()
  MEXC_SPOT_SYMBOL?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  MARKET_STATS_CACHE_TTL_SEC?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  USDT_RUB_RATE?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  FX_CACHE_TTL_SEC?: number;

  /** URL публичного JSON-эндпоинта курса USDT/RUB (пусто = статический курс). */
  @IsOptional()
  @IsString()
  FX_USDT_RUB_URL?: string;

  /** Имя числового поля курса в ответе эндпоинта выше. */
  @IsOptional()
  @IsString()
  FX_USDT_RUB_FIELD?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  CAPITAL_DIFF_TOLERANCE_PCT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  CAPITAL_MIN_TOLERANCE_USDT?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  CAPITAL_PROMPT_TTL_MS?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  CAPITAL_EQUITY_SNAPSHOT_INTERVAL_MS?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  STATS_EQUITY_BASELINE_USDT?: number;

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
  MOM_TRANCHES?: number;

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

  /** Дистанция до ликвидации (%), ниже которой пишется алерт. 0 = выкл. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  MOM_LIQUIDATION_ALERT_PCT?: number;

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
  if (coerce.PORT !== undefined) coerce.PORT = Number(coerce.PORT);

  const numeric = [
    'MARKET_STATS_CACHE_TTL_SEC',
    'USDT_RUB_RATE',
    'FX_CACHE_TTL_SEC',
    'CAPITAL_DIFF_TOLERANCE_PCT',
    'CAPITAL_MIN_TOLERANCE_USDT',
    'CAPITAL_PROMPT_TTL_MS',
    'CAPITAL_EQUITY_SNAPSHOT_INTERVAL_MS',
    'STATS_EQUITY_BASELINE_USDT',
    'MOM_LOOKBACK_DAYS',
    'MOM_QUANTILE',
    'MOM_REBALANCE_DAYS',
    'MOM_TRANCHES',
    'MOM_EQUITY_MA_DAYS',
    'MOM_FILTER_FLOOR',
    'MOM_GROSS_EXPOSURE',
    'MOM_MAX_LEVERAGE',
    'MOM_TAKER_FEE_PCT',
    'MOM_MIN_LEG_NOTIONAL_USDT',
    'MOM_MAX_EQUITY_DRAWDOWN_PCT',
    'MOM_LIQUIDATION_ALERT_PCT',
  ] as const;
  for (const k of numeric) {
    // Пустое значение (`KEY=` в .env) — это «не задано», а не 0 и не NaN.
    // Именно так выглядит закомментированный/сброшенный ключ, и падать на
    // старте из-за него бот не должен.
    if (coerce[k] === '' || coerce[k] == null) {
      delete coerce[k];
      continue;
    }
    coerce[k] = Number(coerce[k]);
  }

  const validated = plainToInstance(EnvironmentVariables, coerce, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });
  if (errors.length > 0) {
    throw new Error(errors.toString());
  }
  assertMomentumConsistency(validated);
  return validated;
}

/**
 * Cross-field инварианты стратегии. Большинство поломок тут НЕ падают сами по
 * себе, а тихо меняют стратегию на другую — не ту, что валидировали (HR-M1),
 * поэтому ловим их на старте, а не по факту странной эквити.
 */
function assertMomentumConsistency(env: EnvironmentVariables): void {
  const problems: string[] = [];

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
  // Траншей больше, чем дней в периоде ребаланса — сетка вырождается:
  // на один день пришлось бы несколько инстантов, и часть корзин жила бы
  // меньше rebalanceDays — то есть другая стратегия, не та, что в BT-10.
  if (
    env.MOM_TRANCHES != null &&
    env.MOM_REBALANCE_DAYS != null &&
    env.MOM_TRANCHES > env.MOM_REBALANCE_DAYS
  ) {
    problems.push(
      `MOM_TRANCHES (${env.MOM_TRANCHES}) не может быть больше MOM_REBALANCE_DAYS (${env.MOM_REBALANCE_DAYS})`,
    );
  }
  // Гросс выше плеча — маржи физически не хватит на весь портфель, часть ног
  // отклонит биржа, и портфель перестанет быть долларно-нейтральным (HR-M3),
  // а это источник низкой корреляции с рынком.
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

  if (problems.length > 0) {
    throw new Error(`Некорректный .env:\n- ${problems.join('\n- ')}`);
  }
}
