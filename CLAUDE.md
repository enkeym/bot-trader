# CLAUDE.md — индекс скрытых связей

Полные правила — `docs/implicit-links.md` (формат «тронул X → обнови Y, потому
что Z»). Здесь только триггеры: **попала правка в строку ниже — открой
соответствующий HR целиком, до того как править**. Обзор механики —
`docs/STRATEGY.md`, оставшиеся работы до прода — `docs/PROD_LAUNCH_PLAN.md`,
реестр отклонённых стратегий — `docs/STRATEGY_ALTERNATIVES_EXPLORED.md`.

Статус: миграция спот → cross-sectional momentum (MEXC futures). Код мигрирован
2026-07-25, спот удалён. Живых денег нет: форвард (Фаза 5) не пройден, миграции
на живой БД не применялись. Подробности и инциденты — §0 в `docs/implicit-links.md`.

## Триггеры

| Трогаешь | Открой |
| --- | --- |
| `.env`, `.env.example`, `configuration.ts`, `env.validation.ts`, любой `MOM_*`/`FUTURES_*`/`MEXC_FUTURES_*` ключ | HR-1, HR-M5 |
| Новую таблицу, `schema.ts`, `Makefile` (`clean-data`/`prepare-live`), `TradeExportService.buildBundle` | HR-2 |
| Имя audit-события, `audit.log(...)`, `WATCHED_ACTIONS`, читателей выгрузки и `/stats` | HR-3 |
| Гейты входов, паузу ребалансов, закрытие позиций предохранителем | HR-4 |
| Telegram-обработчик, меняющий состояние (вкл/выкл, банк, блокировка), любую клавиатуру | HR-8 |
| Диалог банка, `BankPrompt.intent`, `bankDialogEnablesTrading`, `handleBankAmount` | HR-9 |
| Параметр стратегии (lookback, quantile, rebalanceDays, equityMaDays, gross, tranches), `momentum-core.ts`, parity-тесты, `diagnostics.rules.ts` | HR-M1 |
| `CrashFilterService`, `resolveEquityUsdt`, длину SMA, запись дневной эквити | HR-M2, HR-M6 |
| `strategyEquityDaily`, `updateShadowCurve`, теневую корзину, дневной тик | HR-M6, HR-M8 |
| Просадку, пик, TWR, `CapitalLedger`, `/bank`, `/withdraw`, `checkCircuitBreaker` | HR-M7 |
| Транши, `botState.baskets`, `executeRebalance`, `buildFromBaskets`, `scheduleNextRebalance`, `resizeToEquity` | HR-M9 |
| Загрузку цен, `getTickers`/`getTicker`, пропуски данных, `null` в кривой, `getUnrealizedPnlUsdt` | HR-M8 |
| `backtest/mexc-history.ts`, источник истории, кэш-файлы, состав `MOM_UNIVERSE` | HR-M10, HR-M3 |
| Сайзинг, нотионал, контракты, нейтральность лонг/шорт, минимальный депозит | HR-M3 |
| `FUTURES_EXECUTION_MODE`, проверку PAPER/TESTNET/LIVE где угодно | HR-M4 |

## Инварианты, которые нельзя нарушать даже мимоходом

- Выход и защита никогда не за гейтом входов: crash-фильтр и circuit breaker
  закрывают позиции даже при остановленных ребалансах (HR-4).
- Пропуск данных — это `null` и событие аудита, никогда не `0` (HR-M8).
- Просадка и пик считаются по `twrCurve()`, не по `MAX(equityUsdt)` (HR-M7).
- Ранг считается в одном месте — дневной тик; `executeRebalance` только читает
  буфер корзин (HR-M9).
- PAPER блокирует отправку ордеров только в `MexcFuturesService.submitOrder` и
  `setLeverage` — второй проверки режима не заводить (HR-M4).
- Конфиг с дефолтом проверяется и на пустой строке, не только на `undefined`:
  `process.env.X ?? default` пустую строку не заменяет (§0, инцидент 2026-07-25).
- Parity-тесты сверяют формулу на одинаковом ряде — они не видят, что на вход
  подали не тот ряд и не те символы (HR-M1, HR-M6, HR-M10).

## Как поддерживать

Новый скрытый рассинхрон → `HR-N`/`HR-MN` в `docs/implicit-links.md` тем же
форматом плюс строка-триггер в таблицу выше. Сюда не переносить ни механику, ни
обоснования: этот файл читается в каждом запросе, и каждая лишняя строка
оплачивается на каждом ходу.
