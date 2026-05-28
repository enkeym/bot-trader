CREATE TABLE "PairSwitchLog" (
	"id" text PRIMARY KEY NOT NULL,
	"fromSymbol" text,
	"toSymbol" text NOT NULL,
	"reason" text NOT NULL,
	"aiAction" text,
	"aiConfidence" numeric(5, 2),
	"aiReason" text,
	"candidates" jsonb,
	"createdAt" timestamp (3) DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "activeSymbol" text;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "baseAsset" text;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "quoteAsset" text;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "bankCurrency" text DEFAULT 'RUB' NOT NULL;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "bankInitialRub" numeric(18, 2);--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "bankCurrentRub" numeric(18, 2);--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "lastPairSwitchAt" timestamp (3);--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "consecutiveSkipsCount" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "lastTradeAt" timestamp (3);