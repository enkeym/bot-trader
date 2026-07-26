# Кодовый план: реализация momentum-стратегии (для модели)

Пофайловая спецификация с интерфейсами и сигнатурами — чтобы писать код без
домысливания. Читать после `STRATEGY_MOMENTUM_MIGRATION_PLAN.md` (архитектура/фазы)
и `docs/STRATEGY.md` (что за стратегия). Оракул чисел — `backtest/`.

## Соглашения (правила проекта)

- NestJS DI, `@Injectable()`. Тип `any` запрещён — точные типы или `unknown` +
  narrowing. DTO для входов, `interface` для ответов/внутренних структур.
- Result-паттерн как в проекте: `{ ok: true; ... } | { ok: false; error: string }`.
- Конфиг только через `ConfigService.get('namespace.key')` (+ маппинг в
  `configuration.ts`, HR-1). Числа — `cfgNum`, булевы — `cfgBool` (как в
  `RegimeService`).
- Чистые доменные сервисы (Signal/Portfolio/CrashFilter) — БЕЗ IO, чтобы parity-тест
  гонял их на исторических данных.

---

## 1. Схема БД (`src/drizzle/schema.ts`)

Добавить (drizzle `pgTable`), по образцу существующих таблиц:

```ts
export const futuresPosition = pgTable('FuturesPosition', {
  id: uuid('id').defaultRandom().primaryKey(),
  symbol: text('symbol').notNull(),
  side: text('side').notNull(),                    // 'long' | 'short'
  contracts: doublePrecision('contracts').notNull(),
  entryPrice: doublePrecision('entryPrice').notNull(),
  leverage: doublePrecision('leverage').notNull(),
  notionalUsdt: doublePrecision('notionalUsdt').notNull(),
  marginUsdt: doublePrecision('marginUsdt').notNull(),
  liquidationPrice: doublePrecision('liquidationPrice'),
  status: text('status').notNull().default('open'),// 'open' | 'closed'
  openedAt: timestamp('openedAt', { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp('closedAt', { withTimezone: true }),
  realizedPnlUsdt: doublePrecision('realizedPnlUsdt'),
  fundingCollectedUsdt: doublePrecision('fundingCollectedUsdt').default(0),
});

export const strategyEquityDaily = pgTable('StrategyEquityDaily', {
  id: uuid('id').defaultRandom().primaryKey(),
  date: timestamp('date', { withTimezone: true }).notNull(),   // 00:00 UTC
  equityUsdt: doublePrecision('equityUsdt').notNull(),
  equityMa: doublePrecision('equityMa'),           // SMA(MOM_EQUITY_MA_DAYS)
  inMarket: boolean('inMarket').notNull(),          // фильтр: true=торгуем
  exposureApplied: doublePrecision('exposureApplied').notNull(), // 1 | floor
});

export const rebalanceLog = pgTable('RebalanceLog', {
  id: uuid('id').defaultRandom().primaryKey(),
  ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
  targetLongs: jsonb('targetLongs').notNull(),      // string[]
  targetShorts: jsonb('targetShorts').notNull(),    // string[]
  ordersPlaced: jsonb('ordersPlaced').notNull(),    // OrderPlan[]
  grossExposureUsdt: doublePrecision('grossExposureUsdt').notNull(),
  filterInMarket: boolean('filterInMarket').notNull(),
});
```

- Удалить `spotPosition`, `aiDecision` (и type-алиасы). Экспортировать
  `FuturesPositionRow`, `StrategyEquityDailyRow`, `RebalanceLogRow`.
- `botState`: убрать спот-поля (`activeSymbol, lossStreakPauseUntilAt,
  symbolCooldowns, positionOpenedAt` и т.п.), добавить
  `nextRebalanceAt timestamp`, `filterInMarket boolean`, `lastEquityMa double`.
- Миграция: `drizzle/migrations/NNNN_momentum.sql` (`drizzle-kit generate`).
- HR-2: `Makefile` TRUNCATE + `TradeExportService.buildBundle` — новый набор таблиц.

---

## 2. Конфиг (`src/config/configuration.ts`)

Добавить namespace `momentum` (и `futures`), удалить спот-ключи (Раздел 11 плана):

