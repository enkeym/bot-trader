# План аудита торгового бота (MEXC Spot + DeepSeek)

Дата: 2026-07-14 · Статус: план утверждён, реализация — отдельной задачей
Режим: **боевой аккаунт MEXC, реальные деньги** → приоритет P0 у корректности ордеров и безопасности.

## Контекст

NestJS-бот спотовой торговли на MEXC с ИИ-фильтром входов (DeepSeek, fail-closed).
В логах (`log.json`) повторяются:

- `WARN lot_filter_failed` — «baseSizePrecision не найден или невалиден» для EVAAUSDT / LABUSDT / CASHCATUSDT, каждые ~12 минут;
- `deepseek_parse_failed` → `WARN tick_skip_ai / ai_unavailable_and_required` (вход корректно блокируется, но причина не устраняется и не алертится);
- разовый `WARN GET /api/v3/time: timeout of 10000ms exceeded`;
- все решения ИИ в выборке — SKIP (флаги 2, 4, 5, 6), при этом `MOMENTUM_ENTRY_ENABLED=true` — возможный конфликт строгости чеклиста и моментум-профиля;
- ИИ цитирует новости ноября 2025 при дате 14.07.2026 и мусорные источники (PDF-отчёты leaptx.com) — актуальность новостного фона под вопросом.

Ранее уже случалась ошибка округления при отправке ордеров — сверка ручек с документацией первостепенна.

## Решения, принятые с пользователем

| Вопрос | Решение |
| --- | --- |
| Хранить ли данные DeepSeek в БД | Да, retention **30 дней** с автоочисткой (cron) |
| Динамический процент TP/SL, регулируемый ИИ | **Нет.** Оставляем ATR-модель — цели уже динамические per-монета (`ATR_SL_MULT=1.0`, `ATR_TP1_MULT=1.5`, `ATR_TP2_MULT=3.5`), размер позиции — от эквити (`RISK_BASE_PERCENT=1%`, anti-martingale, `MAX_NOTIONAL_EQUITY_PERCENT=25%`). ИИ остаётся бинарным фильтром BUY/SKIP |
| «Есть ли у меня фиксированные проценты?» | Фиксированными остались только аварийные предохранители: `MAX_SL_PERCENT=3`, `MIN_NET_TP_PERCENT=0.5`, `MEXC_SPOT_ROUNDTRIP_MAX_POSITION_USDT=200`, `MIN_ORDER_NOTIONAL_USDT=10`. Это правильно — их не трогаем |
| Доп. данные в запрос к DeepSeek | Не раздувать: техконтекст (RSI/EMA/ATR/volume/score) уже передаётся; добавить только текущую дату/время и 24h-изменение. Поиск новостей остаётся на стороне DeepSeek |

## Подтверждённые находки (проверены по коду и документации)

