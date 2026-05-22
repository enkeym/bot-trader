-- Поля для частичной фиксации (TP1) и сохранения исходной дистанции SL для трейлинга.

ALTER TABLE "BotState"
  ADD COLUMN IF NOT EXISTS "spotTp1PriceUsdt" DECIMAL(18,8) NOT NULL DEFAULT 0;

ALTER TABLE "BotState"
  ADD COLUMN IF NOT EXISTS "spotTp2PriceUsdt" DECIMAL(18,8) NOT NULL DEFAULT 0;

ALTER TABLE "BotState"
  ADD COLUMN IF NOT EXISTS "spotTp1Done" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "BotState"
  ADD COLUMN IF NOT EXISTS "spotInitialStopDistUsdt" DECIMAL(18,8) NOT NULL DEFAULT 0;
