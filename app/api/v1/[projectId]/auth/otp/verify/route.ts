export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { clientIp } from '@/lib/security/auth-rate-limit'
import { throttledV1Response } from '@/lib/security/rate-limit-response'
import { verifyEmailCode } from '@/lib/services/end-user-email-codes'
import { inAuthEnvironment } from '@/lib/branches/next-auth-environment'
import { recordedV1 } from '@/lib/traffic/recorded-v1'

/**
 * POST /v1/{projectId}/auth/otp/verify   { email, code }
 *
 * Signs in with an emailed six-digit code: `{ data: { token, user } }`, a
 * session whose amr is `otp`. Every failure (unknown address, wrong code,
 * expired, used, locked) is one neutral 400. The flow lives in
 * lib/services/end-user-email-codes.ts, shared with the Express runtime.
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await props.params
  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json(
      { error: { code: 'BAD_REQUEST', message: 'Request body must be JSON with "email" and "code" fields.' } },
      { status: 400 },
    )
  }
  return inAuthEnvironment(request, projectId, async (env) => {
    const result = await verifyEmailCode(
      projectId,
      { email: body?.email, code: body?.code ?? body?.token },
      { ip: clientIp(request), env, userAgent: request.headers.get('user-agent') },
    )
    if (result.throttled) return throttledV1Response(result.throttled, 'RATE_LIMITED')
    return NextResponse.json(result.body, { status: result.status })
  })
}

export const POST = recordedV1(handlePOST)