```ts
momentum: {
  universe: (process.env.MOM_UNIVERSE ?? 'BTCUSDT,ETHUSDT,...').split(','),
  lookbackDays: parseInt(process.env.MOM_LOOKBACK_DAYS ?? '21', 10),
  quantile: parseFloat(process.env.MOM_QUANTILE ?? '0.33'),
  rebalanceDays: parseInt(process.env.MOM_REBALANCE_DAYS ?? '14', 10),
  equityMaDays: parseInt(process.env.MOM_EQUITY_MA_DAYS ?? '30', 10),
  filterFloor: parseFloat(process.env.MOM_FILTER_FLOOR ?? '0'),
  grossExposure: parseFloat(process.env.MOM_GROSS_EXPOSURE ?? '1.0'),
  maxLeverage: parseFloat(process.env.MOM_MAX_LEVERAGE ?? '3'),
  takerFeePercent: parseFloat(process.env.MOM_TAKER_FEE_PCT ?? '0.06'),
  minLegNotionalUsdt: parseFloat(process.env.MOM_MIN_LEG_NOTIONAL_USDT ?? '20'),
  maxEquityDrawdownPercent: parseFloat(process.env.MOM_MAX_EQUITY_DRAWDOWN_PCT ?? '20'),
  executionMode: process.env.FUTURES_EXECUTION_MODE ?? 'PAPER', // PAPER|TESTNET|LIVE
},
futures: {
  baseUrl: process.env.MEXC_FUTURES_BASE_URL ?? 'https://contract.mexc.com',
  apiKey: process.env.MEXC_FUTURES_API_KEY ?? '',
  apiSecret: process.env.MEXC_FUTURES_API_SECRET ?? '',
},
```

`env.validation.ts` инварианты: `MOM_QUANTILE ∈ (0, 0.5]`, `MOM_LOOKBACK_DAYS > 0`,
`MOM_REBALANCE_DAYS > 0`, `MOM_EQUITY_MA_DAYS > 0`, `MOM_FILTER_FLOOR ∈ [0,1]`,
`MOM_GROSS_EXPOSURE > 0`, `MOM_MAX_LEVERAGE ≥ 1`, `FUTURES_EXECUTION_MODE ∈
{PAPER,TESTNET,LIVE}`. `.env` (голые) + `.env.example` (с комментарием) — HR-1.

`MOM_MIN_LEG_NOTIONAL_USDT=20` — не произвольное число: реальный худший минимум по
универсуму (ETH на MEXC futures, `contractSize=0.01`) ≈ $18.56 на 2026-07-25
(проверено `contract.mexc.com/api/v1/contract/detail`+`ticker`, публично, без
ключей). Это ГРУБЫЙ фильтр в `PortfolioService` (единое число на все символы) —
точная per-symbol проверка (min/step контракта конкретного символа) делается в
`RebalanceService` при конвертации в контракты (Раздел 7). Ставить глобальный
порог ниже реального худшего случая нельзя — иначе `PortfolioService` построит
портфель, часть плечей которого `RebalanceService` потом молча отбросит
(`leg_below_min`), нарушив долларную нейтральность.

**MEXC futures тикеры — формат `{BASE}_USDT`** (не `{BASE}USDT` как в остальном
проекте/бэктесте): `BTC_USDT`, `ETH_USDT`. Два символа из `docs/STRATEGY.md`
универсума на MEXC называются иначе: FIL → `FILECOIN_USDT`, TRUMP →
`TRUMPOFFICIAL_USDT`. `MexcFuturesService` и `MOM_UNIVERSE` должны использовать
именно эти MEXC-имена; конвертация в/из Binance-формата (используемого в
`backtest/`) — на границе, не просачивать в конфиг.

---

## 3. `MexcFuturesService` (`src/mexc/mexc-futures.service.ts`)

MEXC contract API. Все ответы — result-паттерн. DTO/интерфейсы:

```ts
export interface ContractDetail {
  symbol: string;
  contractSize: number;      // базовой монеты в 1 контракте
  priceScale: number;        // шаг цены
  volScale: number;          // шаг объёма (контрактов)
  minVol: number;            // мин. объём в контрактах
  maxLeverage: number;
}
export interface FuturesPositionInfo {
  symbol: string;
  side: 'long' | 'short';
  contracts: number;
  entryPrice: number;
  leverage: number;
  liquidationPrice: number | null;
  unrealizedPnlUsdt: number;
}
export interface AccountAssets { equityUsdt: number; availableUsdt: number; }
export interface SubmitOrderParams {
  symbol: string;
  side: 'long' | 'short';
  action: 'open' | 'close';
  contracts: number;
  type: 'market' | 'limit';
  price?: number;
  leverage: number;
}
```

