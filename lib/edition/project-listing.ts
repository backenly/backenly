/**
 * The one `select` every project listing uses.
 *
 * Shared by both lifecycle implementations so a field added for the dashboard
 * cannot appear on Cloud and be missing on self-host, which is the shape of bug
 * that only ever shows up in the edition nobody is looking at.
 */
export const PROJECT_LIST_SELECT = {
  id: true,
  name: true,
  slug: true,
  description: true,
  userId: true,
  publicEnabled: true,
  projectStatus: true,
  deployedAt: true,
  environment: true,
  apiUrlDev: true,
  apiUrlStaging: true,
  apiUrlProd: true,
  storageUsed: true,
  storageLimit: true,
  maxFileSize: true,
  maxFilesPerBucket: true,
  createdAt: true,
  updatedAt: true,
  // So the chooser can mark a paused project before anyone opens it. Always
  // null on a self-hosted deployment, where nothing pauses.
  pausedAt: true,
  // Where the project's data lives (lib/regions.ts). Null is the home region,
  // which is every project on a self-hosted deployment.
  region: true,
  // When the project was last really used (lib/projects/activity.ts): runtime
  // traffic, an MCP call, a dashboard write, opening its console. Stamped at
  // most once an hour, so the console says "within the last hour", never
  // "12 min ago". The dashboard's "Last used"; updatedAt moves for autonomy and
  // the daily observer too, so it is not this.
  lastActivityAt: true,
  // The team that owns it, so the console's project switcher can list one
  // team's projects. Always null on a self-hosted deployment.
  organizationId: true,
  // Where it was moved in from, when an import made it (lib/import/jobs.ts).
  importedFrom: true,
  // Asked to be deleted, and when it is removed for good (lib/projects/deletion.ts).
  // Read so GET /api/projects can leave it out in every edition.
  deletedAt: true,
  purgeAfter: true,
  // Counted, never fetched: a listing needs the number of tables and functions,
  // not the rows. The usage columns (apiRequests, avgLatency, errorCount,
  // activeUsers, lastMetricsUpdate) are not read: nothing ever writes them, so
  // they could only answer 0 (production audit 2026-12-05, D15).
  _count: { select: { tables: true, workspaces: true, aiFunctions: true } },
} as const
