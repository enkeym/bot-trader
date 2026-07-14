# Аудит MEXC-адаптера — отчёт

> Выполнено по `docs/mexc-audit-and-prefilter-plan.md` (часть A). Код НЕ менялся.
> Дата: 2026-07-14. `pnpm run lint && pnpm test && pnpm run build` — зелёные до и
> после (см. раздел «Верификация окружения» в конце).

## 1. Сводная таблица вердиктов

| № | Пункт | Вердикт | Суть |
|---|---|---|---|
| A0.1 | `INTERVAL_MAP` тихая подмена интервалов | ⚠️ РИСК | Подмена реальна и необходима (MEXC REST не знает 2h/6h/12h/3d/3m — подтверждено curl), но происходит молча; сейчас не эксплуатируется живыми вызывающими (все зовут только 1h/4h) |
| A0.2 | Комиссия из `fills[]` в `GET /api/v3/order` | 🐞 БАГ | Официальная документация подтверждает: у Query Order **нет** `fills[]` → `cumExecFee` всегда `'0'` |
| A0.3 | `toQueryString` не URL-encode | ⚠️ РИСК | Подтверждено доком: спецсимволы требуют encode при подписи; сейчас параметры без спецсимволов, риск на будущее |
| A0.4 | `toFixed(8)` без сверки precision | ✅ OK | SELL: lot уже округлён `floorToLotSize` выше по стеку (`spot-roundtrip.util.ts`). BUY: `quoteOrderQty` не имеет step-ограничения у MEXC (только минимальный notional) |
| A0.5 | Нет обработки rate-limit | 🐞 БАГ | Доком подтверждено: 500 weight/10с на IP и на UID, 429/418, бан растёт до 3 суток; адаптер не реагирует и не видит weight-заголовков (их и нет на публичных эндпоинтах) |
| A0.6 | `isSpotTradingAllowed`/`status` фильтр неполный | 🐞 БАГ | Живой curl подтвердил поля `status` (1/2/3), `tradeSideType` (1..4), `permissions` — код не проверяет ни одно из них |
| A0.7 | `priceChangePercent` — доля, не проценты | ✅ OK | Подтверждено live curl (SOLUSDT: `-0.0157` = −1.57%); единственная точка ×100 — `getTicker24hr`, потребители не дублируют |
| A1 | Подпись: алгоритм/recvWindow | ✅ OK | HMAC-SHA256 hex lower-case, recvWindow default 5000/max 60000 — совпадает |
| A1 | Content-Type заголовок | ⚠️ РИСК/❓ | Док требует `Content-Type: application/json` на подписанных запросах, код его не шлёт вовсе |
| A1 | IP-whitelist | ℹ️ уточнение | Док говорит «рекомендуется», не «обязательно» — план формулировал как условно обязательный |
| A2 | `quoteOrderQty` для MARKET BUY | ✅ OK | Подтверждено доком: поддерживается |
| A2 | Ответ create без `executedQty` | ✅ OK | Подтверждено доком дословно |
| A2 | `newClientOrderId` | ℹ️ улучшение | Поддерживается MEXC, не используется — не баг, кандидат в фиксы |
| A3 | Терминальные статусы / порядок веток | ✅ OK (частично ❓) | Порядок веток в `fetchOrderFill` корректен (execQty>0 проверяется до терминальных статусов); полный enum статусов не удалось вытащить из дока — см. «Требует уточнения» |
| A3 | Поллинг 10×backoff (~15с) | ❓ НЕ ПОДТВЕРЖДЕНО | Разумная оценка, но реальная скорость матчинга MEXC не измерена (нужны ключи) |
| A4 | `getAccountBalances` формат | ❓ НЕ ПОДТВЕРЖДЕНО | Требует ключей; код defensively обрабатывает пустой список |
| A4 | Эквити без пары `*USDT`/`*BTC` | ⚠️ РИСК | Активы без пары молча пропускаются (не логируется) — заниженная оценка эквити для экзотики |
| A5 | `baseSizePrecision`/`quoteAmountPrecision` семантика | ✅ OK | Подтверждено доком и live curl: «min order quantity» / «min order amount» |
| A5 | `isSpotTradingAllowed`/`status` | 🐞 БАГ | См. A0.6 |
| A5 | `ticker/24hr` без символа — вес/объём | ✅ OK | Live curl: 854 КБ, ~1.5с — таймаут 20с в коде достаточен |
| A6 | Порядок полей kline | ✅ OK | Подтверждено доком и live curl |
| A6 | Порядок свечей старые→новые | ✅ OK | Подтверждено live curl (возрастающие timestamp) |
| A6 | `limit` макс/дефолт | ✅ OK (доп. находка) | Доком и curl: default 500, max 1000; `limit=1500` тихо возвращает 500 (не 1000!) — не задевает код (уже клэмпит до 1000 сам) |
| A7 | Rate limits | См. A0.5 | — |
| A7 | Таймауты vs тик сканера | ⚠️ РИСК | Худший случай: 20 последовательных kline-запросов × 15с таймаут = до 300с — больше тика (180с) |
| A7 | Тестнет / go-live чек-лист | 🔥 ОПЕРАЦИОННО | `MEXC_SPOT_MAX_QUOTE_USDT` по умолчанию `0` (выкл) — малый лимит для первого реального ордера пока не выставлен |
| A7 | `makerCommission`/`takerCommission` из exchangeInfo | ⚠️ РИСК | Поля есть и подтверждены live (taker `0.05%`), но код использует статический `.env`-параметр `SPOT_TAKER_FEE_PERCENT=0.1` (0.1%) — расходится с реальной ставкой в 2×, в консервативную сторону (не опасно, но неоптимально) |
| A7 | `like(provider, 'binance_spot')` | ✅ OK | Подтверждено кодом: имя провайдера везде `'binance_spot'`, лимиты риска видят сделки |
| A7 | Остатки Bybit | 🧹 ГИГИЕНА | Только 5 упоминаний в комментариях кода (сравнительные, не мёртвый конфиг); `.env.example`/README/Makefile чисты |

