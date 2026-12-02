-- How many days an end user's session lasts before they must sign in again,
-- however often it is refreshed (lib/auth/end-user-sessions.ts). NULL means the
-- default, 30 days.
--
-- Additive: one nullable column, so no row is rewritten and every existing
-- project keeps the default. The release before this migration runs unchanged
-- against it.

-- AlterTable
ALTER TABLE "project_auth_configs" ADD COLUMN     "sessionLifetimeDays" INTEGER;
