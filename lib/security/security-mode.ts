/**
 * WHO WRITES A PROJECT'S ACCESS RULES
 * ===================================
 *
 * 'managed' is what every project was before this setting existed, and stays
 * the default. Backenly grants the REST API's roles each table as it appears,
 * installs row-level security from its templates, adds the soft-delete filter
 * and owner-column defaults, and the autonomy loop repairs the access rules its
 * detectors find wrong.
 *
 * 'customer' is for a project whose own SQL migrations write its grants,
 * policies and column defaults, as on Supabase. Turning it on changes nothing
 * that exists. From then on:
 *
 *   - the database's event trigger and schema registration grant nothing, add
 *     no policy and set no default (scripts/sql/postgrest-ddl-sync.sql and
 *     postgrest-schema-registry.sql), and the platform's default privileges,
 *     which would hand the API roles every table the application creates, are
 *     withdrawn;
 *   - every application path that writes row-level security refuses with
 *     customerManagedRefusal (applyPermissionPolicy, removePermissionPolicy,
 *     the teams rules, the auto-RLS paths, policy recovery), so set_rls,
 *     add_rls and the autonomy loop's policy repairs say why instead of acting;
 *   - adopting tables made over a direct connection keeps the bookkeeping
 *     (table list, API metadata, schema snapshot) and installs nothing;
 *   - apply_migration refuses, because it would add the platform's own columns
 *     to every table it creates: the migration runs over the project's
 *     read-write connection instead;
 *   - a snapshot restore puts back the grants and function owners the schema
 *     had before it (lib/security/restore-access.ts).
 *
 * Backenly's own tables (`users`, and every `_`-prefixed one) stay closed to
 * the API roles and keep the rules Backenly gives them, as on every project:
 * they hold its end users' credentials and its own bookkeeping.
 *
 * The mode is the project row's (projects."securityMode"), and is mirrored
 * into the project's database (public.backenly_pgrst_security_mode), where
 * the event triggers read it. A writer that cannot read the mode treats the
 * project as customer-managed: refusing a change it could have made costs a
 * retry, making one it should not have costs the project's security.
 */

import { prisma } from '@/lib/db/prisma'
import type { WorkspaceRawClient } from '@/lib/data-plane/regional'

export type SecurityMode = 'managed' | 'customer'

export const SECURITY_MODES: readonly SecurityMode[] = ['managed', 'customer']

/** The code a refused change carries, for callers that branch on it. */
export const CUSTOMER_MANAGED_CODE = 'CUSTOMER_MANAGED_SECURITY'

export function isSecurityMode(value: unknown): value is SecurityMode {
  return value === 'managed' || value === 'customer'
}

/**
 * The project's mode as its row says. A project with no row reads 'managed':
 * there is nothing of its to protect, and every writer fails on the missing
 * project anyway. A failed read throws; see isCustomerManaged for writers.
 */
export async function getSecurityMode(projectId: string): Promise<SecurityMode> {
  const row = await prisma.project.findUnique({ where: { id: projectId }, select: { securityMode: true } })
  if (!row) return 'managed'
  const mode = (row as { securityMode?: string | null }).securityMode
  // No value is the column's default, 'managed': the column is NOT NULL, so
  // only a stand-in for the database says nothing. An unknown value is not a
  // managed project: it is a row this code does not understand, and writing
  // to a project on a guess is what this guards.
  if (mode == null || mode === 'managed') return 'managed'
  return 'customer'
}

/**
 * The project's mode, or 'unknown' when it cannot be read. For a writer whose
 * "leave it alone" would leave something open: what it must do then is close,
 * never open (autoApplyRlsIfNeeded closes a new table it cannot classify).
 */
export async function securityModeOrUnknown(projectId: string): Promise<SecurityMode | 'unknown'> {
  try {
    return await getSecurityMode(projectId)
  } catch {
    return 'unknown'
  }
}

/**
 * Whether automation must leave the project's grants, policies and column
 * defaults alone. True when the mode cannot be read (see the header): right
 * for a writer whose refusal opens nothing. A writer whose refusal would leave
 * a table open reads securityModeOrUnknown instead.
 */
