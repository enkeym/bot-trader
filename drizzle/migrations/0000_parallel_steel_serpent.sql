CREATE TABLE "AuditLog" (
	"id" text PRIMARY KEY NOT NULL,
	"level" text NOT NULL,
	"action" text NOT NULL,
	"meta" jsonb,
	"createdAt" timestamp (3) DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "BotState" (
	"id" text PRIMARY KEY DEFAULT 'default' NOT NULL,
	"autoTradeEnabled" boolean DEFAULT false NOT NULL,
	"notifyChatId" text,
	"spotTrackedBtc" numeric(18, 8) DEFAULT '0' NOT NULL,
	"spotAvgEntryUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"spotRoundtripPeakMarkUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"spotTrailingStopUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"spotTpPriceUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"spotSlPriceUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"spotTp1PriceUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"spotTp2PriceUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"spotTp1Done" boolean DEFAULT false NOT NULL,
	"spotInitialStopDistUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"spotRoundtripLastSellAt" timestamp (3),
	"lossStreakAckFingerprint" text,
	"lossStreakPauseUntilAt" timestamp (3),
	"updatedAt" timestamp (3) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "OrderIntent" (
	"id" text PRIMARY KEY NOT NULL,
	"idempotencyKey" text NOT NULL,
	"provider" text NOT NULL,
	"side" text NOT NULL,
	"status" text NOT NULL,
	"payload" jsonb,
	"createdAt" timestamp (3) DEFAULT now() NOT NULL,
	"updatedAt" timestamp (3) NOT NULL,
	CONSTRAINT "OrderIntent_idempotencyKey_unique" UNIQUE("idempotencyKey")
);
--> statement-breakpoint
CREATE TABLE "TelegramUser" (
	"id" text PRIMARY KEY NOT NULL,
	"telegramId" text NOT NULL,
	"tonConnected" boolean DEFAULT false NOT NULL,
	"accessPaid" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp (3) DEFAULT now() NOT NULL,
	"updatedAt" timestamp (3) NOT NULL,
	CONSTRAINT "TelegramUser_telegramId_key" UNIQUE("telegramId")
);
