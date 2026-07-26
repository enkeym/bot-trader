ALTER TABLE "BotState" ADD COLUMN "shadowLongs" jsonb;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "shadowShorts" jsonb;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "shadowBasketAt" timestamp (3);--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "shadowPendingCost" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "FuturesPosition" ADD COLUMN "lastFundingAt" timestamp (3);--> statement-breakpoint
ALTER TABLE "StrategyEquityDaily" ADD COLUMN "strategyIndex" double precision;--> statement-breakpoint
ALTER TABLE "StrategyEquityDaily" ADD COLUMN "netContributedUsdt" double precision;--> statement-breakpoint
ALTER TABLE "StrategyEquityDaily" ADD COLUMN "twrIndex" double precision;