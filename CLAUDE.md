# CLAUDE.md — карта связей для ИИ (не для человека)

Назначение файла: перечислить **скрытые межфайловые зависимости**, где правка в
одном месте требует синхронной правки в другом, иначе возникает молчаливый баг.
Формат — «тронул X → обнови Y, потому что Z». Это НЕ обзор архитектуры (для этого
`docs/trading-cycle.md`), а чек-лист рассинхронов. Дополнять по мере того, как
трогаем новые области. Покрытие сейчас: зоны высокого риска.

Общие рамки поведения бота живут в `docs/trading-cycle.md` (полный цикл сделки) и
`docs/STRATEGY_*.md` (аудиты/планы). Память проекта — в
`~/.claude/projects/-home-enkeym-main-trader/memory/`.

---

## HR-1. Новая env-переменная → четыре места, не одно

Переменная окружения существует для кода **только** после регистрации в
`src/config/configuration.ts` — там `process.env.FOO` мапится на config-ключ
(`namespace.key`), который код читает через `this.config.get('namespace.key')`
либо `cfgNum`/`cfgBool`. Просто добавить строку в `.env` недостаточно — без
маппинга значение не читается никогда, берётся дефолт.

Тронул env-переменную → синхронизируй все релевантные:

1. `src/config/configuration.ts` — маппинг `process.env.FOO ?? '<default>'` →
   `namespace.key`. **Обязательно.** Без него переменная мертва.
2. `.env` — голое `FOO=value`, без комментариев (правило проекта, см. память
   `trader-env-no-comments`).
3. `.env.example` — `FOO=value` **с** поясняющим комментарием сверху. Комментарии
   живут только здесь.
4. `src/config/env.validation.ts` (`validateEnv`) — если у переменной есть
   инвариант или cross-field-связь (напр. `ATR_TP1_MULT < ATR_TP2_MULT`,
   `minConfidenceAfterLoss ≥ minConfidence`, диапазон 0..100). Тесты инвариантов —
   `src/config/env.validation.spec.ts`.

Дефолт в `configuration.ts` — источник истины при пустом `.env`; держи его равным
значению в `.env.example`, иначе «выключено по умолчанию» разъезжается с примером.
Соглашение проекта: `0 = гейт/лимит выключен` для большинства числовых порогов.

## HR-2. Вайп БД в Makefile — ЗАХАРДКОЖЕННЫЙ список таблиц

`make clean-data` и `make prepare-live` (`Makefile`) делают
`TRUNCATE ... RESTART IDENTITY CASCADE` по **явному списку таблиц**, а не по всем.
Сейчас список: `OrderIntent, CapitalLedger, AuditLog, TelegramUser, BotState,
SpotPosition`.

Добавил новую drizzle-миграцию (`drizzle/migrations/NNNN_*.sql`) с таблицей, где
живёт **состояние бота/сделок/банка** → добавь её в этот `TRUNCATE`. Иначе вайп
перед go-live оставит призрачные данные, и бот стартует с рассинхроном
(прецедент: `SpotPosition`, миграция `0009` — позиция переехала из колонок
`BotState` в отдельную таблицу; без неё вайп оставлял нулевой банк + висящую
позицию). Комментарий в `Makefile` над `clean-data` это фиксирует — обнови и его.

Связанное зеркало: `TradeExportService.buildBundle` (`src/order/trade-export.service.ts`)
читает из того же набора таблиц (`orderIntent, aiDecision, auditLog, capitalLedger,
botState, spotPosition`). Новая stateful-таблица, которую важно видеть в выгрузке,
→ добавь и в `buildBundle`. Списки «что вайпать» и «что экспортировать» должны
совпадать по смыслу (state бота), расходятся только осознанно.

## HR-3. Имя audit-события — это ключ, по которому его читают

`this.audit.log(level, action, meta)` (`src/audit/audit.service.ts`): строка
`action` — тип события; в консоль печатается `{ action, ...meta }`, в БД
пишется в `auditLog.action`. По этой строке события фильтруются в выгрузке и в
`/stats`.

Два правила:

1. **Не клади в `meta` поле с именем `action`** — спред `...meta` идёт после
   `action` и перезаписывает тип события в консольном логе (реальный баг: решение
   ИИ `action:'BUY'` затирало `action:'ai_decision'`, чинилось переименованием в
   `aiAction`). Для «решения/под-действия» используй другое имя поля.
2. Переименовал строку события → проверь читателей: `TradeExportService`,
   `/stats`-агрегация, любой парсер выгрузки, `docs/trading-cycle.md` (там имена
   событий упоминаются в тексте). Имена событий — публичный контракт логов.