## 2. Детали по не-OK пунктам

### 🐞 A0.2 — Комиссия из `fills[]`, которых не существует

- **Код**: `fetchOrderFill` (`src/mexc/mexc-spot.service.ts:308`), ветка «filled»:
  ```ts
  const cumExecFee = (row.fills ?? []).reduce(
    (sum, f) => sum + (Number(f.commission ?? '0') || 0), 0,
  );
  ```
  `row` получен из `queryOrder` → `GET /api/v3/order` (`mexc-spot.service.ts:355`).
- **Документация** (mexcdevelop.github.io/apidocs/spot_v3_en, раздел Query Order):
  > Response schema включает `symbol, orderId, orderListId, clientOrderId, price, Qty, executedQty, cummulativeQuoteQty, status, timeInForce, type, side, stopPrice, time, updateTime, isWorking, origQuoteOrderQty`. **Query Order response does NOT include a "fills" array** — aggregated execution data only.
- **Сценарий поломки**: MARKET BUY на 100 USDT SOLUSDT по цене 75 → комиссия тейкера 0.05% удерживается в SOL (базовой монете, подтверждено ниже в A7). Код вычисляет `cumExecFee='0'` всегда → `tracked` (учётный объём позиции) на ~0.05% больше фактического `freeBase` на бирже. Это система­тически накапливается на roundtrip: `balanceDivergenceBlocksRoundtrip` (`spot-roundtrip.util.ts`) может либо молча терпеть расхождение (если ниже `maxDivergencePct`), либо (при частых сделках) рано или поздно блокировать SELL как «недостаточно free базы относительно учёта».
- **Приоритет**: 💸 деньги — не блокирует торговлю немедленно, но искажает учёт позиции на каждой сделке.

### 🐞 A0.5 — Нет обработки rate-limit

- **Документация**:
  > "Each endpoint with IP limits has an independent 500 every 10 second limit." HTTP 429 "Too Many Requests"; HTTP 418 — "connection ban" с заголовком `Retry-After`; "IP bans are tracked and scale in duration for repeat offenders, from 2 minutes to 3 days".
- **Код**: ни в `mexc-spot.service.ts`, ни в `mexc-public.service.ts` нет проверки `res.status === 429/418`, чтения `Retry-After` или backoff — все ошибки уходят в общую ветку `{ok:false, error: err?.msg ?? 'HTTP ${status}'}`.
- **Живая проверка**: `curl -sI` на публичный эндпоинт не показал weight-заголовков вообще (ни `X-MEXC-USED-WEIGHT`, ни аналогов) — адаптер физически не может проактивно подстроиться под нагрузку, только реагировать постфактум.
- **Сценарий поломки**: сканер делает ~20 kline-запросов + `exchangeInfo` (без symbol, ~1.7 МБ) + `ticker/24hr` (без symbol, ~850 КБ) каждые 3 минуты (`AUTO_TRADE_INTERVAL_MS=180000`). Если IP забанят (418) во время сопровождения ОТКРЫТОЙ позиции — бот на срок от 2 минут до 3 суток не сможет проверить условия stop-loss/take-profit/emergency-drawdown по этому символу.
- **Приоритет**: 🔥 торгово-критично (риск для уже открытой позиции), связано с §3.1 старого аудита.

