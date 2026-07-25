# План миграции: спот-пуллбэк → cross-sectional momentum (MEXC futures)

Технический план для точного переписывания бота на новую стратегию. Читать вместе
с `docs/STRATEGY.md` (спецификация целевой стратегии) и `CLAUDE.md` (карта связей).
Референс-реализация стратегии и все числа — в `backtest/` (не менять: это оракул
для parity-тестов).

Решения (зафиксированы с пользователем 2026-07-25): **биржа — MEXC futures**
(contract API), **миграция — полная замена** спот-логики.

---

## 0. Почему и с какими гейтами

**Почему.** Текущая спот-стратегия «откат в тренде» имеет отрицательный edge:
бэктест 1640 сделок → −0.18R/сделку, profit factor 0.62 (см. память
`trader-backtest-harness-and-negative-edge`). 7 альтернативных архетипов входа —
тоже отрицательны OOS. Единственная робастная стратегия — **cross-sectional
momentum на фьючерсе** + фильтр краха: 3 года +27%/год, Sharpe 1.6, макс. просадка
12%, положительна во все 4 года (проверено train/test OOS, сетка робастности 16/16,
стресс комиссией 5×, walk-forward по годам).

**ГЕЙТЫ ДО ЖИВЫХ ДЕНЕГ (не пропускать, зашиты в фазы ниже):**
1. ✅ **Parity-тест — ПРОЙДЕН (2026-07-25).** Продакшн-код сигнала/портфеля/фильтра
   воспроизводит числа бэктеста на реальных данных из `backtest/.cache`
   (Δ<1e-9, ~30%/год на прогоне — в диапазоне валидированного профиля). Детали —
   Фаза 2 ниже.
2. Testnet-исполнение без реальных денег (Фаза 4) — НЕ пройден, код биржи/оркестратора
   ещё не написан.
3. Форвард на бумаге на живом потоке ≥ 4 недели (Фаза 5) — НЕ пройден.
4. Капитал ≥ 500–1000 USDT. Точный расчёт (2026-07-25, реальные MEXC-спеки, k=8
   позиций/сторону, 16 плечей, худший минимум — ETH ≈$18.56/плечо): голый пол при
   `grossExposure=1.0` — **≈$297**; практический минимум с запасом — **$500–600**;
   комфортно — **$1000**. Со 130$ портфель физически не построить 16 плечами.
5. Живой старт — микро-размером, с circuit breaker по просадке.

Стратегия дельта-нейтральна, Sharpe ~1.6, но имеет убыточные кварталы и просадки
до ~12%. Это не «печатный станок» — заложить в ожидания и в риск-лимиты.

---

## 1. Целевая стратегия — точная спецификация

Полное описание — `docs/STRATEGY.md`. Кратко параметры (боевые, из валидации):

| параметр | значение | env-ключ (Фаза 0) |
|---|---|---|
| Универсум | ~27 ликвидных USDT-перпов (майоры + ликвидные альты) | `MOM_UNIVERSE` |
| Сигнал | cross-sectional: ранг по доходности за `lookback` дней | — |
| Lookback | **21 дн** (робастен 14–28) | `MOM_LOOKBACK_DAYS` |
| Корзина | лонг верхняя треть, шорт нижняя треть (quantile 0.33) | `MOM_QUANTILE` |
| Нейтральность | долларно-нейтрально: 50% гросс в лонги, 50% в шорты | — |
| Ребаланс | **раз в 14 дней** (меньше оборот, выше Sharpe) | `MOM_REBALANCE_DAYS` |
| Фильтр краха | экспозиция=0 (или floor), пока эквити стратегии < своей 30-дн SMA | `MOM_EQUITY_MA_DAYS`, `MOM_FILTER_FLOOR` |
| Гросс-экспозиция | ≤ 1.0 × equity (0.5 лонг + 0.5 шорт), плечо на позицию ≤ 3× | `MOM_GROSS_EXPOSURE`, `MOM_MAX_LEVERAGE` |
| Данные сигнала | дневные бары (закрытие 00:00 UTC) | — |
| Комиссия (модель) | ~0.06%/сторона taker | `MOM_TAKER_FEE_PCT` |

Ожидаемый профиль (бэктест, с фильтром): +27%/год, Sharpe 1.6, макс. просадка 12%,
в рынке ~62% времени (в кэше во время крах-режимов).

---

## 2. Карта keep / cut / replace по модулям

