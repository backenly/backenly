-- Six-digit email codes for end-user sign-in (lib/services/end-user-email-codes.ts):
-- whether a project offers them, and how many minutes a code lasts (5 to 15;
-- null is the default, 10).
--
-- Additive: a boolean with a constant default and a nullable integer, so no
-- row is rewritten and every existing project reads codes off, which is how it
-- behaves today. The release before this migration runs unchanged against it.

-- AlterTable
ALTER TABLE "project_auth_configs" ADD COLUMN     "emailCodesEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "emailCodeMinutes" INTEGER;
