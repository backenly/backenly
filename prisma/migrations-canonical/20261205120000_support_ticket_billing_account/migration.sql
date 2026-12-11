-- The billing account a support case was filed under: its project's
-- organization, or the organization it was filed from (lib/support/service.ts).
-- Its plan sets the severities the case may take and the team's reply target,
-- which were read from the person's own account.
--
-- Additive: one nullable column with no default, so no row is rewritten, and a
-- case filed before it reads its project's account, else the person's own. The
-- release before this migration runs unchanged against it.

-- AlterTable
ALTER TABLE "support_tickets" ADD COLUMN     "billingAccountId" TEXT;