| модуль / файл | действие | примечание |
|---|---|---|
| `src/ai/*` (ai-decision, deepseek) | **CUT** | В новой стратегии ИИ нет. Удалить модуль, DI, env `DEEPSEEK_*`, таблицу `aiDecision`. |
| `src/strategy/regime.service.ts` | **CUT** | Логика входа-пуллбэка не нужна. |
| `src/strategy/symbol-scanner.service.ts` | **REPLACE** | Переписать в `MomentumSignalService` (кросс-секционный ранг). `ta.service` — переиспользовать. |
| `src/strategy/ta.service.ts` | **KEEP** | EMA/RSI/ATR/ADX — пригодятся; ранжирование по return не требует их, но пусть будут. |
| `src/order/simulation.service.ts` (4227 стр) | **CUT/REPLACE** | Вся спот-петля входа/сопровождения → удаляется. Портфельную ребалансировку делает новый `RebalanceService`. |
| `src/order/spot-position.service.ts` | **CUT** | `spotPosition` → `futuresPosition`. |
| `src/order/order-intent.service.ts` | **KEEP/adapt** | Идемпотентные интенты нужны и для фьючерс-ордеров. |
| `src/order/trade-export.service.ts` | **ADAPT** | Экспорт под новые таблицы (позиции/ребалансы/эквити). |
| `src/mexc/mexc-public.service.ts` | **KEEP/extend** | Публичные klines — переиспользовать; добавить дневной интервал и (если нужно) контракт-klines. |
| `src/mexc/mexc-spot.service.ts` (1067 стр) | **REPLACE** | Новый `MexcFuturesService` (contract API). Спот-клиент удалить/архивировать. |
| `src/autotrade/auto-trade.service.ts` (957 стр) | **REWRITE** | Оркестрация: вместо тик-цикла входа — планировщик ежедневного апдейта эквити/фильтра + ребаланс раз в 14 дней. |
| `src/risk/risk.service.ts` | **PARTIAL reuse** | Circuit breaker по просадке эквити, sizing — адаптировать под фьючерс/плечо. Anti-martingale риск-модель входа — убрать. |
| `src/capital/capital.service.ts` | **KEEP** | Учёт капитала/эквити (перп: маржа+нереализованный PnL). |
| `src/audit/*`, `src/redis/*`, `src/fx/*`, `src/drizzle/*` (движок), `src/config/*` (механизм) | **KEEP** | Инфраструктура. Значения конфига — менять (Фаза 0). |
| `src/telegram/*` | **KEEP/adapt** | Команды и `/stats` — переработать под портфель (Фаза 8). |
| `src/market/market-stats.*` | **KEEP** | `parseBinanceKline`, klines-утилиты переиспользуются. |

---

## 3. Изменения БД (drizzle, `src/drizzle/schema.ts`)

Текущие таблицы: `orderIntent, auditLog, telegramUser, botState, spotPosition,
capitalLedger, aiDecision`.

- **Удалить/архивировать:** `spotPosition`, `aiDecision`.
- **Добавить:**
  - `futuresPosition` — открытые перп-позиции: `symbol, side(long/short), contracts,
    entryPrice, leverage, notionalUsdt, marginUsdt, liquidationPrice, openedAt,
    lastFundingCollectedAt`.
  - `strategyEquityDaily` — дневная кривая эквити стратегии (для фильтра краха и
    его 30-дн SMA): `date, equityUsdt, exposureApplied, inMarket`.
  - `rebalanceLog` — история ребалансов: `ts, targetLongs[], targetShorts[],
    ordersPlaced[], grossExposure, filterState`.
- **`botState`** — почистить спот-поля (activeSymbol, lossStreak, symbolCooldowns и
  т.п.), добавить: `nextRebalanceAt, filterInMarket, lastEquityMa`.
- **HR-2:** обновить `TRUNCATE`-список в `Makefile` (`clean-data`/`prepare-live`):
  убрать `SpotPosition`, добавить `FuturesPosition, StrategyEquityDaily, RebalanceLog`.
  Синхронно — `TradeExportService.buildBundle`.
- Миграция drizzle: новый `drizzle/migrations/NNNN_momentum.sql`.

---

## 4. Новый API-слой: `MexcFuturesService`

MEXC contract API (`https://contract.mexc.com`, отдельная подпись, НЕ spot v3).
Нужные методы (все — типизированные DTO/интерфейсы, без `any`):

- `getContractDetail(symbol)` — спеки контракта: `contractSize` (сколько базовой
  монеты в 1 контракте), шаг цены, min/max объём, макс. плечо. **Критично для
  сайзинга** — объём в контрактах, не в базовой монете.
- `getKlines(symbol, interval='1d', ...)` — дневные свечи контракта (или брать с
  публичного индекса, но лучше с той же биржи, где исполняем).
- `getFundingRate(symbol)` / история — учёт фандинга (шорт получает/платит).
- `submitOrder({symbol, side, openClose, vol, price?, type: market/limit, leverage})`
  — идемпотентно через `OrderIntentService`.
- `getPositions()` — открытые позиции (для diff при ребалансе и сверки).
- `getAssets()` / equity — маржа + нереализованный PnL = текущая эквити.
- `setLeverage(symbol, lev)` / position mode — **one-way режим** (не hedge), плечо
  ≤ `MOM_MAX_LEVERAGE`.

Нюансы (заложить в реализацию и тесты):
- объём в **контрактах**: `contracts = round(targetNotionalUsdt / (price × contractSize))`,
  с уважением min/step; если < min — позицию по символу пропустить (лог `leg_below_min`).
- ликвидация: держать буфер — при плече ≤3× и дельта-нейтральности риск ликвидации
  низкий, но считать `liquidationPrice` и алертить при приближении.
- фандинг каждые 8ч: net по портфелю ~нейтрален, но учитывать в PnL и логировать.
- testnet MEXC contract (если доступен) — для Фазы 4; иначе paper-режим (Фаза 3).

---

## 5. Новые доменные модули (чистая логика, покрыта тестами)