Сигнатуры (все `async`, result-паттерн):

```ts
getContractDetail(symbol: string): Promise<{ ok: true; detail: ContractDetail } | { ok: false; error: string }>;
getKlines(symbol: string, interval: '1d' | '4h' | '1h', limit: number): Promise<{ ok: true; candles: KlineCandle[] } | { ok: false; error: string }>;
getFundingRate(symbol: string): Promise<{ ok: true; rate: number; nextAt: number } | { ok: false; error: string }>;
getPositions(): Promise<{ ok: true; positions: FuturesPositionInfo[] } | { ok: false; error: string }>;
getAssets(): Promise<{ ok: true; assets: AccountAssets } | { ok: false; error: string }>;
setLeverage(symbol: string, leverage: number): Promise<{ ok: true } | { ok: false; error: string }>;
submitOrder(p: SubmitOrderParams): Promise<{ ok: true; orderId: string } | { ok: false; error: string }>;
```

Нюансы: подпись MEXC contract (ключ/секрет из `futures.*`), one-way position mode,
`PAPER` режим — методы записи не шлют в биржу, а логируют/симулируют. Публичные
методы (klines/contractDetail/funding) работают всегда. Переиспользовать
`parseBinanceKline` из `market-stats.util` для klines-парсинга.

---

## 4. `MomentumSignalService` (`src/strategy/momentum-signal.service.ts`) — ✅ реализован

```ts
export interface RankedSymbol { symbol: string; returnPct: number; }

// Ранг по доходности за lookbackDays на дату asOf (мс). Символы без обеих точек
// (asOf и asOf − lookback) отбрасываются. Сортировка по убыванию returnPct.
rank(
  closesBySymbol: Map<string, Map<number, number>>, // symbol -> (dayMs -> close)
  asOfMs: number,
  lookbackDays: number,
): RankedSymbol[];
```

Референс-логика — `backtest/momentum-core.ts::simulateCore` (та же формула
`close_asOf / close_{asOf−lookback} − 1`). Parity подтверждён на синтетике и на
реальном кэше — см. Раздел 9.

---

## 5. `PortfolioService` (`src/strategy/portfolio.service.ts`) — ✅ реализован

```ts
export interface TargetLeg { symbol: string; side: 'long' | 'short'; notionalUsdt: number; }
export interface PortfolioTarget { legs: TargetLeg[]; grossUsdt: number; }

// k = floor(N × quantile). Лонг верхние k, шорт нижние k. Нотионал на ногу =
// 0.5 × grossExposure × equity × exposureMult / k. exposureMult — из CrashFilter.
build(
  ranked: RankedSymbol[],
  equityUsdt: number,
  exposureMult: number,     // 0..1 из CrashFilterService
  cfg: { quantile: number; grossExposure: number; minLegNotionalUsdt: number },
): PortfolioTarget;
```

Инвариант (unit-тест): сумма нотионала лонгов ≈ сумма шортов. Ноги ниже
`minLegNotionalUsdt` исключаются (не открываются).

---

## 6. `CrashFilterService` (`src/strategy/crash-filter.service.ts`) — ✅ реализован

```ts
// Экспозиция на СЕГОДНЯ по эквити-серии ДО вчера (без lookahead).
// equitySeries — дневная эквити стратегии по возрастанию даты, последний элемент =
// вчерашняя эквити. Возвращает 1, если вчерашняя эквити > SMA(maLen); иначе floor.
exposureForToday(
  equitySeries: number[],
  maLen: number,
  floor: number,
): number;
```

Референс — `backtest/momentum-protect.ts::equityFilter`.

---

## 7. `RebalanceService` (`src/order/rebalance.service.ts`) — IO-оркестратор

```ts
export interface OrderPlan { symbol: string; side: 'long' | 'short'; action: 'open' | 'close'; contracts: number; }

// diff: минимальный набор ордеров, приводящий current к target (закрыть выбывшие,
// открыть новые, подравнять размеры > шага). Чистая — тестируется отдельно.
diff(current: FuturesPositionInfo[], target: TargetLeg[], details: Map<string, ContractDetail>, markPrices: Map<string, number>): OrderPlan[];

// executeRebalance: собирает klines по универсуму → MomentumSignalService.rank →
// CrashFilterService.exposureForToday → PortfolioService.build → diff(getPositions)
// → submitOrder по каждому плану (идемпотентно через OrderIntentService) →
// пишет rebalanceLog + audit 'rebalance_executed'. Если exposureMult=0 (фильтр в
// кэш) — target пустой, diff закрывает все позиции.
executeRebalance(): Promise<void>;

// dailyEquityUpdate: считает текущую эквити (getAssets + нереализованный PnL),
// пишет strategyEquityDaily, пересчитывает фильтр; если фильтр флипнул в кэш —
// немедленно закрыть все позиции (HR-4), audit 'crash_filter_flip'.
dailyEquityUpdate(): Promise<void>;
```

