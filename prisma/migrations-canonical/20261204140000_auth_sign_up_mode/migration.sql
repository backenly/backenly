-- Whether anyone may create an end-user account by signing up ('open', every
-- project until now) or only the project's own server through the admin users
-- API ('closed'; lib/services/end-user-signup-policy.ts).
--
-- Additive: one column with a constant default, so no row is rewritten and
-- every existing project reads 'open', which is how it behaves today. The
-- release before this migration runs unchanged against it.

-- AlterTable
ALTER TABLE "project_auth_configs" ADD COLUMN     "signUpMode" TEXT NOT NULL DEFAULT 'open';