Разделение по SRP; сигнал/портфель/фильтр — **чистые функции без IO**, чтобы
parity-тест гонял их на исторических данных как бэктест.

1. **`MomentumSignalService`** — вход: дневные klines по универсуму; выход: ранг
   символов по `(close_t/close_{t-lookback} − 1)`. Чистая функция ранжирования.
2. **`PortfolioService`** — вход: ранг + текущая эквити; выход: целевые позиции
   (лонг верхняя треть, шорт нижняя, равновес, долларно-нейтрально), целевой
   нотионал на ногу с учётом `grossExposure`. Чистая.
3. **`CrashFilterService`** — вход: серия дневной эквити стратегии; выход:
   множитель экспозиции (1, если эквити > 30-дн SMA; иначе `floor`). Только данные
   до вчера (без lookahead). Чистая.
4. **`RebalanceService`** — оркестратор (IO): раз в `MOM_REBALANCE_DAYS` строит
   целевой портфель = Signal → Portfolio × CrashFilter, делает **diff** с
   `getPositions()`, формирует минимальный набор ордеров (закрыть выбывшие, открыть
   новые, подравнять размеры), исполняет через `MexcFuturesService`+`OrderIntentService`.
   Ежедневно (вне ребаланса) — только обновляет `strategyEquityDaily` и пересчитывает
   фильтр; если фильтр переключился в кэш — закрыть все позиции досрочно.
5. **`MomentumAutoTradeService`** (замена `AutoTradeService`) — расписание
   (`@nestjs/schedule`): дневной тик (эквити+фильтр) и ребаланс-тик; kill-switch,
   circuit breaker, watchdog.

---

## 6. Конфиг (env → `configuration.ts`) — HR-1

Новые ключи (все: маппинг в `configuration.ts`, голые в `.env`, с комментарием в
`.env.example`, инварианты в `env.validation.ts` — см. HR-1):

```
MOM_UNIVERSE=BTC_USDT,ETH_USDT,...      # реальные MEXC futures тикеры: {BASE}_USDT
                                          # (напр. FILECOIN_USDT, TRUMPOFFICIAL_USDT —
                                          # НЕ FIL_USDT/TRUMP_USDT, см. docs/STRATEGY.md)
MOM_LOOKBACK_DAYS=21
MOM_QUANTILE=0.33
MOM_REBALANCE_DAYS=14
MOM_EQUITY_MA_DAYS=30
MOM_FILTER_FLOOR=0                       # 0 = полный кэш; 0.25 = частичная экспозиция
MOM_GROSS_EXPOSURE=1.0                   # доля equity в гросс (0.5 лонг + 0.5 шорт)
MOM_MAX_LEVERAGE=3
MOM_TAKER_FEE_PCT=0.06
MOM_MIN_LEG_NOTIONAL_USDT=10
MOM_MAX_EQUITY_DRAWDOWN_PCT=20           # circuit breaker (реюз risk.service)
FUTURES_EXECUTION_MODE=PAPER|TESTNET|LIVE
MEXC_FUTURES_API_KEY= / MEXC_FUTURES_API_SECRET=
```

Удалить: все `DEEPSEEK_*`, `AI_*`, `SCANNER_*` (кроме, если что-то переиспользуется),
`ATR_*`/`TP*`/`SL*`/`TRAIL*`/`GIVEBACK*`/`TIME_STOP*` (спот-геометрия),
`BTC_REGIME_*`, `ROTATION_*`. Инвариант в validation: `MOM_QUANTILE ∈ (0,0.5]`,
`MOM_LOOKBACK_DAYS>0`, `MOM_GROSS_EXPOSURE>0`, `MOM_MAX_LEVERAGE≥1`.

---

## 7. Риск и предохранители

- **Circuit breaker по просадке эквити** (реюз `risk.service`): при просадке >
  `MOM_MAX_EQUITY_DRAWDOWN_PCT` — закрыть всё, стоп до ручного снятия.
- **Crash-фильтр** — первичная защита (Раздел 1), не путать с circuit breaker.
- **Плечо ≤ `MOM_MAX_LEVERAGE`**, гросс ≤ `MOM_GROSS_EXPOSURE × equity` — маржа с
  буфером на ликвидацию.
- **Kill-switch** (реюз паттерн `blockedReason` из botState).
- **Watchdog** (реюз K1): heartbeat планировщика; при открытых позициях и зависшем
  тике — алерт.
- **Выходы никогда не за гейтом входов** (аналог HR-4): переключение фильтра в кэш и
  circuit breaker ОБЯЗАНЫ закрывать позиции даже когда «новые ребалансы на паузе».
- **Фандинг**: нейтрален по портфелю в среднем, но логировать; при экстремально
  отрицательном фандинге на шорт-ноге — учитывать в отборе (опционально, поздняя фаза).

---

## 8. Telegram / отчётность / аудит

- `/stats` переработать: текущие позиции (лонг/шорт, PnL, фандинг), эквити-кривая,
  просадка, состояние фильтра (в рынке / в кэше), дата следующего ребаланса.
- Имена audit-событий (HR-3, публичный контракт логов): ввести
  `rebalance_executed, position_opened, position_closed, crash_filter_flip,
  equity_snapshot, circuit_breaker`. Не класть в meta поле `action`.