Конвертация нотионал→контракты (HR-M3): `contracts = round(notionalUsdt /
(markPrice × contractSize) / volScale) × volScale`; если `< minVol` — пропуск ноги,
audit `leg_below_min`.

---

## 8. `MomentumAutoTradeService` (`src/autotrade/momentum-auto-trade.service.ts`)

Замена `AutoTradeService`. `@nestjs/schedule`:
- `@Cron` ежедневно 00:05 UTC → `dailyEquityUpdate()` + circuit-breaker чек
  (просадка > `maxEquityDrawdownPercent` → закрыть всё, `blockedReason`).
- В день ребаланса (по `nextRebalanceAt`, шаг `rebalanceDays`) → `executeRebalance()`.
- Watchdog heartbeat (реюз K1-паттерн из старого кода).
- Kill-switch через `botState.blockedReason` (реюз).

---

## 9. Тесты

**Parity (критично, Фаза 2) — ✅ РЕАЛИЗОВАНО, два файла:**
- `src/strategy/momentum-parity.spec.ts` — синтетический детерминированный датасет
  (12 символов, 500 дней, mulberry32 seed), сверка с `backtest/momentum-core.ts`
  (`simulateCore`+`equityFilterCore` — вынесенное reference-ядро, идентичное
  `momentum-validate.ts`/`momentum-protect.ts`, но без сетевого `main()`).
- `src/strategy/momentum-parity-real.spec.ts` — та же сверка на РЕАЛЬНЫХ дневных
  барах из `backtest/.cache` (27 символов; берёт для каждого символа кэш-файл с
  самым широким диапазоном по имени файла). Skip, если кэш не прогрет — не блокирует
  CI на чистой машине, но обязателен к прогону локально перед следующей фазой.
- Толеранс: `|Δ дневного ретёрна| < 1e-9` (жёстче исходного плана — оба слоя проходят
  с этим порогом). Не сходится → чинить продакшн-логику, не тест (HR-M1).

**Unit:**
- `PortfolioService`: нейтральность (Σ лонг ≈ Σ шорт), исключение мелких ног.
- `CrashFilterService`: нет lookahead (решение не зависит от сегодняшнего ретёрна);
  floor применяется ниже SMA.
- `RebalanceService.diff`: минимальность (нет лишних ордеров при неизменной корзине),
  корректная конвертация в контракты (min/step).
- `MexcFuturesService`: парсинг ответов, подпись (моки axios), PAPER не шлёт ордера.

**Integration (Фаза 4, testnet):** полный цикл diff→submit→getPositions сверка,
идемпотентность, circuit breaker закрывает позиции.

---

## 10. Порядок задач (гранулярный чек-лист для модели)

1. ✅ **Чистые сервисы:** `MomentumSignalService`, `PortfolioService`, `CrashFilterService`
   (Разделы 4–6) + reference-ядро `backtest/momentum-core.ts` — СДЕЛАНО.
2. ✅ **Parity-тест** (Раздел 9) — ГЕЙТ. **ПРОЙДЕН** (синтетика + реальный кэш, оба
   зелёные, Δ<1e-9). `backtest/` исключён из прод-сборки (`tsconfig.build.json`).
3. ✅ **DB:** схема (Раздел 1) + миграция `0010_momentum.sql`; Makefile TRUNCATE +
   `TradeExportService.buildBundle` обновлены — СДЕЛАНО 2026-07-25.
   Отступление от плана (осознанное): миграция **аддитивная** — `SpotPosition`/
   `AiDecision` не дропаются здесь, а в destructive-миграции шага 8 вместе с кодом,
   который их читает: иначе между шагами 3 и 8 `nest build` красный, а это
   критерий приёмки каждого шага. Типы: `doublePrecision` для денег (не `numeric`)
   — серия эквити идёт прямо в `CrashFilterService` без parseFloat; `text` id с
   `randomUUID()` вместо `uuid().defaultRandom()` — как во всех остальных таблицах;
   `timestamp(precision:3)` без timezone — тоже по образцу схемы.
