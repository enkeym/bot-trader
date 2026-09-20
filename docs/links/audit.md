# Аудит

## HR-3. Имя audit-события — это ключ, по которому его читают [действует всегда]

`this.audit.log(level, action, meta)`: строка `action` — тип события, по ней
фильтруют в выгрузке и `/stats`. Два правила:

1. **Не клади в `meta` поле `action`** — спред `...meta` перезатрёт тип события
   (реальный баг был на спот-стороне). Для под-действия — другое имя поля.
2. Переименовал событие → проверь читателей (`TradeExportService`, `/stats`,
   парсеры) и **`WATCHED_ACTIONS` в `src/diagnostics/diagnostics.service.ts`** —
   дебаг-кнопка ищет события по точному имени и после переименования молча
   перестанет находить проблему, показывая «всё корректно». Целевые события
   momentum: `rebalance_executed, position_opened, position_closed,
   crash_filter_flip, equity_snapshot, circuit_breaker`.
