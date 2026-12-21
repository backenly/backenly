/**
 * Go-Live: Shared deployment function
 *
 * Transitions a project from PRIVATE -> DEPLOYING -> LIVE.
 * If already LIVE, creates a new versioned deployment snapshot.
 *
 * Used by:
 *  - app/api/projects/[id]/go-live/route.ts  (button click)
 *  - app/api/projects/[id]/execute/route.ts  (AI chat: "deploy my backend")
 *  - lib/ai/minimal-executor.ts              (TRIGGER_DEPLOY action)
 *
 * Phase 5: All deploys now run through the readiness gate first.
 */

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { scoreReadiness, formatReadinessReport } from '@/lib/deployment/readiness-scorer'
import type { ReadinessReport } from '@/lib/deployment/readiness-scorer'
import { sanitizeDiagnostic } from '@/lib/errors/diagnostic-sanitize'
import { isCrudExposable, listExposedTables } from '@/lib/mcp/schema-introspection'
import { initialPublishSummary, liveTableNames, tableFingerprints, updateSummary } from '@/lib/deployment/published-tables'

export interface GoLiveResult {
  kind: 'deployed'
  success: true
  publicUrl: string
  alreadyLive: boolean
  version: number
  /** True when nothing changed since the last publish — no new version was created. */
  noChanges?: boolean
}

export interface GoLiveConfirmation {
  kind: 'confirmation'
  success: true
  requiresConfirmation: true
  message: string
  /** Version that will be created on confirm. */
  willBeVersion: number
  /** Readiness score for visibility. */
  readinessScore: number
}

export interface GoLiveError {
  kind: 'error'
  success: false
  error: string
  /** Present when deployment was blocked by the readiness gate */
  readinessReport?: ReadinessReport
}

export interface GoLiveOptions {
  /**
   * `confirmedBy` only — without `force:true` the engine will return a
   * confirmation prompt (`requiresConfirmation: true`) after running the
   * readiness gate. The UI button is the one path that should pass
   * `force:true` on first call (the click itself is the confirmation).
   */
  /**
   * How the deploy was authorised, recorded on its audit row with `userId`.
   * APPROVAL: a person approved an agent's exact call; `userId` is that person.
   */
  confirmedBy?: 'UI' | 'CHAT' | 'API' | 'APPROVAL'
  /** Skip the second-layer "Type DEPLOY" prompt. */
  force?: boolean
  /**
   * An agent's publish on a protected production (one a person approved from
   * its request, or an agent's own call): readiness applies none of the fixes
   * that change row security or function code (ReadinessOptions.rulesHeld).
   */
  rulesHeld?: boolean
}