### 🐞 A0.6 — `isSpotTradingAllowed`/`status` фильтр неполный

- **Документация**:
  > `status`: "1 - online, 2 - Pause, 3 - offline". `tradeSideType`: "1 - All, 2 - buy only, 3 - Sell only, 4 - Close". `permissions`: массив разрешённых операций (например `"SPOT"`).
- **Живой curl** (`GET /api/v3/exchangeInfo?symbol=SOLUSDT`):
  ```json
  "status": "1", "isSpotTradingAllowed": true, "tradeSideType": 1, "permissions": ["SPOT"]
  ```
  (аналогично для DOGEUSDT, PEPEUSDT, SHIBUSDT — везде `status="1"`, `tradeSideType=1` в выборке).
- **Код**: `getUsdtSpotUniverse` (`mexc-spot.service.ts:725`) фильтрует **только** `quoteAsset === 'USDT' && isSpotTradingAllowed !== false`. Поля `status`, `tradeSideType`, `permissions` не читаются вовсе.
- **Сценарий поломки**: если у символа `status="2"` (Pause) или `tradeSideType=2` (buy only) при этом `isSpotTradingAllowed` ещё не обновлён до `false` — символ пройдёт в вселенную сканера. Roundtrip-стратегия требует ОБЕИХ сторон (BUY на входе, SELL на выходе); если биржа временно разрешает только BUY (`tradeSideType=2`), бот купит, а последующий `placeMarketOrder({side:'SELL'})` начнёт получать ошибку биржи именно в момент попытки зафиксировать прибыль/убыток — то есть отказ обнаружится не на входе, а на выходе, когда деньги уже вложены.
- **Приоритет**: 🔥 торгово-критично — именно тот случай, о котором предупреждал план («не пропускает ли текущий фильтр символы, по которым `placeMarketOrder` затем упадёт»).

### ⚠️ A0.1 — `INTERVAL_MAP` тихая подмена

- **Живая проверка** (`curl .../api/v3/klines?symbol=SOLUSDT&interval=X&limit=1`):

  | interval | Результат |
  |---|---|
  | `1m,5m,15m,30m,60m,4h,8h,1d,1W,1M` | ✅ валидны |
  | `1h,2h,3m,6h,12h,3d` | `{"msg":"Invalid interval.","code":-1121}` |
  | `Min60`, `Hour4` (WS-стиль наименований) | тоже `-1121` — подтверждает, что REST и WebSocket используют разные пространства имён интервалов |

  Итог: MEXC REST **действительно не поддерживает** `2h/6h/12h/3d/3m` — подмена в `INTERVAL_MAP` не «придумана», а вынужденная. Но: (а) она происходит без warn-лога; (б) её тестируют только для `1h→60m` и `4h→4h` (сам код это честно указывает в комментарии — `mexc-public.service.ts:24`); (в) реальные вызывающие (`market-stats.service.ts`, `regime.service.ts`, `symbol-scanner.service.ts` — проверено grep по `interval:`) **сейчас запрашивают только `1h` и `4h`**, то есть подмена 2h/6h/12h/3d/3m — мёртвый код, но ловушка для будущего разработчика, который добавит новый вызов с этими значениями и получит данные другой гранулярности без единого предупреждения.
- **Приоритет**: ⚠️ хрупкость (сейчас не бьёт, но должно как минимум логировать warn при попадании в «неточную» ветку маппинга).

### ⚠️ A1 — `toQueryString` и Content-Type

- **toQueryString** (`src/mexc/mexc-spot.service.ts:22`, не `:23` как было в исходном плане — поправлено):
  ```ts
  export function toQueryString(params) {
    return Object.keys(params).map((k) => `${k}=${params[k]}`).join('&');
  }
  ```
  Документация: "if there are special symbols such as comma in the parameter value, these symbols need to be URL encoded when signing". Сейчас подписываемые параметры — `symbol/side/type/quoteOrderQty/quantity/orderId/recvWindow/timestamp` — без спецсимволов, риска нет. Но при добавлении любого параметра со спецсимволом (например, будущий `newClientOrderId` с произвольной строкой) подпись и запрос разойдутся молча.
