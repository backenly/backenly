export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { withTenantIsolation, TenantIsolationError } from '@/lib/tenant/isolation'
import { listUserSessions } from '@/lib/auth/end-user-sessions'

/**
 * GET /api/auth/users/{userId}/sessions — one end user's live sessions, for
 * the Auth page's user drawer. Read-only: nothing here signs anyone out.
 *
 * Every sign-in starts a session, a row in the project's `_sessions` table
 * (lib/auth/end-user-sessions.ts), so these are the devices the person is
 * signed in on: when each started and how, when it was last refreshed, when
 * it ends, and the browser it came from. The address it came from is kept off
 * this answer, which every member of the project can read.
 *
 * The drawer linked to "Sign-in logs" in Monitoring, filtered by the person's
 * email, which no log line carries, so it always opened an empty view.
 */
export async function GET(request: NextRequest, props: { params: Promise<{ userId: string }> }) {
  try {
    return await withTenantIsolation(request, async (projectId) => {
      const { userId } = await props.params
      const { workspaceRawClient } = await import('@/lib/data-plane/regional')
      const db = await workspaceRawClient(projectId)
      const sessions = await listUserSessions(db, `workspace_${projectId}`, userId)
      return NextResponse.json({
        sessions: sessions.map((s) => ({
          id: s.id,
          signedInAt: s.authTime,
          method: s.amr[0]?.method ?? null,
          // When the app last refreshed the session's token; null until it has.
          refreshedAt: s.refreshedAt,
          endsAt: s.notAfter,
          userAgent: s.userAgent,
        })),
      })
    })
  } catch (error: any) {
    if (error instanceof TenantIsolationError) {
      return NextResponse.json({ error: error.message }, { status: 403 })
    }
    console.error('Error reading end-user sessions:', error?.name || 'Error')
    return NextResponse.json({ error: 'Could not read this user’s sessions.' }, { status: 500 })
  }
}
