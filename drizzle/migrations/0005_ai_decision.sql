CREATE TABLE "AiDecision" (
	"id" text PRIMARY KEY NOT NULL,
	"symbol" text NOT NULL,
	"consulted" boolean NOT NULL,
	"action" text,
	"confidence" numeric(6, 2),
	"reason" text,
	"flags" jsonb,
	"news" text,
	"sources" jsonb,
	"latencyMs" integer,
	"model" text,
	"promptTokens" integer,
	"completionTokens" integer,
	"totalTokens" integer,
	"orderIntentId" text,
	"createdAt" timestamp (3) DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "AiDecision_createdAt_idx" ON "AiDecision" USING btree ("createdAt");--> statement-breakpoint
CREATE INDEX "AiDecision_symbol_idx" ON "AiDecision" USING btree ("symbol");