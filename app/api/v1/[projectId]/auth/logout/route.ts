export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { logoutEndUser, parseLogoutScope } from '@/lib/services/end-user-auth-flows'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { inAuthEnvironment } from '@/lib/branches/next-auth-environment'
import { carriesInternalToken } from '@/lib/security/platform-probe'
import { sentEndUserToken } from '@/lib/security/end-user-bearer'

/**
 * POST /v1/{projectId}/auth/logout   { scope?: "local" | "others" | "global" }
 *
 * Thin wrapper — the actual flow lives in lib/services/end-user-auth-flows.ts
 * and is shared with the Express runtime (which serves /api/v1/* in prod).
 *
 * Blacklists the token's jti server-side so revoked tokens are rejected
 * before their natural expiry, and are never refreshed, and signs out the
 * sessions the scope names: this one (local, the default), the user's others,
 * or all of them. Idempotent: 200 means signed out; any other answer means the
 * session still works (401 for the other environment's token, 422
 * SIGN_OUT_UNSUPPORTED for one with no session id, 503 when the revocation
 * could not be recorded). logoutEndUser lists them.
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  let body: any = null
  try {
    body = await request.json()
  } catch {
    // No body — still succeed (idempotent logout)
  }
  // Wherever the client put it, as /auth/me and /auth/sessions read it: the
  // SDK sends X-User-Token, and a token sent only there used to be missed, so
  // the answer said signed out while the session kept working.
  const rawToken = sentEndUserToken({
    authorization: request.headers.get('authorization'),
    bodyToken: body?.token,
    userTokenHeader: request.headers.get('x-user-token'),
  })
  // Read from the URL itself: a standard Request, which the route is also
  // handed, has no nextUrl.
  const scope = parseLogoutScope(body?.scope ?? new URL(request.url).searchParams.get('scope'))
  if (!scope) {
    return NextResponse.json(
      { error: { code: 'VALIDATION_ERROR', message: 'scope must be "local", "others" or "global".' } },
      { status: 400 },
    )
  }

  // A preview branch's key revokes in that branch's blacklist, the one its
  // data plane reads.
  return inAuthEnvironment(request, params.projectId, async (env) => {
    const result = await logoutEndUser(params.projectId, rawToken, env, { carriesProbeToken: carriesInternalToken(request) }, scope)
    return NextResponse.json(result.body, { status: result.status })
  })
}

export const POST = recordedV1(handlePOST)
