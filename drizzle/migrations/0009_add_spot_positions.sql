CREATE TABLE "SpotPosition" (
	"id" text PRIMARY KEY NOT NULL,
	"symbol" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"qtyBase" numeric(18, 8) DEFAULT '0' NOT NULL,
	"avgEntryUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"avgFillPriceUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"peakMarkUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"trailingStopUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"tpPriceUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"slPriceUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"tp1PriceUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"tp2PriceUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"tp1Done" boolean DEFAULT false NOT NULL,
	"initialStopDistUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"openedAt" timestamp (3),
	"timeStopExtensionUsed" boolean DEFAULT false NOT NULL,
	"riskPercentAtOpen" numeric(6, 3),
	"createdAt" timestamp (3) DEFAULT now() NOT NULL,
	"updatedAt" timestamp (3) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "symbolLastSellAt" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "SpotPosition_symbol_key" ON "SpotPosition" USING btree ("symbol");--> statement-breakpoint
CREATE INDEX "SpotPosition_status_idx" ON "SpotPosition" USING btree ("status");--> statement-breakpoint
-- Бэкфилл: открытая позиция из колонок-синглтона BotState переезжает в SpotPosition.
-- Условие activeSymbol IS NOT NULL — не догадка: без символа старый код и сам
-- блокировал тик (blockMissingActiveSymbol), переносить нечего.
--
-- Legacy-колонки НЕ обнуляем: они остаются снимком на момент миграции, чтобы
-- откат релиза (пока новый код ещё не совершил сделку) поднял позицию как было.
-- Обнуление дало бы откату tracked=0 — старый код счёл бы себя вне рынка и купил
-- вторую позицию поверх удерживаемых монет.
INSERT INTO "SpotPosition" (
  "id", "symbol", "status", "qtyBase", "avgEntryUsdt", "avgFillPriceUsdt",
  "peakMarkUsdt", "trailingStopUsdt", "tpPriceUsdt", "slPriceUsdt",
  "tp1PriceUsdt", "tp2PriceUsdt", "tp1Done", "initialStopDistUsdt",
  "openedAt", "timeStopExtensionUsed", "riskPercentAtOpen", "updatedAt"
)
SELECT
  gen_random_uuid()::text, "activeSymbol", 'open', "spotTrackedBtc",
  "spotAvgEntryUsdt", "spotAvgFillPriceUsdt", "spotRoundtripPeakMarkUsdt",
  "spotTrailingStopUsdt", "spotTpPriceUsdt", "spotSlPriceUsdt",
  "spotTp1PriceUsdt", "spotTp2PriceUsdt", "spotTp1Done",
  "spotInitialStopDistUsdt", "positionOpenedAt", "spotTimeStopExtensionUsed",
  "currentRiskPercent", now()
FROM "BotState"
WHERE "spotTrackedBtc" > 0 AND "activeSymbol" IS NOT NULL;
