BEGIN;
-- CreateEnum
CREATE TYPE "WalletTransactionType" AS ENUM ('OPENING_CREDIT');

-- CreateTable
CREATE TABLE "Wallet" (
    "userId" TEXT NOT NULL,
    "balanceCents" BIGINT NOT NULL,

    CONSTRAINT "Wallet_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "WalletTransaction" (
    "id" BIGSERIAL NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "WalletTransactionType" NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WalletTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WalletTransaction_userId_id_idx" ON "WalletTransaction"("userId", "id");

-- AddForeignKey
ALTER TABLE "Wallet" ADD CONSTRAINT "Wallet_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletTransaction" ADD CONSTRAINT "WalletTransaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Wallet"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Wallet" ADD CONSTRAINT "Wallet_nonnegative_balance" CHECK ("balanceCents" >= 0);
ALTER TABLE "WalletTransaction" ADD CONSTRAINT "WalletTransaction_valid_amount"
    CHECK ("amountCents" <> 0 AND ("type" <> 'OPENING_CREDIT' OR "amountCents" > 0));

-- Only the opening credit is unique. Later trade entries may repeat their type.
CREATE UNIQUE INDEX "WalletTransaction_one_opening_credit"
    ON "WalletTransaction" ("userId") WHERE "type" = 'OPENING_CREDIT';

-- Provision accounts created before this migration. Only newly inserted wallets
-- receive the grant, so rerunning the backfill cannot reset a balance.
WITH funded AS (
    INSERT INTO "Wallet" ("userId", "balanceCents")
    SELECT "id", 10000000 FROM "User"
    ON CONFLICT ("userId") DO NOTHING
    RETURNING "userId", "balanceCents"
)
INSERT INTO "WalletTransaction" ("userId", "type", "amountCents")
SELECT "userId", 'OPENING_CREDIT', "balanceCents" FROM funded;

COMMIT;