- `TradeExportService` — экспорт `futuresPosition/rebalanceLog/strategyEquityDaily`.

---

## 9. Фазы внедрения (порядок работ + критерии приёмки)

**Фаза 0 — фундамент (без торговли). ✅ ПРОЙДЕНА (2026-07-25).**
- Config: `momentum.*`/`futures.*` в `configuration.ts`, инварианты в
  `env.validation.ts` (quantile ∈ (0,0.5], floor ∈ [0,1], гросс ≤ плечо,
  TESTNET/LIVE требуют ключей), `.env` + `.env.example`.
- DB: миграция `0010_momentum.sql` — `FuturesPosition`, `StrategyEquityDaily`,
  `RebalanceLog`, поля `botState.nextRebalanceAt/filterInMarket/lastEquityMa`.
  Миграция аддитивная: дроп спот-таблиц — вместе с удалением спот-кода
  (Раздел 11), иначе сборка ломается между шагами.
- HR-2: `Makefile clean-data` и `TradeExportService.buildBundle` знают о новых таблицах.
- Приёмка: `nest build` зелёный ✅, `npx jest` 263 теста зелёные ✅, старый
  спот-код жив и выключен. Миграция НЕ применялась на живой БД — это шаг
  деплоя (`make rebuild`/`migrate`).

**Фаза 1 — `MexcFuturesService`. КОД ГОТОВ (2026-07-25), testnet smoke — НЕТ.**
- Реализовано: klines (колоночный формат, time в секундах), contractDetail,
  ticker, funding, assets, positions, setLeverage, submitOrder; подпись contract API
  (ApiKey/Request-Time/Signature в заголовках, HMAC по apiKey+reqTime+paramString),
  PAPER-заглушка на запись, rate-limit (включая code 510 при HTTP 200). 14 unit-тестов.
- Публичные форматы сверены с живой биржей (curl, без ключей).
- ОСТАЛОСЬ для приёмки: подписанный запрос против реального аккаунта (assets/
  positions) и тестовый ордер — требуют ключей MEXC futures.

**Фаза 2 — сигнал/портфель/фильтр + PARITY-ТЕСТ (главный гейт). ✅ ПРОЙДЕНА (2026-07-25).**
- `MomentumSignalService` + `PortfolioService` + `CrashFilterService` — реализованы,
  чистые (`src/strategy/*.service.ts`).
- **Reference-ядро вынесено в `backtest/momentum-core.ts`** (`simulateCore` +
  `equityFilterCore`) — те же формулы, что в `momentum-validate.ts`/
  `momentum-protect.ts`, но без сетевого `main()`, импортируемое из тестов. Менять
  синхронно с бэктест-скриптами (HR-M1).
- **Parity-тест — два слоя**, оба зелёные, толеранс |Δ|<1e-9 по дневному ретёрну:
  1. `src/strategy/momentum-parity.spec.ts` — синтетический детерминированный
     датасет (12 символов, 500 дней); доказывает, что композиция продакшн-сервисов
     алгоритмически идентична reference-ядру.
  2. `src/strategy/momentum-parity-real.spec.ts` — те же сервисы на РЕАЛЬНОЙ
     истории из `backtest/.cache` (27 символов, ~1144 дня, с реальными пропусками
     молодых листингов); skip если кэш не прогрет. Даёт и точность (Δ<1e-9), и
     сверку профиля: на прогоне 2026-07-25 — **~30%/год**, что в диапазоне
     валидированного +27%/год — подтверждает, что продакшн воспроизводит именно
     то, что валидировали, а не просто «формула похожа».
- Приёмка: оба parity-теста зелёные ✅; unit-тесты нейтральности (гросс лонг==шорт),
  фильтра (нет lookahead) ✅. `nest build` чист, `backtest/` исключён из прод-сборки
  (`tsconfig.build.json`).
- **Не сделано в рамках Фазы 2** (переходит в Фазу 0/1): схема БД, namespace
  конфига `momentum`/`futures`, `MexcFuturesService`, `RebalanceService`,
  `MomentumAutoTradeService`. Порядок «Фаза 0 → 1 → 2» из плана не был строгим —
  Фаза 2 (чистая логика) не зависит от БД/конфига/биржи и была сделана первой,
  так как это самый быстрый путь к первому гейту без денег и без ключей биржи.

**Фаза 3 — `RebalanceService` в PAPER-режиме. КОД ГОТОВ (2026-07-25), прогон — НЕТ.**
- Реализовано: `diff` (чистая, 17 тестов), `executeRebalance`, `dailyEquityUpdate`,
  `closeAllPositions`; запись `rebalanceLog`/`strategyEquityDaily`/`futuresPosition`,
  события `rebalance_executed / position_opened / position_closed /
  crash_filter_flip / equity_snapshot / circuit_breaker / leg_below_min`.
  Идемпотентность — через `OrderIntent` с ключом `rebal:{день}:{символ}:{действие}:{сторона}`
  (повтор тика в тот же день не удваивает ногу).
  Планировщик `MomentumAutoTradeService` — тоже готов (14 тестов): cron 00:05 UTC,
  circuit breaker по просадке от пика, часовой watchdog, kill-switch.
