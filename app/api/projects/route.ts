export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { withAuth } from '@/lib/auth/route-protection'
import { projectCreationVerdict, type CreationVerdict } from '@/lib/projects/creation-verdict'
import { recordProductEvent } from '@/lib/platform-signals'
import { sanitizeDiagnostic } from '@/lib/errors/diagnostic-sanitize'
import { assertWritable } from '@/lib/platform-controls'
import { assertAccountCanConsume } from '@/lib/platform-controls'
import { getProjectLifecycle } from '@/lib/edition'
import { ProjectCreationUnsupportedError } from '@/lib/projects/provision'
import { checkRequestedRegion } from '@/lib/regions'
import { authorizeFirstBuild } from '@/lib/branches/first-build'
import type { ProjectListEntry } from '@/lib/edition/types'

/**
 * THE PUBLIC PROJECT ROUTE
 * ========================
 * This route is public and deliberately thin. Which projects exist, who may see
 * them, and whether another may be created are edition questions, and they are
 * asked of ProjectLifecycle rather than answered here. Cloud's answers live in
 * the private overlay; a self-hosted deployment resolves its one project.
 *
 * What stayed: authentication, the founder kill switch, account standing, plan
 * enforcement, validation and serialisation. Those are public product policy
 * and they apply identically in both editions.
 *
 * What left: the organization attachment, the inline provisioning sequence and
 * the multi-project Prisma listing. The provisioning in particular was a second
 * complete implementation living in a route -- including a workspace block
 * pasted twice, whose second copy could only ever throw on the
 * `@@unique([projectId])` constraint and be swallowed by its own catch, logging
 * "Failed to create workspace" on every successful creation.
 */

// Validation schemas
const createProjectSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().optional(),
  environment: z.enum(['development', 'staging', 'production']).optional(),
  apiUrlDev: z.string().url().optional().nullable(),
  apiUrlStaging: z.string().url().optional().nullable(),
  apiUrlProd: z.string().url().optional().nullable(),
  userId: z.string().uuid(),
  // The organization to create it in (Cloud). Omitted: the creator's own.
  organizationId: z.string().uuid().optional().nullable(),
  // The Backenly Cloud region it should run in (lib/regions.ts). Omitted: the
  // home region. Only an open region is accepted.
  region: z.string().max(32).optional().nullable(),
  // The creator lets their agent's first build go live without a merge, while
  // the project is empty (lib/branches/first-build.ts). Only ever sent because
  // a person ticked it.
  authorizeFirstBuild: z.boolean().optional(),
})

/** BigInt does not survive JSON.stringify, and every listing carries four. */
function serializeProject(project: ProjectListEntry, user: { id: string; email: string; name: string | null }) {
  const { _count, ...rest } = project
  return {
    ...rest,
    storageUsed: project.storageUsed.toString(),
    storageLimit: project.storageLimit.toString(),
    maxFileSize: project.maxFileSize.toString(),
    maxFilesPerBucket: project.maxFilesPerBucket, // Already Int, not BigInt
    user,
    // No request counts or latency: nothing measures them per project here, and
    // the zeros this used to carry read as "no traffic". Monitoring has them.
    metrics: {
      totalFunctions: _count.aiFunctions,
      totalTables: _count.tables,
      totalWorkspaces: _count.workspaces,
      storageUsed: project.storageUsed.toString(),
    },
  }
}

/**
 * GET /api/projects - List the projects this caller may see
 * 🔒 Protected: Requires authentication
 *
 * ?orgId= narrows the list to one organization's projects. It only ever
 * narrows: the access clause still decides which projects are visible at all.
 *
 * ?deleted=1 lists instead the projects asked to be deleted and not removed yet
 * (lib/projects/deletion.ts), each with when it is removed for good: the
 * Projects page's "Recently deleted", restored with POST /api/projects/[id]/undelete.
 */
export const GET = withAuth(async (request: NextRequest, { user }) => {
  try {
    const organizationId = request.nextUrl?.searchParams.get('orgId') || null
    const listed = await getProjectLifecycle().list(user.userId, { organizationId })
    if (request.nextUrl?.searchParams.get('deleted') === '1') {
      const deleted = listed
        .filter((project) => project.deletedAt)
        .map((project) => ({
          id: project.id,
          name: project.name,
          organizationId: project.organizationId,
          deletedAt: project.deletedAt,
          purgeAfter: project.purgeAfter,
        }))
      return NextResponse.json({ success: true, data: deleted, count: deleted.length })
    }
    // A project asked to be deleted is not listed (lib/projects/deletion.ts).
    // Left out here, after either edition's listing, so both leave it out.
    const projects = listed.filter((project) => !project.deletedAt)

    // Use the authenticated user rather than refetching: auth already loaded it.
    const identity = { id: user.userId, email: user.email, name: (user as any).name || null }
    const data = projects.map((project) => serializeProject(project, identity))

    return NextResponse.json({ success: true, data, count: data.length })
  } catch (error: any) {
    console.error('Error fetching projects:', error)
    return NextResponse.json(
      { success: false, error: 'Failed to fetch projects', message: sanitizeDiagnostic(error) },
      { status: 500 }
    )
  }
});

