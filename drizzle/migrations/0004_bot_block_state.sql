ALTER TABLE "BotState" ADD COLUMN "blockedReason" text;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "blockedAt" timestamp (3);