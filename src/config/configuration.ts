import { FuturesExecutionMode } from './env.validation';

/**
 * `??` не спасает от `KEY=` (пустая строка) в `.env` — это не `undefined`, и
 * подстановка дефолта не сработает. Баг был живым: `MOM_UNIVERSE=` при чистке
 * .env 2026-07-25 дало пустой универсум и стратегия молча не открывала бы ни
 * одной позиции. Эта функция — единая защита для строковых ключей с непустым
 * дефолтом (список/URL/символ): пустая и отсутствующая переменная равнозначны.
 */
function envOrDefault(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

/**
 * Единственная точка, где env превращается в конфиг приложения (HR-1): всё, что
 * не перечислено здесь, для кода не существует. После миграции на momentum спот-
 * ключи (геометрия SL/TP, сканер, ИИ, спот-риск) удалены вместе с кодом, который
 * их читал — оставлять «на всякий случай» нельзя, мёртвый ключ в .env создаёт
 * ложное впечатление, что он на что-то влияет.
 */
export default () => ({
  port: parseInt(process.env.PORT ?? '3000', 10),
  databaseUrl: process.env.DATABASE_URL,
  redisUrl: process.env.REDIS_URL,
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN,
  telegramAlertChatId: process.env.TELEGRAM_ALERT_CHAT_ID,
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? 'http://localhost:3000',
  adminTelegramIds: (process.env.ADMIN_TELEGRAM_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  mexc: {
    /**
     * Публичный spot-хост MEXC. Торговли на споте больше нет — остаётся только
     * источник свечей для витрины /market (MexcPublicService), поэтому ни ключей,
     * ни окна подписи здесь уже не нужно.
     */
    spotBaseUrl: envOrDefault(
      process.env.MEXC_BASE_URL,
      'https://api.mexc.com',
    ),
    /** Символ по умолчанию для витрины рынка (не для торговли). */
    spotSymbol: envOrDefault(process.env.MEXC_SPOT_SYMBOL, 'BTCUSDT'),
  },
  fx: {
    /** Статический курс USDT/RUB для витрины банка (0 = выкл, рубли не показываются). */
    usdtRubRate: parseFloat(process.env.USDT_RUB_RATE ?? '0'),
    /** Опциональный публичный JSON-эндпоинт курса (перекрывает статический). */
    usdtRubUrl: (process.env.FX_USDT_RUB_URL ?? '').trim(),
    /** Имя числового поля в ответе эндпоинта курса. */
    usdtRubField: (process.env.FX_USDT_RUB_FIELD ?? 'price').trim(),
    /** TTL кэша курса (сек). */
    cacheTtlSec: parseInt(process.env.FX_CACHE_TTL_SEC ?? '600', 10),
  },
  /**
   * Cross-sectional momentum (docs/STRATEGY.md) — целевая стратегия. Значения по
   * умолчанию НЕ произвольные: это ровно та конфигурация, на которой прогнан
   * бэктест (+27%/год, Sharpe 1.6, DD 12%) и с которой сверяются parity-тесты.
   * Меняешь любое из них — синхронно правь docs/STRATEGY.md, backtest/momentum-core.ts
   * и оба parity-теста (HR-M1), иначе задеплоится не то, что валидировали.
   */
  momentum: {
    /**
     * Универсум — 27 перпов MEXC (18 майоров + 9 ликвидных альтов), формат
     * тикера {BASE}_USDT. Два имени на MEXC отличаются от Binance/бэктеста:
     * FIL → FILECOIN_USDT, TRUMP → TRUMPOFFICIAL_USDT.
     *
     * Состав нагруженный, а не косметический (HR-M3): edge живёт в дисперсии
     * волатильных альтов, на одних майорах стратегия убыточна OOS (−7%).
     * Убирать альты «ради безопасности» нельзя — это убивает edge.
     */
    universe: envOrDefault(
      process.env.MOM_UNIVERSE,
      'BTC_USDT,ETH_USDT,BNB_USDT,XRP_USDT,SOL_USDT,ADA_USDT,DOGE_USDT,' +
        'LTC_USDT,LINK_USDT,BCH_USDT,ETC_USDT,DOT_USDT,ATOM_USDT,AVAX_USDT,' +
        'NEAR_USDT,FILECOIN_USDT,UNI_USDT,AAVE_USDT,INJ_USDT,XMR_USDT,' +
        'ZEC_USDT,APT_USDT,ARB_USDT,OP_USDT,SUI_USDT,TRUMPOFFICIAL_USDT,' +
        'ETHFI_USDT',
    )
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
      // Дубль символа в списке дал бы ему двойной вес в портфеле и сломал бы
      // долларную нейтральность — чиним тут, а не в PortfolioService.
      .filter((s, i, arr) => arr.indexOf(s) === i),
    /** Окно доходности для ранга (дни). Робастен в 14–28, боевое — 21. */
    lookbackDays: parseInt(process.env.MOM_LOOKBACK_DAYS ?? '21', 10),
    /** Доля корзины в каждую ногу: k = floor(N × quantile). 0.33 = треть. */
    quantile: parseFloat(process.env.MOM_QUANTILE ?? '0.33'),
    /** Период ребаланса (дни). 14 — sweet spot валидации (оборот vs Sharpe). */
    rebalanceDays: parseInt(process.env.MOM_REBALANCE_DAYS ?? '14', 10),
    /**
     * Число перекрывающихся корзин (overlapping portfolios). Каждая живёт
     * `rebalanceDays`, новая заводится каждые `rebalanceDays / tranches` дней,
     * капитал делится поровну — так фаза ребаланса перестаёт быть ставкой.
     *
     * BT-4 показал у ОДНОЙ корзины разброс по фазам +6.8…+27.1%/год и просадку
     * 9–37%. Crash-фильтр решает по кривой КАЖДОГО транша (вариант B,
     * `docs/STRATEGY_TRANCHE_FILTER_PLAN.md`): на 5 траншах за вычетом
     * издержек флипов медиана 16.7%/год, ХУДШАЯ просадка 18.0% (3 транша —
     * 25.0%, впритык к лимиту breaker 25%), breaker не сработал бы ни на одной
     * из 14 фаз.
     *
     * Потолок сверху — сайзинг: нотионал ноги делится на tranches, и слайс
     * ноги дорастает до `MOM_MIN_LEG_NOTIONAL_USDT` при 5 траншах только с
     * банка ≈1600 USDT. 1 = прежнее поведение (одна корзина), проверяется
     * тестом на совпадение.
     */
    tranches: parseInt(process.env.MOM_TRANCHES ?? '5', 10),
    /** Длина SMA собственной эквити для crash-фильтра (дни). */
    equityMaDays: parseInt(process.env.MOM_EQUITY_MA_DAYS ?? '30', 10),
    /** Экспозиция ниже SMA: 0 = полный кэш, 0.25 = четверть позиции. */
    filterFloor: parseFloat(process.env.MOM_FILTER_FLOOR ?? '0'),
    /** Гросс-экспозиция как доля эквити (0.5 лонг + 0.5 шорт). */
    grossExposure: parseFloat(process.env.MOM_GROSS_EXPOSURE ?? '1.0'),
    /** Потолок плеча на позицию. Буфер до ликвидации при дельта-нейтральности. */
    maxLeverage: parseFloat(process.env.MOM_MAX_LEVERAGE ?? '3'),
    /** Комиссия taker на сторону (%) — модель издержек, как в бэктесте. */
    takerFeePercent: parseFloat(process.env.MOM_TAKER_FEE_PCT ?? '0.06'),
    /**
     * Грубый порог ноги (USDT). НЕ произвольное число: худший реальный минимум
     * по универсуму — ETH на MEXC futures (contractSize=0.01) ≈ $18.56 на
     * 2026-07-25. Точная per-symbol проверка (minVol/volUnit конкретного
     * контракта) — в RebalanceService. Ставить порог НИЖЕ худшего случая нельзя:
     * PortfolioService построит портфель, часть ног которого RebalanceService
     * молча отбросит (leg_below_min), сломав долларную нейтральность.
     */
    minLegNotionalUsdt: parseFloat(
      process.env.MOM_MIN_LEG_NOTIONAL_USDT ?? '20',
    ),
    /**
     * Circuit breaker: просадка эквити (%) → закрыть всё и встать до ручного
     * снятия. 25, а не 20: BT-3 (`backtest/momentum-montecarlo.ts`) на
     * фаза-агностичном block-bootstrap дал P(ложное срабатывание за 3 года)
     * 30.5% при лимите 20% и 12.2% при 25% — при гейте ≤15%. Лимит 20%
     * означал бы, что примерно каждый третий запуск бота заканчивается
     * самоостановкой в минусе, хотя стратегия исторически восстанавливалась.
     */
    maxEquityDrawdownPercent: parseFloat(
      process.env.MOM_MAX_EQUITY_DRAWDOWN_PCT ?? '25',
    ),
    /**
     * Алерт, когда марк-цена подошла к цене ликвидации ближе, чем на N%.
     * 0 = выключено. Ликвидация одной ноги ломает долларную нейтральность
     * портфеля (HR-M3), поэтому важно узнать о приближении заранее.
     */
    liquidationAlertPercent: parseFloat(
      process.env.MOM_LIQUIDATION_ALERT_PCT ?? '15',
    ),
  },
  futures: {
    /** MEXC contract API — отдельный хост и подпись, это НЕ spot v3. */
    baseUrl: envOrDefault(
      process.env.MEXC_FUTURES_BASE_URL,
      'https://contract.mexc.com',
    ),
    apiKey: (process.env.MEXC_FUTURES_API_KEY ?? '').trim(),
    apiSecret: (process.env.MEXC_FUTURES_API_SECRET ?? '').trim(),
    /**
     * PAPER — ордера не уходят на биржу (только план в лог), публичные данные
     * читаются по-настоящему; TESTNET/LIVE — реальные ордера. Дефолт PAPER:
     * забытая переменная не должна оказаться живой торговлей.
     */
    executionMode: envOrDefault(
      process.env.FUTURES_EXECUTION_MODE,
      FuturesExecutionMode.PAPER,
    ) as FuturesExecutionMode,
  },
  capital: {
    /**
     * Допуск (в % от ожидаемого банка), в пределах которого расхождение введённой
     * суммы с ожидаемой считается шумом торговли (комиссии, проскальзывание), а не
     * пополнением/выводом. Выше допуска — бот спрашивает подтверждение.
     */
    diffTolerancePercent: parseFloat(
      process.env.CAPITAL_DIFF_TOLERANCE_PCT ?? '1',
    ),
    /** Нижняя граница допуска в USDT: на малом банке процент вырождается. */
    minToleranceUsdt: parseFloat(process.env.CAPITAL_MIN_TOLERANCE_USDT ?? '1'),
    /** TTL диалога ввода банка в Telegram (мс). */
    promptTtlMs: parseInt(process.env.CAPITAL_PROMPT_TTL_MS ?? '600000', 10),
    /**
     * Период фонового снимка эквити в audit log (equity_snapshot) — для
     * просадки/Sharpe по кривой эквити в выгрузке, а не только по ручным
     * записям CapitalLedger. 0 — выключить.
     */
    equitySnapshotIntervalMs: parseInt(
      process.env.CAPITAL_EQUITY_SNAPSHOT_INTERVAL_MS ?? '1800000',
      10,
    ),
  },
  stats: {
    /**
     * Legacy-база для % прибыли. Используется, только пока банк не введён вручную:
     * источник правды — журнал CapitalLedger (см. CapitalService.getBaselineUsdt).
     */
    equityBaselineQuote: (() => {
      const v = process.env.STATS_EQUITY_BASELINE_USDT?.trim();
      if (!v) return null;
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : null;
    })(),
  },
  marketStats: {
    cacheTtlSec: parseInt(process.env.MARKET_STATS_CACHE_TTL_SEC ?? '120', 10),
    /** Символ для /api/v3/klines; пусто = MEXC_SPOT_SYMBOL */
    klinesSymbol: (process.env.MARKET_STATS_SYMBOL ?? '').trim(),
    fallbackKlinesSymbol: (
      process.env.MARKET_STATS_FALLBACK_SYMBOL ?? 'BTCUSDT'
    ).trim(),
  },
});