export async function goLive(
  projectId: string,
  userId: string,
  options: GoLiveOptions = {},
): Promise<GoLiveResult | GoLiveError | GoLiveConfirmation> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      name: true,
      slug: true,
      projectStatus: true,
      publicUrl: true,
      userId: true,
      activeGraphId: true,
      authManifest: true,
    },
  })

  if (!project) {
    return { kind: 'error', success: false, error: 'Project not found' }
  }

  if (!project.activeGraphId) {
    return { kind: 'error', success: false, error: 'Cannot deploy: project has no backend state configured' }
  }

  // ─── Empty-Backend Guard ───────────────────────────────────────────────────
  // Refuse to deploy if no backend features (tables, APIs, auth) exist.
  // This prevents the "Backend is live" card from appearing when the AI
  // accidentally triggers deploy (e.g. a build prompt containing "deploy-ready").
  const tableCount = await prisma.table.count({ where: { projectId } })
  const apiCount = (await listExposedTables(projectId)).filter((table) => isCrudExposable(table.name)).length
  // As every other surface reads it (lib/services/auth-status.ts).
  const { isEndUserAuthEnabled } = await import('@/lib/services/auth-status')
  const hasAuth = await isEndUserAuthEnabled(projectId, project.authManifest)

  if (tableCount === 0 && apiCount === 0 && !hasAuth) {
    return {
      kind: 'error',
      success: false,
      error:
        'Nothing to publish yet: this backend has no tables, APIs or auth. ' +
        'Create them first — from your coding agent over MCP, or in the Database section — then publish.',
    }
  }

  // ─── Phase 5: Readiness Gate ───────────────────────────────────────────────
  // Run all readiness checks. Safe auto-fixes are applied first (JWT generation,
  // RLS policies), then blocking issues are evaluated.
  // A publish a person approved from an agent's request on a protected
  // production applies no fix its card did not list: the rules readiness would
  // add to tables without any, and the placeholder functions it would switch
  // off, are left for a person, and the report says so (rulesHeld).
  const readinessReport = await scoreReadiness(projectId, { autoFix: true, ...(options.rulesHeld ? { rulesHeld: true } : {}) })

  if (!readinessReport.ready) {
    const summary = formatReadinessReport(readinessReport)
    return {
      kind: 'error',
      success: false,
      error: `Deployment blocked — readiness score ${readinessReport.score}/100. ${readinessReport.blockers.length} blocking issue${readinessReport.blockers.length > 1 ? 's' : ''} must be resolved.\n\n${summary}`,
      readinessReport,
    }
  }
  // ──────────────────────────────────────────────────────────────────────────

  // ─── Confirmation Gate ─────────────────────────────────────────────────────
  // The brain calls goLive() with force:false → returns a "Type DEPLOY"
  // prompt the chat must surface. The UI button calls with force:true (the
  // click itself counts as the confirmation). This mirrors the
  // connectFrontend pattern — second-layer safety on a production-affecting
  // action.
  if (!options.force) {
    const latestVersion = await prisma.deployment.findFirst({
      where: { projectId, environment: 'live', status: 'live', version: { not: null } },
      orderBy: { version: 'desc' },
      select: { version: true },
    })
    const willBeVersion = (latestVersion?.version ?? 0) + 1
    const wasAlreadyLive = project.projectStatus === 'LIVE'

    const featureLines: string[] = []
    if (tableCount > 0) featureLines.push(`• ${tableCount} table${tableCount === 1 ? '' : 's'}\n`)
    if (apiCount > 0) featureLines.push(`• ${apiCount} API${apiCount === 1 ? '' : 's'}\n`)
    if (hasAuth) featureLines.push(`• Authentication enabled\n`)

    return {
      kind: 'confirmation',
      success: true,
      requiresConfirmation: true,
      willBeVersion,
      readinessScore: readinessReport.score,
      message:
        `You're about to ${wasAlreadyLive ? `publish v${willBeVersion}` : 'go live'}:\n\n` +
        featureLines.join('') +
        `• Readiness: ${readinessReport.score}/100\n` +
        (wasAlreadyLive
          ? `• Replaces the currently-live deployment\n\n`
          : `• First deploy — your backend will become publicly callable\n\n`) +
        `Type DEPLOY to confirm.`,
    }
  }
  // ──────────────────────────────────────────────────────────────────────────

  // Determine public URL
  const projectSlug = project.slug || `project-${projectId.slice(0, 8)}`
  const appUrl =
    process.env.NEXT_PUBLIC_APP_URL ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null) ||
    (process.env.RAILWAY_PUBLIC_DOMAIN
      ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
      : null) ||
    'http://localhost:3000'
  const publicUrl = project.publicUrl || `${appUrl}/api/v1/${projectId}`

  // If already LIVE, create a new versioned deployment (publish update)
  if (project.projectStatus === 'LIVE') {
    return await publishUpdate(projectId, userId, publicUrl, project.activeGraphId, options.confirmedBy)
  }

  // First-time publish: PRIVATE → DEPLOYING → LIVE
  await prisma.project.update({
    where: { id: projectId },
    data: { projectStatus: 'DEPLOYING' },
  })

  try {
    // v1 records the catalog it published, like every later version, so an
    // identical publish right after going live is a truthful no-op instead of
    // a second version that changes nothing.
    const catalog = await liveCatalog(projectId)
    const catalogSchemaHash = catalog.hash
    const result = await prisma.$transaction(async (tx) => {
      // Validate project has a backend graph
      const projectWithGraph = await tx.project.findUnique({
        where: { id: projectId },
        include: { activeGraph: true },
      })

      if (!projectWithGraph?.activeGraph) {
        throw new Error('Cannot deploy: project has no backend state configured')
      }

      // The tables this publish puts live, counted as the Deploy page counts
      // them (lib/deployment/published-tables.ts), never the graph's entities.
      const changeSummary = initialPublishSummary(Object.keys(catalog.tables).length)

      // Set project LIVE
      await tx.project.update({
        where: { id: projectId },
        data: {
          projectStatus: 'LIVE',
          isDeployed: true,
          deployedAt: new Date(),
          publicUrl,
          slug: projectSlug,
          deploymentError: null,
          publicEnabled: true,
        },
      })

      // Create deployment record (version 1)
      await tx.deployment.create({
        data: {
          id: `deploy_${Date.now()}_${Math.random().toString(36).substring(7)}`,
          projectId,
          provider: 'backenly-managed',
          environment: 'live',
          status: 'live',
          url: publicUrl,
          completedAt: new Date(),
          version: 1,
          graphSnapshotId: project.activeGraphId,
          changeSummary,
          // What the next publish compares against: the hash decides "no
          // changes", the tables say which changed.
          config: { catalogSchemaHash, tables: catalog.tables },
        },
      })

      // Create audit log
      await tx.auditLog.create({
        data: {
          id: `audit_${Date.now()}_${Math.random().toString(36).substring(7)}`,
          projectId,
          userId,
          action: 'GO_LIVE',
          type: 'deployment',
          details: JSON.stringify({
            publicUrl,
            projectSlug,
            version: 1,
            triggerSource: options.confirmedBy ?? null,
            timestamp: new Date().toISOString(),
          }),
          timestamp: new Date(),
        },
      })

      return { publicUrl, tablesUpdated: Object.keys(catalog.tables).length }
    })

    void import('@/lib/approvals/channels/alerts').then(({ notifyDeployPublished }) =>
      notifyDeployPublished({ projectId, version: 1, tablesUpdated: result.tablesUpdated }).catch(() => {}),
    )

    return { kind: 'deployed', success: true, publicUrl: result.publicUrl, alreadyLive: false, version: 1 }
  } catch (err: any) {
    // Roll back status to FAILED
    await prisma.project.update({
      where: { id: projectId },
      data: {
        projectStatus: 'FAILED',
        deploymentError: sanitizeDiagnostic(err) || 'Deployment failed',
      },
    })
    return { kind: 'error', success: false, error: sanitizeDiagnostic(err) || 'Deployment failed' }
  }
}

