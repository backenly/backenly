/**
 * THE ADMIN USERS API
 * ===================
 *
 * The project's own server manages its end users with a service-role key:
 *
 *   POST   /v1/{projectId}/auth/admin/users                       create an account
 *   GET    /v1/{projectId}/auth/admin/users?page=&perPage=&email= list accounts
 *   GET    /v1/{projectId}/auth/admin/users/{userId}              one account
 *   PATCH  /v1/{projectId}/auth/admin/users/{userId}              change it (PUT too)
 *   DELETE /v1/{projectId}/auth/admin/users/{userId}              delete it
 *   GET    /v1/{projectId}/auth/admin/users/{userId}/sessions     its live sessions
 *   DELETE /v1/{projectId}/auth/admin/users/{userId}/sessions     sign it out everywhere
 *
 * This is how an app whose sign-up is closed creates its accounts
 * (lib/services/end-user-signup-policy.ts), and how any app's server blocks,
 * renames, re-roles or removes one without a person at the dashboard.
 *
 * The routes are in server/routes/auth.ts, behind the runtime's key check
 * (server/lib/auth.ts): a service-role key only, never a public key, and never
 * from a browser, which that check already refuses for a service-role key. The
 * key also chooses the environment, as everywhere in auth: a preview branch's
 * key manages the branch's users (lib/branches/auth-environment.ts).
 *
 * Every read and write runs as the service role, because the users table is
 * FORCE row-level security with an own-rows policy (end-user-auth-table.ts).
 * Only the columns the table has are referenced, so a table an agent or a
 * migration shaped differently is managed, not broken.
 *
 * A password set here is hashed exactly as sign-up hashes one, and is never
 * returned. An account created with no password signs in by email link or
 * code, or sets a password through the reset flow.
 */

import crypto from 'crypto'
import { z } from 'zod'
import { isRegionError, workspaceRawClient } from '@/lib/data-plane/regional'
import { hashPassword } from '@/lib/auth/password'
import { listUserSessions, revokeUserSessions } from '@/lib/auth/end-user-sessions'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import {
  buildUserInsert,
  changeUsersTable,
  endUserEmailTaken,
  ensureAuthUsersTable,
  introspectAuthUsersTable,
  userIdCast,
  type AuthUsersSchema,
} from '@/lib/services/end-user-auth-table'
import { CHECK_ACCOUNT_SQL, isCheckAccountAddress } from '@/lib/services/check-accounts'
import { canAcceptNewEndUser } from '@/lib/quota/kernel'
import { emitEndUserCreated } from '@/lib/services/end-user-auth-events'
import { isDeliverableAddress } from '@/lib/email/address'
import { addEmailVerifiedColumn, type AuthFlowResult } from '@/lib/services/end-user-auth-flows'
import type { AuthEnvironment } from '@/lib/branches/auth-environment'
import { postgresWords, sqlStateOf } from '@/lib/db/existing-rows'

export const SERVICE_ROLE_REQUIRED_CODE = 'SERVICE_ROLE_REQUIRED'
export const SERVICE_ROLE_REQUIRED_MESSAGE =
  'The admin users API takes a service-role key, sent from your server. A public key cannot create or change accounts.'

/** Who is asking: the project, and the environment the key chose. */
export interface AdminContext {
  projectId: string
  env: AuthEnvironment
}

/** An end-user account as this API reports it. The password is never part of it. */
export interface AdminUser {
  id: string
  email: string
  name: string | null
  /** The app's own role for the user ('user' unless set), carried in their token as user_role. */
  role: string
  /** Whether they proved their address; null when the project has never tracked it. */
  emailVerified: boolean | null
  /** A blocked user cannot sign in, and every request with their token is refused. */
  blocked: boolean
  /** 'email', or the OAuth provider they signed in with. */
  provider: string
  /** What the app's server keeps about the user (Supabase's user_metadata); {} when nothing. */
  metadata: Record<string, unknown>
  createdAt: string | null
  updatedAt: string | null
  lastSignInAt: string | null
}

const DEFAULT_PER_PAGE = 50
const MAX_PER_PAGE = 200
/** The most metadata one user may carry, as JSON text. */
const MAX_METADATA_BYTES = 16 * 1024
const RESERVED_ADDRESS = 'This email address is reserved for Backenly\'s own checks. Use another one.'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function ok(data: unknown, status = 200): AuthFlowResult {
  return { status, body: { data } }
}

