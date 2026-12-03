-- How many days an end user's session lasts before they must sign in again,
-- however often it is refreshed (lib/auth/end-user-sessions.ts). NULL means the
-- project set none: no limit, or 30 days on a project whose migrations manage
-- its security.
--
-- Additive: one nullable column, so no row is rewritten and every existing
-- project keeps sessions with no limit, as before sessions existed. The
-- release before this migration runs unchanged against it.

-- AlterTable
ALTER TABLE "project_auth_configs" ADD COLUMN     "sessionLifetimeDays" INTEGER;
