-- The PostgreSQL role a project's own SQL functions run as
-- (scripts/sql/sql-functions.sql). Random, made with the project's first
-- function, so every existing project reads null.
--
-- Additive: one nullable column and its unique index, so no row is rewritten
-- and the release before this migration runs unchanged against it.

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "sqlFunctionRole" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "projects_sqlFunctionRole_key" ON "projects"("sqlFunctionRole");