- СЛЕДСТВИЕ для эквити в PAPER: без ключей биржа эквити не отдаёт, поэтому
  берётся последняя точка собственной кривой, а при пустой кривой — введённый
  банк из `CapitalLedger`. Отдельной env под «виртуальный банк» намеренно нет:
  два источника правды по банку разъезжаются.
- ОСТАЛОСЬ для приёмки: реальный прогон по расписанию на живой БД — убедиться,
  что план корректен и что при флипе фильтра план = «закрыть всё».

**Фаза 4 — TESTNET-исполнение. ПЕРЕСМОТРЕНА 2026-07-25: testnet есть, но узкий.**
- **Факт: `https://futures.testnet.mexc.com` реально существует** — проверено curl'ом
  без ключей: тот же Akamai CDN и тот же формат ответа (`{success,code,data}`), что и
  боевой `contract.mexc.com`. `/api/v1/contract/detail` без `symbol` отдал 139
  контрактов с теми же полями, что парсит `MexcFuturesService` (`contractSize`,
  `priceUnit`, `volUnit`, `minVol`).
- **Но список контрактов — НЕ зеркало боевого рынка.** Это песочница MEXC для
  широкого набора инструментов (токенизированные акции вроде AAPLSTOCK/TSLASTOCK,
  форекс EUR/GBP/JPY, товары, индексы) — из 27 символов `MOM_UNIVERSE`
  присутствуют только **10**: `BTC_USDT, ETH_USDT, BNB_USDT, XRP_USDT, SOL_USDT,
  DOGE_USDT, LINK_USDT, BCH_USDT, ARB_USDT, SUI_USDT`. Отсутствуют 17 символов
  (ADA, LTC, ETC, DOT, ATOM, AVAX, NEAR, UNI, AAVE, INJ, XMR, ZEC, APT, OP,
  ETHFI и оба переименованных — FILECOIN_USDT, TRUMPOFFICIAL_USDT).
- **Следствие:** полноценный ребаланс на testnet невозможен — с 10 символами
  `PortfolioService` при `MOM_QUANTILE=0.33` соберёт другой портфель —
  фактически majors-only, а это именно та конфигурация, которая в тесте
  `momentum-universe.ts` убыточна OOS (−7%). Фаза 4 в исходной форме
  («неделя автономной работы со стратегией») невыполнима — тестнет годится
  только для того, что ниже, не для проверки самой стратегии.
- Пересмотренная приёмка — только механика (без денег, но и без проверки стратегии):
  `FUTURES_EXECUTION_MODE=TESTNET`, на 1–2 общих символах (напр. `BTC_USDT`)
  вручную прогнать submitOrder/setLeverage/getPositions через `MexcFuturesService`
  и убедиться, что подпись/округление в контракты/сверка позиций работают.
  Не гонять полный ребаланс на суженном универсуме — это не даёт сигнала о
  поведении стратегии, только о механике исполнения.
- Основная проверка стратегии целиком остаётся на PAPER (полный универсум через
  публичные данные боевого хоста, они работают без ключей и покрывают все 27
  символов) и Фазе 5 (форвард ≥ 4 недели).
- Приёмка: submitOrder/setLeverage/getPositions на testnet для BTC_USDT (или
  другого из общих 10) работают без ошибок подписи; полный недельный прогон
  автономной стратегии на testnet БОЛЬШЕ НЕ требуется как критерий приёмки.

**Фаза 5 — форвард на бумаге на LIVE-данных ≥ 4 недели.**
- PAPER на живом потоке (реальные цены, виртуальный банк). Сверить фактические
  сигналы/ребалансы с ожиданиями; проверить, что 2026-режим не ломает фильтр.
- Приёмка: 4+ недели, поведение совпадает с бэктест-логикой, просадка в норме.

**Фаза 6 — LIVE микро-размером.**
- Только при капитале ≥ 500–1000$. `MOM_GROSS_EXPOSURE` занижен на старте,
  circuit breaker включён, микро-размер. Постепенное наращивание.
- **НЕ РЕАЛИЗОВАНО, требуется до LIVE** (выявлено аудитом 2026-07-25, в PAPER не
  проявляется — там нет ни фандинга, ни ликвидации):
  1. **Учёт фандинга.** `MexcFuturesService.getFundingRate()` написан, но НИГДЕ
     не вызывается; колонка `futuresPosition.fundingCollectedUsdt` всегда 0.
     План (Раздел 7) требует логировать фандинг и учитывать в PnL. На
     долларно-нейтральном портфеле он в среднем около нуля, но на альт-шортах
     может быть устойчиво отрицательным — без учёта реальный PnL разойдётся с
     отчётами.
  2. **Алерт по приближению к ликвидации.** `liquidationPrice` сохраняется
     (с биржи при сверке позиций), но никакой проверки/алерта нет. План
     (Раздел 4) требует «считать и алертить при приближении».
