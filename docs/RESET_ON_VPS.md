# Сброс тестовых данных на VPS перед боевым запуском

Бот развёрнут через Docker Compose (`docker-compose.yml`, проект `bot-trader`:
контейнеры `postgres`, `redis`, `bot-trader`). Инструкция — как стереть данные
тестового периода (Binance-testnet) и подготовить чистый старт на Bybit,
не трогая ничего постороннего на сервере.

## Основной способ: `make prepare-live`

```bash
ssh <user>@<vps-host>
cd /path/to/trader        # каталог с docker-compose.yml и Makefile
git pull                  # если код обновлялся
nano .env                 # вписать BYBIT_API_KEY / BYBIT_API_SECRET (см. .env.example)
make prepare-live
```

Команда попросит подтверждение (`y`), затем по шагам:

1. **Останавливает и удаляет только контейнер `bot-trader`.** `postgres` и
   `redis` продолжают работать — простоя БД нет.
2. **Очищает тестовые данные**: `TRUNCATE` таблиц `OrderIntent` (история
   ордеров), `CapitalLedger` (журнал банка), `AuditLog`, `TelegramUser`,
   `BotState` (открытая позиция/риск-состояние) + `FLUSHALL` в Redis (кэш
   свечей/курсов, диалоги ввода банка).
3. **Применяет миграции схемы** (`node dist/src/migrate.js` в образе бота) —
   если в коде появились новые поля/таблицы, они создадутся.
4. **Пересоздаёт `bot-trader`** (`--force-recreate`) — это обязательно, чтобы
   контейнер подхватил новые `BYBIT_API_KEY`/`BYBIT_API_SECRET` из `.env`:
   обычный `docker compose restart` содержимое `.env` не перечитывает.

`docker compose` в этом каталоге действует **только на контейнеры проекта
`bot-trader`** (имя стека задано `name: bot-trader` в `docker-compose.yml`) —
другие проекты/контейнеры/сети на том же VPS команда не видит и не трогает.

## После сброса

1. `make ps` — убедиться, что `bot-trader` в статусе `Up`.
2. `make logs` — проверить, что бот стартовал без ошибок (в т.ч. что ключи
   Bybit подхватились: `spotExecutionAllowed()` не должен ругаться на
   отсутствие ключей).
3. В Telegram: `/start` → «▶️ Включить автоторговлю» → ввести **текущий банк
   в USDT** — это станет новой точкой отсчёта прибыли.

## Если нужно только очистить данные (без пересборки/миграций)

```bash
make clean-data
```
Тот же `TRUNCATE` + `FLUSHALL`, но без остановки контейнера и без миграций —
подходит, если схема не менялась и просто нужно обнулить статистику/банк.

## Альтернатива без Docker (бинарный деплой, PM2/systemd)

Если бот запущен не через `docker compose`, а как обычный Node-процесс с
PostgreSQL/Redis снаружи:

```bash
psql "$DATABASE_URL" -f scripts/reset-testdata.sql   # см. .env для DATABASE_URL
npm run migrate
pm2 restart trader   # или ваш способ рестарта процесса, чтобы перечитать .env
redis-cli FLUSHALL   # если Redis настроен
```

`scripts/reset-testdata.sql` делает то же самое через `DELETE` в транзакции
(без `TRUNCATE ... CASCADE`), включая `CapitalLedger`.

## Важно

- Обе операции **необратимы** — данные восстановить нельзя. `make prepare-live`
  и `make clean-data` запрашивают подтверждение именно поэтому.
- Не используйте `make reset-db` или `make destroy` для этой задачи — они
  удаляют **весь volume Postgres** (в т.ч. `TelegramUser`/структуру БД
  целиком) и требуют полного пересоздания контейнера `postgres`, что избыточно
  для простой очистки данных перед go-live.
