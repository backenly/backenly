-- Who writes a project's access rules (lib/security/security-mode.ts):
-- 'managed', Backenly, as for every project until now, or 'customer', the
-- project's own migrations, whose grants, policies and column defaults no
-- automation then changes.
--
-- Additive: one column with a constant default, so no row is rewritten
-- (PostgreSQL 11 and later) and every existing project reads 'managed', which
-- is what it is. The release before this migration runs unchanged against it.

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "securityMode" TEXT NOT NULL DEFAULT 'managed';
