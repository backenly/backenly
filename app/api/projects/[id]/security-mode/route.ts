/**
 * Who writes a project's access rules (lib/security/security-mode.ts).
 *
 *   GET /api/projects/[id]/security-mode   { mode, databaseAgrees, available }
 *   PUT /api/projects/[id]/security-mode   { mode: "managed" | "customer", confirm? }
 *
 * "customer": the project's own migrations write its grants, policies and
 * column defaults, and no automation changes them. Turning it on changes
 * nothing that exists.
 *
 * "managed": Backenly's model, as for every project by default. Switching back
 * to it grants the REST API's roles every table again at once, so it needs
 * `confirm: true`: a table a migration closed with grants alone, and left
 * without row-level security, becomes readable with the publishable key. So
 * does writing managed to a database that still says customer while the
 * project's row already says managed.
 *
 * ADMIN to change: the setting decides who may write the project's security.
 * Any member may read it.
 */

import { NextRequest, NextResponse } from 'next/server'
import { withProjectValidation } from '@/lib/middleware/projectValidation'
import {
  getSecurityMode,
  isSecurityMode,
  securityModeAvailable,
  securityModeMirrorAgrees,
  SecurityModeUnavailableError,
  setSecurityMode,
} from '@/lib/security/security-mode'

export async function GET(request: NextRequest) {
  return withProjectValidation<any>(request, async (validated) => {
    const mode = await getSecurityMode(validated.projectId)
    // databaseAgrees is null when the database cannot say (it has not taken the
    // release that knows the setting, or cannot be reached right now).
    // available tells those apart: false when it has not taken that release,
    // so the console shows customer-managed security as not available yet
    // instead of offering a switch that is refused; null when it cannot be asked.
    const [databaseAgrees, available] = await Promise.all([
      securityModeMirrorAgrees(validated.projectId),
      securityModeAvailable(validated.projectId),
    ])
    return NextResponse.json({ mode, databaseAgrees, available })
  })
}

export async function PUT(request: NextRequest) {
  return withProjectValidation<any>(request, async (validated) => {
    const body = await request.json().catch(() => ({}))
    const mode = body?.mode
    if (!isSecurityMode(mode)) {
      return NextResponse.json({ error: 'mode must be "managed" or "customer"' }, { status: 400 })
    }
    const current = await getSecurityMode(validated.projectId)
    // Asked too when the row already says managed but the database still says
    // customer (a switch that failed half way, a restore): writing managed
    // there grants every table just the same.
    const grantsEveryTable =
      mode === 'managed' &&
      (current === 'customer' || (await securityModeMirrorAgrees(validated.projectId)) === false)
    if (grantsEveryTable && body?.confirm !== true) {
      return NextResponse.json(
        {
          error:
            'Switching back to "Security managed by Backenly" grants the REST API\'s roles every table again, at once: ' +
            'a table your migrations closed with grants alone, without row-level security, becomes readable with the ' +
            'publishable key. Send confirm: true to switch.',
          code: 'CONFIRM_REQUIRED',
        },
        { status: 409 },
      )
    }
    try {
      const result = await setSecurityMode(validated.projectId, mode, { userId: validated.userId })
      return NextResponse.json(result)
    } catch (err) {
      if (err instanceof SecurityModeUnavailableError) {
        return NextResponse.json({ error: err.message, code: 'SECURITY_MODE_UNAVAILABLE' }, { status: 503 })
      }
      console.error('[security-mode] change failed:', (err as Error)?.message)
      // Not "nothing changed": a step that failed half way is put back, but
      // putting it back can fail too, and the GET says where it stands.
      return NextResponse.json(
        { error: "Could not change who manages this project's security. Reload the setting to see where it stands, then try again." },
        { status: 500 },
      )
    }
  }, { floor: 'administer' })
}
