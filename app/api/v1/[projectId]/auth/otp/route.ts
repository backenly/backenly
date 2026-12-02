export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { clientIp } from '@/lib/security/auth-rate-limit'
import { throttledV1Response } from '@/lib/security/rate-limit-response'
import { requestEmailCode } from '@/lib/services/end-user-email-codes'
import { inAuthEnvironment } from '@/lib/branches/next-auth-environment'
import { recordedV1 } from '@/lib/traffic/recorded-v1'

/**
 * POST /v1/{projectId}/auth/otp   { email, createUser? }
 *
 * Emails an end user a six-digit sign-in code, with a link for the device they
 * read it on. Thin wrapper: the flow lives in lib/services/end-user-email-codes.ts
 * and is shared with the Express runtime.
 *
 * Served here, by the web service, because sending needs the deployment's
 * email settings, which the web service holds and the runtime does not (as
 * /auth/magic-link). Always the same 200 for an address that may get a code;
 * 429 with Retry-After past a limit, which is keyed before any lookup.
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await props.params
  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json(
      { error: { code: 'BAD_REQUEST', message: 'Request body must be JSON with an "email" field.' } },
      { status: 400 },
    )
  }
  return inAuthEnvironment(request, projectId, async (env) => {
    const result = await requestEmailCode(projectId, { email: body?.email, createUser: body?.createUser }, { ip: clientIp(request), env })
    if (result.throttled) return throttledV1Response(result.throttled, 'RATE_LIMITED')
    return NextResponse.json(result.body, { status: result.status })
  })
}

export const POST = recordedV1(handlePOST)
