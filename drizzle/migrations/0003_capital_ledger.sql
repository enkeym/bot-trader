CREATE TABLE "CapitalLedger" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"amountUsdt" numeric(18, 8) DEFAULT '0' NOT NULL,
	"declaredEquityUsdt" numeric(18, 8) NOT NULL,
	"exchangeEquityUsdt" numeric(18, 8),
	"telegramId" text,
	"note" text,
	"createdAt" timestamp (3) DEFAULT now() NOT NULL
);
