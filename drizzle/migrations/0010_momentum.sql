CREATE TABLE "FuturesPosition" (
	"id" text PRIMARY KEY NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"contracts" double precision NOT NULL,
	"entryPrice" double precision NOT NULL,
	"leverage" double precision NOT NULL,
	"notionalUsdt" double precision NOT NULL,
	"marginUsdt" double precision NOT NULL,
	"liquidationPrice" double precision,
	"status" text DEFAULT 'open' NOT NULL,
	"openedAt" timestamp (3) DEFAULT now() NOT NULL,
	"closedAt" timestamp (3),
	"realizedPnlUsdt" double precision,
	"fundingCollectedUsdt" double precision DEFAULT 0 NOT NULL,
	"updatedAt" timestamp (3) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "RebalanceLog" (
	"id" text PRIMARY KEY NOT NULL,
	"ts" timestamp (3) DEFAULT now() NOT NULL,
	"targetLongs" jsonb NOT NULL,
	"targetShorts" jsonb NOT NULL,
	"ordersPlaced" jsonb NOT NULL,
	"grossExposureUsdt" double precision NOT NULL,
	"filterInMarket" boolean NOT NULL,
	"executionMode" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "StrategyEquityDaily" (
	"id" text PRIMARY KEY NOT NULL,
	"date" timestamp (3) NOT NULL,
	"equityUsdt" double precision NOT NULL,
	"equityMa" double precision,
	"inMarket" boolean NOT NULL,
	"exposureApplied" double precision NOT NULL,
	"createdAt" timestamp (3) DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "nextRebalanceAt" timestamp (3);--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "filterInMarket" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "BotState" ADD COLUMN "lastEquityMa" double precision;--> statement-breakpoint
CREATE UNIQUE INDEX "FuturesPosition_symbol_open_key" ON "FuturesPosition" USING btree ("symbol") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "FuturesPosition_status_idx" ON "FuturesPosition" USING btree ("status");--> statement-breakpoint
CREATE INDEX "FuturesPosition_openedAt_idx" ON "FuturesPosition" USING btree ("openedAt");--> statement-breakpoint
CREATE INDEX "RebalanceLog_ts_idx" ON "RebalanceLog" USING btree ("ts");--> statement-breakpoint
CREATE UNIQUE INDEX "StrategyEquityDaily_date_key" ON "StrategyEquityDaily" USING btree ("date");