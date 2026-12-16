-- CreateTable
CREATE TABLE IF NOT EXISTS "project_approval_channels" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "slackEnabled" BOOLEAN NOT NULL DEFAULT false,
    "slackChannelId" TEXT,
    "slackBotTokenEnc" TEXT,
    "slackSigningSecretEnc" TEXT,
    "discordEnabled" BOOLEAN NOT NULL DEFAULT false,
    "discordChannelId" TEXT,
    "discordBotTokenEnc" TEXT,
    "discordPublicKey" TEXT,
    "discordUserMap" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_approval_channels_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "project_approval_channels_projectId_key" ON "project_approval_channels"("projectId");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'project_approval_channels_projectId_fkey') THEN
    ALTER TABLE "project_approval_channels" ADD CONSTRAINT "project_approval_channels_projectId_fkey"
      FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
