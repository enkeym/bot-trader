# Trader — NestJS-бот для спот-торговли на Bybit с AI-фильтром и RUB-учётом

Бот торгует USDT-парами на **Bybit Spot**, использует **GigaChat** для подтверждения
входов и подбора активной пары, ведёт «банк» в рублях через **oracle USDT→RUB**
(Bybit P2P → CBR → static), а **Binance** оставлен только как fallback-источник свечей.

При застое на текущей паре (N подряд tick-skip) бот автоматически вызывает сканер
ликвидных пар + AI-промпт `pickTradablePair`, и переключает `BotState.activeSymbol`
на новую — без открытой позиции и не чаще чем раз в `AUTO_SWITCH_COOLDOWN_MS`.

---

## Возможности

- **Bybit V5 Spot** — market-ордера, баланс, инструменты, тикеры, kline.
- **Fallback свечей**: при таймауте/5xx Bybit — Binance public API.
- **Стратегия «откат в восходящем тренде»**: EMA20/50/200 (1h), 4h-тренд, ATR-стоп, TP1/TP2 + trailing.
- **GigaChat AI**: фильтр входов (BUY/SKIP) + отдельный промпт выбора пары при застое.
- **Банк в рублях**: хранится в БД, инициализация командой `/bank set <сумма>`.
- **Auto-switch пар**: при `consecutiveSkipsCount ≥ AUTO_SWITCH_SKIP_THRESHOLD`
  без открытой позиции и при истёкшем cooldown — сканер + AI выбирают новую.
- **Self-test**: команда `/selftest` проверяет Postgres, Redis, Bybit pub+priv,
  Binance fallback, GigaChat, Oracle, банк.
- **Telegram-меню**: 📊 Статистика · 📜 История · 💰 Банк · 📈 Рынок ·
  🔁 Подобрать пару · ❤️ Self-test · 📦 Выгрузка JSON · ▶️/⏹ Автоторговля.

---

## Архитектура

```
┌─────────────────┐    ┌─────────────────┐    ┌─────────────────┐
│  Telegram       │───▶│  AutoTradeSvc   │───▶│ SimulationSvc   │
│  (grammy)       │    │  tick 3 мин     │    │ runPairSim()    │
└─────────────────┘    └────────┬────────┘    └────────┬────────┘
                                │                      │
                                ▼                      ▼
                       ┌─────────────────┐    ┌─────────────────┐
                       │ PairScanner +   │    │ RegimeSvc + AI  │
                       │ GigaChat.pick   │    │ confirmEntry    │
                       └────────┬────────┘    └────────┬────────┘
                                │                      │
                                ▼                      ▼
                       ┌──────────────────────────────────────┐
                       │  ExchangeAdapter (Bybit Spot V5)     │
                       │  + MarketDataAggregator (fallback)   │
                       └──────────┬───────────────────────────┘
                                  │
                       ┌──────────┴──────────┐
                       ▼                     ▼
                  Bybit V5             Binance public
                  (trading +           (только свечи,
                   market data)        fallback)
                       │
                       ▼
              ┌─────────────────┐    ┌─────────────────┐
              │ BankService     │◀───│ UsdtRubOracle   │
              │ (RUB в БД)      │    │ Bybit P2P → CBR │
              └─────────────────┘    └─────────────────┘
```

---

## Быстрый старт

```bash
# 1. Создать .env
cp .env.example .env
# Заполнить: DATABASE_URL, TELEGRAM_BOT_TOKEN, ADMIN_TELEGRAM_IDS,
#            BYBIT_API_KEY/SECRET, GIGA_AUTH (опционально).

# 2. Поднять Postgres+Redis+бот в Docker
make up

# 3. Применить миграции БД
make migrate

# 4. В Telegram:
/start
/bank set 10000     # начальный банк 10 000 ₽
/selftest           # проверить все компоненты
/autotrade on       # включить торговлю
```

### Полная переинициализация

```bash
make wipe           # удаляет всё (тома, БД, Redis)
make up
make migrate
```

---

## Настройка ключей

### Bybit (обязательно для торговли)

