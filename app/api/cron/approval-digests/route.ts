export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { isCronRequest } from '@/lib/security/cron-auth'
import { runDueDigests } from '@/lib/approvals/channels/alerts'

/**
 * GET / POST /api/cron/approval-digests
 * Runs scheduled Daily / Weekly Slack & Discord backend digests.
 */
async function handle(req: NextRequest) {
  if (!isCronRequest(req, { query: true })) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const result = await runDueDigests()
  return NextResponse.json({ ok: true, ...result })
}

export async function GET(req: NextRequest) {
  return handle(req)
}

export async function POST(req: NextRequest) {
  return handle(req)
}
