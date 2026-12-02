-- Whether a project's own PostgreSQL functions may be called over HTTP,
-- POST /v1/{projectId}/rpc/{fn} (lib/postgrest/rpc.ts).
--
-- Additive: one boolean with a constant default, so no row is rewritten and
-- every existing project reads off, which is how it behaves today. The release
-- before this migration runs unchanged against it.

-- AlterTable
ALTER TABLE "projects" ADD COLUMN     "rpcEnabled" BOOLEAN NOT NULL DEFAULT false;

-- A project whose migrations already manage its security takes calls, as
-- switching to that mode now turns RPC on (lib/security/security-mode.ts).
-- Rewrites only those rows.
UPDATE "projects" SET "rpcEnabled" = true WHERE "securityMode" = 'customer';
