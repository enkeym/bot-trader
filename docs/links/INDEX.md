# Карта скрытых связей — индекс

Связи, которые компилятор и тесты не ловят: «тронул X → обнови Y, потому что Z».
Открывай файл сущности, когда правка попала в её триггеры, и перед коммитом
(impact-проход, ~/harness/rules/core.md). Обзор механики — `docs/STRATEGY.md`,
сюда её не переносить. Формат и пороги — ~/harness/skills/shared/impact-map.md,
проверка ссылок: `node ~/.ai-hooks/bin/check-impact-map.mjs`.

| Сущность | Файл | Триггеры |
| --- | --- | --- |
| Конфигурация | `config.md` | `.env`, `.env.example`, `configuration.ts`, `env.validation.ts`, ключи `MOM_*`/`FUTURES_*`/`MEXC_FUTURES_*` |
| Хранилище | `storage.md` | новая таблица, `schema.ts`, `Makefile` (`clean-data`/`prepare-live`), `TradeExportService.buildBundle` |
| Аудит | `audit.md` | имя события, `audit.log(...)`, `WATCHED_ACTIONS`, читатели выгрузки и `/stats` |
| Предохранители | `protection.md` | гейты входов, пауза ребалансов, просадка, пик, TWR, `CapitalLedger`, `/bank`, `/withdraw`, `checkCircuitBreaker` |
| Crash-фильтр | `crash-filter.md` | `CrashFilterService`, `resolveEquityUsdt`, длина SMA, `strategyEquityDaily`, `updateShadowCurve`, теневая корзина, дневной тик, лейн-кривые (`laneIndexes`, `laneExposures`, `resizeToLaneExposure`) |
| Telegram | `telegram.md` | обработчик, меняющий состояние, любая клавиатура, диалог банка, `BankPrompt.intent`, `bankDialogEnablesTrading`, `handleBankAmount` |
| Parity с оракулом | `parity.md` | параметр стратегии (lookback, quantile, rebalanceDays, equityMaDays, gross), `momentum-core.ts`, parity-тесты, фикстуры и `PARITY_FIXTURES`, `diagnostics.rules.ts` |
| Транши | `tranches.md` | `botState.baskets`, `executeRebalance`, `buildFromBaskets`, `scheduleNextRebalance`, `resizeToEquity` |
| Данные | `data.md` | загрузка цен, `getTickers`/`getTicker`, пропуски, `null` в кривой, `getUnrealizedPnlUsdt` |
| Универсум и история | `universe.md` | источник истории, `MEXC_HISTORY_SYMBOL`, `historySourceTag`, кэш-файлы и фикстуры `backtest/fixtures/`, `UNIVERSE`/`MOM_UNIVERSE`, сверка форварда |
| Деплой | `deploy.md` | `Makefile` (`up`), job `deploy` в `.github/workflows/ci.yml`, ветка `main`, `/usr/local/bin/deploy-dispatch` на VPS |
| Исполнение | `execution.md` | сайзинг, нотионал, контракты, нейтральность лонг/шорт, минимальный депозит, `FUTURES_EXECUTION_MODE`, проверка PAPER/TESTNET/LIVE |
