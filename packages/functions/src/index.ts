/**
 * @backenly/functions: what a Backenly http function (a route module) imports.
 *
 * A deployed function never loads this package. Backenly's runtime hands a
 * route module its own `@backenly/functions` (db, asService, verifyToken,
 * isAdminRequest, createSession, and the Web Response, Request and Headers),
 * and that is the module that runs. This package states the same exports with
 * their types, so code written against them typechecks, and runs them against
 * your own PostgreSQL once `configure` from '@backenly/functions/local' has
 * been called, so the code can be tested before it is deployed. Unconfigured,
 * every helper throws an error saying so.
 */

import * as runtime from './runtime'

/** How a session's user signed in: a password, an email code, a social sign-in, a password reset, or a function's createSession. */
export type AuthMethod = 'password' | 'otp' | 'oauth' | 'recovery' | 'custom'

/** What a session token says about its session. */
export interface SessionClaims {
  /** The user's id as a string: `String(userId)`. */
  sub: string
  /** The session's id, a uuid. Sign-out ends the session, and every token it issued with it. */
  session_id: string
  /** How and when the user signed in, in seconds since the epoch. */
  amr: Array<{ method: AuthMethod; timestamp: number }>
  /** The assurance level: one factor. */
  aal: 'aal1'
  /** When the user signed in, in seconds since the epoch. Refreshing the session keeps it. */
  auth_time: number
}

/**
 * The claims of an end user's session token, as Backenly signs them: HS256,
 * signed with the project's secret, valid for seven days (less when the project
 * ends its sessions sooner). Sign-up, sign-in, an email code, a magic link, a
 * password reset, a social sign-in and createSession each start a session and
 * sign its first token; a social sign-in adds `name` and `provider`.
 *
 * The user's id is `userId`, in every token Backenly signs. A session token
 * also carries it as `sub`, a string, beside the session's own claims
 * (SessionClaims); a token from before sessions has none of those, so read the
 * caller's id from `userId`.
 *
 * A token your own code signed with the project's secret, without a
 * `projectId` claim, also verifies, on its signature alone, and carries only
 * what that code put in it. Backenly's `db` reads its caller from `sub`,
 * `userId`, `user_id` or `id`, the first one present.
 */
export interface TokenClaims extends Partial<SessionClaims> {
  /** The user's id as the project's users table holds it: a uuid string, or a number for an integer key. */
  userId: string | number
  email: string | null
  /** The project that signed the token. */
  projectId: string
  /** The user's role. A password sign-in carries the users table's `role`; a social sign-in and a password reset sign 'user'. */
  role: string
  /** A social sign-in's display name. */
  name?: string | null
  /** A social sign-in's provider, such as 'google' or 'github'. */
  provider?: string
  /** The token's own id. Absent from an owner's test run. */
  jti?: string
  /** A preview branch's sessions carry their branch. They are signed with that branch's own secret, so verifyToken is null for them. */
  br?: string
  /** Set in an owner's test run (the dashboard's Test, `functions invoke`), whose claims name the test user. */
  testRun?: true
  /** Issued at, in seconds since the epoch. */
  iat: number
  /** Expires at, in seconds since the epoch. */
  exp: number
}

/** The user a session is for, as createSession answers it. */
export interface SessionUser {
  /** As the users table holds it: a uuid string, or a number for an integer key. */
  id: string | number
  email: string | null
  name: string | null
  role: string
}

/** A session Backenly started: its first token, signed as sign-in signs one, and its user. */
export interface Session {
  token: string
  user: SessionUser
}

/** A query's rows, unless the call names their type: `db.$queryRawUnsafe<{ id: string }[]>(...)`. */
export type Rows = Record<string, any>[]

/**
 * The project's database. Raw SQL with `$1`, `$2` … placeholders; there are no
 * model accessors (db.user, db.post). bigint columns, count(*) among them,
 * come back as BigInt.
 */
export interface Db {
  /** The rows the statement returns. */
  $queryRawUnsafe<T = Rows>(sql: string, ...values: unknown[]): Promise<T>
  /** How many rows the statement changed. */
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>
  /** A tagged template: db.$queryRaw`SELECT * FROM posts WHERE id = ${id}`. Each value is sent as a parameter. */
  $queryRaw<T = Rows>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>
  /** A tagged template, as $queryRaw, answering how many rows it changed. */
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>
  /** All of fn's SQL in one transaction, rolled back when fn throws. There is no array form. */
  $transaction<R>(fn: (tx: Db) => Promise<R> | R): Promise<R>
}

/** A request whose headers isAdminRequest reads: a Web Request, or anything with headers.get. */
export interface RequestLike {
  readonly headers: { get(name: string): string | null | undefined }
}

/**
 * The project's database, as whoever called the function. Each call runs in a
 * transaction of its own that first sets the caller's claims, so row-level
 * security applies to the caller the request carries (anonymous when it
 * carries none), and puts the project's schema first on the search_path.
 */
export const db: Db = runtime.db

/**
 * fn's SQL in one transaction as the service role: row-level security does not
 * apply to it. Check who is calling before you use it. The run's logs record
 * each use.
 */
export function asService<R>(fn: (tx: Db) => Promise<R> | R): Promise<R> {
  return runtime.asService(fn)
}

/**
 * The token's claims when this project signed it and it has not expired, else
 * null. A token that names the project must be one of its end users' sessions
 * (not a realtime ticket, not a preview branch's), and deployed that session
 * must also be live: not signed out, and its user not blocked. Synchronous.
 * The caller's id is `payload.userId`.
 */
export function verifyToken(token: string | null | undefined): TokenClaims | null {
  return runtime.verifyToken(token)
}

/**
 * Whether the request carries the project's admin key, in x-admin-key or as
 * Authorization: Bearer. Only a key in x-admin-key makes `db` run as the
 * service role; after accepting one sent as Bearer, use asService.
 */
export function isAdminRequest(request: RequestLike): boolean {
  return runtime.isAdminRequest(request)
}

/**
 * Signs in one of the project's users, who must exist in its users table and
 * not be suspended: Backenly starts a session for them, as sign-in does, with
 * the sign-in method `custom`, and signs its first token, valid for seven days
 * (less when the project ends its sessions sooner). Call it only after the
 * function has proved who the user is. The run's logs record each session it
 * creates.
 */
export function createSession(userId: string | number): Promise<Session> {
  return runtime.createSession(userId)
}

/** The Web Response, which is also a global where functions run. */
export const Response: typeof globalThis.Response = globalThis.Response
export type Response = globalThis.Response
/** The Web Request, which is also a global where functions run. */
export const Request: typeof globalThis.Request = globalThis.Request
export type Request = globalThis.Request
/** The Web Headers, which is also a global where functions run. */
export const Headers: typeof globalThis.Headers = globalThis.Headers
export type Headers = globalThis.Headers
