# Биржевой API: Bybit V5 Spot (реальная торговля)

Бот торгует **реальными** спот-ордерами на **Bybit** (Unified Trading Account,
`category=spot`). Вся биржевая логика инкапсулирована в двух сервисах:

- `src/bybit/bybit-spot.service.ts` (`BybitSpotService`) — подпись, ордера,
  балансы, эквити, лот-фильтры, юниверс сканера.
- `src/bybit/bybit-public.service.ts` (`BybitPublicService`) — публичные свечи.

## Базовый URL

| Окружение | URL |
|-----------|-----|
| Mainnet (боевой) | `https://api.bybit.com` |
| Testnet | `https://api-testnet.bybit.com` |

Задаётся через `BYBIT_BASE_URL`. Синхронизация часов: `GET /v5/market/time`.

## Подпись запросов (HMAC SHA256)

Заголовки подписанного запроса:
`X-BAPI-API-KEY`, `X-BAPI-TIMESTAMP` (мс), `X-BAPI-RECV-WINDOW`, `X-BAPI-SIGN`.

Строка подписи: `HMAC_SHA256(secret, timestamp + apiKey + recvWindow + payload)`,
hex в нижнем регистре. Для GET `payload` = queryString, для POST — сырое JSON-тело.

Ключи задаются в `BYBIT_API_KEY` / `BYBIT_API_SECRET`. Права: только Spot Trade
(и чтение баланса). **Вывод средств включать не нужно.**

## Используемые эндпоинты

| Назначение | Эндпоинт |
|-----------|----------|
| Рыночный ордер | `POST /v5/order/create` (`category=spot`, `orderType=Market`) |
| Детали исполнения | `GET /v5/order/realtime` / `GET /v5/order/history` |
| Баланс/эквити | `GET /v5/account/wallet-balance?accountType=UNIFIED` |
| Тикеры | `GET /v5/market/tickers?category=spot` |
| Свечи | `GET /v5/market/kline?category=spot` |
| Лот-фильтры | `GET /v5/market/instruments-info?category=spot` |

- **BUY** — по quote-валюте (USDT): `marketUnit=quoteCoin`, `qty` = сумма USDT.
- **SELL** — по базовому активу: `marketUnit=baseCoin`, `qty` округляется к
  `basePrecision`.
- Ответ `order/create` содержит только `orderId`; детали филла (`cumExecQty`,
  `cumExecValue`, `avgPrice`) добираются отдельным запросом с коротким поллингом
  (создание асинхронно).
- Свечи Bybit приходят **новые→старые** и разворачиваются в старые→новые под
  TA-парсер.

## Пополнение рублями → торговля в USDT

Спот Bybit не котирует пару USDTRUB — торговать «в рублях» нельзя. Схема:

1. Заводите **рубли** на Bybit (P2P или карта).
2. Покупаете **USDT** (P2P/конвертация) — USDT лежит в Unified-аккаунте.
3. Бот торгует парами к **USDT** (напр. `SOLUSDT`).

Учёт банка ведётся **в USDT** (`CapitalLedger.amountUsdt`, эквити
`getSpotEquityUsdt` = `totalEquity` аккаунта). Рубли — только витрина: в `/bank`
суммы дублируются «≈ N ₽» по курсу `USDT_RUB_RATE` (или live-эндпоинту
`FX_USDT_RUB_URL`); если курс не задан — рублёвая строка скрывается, на торговлю
это не влияет. См. `src/fx/fx.service.ts`.

## Go-live

1. Задать `BYBIT_API_KEY` / `BYBIT_API_SECRET` в `.env`, `BYBIT_BASE_URL=https://api.bybit.com`.
2. (Опционально) выставить `USDT_RUB_RATE` для рублёвой витрины банка.
3. Очистить историю Binance-периода: `make prepare-live` на VPS (необратимо,
   см. [RESET_ON_VPS.md](./RESET_ON_VPS.md)) — останавливает только
   `bot-trader`, чистит данные, применяет миграции, пересоздаёт контейнер с
   новыми ключами из `.env`.
4. На старте ограничить объём (малый `MAX_NOTIONAL_EQUITY_PERCENT` или
   `BYBIT_SPOT_MAX_QUOTE_USDT` ≈ мин. notional) и проверить один цикл BUY→SELL.
