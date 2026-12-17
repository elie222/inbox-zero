ALTER TABLE "Chat" ADD COLUMN "teamsThreadId" TEXT;
CREATE UNIQUE INDEX "Chat_teamsThreadId_key" ON "Chat"("teamsThreadId");
