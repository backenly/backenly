export const dynamic = 'force-dynamic'

/**
 * GET /api/projects/[id]/first-build           → { state, tables }
 * PUT /api/projects/[id]/first-build  Body: { authorized: boolean }
 *
 * Whether a coding agent's first build may go straight to this project's
 * production, and a person saying so (lib/branches/first-build.ts). It covers
 * one migration on an empty project; everything after it is governed as
 * protection governs every change.
 *
 * Saying yes takes the right that approves a merge, since it stands in for the
 * first one, and is audited. Backenly Cloud only, like protection.
 */

import { NextRequest, NextResponse } from 'next/server'
import { withProjectAccess } from '@/lib/auth/route-protection'
import { isCloudEdition } from '@/lib/edition/cloud-only'
import { canAdministerProject } from '@/lib/edition/guard'
import { authorizeFirstBuild, firstBuildState, firstBuildTables, withdrawFirstBuild } from '@/lib/branches/first-build'

const cloudOnly404 = () =>
  NextResponse.json({ error: 'Not found', code: 'CLOUD_ONLY_FEATURE' }, { status: 404 })

export const GET = withProjectAccess(async (_req: NextRequest, { projectId }) => {
  if (!isCloudEdition()) return cloudOnly404()
  const state = await firstBuildState(projectId)
  return NextResponse.json({ success: true, state, tables: state === 'done' ? await firstBuildTables(projectId) : [] })
})

export const PUT = withProjectAccess(async (req: NextRequest, { user, projectId }) => {
  if (!isCloudEdition()) return cloudOnly404()
  if (!(await canAdministerProject(user.userId, projectId))) {
    return NextResponse.json({ success: false, error: 'Only a project admin can let the first build go live.' }, { status: 403 })
  }
  const body = (await req.json().catch(() => null)) as { authorized?: unknown } | null
  if (typeof body?.authorized !== 'boolean') {
    return NextResponse.json({ success: false, error: 'authorized must be true or false' }, { status: 400 })
  }
  const state = body.authorized
    ? await authorizeFirstBuild(projectId, user.userId)
    : await withdrawFirstBuild(projectId, user.userId)
  if (body.authorized && state === 'unavailable') {
    return NextResponse.json(
      { success: false, state, code: 'FIRST_BUILD_UNAVAILABLE', error: 'This project already has something in it, so its changes go through a merge you approve.' },
      { status: 409 },
    )
  }
  return NextResponse.json({ success: true, state })
})
