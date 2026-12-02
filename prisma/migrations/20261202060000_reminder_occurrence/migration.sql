ALTER TABLE "reminder_logs" ADD COLUMN "occurrence_key" TEXT;
ALTER TABLE "reminder_logs" ADD COLUMN "provider_message_id" TEXT;
ALTER TABLE "reminder_logs" ADD COLUMN "retryable" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "reminder_logs_occurrence_key_key" ON "reminder_logs"("occurrence_key");
CREATE UNIQUE INDEX "reminder_logs_provider_message_id_key" ON "reminder_logs"("provider_message_id");

