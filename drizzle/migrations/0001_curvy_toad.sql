ALTER TABLE "BotState" ADD COLUMN "activeSymbol" text;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "searchCooldownUntilAt" timestamp (3);--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "symbolCooldowns" jsonb;