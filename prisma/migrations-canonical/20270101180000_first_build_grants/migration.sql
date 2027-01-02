-- CreateTable
CREATE TABLE IF NOT EXISTS "first_build_grants" (
    "projectId" TEXT NOT NULL,
    "authorizedById" TEXT NOT NULL,
    "authorizedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'authorized',
    "startedAt" TIMESTAMP(3),
    "attemptedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "changeId" TEXT,
    "tables" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "first_build_grants_pkey" PRIMARY KEY ("projectId")
);

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'first_build_grants_projectId_fkey') THEN
    ALTER TABLE "first_build_grants" ADD CONSTRAINT "first_build_grants_projectId_fkey"
      FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
