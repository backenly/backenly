export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { isCronRequest } from '@/lib/security/cron-auth'
import { runDueDigests } from '@/lib/approvals/channels/alerts'

/**
 * GET / POST /api/cron/approval-digests
 * Runs scheduled Daily / Weekly Slack & Discord backend digests.
 */
async function handle(request: NextRequest) {
  if (!isCronRequest(request, { query: true })) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const result = await runDueDigests()
  return NextResponse.json({ ok: true, ...result })
}

export async function GET(request: NextRequest) {
  return handle(request)
}

export async function POST(request: NextRequest) {
  return handle(request)
}
