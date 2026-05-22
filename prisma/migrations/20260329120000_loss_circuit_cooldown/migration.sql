-- AlterTable
ALTER TABLE "BotState" ADD COLUMN "lossCircuitUntil" TIMESTAMP(3),
ADD COLUMN "lossCircuitEscalation" INTEGER NOT NULL DEFAULT 0;

