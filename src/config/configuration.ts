import { ExecutionMode, FuturesExecutionMode } from './env.validation';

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
    apiKey: process.env.MEXC_API_KEY,
    apiSecret: process.env.MEXC_API_SECRET,
    /** База API MEXC Spot; по умолчанию продакшен (публичного тестнета нет). */
    spotBaseUrl: process.env.MEXC_BASE_URL ?? 'https://api.mexc.com',
    spotSymbol: process.env.MEXC_SPOT_SYMBOL ?? 'SOLUSDT',
    /** 0 = выкл. Аварийный потолок quote на один MARKET BUY (USDT). Основной
     * ограничитель — MAX_NOTIONAL_EQUITY_PERCENT (доля эквити), иначе фиксированная
     * сумма не даёт объёму расти вместе с банком. */
    spotMaxQuoteUsdt: parseFloat(process.env.MEXC_SPOT_MAX_QUOTE_USDT ?? '0'),
    /** 0 = выкл. Лимит стоимости открытой позиции (tracked × avgEntry) в USDT */
    roundtripMaxPositionUsdt: parseFloat(
      process.env.MEXC_SPOT_ROUNDTRIP_MAX_POSITION_USDT ?? '0',
    ),
    /** 0 = выкл. Аварийный выход: падение марка от пика на N % */
    roundtripEmergencyDrawdownPercent: parseFloat(
      process.env.MEXC_SPOT_ROUNDTRIP_EMERGENCY_DRAWDOWN_PERCENT ?? '3',
    ),
    /** 0 = выкл. Cooldown после SELL, закрывшего позицию, перед следующим BUY (мс) */
    buyCooldownAfterSellMs: parseInt(
      process.env.MEXC_SPOT_BUY_COOLDOWN_AFTER_SELL_MS ?? '600000',
      10,
    ),
    /** 0 = выкл. Расхождение free базы vs учётной позиции в % (блокирует SELL если < tracked) */
    roundtripBalanceDivergenceMaxPct: parseFloat(
      process.env.MEXC_SPOT_BALANCE_DIVERGENCE_MAX_PCT ?? '3',
    ),
    /** Окно допустимого сдвига timestamp для подписанных запросов (мс). */
    recvWindowMs: Math.min(
      60_000,
      Math.max(1_000, parseInt(process.env.MEXC_RECV_WINDOW_MS ?? '5000', 10)),
    ),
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
  executionMode:
    (process.env.EXECUTION_MODE as ExecutionMode) ??
    ExecutionMode.AUTO_EXCHANGE_ONLY,
  strategy: {
    /** 0 = выкл. Аварийный номинальный потолок на сделку (USDT). */
    maxNotionalUsdt: parseFloat(process.env.MAX_NOTIONAL_USDT ?? '0'),
    /** Дневной стоп по суммарному убытку (USDT). 0 = выкл. Аварийный абсолютный лимит. */
    dailyMaxLossUsdt: parseFloat(process.env.DAILY_MAX_LOSS_USDT ?? '0'),
    /**
     * Основной дневной стоп: суммарный убыток за UTC-сутки как % от введённого
     * банка (baseline). 0 = выкл. Работает только при введённом банке.
     */
    dailyMaxLossPercent: parseFloat(process.env.DAILY_MAX_LOSS_PERCENT ?? '5'),
    /** 0 = выкл. Макс. число исполненных Spot-ордеров за сутки (UTC). */
    maxDailySpotTrades: parseInt(process.env.MAX_DAILY_SPOT_TRADES ?? '0', 10),
    /**
     * Число параллельных слотов позиций. Default 1 — полный паритет с
     * одно-позиционным поведением; поднимать только после наблюдения (§5.7).
     */
    maxConcurrentPositions: parseInt(
      process.env.MAX_CONCURRENT_POSITIONS ?? '1',
      10,
    ),
    /**
     * Потолок суммарного notional открытых позиций как % эквити. Главный
     * ограничитель просадки при нескольких слотах: стопы на MEXC синтетические
     * (живут в процессе бота), поэтому экспозиция = то, что окажется без защиты
     * при падении процесса. 0 = выкл.
     */
    portfolioMaxExposurePercent: parseFloat(
      process.env.PORTFOLIO_MAX_EXPOSURE_PERCENT ?? '40',
    ),
    /**
     * §5.6: пауза между символами в цикле сопровождения — свечи по позициям не
     * уходят на биржу одним burst'ом. Случайная в [0, N] мс, только МЕЖДУ
     * позициями (перед первой не ждём). 0 = выкл.
     */
    managementJitterMaxMs: parseInt(
      process.env.MANAGEMENT_JITTER_MAX_MS ?? '250',
      10,
    ),
    /** 0 = выкл. Пауза на lossStreakCooldownMs после N подряд убыточных SELL. */
    maxConsecutiveLossSells: parseInt(
      process.env.MAX_CONSECUTIVE_LOSS_SELLS ?? '5',
      10,
    ),
    /** Cooldown после серии убытков (мс). По умолчанию 30 мин. */
    lossStreakCooldownMs: parseInt(
      process.env.LOSS_STREAK_COOLDOWN_MS ?? '1800000',
      10,
    ),
    /** Комиссия taker на одну сторону (%). MEXC Spot по умолчанию 0.1. */
    spotTakerFeePercent: parseFloat(
      process.env.SPOT_TAKER_FEE_PERCENT ?? '0.1',
    ),
    /**
     * Буфер проскальзывания (%), добавляемый к знаменателю риск-сайзинга (P1-2):
     * фактический убыток на стопе = slPercent + 2×комиссии + слиппедж, поэтому
     * объём считаем от полного знаменателя, иначе риск на сделку занижен.
     */
    slippageBufferPercent: parseFloat(
      process.env.RISK_SLIPPAGE_BUFFER_PCT ?? '0.1',
    ),
    /**
     * Anti-martingale: риск на сделку растёт после прибыли и откатывается после
     * убытка. Стартовое значение; при пустом RISK_BASE_PERCENT берём legacy
     * RISK_PER_TRADE_PERCENT, чтобы не ломать существующие .env.
     */
    riskBasePercent: parseFloat(
      process.env.RISK_BASE_PERCENT ??
        process.env.RISK_PER_TRADE_PERCENT ??
        '1',
    ),
    /** Пол риска: ниже не опускаемся даже после серии убытков. */
    riskMinPercent: parseFloat(process.env.RISK_MIN_PERCENT ?? '0.5'),
    /** Потолок риска: выше не поднимаемся даже после серии прибылей. */
    riskMaxPercent: parseFloat(process.env.RISK_MAX_PERCENT ?? '2'),
    /** Множитель риска после прибыльной сделки. */
    riskWinMult: parseFloat(process.env.RISK_WIN_MULT ?? '1.25'),
    /** Множитель риска после убыточной сделки. */
    riskLossMult: parseFloat(process.env.RISK_LOSS_MULT ?? '0.5'),
    /**
     * Потолок одной сделки как доля эквити (%). Именно он масштабирует объём
     * вместе с банком; абсолютные MAX_NOTIONAL_USDT / MEXC_SPOT_MAX_QUOTE_USDT
     * остаются аварийным ограничителем (0 = выкл).
     */
    maxNotionalEquityPercent: parseFloat(
      process.env.MAX_NOTIONAL_EQUITY_PERCENT ?? '25',
    ),
    /** Минимальная чистая прибыль TP сверх 2× комиссии (%). */
    minNetTpPercent: parseFloat(process.env.MIN_NET_TP_PERCENT ?? '0.5'),
    /** Минимальный notional ордера (USDT). Дополнительная защита к min notional биржи. */
    minOrderNotionalUsdt: parseFloat(
      process.env.MIN_ORDER_NOTIONAL_USDT ?? '10',
    ),
    /** Период ATR (свечи 1h). */
    atrPeriod: parseInt(process.env.ATR_PERIOD ?? '14', 10),
    /** Множитель ATR для стоп-лосса (SL = entry − multSL × ATR). */
    atrSlMult: parseFloat(process.env.ATR_SL_MULT ?? '1.0'),
    /** Ближний тейк (TP1) — частичная фиксация части позиции подальше (1.5R). */
    atrTp1Mult: parseFloat(process.env.ATR_TP1_MULT ?? '1.5'),
    /** Дальний тейк (TP2) — закрытие остатка после TP1 (даём прибыли расти). */
    atrTp2Mult: parseFloat(process.env.ATR_TP2_MULT ?? '3.5'),
    /** Доля позиции, которую закрываем на TP1 (0.1..0.9). Меньше = больше едет в тренд. */
    tp1SellFraction: parseFloat(process.env.TP1_SELL_FRACTION ?? '0.33'),
    /** После какого профита в ATR включаем трейлинг-стоп. */
    atrTrailActivationMult: parseFloat(
      process.env.ATR_TRAIL_ACTIVATION_MULT ?? '0.7',
    ),
    /** Множитель дистанции трейла до TP1 (× базового риска 1R). */
    trailDistMultBeforeTp1: parseFloat(
      process.env.TRAIL_DIST_MULT_BEFORE_TP1 ?? '1.0',
    ),
    /** Множитель дистанции трейла после TP1: >1 даёт остатку дышать. */
    trailDistMultAfterTp1: parseFloat(
      process.env.TRAIL_DIST_MULT_AFTER_TP1 ?? '1.2',
    ),
    /** Минимальный ADX(14) — нижний floor; основной отбор делает скоринг. */
    adxMin: parseFloat(process.env.ADX_MIN ?? '14'),
    /**
     * Анти-chase A4: пол по ADX(14,1h) на самом входе — отдельный от сканерного
     * adxMin и строже. Вялый тренд (ADX ниже) отрабатывает боковик: цена не
     * доходит до TP и выходит по time-stop у входа около нуля (микро-профит,
     * съедаемый комиссией). Отказ low_adx в tick_skip_regime. 0 = выкл.
     */
    minEntryAdx: parseFloat(process.env.MIN_ENTRY_ADX ?? '20'),
    /**
     * Троттлинг tick_hold_position: логируем только при движении цены на
     * это значение (%) с прошлого записанного тика — иначе почти идентичные
     * тики каждые ~3 мин раздувают audit log/выгрузку без новой информации.
     */
    holdLogMinPriceMovePercent: parseFloat(
      process.env.HOLD_LOG_MIN_PRICE_MOVE_PCT ?? '0.3',
    ),
    /** Heartbeat tick_hold_position (мс) — лог хотя бы раз в этот период, даже без движения цены. */
    holdLogHeartbeatMs: parseInt(
      process.env.HOLD_LOG_HEARTBEAT_MS ?? '900000',
      10,
    ),
    /** Период быстрой EMA (1h). */
    emaFast: parseInt(process.env.EMA_FAST ?? '20', 10),
    /** Период средней EMA (1h) — основной фильтр тренда. */
    emaSlow: parseInt(process.env.EMA_SLOW ?? '50', 10),
    /** Период длинной EMA (1h) — макро-фильтр. */
    emaLong: parseInt(process.env.EMA_LONG ?? '200', 10),
    /** Сколько 4h свечей назад смотреть на swing low. */
    swingLookback4h: parseInt(process.env.SWING_LOOKBACK_4H ?? '12', 10),
    /**
     * Минимальная относительная волатильность (ATR/цена × 100), %. Ниже —
     * skip, чтобы не торговать на «полке», где SL/TP съедаются комиссиями.
     */
    minAtrPercent: parseFloat(process.env.MIN_ATR_PERCENT ?? '0.4'),
    /**
     * Допустимое отклонение фактической средней цены MARKET BUY от рефернсной
     * markPrice стратегии (%). Выше — поднимаем SL (сохраняя SL%) и пишем audit-warn.
     */
    maxBuySlippagePercent: parseFloat(
      process.env.MAX_BUY_SLIPPAGE_PCT ?? '0.5',
    ),
    /**
     * Множитель ATR% для лимита проскальзывания (§5.3): эффективный лимит =
     * ATR% монеты × множитель — растёт для волатильных альтов, сужается для
     * спокойного BTC. 0 = выкл (тогда используется фиксированный MAX_BUY_SLIPPAGE_PCT).
     */
    maxBuySlippageAtrMult: parseFloat(
      process.env.MAX_BUY_SLIPPAGE_ATR_MULT ?? '0.3',
    ),
    /** Требовать ли подтверждение объёмом (последний 1h > sma20). */
    volumeConfirmation: (process.env.VOLUME_CONFIRMATION ?? 'true') === 'true',
    /**
     * Максимальный возраст последней 1h-свечи (мин). Выше — skip (stale_klines).
     */
    maxKlineAgeMinutes: parseInt(
      process.env.MAX_KLINE_AGE_MINUTES ?? '120',
      10,
    ),
    /** Лимит ликвидности: доля от 1h-объёма (в %). */
    liquidityVol1hCapPct: parseFloat(
      process.env.LIQUIDITY_VOL1H_CAP_PCT ?? '5',
    ),
    /** Свечей 4h назад для оценки наклона EMA50(4h). */
    ema50Slope4hLookback: parseInt(
      process.env.EMA50_4H_SLOPE_LOOKBACK ?? '6',
      10,
    ),
    /** Буфер «зоны касания» EMA20(1h) для триггера отката (%). */
    pullbackEmaBufferPct: parseFloat(
      process.env.PULLBACK_EMA_BUFFER_PCT ?? '0.25',
    ),
    /** Потолок ширины ATR-стопа в %. Шире — skip (сайзинг по риску ломается). */
    maxSlPercent: parseFloat(process.env.MAX_SL_PERCENT ?? '3.0'),
    /** Минимальный скор для входа (0..~130 с моментум-компонентами). */
    minScore: parseFloat(process.env.STRATEGY_MIN_SCORE ?? '55'),
    /**
     * Анти-chase A1: потолок роста за окно SCANNER_MOMENTUM_LOOKBACK (%).
     * Выше — skip (chase_extended_24h): движение уже реализовалось, а 8ч-горизонт
     * сопровождения ловит откат. 0 = выкл.
     */
    maxEntryReturn24hPct: parseFloat(
      process.env.MAX_ENTRY_RETURN_24H_PCT ?? '8',
    ),
    /**
     * Анти-chase A2: потолок отрыва цены от EMA20(1h) в долях ATR. «Откат в
     * тренде» по определению — вход у EMA20. 0 = выкл.
     */
    maxEntryAboveEma20Atr: parseFloat(
      process.env.MAX_ENTRY_ABOVE_EMA20_ATR ?? '1.5',
    ),
    /**
     * Анти-chase A3: жёсткий потолок RSI(1h) для входа — гейт, а не штраф в
     * скоринге (−12 баллов перекрывались breakout+emaStack). 0 = выкл.
     */
    rsiEntryMax: parseFloat(process.env.RSI_ENTRY_MAX ?? '70'),
    /** Сколько баров назад искать максимум для детектора пробоя (моментум). */
    breakoutLookback: parseInt(process.env.BREAKOUT_LOOKBACK ?? '20', 10),
    /** Включить моментум-профиль входа (пробой/ускорение) в дополнение к откату. */
    momentumEntryEnabled:
      (process.env.MOMENTUM_ENTRY_ENABLED ?? 'true') === 'true',
    /**
     * Сторож сопровождения: столько тиков подряд не удаётся получить цену/баланс
     * по открытой позиции, прежде чем прислать алерт «позиция без контроля».
     */
    positionWatchdogMaxFailures: parseInt(
      process.env.POSITION_WATCHDOG_MAX_FAILURES ?? '3',
      10,
    ),
    /**
     * K4: механический BTC-режим-гейт входов. При слабом BTC (ниже EMA50(4h) с
     * наклоном вниз, либо суточное изменение ниже порога) новые входы по альтам
     * закрыты — сопровождение открытой позиции продолжается.
     */
    btcRegimeGateEnabled:
      (process.env.BTC_REGIME_GATE_ENABLED ?? 'true') === 'true',
    /** Символ-барометр рынка для BTC-гейта. */
    btcRegimeSymbol: (process.env.BTC_REGIME_SYMBOL ?? 'BTCUSDT').trim(),
    /** Порог суточного изменения BTC (%), ниже которого входы закрыты. */
    btcRegimeChange24hMinPct: parseFloat(
      process.env.BTC_REGIME_CHANGE24H_MIN_PCT ?? '-3',
    ),
    /**
     * Хистерезис K4: сколько подряд тиков сырое значение risk-off/risk-on должно
     * повторяться, прежде чем гейт реально сменит allowEntries. Без него цена BTC
     * на границе EMA50(4h) даёт флип-флоп каждый тик и спам паузы/резюме в Telegram.
     */
    btcRegimeHysteresisTicks: parseInt(
      process.env.BTC_REGIME_HYSTERESIS_TICKS ?? '2',
      10,
    ),
    /**
     * K6: после скольких подряд неудачных SELL по символу слать Telegram-алерт и
     * включать backoff попыток (защита от вечного цикла при приостановке торгов
     * парой на бирже). 0 = выкл.
     */
    sellFailureAlertThreshold: parseInt(
      process.env.SELL_FAILURE_ALERT_THRESHOLD ?? '5',
      10,
    ),
    /**
     * Time-stop (§6.2): позиция, не дошедшая ни до TP1, ни до трейлинга за N часов,
     * закрывается по рынку (exitKind time_stop) — капитал не заперт в боковике.
     * 0 = выкл.
     */
    timeStopHours: parseFloat(process.env.TIME_STOP_HOURS ?? '8'),
    /**
     * P2-4 «мягкая ротация»: зависшую в ±R позицию можно закрыть ради явно более
     * сильного кандидата сканера. Рискованная механика — по умолчанию ВЫКЛ,
     * включать после наблюдения за поведением бота.
     */
    rotationEnabled: (process.env.ROTATION_ENABLED ?? 'false') === 'true',
    /** Мин. удержание позиции перед ротацией (мс). По умолчанию 4 ч. */
    rotationMinHoldMs: parseInt(
      process.env.ROTATION_MIN_HOLD_MS ?? '14400000',
      10,
    ),
    /** Ротация только в «нулевой зоне»: |mark−avg| ≤ этот × initialStopDist (доли R). */
    rotationNeutralZoneR: parseFloat(
      process.env.ROTATION_NEUTRAL_ZONE_R ?? '0.3',
    ),
    /** Мин. скор кандидата сканера, оправдывающий ротацию. */
    rotationMinCandidateScore: parseFloat(
      process.env.ROTATION_MIN_CANDIDATE_SCORE ?? '70',
    ),
    /** Не более N ротаций за UTC-сутки (анти-зацикливание). */
    rotationMaxPerDay: parseInt(process.env.ROTATION_MAX_PER_DAY ?? '2', 10),
    /** Троттлинг скан-прохода ротации (мс): не чаще раза в час. */
    rotationScanMinIntervalMs: parseInt(
      process.env.ROTATION_SCAN_MIN_INTERVAL_MS ?? '3600000',
      10,
    ),
    /**
     * P2 giveback-guard (SELL_FIX_PLAN §4): механическая страховка без ИИ.
     * Если «неразогнанная» позиция (TP1 не взят, трейл не активирован) успела
     * достичь ≥ givebackActivationR риска в прибыли и сползла обратно к ≤ 0 —
     * выходим (exitKind 'giveback'), не дожидаясь time-stop на локальном дне.
     * По умолчанию ВЫКЛ: включать после наблюдения за эффектом P0, не крутить
     * одновременно с ним (геометрия принята без бэктеста).
     */
    givebackEnabled: (process.env.GIVEBACK_ENABLED ?? 'false') === 'true',
    /** Порог активации giveback: пиковая прибыль в долях R (initialStopDist). */
    givebackActivationR: parseFloat(process.env.GIVEBACK_ACTIVATION_R ?? '0.5'),
    /**
     * P1 (SELL_FIX_PLAN §3): master-switch AI-выходов. По умолчанию ВЫКЛ —
     * сначала наблюдаем эффект P0 в изоляции. Жёсткие предохранители
     * (SL/emergency/трейлинг/TP) остаются механическими и НЕ проходят через ИИ.
     */
    aiExitEnabled: (process.env.AI_EXIT_ENABLED ?? 'false') === 'true',
    /** Порог уверенности — и для HOLD в гейте time_stop (§3.1), и для SELL в review (§3.2). */
    aiExitMinConfidence: parseFloat(process.env.AI_EXIT_MIN_CONFIDENCE ?? '65'),
    /** Интервал периодического AI-review открытой позиции (мс). 0 = выкл. */
    aiExitReviewIntervalMs: parseInt(
      process.env.AI_EXIT_REVIEW_INTERVAL_MS ?? '3600000',
      10,
    ),
    /** Анти-дёрганье: не продавать по ai_exit раньше этого возраста позиции (мс). */
    aiExitMinHoldMs: parseInt(process.env.AI_EXIT_MIN_HOLD_MS ?? '7200000', 10),
    /**
     * C2: отдельный флаг на ИИ-продление time_stop. По умолчанию ВЫКЛ:
     * единственное срабатывание за неделю наблюдений ухудшило результат, а качество
     * ИИ-решений по выходам не подтверждено. Механика одного продления цела.
     */
    aiTimeStopExtensionEnabled:
      (process.env.AI_TIME_STOP_EXTENSION_ENABLED ?? 'false') === 'true',
    /** Продление дедлайна time_stop при HOLD от ИИ (часы). 0 = гейт time_stop выключен. */
    aiTimeStopExtensionHours: parseFloat(
      process.env.AI_TIME_STOP_EXTENSION_HOURS ?? '4',
    ),
    /**
     * P2.1 (SELL_FIX_PLAN §4): BUY market по base-quantity (заранее округлённой
     * вниз к stepSize с поправкой на комиссию), а не по quoteOrderQty — меньше
     * пыли на каждой покупке. По умолчанию ВЫКЛ: путь размещения ордера не
     * покрыт unit-тестами (mexc-spot.service.ts без spec), включать после
     * проверки на реальных сделках/testnet.
     */
    buyByBaseQtyEnabled:
      (process.env.BUY_BY_BASE_QTY_ENABLED ?? 'false') === 'true',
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
    universe: (
      process.env.MOM_UNIVERSE ??
      'BTC_USDT,ETH_USDT,BNB_USDT,XRP_USDT,SOL_USDT,ADA_USDT,DOGE_USDT,' +
        'LTC_USDT,LINK_USDT,BCH_USDT,ETC_USDT,DOT_USDT,ATOM_USDT,AVAX_USDT,' +
        'NEAR_USDT,FILECOIN_USDT,UNI_USDT,AAVE_USDT,INJ_USDT,XMR_USDT,' +
        'ZEC_USDT,APT_USDT,ARB_USDT,OP_USDT,SUI_USDT,TRUMPOFFICIAL_USDT,' +
        'ETHFI_USDT'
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
     * 2026-07-25. Точная per-symbol проверка (minVol/volScale конкретного
     * контракта) — в RebalanceService. Ставить порог НИЖЕ худшего случая нельзя:
     * PortfolioService построит портфель, часть ног которого RebalanceService
     * молча отбросит (leg_below_min), сломав долларную нейтральность.
     */
    minLegNotionalUsdt: parseFloat(
      process.env.MOM_MIN_LEG_NOTIONAL_USDT ?? '20',
    ),
    /** Circuit breaker: просадка эквити (%) → закрыть всё и встать до ручного снятия. */
    maxEquityDrawdownPercent: parseFloat(
      process.env.MOM_MAX_EQUITY_DRAWDOWN_PCT ?? '20',
    ),
  },
  futures: {
    /** MEXC contract API — отдельный хост и подпись, это НЕ spot v3. */
    baseUrl: (
      process.env.MEXC_FUTURES_BASE_URL ?? 'https://contract.mexc.com'
    ).trim(),
    apiKey: (process.env.MEXC_FUTURES_API_KEY ?? '').trim(),
    apiSecret: (process.env.MEXC_FUTURES_API_SECRET ?? '').trim(),
    /**
     * PAPER — ордера не уходят на биржу (только план в лог), публичные данные
     * читаются по-настоящему; TESTNET/LIVE — реальные ордера. Дефолт PAPER:
     * забытая переменная не должна оказаться живой торговлей.
     */
    executionMode: (
      process.env.FUTURES_EXECUTION_MODE ?? FuturesExecutionMode.PAPER
    ).trim() as FuturesExecutionMode,
  },
  ai: {
    provider: 'deepseek',
    deepseek: {
      enabled: (process.env.DEEPSEEK_ENABLED ?? 'true') === 'true',
      /** Опрашивать /user/balance DeepSeek: процент израсходованного депозита + стоп при исчерпании. */
      balanceCheckEnabled:
        (process.env.DEEPSEEK_BALANCE_CHECK_ENABLED ?? 'true') === 'true',
      /**
       * База для процента использования. 0 = авто (пиковый наблюдённый баланс),
       * иначе фиксированный максимум депозита в валюте аккаунта DeepSeek (USD).
       */
      depositMaxUsdt: parseFloat(process.env.DEEPSEEK_DEPOSIT_MAX_USDT ?? '0'),
      /** Порог «токены кончились»: остаток ≤ этого (валюта баланса) → полная блокировка входов. */
      balanceMinUsdt: parseFloat(
        process.env.DEEPSEEK_BALANCE_MIN_USDT ?? '0.05',
      ),
      /** TTL кэша опроса баланса (мс). По умолчанию 15 мин — баланс меняется медленно. */
      balanceCacheMs: parseInt(
        process.env.DEEPSEEK_BALANCE_CACHE_MS ?? '900000',
        10,
      ),
      /** Платный ключ из platform.deepseek.com (списывается с баланса). */
      apiKey: (process.env.DEEPSEEK_API_KEY ?? '').trim(),
      /** deepseek-v4-pro — точнее на чеклистах; deepseek-v4-flash — дешевле и быстрее. */
      model: (process.env.DEEPSEEK_MODEL ?? 'deepseek-v4-pro').trim(),
      baseUrl: (
        process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com'
      ).trim(),
      /**
       * Серверный веб-поиск DeepSeek: новостной фон перед входом. Работает только
       * через Anthropic-совместимый эндпоинт; если аккаунт инструмент не отдаёт,
       * сервис сам отключает поиск и продолжает без него.
       */
      webSearch: (process.env.DEEPSEEK_WEB_SEARCH ?? 'true') === 'true',
      /** Потолок поисковых запросов на одно решение (цена и латентность). */
      webSearchMaxUses: parseInt(
        process.env.DEEPSEEK_WEB_SEARCH_MAX_USES ?? '3',
        10,
      ),
      /** true = без ответа ИИ входы запрещены (fail-closed вместо fail-open). */
      required: (process.env.DEEPSEEK_REQUIRED ?? 'false') === 'true',
      /** Низкая температура: решение должно быть воспроизводимым, а не «творческим». */
      temperature: parseFloat(process.env.DEEPSEEK_TEMPERATURE ?? '0.2'),
      /**
       * Бюджет делят thinking-блоки, результаты веб-поиска и сам ответ: на 1200
       * модель обрывалась до JSON (stop_reason=max_tokens).
       */
      maxTokens: parseInt(process.env.DEEPSEEK_MAX_TOKENS ?? '12000', 10),
      /** Таймаут запроса (мс): thinking + веб-поиск занимают 30–60 с. */
      timeoutMs: parseInt(process.env.DEEPSEEK_TIMEOUT_MS ?? '90000', 10),
      /** Минимальная уверенность для подтверждения BUY (0..100). */
      minConfidence: parseFloat(process.env.DEEPSEEK_MIN_CONFIDENCE ?? '60'),
      /**
       * Более строгий порог уверенности для входа, следующего сразу после
       * убыточного закрытия — доп. защита поверх cooldown на смену символа.
       */
      minConfidenceAfterLoss: parseFloat(
        process.env.AI_MIN_CONFIDENCE_AFTER_LOSS ?? '75',
      ),
      /** TTL кэша решений (мс). При тике 3 мин и pullback-стратегии 5 мин достаточно. */
      cacheMs: parseInt(process.env.DEEPSEEK_CACHE_MS ?? '300000', 10),
      /**
       * Сколько отказов ИИ подряд (парсинг/429/таймаут) до Telegram-алерта.
       * Входы блокируются fail-closed на каждом отказе, но алертить о каждом —
       * шум; серия же означает, что фильтр действительно не работает.
       */
      consecutiveFailureAlertThreshold: parseInt(
        process.env.AI_CONSECUTIVE_FAILURE_ALERT ?? '3',
        10,
      ),
    },
    /** Сколько дней хранить журнал решений ИИ (cron-очистка раз в сутки). */
    decisionRetentionDays: parseInt(
      process.env.AI_DECISION_RETENTION_DAYS ?? '30',
      10,
    ),
  },
  autoTrade: {
    /** Интервал тика авто-торговли (мс), по умолчанию 3 мин */
    intervalMs: parseInt(process.env.AUTO_TRADE_INTERVAL_MS ?? '180000', 10),
    /** UTC окно `08:00-21:00` или пусто = без фильтра по часам */
    tradingWindowUtc: process.env.TRADING_WINDOW_UTC ?? '',
    /** UTC дни: `1-5` (Пн–Пт), пусто = все дни */
    tradingDaysUtc: process.env.TRADING_DAYS_UTC ?? '',
    /**
     * Окно в МСК `09:00-23:00`; приоритетнее UTC-варианта. Ограничивает только
     * ВХОД в позицию — сопровождение (SL/TP/трейлинг) работает круглосуточно.
     */
    tradingWindowMsk: process.env.TRADING_WINDOW_MSK ?? '',
    /** Дни недели по МСК: `1-5` (Пн–Пт), пусто = все дни */
    tradingDaysMsk: process.env.TRADING_DAYS_MSK ?? '',
    /**
     * 0 = выкл. При заданном STATS_EQUITY_BASELINE_USDT — пауза автоторговли,
     * если эквити упало ниже baseline более чем на N %.
     */
    maxEquityDrawdownPercent: parseFloat(
      process.env.AUTO_TRADE_MAX_EQUITY_DRAWDOWN_PERCENT ?? '15',
    ),
    /**
     * K1 watchdog: если тик-цикл не завершался дольше N интервалов при ОТКРЫТОЙ
     * позиции — Telegram-алерт «позиция без контроля». Ловит зависший/сломанный
     * цикл внутри живого процесса (полное падение процесса — забота docker restart).
     */
    watchdogEnabled:
      (process.env.AUTOTRADE_WATCHDOG_ENABLED ?? 'true') === 'true',
    /** Сколько тик-интервалов без завершённого тика считать «залипанием». */
    watchdogStaleIntervals: parseFloat(
      process.env.AUTOTRADE_WATCHDOG_STALE_INTERVALS ?? '2',
    ),
    /**
     * K3 (1.6): быстрый интервал сопровождения ОТКРЫТОЙ позиции (мс) — только
     * SL/emergency/трейл/TP, без скана рынка. Сокращает слепоту между полными
     * тиками. 0 = выкл (сопровождение идёт только на полном intervalMs). Игнор,
     * если ≥ intervalMs. Реком. 30000–60000.
     */
    manageIntervalMs: parseInt(
      process.env.AUTOTRADE_MANAGE_INTERVAL_MS ?? '45000',
      10,
    ),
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
  scanner: {
    /** Включить мультивалютный сканер и ротацию. Выкл = торговля MEXC_SPOT_SYMBOL. */
    enabled: (process.env.SCANNER_ENABLED ?? 'false') === 'true',
    /** Сколько топ-символов по обороту 24ч держать во вселенной. */
    universeSize: parseInt(process.env.SCANNER_UNIVERSE_SIZE ?? '30', 10),
    /** Минимальный оборот 24ч (в quote/USDT) для попадания во вселенную. */
    minQuoteVolume24h: parseFloat(
      process.env.SCANNER_MIN_QUOTE_VOLUME_24H ?? '0',
    ),
    /** Порог моментум-скора кандидата (0..~90). */
    candidateMinScore: parseFloat(
      process.env.SCANNER_CANDIDATE_MIN_SCORE ?? '35',
    ),
    /** Окно доходности для моментума (в 1h-барах). */
    momentumLookback: parseInt(
      process.env.SCANNER_MOMENTUM_LOOKBACK ?? '24',
      10,
    ),
    /** Лимит 1h-свечей на символ при скане. */
    klinesLimit: parseInt(process.env.SCANNER_KLINES_LIMIT ?? '120', 10),
    /** Максимум символов, по которым тянем свечи за один скан (rate-limit). */
    maxSymbolsPerScan: parseInt(
      process.env.SCANNER_MAX_SYMBOLS_PER_SCAN ?? '20',
      10,
    ),
    /** Сколько кандидатов пробовать открыть за тик (evaluateBuySetup+AI). */
    maxEntryEvaluations: parseInt(
      process.env.SCANNER_MAX_ENTRY_EVALUATIONS ?? '5',
      10,
    ),
    /** Пауза сканера, когда нет кандидатов (мс). */
    searchCooldownMs: parseInt(
      process.env.SCANNER_SEARCH_COOLDOWN_MS ?? '600000',
      10,
    ),
    /** Бан символа после убытка по нему (мс). */
    symbolLossCooldownMs: parseInt(
      process.env.SCANNER_SYMBOL_LOSS_COOLDOWN_MS ?? '3600000',
      10,
    ),
    /**
     * Бан только что закрытого символа независимо от исхода (прибыль/убыток) —
     * без этого сканер на следующем тике почти всегда выбирает тот же символ,
     * т.к. моментум за один тик не успевает измениться.
     */
    symbolReentryCooldownMs: parseInt(
      process.env.SCANNER_SYMBOL_REENTRY_COOLDOWN_MS ?? '900000',
      10,
    ),
    /** TTL кэша вселенной (сек). */
    cacheTtlSec: parseInt(process.env.SCANNER_CACHE_TTL_SEC ?? '300', 10),
    /**
     * Доп. блэклист символов через запятую — пополнять без релиза (новые
     * стейблы/пеги, странные инструменты). Статический STABLE_PAIR_BLACKLIST
     * в коде остаётся первой линией защиты (§2.3).
     */
    extraBlacklist: (process.env.SCANNER_EXTRA_BLACKLIST ?? '').trim(),
    /**
     * Мин. число 1h-свечей для оценки кандидата сканером — грубый прокси
     * возраста листинга. Выше — свежелистнутые хайповые монеты с нестабильной
     * историей дольше не пролезают в кандидаты (§2.3).
     */
    minCandlesRequired: parseInt(
      process.env.SCANNER_MIN_CANDLES_REQUIRED ?? '55',
      10,
    ),
    /**
     * B1: потолок доходности за окно моментума (%). Параболические кандидаты
     * выбывают до regime-оценки (parabolic_return) и не занимают слоты. 0 = выкл.
     */
    maxReturnPct: parseFloat(process.env.SCANNER_MAX_RETURN_PCT ?? '10'),
    /**
     * B1: потолок ATR% кандидата (atr_too_high). Без него монета с ATR 9%
     * занимала слот №1 каждый скан, будучи заведомо непроходной по wide_stop.
     * 0 = выкл.
     */
    maxAtrPercent: parseFloat(process.env.SCANNER_MAX_ATR_PERCENT ?? '4'),
    /**
     * B4: минимальный возраст листинга (сутки) по числу доступных 1d-свечей.
     * У свежих листингов нет истории для EMA200/4h-тренда. 0 = выкл.
     */
    minSymbolAgeDays: parseInt(
      process.env.SCANNER_MIN_SYMBOL_AGE_DAYS ?? '30',
      10,
    ),
  },
});
