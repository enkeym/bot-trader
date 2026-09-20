ALTER TABLE "BotState" ADD COLUMN "laneFilterInMarket" jsonb;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "lanePendingCost" jsonb;--> statement-breakpoint
ALTER TABLE "StrategyEquityDaily" ADD COLUMN "laneIndexes" jsonb;--> statement-breakpoint
ALTER TABLE "StrategyEquityDaily" ADD COLUMN "laneExposure" jsonb;