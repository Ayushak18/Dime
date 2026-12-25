-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('OPEN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "limitPriceCents" INTEGER,
ADD COLUMN     "remaining" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "sequence" BIGSERIAL NOT NULL,
ADD COLUMN     "status" "OrderStatus" NOT NULL DEFAULT 'FILLED';

-- CreateIndex
CREATE UNIQUE INDEX "Order_sequence_key" ON "Order"("sequence");

-- CreateIndex
CREATE INDEX "Order_stockId_status_idx" ON "Order"("stockId", "status");

-- CreateIndex
CREATE INDEX "Order_userId_status_idx" ON "Order"("userId", "status");

-- Prior market orders were all filled. Cancelled orders retain their unfilled quantity.
ALTER TABLE "Order" ADD CONSTRAINT "Order_valid_state" CHECK (
  ("limitPriceCents" IS NULL OR "limitPriceCents" > 0)
  AND ("limitPriceCents" IS NOT NULL OR "status" = 'FILLED')
  AND ("cancelledAt" IS NOT NULL) = ("status" = 'CANCELLED')
  AND (
    ("status" = 'OPEN' AND "remaining" = "quantity") OR
    ("status" = 'PARTIALLY_FILLED' AND "remaining" BETWEEN 1 AND "quantity" - 1) OR
    ("status" = 'FILLED' AND "remaining" = 0) OR
    ("status" = 'CANCELLED' AND "remaining" BETWEEN 1 AND "quantity")
  )
);
