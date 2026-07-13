# Trader — Spot-бот на Binance (ATR + DeepSeek)

Node.js + NestJS + TypeScript. Торгует **Spot SOL/USDT** по стратегии «**откат в тренде**»
(pullback-to-trend) со скоринговой моделью входа, ATR-нормализованными SL/TP, частичной
фиксацией прибыли (TP1 50% + TP2 остаток с трейлингом) и AI-проверкой через DeepSeek-V4.
Постгрес для учёта, опциональный Redis для антиспама Telegram.

> При заданных `BINANCE_API_KEY` / `BINANCE_API_SECRET` бот шлёт **реальные** MARKET-ордера.
> На [testnet.binance.vision](https://testnet.binance.vision) — безопасное окружение без реальных средств.
> В сообщениях testnet-сделки помечены тегом `⚠️ TESTNET`.

---

## Стратегия

1. **Контекст по 4h** — [src/strategy/regime.service.ts](src/strategy/regime.service.ts):
   жёсткое вето на даунтренд. Лонг разрешён только когда `close 4h > EMA50(4h)` И
   `EMA50(4h)` не падает (наклон ≥ 0). Иначе — `tick_skip_regime: downtrend_4h`.
2. **Триггер по 1h — откат к EMA20**. В рамках 4h-аптренда ищем завершённый откат:
   цена касалась зоны EMA20(1h), RSI(14) в районе 38–52 и разворачивается вверх,
   либо последняя 1h-свеча бычья и close вернулся выше EMA20.
3. **Скоринг 0–100** вместо «всё или ничего». Факторы (с весами): согласование 4h
   (`EMA20 > EMA50`), крутизна наклона `EMA50(4h)`, ADX(1h), качество отката,
   разворот RSI, объём, `mark > EMA200(1h)`, запас до swing low 4h. Вход требует
   `score ≥ STRATEGY_MIN_SCORE`. Все веса видны в `AuditLog.scoreBreakdown`.
4. **ATR-уровни + частичная фиксация**. SL = `entry − ATR_SL_MULT × ATR`. Две цели:
   `TP1 = entry + ATR_TP1_MULT × ATR` (продаём `TP1_SELL_FRACTION` позиции, SL
   переезжает в безубыток) и `TP2 = entry + ATR_TP2_MULT × ATR` (закрытие остатка).
   Эффективный TP не ниже `2 × SPOT_TAKER_FEE_PERCENT + MIN_NET_TP_PERCENT` —
   чистая прибыль после комиссий гарантированно положительна.
5. **Трейлинг** — после профита `ATR_TRAIL_ACTIVATION_MULT × ATR` трейл подтягивается.
   До TP1 дистанция = начальный SL; после TP1 ужимается до `0.6 × initialSlDist`,
   чтобы фиксировать прибыль раннера.
6. **Сайзинг по риску (anti-martingale)** — `notional ≈ (equity × risk%) / SL%`, где
   `risk%` хранится в `BotState.currentRiskPercent` и адаптируется после каждой
   закрытой сделки: прибыль → `× RISK_WIN_MULT` (до `RISK_MAX_PERCENT`), убыток →
   `× RISK_LOSS_MULT` (до `RISK_MIN_PERCENT`). Стартовое значение — `RISK_BASE_PERCENT`.
   Потолок сделки — доля эквити `MAX_NOTIONAL_EQUITY_PERCENT`, поэтому объём растёт
   вместе с банком. `MAX_NOTIONAL_USDT` и `BINANCE_SPOT_MAX_QUOTE_USDT` — аварийные
   абсолютные лимиты, `0` = выключены. Если ATR-стоп шире `MAX_SL_PERCENT` — skip `wide_stop`.
7. **AI-подтверждение (DeepSeek-V4)** — если `DEEPSEEK_ENABLED=true` и `DEEPSEEK_API_KEY` задан,
   после зелёной технички идёт запрос к DeepSeek со структурированным промптом
   и чеклистом риск-флагов (падающий нож, истощение тренда, контртренд 4h,
   перекупленность, слабая структура, новостной риск). При `DEEPSEEK_WEB_SEARCH=true`
   модель сначала ищет в интернете новости последних 24 часов по монете и рынку
   (серверный инструмент DeepSeek, работает через Anthropic-совместимый эндпоинт;
   если аккаунт его не отдаёт — сервис молча продолжает без поиска). Ответ `SKIP` или
   `confidence < DEEPSEEK_MIN_CONFIDENCE` — вход пропускается. Сбой/таймаут/квота →
   **fail-open** (торгует техника), либо **fail-closed** при `DEEPSEEK_REQUIRED=true`.
   Каждое решение пишется в `AuditLog` (`action='ai_decision'`) — по нему `/stats`
   показывает, какая доля входов реально прошла через ИИ.

### Защиты
- Дневной стоп `DAILY_MAX_LOSS_USDT`.
- Пауза на `LOSS_STREAK_COOLDOWN_MS` после `MAX_CONSECUTIVE_LOSS_SELLS` убытков подряд.
- Аварийный выход `BINANCE_SPOT_ROUNDTRIP_EMERGENCY_DRAWDOWN_PERCENT` от пика.
- Расписание `TRADING_WINDOW_MSK` / `TRADING_DAYS_MSK` (или UTC-варианты).
- Circuit breaker по эквити vs вложенный капитал (журнал банка; fallback — `STATS_EQUITY_BASELINE_USDT`).
- Liquidity guard: не заходим крупнее 5% от среднего 1h объёма.
- `inFlight` guard: тик не перекрывается сам с собой.

**Важно:** любая из этих защит блокирует только **новые входы**. Открытая позиция
сопровождается всегда — SL, TP и трейлинг работают 24/7, в том числе ночью и на паузе.
О каждом переходе состояния (`ON` → пауза → `OFF`) бот присылает причину
в `TELEGRAM_ALERT_CHAT_ID`, а клавиатура в Telegram показывает реальное состояние:
`▶️ Включить` / `⏹ Выключить` / `▶️ Возобновить` (снять паузу после серии убытков).

---

## Запуск

```bash
cp .env.example .env   # заполните секреты
docker compose up -d postgres redis
npm install
npm run start:prod
```

Или всё в Docker:

```bash
docker compose up -d --build
```

---

## Основные переменные (.env)

| Переменная | По умолчанию | Описание |
|---|---|---|
| `BINANCE_SPOT_BASE_URL` | `https://api.binance.com` | Testnet: `https://testnet.binance.vision` |
| `BINANCE_SPOT_SYMBOL` | `SOLUSDT` | Пара Spot |
| `BINANCE_SPOT_MAX_QUOTE_USDT` | `0` | Аварийный абсолютный потолок notional на один BUY. `0` = выкл (размер задаёт доля эквити) |
| `MAX_NOTIONAL_USDT` | `0` | Аварийный абсолютный верхний лимит сделки. `0` = выкл |
| `MAX_NOTIONAL_EQUITY_PERCENT` | `25` | **Основной** потолок сделки как доля эквити (%) — растёт вместе с банком |
| `RISK_BASE_PERCENT` | `1` | Стартовый риск на сделку, % эквити (fallback — `RISK_PER_TRADE_PERCENT`) |
| `RISK_MIN_PERCENT` | `0.5` | Пол риска после убытков |
| `RISK_MAX_PERCENT` | `2` | Потолок риска после серии прибылей |
| `RISK_WIN_MULT` | `1.25` | Множитель риска после прибыльной сделки |
| `RISK_LOSS_MULT` | `0.5` | Множитель риска после убыточной сделки |
| `RISK_PER_TRADE_PERCENT` | `1.5` | Legacy: используется как база, если не задан `RISK_BASE_PERCENT` |
| `SPOT_TAKER_FEE_PERCENT` | `0.1` | Комиссия Binance Spot на одну сторону |
| `MIN_NET_TP_PERCENT` | `0.3` | Минимальная чистая прибыль TP сверх 2×комиссии |
| `STRATEGY_MIN_SCORE` | `55` | Минимальный скор для входа (0..~100) |
| `ATR_PERIOD` | `14` | Период ATR |
| `ATR_SL_MULT` | `1.0` | Множитель SL от ATR |
| `ATR_TP1_MULT` / `ATR_TP2_MULT` | `1.0` / `2.5` | Ближняя/дальняя цели от ATR |
| `TP1_SELL_FRACTION` | `0.5` | Доля позиции, закрываемая на TP1 |
| `ATR_TRAIL_ACTIVATION_MULT` | `0.7` | Активация трейлинга в долях ATR |
| `MAX_SL_PERCENT` | `3.0` | Потолок ширины ATR-стопа (%); шире = skip |
| `ADX_MIN` | `14` | Нижний floor ADX (только sanity-check; реальный отбор — скоринг) |
| `EMA_FAST` / `EMA_SLOW` / `EMA_LONG` | `20`/`50`/`200` | Периоды EMA (1h) |
| `EMA50_4H_SLOPE_LOOKBACK` | `6` | Свечей 4h для оценки наклона EMA50(4h) |
| `PULLBACK_EMA_BUFFER_PCT` | `0.25` | Буфер «зоны касания» EMA20(1h) при определении отката |
| `RSI_ENTRY_MIN` / `RSI_ENTRY_MAX` | `40` / `65` | Границы зон скоринга RSI |
| `SWING_LOOKBACK_4H` | `12` | Свечей 4h для swing low |
| `DEEPSEEK_ENABLED` | `true` | Включает AI-фильтр DeepSeek |
| `DEEPSEEK_API_KEY` | — | Ключ из [platform.deepseek.com](https://platform.deepseek.com) (списывается с баланса) |
| `DEEPSEEK_MODEL` | `deepseek-v4-pro` | Модель: `deepseek-v4-pro` (точнее) или `deepseek-v4-flash` (дешевле) |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | База API |
| `DEEPSEEK_WEB_SEARCH` | `true` | Серверный веб-поиск новостей перед входом |
| `DEEPSEEK_WEB_SEARCH_MAX_USES` | `3` | Потолок поисковых запросов на одно решение |
| `DEEPSEEK_REQUIRED` | `false` | `true` = без ответа ИИ входы запрещены (fail-closed) |
| `DEEPSEEK_TEMPERATURE` | `0.2` | Низкая — решение должно быть воспроизводимым |
| `DEEPSEEK_MAX_TOKENS` | `1200` | Запас на рассуждение + JSON |
| `DEEPSEEK_TIMEOUT_MS` | `45000` | Таймаут (thinking + поиск дольше обычного чата) |
| `DEEPSEEK_MIN_CONFIDENCE` | `60` | Нижний порог уверенности AI |
| `AI_MIN_CONFIDENCE_AFTER_LOSS` | `75` | Строгий порог уверенности AI для входа сразу после убыточного закрытия |
| `DEEPSEEK_CACHE_MS` | `300000` | TTL кэша решений (5 мин) |
| `MAX_CONSECUTIVE_LOSS_SELLS` | `5` | N убытков подряд → пауза |
| `LOSS_STREAK_COOLDOWN_MS` | `1800000` | Пауза 30 мин по умолчанию |
| `SCANNER_SYMBOL_LOSS_COOLDOWN_MS` | `3600000` | Бан символа на 1 час после убыточного закрытия по нему |
| `SCANNER_SYMBOL_REENTRY_COOLDOWN_MS` | `900000` | Бан только что закрытого символа независимо от исхода (15 мин) — без него сканер почти всегда переоткрывает ту же валюту сразу после закрытия |
| `DAILY_MAX_LOSS_USDT` | `50` | Дневной стоп |
| `AUTO_TRADE_INTERVAL_MS` | `180000` | Тик автоторговли |
| `TRADING_WINDOW_MSK` | пусто | Окно входов по МСК, напр. `09:00-23:00`. Приоритетнее UTC-варианта. Вне окна новых входов нет, позиция сопровождается |
| `TRADING_DAYS_MSK` | пусто | Дни недели по МСК: `1-5` или пусто |
| `TRADING_WINDOW_UTC` | пусто | `08:00-21:00` или пусто (если МСК не задан) |
| `TRADING_DAYS_UTC` | пусто | `1-5` или пусто (если МСК не задан) |
| `CAPITAL_DIFF_TOLERANCE_PCT` | `1` | Допуск (% от ожидаемого банка), в пределах которого расхождение — результат торговли, а не пополнение/вывод |
| `CAPITAL_MIN_TOLERANCE_USDT` | `1` | Нижняя граница того же допуска в USDT |
| `CAPITAL_PROMPT_TTL_MS` | `600000` | Сколько бот ждёт сумму банка после нажатия «▶️» |
| `STATS_EQUITY_BASELINE_USDT` | — | Legacy-база для % прибыли: работает, только пока банк не введён |

Полный список — в [.env.example](.env.example).

---

## Telegram

- `/start`, `/menu` — меню.
- `/stats` — компактный баланс, прибыль день/неделя/30д с %, текущая позиция, WR и пункт **«🤖 ИИ»**:
  живой ping DeepSeek (кэш 60 с), модель, включён ли веб-поиск, режим fail-open/fail-closed
  и сколько решений за 24 ч реально приняла модель (`consulted`) против сбоев — так видно,
  идёт ли торговля через ИИ прямо сейчас, а не только «настроен ли ключ».
- `/history` — последние сделки по одной строке.
- `/market SYMBOL` — статистика свечей 1h за 24h/7d/30d.
- `/autotrade on|off|status` — управление автоторговлей (админ).
- `/bank` — банк: первая запись, пополнения, выводы, вложенный капитал и прибыль от него.
- `/cancel` — отменить начатый ввод банка.
- Кнопки: `📊 Статистика`, `📜 История`, `📦 Выгрузка JSON`, `▶️ / ⏹`.

### Банк и точность статистики

Каждый **ручной** запуск (кнопка `▶️` или `/autotrade on`) начинается с ввода текущего
банка в USDT. Пока сумма не введена, автоторговля не включается: без актуальной точки
отсчёта статистика врёт. Записи копятся в таблице `CapitalLedger`, первая из них —
`initial` — и есть «самая первая запись банка».

Прибыль считается как **эквити всего Spot-счёта − чистый вложенный капитал**
(`initial + пополнения − выводы`), а не как «эквити − первая запись». Поэтому
пополнение счёта не превращается в фиктивную прибыль, а вывод — в фиктивный убыток.

Как бот отличает довнесённые деньги от заработанных: он знает **ожидаемый банк** =
вложено + результат торговли (закрытые сделки + открытая позиция). Если введённая сумма
заметно больше ожидаемой — разницу предлагается записать как пополнение, если меньше —
как вывод. Расхождение в пределах `CAPITAL_DIFF_TOLERANCE_PCT` списывается на комиссии и
проскальзывание и капитал не двигает. Тип операции всегда подтверждает пользователь.

Пример: банк 100 USDT, бот заработал 10 (+10%). Пополнили счёт на 50 и на старте ввели
160 — бот запишет `deposit +50`, вложенный капитал станет 150, а прибыль останется
+10 USDT (+6.7%), а не +60.

Уведомления минималистичные:
```
🟢 Купил 0.226 SOL @ 88.37 (−19.97$)
🎯 Продал 0.226 SOL @ 89.25 +0.25$ / +1.26%
🛑 Продал 0.226 SOL @ 87.65 −0.16$ / −0.81%
📉 Продал 0.226 SOL @ 88.90 +0.12$ / +0.60%   (трейл)
⚠️ Продал 0.226 SOL @ 85.10 −0.66$ / −3.30%   (авария)
⏸️ Пауза 30м · 5 убытков подряд
```

---

## Получение ключей

- **Telegram**: [@BotFather](https://t.me/BotFather), `/newbot`.
- **Binance Spot**: `binance.com → API Management`. Для тестнета —
  [testnet.binance.vision](https://testnet.binance.vision) (логин через GitHub),
  разрешите **только** Spot Trading без вывода.
- **DeepSeek**: [platform.deepseek.com](https://platform.deepseek.com) → `API keys`. Пополните баланс,
  создайте ключ `sk-...` → `DEEPSEEK_API_KEY`. Тарифы: `deepseek-v4-flash` $0.14/$0.28 за 1M токенов,
  `deepseek-v4-pro` $0.435/$0.87 ([docs](https://api-docs.deepseek.com/quick_start/pricing/)).

---

## Команды для разработки

```bash
npm run lint                # eslint --fix
npm test                    # jest
npm run build               # компиляция в dist/
npm run start:prod          # запуск из dist/
npm run drizzle:generate    # сгенерировать новую миграцию после изменения схемы
npm run drizzle:migrate     # применить миграции
```

---

## Почему не покупается прямо сейчас

Стратегия pullback-to-trend требует **аптренд на 4h** (close > EMA50(4h) И наклон ≥ 0)
и **завершённый откат на 1h** (касание EMA20 + разворот). Если ничего не происходит:

- `tick_skip_regime: downtrend_4h` → 4h-тренд сломан, лонг запрещён (вето);
- `tick_skip_regime: low_score` → 4h-аптренд есть, но скор ниже `STRATEGY_MIN_SCORE`.
  В `AuditLog.scoreBreakdown` видно, какой фактор не добрал баллов;
- `tick_skip_regime: wide_stop` → ATR-стоп шире `MAX_SL_PERCENT` — сайзинг по риску
  сломан, ждём более узкой волатильности;
- `tick_skip_ai` → техничка зелёная, но AI-фильтр сказал SKIP или confidence низкий.

Каждый skip пишется в `AuditLog` с полной диагностикой (EMA, RSI, ADX, ATR%, score,
scoreBreakdown, pullbackDepthAtr). Это видимый «термометр» близости к входу — если
суммарный скор регулярно болтается у 50–54, можно временно понизить порог через
`STRATEGY_MIN_SCORE`.

---

## Лицензия

UNLICENSED / личное использование. Торговля криптовалютой сопряжена с риском потери средств.
