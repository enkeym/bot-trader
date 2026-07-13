# Аудит и исправление уязвимостей торгового бота

> План утверждён 2026-07-13. Статус выполнения — в конце файла.

## Context

Бот (NestJS + Bybit Spot V5 + DeepSeek) торгует реальными деньгами по стратегии «откат в тренде» с мультивалютным сканером. Аудит логики выявил уязвимости, способные привести к сливу бюджета: рассинхрон позиции при недополученном fill, отсутствие защиты от проскальзывания, PnL без учёта комиссий (искажает anti-martingale и loss-streak), «мягкая» защита от просадки банка, баги промпта ИИ на дешёвых монетах и игнорируемые env-переменные. По решению владельца: kill-switch = жёсткая блокировка + сопровождение позиции; лимиты = общий % + дневной % от банка; без введённого банка торговля блокируется; ИИ — починить промпт и данные (без нового AI-контура).

## Найденные проблемы (по убыванию критичности)

### A. Критические (прямой риск слива)

**A1. Fill = нули → двойная покупка.** `BybitSpotService.fetchOrderFill` (src/bybit/bybit-spot.service.ts:309) после 6 попыток × 300 мс возвращает нули. `tryOpenPosition` (src/order/simulation.service.ts:878) применяет `applyBuyFill` с нулями → `tracked=0`, бот считает себя «флэт», хотя деньги на бирже потрачены. Следующий тик (3 мин) покупает снова. Для SELL аналогично: монеты проданы, а `tracked` не изменился.

**A2. MAX_BUY_SLIPPAGE_PCT не используется нигде.** В `configuration.ts` ключ `strategy.maxBuySlippagePercent` объявлен (с комментарием о задуманном поведении), env валидируется, но использований в src — ноль. MARKET BUY на неликвидной монете из сканера может исполниться сильно хуже расчётной цены — риск на сделку превышает плановый.

**A3. Защита от просадки банка — мягкая и дырявая.** `RiskService.checkEquityDrawdownVsBaseline` (src/risk/risk.service.ts):
- только пауза входов, снимается сама при росте equity (болтанка вкл/выкл);
- fail-open: ошибка API баланса → `{ok:true}` — торгуем без защиты;
- банк не введён (`baseline == null`) → защита молча выключена;
- дневной лимит только в USDT (50$ при малом банке = огромная доля).

**A4. realizedPnlUsdtEstimate без комиссий.** В SELL-ветке `manageOpenPosition`: `realizedEst = cumExecValue − executedQty×avgEntry`. Комиссия taker (0.1% с каждой стороны, ~0.2% на круг) не вычитается → PnL завышен. Последствия каскадные: anti-martingale повышает риск после фактически убыточной сделки; loss-streak и DAILY_MAX_LOSS не срабатывают; /stats и /bank врут.

### B. Логика продажи

**B5. Balance divergence не блокирует SELL.** Проверка `balanceDivergenceBlocksRoundtrip` выполняется только в hold-ветке (`exitKind == null`) и только пишет audit-лог. В SELL-ветке проверки нет — заявленное в .env.example «блокируем SELL при сильном расхождении» не реализовано.

**B6. Идемпотентность фиктивная.** `createIdempotent` вызывается ПОСЛЕ `placeMarketOrder` — ключ защищает только запись в БД, не от повторного ордера.

**B7. Dust-позиция бросается молча.** При `belowMinNotional` состояние обнуляется, монеты остаются на бирже, в TG уведомления нет.

### C. ИИ-контур

**C8. `toFixed(2)` ломает промпт на монетах < $0.01.** В `buildPrompt` и `buildCacheKey` (src/ai/deepseek.service.ts) все цены/EMA/closes форматируются `toFixed(2)` → для PEPE-подобных монет ИИ получает «0.00 / 0.00 / 0.00» и решает на мусоре; cache key коллапсирует.

**C9. Чеклист «оценить объём», а данных объёма нет.** Пункт 5 чеклиста просит оценить объём, но в `AiEntryContext` объём не передаётся — модель либо гадает, либо всегда флагует.

**C10. Промпт/семантика confidence.** «SKIP → confidence — твоя уверенность в направлении» двусмысленно. Уточнить: confidence всегда = уверенность в решении.