/**
 * Fingerprint of the LIVE catalog, recorded on every published version so the
 * next publish can tell "nothing changed" from "changed". The MCP schema path
 * (apply_migration, the typed executors) changes real tables without moving
 * activeGraphId, so comparing graph pointers answered "Already up to date"
 * after an agent reshaped the schema. information_schema is ordered
 * (table_name, ordinal_position), so the hash is stable; generatedAt is
 * excluded because it changes on every read.
 */
async function liveCatalog(projectId: string): Promise<{ hash: string; tables: Record<string, string> }> {
  const { readWorkspaceSchema } = await import('@/lib/typegen/schema-reader')
  const [liveSchema, names] = await Promise.all([readWorkspaceSchema(projectId), liveTableNames(projectId)])
  return {
    hash: crypto
      .createHash('sha256')
      .update(JSON.stringify(liveSchema.tables))
      .digest('hex')
      .slice(0, 16),
    // The tables a publish puts live, each with a fingerprint of its shape, so
    // the next publish can say which were added, removed or changed.
    tables: tableFingerprints(names, liveSchema.tables),
  }
}

/**
 * Publish an update for an already-live project.
 * Creates a new versioned deployment snapshot pointing to the current activeGraphId.
 *
 * Exported for tests: the no-op decision below is behavior worth pinning
 * without driving the whole readiness gate.
 */