- **Удалить перед этой фазой:** кнопка/команда `/tick` (`BTN_TICK` в
  `src/telegram/telegram-buttons.const.ts`, обработчик в `telegram.service.ts`) —
  добавлена 2026-07-25 как удобство для PAPER-тестирования (первый ребаланс без
  ожидания cron). На боевом счёте ребаланс должен идти строго по расписанию,
  как в бэктесте (HR-M1); ручной запуск кнопкой в это не укладывается и не
  тестировался как часть стратегии. Оба места помечены комментарием
  «УДАЛИТЬ ПЕРЕД LIVE».

---

## 10. Тест-стратегия

- **Parity (критично):** продакшн-логика == бэктест на тех же данных (Фаза 2).
- **Unit:** нейтральность портфеля, отсутствие lookahead в фильтре, сайзинг в
  контрактах (min/step), diff-логика ребаланса (минимум ордеров).
- **Integration (testnet, 2026-07-25):** testnet (`futures.testnet.mexc.com`)
  реально существует, но из 27 символов `MOM_UNIVERSE` на нём есть только 10 —
  полный ребаланс там непоказателен (см. Фазу 4). Годится только для механики:
  submitOrder/setLeverage/getPositions, подпись, округление в контракты — на
  1-2 общих символах, без проверки поведения стратегии. Идемпотентность и
  circuit breaker закрывают позиции — проверено unit-тестами
  (`momentum-auto-trade.service.spec.ts`) и на PAPER, не на testnet.
- Держать `backtest/` как оракул — не удалять после миграции.

---

## 11. Чек-лист удаления — ✅ ВЫПОЛНЕН 2026-07-25

- [x] `src/ai/` целиком, DI из модулей, `aiDecision` таблица, `DEEPSEEK_*`/`AI_*` env.
- [x] `src/strategy/regime.service.ts`, `symbol-scanner.service.ts`, `symbol-cooldown.util.ts`.
      `ta.service.ts` ОСТАВЛЕН (чистые EMA/RSI/ATR/ADX, используются в `backtest/research.ts`);
      из `StrategyModule` убран — это набор функций, а не провайдер.
- [x] `src/order/simulation.service.ts`, `spot-position.service.ts`,
      `balance-telegram.format.ts`, `telegram-trading-report.format.ts`,
      `portfolio.util.ts` и все спот-спеки.
- [x] `src/mexc/mexc-spot.service.ts`, `spot-roundtrip.util.ts` и их тесты.
- [x] `src/autotrade/auto-trade.service.ts`, `src/risk/` целиком (circuit breaker
      переехал в `MomentumAutoTradeService`, сайзинг — в `PortfolioService`).
- [x] Таблицы `SpotPosition`/`AiDecision` и спот-колонки `BotState` — миграция
      `0011_drop_spot.sql` (НЕОБРАТИМАЯ, применяется при деплое).
- [x] Спот-env: из `.env` удалено 122 ключа (осталось 30), `.env.example`
      переписан целиком, `configuration.ts` и `env.validation.ts` — только живые
      ключи (HR-M5).
- [x] `backtest/run.ts` (спотовый бэктест) — удалён, т.к. импортировал вырезанный
      код. Momentum-часть `backtest/` — остаётся оракулом (HR-M1).
- [x] `Makefile` TRUNCATE, `TradeExportService`, `CapitalService` (эквити и PnL —
      теперь с фьючерс-счёта), Telegram `/stats` и `/history` под портфель.
- [x] `docs/STRATEGY.md`, `CLAUDE.md` HR-пункты.

---

## 12. Открытые вопросы / риски

- **MEXC contract API нюансы** — position mode (one-way vs hedge, предполагаем
  one-way по коду в `MexcFuturesService`, живым аккаунтом не подтверждено),
  точный формат подписи (проверен только публичными эндпоинтами, не подписанными
  запросами), contractSize по каждому символу (проверено для ETH и BTC curl'ом на
  боевом хосте, не для всего универсума). Уточнить на Фазе 1 (первый подписанный запрос).
- **Доступность testnet — ЗАКРЫТ 2026-07-25.** `https://futures.testnet.mexc.com`
  реально существует (тот же Akamai CDN и формат ответа, что и боевой хост), но
  содержит широкую песочницу MEXC (токенизированные акции, форекс, товары) вместо
  полного крипторынка — из 27 символов `MOM_UNIVERSE` там есть только 10
  (`BTC_USDT, ETH_USDT, BNB_USDT, XRP_USDT, SOL_USDT, DOGE_USDT, LINK_USDT,
  BCH_USDT, ARB_USDT, SUI_USDT`). Подробности и скорректированная приёмка — Фаза 4.
- **Edge сосредоточен в альтах, не в майорах** (тест `momentum-universe.ts`:
  majors-only OOS −7%, full OOS +22%, alts-only OOS +105% но DD 34% и концентрация).
  Универсум ОБЯЗАН включать волатильные альты — иначе edge пропадает (HR-M3). Это
  конфликтует со следующим пунктом (ликвидность альтов): нужен баланс.
- **Ликвидность альт-перпов на MEXC** тоньше, чем на Binance (где валидировали) —
  проскальзывание на шорт-ноге может быть выше модельного 0.06%, плюс вопрос ёмкости.
  Проверить на Фазе 5. НЕЛЬЗЯ «просто сузить до майоров» (убьёт edge) — искать
  компромисс: самые ликвидные из волатильных альтов + майоры для диверсификации.