function err(code: string, message: string, status: number, details?: Record<string, unknown>): AuthFlowResult {
  return { status, body: { error: { code, message, ...(details && { details }) } } }
}

const notFound = () => err('NOT_FOUND', 'No user with that id in this project.', 404)

// ─── Input ────────────────────────────────────────────────────────────────────

const email = z
  .string({ invalid_type_error: 'email must be a string.' })
  .trim()
  .toLowerCase()
  .refine((value) => isDeliverableAddress(value), { message: 'email must be a valid email address.' })

const password = z
  .string({ invalid_type_error: 'password must be a string.' })
  .min(8, 'password must be at least 8 characters.')
  .max(100, 'password must be at most 100 characters.')

const name = z.string({ invalid_type_error: 'name must be a string.' }).trim().min(1, 'name cannot be empty.').max(100, 'name must be at most 100 characters.')

// The app's own role, carried in the user's token as user_role. Never a
// database role: the token's `role` claim comes from the kind of caller.
const role = z
  .string({ invalid_type_error: 'role must be a string.' })
  .trim()
  .regex(/^[A-Za-z0-9_.:-]{1,64}$/, 'role must be 1 to 64 letters, digits or _ . : -')

// A JSON object of the app's own, at most MAX_METADATA_BYTES as JSON.
const metadata = z
  .record(z.unknown(), { invalid_type_error: 'metadata must be a JSON object.' })
  .refine((value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= MAX_METADATA_BYTES, {
    message: `metadata must be at most ${MAX_METADATA_BYTES / 1024} KB as JSON.`,
  })

const CREATE_INPUT = z
  .object({
    email,
    password: password.optional(),
    name: name.optional(),
    role: role.optional(),
    emailVerified: z.boolean({ invalid_type_error: 'emailVerified must be true or false.' }).optional(),
    // Created blocked (Supabase's ban_duration): it cannot sign in until unblocked.
    blocked: z.boolean({ invalid_type_error: 'blocked must be true or false.' }).optional(),
    metadata: metadata.optional(),
    // Supabase's names for the same things, so a port keeps working.
    email_confirm: z.boolean({ invalid_type_error: 'email_confirm must be true or false.' }).optional(),
    user_metadata: metadata.optional(),
  })
  .strict()

const UPDATE_INPUT = z
  .object({
    email: email.optional(),
    password: password.optional(),
    name: name.nullable().optional(),
    role: role.optional(),
    emailVerified: z.boolean({ invalid_type_error: 'emailVerified must be true or false.' }).optional(),
    blocked: z.boolean({ invalid_type_error: 'blocked must be true or false.' }).optional(),
    metadata: metadata.optional(),
    email_confirm: z.boolean({ invalid_type_error: 'email_confirm must be true or false.' }).optional(),
    user_metadata: metadata.optional(),
  })
  .strict()

/** The fields an account takes, for a refusal that names one it does not. */
const ACCOUNT_FIELDS = 'email, password, name, role, emailVerified, blocked and metadata'

/**
 * A refused body, in sentences: "Nothing was changed: email must be a valid
 * email address. isAdmin is not a field this API takes (it takes …)." Each
 * field's own message already names the field and ends its sentence.
 */
function invalid(error: z.ZodError): AuthFlowResult {
  const fields = error.flatten().fieldErrors
  const unknownKeys = error.issues.flatMap((issue) => (issue.code === 'unrecognized_keys' ? issue.keys : []))
  const sentences = Object.values(fields).flatMap((messages) => messages ?? [])
  if (unknownKeys.length > 0) {
    const named = unknownKeys.length === 1 ? `${unknownKeys[0]} is not a field` : `${listed(unknownKeys)} are not fields`
    sentences.push(`${named} this API takes (it takes ${ACCOUNT_FIELDS}).`)
  }
  return err('VALIDATION_ERROR', `Nothing was changed: ${sentences.join(' ')}`, 400, { fields })
}

/** "a", "a and b", "a, b and c". */
function listed(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

// ─── Reading ──────────────────────────────────────────────────────────────────

/** The SELECT list for an AdminUser, naming only columns the table has. */
function userColumns(schema: AuthUsersSchema): string {
  const has = (c: string) => schema.columns.has(c)
  const cols = ['"id"', '"email"']
  if (schema.hasName) cols.push('"name"')
  if (schema.hasRole) cols.push('"role"')
  if (has('email_verified')) cols.push('"email_verified"')
  if (schema.hasIsBlocked) cols.push('"is_blocked"')
  if (has('oauth_provider')) cols.push('"oauth_provider"')
  if (has('metadata')) cols.push('"metadata"')
  if (schema.createdAtColumn) cols.push(`"${schema.createdAtColumn}"`)
  if (schema.updatedAtColumn) cols.push(`"${schema.updatedAtColumn}"`)
  if (schema.lastLoginColumn) cols.push(`"${schema.lastLoginColumn}"`)
  return cols.join(', ')
}

const iso = (value: unknown): string | null => {
  if (value == null) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** A stored metadata value as an object: jsonb arrives parsed, a text column of an app's own as JSON text. */
function metadataOf(value: unknown): Record<string, unknown> {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      return {}
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
}

/**
 * The metadata column, added the first time an account is given metadata, so
 * a project that never uses it keeps its users table as it is. Nullable, with
 * a constant default: adding it rewrites no row.
 */
async function ensureMetadataColumn(ctx: AdminContext, schema: AuthUsersSchema): Promise<AuthUsersSchema> {
  if (schema.columns.has('metadata')) return schema
  const db = await workspaceRawClient(ctx.projectId)
  // As one governed change, so Backenly's own drift check does not report it
  // as a change made outside the governed pipeline (changeUsersTable).
  await changeUsersTable(ctx.projectId, ctx.env.schemaName, 'Add metadata to users', () =>
    db.$executeRawUnsafe(`ALTER TABLE "${ctx.env.schemaName}"."users" ADD COLUMN IF NOT EXISTS "metadata" JSONB DEFAULT '{}'::jsonb`),
  )
  return introspectAuthUsersTable(ctx.projectId, ctx.env.schemaName)
}

function toAdminUser(schema: AuthUsersSchema, row: Record<string, unknown>): AdminUser {
  return {
    id: String(row.id),
    email: String(row.email ?? ''),
    name: (row.name as string | null | undefined) ?? null,
    role: (row.role as string | null | undefined) ?? 'user',
    emailVerified: schema.columns.has('email_verified') ? row.email_verified === true : null,
    blocked: row.is_blocked === true,
    provider: typeof row.oauth_provider === 'string' && row.oauth_provider ? row.oauth_provider : 'email',
    metadata: schema.columns.has('metadata') ? metadataOf(row.metadata) : {},
    createdAt: schema.createdAtColumn ? iso(row[schema.createdAtColumn]) : null,
    updatedAt: schema.updatedAtColumn ? iso(row[schema.updatedAtColumn]) : null,
    lastSignInAt: schema.lastLoginColumn ? iso(row[schema.lastLoginColumn]) : null,
  }
}

/**
 * Whether `userId` can be an id of this table: a uuid column is never asked
 * for a value that is not one (Postgres would refuse the cast with 22P02), and
 * an integer column never for one that is not a number. Either is simply no
 * such user.
 */
function plausibleId(schema: AuthUsersSchema, userId: unknown): userId is string {
  if (typeof userId !== 'string' || userId.length === 0 || userId.length > 200) return false
  const cast = userIdCast(schema)
  if (cast === '::uuid') return UUID_RE.test(userId)
  if (cast === '::bigint') return /^-?\d{1,18}$/.test(userId)
  return true
}

async function readUser(ctx: AdminContext, schema: AuthUsersSchema, userId: string): Promise<AdminUser | null> {
  const rows = await executeWithUserContext<Record<string, unknown>>(
    ctx.projectId,
    '',
    true,
    `SELECT ${userColumns(schema)} FROM "${ctx.env.schemaName}"."users" WHERE "id" = $1${userIdCast(schema)} LIMIT 1`,
    [userId],
  )
  return rows[0] ? toAdminUser(schema, rows[0]) : null
}

/** The table as it is, or null when the environment has no users table yet. */
async function existingTable(ctx: AdminContext): Promise<AuthUsersSchema | null> {
  const schema = await introspectAuthUsersTable(ctx.projectId, ctx.env.schemaName)
  return schema.columns.size === 0 ? null : schema
}

function failed(what: string, error: any): AuthFlowResult {
  if (isRegionError(error)) {
    return err(error.code, `The user could not be ${what}: this project's data region is not reachable from this server.`, 503)
  }
  console.error(`[AdminUsers] ${what} failed:`, error?.message ?? error)
  return err('INTERNAL_ERROR', `The user could not be ${what}.`, 500)
}

/**
 * A constraint of the users table refusing the write, as an answer the caller
 * can act on: the email's uniqueness, or a CHECK or NOT NULL the app put on its
 * own table (Postgres's own words name which).
 */
function constraintAnswer(error: unknown): AuthFlowResult | null {
  const state = sqlStateOf(error)
  if (state === '23505') return err('CONFLICT', 'An account with this email already exists.', 409)
  if (state === '23514' || state === '23502') {
    return err('VALIDATION_ERROR', `Nothing was changed: this project's users table refused the value (${postgresWords(error)}).`, 400)
  }
  return null
}

// ─── The operations ───────────────────────────────────────────────────────────

/** POST /auth/admin/users */
export async function adminCreateUser(ctx: AdminContext, raw: unknown): Promise<AuthFlowResult> {
  const parsed = CREATE_INPUT.safeParse(raw ?? {})
  if (!parsed.success) return invalid(parsed.error)
  const input = parsed.data
  if (isCheckAccountAddress(input.email)) {
    return err('VALIDATION_ERROR', RESERVED_ADDRESS, 400, { fields: { email: [RESERVED_ADDRESS] } })
  }
  const verified = input.emailVerified ?? input.email_confirm
  const meta = input.metadata ?? input.user_metadata

  try {
    let schema = await ensureAuthUsersTable(ctx.projectId, { email: input.email }, ctx.env.schemaName)

    // One account per address, whatever its capitals: the table's own unique
    // key compares exact spellings, and an account made before addresses were
    // stored lowercased may hold `Ana@…`.
    if (await endUserEmailTaken(ctx.projectId, ctx.env.schemaName, input.email)) {
      return err('CONFLICT', 'An account with this email already exists.', 409)
    }

    // A new account is subject to the account's monthly active users cap, as
    // a sign-up is. A preview branch's users are test users and are not.
    if (!ctx.env.branch) {
      const mau = await canAcceptNewEndUser(ctx.projectId)
      if (!mau.allowed) {
        return err('FORBIDDEN', mau.message ?? 'New accounts are temporarily unavailable for this app.', 403)
      }
    }

    if (verified !== undefined && !schema.columns.has('email_verified')) {
      await addEmailVerifiedColumn(ctx.projectId, ctx.env.schemaName)
      schema = await introspectAuthUsersTable(ctx.projectId, ctx.env.schemaName)
    }
    if (meta !== undefined) schema = await ensureMetadataColumn(ctx, schema)

    // No password: an unguessable one nobody holds, as a first email-link
    // sign-in gets. The account signs in by emailed link, or sets one by reset.
    const hashed = await hashPassword(input.password ?? crypto.randomBytes(32).toString('hex'))
    const plan = await buildUserInsert(schema, {
      id: crypto.randomUUID(),
      email: input.email,
      name: input.name ?? input.email.split('@')[0],
      username: input.email.split('@')[0],
      password: hashed,
      password_hash: hashed,
      ...(input.role !== undefined && { role: input.role }),
      ...(verified !== undefined && { email_verified: verified }),
      // In the same insert: never a moment when it could sign in.
      ...(input.blocked !== undefined && { is_blocked: input.blocked }),
      // As JSON text: the insert binds a json column as $n::jsonb.
      ...(meta !== undefined && { metadata: JSON.stringify(meta) }),
    })

    let created: Array<Record<string, unknown>>
    try {
      created = await executeWithUserContext<Record<string, unknown>>(ctx.projectId, '', true, plan.sql, plan.values)
    } catch (error: any) {
      const answer = constraintAnswer(error)
      if (answer) return answer
      throw error
    }
    const id = created[0]?.id
    if (id == null) return err('INTERNAL_ERROR', 'The user could not be created.', 500)

    // An account made here is a new user like any sign-up: auth.user.created
    // webhooks and on_signup functions hear of it. Production only, as for a
    // sign-up on a preview branch.
    if (!ctx.env.branch) {
      void emitEndUserCreated(ctx.projectId, {
        id,
        email: input.email,
        name: (created[0]?.name as string | null | undefined) ?? input.name ?? null,
        role: (created[0]?.role as string | null | undefined) ?? input.role ?? null,
      })
    }

    const user = await readUser(ctx, schema, String(id))
    return ok({ user }, 201)
  } catch (error: any) {
    return failed('created', error)
  }
}

/** GET /auth/admin/users?page=1&perPage=50&email= */
export async function adminListUsers(
  ctx: AdminContext,
  query: { page?: unknown; perPage?: unknown; email?: unknown },
): Promise<AuthFlowResult> {
  const page = Math.max(1, Number.parseInt(String(query.page ?? '1'), 10) || 1)
  const perPage = Math.min(MAX_PER_PAGE, Math.max(1, Number.parseInt(String(query.perPage ?? DEFAULT_PER_PAGE), 10) || DEFAULT_PER_PAGE))
  const emailFilter = typeof query.email === 'string' && query.email.trim() ? query.email.trim().toLowerCase() : null

  try {
    const schema = await existingTable(ctx)
    if (!schema) return ok({ users: [], page, perPage, total: 0 })

    // Backenly's own check accounts are not the app's users, and a row the app
    // soft-deleted is not a user any more: the dashboard lists the same set.
    const where: string[] = [`NOT ${CHECK_ACCOUNT_SQL}`]
    const values: unknown[] = []
    if (schema.columns.has('deleted_at')) where.push('"deleted_at" IS NULL')
    if (emailFilter) {
      values.push(emailFilter)
      where.push(`lower("email") = lower($${values.length})`)
    }
    const whereSql = `WHERE ${where.join(' AND ')}`
    const order = schema.createdAtColumn ? `"${schema.createdAtColumn}" DESC, "id"` : '"id"'

    const [rows, counted] = await Promise.all([
      executeWithUserContext<Record<string, unknown>>(
        ctx.projectId,
        '',
        true,
        `SELECT ${userColumns(schema)} FROM "${ctx.env.schemaName}"."users" ${whereSql}
          ORDER BY ${order} LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
        values,
      ),
      executeWithUserContext<{ total: number }>(
        ctx.projectId,
        '',
        true,
        `SELECT COUNT(*)::int AS total FROM "${ctx.env.schemaName}"."users" ${whereSql}`,
        values,
      ),
    ])
    return ok({ users: rows.map((row) => toAdminUser(schema, row)), page, perPage, total: counted[0]?.total ?? 0 })
  } catch (error: any) {
    return failed('listed', error)
  }
}

/** GET /auth/admin/users/:userId */
export async function adminGetUser(ctx: AdminContext, userId: unknown): Promise<AuthFlowResult> {
  try {
    const schema = await existingTable(ctx)
    if (!schema || !plausibleId(schema, userId)) return notFound()
    const user = await readUser(ctx, schema, userId)
    return user ? ok({ user }) : notFound()
  } catch (error: any) {
    return failed('read', error)
  }
}

/** PATCH (or PUT) /auth/admin/users/:userId */
export async function adminUpdateUser(ctx: AdminContext, userId: unknown, raw: unknown): Promise<AuthFlowResult> {
  const parsed = UPDATE_INPUT.safeParse(raw ?? {})
  if (!parsed.success) return invalid(parsed.error)
  const input = parsed.data
  const verified = input.emailVerified ?? input.email_confirm
  const meta = input.metadata ?? input.user_metadata
  const asked = [input.email, input.password, input.name, input.role, verified, input.blocked, meta].some((v) => v !== undefined)
  if (!asked) {
    return err(
      'VALIDATION_ERROR',
      'Nothing was changed: send at least one of email, password, name, role, emailVerified, blocked or metadata.',
      400,
    )
  }
  if (input.email !== undefined && isCheckAccountAddress(input.email)) {
    return err('VALIDATION_ERROR', RESERVED_ADDRESS, 400, { fields: { email: [RESERVED_ADDRESS] } })
  }

  try {
    let schema = await existingTable(ctx)
    if (!schema || !plausibleId(schema, userId)) return notFound()

    // A block, a role or a name needs its column, which the auth contract adds
    // when missing (end-user-auth-table.ts); verification needs its own.
    const missing =
      (input.blocked !== undefined && !schema.hasIsBlocked) ||
      (input.role !== undefined && !schema.hasRole) ||
      (input.name !== undefined && !schema.hasName)
    if (missing) schema = await ensureAuthUsersTable(ctx.projectId, { email: null }, ctx.env.schemaName)
    if (verified !== undefined && !schema.columns.has('email_verified')) {
      await addEmailVerifiedColumn(ctx.projectId, ctx.env.schemaName)
      schema = await introspectAuthUsersTable(ctx.projectId, ctx.env.schemaName)
    }
    if (meta !== undefined) schema = await ensureMetadataColumn(ctx, schema)
    if (input.email !== undefined && (await endUserEmailTaken(ctx.projectId, ctx.env.schemaName, input.email, userId))) {
      return err('CONFLICT', 'An account with this email already exists.', 409)
    }

    const sets: string[] = []
    const values: unknown[] = []
    const set = (column: string, value: unknown) => {
      values.push(value)
      sets.push(`"${column}" = $${values.length}`)
    }
    if (input.email !== undefined) set('email', input.email)
    if (input.password !== undefined) set(schema.passwordColumn, await hashPassword(input.password))
    if (input.name !== undefined) set('name', input.name)
    if (input.role !== undefined) set('role', input.role)
    if (verified !== undefined) set('email_verified', verified)
    if (input.blocked !== undefined) set('is_blocked', input.blocked)
    if (meta !== undefined) {
      // Merged into what is kept, as Supabase merges user_metadata; a key sent
      // as null is removed.
      values.push(JSON.stringify(meta))
      const patch = `$${values.length}::jsonb`
      sets.push(
        `"metadata" = (coalesce("metadata"::jsonb, '{}'::jsonb) || ${patch}) - ` +
          `ARRAY(SELECT key FROM jsonb_each(${patch}) WHERE value = 'null'::jsonb)`,
      )
    }
    if (schema.updatedAtColumn) sets.push(`"${schema.updatedAtColumn}" = NOW()`)

    values.push(userId)
    // The row as it was beside the row as it is, so a sign-out follows only a
    // change: the same email or role sent again (a form saved whole) signs nobody out.
    const role = schema.hasRole
    let updated: Array<{ id: unknown; email_before: string | null; email_after: string | null; role_before?: string | null; role_after?: string | null }>
    try {
      updated = await executeWithUserContext(
        ctx.projectId,
        '',
        true,
        `UPDATE "${ctx.env.schemaName}"."users" AS u SET ${sets.join(', ')}
           FROM (SELECT "id", "email"${role ? ', "role"' : ''} FROM "${ctx.env.schemaName}"."users"
                  WHERE "id" = $${values.length}${userIdCast(schema)}) AS before
          WHERE u."id" = before."id"
          RETURNING u."id", before."email" AS email_before, u."email" AS email_after${role ? ', before."role" AS role_before, u."role" AS role_after' : ''}`,
        values,
      )
    } catch (error: any) {
      const answer = constraintAnswer(error)
      if (answer) return answer
      throw error
    }
    if (updated.length === 0) return notFound()

    // A new password, address or role ends every session the user has, as
    // their own password reset does: a session started with the old password
    // or address, or a token still naming the old role (which their policies
    // read until it is refreshed), stops at once rather than at its expiry.
    const row = updated[0]
    const emailChanged = (row.email_before ?? '').trim().toLowerCase() !== (row.email_after ?? '').trim().toLowerCase()
    const roleChanged = role && (row.role_before ?? null) !== (row.role_after ?? null)
    const reason =
      input.password !== undefined ? 'password_changed' : emailChanged ? 'email_changed' : roleChanged ? 'role_changed' : null
    if (reason) {
      try {
        const db = await workspaceRawClient(ctx.projectId)
        await revokeUserSessions(db, ctx.env.schemaName, String(userId), { reason })
      } catch (revokeError: any) {
        console.error('[AdminUsers] updated, but their sessions were not ended:', revokeError?.message ?? revokeError)
        return err(
          'SESSIONS_NOT_ENDED',
          "The change was saved, but the user's sessions were not ended, so a session from before it still works. " +
            `Sign them out with DELETE /auth/admin/users/${String(userId)}/sessions.`,
          500,
        )
      }
    }

    // A blocked user's sessions end too, as BLOCK_USER ends them, so
    // unblocking them later does not bring an old session back.
    // The block holds without it: every door reads is_blocked.
    if (input.blocked === true) {
      try {
        const db = await workspaceRawClient(ctx.projectId)
        await revokeUserSessions(db, ctx.env.schemaName, String(userId), { reason: 'blocked' })
      } catch (revokeError: any) {
        console.warn('[AdminUsers] blocked, but their sessions were not all revoked:', revokeError?.message ?? revokeError)
      }
    }

    return ok({ user: await readUser(ctx, schema, String(userId)) })
  } catch (error: any) {
    return failed('updated', error)
  }
}

/** DELETE /auth/admin/users/:userId */
export async function adminDeleteUser(ctx: AdminContext, userId: unknown): Promise<AuthFlowResult> {
  try {
    const schema = await existingTable(ctx)
    if (!schema || !plausibleId(schema, userId)) return notFound()

    let deleted: Array<{ id: unknown; email: string | null }>
    try {
      deleted = await executeWithUserContext<{ id: unknown; email: string | null }>(
        ctx.projectId,
        '',
        true,
        `DELETE FROM "${ctx.env.schemaName}"."users" WHERE "id" = $1${userIdCast(schema)} RETURNING "id", "email"`,
        [userId],
      )
    } catch (error: any) {
      if (sqlStateOf(error) === '23503') {
        // Rows of the app's own tables still point at this user, and their
        // foreign keys do not cascade. Nothing was deleted.
        // Postgres names the referencing table in its message ('violates
        // foreign key constraint "x" on table "posts"') and in its detail
        // ('is still referenced from table "posts"').
        const words = postgresWords(error)
        const table = /constraint "[^"]+" on table "([^"]+)"/.exec(words)?.[1] ?? /from table "([^"]+)"/.exec(words)?.[1]
        return err(
          'CONFLICT',
          `The user was not deleted: rows${table ? ` in ${table}` : ''} still reference them. ` +
            'Delete or reassign those rows first, or block the user instead (PATCH with { "blocked": true }).',
          409,
        )
      }
      throw error
    }
    if (deleted.length === 0) return notFound()

    // Their sessions end, and an unused link or reset for the address goes
    // with the account. Best effort past the delete itself: a session check
    // also fails for a user who no longer exists.
    const db = await workspaceRawClient(ctx.projectId)
    await revokeUserSessions(db, ctx.env.schemaName, String(userId), { reason: 'user_deleted' }).catch((e: any) =>
      console.warn('[AdminUsers] deleted, but sessions were not revoked:', e?.message ?? e),
    )
    const address = deleted[0]?.email
    if (address) {
      for (const table of ['_magic_links', '_password_resets']) {
        await db
          .$executeRawUnsafe(`DELETE FROM "${ctx.env.schemaName}"."${table}" WHERE lower(email) = lower($1) AND used_at IS NULL`, address)
          .catch(() => {})
      }
    }

    return ok({ id: String(userId), deleted: true })
  } catch (error: any) {
    return failed('deleted', error)
  }
}

/** GET /auth/admin/users/:userId/sessions */
export async function adminListUserSessions(ctx: AdminContext, userId: unknown): Promise<AuthFlowResult> {
  try {
    const schema = await existingTable(ctx)
    if (!schema || !plausibleId(schema, userId) || !(await readUser(ctx, schema, userId))) return notFound()
    const db = await workspaceRawClient(ctx.projectId)
    return ok({ sessions: await listUserSessions(db, ctx.env.schemaName, userId) })
  } catch (error: any) {
    return failed('read', error)
  }
}

/** DELETE /auth/admin/users/:userId/sessions: sign the user out everywhere. */
export async function adminRevokeUserSessions(ctx: AdminContext, userId: unknown): Promise<AuthFlowResult> {
  try {
    const schema = await existingTable(ctx)
    if (!schema || !plausibleId(schema, userId) || !(await readUser(ctx, schema, userId))) return notFound()
    const db = await workspaceRawClient(ctx.projectId)
    const revoked = await revokeUserSessions(db, ctx.env.schemaName, userId, { reason: 'admin_revoked' })
    return ok({ revoked })
  } catch (error: any) {
    return failed('signed out', error)
  }
}
