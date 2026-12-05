export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { z } from 'zod'
import { withAuth } from '@/lib/auth/route-protection'
import { deleteProjectCompletely } from '@/lib/projects/delete'
import { CONFIRMATION_REQUIRED, confirmationOf, reauthRefusal, signedInRecently } from '@/lib/auth/recent-sign-in'
import { isUnfinishedImport, requestProjectDeletion } from '@/lib/projects/deletion'
import { LifecycleBusyError } from '@/lib/projects/pause-lifecycle'
import { canAdministerProject, canWriteProject } from '@/lib/edition/guard'
import { getProjectResolver, ProjectResolutionError, projectRoleFields, type ProjectRoleFields } from '@/lib/edition'
import { getProjectQuota } from '@/lib/services/storageQuota'
import { resolvePublicBaseUrl } from '@/lib/services/public-url'
import { isRegionError, regionApiOrigin, regionOfRecord } from '@/lib/data-plane/regional'

// Usage figures (storageUsed, apiRequests, activeUsers, ...) are measured by the
// server and are deliberately NOT accepted here. They used to be, which let any
// project writer set storageUsed to 0 and upload past the plan's quota. Zod
// strips unknown keys, so a client that still sends them is ignored, not refused.
const updateProjectSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().optional().nullable(),
  environment: z.enum(['development', 'staging', 'production']).optional(),
  apiUrlDev: z.string().url().optional().nullable(),
  apiUrlStaging: z.string().url().optional().nullable(),
  apiUrlProd: z.string().url().optional().nullable(),
})

// The response is the client's Project type (lib/api/projects.ts), BUILT FROM
// AN EXPLICIT SELECT — never a spread of the raw row. The raw row carries the
// project's end-user JWT signing secret (jwtSecret, frequently plaintext),
// the domain verification token and other internals, and this route answers
// to every VIEWER: spreading the row handed each of them the key that signs
// any end user's identity. The secret must not even leave the database layer.
const PROJECT_RESPONSE_SELECT = {
  id: true,
  name: true,
  description: true,
  userId: true,
  projectStatus: true,
  // Why the last publish failed, already sanitized (lib/deployment/go-live.ts).
  // The Deploy page shows it under "The last publish failed", also after a reload.
  deploymentError: true,
  deployedAt: true,
  environment: true,
  apiUrlDev: true,
  apiUrlStaging: true,
  apiUrlProd: true,
  apiRequests: true,
  avgLatency: true,
  errorCount: true,
  storageUsed: true,
  maxFileSize: true,
  maxFilesPerBucket: true,
  activeUsers: true,
  lastMetricsUpdate: true,
  createdAt: true,
  updatedAt: true,
  pausedAt: true,
  // Where the project's data lives (lib/regions.ts); null is the home region.
  region: true,
  _count: { select: { tables: true, workspaces: true } },
} as const

type ProjectResponseRow = {
  storageUsed: bigint
  maxFileSize: bigint
  apiRequests: number
  avgLatency: number
  errorCount: number
  activeUsers: number
  lastMetricsUpdate: Date | null
  region: string | null
  _count: { tables: number; workspaces: number }
} & Record<string, unknown>

/**
 * Where to call this project's API, in the region its data is in. Null when
 * this server has no API address for that region: the console then shows none,
 * rather than the home address, which customers would copy and keep.
 */
function apiBaseUrl(projectId: string, recordedRegion: string | null, homeOrigin: string, version: 'v1' | 'v2' = 'v1'): string | null {
  try {
    const origin = regionApiOrigin(regionOfRecord(projectId, recordedRegion), homeOrigin, { projectId })
    return `${origin}/api/${version}/${projectId}`
  } catch (err) {
    if (isRegionError(err)) return null
    throw err
  }
}