### D. Env и конфигурация

**D11. LIQUIDITY_VOL1H_CAP_PCT игнорируется** — в `tryOpenPosition` захардкожено `* 0.05` вместо `strategy.liquidityVol1hCapPct`.

**D12. Нет cross-field валидации env:** `RISK_MIN ≤ RISK_BASE ≤ RISK_MAX`, `RISK_WIN_MULT > 1`, `RISK_LOSS_MULT < 1`, `ATR_TP1_MULT < ATR_TP2_MULT`, `TP1_SELL_FRACTION ∈ (0,1)`, `DEEPSEEK_MIN_CONFIDENCE ≤ AI_MIN_CONFIDENCE_AFTER_LOSS ≤ 100`.

**D13. Рассинхрон .env / .env.example:** MIN_NET_TP_PERCENT (0.5 vs 0.3), SCANNER_ENABLED, DEEPSEEK_REQUIRED (для реальных денег должен быть true).

### E. Сканер (минорное)

**E14.** Нет blacklist стейбл-пар (USDC/FDUSD/DAI — сейчас отсеиваются фильтром `not_rising` случайно, не гарантированно).

## План исправления

### Шаг 1 — Kill-switch и лимиты от банка (A3)

Файлы: `src/risk/risk.service.ts`, `src/autotrade/auto-trade.service.ts`, `src/drizzle/schema.ts` (+ миграция), `src/config/configuration.ts`, `src/config/env.validation.ts`, `.env`, `.env.example`.

1. Новые поля `botState`: `blockedReason: text | null`, `blockedAt: timestamp | null` (миграция drizzle).
2. Новый env `DAILY_MAX_LOSS_PERCENT` (default 5, 0=выкл) → `strategy.dailyMaxLossPercent`. Дневной убыток считается от `capital.getBaselineUsdt()`; USDT-лимит остаётся аварийным (0=выкл).
3. `checkEquityDrawdownVsBaseline`:
   - срабатывание → **жёсткая блокировка**: `blockedReason='equity_drawdown'` + TG-алерт с цифрами (baseline, equity, floor). Разблокировка только вручную. Открытая позиция продолжает сопровождаться (автоторговля не выключается — тик работает, блокируются только новые входы).
   - fail-closed: 3 подряд неудачных запроса equity → пауза входов + TG-предупреждение.
4. Банк не введён → gate `bank_not_initialized`, входы запрещены, TG «введите банк через ▶️».
5. Новые статусы/сообщения: state `BLOCKED`, причины `bank_not_initialized`, `equity_check_failed`.

### Шаг 2 — Reconciliation fill (A1, B6)

Файлы: `src/bybit/bybit-spot.service.ts`, `src/order/simulation.service.ts`.

1. `fetchOrderFill`: 10 попыток с экспоненциальным backoff (~15 с суммарно); явный исход `outcome: 'filled' | 'empty' | 'unknown'` (empty = ордер отменён биржей без исполнения — деньги не потрачены).
2. `outcome='unknown'` после BUY/SELL: НЕ считать сделку завершённой. Интент → статус `UNRECONCILED`, `blockedReason='unreconciled_fill'`, TG-алерт. На следующем тике досверка по orderId (`getOrderFill`): filled → восстановить позицию/завершить выход и снять блок; empty → интент FAILED, снять блок; unknown → остаёмся заблокированными.
3. B6: интент создаётся ДО отправки ордера (PENDING), после fill переводится в EXECUTED/FAILED/UNRECONCILED. Дубликат ключа → ордер не отправляется. Stale PENDING (краш между отправкой и записью) → блокировка + ручная сверка.

### Шаг 3 — Комиссии в PnL (A4)

1. `fetchOrderFill` дополнительно возвращает `cumExecFee` (BUY — в base, SELL — в quote).
2. BUY: `tracked` уменьшается на комиссию (реально доступное количество).
3. SELL: `realizedEst = (cumExecValue − feeQuote) − executedQty × avgEntry`.
4. Fallback: fee недоступен → оценочно вычитается `spotTakerFeePercent`.

### Шаг 4 — Slippage guard (A2)

Файл: `src/order/simulation.service.ts` (tryOpenPosition).