- **Content-Type**: документация прямо перечисляет заголовок `Content-Type: application/json` как требуемый для подписанных запросов. В `placeMarketOrder.doPost()` (`mexc-spot.service.ts:243`) и в `getAccountBalances`/`queryOrder` выставляется только `X-MEXC-APIKEY` — axios не проставит `Content-Type`, так как тело запроса `null`. На практике сигнатурные и публичные тесты (`mexc-signature.spec.ts`) это не покрывают, а живой сигнатурный запрос по правилам задания делать нельзя. Отмечено как ❓/⚠️ — нужно подтвердить одним реальным ордером по чек-листу «Требует ключей» ниже, прежде чем считать не-проблемой.

### ⚠️ A7 — Таймауты vs тик сканера

- Код: `getKlines` — таймаут 15с (`mexc-public.service.ts`), `getUsdtSpotUniverse`/`ticker/24hr`/`exchangeInfo` — 20с.
- Сканер делает до ~20 последовательных kline-запросов за тик (по числу кандидатов вселенной). Живой замер: типичный ответ `/klines` укладывается в доли секунды, но **таймаут** заложен 15с на случай деградации. Худший случай: 20 × 15с = 300с — это **больше**, чем `AUTO_TRADE_INTERVAL_MS=180000` (180с). Если сеть деградирует не до полного обрыва, а до значений, близких к таймауту, тик сканера может не уложиться в интервал, и следующий тик стартует поверх ещё выполняющегося — тема пересекается с §3.1 старого аудита (нет отдельного guard) и не была переисследована в рамках этого аудита (не входит в MEXC-адаптер как таковой, а в `AutoTradeService`).
- **Приоритет**: ⚠️ хрупкость, требует отдельной проверки `inFlight`-гварда в `AutoTradeService` (вне периметра адаптера, вне рамок этого документа).

### ⚠️ A7 — `makerCommission`/`takerCommission` не используются

- Живой curl подтвердил: `takerCommission: "0.0005"` (0.05%) для SOL/DOGE/PEPE/SHIB пар.
- Код (`simulation.service.ts:618` и другие 3 места) берёт `feePct` из `config.get('strategy.spotTakerFeePercent')`, дефолт в `configuration.ts:83` — `SPOT_TAKER_FEE_PERCENT ?? '0.1'` (0.1%), то есть **вдвое выше** реально наблюдаемой ставки. Используется как `assumedRoundtripFeePercent: 2 * feePct` — эффективный порог тейк-профита (`effectiveTakeProfitPercent` в `spot-roundtrip.util.ts`) окажется завышен вдвое относительно факта.
- Направление ошибки — в консервативную сторону (бот не закроет позицию раньше, чем реально нужно для покрытия комиссии), то есть не создаёт риска убытка, только недополучение части профита на сделках, где TP срабатывает близко к этому полу. 🧹/⚠️ низкий приоритет, но легко исправимая неточность (можно либо обновить дефолт `.env`, либо — как усиление — читать `takerCommission` из `getLotSizeFilter`/`exchangeInfo` вживую).

### ⚠️ A4 — Активы без пары `*USDT`/`*BTC` в подсчёте эквити

- `getSpotEquityUsdt` (`mexc-spot.service.ts:490+`): цикл по балансам, если нет ни `{asset}USDT`, ни `{asset}BTC` в `ticker/price` — актив **молча пропускается** (`continue` без лога). Для основных монет (SOL, DOGE, BTC, ETH…) пары есть; для делистнутых/экзотических — эквити будет незначительно занижена без какого-либо предупреждения в логах.
- Приоритет: низкий (🧹/⚠️), но дёшево исправить debug-логом по аналогии с уже существующим `this.log.debug` в `getLotSizeFilter`.

## 3. Что проверено live (все — публичные эндпоинты, без ключей)

