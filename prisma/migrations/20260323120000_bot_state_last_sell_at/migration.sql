-- AlterTable
ALTER TABLE "BotState" ADD COLUMN IF NOT EXISTS "spotRoundtripLastSellAt" TIMESTAMP(3);
