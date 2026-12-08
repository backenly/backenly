-- When a webhook endpoint's owner was told it is failing, cleared by its next
-- successful delivery: one notice per outage instead of one per failed event
-- (lib/webhooks/outage.ts).
--
-- Each delivery that gave up made its own notice and email, so an endpoint down
-- for three hours at two events a minute sent hundreds (production audit
-- 2026-12-05, J1). The first delivery to give up now claims this column, and
-- only that one tells the owner.
--
-- Additive only: one nullable column with no default, so no row is rewritten
-- and every endpoint reads as not failing. The application that predates this
-- migration never reads or writes it and keeps working unchanged.

-- AlterTable
ALTER TABLE "webhooks" ADD COLUMN     "failureNoticeAt" TIMESTAMP(3);