- До BUY: повторная проверка тикера — цена ушла от расчётной больше `maxBuySlippagePercent` → skip `price_moved`.
- После fill: отклонение факт. цены > лимита → audit-warn (SL/TP уже считаются от фактической entry); > 3× лимита → немедленный выход MARKET SELL (`exitKind='slippage_exit'`) с TG-алертом.

### Шаг 5 — Логика продажи (B5, B7)

1. Divergence-проверка переносится в SELL-ветку: `block=true` → SELL не отправляется, audit-warn + TG-алерт.
2. Dust-ситуация: TG-уведомление «позиция брошена как пыль: N монет ≈ $X».

### Шаг 6 — ИИ: промпт и данные (C8–C10)

1. `toFixed(2)` → форматирование значащими цифрами (`fmtPrice`: ≥1 → 2 знака; <1 → 4–6 значащих) в `buildPrompt`, `buildCacheKey`, `buildTradeNotification`.
2. В `AiEntryContext` и промпт: `lastVol1h`, `avgVol20`, `volumeConfirmed`, `quoteVolume24h`.
3. Уточнить: «confidence — уверенность в ПРИНЯТОМ решении (BUY или SKIP)».
4. `buildCacheKey`: + tp1/tp2/sl-проценты и trend4hUp.

### Шаг 7 — Env-исправления (D11–D13, E14)

1. `liquidityCap = quoteVol1hAvg × (liquidityVol1hCapPct / 100)` из конфига.
2. `env.validation.ts`: cross-field проверки (список в D12) с понятными ошибками при старте.
3. Синхронизировать `.env.example` (+ `DAILY_MAX_LOSS_PERCENT`, DEEPSEEK_REQUIRED=true для реальных денег).
4. Сканер: blacklist стейбл-пар (`USDCUSDT`, `FDUSDUSDT`, `DAIUSDT`, `TUSDUSDT`, `USDEUSDT`).

### Шаг 8 — Тест-кейсы

- risk-sizing: clamp при перепутанных min/max.
- spot-roundtrip: SELL с fee, PnL с комиссиями обеих сторон.
- reconciliation: fill=нули → UNRECONCILED + блокировка; восстановление на следующем тике; empty → разблокировка.
- kill-switch: просадка ≥ порога → BLOCKED, не снимается ростом equity; банк не введён → `bank_not_initialized`; 3 ошибки API → пауза.
- дневной % лимит: убытки с учётом fee, границы UTC-суток.
- slippage: fill хуже лимита → warn; хуже 3× → аварийный выход; price_moved до ордера.
- deepseek: `fmtPrice` для 0.0000123; `buildCacheKey` различает низкоценовые сетапы; `parseConfidence` словесные значения.
- divergence в SELL-ветке блокирует продажу.

### Шаг 9 — Верификация

1. `pnpm test` — все unit-спеки.
2. `pnpm build` + запуск на testnet (`BYBIT_BASE_URL=https://api-testnet.bybit.com`): полный цикл вход → TP1 → трейлинг → выход; TG-сообщения о блокировках (симуляция: `AUTO_TRADE_MAX_EQUITY_DRAWDOWN_PERCENT=0.1`).
3. Сценарий «банк не введён» — бот не входит и пишет причину.
4. /stats и /bank: PnL с комиссиями согласуется с балансом биржи.

## Порядок работ

Шаги 1–2 (защита банка + reconciliation) — первыми, это прямой риск денег. Затем 3–5 (PnL/slippage/продажа), затем 6–7 (ИИ/env). Тесты пишутся вместе с каждым шагом.

## Статус выполнения