async function serializeProject(project: ProjectResponseRow, projectId: string, homeOrigin: string) {
  const { _count, ...fields } = project
  return {
    ...fields,
    apiBaseUrl: apiBaseUrl(projectId, project.region, homeOrigin),
    // The REST API's base: {restBaseUrl}/{table}, in PostgREST's grammar. /db
    // under apiBaseUrl is kept for existing apps only (lib/api/v1/deprecation.ts).
    restBaseUrl: apiBaseUrl(projectId, project.region, homeOrigin, 'v2'),
    storageUsed: Number(project.storageUsed),
    // The plan's effective cap, not the unused Project.storageLimit column.
    storageLimit: Number((await getProjectQuota(projectId)).limit),
    maxFileSize: Number(project.maxFileSize),
    metrics: {
      totalFunctions: 0, // Functions feature removed
      totalTables: _count.tables,
      totalWorkspaces: _count.workspaces,
      apiRequests: project.apiRequests,
      avgLatency: project.avgLatency,
      errorCount: project.errorCount,
      storageUsed: Number(project.storageUsed),
      activeUsers: project.activeUsers,
      lastMetricsUpdate: project.lastMetricsUpdate,
    },
  }
}

// GET /api/projects/[id] - Get a single project, and what the caller may do in it
export const GET = withAuth(async (
  request: NextRequest,
  { user }
) => {
  const url = new URL(request.url)
  const pathParts = url.pathname.split('/')
  const projectId = pathParts[pathParts.length - 1]

  try {
    // Authorize first, then fetch. The fetch below deliberately carries no
    // userId predicate: re-adding one would restore owner-only access after the
    // organization-aware check has already granted it, which is the exact
    // defect this migration exists to remove.
    //
    // One resolution answers both questions the console asks: may this caller
    // see the project (canAccessProject is this same call held at VIEWER), and
    // with what authority. It is the resolver every permission check in
    // lib/edition/guard.ts consults, so the role the console hides controls by
    // is the role the server enforces. A refusal stays a 404, as before, so it
    // never confirms to a stranger that the project exists.
    let access: ProjectRoleFields
    try {
      access = projectRoleFields(await getProjectResolver().resolveForUser(user.userId, projectId))
    } catch (err) {
      if (!(err instanceof ProjectResolutionError)) throw err
      return NextResponse.json(
        {
          success: false,
          error: 'Project not found or access denied',
        },
        { status: 404 }
      )
    }

    const found = await prisma.project.findUnique({
      where: { id: projectId },
      select: { ...PROJECT_RESPONSE_SELECT, deletedAt: true, purgeAfter: true },
    })

    if (!found) {
      return NextResponse.json(
        {
          success: false,
          error: 'Project not found or access denied',
        },
        { status: 404 }
      )
    }

    // Asked to be deleted (lib/projects/deletion.ts): gone from the console
    // until it is restored, said to those who may see it.
    const { deletedAt, purgeAfter, ...project } = found
    if (deletedAt) {
      return NextResponse.json(
        {
          success: false,
          error: `This project was deleted. Restore it from the Projects page until ${(purgeAfter ?? deletedAt).toISOString().slice(0, 10)}, when it is removed for good.`,
          code: 'PROJECT_DELETED',
        },
        { status: 404 }
      )
    }

    return NextResponse.json({
      success: true,
      // role, canWrite, canAdminister and organizationId ride with the project
      // (useProjectRole, lib/hooks/useProjectRole.ts). Only this read carries
      // them; PUT answers the project alone.
      data: { ...(await serializeProject(project, projectId, resolvePublicBaseUrl(request))), ...access },
    })
  } catch (error: any) {
    console.error('Error fetching project:', error)
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to fetch project',
        message: error.message,
      },
      { status: 500 }
    )
  }
});

