export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { listEndUserSessions } from '@/lib/services/end-user-auth-flows'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { inAuthEnvironment } from '@/lib/branches/next-auth-environment'

/**
 * GET /v1/{projectId}/auth/sessions
 *
 * The signed-in end user's live sessions, newest first, the one this token
 * belongs to marked `current`. Thin wrapper over the flow the Express runtime
 * (which serves /api/v1/* in production) shares: lib/services/end-user-auth-flows.ts.
 */
async function handleGET(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params
  const authorization = request.headers.get('authorization')
  const token = authorization?.startsWith('Bearer ')
    ? authorization.substring(7)
    : request.headers.get('x-user-token') || null
  return inAuthEnvironment(request, params.projectId, async (env) => {
    const result = await listEndUserSessions(params.projectId, token, env)
    return NextResponse.json(result.body, { status: result.status })
  })
}

export const GET = recordedV1(handleGET)