- **Короткая история** (3 года) — стратегия не видела длинного медвежьего цикла в
  этой форме; форвард (Фаза 5) обязателен.
- **Капитал** — при 130$ стратегия неисполнима (ноги ниже min notional). Live-старт
  только при ≥500–1000$.
- **Фандинг на шортах** альтов может быть устойчиво отрицательным (шорт платит) —
  учесть в PnL; при необходимости добавить фандинг-скор в отбор (поздняя фаза).

---

## 13. Полный аудит кода 2026-07-25 (сверка со стратегией и бэктестом)

Независимая проверка после завершения миграции: parity, все HR-пункты `CLAUDE.md`,
циклические зависимости, краевые случаи оркестрации. Прогон 2026-07-25:
137 unit-тестов зелёные (скипается только `migration-0009-backfill.spec` без
тестовой БД — штатно), `momentum-parity-real` на живом кэше: 27 символов,
1144 дня, итог 126% (~30%/год) — в диапазоне валидированного профиля.

**Подтверждено корректным:**
- Формулы `MomentumSignalService`/`PortfolioService`/`CrashFilterService`
  построчно идентичны `backtest/momentum-core.ts` (ранг, k, 50/50 гросс,
  окно SMA до вчера включительно, гейт `ranked.length < 6`).
- HR-4: дневной тик работает при выключенной автоторговле и kill-switch; флип
  фильтра в кэш и circuit breaker закрывают позиции (breaker сначала блокирует,
  потом закрывает). HR-M2: PAPER-эквити — живой пересчёт; точка дня пишется
  `onConflictDoNothing` (первая запись выигрывает), lookahead нет.
- HR-1/HR-M5: 30 ключей `.env` ↔ `configuration.ts` ↔ `env.validation.ts`
  сходятся; `envOrDefault` закрывает баг пустой строки; инварианты
  (quantile ∈ (0,0.5], gross ≤ leverage, ключи при TESTNET/LIVE) на месте.
- HR-2: `Makefile clean-data` и `TradeExportService` знают все три
  momentum-таблицы. HR-3: `meta` нигде не содержит поле `action`
  (используются `orderAction`/`skipReason`/`closeReason`).
- HR-M4: режим исполнения решает только `MexcFuturesService`;
  `RebalanceService` смотрит режим лишь для выбора источника позиций/эквити
  (задокументированное исключение).
- Циклических зависимостей нет. Единственный «цикл» из tokensave
  (audit ↔ drizzle) — ложный (drizzle импортирует только schema). Потенциальные
  циклы разорваны сознательно: алерты `MomentumAutoTradeService` через голый
  axios (не TelegramService), `CapitalService` читает таблицу позиций напрямую
  (не через RebalanceService).
- Клиент MEXC: время klines секунды→мс, колоночный формат, rate-limit
  (HTTP 429 и code 510 при HTTP 200), таблица кодов side/action, подпись с
  байт-в-байт совпадающей paramString.
- Фиксы прошлого аудита на месте: `BotState` upsert в `onModuleInit`,
  идемпотентность через `OrderIntentService`, `reconcilePositionsWithExchange`.

**Находки (F1–F7): F1–F6 не блокируют PAPER/Фазу 5 (F1–F5 закрыть до LIVE);
F7 — операционный инцидент, блокировавший запуск PAPER, лечится пересборкой:**

1. **F1 — комиссия в PAPER считается вполовину.** `recordClose` берёт
   `notionalClosed × MOM_TAKER_FEE_PCT` один раз, хотя комментарий рядом обещает
   round-trip; бэктест закладывает `2 × cost` на обновлённую ногу. Открытие ноги
   не стоит ничего → PAPER-эквити оптимистична примерно на половину комиссий
   (~1–2%/год при обороте стратегии). Фикс: множитель 2 в `recordClose` (или
   комиссия на открытии и закрытии по отдельности).
2. **F2 — упавший ордер не ретраится до следующего ребаланса.** При `order_failed`
   интент остаётся `failed`, идемпотентный ключ `rebal:{день}:…` блокирует повтор
   в тот же день, а `nextRebalanceAt` уже сдвинут на +14 дней — нога может
   отсутствовать две недели, портфель ненейтрален (HR-M3). В PAPER не проявляется
   (submitOrder не падает). Фикс до LIVE: ежедневная доводка недособранного
   портфеля или ретрай failed-интентов на следующем тике.
3. **F3 — каденция ребаланса дрейфует 14 → 15 дней.** `scheduleNextRebalance`
   ставит `next = время ОКОНЧАНИЯ ребаланса + 14д`, а cron стреляет в 00:05 UTC с
   допуском всего 60с в `isRebalanceDue`. Если тик (27 символов × пауза 120мс +
   ордера, тем более пауза 60с по code 510) длится дольше минуты — на 14-й день
   ребаланс «ещё не пора» и сползает на 15-й, и так каждый цикл. Сетка
   робастности прощает 15 дней, но это молчаливое отклонение от валидированной
   конфигурации. Фикс: якорить на границу дня — `next = utcDayStart(now) + 14д`.
