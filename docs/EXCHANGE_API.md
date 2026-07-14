# Биржевой API: MEXC Spot (реальная торговля)

Бот торгует **реальными** спот-ордерами на **MEXC** (`GET/POST /api/v3/*`, тот же
контракт, что и у Binance Spot API). Вся биржевая логика инкапсулирована в двух
сервисах:

- `src/mexc/mexc-spot.service.ts` (`MexcSpotService`) — подпись, ордера,
  балансы, эквити, лот-фильтры, юниверс сканера.
- `src/mexc/mexc-public.service.ts` (`MexcPublicService`) — публичные свечи.

## Базовый URL

| Окружение | URL |
|-----------|-----|
| Mainnet (боевой, единственный) | `https://api.mexc.com` |

Задаётся через `MEXC_BASE_URL`. У MEXC **нет публичного спот-тестнета** — в
отличие от Bybit/Binance, проверить реальный ордер можно только на боевом
счёте с намеренно малым лимитом (см. «Go-live» ниже). Синхронизация часов:
`GET /api/v3/time`.

## Подпись запросов (HMAC SHA256)

Заголовок подписанного запроса: `X-MEXC-APIKEY`.

Строка подписи: `HMAC_SHA256(secret, queryString)`, hex в нижнем регистре, где
`queryString` — те же параметры (включая `timestamp`/`recvWindow`), что уходят
в запросе, в том же порядке. Проще схемы Bybit (без префикса `ts+key+recvWindow`)
и ближе к настоящему Binance API.

Ключи задаются в `MEXC_API_KEY` / `MEXC_API_SECRET`. Права: только Spot Trade.
**Вывод средств включать не нужно.**

## Используемые эндпоинты

| Назначение | Эндпоинт |
|-----------|----------|
| Рыночный ордер | `POST /api/v3/order` (`type=MARKET`, параметры в query-строке) |
| Детали исполнения | `GET /api/v3/order?symbol&orderId` |
| Баланс | `GET /api/v3/account` → `balances[]` |
| Тикеры / цена | `GET /api/v3/ticker/price`, `GET /api/v3/ticker/24hr` |
| Свечи | `GET /api/v3/klines` |
| Лот-фильтры / список пар | `GET /api/v3/exchangeInfo` |

- **BUY** — по quote-валюте (USDT): `quoteOrderQty` = сумма USDT.
- **SELL** — по базовому активу: `quantity`, округляется к шагу `baseSizePrecision`.
- Ответ `POST /api/v3/order` содержит только базовые поля ордера **без**
  `executedQty`/`cummulativeQuoteQty` — исполнение асинхронно, как и у Bybit.
  Детали филла добираются отдельным поллингом `GET /api/v3/order` с коротким
  backoff (до ~15 с) — та же защита от «нулевого филла → повторная покупка»,
  что была наработана на Bybit (см. `docs/audit-fix-plan.md`, п. A1), перенесена
  без изменений в `MexcSpotService.fetchOrderFill`.
- **Важная особенность MEXC (проверено вживую, отличается от настоящего
  Binance)**: `priceChangePercent` в `GET /api/v3/ticker/24hr` — это **доля**
  (`-0.0189` = −1.89%), а не готовый процент. `MexcSpotService.getTicker24hr`
  умножает на 100.
- **У MEXC нет отдельного `LOT_SIZE`-фильтра** в `exchangeInfo` (в отличие от
  Binance/Bybit): шаг лота и минимальный ордер — это поля `baseSizePrecision`
  (шаг = минимум, отдельного `minQty` нет) и `quoteAmountPrecision` (мин.
  notional в quote-валюте) прямо на объекте символа.
- **Эквити всего счёта** не приходит готовым полем (в отличие от Bybit UNIFIED
  `totalEquity`) — считается вручную: Σ(баланс × цена к USDT), с фолбэком через
  `*BTC`-пару для активов без прямой пары к USDT.
- Свечи MEXC приходят **уже старые→новые** (проверено вживую) — в отличие от
  Bybit, разворачивать массив не нужно.
- Интервалы клайнов — short-коды: `60m` для часовых свечей (не `1h`!), `4h` для
  четырёхчасовых. Только эти два интервала реально используются стратегией.

## Пополнение рублями → торговля в USDT

Спот MEXC не котирует пару USDTRUB — торговать «в рублях» нельзя. Схема:

1. Заводите **рубли** на MEXC (P2P).
2. Покупаете **USDT** (P2P/конвертация).
3. Бот торгует парами к **USDT** (напр. `SOLUSDT`).

Учёт банка ведётся **в USDT** (`CapitalLedger.amountUsdt`, эквити считается
вручную в `MexcSpotService.getSpotEquityUsdt`). Рубли — только витрина: в
`/bank` суммы дублируются «≈ N ₽» по курсу `USDT_RUB_RATE` (или live-эндпоинту
`FX_USDT_RUB_URL`); если курс не задан — рублёвая строка скрывается, на торговлю
это не влияет. См. `src/fx/fx.service.ts`.

## Go-live

1. Задать `MEXC_API_KEY` / `MEXC_API_SECRET` в `.env` (права только Spot Trade,
   без вывода средств). `MEXC_BASE_URL=https://api.mexc.com` — другого варианта
   нет.
2. (Опционально) выставить `USDT_RUB_RATE` для рублёвой витрины банка.
3. Очистить историю прошлого биржевого периода: `make prepare-live` на VPS
   (необратимо, см. [RESET_ON_VPS.md](./RESET_ON_VPS.md)) — останавливает
   только `bot-trader`, чистит данные, применяет миграции, пересоздаёт
   контейнер с новыми ключами из `.env`.
4. **Тестнета у MEXC нет.** На старте ограничить объём предельно малым лимитом
   (`MEXC_SPOT_MAX_QUOTE_USDT` ≈ минимальный notional пары, обычно порядка
   1 USDT — см. `quoteAmountPrecision` в `GET /api/v3/exchangeInfo`) и проверить
   один цикл BUY→SELL вручную, прежде чем доверять боту реальный риск-сайзинг.
