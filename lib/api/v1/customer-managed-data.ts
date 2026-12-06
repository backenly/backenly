/**
 * THE v1 TABLE ROUTES ON A PROJECT WHOSE SECURITY ITS MIGRATIONS MANAGE
 * ====================================================================
 * The v1 table routes that run a caller's query themselves (/database/query
 * and its includes, /database/insert, /database/update, /database/delete,
 * vector search, the cart, checkout, the payment session and the store
 * summary), and a Function's ctx.db when an end user calls it, run it as the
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
 *
 * Both checks sit on the hot path of the SDK's table calls, so each answer is
 * reused briefly: the mode for ten seconds, with the last definite answer
 * standing in while the platform database does not answer (a refusal for ten
 * minutes, a managed answer for one; securityModeForRequest), and a table's
 * row-level security for five seconds.
 */

import { securityModeForRequest } from '@/lib/security/security-mode'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { quoteIdent, workspaceSchemaName } from '@/lib/security/workspace-schema'

export const USE_REST_API = 'USE_REST_API'
export const SECURITY_MODE_UNREADABLE = 'SECURITY_MODE_UNREADABLE'
export const ROW_SECURITY_NOT_FORCED = 'ROW_SECURITY_NOT_FORCED'
export const TABLE_SECURITY_UNREADABLE = 'TABLE_SECURITY_UNREADABLE'

export interface LegacyDataRefusal {
  status: number
  code: string
  message: string
}

/** Why this route must not run a caller's query for this project, or null when it may. */
export async function legacyDataRefusal(projectId: string, isServiceRole: boolean): Promise<LegacyDataRefusal | null> {
  if (isServiceRole) return null
  const mode = await securityModeForRequest(projectId)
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

const TABLE_STATE_TTL_MS = 5_000
const tableStates = new Map<string, { on: boolean; forced: boolean; at: number }>()

/** A table's row-level security as its database's catalog says, reused for five seconds. A failed read throws and is never kept. */
async function tableRowSecurity(projectId: string, table: string): Promise<{ on: boolean; forced: boolean }> {
  const key = `${projectId}\u0000${table}`
  const hit = tableStates.get(key)
  if (hit && Date.now() - hit.at < TABLE_STATE_TTL_MS) return hit
  const db = await workspaceRawClient(projectId)
  const qualified = `${quoteIdent(workspaceSchemaName(projectId))}.${quoteIdent(table)}`
  const [row] = await db.$queryRaw<Array<{ on: boolean; forced: boolean }>>`
    SELECT c.relrowsecurity AS on, c.relforcerowsecurity AS forced FROM pg_class c WHERE c.oid = to_regclass(${qualified})
  `
  const state = { on: row?.on === true, forced: row?.forced === true, at: Date.now() }
  if (tableStates.size > 10_000) tableStates.clear()
  tableStates.set(key, state)
  return state
}

/** Forget the tables' row-level security answers: for tests and tools that change it and read it back at once. */
export function clearTableSecurityCache(): void {
  tableStates.clear()
}

/**
 * Why a route that runs a caller's query on `table` as its owner must not, or
 * null when it may: the table's row-level security is on but not forced, in a
 * project of either mode. PostgreSQL does not filter a table's owner unless the
 * table forces row-level security, so its policies would not apply here. A
 * project switched back from managing its own security keeps such tables, and
 * a table a developer gave row-level security over a direct connection may be
 * one; every rule Backenly installs forces it (lib/services/workspace-rls.ts).
 * Read from the catalog of the database holding the table; a read that fails
 * answers 503, never the data.
 */
export async function unforcedTableRefusal(projectId: string, isServiceRole: boolean, table: string): Promise<LegacyDataRefusal | null> {
  if (isServiceRole) return null
  let state: { on: boolean; forced: boolean }
  try {
    state = await tableRowSecurity(projectId, table)
  } catch {
    return {
      status: 503,
      code: TABLE_SECURITY_UNREADABLE,
      message: `The row-level security of "${table}" could not be read just now, so nothing was read or written. Try again.`,
    }
  }
  if (!state.on || state.forced) return null
  return {
    status: 403,
    code: ROW_SECURITY_NOT_FORCED,
    message:
      `Row-level security on "${table}" is on but not forced, so this route, which runs as the table's owner, cannot ` +
      `apply its policies and serves service-role keys only for it. Use the REST API, /api/v2/${projectId}/${table}, ` +
      `which applies them, or force it: ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY.`,
  }
}

/** unforcedTableRefusal for a route that reads or writes several tables: the first refusal, in the order given. */
export async function unforcedTablesRefusal(
  projectId: string,
  isServiceRole: boolean,
  tables: readonly string[],
): Promise<LegacyDataRefusal | null> {
  if (isServiceRole) return null
  for (const table of tables) {
    const refusal = await unforcedTableRefusal(projectId, false, table)
    if (refusal) return refusal
  }
  return null
}

/** Thrown where a refusal has no response to travel in (a relation an include loads, a Function's ctx.db). */
export class LegacyDataRefusedError extends Error {
  readonly status: number
  readonly code: string
  constructor(readonly refusal: LegacyDataRefusal) {
    super(refusal.message)
    this.name = 'LegacyDataRefusedError'
    this.status = refusal.status
    this.code = refusal.code
  }
}