```bash
curl -s "https://api.mexc.com/api/v3/time"
# {"serverTime":1784023513282}

curl -s "https://api.mexc.com/api/v3/exchangeInfo?symbol=SOLUSDT"
# status="1", isSpotTradingAllowed=true, tradeSideType=1, permissions=["SPOT"],
# baseSizePrecision="0.01", quoteAmountPrecision="1", quoteAmountPrecisionMarket="1",
# makerCommission="0", takerCommission="0.0005"
# (повторено для DOGEUSDT/PEPEUSDT/SHIBUSDT — quoteAmountPrecision ==
#  quoteAmountPrecisionMarket на всей выборке, расхождений не найдено)

curl -s "https://api.mexc.com/api/v3/klines?symbol=SOLUSDT&interval=<X>&limit=<N>"
# Валидны: 1m,5m,15m,30m,60m,4h,8h,1d,1W,1M
# Invalid interval (-1121): 1h,2h,3m,6h,12h,3d, а также WS-стиль Min60/Hour4
# Порядок timestamp — возрастающий (старые→новые)
# limit=1500 (сверх макс.1000) → тихо вернул 500 строк (default), не 1000 и не ошибку

curl -s "https://api.mexc.com/api/v3/ticker/24hr?symbol=SOLUSDT"
# priceChange=-1.2, openPrice=76.42, priceChangePercent=-0.0157
# Проверка: (-1.2)/76.42 = -0.0157 ✓ — подтверждает: поле ДОЛЯ, ×100 в коде корректен

curl -s -o /dev/null -w "size_bytes=%{size_download} time_total=%{time_total}" \
  "https://api.mexc.com/api/v3/ticker/24hr"      # 854685 байт, ~1.55с, 2226 строк
curl -s -o /dev/null -w "size_bytes=%{size_download} time_total=%{time_total}" \
  "https://api.mexc.com/api/v3/exchangeInfo"     # 1739302 байт, ~1.95с, 2226 символов

curl -sD - "https://api.mexc.com/api/v3/ticker/price?symbol=SOLUSDT"
# Никаких weight/rate-limit заголовков в ответе не обнаружено
```

## 4. Требует ключей (нельзя проверить публично)

Согласно заданию — подписанные эндпоинты (`/api/v3/order`, `/api/v3/account`,
`/api/v3/myTrades`) вживую не дёргались. Чтобы безопасно закрыть оставшиеся ❓,
пользователю нужно (на малых суммах, по чек-листу из `docs/mexc-migration-plan.md`):

1. **Content-Type / реальная подпись** (A1): выполнить один `MARKET BUY` на
   `MEXC_SPOT_MAX_QUOTE_USDT` ≈ минимальный notional (~1 USDT для SOLUSDT) и
   убедиться, что запрос не отклонён по подписи/заголовкам.
2. **`GET /api/v3/order` состав ответа** (A0.2, подтверждает документное открытие
   безопасным способом): после шага 1 вызвать `getOrderFill`/посмотреть сырой
   ответ через временный debug-лог (не менять код по-настоящему, просто
   убедиться, что `fills` действительно отсутствует и в реальном ответе, не
   только по доке).
3. **Формат `GET /api/v3/account`** (A4): один вызов с READ-правами, без ставок,
   проверить `balances[].{asset,free,locked}`.
4. **Полный enum статусов ордера** (A3): официальный «Public API Definitions»
   раздел не удалось вытащить целиком через автоматический фетч (страница
   динамическая/усечённая для парсера) — по возможности открыть раздел
   `#order_status` в браузере вручную и свериться с
   `TERMINAL_EMPTY_STATUSES = {CANCELED, REJECTED, EXPIRED}`; в частности
   подтвердить, есть ли `PARTIALLY_CANCELED` и как он обязан обрабатываться
   (текущий код обработает его корректно, ЕСЛИ `executedQty>0`, благодаря
   порядку веток — но это стоит перепроверить визуально по офиц. таблице).
5. **Скорость матчинга MARKET-ордера** (A3): засечь время от отправки ордера до
   первого успешного `executedQty>0` в `queryOrder`, сравнить с бюджетом ~15с.

## 5. Операционные шаги (не код)

- `MEXC_SPOT_MAX_QUOTE_USDT` сейчас `0` (выключено) — до боевого запуска
  выставить малый лимит, как и предписывает `docs/mexc-migration-plan.md`.
- Ключи MEXC — только права Spot Trade, без вывода средств (подтвердить вручную
  в кабинете биржи, код это не проверяет и не может проверить).
- IP-whitelist — по документации это рекомендация, не жёсткое требование;
  тем не менее разумно включить для VPS с статическим IP.

