CREATE TABLE "Notification" (
  "id" UUID PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "orderId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "readAt" TIMESTAMP(3)
);
CREATE INDEX "Notification_userId_createdAt_id_idx" ON "Notification"("userId","createdAt","id");
CREATE INDEX "Notification_userId_readAt_idx" ON "Notification"("userId","readAt");
