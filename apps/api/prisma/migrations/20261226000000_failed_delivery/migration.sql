CREATE TABLE "FailedDelivery" (
  "id" UUID PRIMARY KEY,
  "groupId" TEXT NOT NULL,
  "eventId" UUID NOT NULL,
  "event" JSONB NOT NULL,
  "reason" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL,
  "failedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "FailedDelivery_groupId_eventId_key" ON "FailedDelivery"("groupId", "eventId");
CREATE INDEX "FailedDelivery_resolvedAt_failedAt_idx" ON "FailedDelivery"("resolvedAt", "failedAt");