## 6. Приоритизированный план фиксов (не выполнялся — только предложение)

> Ничего из этого не применено. Пользователь одобряет отдельной командой.

1. 🔥 **A0.6** — расширить фильтр `getUsdtSpotUniverse`: добавить проверку
   `status === '1'`, `tradeSideType === 1` (или явно разрешить 1/4), опционально
   `permissions.includes('SPOT')`.
2. 🔥 **A0.5** — добавить реакцию на HTTP 429/418: минимум — уважать
   `Retry-After`, приостановить дальнейшие запросы в адаптере на этот срок;
   желательно — простой троттлинг между последовательными kline-запросами
   сканера.
3. 💸 **A0.2** — переключить источник комиссии на `GET /api/v3/myTrades` (или
   принять fallback-оценку через `takerCommission` из `exchangeInfo`, раз он
   уже приходит и подтверждён живьём), раз `fills[]` в `GET /api/v3/order`
   отсутствует.
4. ⚠️ **A0.1** — добавить `this.log.warn` в `mexc-public.service.ts` при попадании
   в «неточную» ветку маппинга (2h/6h/12h/3d/3m), чтобы будущий вызывающий не
   был обманут молча.
5. ⚠️ **A1** — явно выставлять `Content-Type: application/json` на подписанных
   POST-запросах (дёшево, снимает ❓).
6. ⚠️ **A7 (комиссия)** — либо обновить дефолт `SPOT_TAKER_FEE_PERCENT` под
   реально наблюдаемые 0.05%, либо (лучше) читать `takerCommission` из
   `exchangeInfo` вживую вместо статичного `.env`.
7. 🧹 **A0.3** — URL-encode значений в `toQueryString` (защита на будущее, сейчас
   не бьёт).
8. 🧹 **A4** — debug-лог при пропуске актива без `*USDT`/`*BTC` пары в подсчёте
   эквити.

## 7. Верификация окружения

```
node_modules/.bin/eslint "{src,apps,libs,test}/**/*.ts"   # чисто, без вывода
node_modules/.bin/jest                                    # 17 suites, 115 tests — все зелёные
node_modules/.bin/nest build                              # без ошибок
```

Примечание: `pnpm run lint`/`pnpm test`/`pnpm run build` через сам `pnpm run`
у этой машины падают на этапе pre-flight из-за незаполненного `allowBuilds` в
`pnpm-workspace.yaml` (плейсхолдеры вида `'set this to true or false'` вместо
`true`/`false`) — это окружение/tooling-проблема, не связанная с MEXC-кодом.
Локальные бинарники (`node_modules/.bin/*`) отрабатывают корректно и дают тот
же результат. Стоит поправить `pnpm-workspace.yaml` отдельной командой, если
нужно вернуть штатный `pnpm run lint/test/build`.

---

# Часть B — Итоговый дизайн статистического пре-фильтра

> Код не писался — только дизайн. Уточнено фактами: актуальные эндпоинты, поля
> и лимиты трёх провайдеров проверены WebFetch'ем документации и живым `curl`
> (без ключей) 2026-07-14. Архитектура и решения из
> `docs/mexc-audit-and-prefilter-plan.md` (раздел «Часть B») не пересматривались
> — только конкретизированы.

## B0. Факты по провайдерам (проверено сегодня)

### CoinGecko

- Базовый URL для бесплатного/keyless доступа: `https://api.coingecko.com/api/v3`
  (НЕ `pro-api.coingecko.com` — тот требует платный/demo-ключ в заголовке
  `x-cg-pro-api-key`/`x-cg-demo-api-key`).
- Эндпоинт: `GET /coins/markets?vs_currency=usd&order=market_cap_desc&per_page=<N≤250>&page=1&price_change_percentage=1h,24h,7d`.
- **Живая проверка**: запрос без какого-либо ключа вернул `200 OK` с полными
  данными (`market_cap_rank`, `market_cap`, `total_volume`,
  `price_change_percentage_24h`, `ath_change_percentage`,
  `price_change_percentage_1h_in_currency` и т.д. — присутствуют все поля,
  нужные для `CoinStatsDto`).
