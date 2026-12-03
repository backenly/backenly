-- A branch merge records who wrote what it brought, apart from who merged it.
--
-- History credited a merge to the person who merged it alone: a table a
-- coding agent built on a branch with a teammate's key was listed under the
-- name of the person who approved the merge, naming neither the branch nor
-- the key (field report P9, lib/changes/authorship.ts).
--
--   workspace_branch_migrations."apiKeyId"     the agent's key a branch
--                                              migration was applied with,
--                                              null when the person applied it
--   workspace_branch_migrations."keyRecorded"  true on every row written from
--                                              this release on. False on a
--                                              row from before, including one
--                                              the previous release writes
--                                              after this migration: whether
--                                              an agent applied it is not
--                                              known, and History says so
--   backend_changes."authorship"               a merge's branch and authors,
--                                              each person and agent's key
--                                              once; null for every other
--                                              change
--
-- Additive: two nullable columns and one with a constant default, so no row
-- is rewritten, and the application that predates this migration never reads
-- them, so it runs unchanged against it and the migration survives a
-- rollback. The guard on backend_changes is replaced with one that also keeps
-- authorship as it was written, like the rest of a change's attribution; it
-- is otherwise the guard 20261018120000_backend_change_ledger installed.

-- AlterTable
ALTER TABLE "backend_changes" ADD COLUMN     "authorship" JSONB;

-- AlterTable
ALTER TABLE "workspace_branch_migrations" ADD COLUMN     "apiKeyId" TEXT,
ADD COLUMN     "keyRecorded" BOOLEAN NOT NULL DEFAULT false;

-- `prisma db push` does not create triggers. Tests that depend on the guard
-- install every migration's section, oldest first, as a migrated database
-- ran them (tests/helpers/change-ledger-guard.ts).

-- BEGIN backend change guard
CREATE OR REPLACE FUNCTION "backend_changes_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'applying' AND OLD."completedAt" IS NULL AND OLD."footprint" IS NULL THEN
      RETURN OLD;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "projects" WHERE "id" = OLD."projectId") THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'backend_changes is permanent: change % cannot be deleted', OLD."id"
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."projectId" IS DISTINCT FROM OLD."projectId"
     OR NEW."seq" IS DISTINCT FROM OLD."seq" OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."source" IS DISTINCT FROM OLD."source" OR NEW."title" IS DISTINCT FROM OLD."title"
     OR NEW."actorUserId" IS DISTINCT FROM OLD."actorUserId" OR NEW."apiKeyId" IS DISTINCT FROM OLD."apiKeyId"
     OR NEW."groupId" IS DISTINCT FROM OLD."groupId" OR NEW."parentId" IS DISTINCT FROM OLD."parentId"
     OR NEW."recoversId" IS DISTINCT FROM OLD."recoversId" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."authorship" IS DISTINCT FROM OLD."authorship" THEN
    RAISE EXCEPTION 'backend_changes: identity and attribution of change % are immutable', OLD."id"
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF OLD."completedAt" IS NOT NULL AND (
       NEW."checkpoint" IS DISTINCT FROM OLD."checkpoint" OR NEW."resultState" IS DISTINCT FROM OLD."resultState"
       OR NEW."footprint" IS DISTINCT FROM OLD."footprint" OR NEW."statements" IS DISTINCT FROM OLD."statements"
       OR NEW."steps" IS DISTINCT FROM OLD."steps" OR NEW."verification" IS DISTINCT FROM OLD."verification"
       OR NEW."checkpointHash" IS DISTINCT FROM OLD."checkpointHash" OR NEW."summary" IS DISTINCT FROM OLD."summary"
       OR NEW."risk" IS DISTINCT FROM OLD."risk" OR NEW."error" IS DISTINCT FROM OLD."error"
       OR NEW."completedAt" IS DISTINCT FROM OLD."completedAt") THEN
    RAISE EXCEPTION 'backend_changes: the evidence of change % is write-once', OLD."id"
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW."status" IS DISTINCT FROM OLD."status" AND NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('applying', 'verifying'), ('applying', 'failed'), ('applying', 'partially_applied'),
      ('applying', 'manual_intervention_required'),
      ('verifying', 'healthy'), ('verifying', 'unverified'), ('verifying', 'verification_failed'),
      ('verifying', 'manual_intervention_required'),
      ('healthy', 'recovering'), ('unverified', 'recovering'),
      ('partially_applied', 'recovering'), ('partially_applied', 'awaiting_approval'),
      ('partially_applied', 'manual_intervention_required'),
      ('verification_failed', 'recovering'), ('verification_failed', 'awaiting_approval'),
      ('verification_failed', 'manual_intervention_required'),
      ('awaiting_approval', 'recovering'), ('awaiting_approval', 'manual_intervention_required'),
      ('awaiting_approval', 'kept'),
      ('recovering', 'recovered'), ('recovering', 'restored'), ('recovering', 'recovery_failed'),
      ('recovering', 'healthy'), ('recovering', 'unverified'), ('recovering', 'partially_applied'),
      ('recovering', 'verification_failed'), ('recovering', 'awaiting_approval'),
      ('recovering', 'manual_intervention_required'), ('recovering', 'kept'),
      ('recovery_failed', 'recovering'), ('recovery_failed', 'manual_intervention_required'),
      ('manual_intervention_required', 'recovering'), ('manual_intervention_required', 'kept'),
      ('kept', 'recovering'),
      ('restored', 'healthy')
    ) AS t(from_status, to_status)
    WHERE t.from_status = OLD."status" AND t.to_status = NEW."status"
  ) THEN
    RAISE EXCEPTION 'backend_changes: change % cannot move from % to %', OLD."id", OLD."status", NEW."status"
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- END backend change guard
