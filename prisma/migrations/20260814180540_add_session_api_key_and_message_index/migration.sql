-- AlterTable
ALTER TABLE "sessions" ADD COLUMN "api_key" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "sessions_api_key_key" ON "sessions"("api_key");

-- CreateIndex
CREATE INDEX "messages_session_id_message_id_idx" ON "messages"("session_id", "message_id");
