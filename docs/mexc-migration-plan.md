# Миграция бота с Bybit Spot на MEXC Spot

> Исполненный план миграции (2026-07-14). Сохранён в репозитории по просьбе
> пользователя — фиксирует контекст решения и найденные особенности API MEXC
> на случай будущих доработок биржевого адаптера.

## Контекст

Bybit заблокировал доступ для пользователя (гео/KYC-ограничения для РФ), поэтому бот
не мог торговать. MEXC — один из немногих крупных бирж, которые пока принимают
российских пользователей на споте и при этом дают полноценный REST API для
автоматической торговли. Задача: полностью заменить биржевой адаптер бота с Bybit
на MEXC, сохранив всю стратегию (regime/pullback/скоринг), риск-менеджмент,
AI-фильтр DeepSeek и Telegram-интерфейс без изменений — они не завязаны на
конкретную биржу и обращаются к бирже только через два сервиса-адаптера.

Важная находка при разборе истории репозитория: это уже **второй** переход биржи
в этом проекте — до Bybit бот торговал через Binance-совместимый API
(`src/binance/`, вырезан коммитом `502ffe6`). MEXC Spot API — почти точная копия
Binance-контракта (`/api/v3/*`, HMAC-SHA256 подпись query-строки, заголовок
`X-MEXC-APIKEY` вместо `X-MBX-APIKEY`). Это дало готовый прецедент: миграция
сделана той же схемой (новый модуль-адаптер + правка потребителей через DI), а
старая Binance-реализация частично переиспользована как основа.

Публичные эндпоинты MEXC были проверены вживую (без ключей) в ходе планирования —
детали ниже отражают реальный, а не предполагаемый контракт API.

## Что изменилось и что нет

**Не тронуто** (биржа-агностично): `src/strategy/*`, `src/risk/risk-sizing.util.ts`,
скоринг, `src/ai/*` (DeepSeek), `src/capital/capital-ledger.util.ts`,
`src/order/simulation.service.ts` — бизнес-логика (только точки вызова адаптера
поменяли класс/конфиг-ключ), `spot-roundtrip.util.ts` — биржа-агностичный,
переехал из `src/bybit/` в `src/mexc/` без изменений.

**Переписано**: биржевой адаптер (`src/bybit/*` → `src/mexc/*`) и все файлы,
которые импортировали `BybitSpotService`/`BybitPublicService` — тот же набор
файлов, что правился при переходе Binance→Bybit (проверено по `git show 502ffe6`).

## Ключевые находки по API MEXC (проверено live-запросами к `api.mexc.com`)

| Параметр | Bybit (было) | MEXC (стало) |
|---|---|---|
| Base URL | `api.bybit.com` | `api.mexc.com` |
| Auth header | `X-BAPI-API-KEY` + 3 доп. заголовка | `X-MEXC-APIKEY` |
| Подпись | `HMAC(secret, ts+key+recvWindow+payload)` | `HMAC(secret, queryString)` — проще |
| MARKET ордер | `POST /v5/order/create`, `category=spot` | `POST /api/v3/order` (query-string, тело пустое) |
| Ответ создания ордера | только `orderId`, филл асинхронный | тоже только базовые поля, БЕЗ `executedQty` — филл асинхронный |
| Досверка филла | `GET /v5/order/realtime` / `/history` | `GET /api/v3/order?symbol&orderId` |
| Балансы | `GET /v5/account/wallet-balance` (UNIFIED) | `GET /api/v3/account` → `balances[]` (как у Binance) |
| Эквити счёта | готовый `totalEquity` в ответе | нет готового поля — считаем сами: Σ(баланс × цена к USDT) |
| Тикер 24ч | `price24hPcnt` — ДОЛЯ (×100 в коде) | `priceChangePercent` — тоже ДОЛЯ (напр. `-0.0189` = -1.89%), проверено на SOLUSDT — не как у настоящего Binance |
| Лот-фильтр | `GET /v5/market/instruments-info`, `lotSizeFilter.{minOrderQty,basePrecision}` | `GET /api/v3/exchangeInfo` → нет отдельного `LOT_SIZE`-фильтра, поля прямо на символе: `baseSizePrecision` (шаг/мин.лот), `quoteAmountPrecision` (мин. notional) |
| Клайны | `GET /v5/market/kline`, приходят новые→старые (код разворачивал) | `GET /api/v3/klines?interval=60m\|4h`, приходят уже старые→новые — разворот не нужен |
| Интервалы клайнов | минуты/`D`/`W`/`M` | short-коды: `60m` (не `1h`!), `4h` — оба проверены живым запросом |
| Вселенная сканера | `GET /v5/market/tickers` (`turnover24h`) | `GET /api/v3/exchangeInfo` (список торгуемых) + `GET /api/v3/ticker/24hr` (`quoteVolume`) |
| Тестнет | есть (`api-testnet.bybit.com`) | нет публичного спот-тестнета — go-live только на реальном счёте с малым лимитом |

