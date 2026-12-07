-- A limit one billing account has in place of its plan's, for an agreement
-- that grants it (lib/entitlements/overrides.ts). One row per account and
-- limit; no row means the plan's number, which is every account today.
--
-- Purely additive: one new table and its unique index. No existing table or
-- row is touched, and the release before this migration runs unchanged
-- against it (nothing it runs reads the table).

-- CreateTable
CREATE TABLE "account_limit_overrides" (
    "id" TEXT NOT NULL,
    "billingAccountId" TEXT NOT NULL,
    "limit" TEXT NOT NULL,
    "value" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "setByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "account_limit_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "account_limit_overrides_billingAccountId_limit_key" ON "account_limit_overrides"("billingAccountId", "limit");
