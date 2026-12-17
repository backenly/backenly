/**
 * END-USER AUTH TABLE CONTRACT
 * ============================
 * Single source of truth for the shape of `workspace_{projectId}.users` — the
 * table that backs every project's end-user authentication: signup, signin,
 * OAuth, password reset and token refresh.
 *
 * THE PROBLEM THIS SOLVES
 * -----------------------
 * `users` is created by whichever path runs first: the AI from a developer
 * prompt ("a social app with users"), a CREATE_TABLE action, or an auth route's
 * own CREATE TABLE IF NOT EXISTS. Each can produce a *different* column set —
 * `password` vs `password_hash`, `createdAt` vs `created_at`, with or without
 * `role` / `is_blocked`.
 *
 * The auth routes used to hardcode column names (`RETURNING ... role`,
 * `UPDATE ... SET password`, `INSERT ... "createdAt"`). The moment the live
 * table lacked that exact column, Postgres raised SQLSTATE 42703 and the route
 * returned HTTP 500 — e.g. signup failing with `column "role" does not exist`,
 * which in turn fails the deploy readiness gate's live-endpoint check.
 *
 * THE CONTRACT
 * ------------
 * The auth system OWNS this table. `ensureAuthUsersTable` guarantees a
 * project's `users` table satisfies the auth contract before any auth route
 * touches it:
 *   - creates the table (canonical shape) when it does not exist;
 *   - self-heals an existing table with ADD COLUMN IF NOT EXISTS for any
 *     missing canonical column. Every addition is nullable or has a constant
 *     default, so on PostgreSQL 11+ it is a metadata-only operation — instant,
 *     with existing rows never rewritten.
 *
 * Callers then build SQL from the returned `AuthUsersSchema` descriptor instead
 * of hardcoding column names. A column the descriptor does not list is never
 * referenced — schema drift can no longer produce a 500.
 */

import { prisma } from '@/lib/db'
import { isCheckAccountAddress } from '@/lib/services/check-accounts'
import { workspaceRawClient, type WorkspaceRawClient } from '@/lib/data-plane/regional'
import { sqlStateOf } from '@/lib/db/existing-rows'

/** One row of `information_schema.columns` for the users table. */
export interface AuthUsersColumn {
  column_name: string
  data_type: string
  is_nullable: string
  column_default: string | null
}

/** Resolved description of a project's live `users` table. */
export interface AuthUsersSchema {
  /** The project whose database, in its region, holds this table. */
  projectId: string
  /** `workspace_{projectId}` */
  schemaName: string
  /** Every column currently present on the users table. */
  columns: Set<string>
  /** Full column metadata in ordinal order — used to build drift-tolerant INSERTs. */
  columnMeta: AuthUsersColumn[]
  /** Physical column holding the password hash: `password` or `password_hash`. */
  passwordColumn: string
  /** Physical created-at column (`createdAt` | `created_at`), or null if none. */
  createdAtColumn: string | null
  /** Physical updated-at column (`updatedAt` | `updated_at`), or null if none. */
  updatedAtColumn: string | null
  /** Physical last-login column (`last_login` | `lastLogin`), or null if none. */
  lastLoginColumn: string | null
  hasRole: boolean
  hasIsBlocked: boolean
  hasName: boolean
}

