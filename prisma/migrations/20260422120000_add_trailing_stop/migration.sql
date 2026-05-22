-- Добавляем поля для трейлинг-стопа и явных уровней TP/SL текущей позиции.
ALTER TABLE "BotState"
  ADD COLUMN IF NOT EXISTS "spotTrailingStopUsdt" DECIMAL(18,8) NOT NULL DEFAULT 0;

ALTER TABLE "BotState"
  ADD COLUMN IF NOT EXISTS "spotTpPriceUsdt" DECIMAL(18,8) NOT NULL DEFAULT 0;

ALTER TABLE "BotState"
  ADD COLUMN IF NOT EXISTS "spotSlPriceUsdt" DECIMAL(18,8) NOT NULL DEFAULT 0;