4. **F4 — пополнение/вывод банка ломают фильтр и breaker.** Кривая
   `strategyEquityDaily` не корректируется на денежные потоки: депозит выглядит
   как скачок эквити (фильтр может ложно «вернуться в рынок», peak завышается),
   вывод >`MOM_MAX_EQUITY_DRAWDOWN_PCT` — как просадка → breaker закроет всё и
   встанет. В LIVE эквити с биржи страдает так же. До Фазы 6: либо процедура
   «пополнение/вывод только с пересчётом/вайпом кривой», либо нормировка кривой
   на `netContributedUsdt` из `CapitalLedger`.
5. **F5 — закрытие без марк-цены пишет фиктивный PnL.** `executePlan` берёт
   `marks.get(symbol) ?? 0`; для позиции по символу, выпавшему из `MOM_UNIVERSE`
   (или при отказе klines/тикера), close-ордер запишется с price=0 →
   `recordClose` зафиксирует «убыток» размером с весь нотионал (лонг) или
   «прибыль» (шорт), исказив realized PnL и PAPER-эквити вплоть до ложного
   срабатывания breaker. Фикс: guard `price > 0` (fallback на `getTicker`, иначе
   закрыть без записи PnL с отдельным audit-событием).
6. **F6 — повторный тик в тот же день искажает окно фильтра.** Второй
   `dailyEquityUpdate` за день (кнопка `/tick`) добавляет текущую эквити ПОВЕРХ
   уже записанной точки того же дня: `withToday` содержит дату дважды, решение
   фильтра пересчитывается по внутридневному значению и может флипнуть в кэш
   не по закрытию дня, как в бэктесте. Точка в БД не перезаписывается (это
   правильно), но `saveFilterState`/флип — да. Фикс: если точка за
   `lastCompletedUtcDay()` уже есть — пересчитывать фильтр по записанной серии
   без добавления текущей эквити. Уйдёт само вместе с удалением `/tick` перед
   LIVE, но в Фазе 5 может дать лишний флип.

7. **F7 — «включил автоторговлю, а тик видит выключено» (живой инцидент
   2026-07-25, PAPER).** Симптом: `autotrade_on` в аудите в 9:04:02 UTC, а тик в
   9:04:04 пишет «Автоторговля выключена». Причина НЕ в коде репозитория:
   контейнер стартовал в 9:03:44 UTC, а коммит `3065341` с фиксом
   `onModuleInit()`-upsert создан в 9:04:22 UTC — образ собран из кода БЕЗ
   фикса. `make prepare-live` снёс строку `BotState` (TRUNCATE), в старом
   образе после рестарта её никто не вставил, и `setEnabled(true)` сделал
   `UPDATE ... WHERE id='default'` по нулю строк (Postgres молчит), а событие
   `autotrade_on` пишется в аудит безусловно. Это ровно ловушка из памяти
   `trader-go-live-procedure`: **образ пересобирать ДО `make prepare-live`**.
   Как исправить:
   1. На сервере: `make rebuild` (пересборка образа из HEAD + миграции + up;
      данные БД и введённый банк сохраняются — volume не трогается).
   2. Проверка, что фикс доехал: сразу после старта, ЕЩЁ ДО включения,
      `docker compose exec -T postgres psql -U trader -d trader -c
      'SELECT id, "autoTradeEnabled" FROM "BotState";'` — строка `default`
      обязана существовать (её создаёт `onModuleInit`).
   3. В Telegram: «▶️ Включить автоторговлю» заново, затем `/tick` — тик должен
      пройти, `/stats` показать «Работает».
   4. Укрепление кода (закрыть класс бага, а не случай): перевести `setEnabled`
      с `UPDATE` на upsert (`insert(...).onConflictDoUpdate(...)`) — тогда даже
      TRUNCATE под РАБОТАЮЩИМ ботом не даст молчаливый 0-row UPDATE. Тот же
      паттерн «UPDATE по id='default'» в `block()`, `saveFilterState()`,
      `scheduleNextRebalance()` уязвим к вайпу на лету так же — вынести в общий
      upsert-helper. Операционная часть ЗАКРЫТА 2026-07-25: `make prepare-live`
      теперь сам пересобирает образ ПЕРВЫМ шагом (до вайпа), а `make up`
      собирает bot-trader до миграций — порядок больше нельзя перепутать;
      спотовый текст предупреждения prepare-live заменён на momentum-актуальный.

**Пробелы самого бэктеста** (фандинг, лаг исполнения, breaker в симуляции,
фаза ребаланса, дискретизация в контракты) — отдельный план с гейтами:
`docs/STRATEGY_BACKTEST_GAPS_PLAN.md` (BT-1…BT-9). BT-1/BT-2 прогнать ДО Фазы 5.

**Мелочи (не влияют на стратегию):** `.env` содержит строку-комментарий
(нарушение правила «голые KEY=value»); `FX_USDT_RUB_URL`/`FX_USDT_RUB_FIELD`
читаются в `configuration.ts`, но отсутствуют в `.env.example`/`env.validation.ts`
(HR-M5); текст `make prepare-live` всё ещё описывает спотовые синтетические
SL/TP; мёртвый код — `TelegramService.sendAlert`, `TradeExportService.recentEquity`
(`getFundingRate` не вызывается осознанно — Фаза 6, п.1).