export async function publishUpdate(
  projectId: string,
  userId: string,
  publicUrl: string,
  activeGraphId: string,
  triggerSource?: GoLiveOptions['confirmedBy'],
): Promise<GoLiveResult | GoLiveError> {
  try {
    const catalog = await liveCatalog(projectId)
    const catalogSchemaHash = catalog.hash

    const result = await prisma.$transaction(async (tx) => {
      // Get next version number
      const latestDeployment = await tx.deployment.findFirst({
        where: {
          projectId,
          environment: 'live',
          status: 'live',
          version: { not: null },
        },
        orderBy: { version: 'desc' },
        select: { version: true, graphSnapshotId: true, config: true },
      })

      const nextVersion = (latestDeployment?.version || 0) + 1

      // "Already up to date" is claimed ONLY when the previous publish
      // recorded a catalog hash and the live catalog still matches it. A
      // deployment from before hashes were recorded cannot prove sameness,
      // and the honest default there is to record a new version — an extra
      // snapshot is harmless, while "up to date" over a changed schema is
      // the lie this replaces.
      const prevHash = (latestDeployment?.config as any)?.catalogSchemaHash
      if (prevHash && prevHash === catalogSchemaHash) {
        return { publicUrl, version: latestDeployment?.version || 1, noChanges: true }
      }

      // What changed, table by table, against the tables the last publish
      // recorded. The graph's entities said "Configuration updated" after an
      // agent's migration added a table, since migrations do not move it.
      const changeSummary = updateSummary((latestDeployment?.config as any)?.tables, catalog.tables)

      // Create new deployment version
      await tx.deployment.create({
        data: {
          id: `deploy_${Date.now()}_${Math.random().toString(36).substring(7)}`,
          projectId,
          provider: 'backenly-managed',
          environment: 'live',
          status: 'live',
          url: publicUrl,
          completedAt: new Date(),
          version: nextVersion,
          graphSnapshotId: activeGraphId,
          changeSummary,
          // What the next publish compares against: the hash decides "no
          // changes", the tables say which changed.
          config: { catalogSchemaHash, tables: catalog.tables },
        },
      })

      // Update deployedAt timestamp and ensure live flags are set
      await tx.project.update({
        where: { id: projectId },
        data: {
          deployedAt: new Date(),
          isDeployed: true,
          publicEnabled: true,
          publicUrl,
        },
      })

      // Audit log
      await tx.auditLog.create({
        data: {
          id: `audit_${Date.now()}_${Math.random().toString(36).substring(7)}`,
          projectId,
          userId,
          action: 'PUBLISH_UPDATE',
          type: 'deployment',
          details: JSON.stringify({
            publicUrl,
            version: nextVersion,
            graphSnapshotId: activeGraphId,
            changeSummary,
            triggerSource: triggerSource ?? null,
            timestamp: new Date().toISOString(),
          }),
          timestamp: new Date(),
        },
      })

      return { publicUrl, version: nextVersion, noChanges: false, tablesUpdated: Object.keys(catalog.tables).length }
    })

    if (!result.noChanges) {
      void import('@/lib/approvals/channels/alerts').then(({ notifyDeployPublished }) =>
        notifyDeployPublished({
          projectId,
          version: result.version || 1,
          tablesUpdated: result.tablesUpdated ?? 0,
        }).catch(() => {}),
      )
    }

    return {
      kind: 'deployed',
      success: true,
      publicUrl: result.publicUrl,
      alreadyLive: true,
      version: result.version || 1,
      noChanges: result.noChanges === true,
    }
  } catch (err: any) {
    console.error('[GO_LIVE] Publish update failed:', err)
    return { kind: 'error', success: false, error: sanitizeDiagnostic(err) || 'Publish update failed' }
  }
}
