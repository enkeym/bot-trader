# Хранилище

## HR-2. Вайп БД в Makefile — ЗАХАРДКОЖЕННЫЙ список таблиц [действует всегда]

`make clean-data`/`prepare-live` делают `TRUNCATE` по **явному списку**. Новые
momentum-таблицы уже добавлены и в `Makefile`, и в `TradeExportService.buildBundle`
(2026-07-25): `FuturesPosition, StrategyEquityDaily, RebalanceLog`; `SpotPosition`/
`AiDecision` удалены вместе со спот-кодом (миграция `0011_drop_spot.sql`).
Сверка 2026-07-26: TRUNCATE-список совпадает со схемой один в один — все 8 таблиц
`schema.ts`; служебная `__drizzle_migrations` не чистится намеренно. Новая
stateful-таблица (состояние портфеля/эквити/ребалансов) → добавь в оба места, иначе
вайп перед go-live оставит призрачные данные (прецедент: `SpotPosition`).
Особо опасна `StrategyEquityDaily`: непочищенная кривая от тестового прогона
даст crash-фильтру чужую SMA — и он уйдёт в кэш (или наоборот) на данных,
которых у боевого банка не было (`crash-filter.md`).
