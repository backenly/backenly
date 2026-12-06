/**
 * Storage Lifecycle Cleanup Cron Job
 * 
 * AUTOMATIC EXECUTION:
 * - Runs daily at 2:00 AM UTC
 * - No manual intervention required
 * - No UI access
 * 
 * Triggered by:
 * - Vercel Cron (production)
 * - Manual curl for testing
 * 
 * Auth: CRON_SECRET environment variable
 */

import { NextRequest, NextResponse } from 'next/server'
import { isCronRequest } from '@/lib/security/cron-auth'
import { runLifecycleCleanup, getStorageHealth, STORAGE_SOFT_DELETE_RETENTION_DAYS } from '@/lib/storage/storage-lifecycle'
import { s3LocationFor } from '@/lib/services/s3-config'
import { serviceRegion } from '@/lib/data-plane/serving'
import { prisma } from '@/lib/db'
import { getFleetScheduler } from '@/lib/edition'
import { reconcileStorageObjects } from '@/lib/storage/object-metadata'

/**
 * The projects this sweep covers, with the fields it reports on.
 *
 * WHICH projects comes from FleetScheduler -- single-tenant answers with THE
 * project, Cloud with its estate. The fields come from a read scoped to those
 * ids, because FleetScheduler answers "which projects" and is deliberately not
 * a project data service: giving it a `select` would make it a Prisma client
 * with extra steps, and the public product would be back to knowing how to
 * query the fleet.
 */
async function sweepTargets() {
  const targets = await getFleetScheduler().maintenanceTargets()
  return prisma.project.findMany({
    where: { id: { in: targets.map(t => t.id) } },
    select: { id: true, name: true, storageUsed: true, securityMode: true },
  })
}

export const dynamic = 'force-dynamic'
export const maxDuration = 300 // 5 minutes

/**
 * POST /api/cron/storage-cleanup
 * 
 * Automatic storage lifecycle cleanup
 * 
 * Security:
 * - Requires CRON_SECRET header
 * - Only accessible via cron or admin
 */
function verifyCronAuth(request: NextRequest): boolean {
  return isCronRequest(request)
}

export async function POST(request: NextRequest) {
  if (!verifyCronAuth(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    
    console.log('[Storage Cron] Starting automatic lifecycle cleanup...')

    // This region's bucket, swept for this region's projects only: each region
    // keeps its projects' files in its own bucket, which its own sweep cleans
    // (safety rule 3 in lib/storage/storage-lifecycle.ts).
    const region = serviceRegion()
    const { client, bucket } = s3LocationFor(region)

    // Run cleanup
    const result = await runLifecycleCleanup(client, bucket, {
      softDeleteRetentionDays: STORAGE_SOFT_DELETE_RETENTION_DAYS,
      dryRun: false,
      region,
    })
    
    // Health for every project this sweep covers.
    const projects = await sweepTargets()
    
    const healthChecks = await Promise.all(
      projects.map(async (project) => {
        const health = await getStorageHealth(project.id)
        return {
          projectId: project.id,
          projectName: project.name,
          ...health,
        }
      })
    )
    
    // A customer-managed project's own record of its files (storage_objects,
    // lib/storage/object-metadata.ts) brought back in step with storage_files:
    // a write the upload could not make, a file this sweep removed for good.
    const storageObjects = { reconciled: 0, failed: 0 }
    for (const project of projects.filter((p) => p.securityMode === 'customer')) {
      try {
        const repaired = await reconcileStorageObjects(project.id)
        if (repaired) storageObjects.reconciled++
      } catch (err: any) {
        storageObjects.failed++
        console.error(`[Storage Cron] storage_objects reconciliation failed for ${project.id}:`, err?.message ?? err)
      }
    }

    // Alert on critical issues
    const criticalProjects = healthChecks.filter(
      h => h.quotaUsage > 90 || h.inconsistencies.length > 0
    )
    
    if (criticalProjects.length > 0) {
      console.warn('[Storage Cron] Critical storage issues detected:', criticalProjects)
      
      // TODO: Send alert notifications
      // - Email to admins
      // - Slack webhook
      // - Monitoring dashboard
    }
    
    console.log('[Storage Cron] Cleanup complete:', {
      ...result,
      projectsScanned: projects.length,
      criticalProjects: criticalProjects.length,
    })
    
    return NextResponse.json({
      success: true,
      cleanup: {
        deletedSoftDeletes: result.deletedSoftDeletes,
        deletedOrphans: result.deletedOrphans,
        deletedIncomplete: result.deletedIncomplete,
        totalBytesFreed: result.totalBytesFreed.toString(),
        errors: result.errors,
      },
      storageObjects,
      health: {
        projectsScanned: projects.length,
        criticalProjects: criticalProjects.length,
        issues: criticalProjects.map(p => ({
          project: p.projectName,
          quotaUsage: `${p.quotaUsage}%`,
          inconsistencies: p.inconsistencies,
        })),
      },
    })
  } catch (error: any) {
    console.error('[Storage Cron] Failed:', error)
    
    return NextResponse.json(
      {
        success: false,
        error: error.message,
      },
      { status: 500 }
    )
  }
}

/**
 * GET /api/cron/storage-cleanup
 * 
 * Health check endpoint
 */
export async function GET(request: NextRequest) {
  if (!verifyCronAuth(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    
    // Get health for every project this sweep covers.
    const projects = await sweepTargets()
    
    const health = await Promise.all(
      projects.map(async (project) => ({
        projectId: project.id,
        projectName: project.name,
        storageUsed: project.storageUsed.toString(),
        ...(await getStorageHealth(project.id)),
      }))
    )
    
    return NextResponse.json({
      totalProjects: projects.length,
      projects: health,
    })
  } catch (error: any) {
    return NextResponse.json(
      { error: error.message },
      { status: 500 }
    )
  }
}