export async function isCustomerManaged(projectId: string): Promise<boolean> {
  try {
    return (await getSecurityMode(projectId)) === 'customer'
  } catch {
    return true
  }
}

const requestModeCache = new Map<string, { customer: boolean; at: number }>()
const REQUEST_MODE_CACHE_MS = 10_000

/**
 * isCustomerManaged for a check made on every request (an end user's token
 * from before sessions, lib/auth/end-user-sessions.ts): the answer is reused
 * for ten seconds, so a switch takes that long to reach every request, and a
 * failed read is never kept. True when the mode cannot be read.
 */
export async function isCustomerManagedForRequest(projectId: string): Promise<boolean> {
  const hit = requestModeCache.get(projectId)
  if (hit && Date.now() - hit.at < REQUEST_MODE_CACHE_MS) return hit.customer
  try {
    const customer = (await getSecurityMode(projectId)) === 'customer'
    if (requestModeCache.size > 5_000) requestModeCache.clear()
    requestModeCache.set(projectId, { customer, at: Date.now() })
    return customer
  } catch {
    return true
  }
}

const requestModeStates = new Map<string, { mode: SecurityMode; at: number }>()
const requestModeReads = new Map<string, { read: Promise<SecurityMode>; at: number }>()
/** How long a request waits for the row before answering from what it last read. */
const REQUEST_MODE_READ_TIMEOUT_MS = 2_000
/** A read still out after this long is left to settle on its own, and the next request starts another. */
const REQUEST_MODE_READ_STALE_MS = 10_000
/**
 * How long a definite answer stands in for a read that fails or does not answer
 * in time: 'customer', which refuses, for ten minutes; 'managed', which lets
 * the routes run as the owner, for a minute only, as realtime's does.
 */
const REQUEST_MODE_FALLBACK_MS: Record<SecurityMode, number> = { customer: 10 * 60_000, managed: 60_000 }
/** Bumped by every switch, so a read that began before it is not kept after it. */
let requestModeGeneration = 0

/**
 * securityModeOrUnknown for a check made on every request (the v1 table routes,
 * lib/api/v1/customer-managed-data.ts). A definite answer is reused for ten
 * seconds, as isCustomerManagedForRequest's is, so the platform database, a
 * round trip away outside the home region, is read once per project in that
 * time rather than on every request, and requests that arrive together share
 * one read.
 *
 * A request waits for that read two seconds at most. When it fails or is late,
 * the last definite answer stands in: a customer-managed one, which refuses,
 * for up to ten minutes; a managed one, which lets these routes run as the
 * owner, for a minute, since a switch written by another process while this
 * one cannot read the row would otherwise stay unseen (a table with row-level
 * security off is protected by grants alone, which these routes bypass). After
 * that, and in a process that has never read the row, the answer is 'unknown'
 * (503). A failed read is never kept; a read still out after ten seconds is
 * replaced by the next request's; a switch in this process drops the read in
 * flight and keeps nothing it answers.
 */
