-- CreateTable (IF NOT EXISTS: безопасно при повторном деплое / ручном создании)
CREATE TABLE IF NOT EXISTS "BotState" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "autoTradeEnabled" BOOLEAN NOT NULL DEFAULT false,
    "notifyChatId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotState_pkey" PRIMARY KEY ("id")
);