4. ✅ **Config:** namespace `momentum`/`futures` (Раздел 2) + инварианты в
   `env.validation.ts` (+ тесты) + `.env`/`.env.example` — СДЕЛАНО 2026-07-25.
   Спот-ключи пока НЕ удалены — их читает живой спот-код (шаг 8).
5. ✅ **`MexcFuturesService`** (Раздел 3) + 14 unit-тестов — СДЕЛАНО 2026-07-25.
   Форматы сверены с живым публичным API: `contract/detail` (contractSize/volUnit/
   minVol/maxLeverage), `contract/kline` (КОЛОНКИ, time в СЕКУНДАХ, интервал `Day1`),
   `funding_rate`. Важное открытие: rate-limit приходит как **HTTP 200 с code=510**,
   а не 429 — обработано отдельной веткой. Testnet smoke — впереди (Фаза 4).
6. ✅ **`RebalanceService`** (Раздел 7) + 17 тестов на diff/сайзинг — СДЕЛАНО
   2026-07-25. В PAPER ордера не уходят на биржу (заглушка в `MexcFuturesService`),
   но план, позиции и эквити пишутся в БД — это и есть бумажный портфель Фазы 5.
7. ✅ **`MomentumAutoTradeService`** (Раздел 8) + 14 тестов — СДЕЛАНО 2026-07-25:
   cron 00:05 UTC, ребаланс по `nextRebalanceAt`, circuit breaker по просадке от пика,
   часовой watchdog, kill-switch `blockedReason`.
8. ✅ **Удаление спот-кода** — СДЕЛАНО 2026-07-25 (чек-лист Раздел 11 плана
   миграции закрыт полностью). Вместе со спот-циклом ушли `risk.service`
   (breaker → `MomentumAutoTradeService`, сайзинг → `PortfolioService`) и 122 env-ключа.
   `CapitalService` переведён на фьючерс: эквити — `getAssets()`, реализованный
   PnL — из `FuturesPosition`, нереализованный — через нотионал и марк-цену.
9. ✅ **Telegram/`/stats`** — СДЕЛАНО 2026-07-25: `momentum-report.format.ts` (чистый
   форматтер + 14 тестов) — состояние, банк, просадка от пика, crash-фильтр,
   срок ребаланса, позиции с PnL и **предупреждение о перекосе ног** (>5%
   нотионала — портфель больше не долларно-нейтрален). `/history` — закрытые
   позиции и журнал ребалансов.
10. ✅ **Закрытие пробелов бэктеста BT-1…BT-9** — СДЕЛАНО 2026-07-26
    (`docs/STRATEGY_BACKTEST_GAPS_PLAN.md`). Новые файлы: `momentum-detailed.ts`
    (общий движок с holdings и опциями исполнения + `assertParityWithCore`),
    `funding-history.ts`, `mexc-specs.ts` + снапшот `mexc-contract-specs.json`,
    скрипты `momentum-funding/execution/montecarlo/phase/discrete/venue-check/
    longhistory.ts`. Один гейт (BT-3) провален → `MOM_MAX_EQUITY_DRAWDOWN_PCT`
    20 → 25.
11. ✅ **Долги аудита закрыты** — СДЕЛАНО 2026-07-26: F2 (`topUpPortfolio`),
    F4 (TWR-кривая для breaker), **F8** (теневая кривая стратегии как вход
    crash-фильтра — фильтр запирал бота в кэше навсегда), фандинг
    (`accrueFunding`), алерт ликвидации (`checkLiquidationDistance`).
    Миграция `0012_shadow_equity.sql`: `StrategyEquityDaily.strategyIndex/
    twrIndex/netContributedUsdt`, `BotState.shadowLongs/shadowShorts/
    shadowBasketAt/shadowPendingCost`, `FuturesPosition.lastFundingAt`.
    Тесты дневного тика — `src/order/rebalance-tick.spec.ts` (12 тестов).
12. **Фазы 4→6** (testnet → paper-forward ≥4 нед → live микро) по плану миграции.

Каждый шаг — `nest build` зелёный + затронутые тесты. Не переходить к живым ордерам,
пока не пройдены parity (✅ пройден), testnet (шаг 5–7) и форвард (Фаза 5 плана).
