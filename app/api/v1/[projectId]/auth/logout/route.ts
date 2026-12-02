export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { logoutEndUser } from '@/lib/services/end-user-auth-flows'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { inAuthEnvironment } from '@/lib/branches/next-auth-environment'
import { carriesInternalToken } from '@/lib/security/platform-probe'

/**
 * POST /v1/{projectId}/auth/logout
 *
 * Thin wrapper — the actual flow lives in lib/services/end-user-auth-flows.ts
 * and is shared with the Express runtime (which serves /api/v1/* in prod).
 *
 * Blacklists the token's jti server-side so revoked tokens are rejected
 * before their natural expiry, and are never refreshed. Idempotent: 200 means
 * signed out; any other answer means the session still works (401 for the
 * other environment's token, 422 SIGN_OUT_UNSUPPORTED for one with no session
 * id, 503 when the revocation could not be recorded). logoutEndUser lists them.
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  let rawToken: string | null = null
  const authHeader = request.headers.get('authorization')
  if (authHeader?.startsWith('Bearer ')) {
    rawToken = authHeader.substring(7)
  } else {
    try {
      const body = await request.json()
      rawToken = body?.token ?? null
    } catch {
      // No body — still succeed (idempotent logout)
    }
  }

  // A preview branch's key revokes in that branch's blacklist, the one its
  // data plane reads.
  return inAuthEnvironment(request, params.projectId, async (env) => {
    const result = await logoutEndUser(params.projectId, rawToken, env, { carriesProbeToken: carriesInternalToken(request) })
    return NextResponse.json(result.body, { status: result.status })
  })
}

export const POST = recordedV1(handlePOST)
