import { z } from 'zod'

/**
 * V1 Public API validation schemas
 */

// End-user auth, in the words an app shows its users. Both runtimes parse with
// these (app/api/v1/[projectId]/auth/*, server/routes/auth.ts), so the same body
// is refused the same way by either.
const typedEmail = z.string({ required_error: 'Email is required.' }).trim().email('Email must be a valid email address.')

// A new account's address is stored trimmed and lowercased, so `Ana@…` and
// `ana@…` are one account (lib/services/end-user-auth-table.ts normalizeEndUserEmail).
// Sign-in keeps the capitals as typed: the account stored with exactly that
// spelling wins over one that differs only in capitals (resolveEndUserByEmail).
const email = typedEmail.toLowerCase()

export const signUpSchema = z.object({
  email,
  password: z
    .string({ required_error: 'Password is required.' })
    .min(8, 'Password must be at least 8 characters.')
    .max(100, 'Password must be at most 100 characters.'),
  name: z.string().min(1, 'Name cannot be empty.').max(100, 'Name must be at most 100 characters.').optional(),
})

export const signInSchema = z.object({
  email: typedEmail,
  password: z.string({ required_error: 'Password is required.' }).min(1, 'Password is required.'),
})

export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1),
})

// Pagination constants — enforced on all list endpoints
export const PAGINATION_DEFAULT_LIMIT = 20
export const PAGINATION_MAX_LIMIT     = 100

// /database/query's own, on both servers (lib/api/v1/query-paging.ts): the
// runtime's values, /db's maximum, and what a Function's ctx.db.query takes.
export const QUERY_DEFAULT_LIMIT = 100
export const QUERY_MAX_LIMIT     = 1000

// Database schemas
export const querySchema = z.object({
  table: z.string().min(1).max(100),
  select: z.array(z.string()).optional(),
  where: z.record(z.any()).optional(),
  orderBy: z.record(z.enum(['asc', 'desc'])).optional(),
  // 100 rows unless the request says, at most 1,000, as the runtime's copy
  // reads (lib/api/v1/query-paging.ts).
  limit: z.number().int().min(1).max(QUERY_MAX_LIMIT).optional().default(QUERY_DEFAULT_LIMIT),
  // page is 1-based and takes precedence over offset.
  offset: z.number().int().min(0).optional(),
  page: z.number().int().min(1).optional(),
  // The nextCursor of the page before: its last row's value of cursorColumn
  // (id unless named), a column whose values are unique and never empty.
  cursor: z.string().optional(),
  cursorColumn: z.string().optional(),
  // Related rows to attach, following the table's foreign keys:
  // { comments: true, author: { include: { … } } } (lib/services/relational-include.ts).
  include: z.record(z.any()).optional(),
})

/**
 * Every field a database query request may carry, on either server (this
 * route and the runtime's server/routes/database.ts). The two implement
 * different subsets, so a field one of them ignores is still part of the API.
 */
export const QUERY_FIELDS = ['table', 'select', 'where', 'orderBy', 'limit', 'offset', 'page', 'cursor', 'cursorColumn', 'include'] as const

/**
 * The fields of a query request that are not part of the query API at all.
 *
 * Unknown fields used to be dropped without a word, and a dropped filter is a
 * query with no filter: `{ "wehre": { … } }` returned every row the caller can
 * see (production, 2026-11-09). A typo in app code became a data leak instead
 * of an error, so an unknown field is refused, by name.
 */
export function unknownQueryFields(body: unknown): string[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return []
  const known = new Set<string>(QUERY_FIELDS)
  return Object.keys(body).filter((k) => !known.has(k))
}

/** The refusal for unknown query fields, the same words on both servers. */
export function unknownQueryFieldsMessage(fields: string[]): string {
  const named = fields.slice(0, 5).map((f) => `"${f.slice(0, 40)}"`).join(', ')
  return `Unknown field${fields.length === 1 ? '' : 's'} ${named} in the query, so nothing was read. ` +
    `A query takes ${QUERY_FIELDS.slice(0, -1).join(', ')} and ${QUERY_FIELDS[QUERY_FIELDS.length - 1]}.`
}

/** A row of an insert: an object of column values. */
const isRow = (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value)

export const insertSchema = z.object({
  table: z.string().min(1).max(100),
  // One row, or a list of rows inserted together: all of them or none
  // (lib/api/v1/insert-rows.ts, which also caps the count before this runs).
  data: z.custom<Record<string, any> | Array<Record<string, any>>>(
    (value) => isRow(value) || (Array.isArray(value) && value.every(isRow)),
    { message: 'data must be an object, or a list of objects.' },
  ),
})

export const updateSchema = z.object({
  table: z.string().min(1).max(100),
  where: z.record(z.any()),
  data: z.record(z.any()),
})

export const deleteSchema = z.object({
  table: z.string().min(1).max(100),
  where: z.record(z.any()),
})

// Storage schemas
export const uploadFileSchema = z.object({
  bucket: z.string().min(1).max(100),
  path: z.string().min(1).max(500),
  contentType: z.string().optional(),
  isPublic: z.boolean().optional(),
})

export const listFilesSchema = z.object({
  bucket: z.string().min(1).max(100),
  prefix: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  offset: z.number().int().min(0).optional(),
})

// Logs schemas
export const getLogsSchema = z.object({
  type: z.enum(['api', 'auth', 'database', 'function', 'system']).optional(),
  severity: z.enum(['error', 'warning', 'info', 'debug']).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  offset: z.number().int().min(0).optional(),
  startTime: z.string().datetime().optional(),
  endTime: z.string().datetime().optional(),
})

// AI schemas
export const aiGenerateSchema = z.object({
  prompt: z.string().min(1).max(5000),
  model: z.string().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(4000).optional(),
})

// Functions placeholder schema
export const invokeFunctionSchema = z.object({
  functionId: z.string().uuid(),
  payload: z.record(z.any()).optional(),
})

// Pagination
export const paginationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(PAGINATION_MAX_LIMIT).optional().default(PAGINATION_DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(0).optional().default(0),
})

