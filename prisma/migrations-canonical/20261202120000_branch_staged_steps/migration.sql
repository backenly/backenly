-- Preview branches stage row security and function code for their merge.
--
--   workspace_branch_steps  one row per change other than schema staged on a
--                           branch, in order: row security that set_rls or
--                           add_rls installed on the branch, or function code
--                           that deploy_code checked and kept for the merge
--                           (functions do not run on a branch). A merge
--                           replays them after the branch's schema statements,
--                           inside the same governed change, and an approved
--                           merge is pinned to each one's digest.
--
-- Additive: no existing table, column or row changes. The application that
-- predates this migration never reads the table, so the migration can run
-- before the release that uses it and survives a rollback.

-- CreateTable
CREATE TABLE "workspace_branch_steps" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "tool" TEXT NOT NULL,
    "args" JSONB NOT NULL,
    "shown" JSONB NOT NULL,
    "digest" TEXT NOT NULL,
    "stagedBy" TEXT NOT NULL,
    "apiKeyId" TEXT,
    "stagedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_branch_steps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "workspace_branch_steps_branchId_seq_key" ON "workspace_branch_steps"("branchId", "seq");

-- AddForeignKey
ALTER TABLE "workspace_branch_steps" ADD CONSTRAINT "workspace_branch_steps_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "workspace_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A staged step is what a person reads before approving a merge, and who
-- staged it. The approval pins each step's digest, and these triggers keep
-- the row itself as it was written, whatever issues the statement: no step is
-- ever edited, and none is deleted while its branch exists. A step goes only
-- with its branch's row (its project's deletion).
--
-- `prisma db push` does not create triggers. Tests that depend on them install
-- this section from this file (tests/integration/branch-staged-rls-and-functions.spec.ts).

-- BEGIN branch step guard
CREATE OR REPLACE FUNCTION "workspace_branch_steps_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' OR EXISTS (SELECT 1 FROM "workspace_branches" WHERE "id" = OLD."branchId") THEN
    RAISE EXCEPTION 'workspace_branch_steps is write-once: staged step % cannot be changed or removed', OLD."id"
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "workspace_branch_steps_guard" ON "workspace_branch_steps";
CREATE TRIGGER "workspace_branch_steps_guard"
  BEFORE UPDATE OR DELETE ON "workspace_branch_steps"
  FOR EACH ROW EXECUTE FUNCTION "workspace_branch_steps_guard"();
-- END branch step guard
