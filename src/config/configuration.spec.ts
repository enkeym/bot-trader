import configuration from './configuration';

/**
 * Регресс на реальный инцидент 2026-07-25: `MOM_UNIVERSE=` (пустая строка) в
 * `.env` при чистке мёртвых ключей дал пустой универсум — `??` не подставляет
 * дефолт для пустой строки, только для `undefined`. Стратегия бы молча не
 * открывала ни одной позиции (rebalance_skipped на каждом тике), без единой
 * ошибки на старте. Проверяем все ключи с тем же классом риска: непустой
 * дефолт + строковое значение из env.
 */
describe('configuration — пустая строка в env не должна убивать дефолт', () => {
  const ENV_KEYS = [
    'MOM_UNIVERSE',
    'MEXC_BASE_URL',
    'MEXC_SPOT_SYMBOL',
    'MEXC_FUTURES_BASE_URL',
    'FUTURES_EXECUTION_MODE',
  ] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('MOM_UNIVERSE="" даёт боевой универсум, а не пустой массив', () => {
    process.env.MOM_UNIVERSE = '';
    const cfg = configuration();
    expect(cfg.momentum.universe.length).toBeGreaterThan(0);
    expect(cfg.momentum.universe).toContain('BTC_USDT');
  });

  it('MOM_UNIVERSE не задан — то же поведение, что и пустая строка', () => {
    delete process.env.MOM_UNIVERSE;
    const cfg = configuration();
    expect(cfg.momentum.universe.length).toBeGreaterThan(0);
  });

  it('заданный MOM_UNIVERSE переопределяет дефолт', () => {
    process.env.MOM_UNIVERSE = 'BTC_USDT,ETH_USDT';
    const cfg = configuration();
    expect(cfg.momentum.universe).toEqual(['BTC_USDT', 'ETH_USDT']);
  });

  it('MEXC_BASE_URL="" не ломает публичный клиент рынка', () => {
    process.env.MEXC_BASE_URL = '';
    const cfg = configuration();
    expect(cfg.mexc.spotBaseUrl).toBe('https://api.mexc.com');
  });

  it('MEXC_FUTURES_BASE_URL="" не ломает contract API', () => {
    process.env.MEXC_FUTURES_BASE_URL = '';
    const cfg = configuration();
    expect(cfg.futures.baseUrl).toBe('https://contract.mexc.com');
  });

  it('FUTURES_EXECUTION_MODE="" не превращает режим в пустую строку', () => {
    // Пустая строка не входит в enum PAPER|TESTNET|LIVE — раньше это привело бы
    // к рассинхрону между тем, что видит configuration.ts и env.validation.ts.
    process.env.FUTURES_EXECUTION_MODE = '';
    const cfg = configuration();
    expect(cfg.futures.executionMode).toBe('PAPER');
  });
});