/**
 * POST /api/projects - Create a new project
 * 🔒 Protected: Requires authentication
 */
export const POST = withAuth(async (request: NextRequest, { user }) => {
  // A create that stops here leaves no project behind, so this is its only
  // trace: why, in the response's own code, never what the person typed.
  const stopped = (reason: string) =>
    recordProductEvent({ type: 'project_create_failed', userId: user.userId, metadata: { reason } })

  try {
    // Founder kill switch: maintenance / read-only mode blocks new projects.
    const writeGuard = await assertWritable()
    if (!writeGuard.ok) {
      stopped('READ_ONLY')
      return NextResponse.json({ error: writeGuard.reason }, { status: writeGuard.status })
    }

    // Anti-abuse: an account flagged untrusted at signup provisions nothing
    // until it verifies its mailbox. No-op for every normal user.
    const standing = await assertAccountCanConsume(user.userId)
    if (!standing.ok) {
      stopped(standing.code ?? 'ACCOUNT_STANDING')
      return NextResponse.json(
        { success: false, error: standing.reason, code: standing.code },
        { status: standing.status },
      )
    }

    const body = await request.json()
    const validatedData = createProjectSchema.parse(body)

    // A region that does not exist or is not open yet is refused, never
    // swapped for another: the caller would get a project somewhere it did not
    // ask for. The project is then created in the region it asked for (see
    // lib/regions.ts for what opening a region involves, and for the preview
    // list that lets named users create in a region being qualified).
    const regionCheck = checkRequestedRegion(validatedData.region, process.env, user.userId)
    if (regionCheck.ok === false) {
      stopped(regionCheck.code)
      return NextResponse.json(
        { success: false, error: regionCheck.message, code: regionCheck.code },
        { status: 400 },
      )
    }

    // Who the project will belong to, and whether its plan has room: the same
    // answer GET /api/projects/can-create gives before the form opens
    // (lib/projects/creation-verdict.ts). Creating also gives a first-time
    // account its entitlements before the limit is read.
    const lifecycle = getProjectLifecycle()
    const verdict = await projectCreationVerdict(user.userId, validatedData.organizationId ?? null, { initialize: true })
    if (verdict.allowed === false) {
      // This tsconfig does not narrow on a boolean discriminant.
      const { allowed: _allowed, status, ...refusal } = verdict as Extract<CreationVerdict, { allowed: false }>
      stopped(refusal.code ?? 'PLAN_LIMIT_EXCEEDED')
      return NextResponse.json({ success: false, ...refusal }, { status })
    }
    const account = verdict as Extract<CreationVerdict, { allowed: true }>

    const { project, apiKey } = await lifecycle.create({
      name: validatedData.name,
      description: validatedData.description ?? null,
      environment: validatedData.environment,
      apiUrlDev: validatedData.apiUrlDev,
      apiUrlStaging: validatedData.apiUrlStaging,
      apiUrlProd: validatedData.apiUrlProd,
      userId: user.userId,
      organizationId: account.organizationId,
      region: regionCheck.region,
    })

    // Said by the person creating it, who administers what they create. Not
    // fatal: the project works without it, and its Overview offers it again.
    if (validatedData.authorizeFirstBuild) {
      await authorizeFirstBuild(project.id, user.userId).catch((err) =>
        console.error(`[first-build] ${project.id}: not authorized at creation: ${err?.message}`),
      )
    }

    // Track project_created event (non-blocking)
    recordProductEvent({ type: 'project_created', userId: user.userId, projectId: project.id, metadata: { name: project.name } })

    return NextResponse.json(
      {
        success: true,
        data: serializeProject(
          project,
          project.user ?? { id: user.userId, email: user.email, name: (user as any).name || null },
        ),
        // Returned ONCE at creation. Never stored in the database.
        apiKey,
      },
      { status: 201 }
    )
  } catch (error: any) {
    if (error instanceof ProjectCreationUnsupportedError) {
      // One deployment is one project. This is architectural rather than a
      // limit, so it is not an upgrade prompt and there is no plan that lifts it.
      return NextResponse.json(
        { success: false, error: error.message, code: error.code },
        { status: 403 }
      )
    }

    if (error instanceof z.ZodError) {
      stopped('VALIDATION')
      return NextResponse.json(
        { success: false, error: 'Validation error', details: error.errors },
        { status: 400 }
      )
    }

    stopped('SERVER')
    console.error('Error creating project:', error)
    return NextResponse.json(
      { success: false, error: 'Failed to create project', message: sanitizeDiagnostic(error) },
      { status: 500 }
    )
  }
});
