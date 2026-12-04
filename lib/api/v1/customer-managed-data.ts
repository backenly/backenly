/**
 * THE v1 TABLE ROUTES ON A PROJECT WHOSE SECURITY ITS MIGRATIONS MANAGE
 * ====================================================================
 * The v1 table routes that run a caller's query themselves (/database/query,
 * /database/insert, /database/update, /database/delete, vector search, the
 * cart, checkout, the payment session and the store summary) run it as the
 * application's database role, most of them through executeWithUserContext
 * (lib/services/workspace-rls.ts) with the caller's claims set. On a project
 * whose security Backenly manages that is enough, because Backenly's tables
 * force row-level security with policies for every role.
 *
 * A project whose security is managed by its own migrations writes its own
 * policies, usually TO authenticated, on tables that seldom force row-level
 * security, and the application's role is a member of the role that owns them.
 * PostgreSQL does not filter a table's owner, so these routes would serve every
 * row to any signed-in user, another user's included (found before the mode
 * could be switched on, 2026-12-05). The REST API (/api/v2) runs as the
 * caller's own database role, so the project's policies apply there.
 *
 * Until these routes run that way too, on such a project they serve
 * service-role keys only, from a server, and tell every other caller where to
 * go. While the project's mode cannot be read they answer 503, never the data:
 * a moment the platform database does not answer is not a decision about it.
 */

import { securityModeOrUnknown } from '@/lib/security/security-mode'

export const USE_REST_API = 'USE_REST_API'
export const SECURITY_MODE_UNREADABLE = 'SECURITY_MODE_UNREADABLE'

export interface LegacyDataRefusal {
  status: number
  code: string
  message: string
}

/** Why this route must not run a caller's query for this project, or null when it may. */
export async function legacyDataRefusal(projectId: string, isServiceRole: boolean): Promise<LegacyDataRefusal | null> {
  if (isServiceRole) return null
  const mode = await securityModeOrUnknown(projectId)
  if (mode === 'managed') return null
  if (mode === 'customer') {
    return {
      status: 403,
      code: USE_REST_API,
      message:
        "This project's security is managed by its own migrations, and this route cannot apply the project's " +
        `own policies, so it serves service-role keys only. Use the REST API, /api/v2/${projectId}/{table}, ` +
        'which applies them, or call this route from a server with a service-role key.',
    }
  }
  return {
    status: 503,
    code: SECURITY_MODE_UNREADABLE,
    message: "This project's security setting could not be read just now, so nothing was read or written. Try again.",
  }
}