// PUT /api/projects/[id] - Update a project
export const PUT = withAuth(async (
  request: NextRequest,
  { user }
) => {
  const url = new URL(request.url)
  const pathParts = url.pathname.split('/')
  const projectId = pathParts[pathParts.length - 1]

  try {
    const body = await request.json()
    const validatedData = updateProjectSchema.parse(body)

    // Check if project exists and user owns it
    if (!(await canWriteProject(user.userId, projectId))) {
      return NextResponse.json(
        {
          success: false,
          error: 'Project not found or access denied',
        },
        { status: 404 }
      )
    }

    // Prepare update data
    const updateData: any = {}
    if (validatedData.name !== undefined) updateData.name = validatedData.name
    if (validatedData.description !== undefined) updateData.description = validatedData.description
    if (validatedData.environment !== undefined) updateData.environment = validatedData.environment
    if (validatedData.apiUrlDev !== undefined) updateData.apiUrlDev = validatedData.apiUrlDev
    if (validatedData.apiUrlStaging !== undefined) updateData.apiUrlStaging = validatedData.apiUrlStaging
    if (validatedData.apiUrlProd !== undefined) updateData.apiUrlProd = validatedData.apiUrlProd

    const project = await prisma.project.update({
      where: { id: projectId },
      data: updateData,
      select: PROJECT_RESPONSE_SELECT,
    })

    return NextResponse.json({
      success: true,
      data: await serializeProject(project, projectId, resolvePublicBaseUrl(request)),
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          success: false,
          error: 'Validation error',
          details: error.errors,
        },
        { status: 400 }
      )
    }

    console.error('Error updating project:', error)
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to update project',
        message: error.message,
      },
      { status: 500 }
    )
  }
});

// DELETE /api/projects/[id] - Delete a project
export const DELETE = withAuth(async (
  request: NextRequest,
  { user }
) => {
  const url = new URL(request.url)
  const pathParts = url.pathname.split('/')
  const projectId = pathParts[pathParts.length - 1]

  try {
    // ADMIN, and the single most consequential widening in this migration:
    // deleting a project was owner-only and is now reachable by an organization
    // ADMIN or OWNER. It is irreversible and takes the workspace schemas,
    // backups and storage objects with it, so it is held a full rank above an
    // ordinary write and a DEVELOPER cannot reach it. Covered by a dedicated
    // role matrix in __tests__/auth/project-delete-authorization.test.ts.
    //
    // The 404 is kept for a denial as well as a miss, so refusing to delete
    // does not confirm to a stranger that the project exists.
    if (!(await canAdministerProject(user.userId, projectId))) {
      return NextResponse.json(
        {
          success: false,
          error: 'Project not found or access denied',
        },
        { status: 404 }
      )
    }

    const project = await prisma.project.findUnique({
      where: { id: projectId },
    })

    if (!project) {
      return NextResponse.json(
        {
          success: false,
          error: 'Project not found or access denied',
        },
        { status: 404 }
      )
    }

    // Nothing here can be undone, so the caller says which project it means,
    // by name, and has signed in within the last ten minutes
    // (lib/auth/recent-sign-in.ts). Both are checked after access, so neither
    // answer tells a stranger the project exists.
    if ((await confirmationOf(request)) !== project.name) {
      return NextResponse.json(
        {
          success: false,
          error: `Deleting a project needs its name as confirmation. Send {"confirm": ${JSON.stringify(project.name)}} in the request body.`,
          code: CONFIRMATION_REQUIRED,
        },
        { status: 400 }
      )
    }
    if (!signedInRecently(user.signedInAt)) {
      return reauthRefusal('this project', user.user)
    }

    // A project an import made and never finished goes at once, as it always
    // did: deleteProjectCompletely drops every schema it owns and its rows in
    // one transaction, then its backups and storage objects.
    if (await isUnfinishedImport(projectId)) {
      await deleteProjectCompletely(projectId)
      return NextResponse.json({ success: true, message: 'Project deleted' })
    }

    // Any other is kept for seven days (lib/projects/deletion.ts): hidden,
    // refused at every door, its webhooks stopped, and removed for good by the
    // daily purge at `purgeAfter`.
    const deletion = await requestProjectDeletion(projectId, { kind: 'user', userId: user.userId, email: user.email })
    return NextResponse.json({
      success: true,
      message: `Project deleted. Restore it from the Projects page until ${deletion.purgeAfter.toISOString().slice(0, 10)}, when it is removed for good.`,
      purgeAfter: deletion.purgeAfter.toISOString(),
    })
  } catch (error: any) {
    if (error instanceof LifecycleBusyError) {
      return NextResponse.json(
        { success: false, error: 'The project is being paused or resumed right now. Try again in a moment.', code: error.code },
        { status: 409 }
      )
    }
    console.error('Error deleting project:', error)
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to delete project',
        message: error.message,
      },
      { status: 500 }
    )
  }
});