1. **`getLotSizeFilter`** (`src/mexc/mexc-spot.service.ts:715`) отбрасывает символ, если `parseFloat(baseSizePrecision) <= 0`. По [документации MEXC exchangeInfo](https://www.mexc.com/api-docs/spot-v3/market-data-endpoints/exchange-information) поле — шаг лота вида `"0.000001"`; у части символов оно `"0"`/пустое → нужен fallback и блэклист-кэш, чтобы не спамить WARN каждые 12 минут.
2. **minNotional читается из `quoteAmountPrecision`**, но для MARKET-ордеров MEXC отдаёт отдельное поле **`quoteAmountPrecisionMarket`** — бот шлёт только MARKET. Использовать правильное поле.
3. **Округление в `placeMarketOrder`** (`src/mexc/mexc-spot.service.ts:253`): `toFixed(8)` для `quoteOrderQty`/`quantity` не согласовано с `quoteAssetPrecision` и шагом лота символа (у BTCUSDT для quoteOrderQty допустимо 0 знаков → риск `amount scale is invalid`; это класс той самой прошлой ошибки округления).
4. **`deepseek_parse_failed`**: по [документации DeepSeek JSON-mode](https://api-docs.deepseek.com/guides/json_mode/) `response_format: json_object` может вернуть пустой content; при `DEEPSEEK_MAX_TOKENS=8000` бюджет делится с thinking и веб-поиском — JSON обрезается. Ретраев в `toDecision`/`requestViaChat` (`src/ai/deepseek.service.ts`) нет. Fail-closed при этом работает корректно.
5. **Актуальность новостей**: в промпт не передаётся текущая дата и требование свежести — ИИ приносит новости 7-месячной давности и нерелевантные источники.
6. **`GET /api/v3/time` timeout**: `ensureServerTime` вызывается перед каждым ордером — проверить ретрай и кэширование смещения времени, иначе разовый таймаут срывает отправку ордера.

---

## Раздел 1 — Сверка ручек MEXC с документацией (P0)

Инвентаризация всех вызовов в `src/mexc/mexc-spot.service.ts`, сверка параметров и форматов ответов с <https://www.mexc.com/api-docs/spot-v3/> и <https://mexcdevelop.github.io/apidocs/spot_v3_en/>.

- [ ] `POST /api/v3/order` (MARKET): BUY через `quoteOrderQty`, SELL через `quantity` — сверить обязательные параметры, подпись HMAC-SHA256, `recvWindow` (`MEXC_RECV_WINDOW_MS=5000`), `newClientOrderId`/идемпотентность повторной отправки.
- [ ] Округление сумм: `quoteOrderQty` → по `quoteAssetPrecision` символа (не `toFixed(8)`); `quantity` → вниз к шагу лота `baseSizePrecision` (флор, не раунд — иначе `Oversold`).
- [ ] `GET /api/v3/exchangeInfo`:
  - [ ] fallback при `baseSizePrecision="0"`/отсутствии (кандидаты: `baseAssetPrecision`, минимальный шаг 1);
  - [ ] minNotional из `quoteAmountPrecisionMarket` (MARKET), а не `quoteAmountPrecision` (LIMIT);
  - [ ] блэклист-кэш символов с невалидными фильтрами (TTL), лог один раз, дальше debug;
  - [ ] runtime-валидация формата ответа (сейчас только `as`-касты).
- [ ] `getOrderFill` (`:444`) / `myTrades`: корректность расчёта средней цены входа и комиссии из fills; частичные исполнения; комиссия в базовой валюте при BUY (уменьшает реально купленное количество — влияет на последующий SELL).
- [ ] Обработка ошибок MEXC: карта кодов (`700002` подпись, `30004` баланс, `429/418` rate limit + `Retry-After`, `amount scale is invalid`, `Oversold`) → различать retryable/фатальные.
- [ ] `GET /api/v3/time`: ретрай (1–2 попытки с бэкоффом), кэш offset между тиками — не блокировать ордер из-за разового таймаута.
- [ ] `klines`, `ticker/24hr`, `account`: таймауты, `noteRateLimit`/`rateLimitGuard`, поведение при HTTP 5xx.
- [ ] Чек-лист «живых» источников статистики: каждый источник данных regime-фильтра отвечает и формат соответствует ожидаемому; при невалидных данных тик пропускается ДО запроса к ИИ.

## Раздел 2 — Конвейер тика: «статистика → ИИ → ордер» (P0)

Файлы: `src/autotrade/auto-trade.service.ts` (`runTick:304`), `src/order/simulation.service.ts` (`runPairSimulation:153`), `src/strategy/regime.service.ts` (`evaluateBuySetup:102`).

- [ ] Подтвердить порядок: сканер → лот-фильтр → regime-фильтр (score ≥ `STRATEGY_MIN_SCORE=55`) → ИИ → ордер. ИИ вызывается ТОЛЬКО после прохождения статистики (в логах порядок выглядит верным — зафиксировать тестом).
- [ ] Убедиться, что при stale-данных (`MAX_KLINE_AGE_MINUTES`), невалидном лот-фильтре или пустых klines запрос к ИИ не делается (экономия и корректность).
- [ ] Краевой кейс «DeepSeek недоступен»: вход блокируется (`DEEPSEEK_REQUIRED=true` — работает), сопровождение открытой позиции (SL/TP/трейлинг) продолжается; **добавить Telegram-алерт с причиной** (`deepseek_parse_failed` / `rate_limited` / timeout) и счётчик подряд идущих отказов.
- [ ] Кэш ИИ (`DEEPSEEK_CACHE_MS=300000`): ключ включает символ и сетап (нет коллизий между монетами); кэш не отдаёт устаревшее решение на новый сетап.
- [ ] `inFlight`-защита тика, cooldown'ы сканера (`SCANNER_SEARCH_COOLDOWN_MS`, re-entry/loss cooldown) — соответствие логике из логов.
- [ ] Двойное логирование решения ИИ (одно событие пишется дважды — строки SKIP дублируются) — убрать дубль.

## Раздел 3 — DeepSeek: надёжность, промпт, данные (P1)

Файл: `src/ai/deepseek.service.ts`.

- [ ] Ретрай (1–2 попытки с бэкоффом) при пустом content и обрыве JSON — известная особенность JSON-mode.
- [ ] Поднять `DEEPSEEK_MAX_TOKENS` (бюджет делят thinking + web search + ответ; 8000 — на грани), замерить фактический usage из ответов.
- [ ] Строгая схема-валидация ответа: `action ∈ {BUY, SKIP}`, `confidence ∈ [0,100]`, `flags` — массив чисел; лог сырого ответа (обрезанного) при фейле парсинга для диагностики.
- [ ] Промпт: передавать текущую дату/время и требовать новости за последние 24–48 ч с явной отбраковкой старых; отбраковка нерелевантных источников (инвесторские PDF и т.п.).
- [ ] Калибровка чеклиста под краткосрочный спот: RSI>65 сейчас даёт постоянный SKIP при включённом `MOMENTUM_ENTRY_ENABLED=true` — для моментум-сетапов смягчить флаги перекупленности/«вход не на откате», оставив жёсткими новостные и риск-флаги. Критерий: доля BUY-решений > 0 на исторических пройденных сетапах без роста доли убыточных входов.
- [ ] Входные данные не раздувать: добавить только дату и 24h-изменение цены к уже передаваемому техконтексту.
- [ ] Проверить оба транспорта (`requestViaChat` / `requestViaAnthropic`) на одинаковую семантику fail-closed и `web_search_unsupported`.

## Раздел 4 — Хранение решений ИИ в БД (P2)

- [ ] Drizzle-таблица `AiDecision`: `symbol`, `action`, `confidence`, `reason`, `flags`, `news`, `sources`, `latencyMs`, `model`, usage-токены, `createdAt`, ссылка на `OrderIntent`/сделку (если вход состоялся).
- [ ] Cron-очистка записей старше **30 дней** (`@nestjs/schedule` уже в проекте) + индекс по `createdAt`.
- [ ] Отчёт пост-анализа: SKIP/BUY vs фактический исход сделки — оценка качества фильтра и калибровки `DEEPSEEK_MIN_CONFIDENCE=60`.

## Раздел 5 — Безопасность (P0, реальные деньги)

- [ ] Ключи MEXC: только права Spot Trade (**без withdraw**), IP-whitelist на боевом сервере; ротация при подозрении.
- [ ] Секреты не попадают в логи/Telegram/БД (проверить логирование axios-ошибок — в URL подписанного запроса присутствует signature/query; маскировать).
- [ ] Telegram: проверка `ADMIN_TELEGRAM_IDS` на каждом управляющем действии (старт/стоп, банк), а не только на командах.
- [ ] Prompt-injection: в `SYSTEM_PROMPT` защита уже есть; дополнительно гарантировать, что `news`/`sources` из ответа ИИ используются только как текст (не попадают в команды/URL-переходы), и экранируются перед отправкой в Telegram.
- [ ] `pnpm audit` + lockfile-фиксация; Docker-образ без секретов (`.env` только через runtime), `.env` вне git (сейчас ок).
- [ ] Runtime-предохранители покрыть тестами: `DAILY_MAX_LOSS_PERCENT=5`, `AUTO_TRADE_MAX_EQUITY_DRAWDOWN_PERCENT=15`, `MEXC_SPOT_ROUNDTRIP_EMERGENCY_DRAWDOWN_PERCENT=3`, balance-divergence guard (`MEXC_SPOT_BALANCE_DIVERGENCE_MAX_PCT=3`), loss-streak cooldown.
- [ ] Fail-safe при рестарте: восстановление открытой позиции и `unreconciled`-ордеров из БД (контекст в `SpotLivePayload.unreconciled` — проверить сценарий «ордер отправлен, ответ не получен, процесс упал»).

## Раздел 6 — Оптимизация и узкие места (P2)

- [ ] Кэш `exchangeInfo` (TTL ~1ч): не дёргать по каждому символу каждый тик; сканер при `SCANNER_MAX_SYMBOLS_PER_SCAN=20` — оценить бюджет HTTP-запросов за тик и суммарный rate-limit.
- [ ] Параллелить независимые запросы (klines разных таймфреймов, ticker) через `Promise.all` с общим таймаутом.
- [ ] Уровни логирования: повторяющийся `lot_filter_failed` → однократный WARN + далее debug; метрика частоты ошибок по типам.
- [ ] Ревизия таймаутов: 10s time / 15s exchangeInfo / 30s order / 90s DeepSeek против `AUTO_TRADE_INTERVAL_MS=180000` — суммарный worst-case тика не должен превышать интервал (защита `inFlight` есть, но тики не должны систематически пропускаться).

## Раздел 7 — Верификация

- [ ] Юнит-тесты: округление количеств/сумм по precision символа (включая `baseSizePrecision="0"`, `quoteAssetPrecision=0`); парсер DeepSeek (валидный / пустой / обрезанный JSON / лишний текст вокруг JSON); порядок пайплайна (ИИ не вызывается при stale-данных и непройденном score).
- [ ] Интеграционно (read-only, без ордеров): живой `GET /api/v3/exchangeInfo` для EVAAUSDT / LABUSDT / CASHCATUSDT — воспроизвести `lot_filter_failed`, подтвердить fallback.
- [ ] Наблюдение по `log.json` после правок: исчезновение повторяющихся WARN (`lot_filter_failed`, `deepseek_parse_failed`), появление BUY-решений ИИ на проходных сетапах.
- [ ] Прогон `pnpm test`, `pnpm lint`, сборка.

## Приоритеты выполнения

| Приоритет | Разделы | Почему |
| --- | --- | --- |
| P0 | 1, 2, 5 | Корректность ордеров и защита средств на боевом аккаунте |
| P1 | 3 | Устранение `deepseek_parse_failed`, актуальность новостей, калибровка строгости |
| P2 | 4, 6 | Хранение ИИ-данных, оптимизация запросов и логов |

## Источники

- MEXC exchangeInfo: <https://www.mexc.com/api-docs/spot-v3/market-data-endpoints/exchange-information>
- MEXC Spot API v3 (полный справочник): <https://mexcdevelop.github.io/apidocs/spot_v3_en/>
- DeepSeek JSON Output: <https://api-docs.deepseek.com/guides/json_mode/>
- DeepSeek Create Chat Completion: <https://api-docs.deepseek.com/api/create-chat-completion/>