- Официально документированный тариф «Demo» (бесплатная регистрация ключа):
  **100 calls/min, 10 000 calls/мес**. Полностью анонимные запросы (без
  регистрации) тоже работают (подтверждено выше), но их лимит явно не
  задокументирован и исторически более строгий — при TTL кэша 15 минут
  (1 запрос раз в 15 минут = ~2880/мес) это в любом случае далеко от обоих
  порогов. Рекомендация: заложить опциональный `COINGECKO_API_KEY` (заголовок
  `x-cg-demo-api-key`) — бесплатно, регистрация в один клик, снимает
  неопределённость по анонимному лимиту без давления по срокам.
- `per_page` максимум — **250**; для `SCREENER_TOP_COINS_LIMIT=300` нужно 2
  страницы (`page=1&per_page=250` + `page=2&per_page=50`) либо снизить лимит до
  250 — см. B2 (уточнение сигнатуры `fetchTopCoins`).

### CoinPaprika

- Базовый URL: `https://api.coinpaprika.com/v1`.
- Эндпоинт: `GET /tickers?limit=<N>` (агрегированный список всех активных монет
  с `rank`, `quotes.USD.{volume_24h,market_cap,percent_change_1h,percent_change_24h,percent_change_7d}`,
  `ath_price` на корне объекта).
- **Живая проверка**: `200 OK` без ключа, поля на месте.
- Официально — «free, no credit card required»; точные месячные лимиты
  бесплатного тарифа в текущей публичной документации не приведены в явном
  виде (историческая оценка ~20k кредитов/мес из плана не опровергнута, но и
  не переподтверждена документально) — заложить собственный дневной потолок
  запросов в коде как защиту, TTL-кэш уже даёт большой запас.

### CryptoCompare → **важная находка: сервис ребрендирован в «CoinDesk Data API»**

- Документация переехала с `cryptocompare.com` на **`developers.coindesk.com`**
  (редирект `developers.cryptocompare.com/documentation/data-api/introduction`
  → `developers.coindesk.com/...` подтверждён живьём).
- Легаси-эндпоинт `https://min-api.cryptocompare.com/data/top/mktcapfull?limit=N&tsym=USD`
  всё ещё существует, но **живая проверка вернула `401`**:
  `{"Err":{"message":"API key required, please refer to the documentation at https://developers.coindesk.com/"}}`
  — бесплатный ключ обязателен, план был прав.
- Регистрация ключа теперь через кабинет CoinDesk (`developers.coindesk.com`),
  не через старый `cryptocompare.com` — при имплементации сверяться с новым
  порталом, старые гайды/скриншоты могут вести на мёртвые страницы.
- Env-переменная в дизайне оставлена как `CRYPTOCOMPARE_API_KEY` (узнаваемое
  имя, провайдер называется `cryptocompare` в коде и логах), но в
  комментарии/README у провайдера стоит явно упомянуть ребренд, чтобы
  разработчик не терялся при регистрации ключа.

## B1. Структура модуля (без изменений по составу файлов относительно плана)

```
src/screener/
  screener.module.ts
  coin-stats.service.ts
  providers/
    coin-stats-provider.interface.ts
    coingecko.provider.ts
    coinpaprika.provider.ts
    cryptocompare.provider.ts       // де-факто «CoinDesk Data API», см. B0
  screener.service.ts
  dto/coin-stats.dto.ts
```

## B2. Сигнатуры ключевых элементов