export async function securityModeForRequest(projectId: string): Promise<SecurityMode | 'unknown'> {
  const hit = requestModeStates.get(projectId)
  if (hit && Date.now() - hit.at < REQUEST_MODE_CACHE_MS) return hit.mode
  let entry = requestModeReads.get(projectId)
  if (!entry || Date.now() - entry.at > REQUEST_MODE_READ_STALE_MS) {
    const generation = requestModeGeneration
    const started = getSecurityMode(projectId).then((mode) => {
      if (generation === requestModeGeneration) {
        if (requestModeStates.size > 5_000) requestModeStates.clear()
        requestModeStates.set(projectId, { mode, at: Date.now() })
      }
      return mode
    })
    const fresh = { read: started, at: Date.now() }
    // It leaves the map when it settles, unless a later read has replaced it.
    fresh.read = started.finally(() => {
      if (requestModeReads.get(projectId) === fresh) requestModeReads.delete(projectId)
    })
    fresh.read.catch(() => {})
    requestModeReads.set(projectId, fresh)
    entry = fresh
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      entry.read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the security mode read did not answer in time')), REQUEST_MODE_READ_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
  } catch {
    const last = requestModeStates.get(projectId)
    return last && Date.now() - last.at < REQUEST_MODE_FALLBACK_MS[last.mode] ? last.mode : 'unknown'
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Backenly's own tables: `users` holds the project's end users and their
 * password hashes, and the `_`-prefixed tables are its bookkeeping. Their rules
 * are Backenly's whoever manages the rest, as auth.users is Supabase's.
 */
export function isPlatformOwnedTable(tableName: string): boolean {
  const name = tableName.trim().toLowerCase()
  return name === 'users' || name.startsWith('_')
}

/** What a refused change tells whoever asked for it. `what` names the change. */
export function customerManagedRefusal(what: string): string {
  return (
    `${what}: not changed, because this project's security is managed by its own migrations ` +
    `(Database settings, "Security managed by your migrations"). Backenly does not write its policies, ` +
    `grants or column defaults. Put the change in a migration and run it over the project's read-write ` +
    `database connection, or switch the project back to "Security managed by Backenly".`
  )
}

/**
 * The repairs the autonomy loop may still run by itself on a project whose
 * migrations write its access rules. None of them writes a grant, a policy, a
 * column default or a column: indexes and table upkeep, the data plane's own
 * health, and bookkeeping (REGISTER_TABLE and ADOPT_EXTERNAL_SCHEMA record a
 * table, and the policy part of them refuses on its own). A list of what may
 * run rather than of what may not, so a repair added later is reported until
 * someone decides it belongs here.
 */
const AUTONOMOUS_ON_CUSTOMER_MANAGED: ReadonlySet<string> = new Set([
  'CREATE_INDEX',
  'VACUUM_TABLE',
  'REINDEX_INDEX',
  'HEAL_DATA_PLANE',
  'SET_RATE_LIMIT',
  'REGISTER_TABLE',
  'ADOPT_EXTERNAL_SCHEMA',
  'REGISTER_SCHEMA',
  'GENERATE_API',
])

/**
 * Why the autonomy loop must not run `action` by itself on this project, or
 * null when it may. The finding stays open and reported.
 */
export async function autonomousRepairRefusal(projectId: string, action: string): Promise<string | null> {
  if (AUTONOMOUS_ON_CUSTOMER_MANAGED.has(action)) return null
  if (!(await isCustomerManaged(projectId))) return null
  return (
    `Reported, not repaired: this project's security is managed by its own migrations, so Backenly does not ` +
    `run ${action} on its own. The finding stays open for the project's next migration.`
  )
}

/** Thrown where a refusal has no result object to travel in. */
export class CustomerManagedSecurityError extends Error {
  readonly code = CUSTOMER_MANAGED_CODE
  constructor(what: string) {
    super(customerManagedRefusal(what))
    this.name = 'CustomerManagedSecurityError'
  }
}

export interface SetSecurityModeResult {
  mode: SecurityMode
  /** False when the project already had this mode (the mirror is re-asserted anyway). */
  changed: boolean
}

/** The project's database has not taken the release that knows the setting. */
export class SecurityModeUnavailableError extends Error {
  constructor() {
    super(
      "This project's database does not support customer-managed security yet: it has not taken the release " +
        'that adds it. Nothing was changed.',
    )
    this.name = 'SecurityModeUnavailableError'
  }
}

async function mirrorHelpersPresent(db: WorkspaceRawClient): Promise<boolean> {
  const [row] = await db.$queryRaw<Array<{ present: boolean }>>`
    SELECT to_regprocedure('public.backenly_pgrst_set_security_mode(text,text)') IS NOT NULL AS present`
  return row?.present === true
}

/** Write the mode into the project's database, where the event triggers read it. */
async function writeMirror(projectId: string, mode: SecurityMode): Promise<void> {
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  const { resolveWorkspaceSchema } = await import('@/lib/services/workspace-pool')
  const db = await workspaceRawClient(projectId)
  if (!(await mirrorHelpersPresent(db))) throw new SecurityModeUnavailableError()
  const schema = await resolveWorkspaceSchema(projectId)
  await db.$queryRaw`SELECT public.backenly_pgrst_set_security_mode(${schema}, ${mode})`
}

/**
 * Whether the project's database can take customer-managed security: it has
 * taken the release with the helpers the setting is written through. Null when
 * the database cannot be asked right now. The console shows the choice as not
 * available on false; switching is still refused there (writeMirror).
 */
export async function securityModeAvailable(projectId: string): Promise<boolean | null> {
  try {
    const { workspaceRawClient } = await import('@/lib/data-plane/regional')
    return await mirrorHelpersPresent(await workspaceRawClient(projectId))
  } catch {
    return null
  }
}

/**
 * Whether the project's database agrees with its row. Null when it cannot say
 * (no helpers yet, or the database cannot be reached).
 */
export async function securityModeMirrorAgrees(projectId: string): Promise<boolean | null> {
  try {
    const { workspaceRawClient } = await import('@/lib/data-plane/regional')
    const { resolveWorkspaceSchema } = await import('@/lib/services/workspace-pool')
    const db = await workspaceRawClient(projectId)
    if (!(await mirrorHelpersPresent(db))) return null
    const schema = await resolveWorkspaceSchema(projectId)
    const [row] = await db.$queryRaw<Array<{ customer: boolean }>>`
      SELECT public.backenly_pgrst_is_customer_managed(${schema}) AS customer`
    return (row?.customer === true) === ((await getSecurityMode(projectId)) === 'customer')
  } catch {
    return null
  }
}

/**
 * Write the project's mode into its database again, for a database that may
 * have lost it: one the project's data moved to, or one restored without it.
 * A managed project whose database already says managed is left alone, so this
 * never re-grants a managed project's tables on its own.
 */
export async function syncSecurityModeMirror(projectId: string): Promise<void> {
  const agrees = await securityModeMirrorAgrees(projectId)
  if (agrees !== false) return
  await writeMirror(projectId, await getSecurityMode(projectId))
}

/**
 * Change who writes the project's access rules. Called from the project's
 * settings by its admin, never by automation.
 *
 * Ordered so that a failure half way leaves the safer of the two
 * disagreements. Turning customer management on writes the database first,
 * which stops the event trigger's grants before anything else reads the new
 * mode; turning it off writes the row first, so the platform resumes before the
 * database grants the API roles every table again. Each step that fails puts
 * the one before it back.
 */
export async function setSecurityMode(
  projectId: string,
  mode: SecurityMode,
  actor: { userId: string | null },
): Promise<SetSecurityModeResult> {
  if (!isSecurityMode(mode)) throw new Error(`Unknown security mode "${String(mode)}": it is managed or customer`)
  const current = await getSecurityMode(projectId)

  if (current === mode) {
    // Nothing to change on the row, but a database that lost the mode gets it
    // back, which is the only repair this ever makes for a managed project
    // whose database still says customer.
    await syncSecurityModeMirror(projectId)
    return { mode, changed: false }
  }

  if (mode === 'customer') {
    await writeMirror(projectId, 'customer')
    try {
      // RPC on with it: on such a project functions and their EXECUTE grants
      // are the project's own design, as on Supabase (lib/postgrest/rpc.ts).
      // The owner may turn it off again; going back to managed leaves it as is.
      await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'customer', rpcEnabled: true } })
    } catch (err) {
      await writeMirror(projectId, 'managed').catch(() => {})
      throw err
    }
    // The project's migrations will call the session helpers (backenly_jwt,
    // backenly_auth_time, backenly_session_is_live) from their policies and
    // functions, possibly before anyone has signed in, which is when they
    // would otherwise first appear. Made now, after the mirror, so the event
    // trigger already treats the schema as the project's. A failure here
    // leaves the mode set: the first sign-in makes them.
    try {
      const { workspaceRawClient } = await import('@/lib/data-plane/regional')
      const { resolveWorkspaceSchema } = await import('@/lib/services/workspace-pool')
      const { ensureSessionsTable } = await import('@/lib/auth/end-user-sessions')
      await ensureSessionsTable(await workspaceRawClient(projectId), await resolveWorkspaceSchema(projectId))
    } catch (err) {
      console.warn(`[SecurityMode] ${projectId} is customer-managed, but its session helpers were not made yet:`, (err as Error)?.message)
    }
    await makePlatformTables(projectId)
  } else {
    await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'managed' } })
    try {
      await writeMirror(projectId, 'managed')
    } catch (err) {
      await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'customer' } }).catch(() => {})
      throw err
    }
  }

  await prisma.auditLog
    .create({
      data: {
        projectId,
        userId: actor.userId ?? undefined,
        action: 'SECURITY_MODE_CHANGED',
        type: 'security',
        details: JSON.stringify({ from: current, to: mode }),
        timestamp: new Date(),
      },
    })
    .catch((err: unknown) => {
      console.warn(`[SecurityMode] ${projectId} is now ${mode}, but the audit entry was not written:`, (err as Error)?.message)
    })

  // This process answers from the row at once; others within ten seconds.
  requestModeGeneration += 1
  requestModeCache.delete(projectId)
  requestModeStates.delete(projectId)
  requestModeReads.delete(projectId)
  return { mode, changed: true }
}