1. https://www.bybit.com/app/user/api-management
2. Создать API key с правами: **Read** + **Spot Trade**.
3. Прописать `BYBIT_API_KEY` и `BYBIT_API_SECRET` в `.env`.

Без ключей бот работает в read-only режиме (только свечи, без ордеров).

### GigaChat (рекомендуется, без AI бот тоже работает)

1. https://developers.sber.ru/portal/products/gigachat-api
2. Получить `Authorization key` (Base64 `client_id:client_secret`).
3. Прописать в `.env`:
   ```
   GIGA_ENABLED=true
   GIGA_AUTH=<base64>
   GIGA_SCOPE=GIGACHAT_API_PERS
   ```
4. При проблемах с сертификатом Сбера — `GIGA_INSECURE_TLS=true`
   или указать путь к Сбер-CA через `GIGA_CA_PATH`.

При отказе AI бот работает по принципу **fail-open**: пропускает AI-фильтр и
переключение пары, но техническую стратегию выполняет.

### Telegram

1. Создать бота через `@BotFather`, получить токен.
2. Узнать свой `telegramId` (например, через `@userinfobot`).
3. В `.env`:
   ```
   TELEGRAM_BOT_TOKEN=...
   ADMIN_TELEGRAM_IDS=123456789
   TELEGRAM_ALERT_CHAT_ID=123456789
   ```

---

## Команды и кнопки

| Команда          | Кнопка            | Что делает                                        |
| ---------------- | ----------------- | ------------------------------------------------- |
| `/start`         | —                 | Меню + проверка инициализации банка               |
| `/stats`         | 📊 Статистика     | Сделки сегодня, PnL, банк, эквити                 |
| `/history`       | 📜 История        | Последние сделки                                  |
| `/market`        | 📈 Рынок          | Свечи 24h / 7d / 30d по активной паре             |
| `/bank`          | 💰 Банк           | Показать снапшот банка в RUB и курс USDT→RUB      |
| `/bank set N`    | —                 | Установить начальный банк в рублях (только админ) |
| `/bank reset`    | —                 | Сбросить банк (только админ)                      |
| `/scan`          | 🔁 Подобрать пару | Запустить сканер + AI-выбор пары вручную          |
| `/selftest`      | ❤️ Self-test      | Проверить все компоненты системы                  |
| `/autotrade on`  | ▶️ Включить       | Включить автоторговлю                             |
| `/autotrade off` | ⏹ Выключить       | Выключить автоторговлю                            |

---

## Установка банка

Бот **не** хранит банк в `.env`. При старте `/start` подскажет:

> «Банк не инициализирован. Введите: `/bank set 10000`»

После этого:

- `BANK_POSITION_CAP_PCT=25` — на одну позицию выделяется не более 25 % от банка.
- PnL после каждого закрытия позиции пересчитывается в рубли через oracle и
  обновляет `BotState.bankCurrentRub`.
- `DAILY_MAX_LOSS_RUB=500` — дневной стоп по убытку в рублях через oracle.

Вывод/ввод рублей — **руками вне бота**. RUB — учётная валюта.

---

## Self-test и диагностика

`/selftest` — последовательная проверка (с таймаутом 10 с на пункт):

| Компонент        | Что проверяет                          |
| ---------------- | -------------------------------------- |
| Postgres         | `SELECT 1`                             |
| Redis            | `PING` (если URL задан)                |
| Bybit (public)   | `getTicker24h(BTCUSDT)`                |
| Bybit (private)  | `getBalances()` — нужны ключи          |
| Binance fallback | свечи BTCUSDT 1h                       |
| GigaChat         | `ping` (мини-запрос)                   |
| Oracle USDT→RUB  | курс + источник (bybit_p2p/cbr/static) |
| Банк / конфиг    | инициализация банка в БД               |

Итог: `✅ Всё ок` / `⚠️ С деградацией` / `❌ Есть отказы`.

---

## Авто-переключение пар

При застое (`tick_skip_regime`, `tick_skip_ai`, низкая ликвидность и т. п.)
счётчик `BotState.consecutiveSkipsCount` инкрементируется. Когда он достигает
`AUTO_SWITCH_SKIP_THRESHOLD` (по умолчанию 8 ≈ 24 мин при тике 3 мин):

