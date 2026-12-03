export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { revokeEndUserSession } from '@/lib/services/end-user-auth-flows'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { inAuthEnvironment } from '@/lib/branches/next-auth-environment'

/**
 * DELETE /v1/{projectId}/auth/sessions/{sessionId}
 *
 * Sign out one of the signed-in end user's own sessions; the others keep
 * working. 404 when the user has no live session with that id. Thin wrapper
 * over the flow the Express runtime shares: lib/services/end-user-auth-flows.ts.
 */
async function handleDELETE(request: NextRequest, props: { params: Promise<{ projectId: string; sessionId: string }> }) {
  const params = await props.params
  const authorization = request.headers.get('authorization')
  const token = authorization?.startsWith('Bearer ')
    ? authorization.substring(7)
    : request.headers.get('x-user-token') || null
  return inAuthEnvironment(request, params.projectId, async (env) => {
    const result = await revokeEndUserSession(params.projectId, token, params.sessionId, env)
    return NextResponse.json(result.body, { status: result.status })
  })
}

export const DELETE = recordedV1(handleDELETE)
