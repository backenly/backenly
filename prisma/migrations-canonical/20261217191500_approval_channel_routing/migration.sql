-- AlterTable
ALTER TABLE "project_approval_channels" ADD COLUMN IF NOT EXISTS "discordAutonomyChannelId" TEXT,
ADD COLUMN IF NOT EXISTS "discordHighRiskChannelId" TEXT,
ADD COLUMN IF NOT EXISTS "slackAutonomyChannelId" TEXT,
ADD COLUMN IF NOT EXISTS "slackHighRiskChannelId" TEXT;
