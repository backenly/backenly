/**
 * @backenly/functions/local: runs the helpers of '@backenly/functions'
 * against your own PostgreSQL, so a route module can be tested before it is
 * deployed.
 *
 *   configure({ databaseUrl, schema, jwtSecret, adminKey?, projectId? })
 *   signToken({ userId, email?, role? })   a session token signed as sign-in signs one
 *   asCaller(caller, fn)                    fn's db calls run as that caller
 *   close()                                 ends the database connections
 *
 * Outside asCaller, db runs as an anonymous caller, as a deployed function does
 * for a request that carries no token.
 */

import type { AuthMethod, RequestLike } from './index'
import * as runtime from './runtime'

export interface LocalOptions {
  /**
   * A PostgreSQL URL. Row-level security applies only when its user is not a
   * superuser, has no BYPASSRLS, and owns none of the tables (or the tables
   * FORCE row-level security), as for Backenly's function login; connect as
   * such a user to test your policies.
   */
  databaseUrl: string
  /** The schema holding the project's tables, put first on the search_path as Backenly puts the project's. */
  schema: string
  /** The secret verifyToken checks tokens with, and createSession and signToken sign them with. */
  jwtSecret: string
  /** The project's admin key, which isAdminRequest compares with. Without one, isAdminRequest is false. */
  adminKey?: string
  /** The projectId claim of the tokens signed here. Default 'local'. */
  projectId?: string
  /** Receives the lines a deployed run logs: one for each asService block and each createSession. */
  log?: (line: string) => void
}

/** Who a signed test token is for. */
export interface TokenUser {
  userId: string | number
  email?: string | null
  /** Default 'user', as sign-in signs a user without a role column. */
  role?: string
}

export interface SignTokenOptions {
  /** As jsonwebtoken takes it: seconds, or a string such as '1h'. Default '7d', as Backenly signs sessions. */
  expiresIn?: string | number
  /** How the user signed in, the token's `amr`. Default 'password'. */
  method?: AuthMethod
}

/**
 * Who a call runs as:
 *   null                           anonymous
 *   a token                        read as Backenly reads the token a request carries
 *   a request                      its x-admin-key, x-user-token or Authorization, as Backenly reads them
 *   { userId, role? }              that end user (role default 'user'), with no address or session in its claims
 *   { service: true }              the service role, as a request with the admin key
 */
export type Caller = null | string | RequestLike | { userId: string | number; role?: string } | { service: true }

/** Makes '@backenly/functions' run here. Call it again to change any of it. */
export function configure(options: LocalOptions): void {
  runtime.configure(options)
}

/**
 * A token signed as sign-in signs a session's first one: { userId, email,
 * projectId, role, jti, sub, session_id, amr, aal, auth_time }, HS256, seven
 * days. Backenly also records the session, which is how sign-out ends it; this
 * records nothing.
 */
export function signToken(user: TokenUser, options?: SignTokenOptions): string {
  return runtime.signToken(user, options)
}

/** Runs fn with db acting as `caller`, as a deployed function acts as the caller its request carries. */
export function asCaller<R>(caller: Caller, fn: () => Promise<R> | R): Promise<R> {
  return runtime.asCaller(caller, fn)
}

/** Ends the database connections db opened. A later call opens new ones. */
export function close(): Promise<void> {
  return runtime.close()
}
