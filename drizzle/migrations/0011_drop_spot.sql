DROP TABLE "AiDecision" CASCADE;--> statement-breakpoint
DROP TABLE "SpotPosition" CASCADE;--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotTrackedBtc";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotAvgEntryUsdt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotAvgFillPriceUsdt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotRoundtripPeakMarkUsdt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotTrailingStopUsdt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotTpPriceUsdt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotSlPriceUsdt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotTp1PriceUsdt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotTp2PriceUsdt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotTp1Done";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotInitialStopDistUsdt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotRoundtripLastSellAt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "positionOpenedAt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "spotTimeStopExtensionUsed";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "lossStreakAckFingerprint";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "lossStreakPauseUntilAt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "activeSymbol";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "searchCooldownUntilAt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "symbolCooldowns";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "symbolLastSellAt";--> statement-breakpoint
ALTER TABLE "BotState" DROP COLUMN "currentRiskPercent";