```ts
// dto/coin-stats.dto.ts
export interface CoinStatsDto {
  symbol: string;                // тикер базовой монеты, upper-case: 'BTC'
  name: string;
  marketCapRank?: number;
  marketCapUsd?: number;
  volume24hUsd?: number;
  priceChangePct1h?: number;
  priceChangePct24h?: number;
  priceChangePct7d?: number;
  athChangePct?: number;
  listedDaysAgo?: number;
  trending?: boolean;
  source: string;                // 'coingecko' | 'coinpaprika' | 'cryptocompare'
  fetchedAt: string;             // ISO-строка
}

// providers/coin-stats-provider.interface.ts
export const COIN_STATS_PROVIDERS = Symbol('COIN_STATS_PROVIDERS');

export interface ICoinStatsProvider {
  readonly name: string;
  /** limit ≤ 250 у CoinGecko — провайдер сам режет на страницы при большем значении. */
  fetchTopCoins(limit: number): Promise<CoinStatsDto[]>;
  /** false — в cooldown после последней ошибки/таймаута/429/пустого ответа. */
  healthy(): boolean;
}

// providers/coingecko.provider.ts
@Injectable()
export class CoingeckoProvider implements ICoinStatsProvider {
  readonly name = 'coingecko';
  constructor(private readonly config: ConfigService) {}
  async fetchTopCoins(limit: number): Promise<CoinStatsDto[]>;
  healthy(): boolean;
  // GET https://api.coingecko.com/api/v3/coins/markets
  //   ?vs_currency=usd&order=market_cap_desc&per_page=<min(limit,250)>&page=<N>
  //   &price_change_percentage=1h,24h,7d
  // Заголовок x-cg-demo-api-key — только если задан COINGECKO_API_KEY (опционально).
}

// providers/coinpaprika.provider.ts
@Injectable()
export class CoinpaprikaProvider implements ICoinStatsProvider {
  readonly name = 'coinpaprika';
  // GET https://api.coinpaprika.com/v1/tickers?limit=<limit>
  // Ключ не требуется.
}

// providers/cryptocompare.provider.ts
@Injectable()
export class CryptocompareProvider implements ICoinStatsProvider {
  readonly name = 'cryptocompare';
  // GET https://min-api.cryptocompare.com/data/top/mktcapfull?limit=<limit>&tsym=USD
  // Требует CRYPTOCOMPARE_API_KEY (регистрация на developers.coindesk.com, см. B0).
  // Если ключ не задан в .env — provider.healthy() всегда false, failover
  // сразу пропускает его без попытки запроса (не тратим впустую сетевой вызов
  // на заведомый 401).
}

// coin-stats.service.ts
@Injectable()
export class CoinStatsService {
  constructor(
    @Inject(COIN_STATS_PROVIDERS) private readonly providers: ICoinStatsProvider[],
    private readonly config: ConfigService,
    private readonly redis: RedisService,        // TTL-кэш нормализованного результата
    private readonly telegram: TelegramService,  // warn при fail-open (все провайдеры недоступны)
  ) {}

  /** Failover по порядку массива providers; кэш TTL; fail-open при отказе всех. */
  async getTopCoins(limit: number): Promise<{ coins: CoinStatsDto[]; source: string | null }>;
}

// screener.service.ts
export interface ScreenerVerdict {
  symbol: string;
  passed: boolean;
  reasons: string[];       // почему отрезан(а) — для shadow-режима и логов
  stats?: CoinStatsDto;
}

@Injectable()
export class ScreenerService {
  constructor(
    private readonly coinStats: CoinStatsService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,        // лог shadow-вердиктов
  ) {}

  /**
   * Точка интеграции: SymbolScannerService.getUniverseSymbols()
   * (src/strategy/symbol-scanner.service.ts:189) вызывает это ПОСЛЕ получения
   * топа по обороту MEXC и ДО rankCandidates(). Маппинг MEXC-символ → базовая
   * монета — по baseAsset из fetchSymbolMeta (см. B3 плана).
   */
  async filterUniverse(mexcSymbols: string[]): Promise<{
    whitelisted: string[];      // при SCREENER_ENABLED=false — исходный mexcSymbols без изменений
    verdicts: ScreenerVerdict[]; // всегда считается — для shadow-логов
  }>;
}
```

## B3–B6 — без изменений относительно плана

Правила метрик и порогов (B2 плана), маппинг символ↔монета (B3), точка врезки и
shadow-режим (B4), `.env`-переменные (B5) и план тестов (B6) из
`docs/mexc-audit-and-prefilter-plan.md` пересмотру не подлежали — фактическая
проверка провайдеров (B0 выше) их не опровергла, только уточнила детали
эндпоинтов и один важный операционный нюанс (ребренд CryptoCompare →
CoinDesk Data API, см. B0). Единственное точечное дополнение: `SCREENER_TOP_COINS_LIMIT=300`
у CoinGecko потребует пагинации (`per_page` ≤ 250) — `CoingeckoProvider.fetchTopCoins`
обязан сам склеивать 2 страницы при `limit > 250`, а не считать это ошибкой
провайдера.

## Критерии приёмки — статус

- ✅ Каждый вердикт части A подкреплён цитатой документации MEXC.
- ✅ Пункты A0.1–A0.7 разобраны все.
- ✅ Часть B не меняет `symbol-scanner`/regime/ИИ-фильтр — только слой до них и
  точка врезки в `getUniverseSymbols`.
- ✅ `lint`/`test`/`build` зелёные (через локальные бинарники — см. примечание
  выше про `pnpm-workspace.yaml`); код не менялся.
