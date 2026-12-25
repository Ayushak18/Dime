ALTER TYPE "OrderStatus" ADD VALUE 'WAITING';
ALTER TABLE "Order"
  ADD COLUMN "stopPriceCents" INTEGER,
  ADD COLUMN "triggeredAt" TIMESTAMP(3),
  ADD COLUMN "cancelReason" TEXT,
  DROP CONSTRAINT "Order_valid_state",
  ADD CONSTRAINT "Order_valid_state" CHECK (
    ("limitPriceCents" IS NULL OR "limitPriceCents" > 0)
    AND ("stopPriceCents" IS NULL OR "stopPriceCents" > 0)
    AND ("triggeredAt" IS NULL OR "stopPriceCents" IS NOT NULL)
    AND ("stopPriceCents" IS NULL OR "triggeredAt" IS NOT NULL OR "status"::text IN ('WAITING','CANCELLED'))
    AND ("cancelledAt" IS NOT NULL) = ("status" = 'CANCELLED')
    AND ("cancelReason" IS NULL OR "status" = 'CANCELLED')
    AND (
      ("status"::text = 'WAITING' AND "remaining" = "quantity" AND "stopPriceCents" IS NOT NULL AND "triggeredAt" IS NULL) OR
      ("status" = 'OPEN' AND "remaining" = "quantity" AND "limitPriceCents" IS NOT NULL) OR
      ("status" = 'PARTIALLY_FILLED' AND "remaining" BETWEEN 1 AND "quantity" - 1 AND "limitPriceCents" IS NOT NULL) OR
      ("status" = 'FILLED' AND "remaining" = 0) OR
      ("status" = 'CANCELLED' AND "remaining" BETWEEN 1 AND "quantity" AND ("limitPriceCents" IS NOT NULL OR "stopPriceCents" IS NOT NULL))
    )
  );