Критично: `src/order/simulation.service.ts` уже содержал логику `fillOutcome`
(`filled`/`empty`/`unknown`) и `reconcileUnconfirmedFill` — она была добавлена
именно из-за асинхронности филла на Bybit (баг из `docs/audit-fix-plan.md`, п. A1:
нули из-за таймаута → повторная покупка). Раз ордер MEXC тоже асинхронный,
эта защита перенесена один в один в `MexcSpotService`, а не откатана к упрощённой
синхронной Binance-версии.

## Что сделано

1. **Новый модуль `src/mexc/`**: `mexc-spot.service.ts` (`MexcSpotService`),
   `mexc-public.service.ts` (`MexcPublicService`), `mexc.module.ts`
   (`MexcModule`), `spot-roundtrip.util.ts` (перенесён без изменений). Тесты
   перенесены и адаптированы: `mexc-public.service.spec.ts`,
   `mexc-signature.spec.ts`, `spot-roundtrip.util.spec.ts`.
2. **Потребители обновлены**: импорт класса и ключ конфига `config.get('bybit.xxx')`
   → `config.get('mexc.xxx')` во всех файлах, которые используют адаптер
   (`capital`, `market`, `order`, `risk`, `strategy`, `telegram`, `autotrade`,
   `ai/deepseek.service.ts`, `fx/fx.service.ts`) — логика вызовов не менялась,
   интерфейс методов адаптера идентичен. Параметр конструктора
   `binanceSpot`/`publicApi` **оставлен как есть** (уже исторически сохранён от
   Binance-эпохи ради минимального диффа в `simulation.service.ts` — самом
   крупном и торгово-критичном файле); менялся только импортируемый тип.
3. **`src/bybit/` удалён** полностью — как в своё время был вырезан `src/binance/`.
4. **`.env` / `.env.example`**: переменные переименованы (`BYBIT_*` → `MEXC_*`),
   `MEXC_BASE_URL=https://api.mexc.com` (другого варианта нет), ключи оставлены
   пустыми — реальные API-ключи MEXC требуется вписать вручную.
5. **Документация**: `docs/EXCHANGE_API.md` переписан под MEXC, README.md,
   `Makefile`, `docs/RESET_ON_VPS.md`, `scripts/reset-testdata.sql` — обновлены
   упоминания биржи и переменных.

## Верификация

1. `pnpm run lint`, `pnpm test`, `pnpm run build`.
2. Публичные эндпоинты (`getKlines`, `getTicker24hr`, `getLotSizeFilter`,
   `getUsdtSpotUniverse`) проверены вручную на `api.mexc.com` без ключей в ходе
   планирования.
3. **У MEXC нет публичного спот-тестнета.** Первая проверка реального ордера —
   на боевом счёте с намеренно малым лимитом: выставить `MEXC_SPOT_MAX_QUOTE_USDT`
   ≈ минимальный notional (по факту ~1 USDT для SOLUSDT, см.
   `quoteAmountPrecision`) и прогнать один цикл BUY→SELL вручную, прежде чем
   доверять боту реальный риск-сайзинг. Ключи MEXC — только права Spot Trade,
   без вывода средств.
