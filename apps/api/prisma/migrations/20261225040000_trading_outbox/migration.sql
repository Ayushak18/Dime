CREATE TABLE "OutboxEvent" (
    "sequence" BIGSERIAL PRIMARY KEY,
    "eventId" UUID NOT NULL,
    "topic" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "OutboxEvent_eventId_key" ON "OutboxEvent"("eventId");
CREATE INDEX "OutboxEvent_publishedAt_sequence_idx" ON "OutboxEvent"("publishedAt", "sequence");
CREATE INDEX "OutboxEvent_orderId_publishedAt_sequence_idx" ON "OutboxEvent"("orderId", "publishedAt", "sequence");