/**
 * The tables of Backenly's that a project's own SQL names, made when it takes
 * over its security rather than when each is first needed: its people
 * (`users`), which its foreign keys reference, and its files' records
 * (`storage_objects`). They used to arrive with the first sign-up and the
 * first upload, so migrations run before either failed with 42P01.
 *
 * Each is tried on its own, a failure is logged, and the first sign-up or
 * upload makes what is missing, as before.
 */
async function makePlatformTables(projectId: string): Promise<void> {
  await makeUsersTableForOwnSql(projectId)
  try {
    const { makeStorageObjectsTable } = await import('@/lib/storage/object-metadata')
    await makeStorageObjectsTable(projectId)
  } catch (err) {
    console.warn('[SecurityMode] its storage_objects table was not made yet', { projectId, error: (err as Error)?.message })
  }
  try {
    const { syncDirectAccessGrants } = await import('@/lib/services/direct-access')
    await syncDirectAccessGrants(projectId)
  } catch (err) {
    console.warn("[SecurityMode] its logins' access was not synced", { projectId, error: (err as Error)?.message })
  }
}

/**
 * A customer-managed project's `users` table, once it is clear that Backenly
 * signs its people in: auth was built for it, or one of its sign-in settings was
 * changed from what every project starts with (closed sign-up, codes, verified
 * addresses). Called when the
 * project takes over its security and when those settings are saved
 * (lib/services/auth-email-policy.ts), whichever comes last.
 *
 * Until then the name is left alone: it may be a table of the project's own
 * that its migrations are about to make. Never throws: the first sign-up makes
 * the table too.
 */
export async function makeUsersTableForOwnSql(projectId: string): Promise<void> {
  try {
    if ((await getSecurityMode(projectId)) !== 'customer') return
    const { isEndUserAuthEnabled } = await import('@/lib/services/auth-status')
    const settings = await prisma.projectAuthConfig.findUnique({
      where: { projectId },
      select: { signUpMode: true, emailCodesEnabled: true, requireEmailVerification: true },
    })
    const chosen = settings?.signUpMode === 'closed' || settings?.emailCodesEnabled === true || settings?.requireEmailVerification === true
    if (!chosen && !(await isEndUserAuthEnabled(projectId))) return
    const { ensureAuthUsersTable } = await import('@/lib/services/end-user-auth-table')
    await ensureAuthUsersTable(projectId, { email: null })
  } catch (err) {
    console.warn('[SecurityMode] its users table was not made yet', { projectId, error: (err as Error)?.message })
  }
}

/** Forget the request-path answers, so the next request reads the row: for tests and tools that change the mode directly. */
export function clearRequestModeCache(): void {
  requestModeGeneration += 1
  requestModeCache.clear()
  requestModeStates.clear()
  requestModeReads.clear()
}