- [x] Шаг 1 — Kill-switch и лимиты от банка (schema + миграция `0004_bot_block_state`, `DAILY_MAX_LOSS_PERCENT`, fail-closed equity, `bank_not_initialized`, state `BLOCKED`, TG-сообщения, клавиатура)
- [x] Шаг 2 — Reconciliation fill (fill outcome `filled/empty/unknown`, PENDING-интент до ордера, UNRECONCILED + блокировка, досверка по orderId, stale-PENDING защита)
- [x] Шаг 3 — Комиссии в PnL (`cumExecFee`: BUY уменьшает tracked, SELL вычитается из выручки; fallback на `SPOT_TAKER_FEE_PERCENT`)
- [x] Шаг 4 — Slippage guard (пре-чек тикера `price_moved`, audit-warn при > лимита, аварийный `slippage_exit` при > 3× лимита)
- [x] Шаг 5 — Логика продажи (divergence блокирует SELL + TG-алерт раз в час; dust-алерт в TG)
- [x] Шаг 6 — ИИ промпт и данные (`fmtPrice` для цен < $1, объёмы и оборот 24ч в контексте, уточнён confidence, расширен cache key)
- [x] Шаг 7 — Env-исправления (liquidityVol1hCapPct из конфига, cross-field валидация, синхронизация .env.example, blacklist стейбл-пар)
- [x] Шаг 8 — Тесты (117 passed: fmtPrice, env cross-валидация, circuit breaker fail-closed/details, statusMessage/клавиатура BLOCKED)
- [ ] Шаг 9 — Ручная верификация на testnet (запустить `make up` — применит миграцию 0004; прогнать цикл вход → TP1 → выход; проверить блокировки с `AUTO_TRADE_MAX_EQUITY_DRAWDOWN_PERCENT=0.1`)

## Отдельное замечание (не код)

В `.env` лежат реальные `TELEGRAM_BOT_TOKEN` и `DEEPSEEK_API_KEY`. Файл в `.gitignore` и в git не попал, но показывался в рабочих сессиях — рекомендуется ротировать оба ключа.

## Второй раунд: приоритетный план из docs/ai-strategy-audit.md §8

- [x] 1. `activeSymbol` — единственный источник истины при `tracked>0` независимо от `SCANNER_ENABLED`/`BYBIT_SPOT_SYMBOL`; пустой `activeSymbol` при открытой позиции → блокировка тика + TG-алерт вместо молчаливого `configSymbol`. `setActiveSymbol`/`onPositionClosed` теперь вызываются всегда (убран гейт `scanner.enabled()` в 5 местах simulation.service.ts).
- [x] 2. Сторож сопровождения: `managementFailed` в `SimulationTickResult`, in-memory счётчик подряд неудачных тиков, TG-алерт при `POSITION_WATCHDOG_MAX_FAILURES` (default 3) через тот же механизм FAILED-order-intent, что и другие алерты.
- [x] 3. Проверки баланса/сайзинга/ликвидности/minNotional переставлены до `ai.confirmEntry()` — ИИ теперь последний и самый дорогой фильтр в `tryOpenPosition`.
- [x] 4. Ключ кэша ИИ переведён на `lastCandleOpenTime` (1h-свеча) вместо живой `markPrice` — TTL-кэш теперь реально срабатывает в рамках одной свечи.
- [x] 5. Предупреждение о минимальном рабочем банке (`RiskService.minWorkingBankUsdt`) при подтверждении ввода банка в Telegram, если вложенный капитал ниже порога.
- [x] 6. Промпт ИИ: `baseAsset` в контексте и веб-поиске (тикеры-омонимы), строка изменения BTC за 24ч, анти-injection в system prompt, правило «нет данных → SKIP», confidence 60-90 и для SKIP, просьба указывать номера флагов в `reason`.
- [x] 7. Чистка `.env`/`configuration.ts`: убраны мёртвые `RSI_ENTRY_MIN/MAX`, `BYBIT_SPOT_MAX_QUOTE_RUB`, `roundtripMaxPositionRub`, дублирующий `riskPerTradePercent`; выровнены дефолты `DAILY_MAX_LOSS_USDT` (0), `MIN_NET_TP_PERCENT` (0.5), `ATR_TP1/TP2_MULT` (1.5/3.5) между `configuration.ts`, `regime.service.ts`, `risk.service.ts` и `.env.example`; уточнён комментарий `MAX_KLINE_AGE_MINUTES` (реальный допуск +60 мин).
- [x] 8. Slippage guard переведён на ATR-адаптивный лимит (`MAX_BUY_SLIPPAGE_ATR_MULT`, default 0.3 × ATR%), `MAX_BUY_SLIPPAGE_PCT` остался fallback'ом на случай недоступного ATR.
- [x] Typecheck (`tsc --noEmit`) и тесты (117 passed) — зелёные после всех правок.
- [ ] Ручная верификация на testnet — не выполнялась в этом раунде.