## HR-4. Единая точка гейта входов; выходы НИКОГДА не за этим гейтом

`AutoTradeService.evaluateEntryGate` (`src/autotrade/auto-trade.service.ts`) — ЕДИНСТВЕННОЕ
место, решающее `allowEntries`. Новое условие блокировки **новых входов** (медвежий
режим, лимит, пауза) добавляется сюда, а не россыпью по коду. Текущие блокировки:
kill-switch (`blockedReason`), `loss_streak`, `outside_trading_window`,
`bank_not_initialized`, `daily_limit`, `equity_drawdown`/`equity_check_failed`
(circuit breaker), `btc_regime` (K4).

Критично: `SimulationService.runPairSimulation` вызывает `manageOpenPositions`
(сопровождение: SL/emergency/trailing/TP) **до** проверки `allowEntries` и
безусловно. Ранний `return` по `!allowEntries` стоит ПОСЛЕ сопровождения. Значит:

- **никогда не гейти выход за `allowEntries`** — открытая позиция должна вести себя
  и продаваться даже во время любой паузы входов;
- новый предохранитель, который должен и закрывать позиции, ставится в
  `manageOpenPosition`, а не в `evaluateEntryGate`.

Fail-политика асимметрична намеренно: equity-гейт fail-**closed** (3 сбоя API →
блок входов, сохранность капитала), BTC-гейт fail-**open** (сбой котировок BTC не
блокирует — это внешний сигнал, не деньги). Обе задокументированы в
`docs/trading-cycle.md §7`.

## HR-5. Утечки платных ИИ-вызовов — где они гейтятся

ИИ (DeepSeek) платный и медленный; он вызывается только за гейтами. Тронул порядок
проверок — убедись, что ИИ по-прежнему последний:

- **Вход** (`tryOpenPosition`, `simulation.service.ts`): `ai.confirmEntry`
  вызывается ПОСЛЕ regime-проверки, баланса, сайзинга, ликвидности, minNotional и
  только при `allowEntries=true` (иначе `runPairSimulation` вышел раньше). Не
  поднимай вызов ИИ выше механических фильтров.
- **Выход** (`evaluateTimeAndRotationExit` → `gateTimeStopWithAi` /
  `evaluatePeriodicAiExitReview`): каждый вызов `ai.confirmExit` гейтится флагом
  (`AI_EXIT_ENABLED`, `AI_TIME_STOP_EXTENSION_ENABLED`) ДО обращения к модели.
  Периодический review — только на полном тике (`isFullTick`), не на 45с-быстром.
  Оба флага сейчас `false` — эти пути мертвы; включая их, проверяй, что гейт
  остаётся перед вызовом модели.
- Fail-closed входа: `!aiDecision.consulted && ai.isRequired()` → SKIP. Порог
  уверенности плавающий: `minConfidenceAfterLoss` (75) после убыточной сделки,
  иначе `minConfidence` (60). Меняешь пороги — правь `env.validation` (HR-1.4).

## HR-6. Дублированный union ExitKind — два файла синхронно

Причина выхода описана ДВУМЯ раздельными литеральными union-типами:

- `SpotExitKind` — `src/order/simulation.service.ts` (внутренний, есть лишний
  `slippage_exit`);
- `ExitKind` — `src/order/telegram-trading-report.format.ts` (для отчёта).

Добавил новый вид выхода → обнови ОБА типа + форматтер отчёта в
`telegram-trading-report.format.ts` (иначе новый выход не отрисуется в Telegram),
+ схему `ExitKind` в выгрузке, если есть. TS не связывает эти типы — рассинхрон
не поймается компилятором.

## HR-7. Решение ИИ пишется в ДВА места

`ai.confirmEntry` результат сохраняется и в таблицу `aiDecision`
(`AiDecisionService.record`, колонка `action`), и в audit-событие `ai_decision`.
Статистика `/stats` (`statsSince`) считает BUY/SKIP из **таблицы `aiDecision`**, не
из audit-meta. Меняешь форму решения → правь запись в оба места и учитывай, что
источник статистики — таблица.

---

## Как поддерживать этот файл

При правке, затрагивающей любую из зон выше, — обнови соответствующий пункт, если
связь изменилась. При работе в новой области, где обнаружился скрытый рассинхрон
(правка тут молча ломает там), — добавь новый `HR-N` тем же форматом
«тронул X → обнови Y, потому что Z». Не дублируй сюда обзор механики (это
`docs/trading-cycle.md`) — только связи, которые компилятор/тесты не ловят.