1. **Guard «открытая позиция»**: если `spotTrackedBtc > 0` — переключение
   **не происходит** (`pair_switch_blocked_open_position`).
2. **Guard «cooldown»**: если с момента последнего переключения прошло меньше
   `AUTO_SWITCH_COOLDOWN_MS` (30 мин) — ждём.
3. `PairScannerService.scanCandidates()`:
   - топ-50 USDT-пар по обороту 24h;
   - исключение `PAIR_SCANNER_BLACKLIST` (стейблы) + активной;
   - метрики 1h+4h (ATR%, ADX, RSI);
   - фильтр `ATR% ∈ [0.4, 5]`, `ADX(1h) ≥ 18`, `|chg24h| ≤ 15 %`;
   - score = `0.4 × ADX + 0.3 × ATR + 0.3 × объём`, top-K=8.
4. `GigaChat.pickTradablePair(candidates)` — отдельный промпт, возвращает
   `{action: SELECT|SKIP, symbol, confidence, reason}`.
5. Если `action=SELECT` и `confidence ≥ AI_PAIR_MIN_CONFIDENCE` (55):
   - `BotState.activeSymbol` → новая пара;
   - запись в `PairSwitchLog`;
   - audit `pair_switched`;
   - сброс `consecutiveSkipsCount`;
   - уведомление в Telegram.

---

## Краевые случаи и ограничения

| Случай                                           | Поведение                                                |
| ------------------------------------------------ | -------------------------------------------------------- |
| Открытая позиция при триггере switch             | Не переключаем, ждём естественного выхода (TP/SL/trail)  |
| Oracle полностью лёг (только static fallback)    | При `ORACLE_BLOCK_ON_STATIC=true` — пропуск тика + audit |
| AI вернул SKIP/низкий confidence на сканировании | Аудит `pair_switch_skipped`, ждём следующий цикл         |
| Активный символ исчез с Bybit                    | `getInstrumentInfo` падает → skip → авто-switch          |
| Bybit недоступен                                 | Свечи берутся из Binance fallback; ордера не отправятся  |
| Binance fallback недоступен                      | Свечи отказывают, RegimeService возвращает no-data       |
| GigaChat недоступен                              | Fail-open: техничка работает, AI-фильтр пропускается     |
| Partial fill SELL                                | Учтён в `applySellFill`, остаток позиции отслеживается   |

**RUB — учётная валюта.** Ввод/вывод реальных рублей делается вне бота
(P2P, банк, обменник). Бот лишь конвертирует USDT-PnL в рубли через oracle
для отображения и расчёта лимитов.

---

## Очистка данных

```bash
make clean-data    # TRUNCATE всех таблиц + Redis FLUSHALL
make wipe          # destroy + clean-data + docker volume prune
```

---

## Разработка

```bash
npm install
npm run lint
npm test
npm run build

# Локальная БД без Docker
DATABASE_URL=postgresql://localhost:5432/trader npm run start:dev

# Сгенерировать миграцию из изменения schema.ts
make migrate-dev name=my_migration
```

### Структура

```
src/
  app.module.ts
  ai/                 GigaChat (confirmEntry + pickTradablePair + ping)
  audit/              события (pair_switched, oracle_unavailable, …)
  autotrade/          тик, счётчик skip, триггер auto-switch
  bank/               банк в RUB, лимиты позиции в USDT через oracle
  binance/            BinancePublicService (только свечи, fallback)
  config/             configuration.ts + env.validation.ts
  drizzle/            schema.ts, миграции
  exchange/           ExchangeAdapter, BybitSpotService, MarketDataAggregator
  health/             HealthCheckService (selftest)
  market/             market-stats.util (KlineCandle)
  oracle/             UsdtRubOracleService (Bybit P2P → CBR → static)
  order/              SimulationService (имя историческое, ордера реальные)
  pair-scanner/       PairScannerService (топ + фильтры + score)
  redis/              ioredis обёртка
  risk/               лимиты, dailyMaxLoss в RUB через oracle
  strategy/           regime-фильтр, TA-функции
  telegram/           grammy-бот, команды, клавиатура
```