### Перепроверка + доп. пункты из разделов «Рекомендация»

Перепроверка диффа нашла 2 lint-ошибки (лишняя пустая строка, избыточный `as number`) — исправлены, `eslint`/`tsc`/`jest` зелёные. Логика пунктов 1–8 сверена построчно с диффом — расхождений с планом не найдено.

Дополнительно реализовано из разделов «Рекомендация» аудита (не входили в приоритетный список §8):

- [x] §2.3 — блэклист сканера: добавлены пег-к-золоту `XAUTUSDT`/`PAXGUSDT` в статический `STABLE_PAIR_BLACKLIST`; добавлен `SCANNER_EXTRA_BLACKLIST` (доп. блэклист через `.env` без релиза) и `SCANNER_MIN_CANDLES_REQUIRED` (мин. возраст листинга для кандидата, default 55 — поведение не изменилось, но теперь настраивается).
- [x] §3.2 — `quoteVolume24h` недоступен (`getTicker24hr` упал) → явный `audit.log('warn', 'liquidity_check_skipped', …)` вместо молчаливого пропуска лимита ликвидности (вход по-прежнему разрешён, это не блокирующая проверка).
- [x] §1.3 (доп. идея) — учёт токенов (`usage` из ответов DeepSeek API, prompt+completion/input+output) в `DeepSeekService.tokensUsedTotal`, видно в `/stats` («N токенов с запуска»).
- [x] §7 теория 6 — одноразовый `audit.log('warn', 'ai_web_search_disabled_at_runtime', …)` при первой деградации веб-поиска API + отдельная пометка в `/stats` («веб-поиск ✗ (отключён API в рантайме)»), чтобы не путать с намеренно выключенным `DEEPSEEK_WEB_SEARCH=false`.

Осознанно не сделано (это уже архитектурные фичи, а не патчи, нужно отдельное решение по объёму работ):

- §3.1 рекомендация 2 — биржевой страховочный стоп-ордер на Bybit (V5 `orderFilter=StopOrder`) как дублирующая защита поверх клиентского SL. Требует нового интеграционного слоя (постановка/отмена/синхронизация условного ордера с клиентской логикой) и отдельного тестирования на testnet.
- §3.1 рекомендация 3 — отдельный (более частый) интервал сопровождения открытой позиции vs интервал сканирования флэта. Сейчас один `AUTO_TRADE_INTERVAL_MS` на всё; разделение — это два таймера в `AutoTradeService` и пересмотр `inFlight`-гварда.
- §5.3 — per-symbol/per-class overrides в БД (мажоры/мид/мемы поверх глобальных дефолтов). Нужны схема, миграция и админ-интерфейс для правки без релиза.
- §6.2 пункт 7 — JSON-prefill/защита от двух JSON-объектов в ответе Anthropic-пути. Парсер уже fail-safe (падает безопасно), поэтому это укрепление, а не фикс бага.

### Повторная перепроверка по docs/ai-strategy-audit.md (построчно)

Прогнала весь документ пункт за пунктом против фактического кода (не по памяти — через tokensave). Нашла и закрыла 3 реальных пробела:

- [x] §4.2 — риск-модель на малом банке вырождается («фиксированная доля вместо фиксированного риска»). Раньше это нигде не было явно задокументировано, теперь — развёрнутый комментарий над `RiskService.riskBasedNotional`.
- [x] §6.2 пункт 8 — структурное поле `flags: number[]` в `AiDecision`/JSON-схеме промпта (раньше номера флагов просились только текстом внутри `reason`, что не давало нормально агрегировать по флагам). Распарсено в `parseDecision`/`parseFlags`, прокинуто в `ai_decision` audit-лог.
- [x] **README.md** — не входил в изначально заявленный охват аудита, но содержал таблицу `.env`-переменных с дефолтами и оказался четвёртым источником правды поверх трёх, о которых пишет аудит в §5.2. После правок кода 4 строки таблицы стали прямо противоречить реальным дефолтам: `MIN_NET_TP_PERCENT` (было `0.3`, стало `0.5`), `ATR_TP1/TP2_MULT` (было `1.0`/`2.5`, стало `1.5`/`3.5`), `DAILY_MAX_LOSS_USDT` (было `50`, стало `0`), строка `RSI_ENTRY_MIN/MAX` (переменная удалена, строку убрал). Точечно поправлено.

