import 'reflect-metadata';
import { validateEnv } from './env.validation';

const baseEnv: Record<string, unknown> = {
  DATABASE_URL: 'postgresql://x:x@localhost:5432/x',
  TELEGRAM_BOT_TOKEN: 'token',
};

describe('validateEnv — cross-field проверки', () => {
  it('минимальный корректный env проходит', () => {
    expect(() => validateEnv({ ...baseEnv })).not.toThrow();
  });

  it('RISK_MIN_PERCENT > RISK_MAX_PERCENT — ошибка', () => {
    expect(() =>
      validateEnv({ ...baseEnv, RISK_MIN_PERCENT: '3', RISK_MAX_PERCENT: '1' }),
    ).toThrow(/RISK_MIN_PERCENT/);
  });

  it('RISK_BASE_PERCENT вне границ лестницы — ошибка', () => {
    expect(() =>
      validateEnv({
        ...baseEnv,
        RISK_BASE_PERCENT: '5',
        RISK_MIN_PERCENT: '0.5',
        RISK_MAX_PERCENT: '2',
      }),
    ).toThrow(/RISK_BASE_PERCENT/);
  });

  it('RISK_WIN_MULT ≤ 1 и RISK_LOSS_MULT ≥ 1 — ошибка', () => {
    expect(() => validateEnv({ ...baseEnv, RISK_WIN_MULT: '0.9' })).toThrow(
      /RISK_WIN_MULT/,
    );
    expect(() => validateEnv({ ...baseEnv, RISK_LOSS_MULT: '1.5' })).toThrow(
      /RISK_LOSS_MULT/,
    );
  });

  it('ATR_TP1_MULT ≥ ATR_TP2_MULT — ошибка', () => {
    expect(() =>
      validateEnv({ ...baseEnv, ATR_TP1_MULT: '3.5', ATR_TP2_MULT: '1.5' }),
    ).toThrow(/ATR_TP1_MULT/);
  });

  it('TP1_SELL_FRACTION вне (0,1) — ошибка', () => {
    expect(() => validateEnv({ ...baseEnv, TP1_SELL_FRACTION: '1.5' })).toThrow(
      /TP1_SELL_FRACTION/,
    );
    expect(() => validateEnv({ ...baseEnv, TP1_SELL_FRACTION: '0' })).toThrow(
      /TP1_SELL_FRACTION/,
    );
  });

  it('порог confidence после убытка должен быть строже обычного', () => {
    expect(() =>
      validateEnv({
        ...baseEnv,
        DEEPSEEK_MIN_CONFIDENCE: '80',
        AI_MIN_CONFIDENCE_AFTER_LOSS: '60',
      }),
    ).toThrow(/AI_MIN_CONFIDENCE_AFTER_LOSS/);
  });

  it('confidence больше 100 — ошибка', () => {
    expect(() =>
      validateEnv({ ...baseEnv, DEEPSEEK_MIN_CONFIDENCE: '150' }),
    ).toThrow(/не может быть больше 100/);
  });

  it('корректная комбинация риска проходит', () => {
    expect(() =>
      validateEnv({
        ...baseEnv,
        RISK_BASE_PERCENT: '1',
        RISK_MIN_PERCENT: '0.5',
        RISK_MAX_PERCENT: '2',
        RISK_WIN_MULT: '1.25',
        RISK_LOSS_MULT: '0.5',
        ATR_TP1_MULT: '1.5',
        ATR_TP2_MULT: '3.5',
        TP1_SELL_FRACTION: '0.33',
        DEEPSEEK_MIN_CONFIDENCE: '60',
        AI_MIN_CONFIDENCE_AFTER_LOSS: '75',
        DAILY_MAX_LOSS_PERCENT: '5',
      }),
    ).not.toThrow();
  });
});