/** A ready-to-run INSERT for a new end-user row. */
export interface UserInsertPlan {
  /** `INSERT INTO "schema"."users" (...) VALUES (...) RETURNING ...` */
  sql: string
  /** Positional parameters for `sql`. */
  values: unknown[]
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * SQL boolean that is TRUE for a synthetic internal account — the throwaway
 * users the behavioral verifier creates on every deploy to exercise signup /
 * signin / RLS. They live in the real `users` table but must NEVER surface in a
 * developer's Auth dashboard or count toward their identity metrics.
 *
 * They are identified by a reserved test email domain:
 *   - any `.internal` domain (`…@backenly.internal`, `…@test.internal`,
 *     `…@backenly-test.internal`) — `.internal` is reserved for private use
 *     (RFC 8375) and can never belong to a real end-user;
 *   - `backenly-selftest.com` — used by legacy API self-test tooling.
 *
 * Safe and future-proof: any new verifier that uses a `.internal` domain is
 * covered automatically. Interpolate directly into a WHERE clause — it contains
 * no user input.
 */
export const SYNTHETIC_USER_SQL =
  `(email ILIKE '%@%.internal' OR email ILIKE '%@backenly-selftest.com')`

/**
 * True for the exact address of one of Backenly's own check accounts
 * (lib/services/check-accounts.ts). Not for every `.internal` address: people
 * have those. What such an account is spared (quota, sign-up hooks, logout
 * revocation) is decided per request by isPlatformProbe
 * (lib/security/platform-probe.ts), which also needs the platform's token.
 */
export function isReservedTestEmail(email: string | null | undefined): boolean {
  return isCheckAccountAddress(email)
}

/**
 * Remove the synthetic auth artifacts a behavioral / contract verifier leaves in
 * a project's workspace schema.
 *
 * WHY: verifiers sign up throwaway `…@*.internal` accounts through the REAL
 * signup / logout endpoints to exercise auth on every deploy. Those endpoints
 * have side effects — signup issues an `_email_verifications` token, logout
 * blacklists a `jti` — but the verifier cleanup only ever deleted the `users`
 * row. The orphaned side-effect rows then surfaced in the developer's Tables
 * inspector (`_email_verifications`, `_token_blacklist`, …) looking like data
 * that appeared "automatically". Source-level guards now stop those writes for
 * `.internal` accounts, and this helper both cleans up whatever already leaked
 * and lets each verifier self-heal on its next run.
 *
 * Runs under SERVICE-ROLE — the users table is RLS-FORCED, so a plain DELETE
 * matches zero rows and the synthetic account leaks forever.
 *
 * Two modes:
 *   - `{ email }` → targeted: delete exactly one account's rows. Race-free, so
 *     a verifier can call it in its own `finally` without clobbering a
 *     concurrently-running verifier's in-flight synthetic user.
 *   - no email → sweep: delete Backenly's own check accounts in the project,
 *     matched by their exact addresses (lib/services/check-accounts.ts), never
 *     every `.internal` address: people have those. With `olderThanMinutes`,
 *     only accounts created longer ago than that, so a check still in
 *     progress keeps its own (lib/services/check-account-cleanup.ts).
 *
 * `_token_blacklist` is keyed by `jti`, not email, so it is only reachable in
 * sweep mode: expired entries are always dropped (the token is already dead),
 * and the whole table is cleared ONLY when the project has no users left — the
 * runtime never re-validates user existence, so we must never delete a blacklist
 * entry that could still be guarding a live token belonging to a real user.
 *
 * Idempotent, best-effort per table, and never throws.
 */
export async function purgeSyntheticAuthArtifacts(
  projectId: string,
  opts?: { email?: string; olderThanMinutes?: number },
): Promise<{ table: string; deleted: number }[]> {
  const schemaName = `workspace_${projectId}`
  const { executeWithUserContext } = await import('./workspace-rls')
  const { CHECK_ACCOUNT_SQL } = await import('./check-accounts')
  const results: { table: string; deleted: number }[] = []

  // Case-insensitive exact match for targeted mode (ILIKE would treat the `_`
  // in `__http_bv_…` as a wildcard); Backenly's exact check-account addresses
  // for sweeps.
  const match = opts?.email
    ? { where: 'LOWER(email) = LOWER($1)', params: [opts.email] as unknown[] }
    : { where: CHECK_ACCOUNT_SQL, params: [] as unknown[] }

  // Which optional auth side-tables actually exist here. Without this
  // pre-check, every absent table still issued a DELETE that Prisma logged as
  // `prisma:error … relation does not exist` before the catch below swallowed
  // it — three red blocks per probe run, per project, for a non-event. Real
  // failures were getting lost in that noise.
  const existing = new Set<string>()
  // Whether the lookup ANSWERED, as distinct from what it answered.
  //
  // This was inferred from `existing.size > 0`, which conflates "introspection
  // failed" with "this schema has no tables" — and the second is exactly what a
  // freshly installed deployment looks like. So on the one deployment where the
  // pre-check mattered most it was skipped, every DELETE was attempted, and a
  // brand-new install's log filled with `relation ... does not exist` for
  // users, _email_verifications, _magic_links and _password_resets on every
  // probe run. The operator's first impression of their own install was a wall
  // of Prisma errors describing a non-event.
  let introspected = false
  try {
    const present = await executeWithUserContext<{ table_name: string }>(
      projectId,
      '', true,
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1`,
      [schemaName],
    )
    for (const r of present) existing.add(r.table_name)
    introspected = true
  } catch {
    /* introspection failed — fall through and let each purge try as before */
  }

  // Each executeWithUserContext runs in its own transaction, so a table that
  // does not exist in this project fails just its own DELETE, not the batch.
  const purge = async (table: string, where: string, params: unknown[]): Promise<void> => {
    // Skip whenever introspection ANSWERED and did not list this table. An
    // empty answer is a real answer: a fresh workspace has no tables yet.
    if (introspected && !existing.has(table)) return
    try {
      const rows = await executeWithUserContext<{ x: number }>(
        projectId,
        '', true,
        `DELETE FROM "${schemaName}"."${table}" WHERE ${where} RETURNING 1 AS x`,
        params,
      )
      if (rows.length > 0) results.push({ table, deleted: rows.length })
    } catch {
      /* table absent for this project, or non-fatal — skip */
    }
  }

  // A sweep limited by age reads it from the users table's created-at column.
  // A table without one is left alone: its accounts' age cannot be told.
  let usersMatch: { where: string; params: unknown[] } | null = match
  if (!opts?.email && opts?.olderThanMinutes !== undefined) {
    const created = (await introspectAuthUsersTable(projectId).catch(() => null))?.createdAtColumn ?? null
    const ageParam = match.params.length + 1
    usersMatch = created
      ? {
          where: `${match.where} AND "${created}" < now() - make_interval(mins => $${ageParam}::int)`,
          params: [...match.params, Math.max(0, Math.floor(opts.olderThanMinutes))],
        }
      : null
  }
  if (usersMatch) await purge('users', usersMatch.where, usersMatch.params)
  await purge('_email_verifications', match.where, match.params)
  await purge('_magic_links', match.where, match.params)
  await purge('_password_resets', match.where, match.params)

  // Only expired revocations go, even where no user is left. A signed-out
  // token stays valid until it expires and the runtime does not check that its
  // user still exists, so emptying the list while tokens it holds are live
  // would let them work again. This runs hourly for every project.
  if (!opts?.email) await purge('_token_blacklist', 'expires_at < NOW()', [])

  return results
}

/**
 * An address as an account stores it: trimmed and lowercased, so `Ana@…` and
 * `ana@…` are one account, as Supabase lowercases every address it takes
 * (supabase/auth `validateEmail`).
 */
export function normalizeEndUserEmail(address: string): string {
  return address.trim().toLowerCase()
}

/** The unique index that holds each address once whatever its capitals. */
export const EMAIL_LOWER_INDEX = 'users_email_lower_unique'

/**
 * The account an address names, read as the service role: `columns` of it.
 *
 * The address stored exactly as given wins; otherwise the one account whose
 * address differs from it only in capitals. Two or more of those, which only
 * accounts made before addresses were stored lowercased can be, name no
 * account (`ambiguous`), and the caller answers as it answers an address with
 * none: a sign-in refuses, a reset sends nothing.
 */
export async function resolveEndUserByEmail<T extends Record<string, any> = Record<string, any>>(
  projectId: string,
  schemaName: string,
  address: string,
  columns = '*',
): Promise<{ user: T | null; ambiguous: boolean }> {
  const { executeWithUserContext } = await import('./workspace-rls')
  const rows = await executeWithUserContext<T & { backenly_exact_match: boolean }>(
    projectId,
    '',
    true,
    `SELECT ${columns}, ("email" = $1) AS "backenly_exact_match"
       FROM "${schemaName}"."users"
      WHERE lower("email") = lower($1)
      ORDER BY ("email" = $1) DESC
      LIMIT 2`,
    [address],
  )
  const first = rows[0]
  if (!first) return { user: null, ambiguous: false }
  if (!first.backenly_exact_match && rows.length > 1) return { user: null, ambiguous: true }
  const { backenly_exact_match: _exact, ...user } = first
  return { user: user as unknown as T, ambiguous: false }
}

/**
 * Whether an account already has this address, whatever its capitals; `exceptId`
 * leaves one account out (the one an update is changing).
 */
export async function endUserEmailTaken(
  projectId: string,
  schemaName: string,
  address: string,
  exceptId?: string,
): Promise<boolean> {
  const { executeWithUserContext } = await import('./workspace-rls')
  const rows = await executeWithUserContext<{ taken: number }>(
    projectId,
    '',
    true,
    `SELECT 1 AS taken FROM "${schemaName}"."users"
      WHERE lower("email") = lower($1)${exceptId !== undefined ? ` AND "id"::text <> $2` : ''}
      LIMIT 1`,
    exceptId !== undefined ? [address, exceptId] : [address],
  )
  return rows.length > 0
}

/** Read the current column list of `workspace_{projectId}.users`. */
async function introspectColumns(db: WorkspaceRawClient, schemaName: string): Promise<AuthUsersColumn[]> {
  return db.$queryRawUnsafe<AuthUsersColumn[]>(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'users'
      ORDER BY ordinal_position`,
    schemaName,
  )
}

/** Turn a raw column list into the resolved `AuthUsersSchema` descriptor. */
function describe(projectId: string, schemaName: string, cols: AuthUsersColumn[]): AuthUsersSchema {
  const columns = new Set(cols.map((c) => c.column_name))
  return {
    projectId,
    schemaName,
    columns,
    columnMeta: cols,
    passwordColumn: columns.has('password')
      ? 'password'
      : columns.has('password_hash')
        ? 'password_hash'
        : 'password',
    createdAtColumn: columns.has('createdAt')
      ? 'createdAt'
      : columns.has('created_at')
        ? 'created_at'
        : null,
    updatedAtColumn: columns.has('updatedAt')
      ? 'updatedAt'
      : columns.has('updated_at')
        ? 'updated_at'
        : null,
    lastLoginColumn: columns.has('last_login')
      ? 'last_login'
      : columns.has('lastLogin')
        ? 'lastLogin'
        : null,
    hasRole: columns.has('role'),
    hasIsBlocked: columns.has('is_blocked'),
    hasName: columns.has('name'),
  }
}

/**
 * Describe a project's `users` table WITHOUT running any DDL.
 *
 * Use for read / update-only auth paths (reset-password, refresh-token) where
 * the table is already guaranteed to exist and the caller only needs to know
 * which physical column names to reference.
 *
 * `schemaName` is the environment's schema: a preview branch's when the request
 * presented a branch key (lib/branches/auth-environment.ts), production's
 * otherwise.
 */
export async function introspectAuthUsersTable(
  projectId: string,
  schemaName: string = `workspace_${projectId}`,
): Promise<AuthUsersSchema> {
  // The project's database, in its region.
  const db = await workspaceRawClient(projectId)
  return describe(projectId, schemaName, await introspectColumns(db, schemaName))
}

/**
 * The cast that binds a user id as the `id` column's own type, for a lookup by
 * id. A bare `$1` arrives as text and `uuid = text` has no operator (42883);
 * matching the column's type also keeps its primary-key index usable. The same
 * rule as stampLastLogin, below.
 */
export function userIdCast(schema: AuthUsersSchema): string {
  const type = schema.columnMeta.find((c) => c.column_name === 'id')?.data_type ?? ''
  if (type === 'uuid') return '::uuid'
  return ['smallint', 'integer', 'bigint'].includes(type) ? '::bigint' : ''
}

/**
 * A verifier account asked for end-user auth to be provisioned. Refused: see
 * ensureAuthUsersTable. Signup routes answer it with 503 AUTH_NOT_CONFIGURED,
 * which every probe already reads as "auth is not set up here".
 */
export class AuthNotProvisionedError extends Error {
  readonly code = 'AUTH_NOT_CONFIGURED'
  constructor() {
    super('Authentication is not set up for this project yet.')
    this.name = 'AuthNotProvisionedError'
  }
}

/**
 * Guarantee `workspace_{projectId}.users` satisfies the auth contract, then
 * return its descriptor.
 *
 * Safe to call on every signup / OAuth callback: it is idempotent and cheap
 * (introspection plus, at most, one ALTER on the very first call per project).
 *
 * `requestedBy` is required so every caller states whose request this is. A
 * verifier account (`isReservedTestEmail`) may use an auth table that exists
 * but may never create one, or the schema around it. Monitoring that
 * provisions is how a named-only project would grow a `users` table nobody
 * built, and it re-created a workspace schema an operator had just dropped in
 * the middle of a restore: the contract probe's signup ran
 * CREATE SCHEMA IF NOT EXISTS between the platform replay and the workspace
 * replay, and the restore failed on "schema already exists".
 *
 * `schemaName` is a preview branch's schema when the request presented a branch
 * key. A branch gets its `users` table the same way production does, in its own
 * schema, and never creates the schema itself: a branch schema exists exactly as
 * long as the branch does, and recreating one that a merge or discard had just
 * dropped would leave a schema nothing serves or cleans up.
 */
export async function ensureAuthUsersTable(
  projectId: string,
  requestedBy: { email: string | null | undefined },
  schemaName: string = `workspace_${projectId}`,
): Promise<AuthUsersSchema> {
  const onBranch = schemaName !== `workspace_${projectId}`
  // The project's database, in its region. A branch schema lives beside the
  // project's own, so it is reached the same way.
  const db = await workspaceRawClient(projectId)

  // 1. The table as it is. Healthy, which is nearly always, it is read and
  //    nothing more: no DDL, and no change opened.
  let cols = await introspectColumns(db, schemaName)
  const creating = cols.length === 0
  if (creating && isReservedTestEmail(requestedBy.email)) throw new AuthNotProvisionedError()

  // 2. What the auth contract still needs: the table itself, any missing
  //    canonical auth column, and the row-level security that keeps each user
  //    to their own row. Each column is nullable or has a constant default, so
  //    adding it is metadata-only on PG 11+ and no row is rewritten. Password
  //    and timestamp columns are added only when NEITHER naming variant is
  //    present, so a developer's `password_hash` / `created_at` table is left
  //    exactly as it is.
  const heal = creating ? [] : missingContractColumns(new Set(cols.map((c) => c.column_name)))
  const policyMissing = await usersRlsPolicyMissing(db, projectId, onBranch ? schemaName : null)
  if (!creating && heal.length === 0 && !policyMissing) return describe(projectId, schemaName, cols)

  // 3. Whatever is missing, as one governed change (changeUsersTable): this
  //    runs on a sign-up, a sign-in by link or code, a reset or the admin API,
  //    and an addition made outside the change history was reported by
  //    Backenly's own drift check as a change made outside the governed
  //    pipeline. On a preview branch it runs directly.
  const title = creating
    ? 'Create the users table for sign-in'
    : heal.length > 0
      ? `Add ${namesInWords(heal.map((h) => h.name))} to users for sign-in`
      : 'Keep each user to their own row in users'
  await changeUsersTable(projectId, schemaName, title, async () => {
    if (creating) {
      if (!onBranch) await db.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`)
      await db.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "${schemaName}"."users" (
          "id"           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "email"        TEXT UNIQUE NOT NULL,
          "password"     TEXT,
          "name"         TEXT,
          "role"         TEXT NOT NULL DEFAULT 'user',
          "is_blocked"   BOOLEAN NOT NULL DEFAULT FALSE,
          "last_login"   TIMESTAMP WITH TIME ZONE,
          "createdAt"    TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          "updatedAt"    TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
        )
      `)
      // A table made here holds each address once, whatever its capitals. A
      // table that already existed gets the index from
      // scripts/end-user-email-uniqueness.ts, which adds it only where no two
      // addresses differ only in capitals.
      await db
        .$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "${EMAIL_LOWER_INDEX}" ON "${schemaName}"."users" (lower("email"))`)
        .catch((e: any) => {
          // Created at the same moment by another first sign-up.
          if (!['42P07', '23505'].includes(sqlStateOf(e) ?? '')) throw e
        })
    }
    if (heal.length > 0) {
      await db.$executeRawUnsafe(`ALTER TABLE "${schemaName}"."users" ${heal.map((h) => h.add).join(', ')}`)
    }
    // A user must only be able to read and update their OWN record (id =
    // current_user_id). Without this the autonomy loop forever flags "User
    // Auth Flow incomplete: missing rls_on_users", so the gap is closed at the
    // single point that owns the table. Auth routes (signup/signin/reset) read
    // users under SERVICE-ROLE, which bypasses this policy, so credential flows
    // are unaffected. Non-fatal.
    await ensureUsersRlsPolicy(db, projectId, onBranch ? schemaName : null).catch((e) => {
      console.warn(`[AuthUsersTable] users RLS ensure failed (non-fatal): ${e?.message}`)
    })
  })

  cols = await introspectColumns(db, schemaName)
  return describe(projectId, schemaName, cols)
}

/** One canonical auth column the table lacks: its name, and the ADD that brings it. */
interface MissingColumn {
  name: string
  add: string
}

/** The canonical auth columns a users table lacks. */
function missingContractColumns(have: Set<string>): MissingColumn[] {
  const missing: MissingColumn[] = []
  if (!have.has('password') && !have.has('password_hash')) missing.push({ name: 'password', add: `ADD COLUMN IF NOT EXISTS "password" TEXT` })
  if (!have.has('name')) missing.push({ name: 'name', add: `ADD COLUMN IF NOT EXISTS "name" TEXT` })
  if (!have.has('role')) missing.push({ name: 'role', add: `ADD COLUMN IF NOT EXISTS "role" TEXT NOT NULL DEFAULT 'user'` })
  if (!have.has('is_blocked')) missing.push({ name: 'is_blocked', add: `ADD COLUMN IF NOT EXISTS "is_blocked" BOOLEAN NOT NULL DEFAULT FALSE` })
  if (!have.has('last_login') && !have.has('lastLogin')) {
    missing.push({ name: 'last_login', add: `ADD COLUMN IF NOT EXISTS "last_login" TIMESTAMP WITH TIME ZONE` })
  }
  if (!have.has('createdAt') && !have.has('created_at')) {
    missing.push({ name: 'createdAt', add: `ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()` })
  }
  if (!have.has('updatedAt') && !have.has('updated_at')) {
    missing.push({ name: 'updatedAt', add: `ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()` })
  }
  return missing
}

/** "role", "role and name", "role, name and is_blocked". */
function namesInWords(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/**
 * Change the users table as one governed change (lib/changes/ledger.ts), so
 * the change is in the project's history and its schema baseline moves with
 * it. Auth code changes this table from requests: a sign-up, a sign-in, a
 * link, the admin users API, an agent's block. Made any other way, Backenly's
 * own drift check reported each addition as a change made outside the
 * governed pipeline and asked the owner to approve it. Inside a change already
 * open it joins that change.
 *
 * A preview branch's schema is not in production's history: there `work` runs
 * directly.
 */
export async function changeUsersTable(
  projectId: string,
  schemaName: string,
  title: string,
  work: () => Promise<unknown>,
): Promise<void> {
  if (schemaName !== `workspace_${projectId}`) {
    await work()
    return
  }
  const { governedChange } = await import('@/lib/changes/ledger')
  await governedChange(projectId, title, work)
  await followUsersTable(projectId)
}

/**
 * After the users table was made or changed: auth.users shows it as it is now
 * (lib/postgrest/auth-schema.ts), and the project's database logins can read
 * and reference it. A login used to have no access to a users table made after
 * it, so a foreign key to it was refused until the login was issued again
 * (production, 2026-12-14). The grants sync does both, and nothing on a
 * database without the helpers. Awaited, because the developer's next step may
 * be that foreign key; never a reason for the sign-up or the change to fail.
 */
export async function followUsersTable(projectId: string): Promise<void> {
  try {
    const { syncDirectAccessGrants } = await import('@/lib/services/direct-access')
    await syncDirectAccessGrants(projectId)
  } catch (err) {
    console.warn("[AuthUsersTable] the users table changed, but its logins' access was not synced", { projectId, error: (err as Error)?.message ?? String(err) })
  }
}

/** Whether the users table still needs the row-level security ensureUsersRlsPolicy installs. */
async function usersRlsPolicyMissing(db: WorkspaceRawClient, projectId: string, branchSchema: string | null): Promise<boolean> {
  if (branchSchema) {
    const policies = await db.$queryRawUnsafe<unknown[]>(
      `SELECT 1 FROM pg_policies WHERE schemaname = $1 AND tablename = 'users' LIMIT 1`,
      branchSchema,
    )
    return policies.length === 0
  }
  return !(await prisma.permissionPolicy.findFirst({ where: { projectId, tableName: 'users' }, select: { id: true } }))
}

/**
 * Idempotently install the `own_rows` RLS policy on the users table, keyed on
 * `id` (the users table's own primary key is the ownership column). Runs the DDL
 * at most once per project — after a PermissionPolicy row exists it is a single
 * indexed lookup that returns early.
 *
 * A branch keeps no PermissionPolicy rows (they describe production), so on a
 * branch the catalog is the record: a `users` table cloned with its policies, or
 * given them by an earlier sign-up, is left alone.
 */
async function ensureUsersRlsPolicy(
  db: WorkspaceRawClient,
  projectId: string,
  branchSchema: string | null,
): Promise<void> {
  if (branchSchema) {
    const policies = await db.$queryRawUnsafe<unknown[]>(
      `SELECT 1 FROM pg_policies WHERE schemaname = $1 AND tablename = 'users' LIMIT 1`,
      branchSchema,
    )
    if (policies.length > 0) return
  } else {
    const existing = await prisma.permissionPolicy.findFirst({
      where: { projectId, tableName: 'users' },
      select: { id: true },
    })
    if (existing) return
  }

  const { applyPermissionPolicy } = await import('./workspace-rls')
  const result = await applyPermissionPolicy(projectId, {
    tableName: 'users',
    template: 'own_rows',
    userIdColumn: 'id',
  }, branchSchema ? { schemaName: branchSchema } : {})
  if (result.success) {
    console.log(`[AuthUsersTable] ✅ own_rows RLS applied to users (id-scoped) for ${projectId}`)
  } else {
    console.warn(`[AuthUsersTable] users RLS not applied: ${result.message}`)
  }
}

/**
 * CHECK-constraint allowed values for the users table.
 *
 * Returns a map of column → first quoted literal in the CHECK expression
 * (e.g. `role IN ('admin','customer')` → `{ role: 'admin' }`). Lets signup
 * honour a developer's enum-style constraints instead of 500-ing with a 23514
 * when our hardcoded default ('user', 'active', …) is not in their list.
 */
async function loadCheckConstraintValues(
  db: WorkspaceRawClient,
  schemaName: string,
): Promise<Record<string, string>> {
  try {
    const rows = await db.$queryRawUnsafe<
      { attname: string; consrc: string }[]
    >(
      `SELECT a.attname, pg_get_constraintdef(c.oid) AS consrc
         FROM pg_constraint c
         JOIN pg_class t      ON t.oid = c.conrelid
         JOIN pg_namespace n  ON n.oid = t.relnamespace
         JOIN pg_attribute a  ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'c'
          AND n.nspname = $1
          AND t.relname = 'users'`,
      schemaName,
    )
    const out: Record<string, string> = {}
    for (const row of rows) {
      const m = row.consrc.match(/'([^']+)'/)
      if (m) out[row.attname] = m[1]
    }
    return out
  } catch {
    return {}
  }
}

/** Type-safe placeholder value for a required column we have no value for. */
function fallbackFor(dataType: string): unknown {
  const t = dataType.toLowerCase()
  if (t.includes('bool')) return false
  if (
    t.includes('int') ||
    t.includes('numeric') ||
    t.includes('real') ||
    t.includes('double') ||
    t.includes('float') ||
    t.includes('decimal')
  )
    return 0
  if (t.includes('json')) return '{}'
  if (t.includes('timestamp') || t === 'date' || t.includes('time'))
    return new Date().toISOString()
  return ''
}

/**
 * Build a schema-tolerant INSERT for a new end-user row.
 *
 * `provided` is a map of column → value the caller wants set (id, email, name,
 * password, plus any OAuth columns). The builder:
 *   - includes only columns that actually exist on the table;
 *   - lets the database assign `id` whenever the column has a default
 *     (gen_random_uuid() or a SERIAL sequence) — the real id comes back via
 *     RETURNING, so this works for both UUID and integer primary keys;
 *   - honours CHECK constraints (a developer's `role IN ('admin','customer')`
 *     would otherwise reject the hardcoded 'user' default → SQLSTATE 23514);
 *   - supplies a type-safe fallback for any other NOT NULL column without a
 *     default, so a developer-added required column never 500s signup;
 *   - produces a RETURNING clause that lists ONLY columns that exist.
 *
 * The caller is responsible for executing `plan.sql` with `plan.values`
 * (under service-role context — signup runs before the user has a session).
 */
export async function buildUserInsert(
  schema: AuthUsersSchema,
  provided: Record<string, unknown>,
): Promise<UserInsertPlan> {
  const { schemaName, columnMeta } = schema

  // The catalog of the project's database, in its region. Outside the
  // lookup's fail-soft catch: an unreachable region is not "no constraints".
  const db = await workspaceRawClient(schema.projectId)
  const checkOverrides = await loadCheckConstraintValues(db, schemaName)

  // Well-known defaults for standard auth columns. Caller-provided values win.
  const known: Record<string, unknown> = {
    role: checkOverrides.role ?? 'user',
    status: checkOverrides.status ?? 'active',
    is_active: true,
    is_blocked: false,
    email_verified: false,
    verified: false,
    // Any other text column with a CHECK constraint inherits its first allowed
    // literal — keeps signup tolerant of custom enum-style columns.
    ...Object.fromEntries(
      Object.entries(checkOverrides).filter(
        ([k]) => k !== 'role' && k !== 'status',
      ),
    ),
    ...provided,
  }

  // Timestamp columns: set to "now" under their actual physical name so a
  // NOT NULL timestamp without a default still gets a value.
  if (schema.createdAtColumn && known[schema.createdAtColumn] === undefined)
    known[schema.createdAtColumn] = new Date().toISOString()
  if (schema.updatedAtColumn && known[schema.updatedAtColumn] === undefined)
    known[schema.updatedAtColumn] = new Date().toISOString()

  const cols: string[] = []
  const vals: unknown[] = []
  const types: string[] = []

  for (const col of columnMeta) {
    const n = col.column_name
    // Auto-generating primary key (UUID default or SERIAL sequence): let the
    // database assign it and read it back via RETURNING.
    if (n === 'id' && col.column_default !== null) continue

    if (n in known && known[n] !== undefined) {
      cols.push(`"${n}"`)
      vals.push(known[n])
      types.push(col.data_type)
      continue
    }
    // Columns that are nullable or have a default can be safely omitted.
    if (col.column_default !== null || col.is_nullable === 'YES') continue
    // A required column we have no value for — supply a type-safe fallback so
    // the INSERT still succeeds.
    cols.push(`"${n}"`)
    vals.push(fallbackFor(col.data_type))
    types.push(col.data_type)
  }

  const placeholders = vals.map((v, i) => {
    const dt = (types[i] ?? '').toLowerCase()
    if (typeof v === 'string' && UUID_RE.test(v)) return `$${i + 1}::uuid`
    if (dt.includes('timestamp') || dt === 'date' || dt.includes('time'))
      return `$${i + 1}::timestamptz`
    if (dt.includes('json')) return `$${i + 1}::jsonb`
    return `$${i + 1}`
  })

  // RETURNING only ever names columns that exist on the table.
  const wanted = ['id', 'email', 'name', 'role'].filter((c) =>
    schema.columns.has(c),
  )
  const returning =
    wanted.length > 0 ? wanted.map((c) => `"${c}"`).join(', ') : '*'

  return {
    sql: `INSERT INTO "${schemaName}"."users" (${cols.join(', ')})
          VALUES (${placeholders.join(', ')})
          RETURNING ${returning}`,
    values: vals,
  }
}

/** A project's users.id type as a cast, read once in a while: the stamp below binds the id as it. */
const usersIdCast = new Map<string, { cast: string; at: number }>()
const ID_CAST_TTL_MS = 10 * 60_000

/**
 * Record that an end user is active now. trackEndUserActive calls it for every
 * kind of use: a sign-up, a sign-in on either server, a refresh, OAuth, a
 * magic link, and a request made with their token (once a day). The Auth
 * page's "Active in 30 days" and each user's "Last active" read last_login.
 * Production QA (2026-11-09): users who signed up and kept using their token
 * read "Last active: Never", and "Active in 30 days" counted 1 of the 10
 * users using the app, because only a sign-in or a refresh stamped it.
 *
 * One UPDATE by primary key, the id bound as its column's type (see
 * stampLastLogin). A table without last_login gets it from stampLastLogin at
 * the next sign-in; until then this does nothing. Never throws.
 */
export async function stampLastActive(projectId: string, userId: string): Promise<void> {
  try {
    const { executeWithUserContext } = await import('./workspace-rls')
    const schemaName = `workspace_${projectId}`
    let known = usersIdCast.get(projectId)
    if (!known || Date.now() - known.at > ID_CAST_TTL_MS) {
      const idType = await executeWithUserContext<{ data_type: string }>(
        projectId,
        '',
        true,
        `SELECT data_type FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'id'`,
        [schemaName],
      )
      const dataType = idType[0]?.data_type ?? ''
      known = {
        cast: dataType === 'uuid' ? '::uuid' : ['smallint', 'integer', 'bigint'].includes(dataType) ? '::bigint' : '',
        at: Date.now(),
      }
      usersIdCast.set(projectId, known)
    }
    await executeWithUserContext(
      projectId,
      '',
      true,
      `UPDATE "${schemaName}"."users" SET "last_login" = NOW() WHERE id = $1${known.cast}`,
      [String(userId)],
    )
  } catch {
    // Recording activity must never affect the request it describes.
  }
}

/**
 * Record the moment an end-user authenticated, so the Auth dashboard's
 * "active · 30d" metric reflects real activity.
 *
 * Fully self-contained and fire-and-forget safe:
 *   - ensures the `last_login` column exists (metadata-only ADD on PG 11+);
 *   - stamps NOW() for the given user id under SERVICE-ROLE, so the users
 *     table's RLS (own_rows / admin_only) does not block the write.
 *
 * Never throws — call sites `.catch(() => {})` it. A failure here must never
 * break sign-in.
 */
export async function stampLastLogin(
  projectId: string,
  userId: string | number,
  schemaName: string = `workspace_${projectId}`,
): Promise<void> {
  const { executeWithUserContext } = await import('./workspace-rls')
  // The id's type and whether last_login is there, in one read.
  const cols = await executeWithUserContext<{ column_name: string; data_type: string }>(
    projectId,
    '',
    true,
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'users' AND column_name IN ('id', 'last_login')`,
    [schemaName],
  )
  const id = cols.find((c) => c.column_name === 'id')
  if (!id) return // No users table, or none with an id: nobody to stamp.
  // Add the column if a legacy table predates the contract, as one governed
  // change (changeUsersTable). It used to be an ALTER on every sign-in, and
  // the column it added was reported as a change outside the governed pipeline.
  if (!cols.some((c) => c.column_name === 'last_login')) {
    await changeUsersTable(projectId, schemaName, 'Add last_login to users', () =>
      executeWithUserContext(
        projectId,
        '',
        true,
        `ALTER TABLE "${schemaName}"."users" ADD COLUMN IF NOT EXISTS "last_login" TIMESTAMP WITH TIME ZONE`,
      ),
    )
  }
  // Bind the id as the column's own type. A bare $1 arrives as text, and
  // uuid = text has no operator, so on every workspace whose users.id is uuid
  // this stamp failed (quietly: the callers catch it) and "active · 30d" never
  // counted anyone. Casting by the id's shape instead, as buildUserInsert does
  // for its VALUES, would break a text id that happens to hold a uuid. Matching
  // the column's type also keeps its primary-key index usable.
  const dataType = id.data_type
  const cast = dataType === 'uuid'
    ? '::uuid'
    : ['smallint', 'integer', 'bigint'].includes(dataType) ? '::bigint' : ''
  await executeWithUserContext(
    projectId,
    '',
    true,
    `UPDATE "${schemaName}"."users" SET "last_login" = NOW() WHERE id = $1${cast}`,
    [String(userId)],
  )
}