**Важно, не сделано на тот момент:** README.md уже был сильно устаревшим независимо от этих правок — упоминает `BINANCE_SPOT_*` переменные вместо актуальных `BYBIT_*` (миграция на Bybit, судя по git log, была раньше) и вообще не описывает сканер/ротацию, kill-switch/`BLOCKED`, watchdog позиции, ATR-адаптивный slippage. Это отдельный, гораздо больший долг по документации — не трогал, чтобы не расширять скоуп задачи без запроса.

Финальный прогон после всех правок: `tsc --noEmit` — чисто, `eslint` по всему `src/` — чисто, `jest` — 117/117 passed.

## Третий раунд: мёртвый код + полное обновление README.md

По запросу пользователя «исправь мёртвый код и обнови устаревшие» — прогнала `tokensave_dead_code`/`tokensave_unused_imports` по всему `src/`. Оба инструмента дают массу ложных срабатываний на NestJS-паттернах (lifecycle-хуки `onModuleInit`/`onModuleDestroy`, DI-инъекции, колбэки вида `rows.map(fn)`) — вручную перепроверила каждого кандидата через `tokensave_search` (литеральный поиск по всему репо, исключая `dist/`), прежде чем что-то удалять.

Подтверждённый мёртвый код (удалено вместе с относящимися тестами):

- [x] `TaService` (src/strategy/ta.service.ts) — класс-обёртка над чистыми функциями TA, ни разу не инжектится ни в один конструктор; убрана и регистрация в `strategy.module.ts`.
- [x] `swingHigh` (ta.service.ts) — вызывался только из мёртвого `TaService` и собственного теста; стратегия long-only использует только `swingLow`.
- [x] `windowHighForHours` (market-stats.util.ts) — ожидает вход `{h24,h168,h720}`, который нигде не производится; `buildHourlyWindows` возвращает другую структуру.
- [x] `formatSpotBalanceShortLines` (balance-telegram.format.ts) — нет вызовов вообще, даже в тестах.
- [x] `getAllTickerPrices` (bybit-spot.service.ts) — нет вызовов.
- [x] `toRub` (fx.service.ts) — `buildBankReport` в telegram.service.ts делает конвертацию в рубли инлайн, метод не используется.
- [x] `scaleQuoteByVolatility` (spot-roundtrip.util.ts) — готовая, покрытая тестами функция снижения объёма при волатильности, но нигде не вызывается и без env-конфига; по явному решению пользователя удалена как недоделанная фича, а не сохранена.

`tsc --noEmit` / `eslint --fix` (2 мелких форматных огреха) / `jest` — 115/115 passed (117 минус 2 удалённых теста на удалённые функции).

Обновлён `README.md` (не входил в заявленный охват аудита, но был найден устаревшим на предыдущем шаге):
- `BINANCE_SPOT_*` → `BYBIT_*` везде (переменные, ссылки на API-менеджмент, testnet-URL).
- `npm` → `pnpm` в командах запуска и разработки; `drizzle:generate`/`drizzle:migrate` → реальные имена скриптов `generate`/`migrate` из `package.json`.
- Добавлено описание того, чего не было: мультивалютный сканер и `activeSymbol`-инвариант, kill-switch/`BLOCKED` с fail-closed по эквити, сторож сопровождения позиции, ATR-адаптивный slippage-лимит, промпт ИИ (baseAsset, BTC-контекст, анти-injection, `flags` в audit-логе), учёт токенов DeepSeek в `/stats`.
- Таблица переменных: исправлены значения по умолчанию, которые были неверны ещё до этой сессии (`TP1_SELL_FRACTION` было `0.5` — реально `0.33`; `DEEPSEEK_MAX_TOKENS` было `1200` — реально `8000`; `DEEPSEEK_TIMEOUT_MS` было `45000` — реально `90000`), добавлены строки для новых переменных.

Финальный прогон: `tsc --noEmit` чисто, `eslint` по всему `src/` чисто, `jest` — 115/115 passed.
