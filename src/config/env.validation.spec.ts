import 'reflect-metadata';
import { validateEnv } from './env.validation';

const baseEnv: Record<string, unknown> = {
  DATABASE_URL: 'postgresql://x:x@localhost:5432/x',
  TELEGRAM_BOT_TOKEN: 'token',
};

describe('validateEnv — momentum-инварианты', () => {
  it('минимальный корректный env проходит', () => {
    expect(() => validateEnv({ ...baseEnv })).not.toThrow();
  });

  it('MOM_QUANTILE вне (0, 0.5] — ошибка', () => {
    // > 0.5 — лонговая и шортовая ноги пересекутся: один символ окажется
    // одновременно в обеих, что на one-way режиме MEXC физически невозможно.
    expect(() => validateEnv({ ...baseEnv, MOM_QUANTILE: '0.6' })).toThrow(
      /MOM_QUANTILE/,
    );
    expect(() => validateEnv({ ...baseEnv, MOM_QUANTILE: '0' })).toThrow(
      /MOM_QUANTILE/,
    );
    expect(() =>
      validateEnv({ ...baseEnv, MOM_QUANTILE: '0.33' }),
    ).not.toThrow();
  });

  it('MOM_FILTER_FLOOR — множитель, не процент', () => {
    expect(() => validateEnv({ ...baseEnv, MOM_FILTER_FLOOR: '25' })).toThrow(
      /MOM_FILTER_FLOOR/,
    );
    expect(() =>
      validateEnv({ ...baseEnv, MOM_FILTER_FLOOR: '0.25' }),
    ).not.toThrow();
  });

  it('гросс выше плеча — ошибка (маржи не хватит на весь портфель)', () => {
    expect(() =>
      validateEnv({
        ...baseEnv,
        MOM_GROSS_EXPOSURE: '4',
        MOM_MAX_LEVERAGE: '3',
      }),
    ).toThrow(/MOM_GROSS_EXPOSURE/);
  });

  it('нулевая или отрицательная гросс-экспозиция — ошибка', () => {
    expect(() => validateEnv({ ...baseEnv, MOM_GROSS_EXPOSURE: '0' })).toThrow(
      /MOM_GROSS_EXPOSURE/,
    );
  });

  it('лимит просадки больше 100% — ошибка', () => {
    expect(() =>
      validateEnv({ ...baseEnv, MOM_MAX_EQUITY_DRAWDOWN_PCT: '150' }),
    ).toThrow(/MOM_MAX_EQUITY_DRAWDOWN_PCT/);
  });

  it('TESTNET/LIVE без ключей фьючерса — ошибка', () => {
    expect(() =>
      validateEnv({ ...baseEnv, FUTURES_EXECUTION_MODE: 'LIVE' }),
    ).toThrow(/MEXC_FUTURES_API_KEY/);
    // PAPER ключей не требует: публичные данные читаются без подписи.
    expect(() =>
      validateEnv({ ...baseEnv, FUTURES_EXECUTION_MODE: 'PAPER' }),
    ).not.toThrow();
    expect(() =>
      validateEnv({
        ...baseEnv,
        FUTURES_EXECUTION_MODE: 'LIVE',
        MEXC_FUTURES_API_KEY: 'k',
        MEXC_FUTURES_API_SECRET: 's',
      }),
    ).not.toThrow();
  });

  it('неизвестный режим исполнения — ошибка', () => {
    expect(() =>
      validateEnv({ ...baseEnv, FUTURES_EXECUTION_MODE: 'REAL' }),
    ).toThrow();
  });

  it('боевые momentum-значения из .env проходят', () => {
    expect(() =>
      validateEnv({
        ...baseEnv,
        MOM_UNIVERSE: 'BTC_USDT,ETH_USDT,FILECOIN_USDT',
        MOM_LOOKBACK_DAYS: '21',
        MOM_QUANTILE: '0.33',
        MOM_REBALANCE_DAYS: '14',
        MOM_EQUITY_MA_DAYS: '30',
        MOM_FILTER_FLOOR: '0',
        MOM_GROSS_EXPOSURE: '1.0',
        MOM_MAX_LEVERAGE: '3',
        MOM_TAKER_FEE_PCT: '0.06',
        MOM_MIN_LEG_NOTIONAL_USDT: '20',
        MOM_MAX_EQUITY_DRAWDOWN_PCT: '20',
        FUTURES_EXECUTION_MODE: 'PAPER',
      }),
    ).not.toThrow();
  });

  it('пустые строковые значения не ломают числовые поля', () => {
    // В .env пустое значение (KEY=) — обычное дело: оно должно читаться как
    // «не задано», а не превращаться в NaN и валить старт бота.
    expect(() =>
      validateEnv({
        ...baseEnv,
        STATS_EQUITY_BASELINE_USDT: '',
        MOM_LOOKBACK_DAYS: '',
      }),
    ).not.toThrow();
  });
});
