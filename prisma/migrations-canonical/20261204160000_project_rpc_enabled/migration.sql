-- Whether a project's own PostgreSQL functions may be called over HTTP,
-- POST /v1/{projectId}/rpc/{fn} (lib/postgrest/rpc.ts).
--
-- Additive: one boolean with a constant default, so no row is rewritten and
-- every existing project reads off, which is how it behaves today. The release
-- before this migration runs unchanged against it.

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "rpcEnabled" BOOLEAN NOT NULL DEFAULT false;
