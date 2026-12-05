/**
 * supabase-js compatibility shim — the migration bridge.
 *
 * A frontend written against supabase-js keeps working against a Backenly
 * backend by swapping exactly two strings:
 *
 *   // before
 *   import { createClient } from '@supabase/supabase-js'
 *   const supabase = createClient('https://xyz.supabase.co', 'SUPABASE_ANON_KEY')
 *
 *   // after
 *   import { createClient } from 'https://backenly.com/backenly-supabase.esm.js'
 *   const supabase = createClient('https://backenly.com/api/v1/<PROJECT_ID>', 'BACKENLY_ANON_KEY')
 *
 * ── Why this is built on /api/v2 and not /database/* ────────────────────────
 *
 * It used to compose Backenly's own translated filter dialect, and that made the
 * shim STRICTLY LESS CAPABLE than the platform it fronts. It refused `.or()`
 * ("Backenly composes AND filters"), refused `select('*, author(*)')` embeds,
 * never implemented `.overlaps()`, and accepted `upsert(values, { onConflict })`
 * while silently ignoring the conflict target.
 *
 * All four of those work in Postgres, because Backenly's data plane IS PostgREST
 * and `/api/v2/{projectId}/{table}` passes its grammar through untouched. The
 * refusals were not platform limits; they were limits of the translation layer
 * this file happened to be written against. And the two it refused loudest —
 * `.or()` and embeds — are the two a Supabase migrant depends on most.
 *
 * So the builder now emits PostgREST query strings directly. supabase-js is a
 * PostgREST client; so is this. The mapping is mostly the identity function,
 * which is the reason it can be complete.
 *
 * Contract fidelity:
 *   • Every operation resolves { data, error } and NEVER throws — the
 *     supabase-js convention frontends are written against.
 *   • Filters: eq/neq/gt/gte/lt/lte/like/ilike/in/is/or/not/contains/containedBy/
 *     overlaps/rangeGt/rangeLt/textSearch/filter/match — emitted as PostgREST.
 *   • select() column projection and embedded resources pass through verbatim.
 *   • upsert() honours onConflict and ignoreDuplicates via Prefer: resolution=…
 *   • count: 'exact' uses Prefer: count=exact and reads Content-Range.
 *   • auth.signUp / signInWithPassword / signOut / getUser / getSession map
 *     onto Backenly end-user auth (JWT sessions). signInWithOtp / verifyOtp
 *     map onto sign-in by emailed six-digit code, and auth.admin onto the
 *     admin users API (a service-role key, from a server).
 *   • channel().on('postgres_changes', …) maps onto Backenly realtime, with the
 *     row in `new` (in `old` for a delete), and the stream's errors reported
 *     to subscribe()'s callback.
 *   • storage.from(bucket).upload(path, file) stores the file in that bucket
 *     under that path; with { upsert: false } under exactly that path or not
 *     at all, for a path of letters, digits, ".", "_", "-" and "/" (any other
 *     is stored as without it). Backenly addresses a file by its id, so the
 *     `path` it resolves is that id, which getPublicUrl(), createSignedUrl()
 *     and remove() take.
 *   • rpc(fn, args) calls one of the project's own PostgreSQL functions at
 *     /api/v1/{projectId}/rpc/{fn}, once the project has turned RPC on.
 */

import { BackenlyClient } from './client.js'
import type { AdminUser } from './auth-admin.js'
import type { ConnectedEvent, DBChangeEvent, StreamErrorEvent } from './realtime.js'

// ── result & error shapes (supabase-js conventions) ───────────────────────────

export interface CompatError {
  message: string
  code: string
  details: string | null
  hint: string | null
}

export interface CompatResult<T> {
  data: T | null
  error: CompatError | null
  count: number | null
  status: number
  statusText: string
}

function err(message: string, code = 'BACKENLY_COMPAT', hint: string | null = null): CompatError {
  return { message, code, details: null, hint }
}

function fromException(e: unknown): CompatError {
  const m = e instanceof Error ? e.message : String(e)
  return { message: m, code: (e as any)?.code ?? 'BACKENLY_ERROR', details: null, hint: null }
}

// ── query builder ──────────────────────────────────────────────────────────────

/**
 * A single-value operator's operand (eq, neq, gt, like, fts…), as written.
 *
 * PostgREST takes everything after the operator as the value, quote marks
 * included (v14.15 QueryParams.hs: a filter is parsed with pSingleVal, which is
 * `many anyChar`), and the query string is percent-encoded when it is built,
 * so nothing here needs escaping. postgrest-js sends these values as written
 * too. Quoting them made `.eq('email', 'ana@example.com')` compare against the
 * address in quote marks and match nothing.
 */
function operand(value: unknown): string {
  return value === null ? 'null' : String(value)
}

/**
 * One element of a list operand, `in.(…)` and the like(any)/(all) family.
 *
 * Inside a list PostgREST ends a bare element at `,` or `)`, and reads a
 * double-quoted one with backslash escapes (pListElement, pQuotedValue), so an
 * element with a comma, a bracket, a quote, a dot or a space is quoted. That
 * keeps a value with a comma one element instead of two.
 */
function listElement(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  const s = String(value)
  return /[,.()"\s]/.test(s) ? `"${s.replace(/(["\\])/g, '\\$1')}"` : s
}

/** `[1, 'a,b']` → the list a list operator expects: `(1,"a,b")`. */
function listOperand(values: unknown[]): string {
  return `(${values.map((v) => listElement(v)).join(',')})`
}

/** PostgREST array literal for the array operators: cs / cd / ov. */
function arrayLiteral(values: unknown[]): string {
  return `{${values.map((v) => (typeof v === 'string' && /[,{}"\s]/.test(v) ? `"${v.replace(/(["\\])/g, '\\$1')}"` : String(v))).join(',')}}`
}

/**
 * Thenable filter chain. `await sb.from('posts').select().eq('id', 1)` works
 * because the builder implements then() — same trick supabase-js uses.
 *
 * Filters accumulate as raw PostgREST `key=op.value` pairs, in order, so a
 * chained `.eq().gte()` becomes exactly the query string supabase-js would have
 * sent. `.or()` is a first-class member of that list, not an exception to it.
 */
export class CompatQueryBuilder<T = any> implements PromiseLike<CompatResult<T[] | T>> {
  private mode: 'select' | 'insert' | 'update' | 'delete' = 'select'
  private filters: Array<[string, string]> = []
  private payload: unknown = null
  private selectColumns = '*'
  private orderParts: string[] = []
  private limitN: number | null = null
  private offsetN: number | null = null
  private wantSingle: 'strict' | 'maybe' | null = null
  private countMode: 'exact' | 'planned' | 'estimated' | null = null
  private returnRows = true
  private upsertPrefer: string[] = []
  private onConflict: string | null = null

  constructor(
    private backend: BackenlyClient,
    private tableName: string,
  ) {}

  // ── verbs ────────────────────────────────────────────────────────────────────

  /**
   * Column projection and embedded resources, passed through verbatim.
   *
   * `select('*, author(*)')` used to be REFUSED with "embeds are not supported by
   * the compat shim". They are supported — by Postgres, through PostgREST, which
   * is what serves this request. Refusing the single most-used PostgREST feature
   * blocked exactly the migration this file exists to enable.
   *
   * Embedding another table is not a security hole here: `anon` and
   * `authenticated` have been REVOKED on `users` and every `_`-prefixed table, so
   * `select=*,users(*)` fails on a missing privilege however it is spelled. The
   * boundary is a grant, never a parser.
   */
  select(columns?: string, opts?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }): this {
    const c = columns?.trim()
    if (c) this.selectColumns = c
    if (opts?.count) this.countMode = opts.count
    if (opts?.head) this.returnRows = false
    return this
  }

  insert(values: Record<string, unknown> | Record<string, unknown>[]): this {
    this.mode = 'insert'
    this.payload = values
    return this
  }

  /**
   * A real upsert. `onConflict` names the conflict target and
   * `ignoreDuplicates` chooses between merge and ignore, exactly as supabase-js
   * defines them.
   *
   * The previous implementation took `_opts` and threw it away — so a caller who
   * said "merge on email" got a plain insert that failed on the unique
   * constraint, and nothing in the response mentioned that the instruction had
   * been dropped. Accepting an argument and ignoring it is worse than refusing it.
   */
  upsert(
    values: Record<string, unknown> | Record<string, unknown>[],
    opts?: { onConflict?: string; ignoreDuplicates?: boolean; count?: 'exact' | 'planned' | 'estimated' },
  ): this {
    this.mode = 'insert'
    this.payload = values
    this.upsertPrefer.push(opts?.ignoreDuplicates ? 'resolution=ignore-duplicates' : 'resolution=merge-duplicates')
    if (opts?.onConflict) this.onConflict = opts.onConflict
    if (opts?.count) this.countMode = opts.count
    return this
  }

  update(values: Record<string, unknown>): this {
    this.mode = 'update'
    this.payload = values
    return this
  }

  delete(): this {
    this.mode = 'delete'
    return this
  }

  // ── filters → PostgREST operators, one to one ───────────────────────────────

  eq(column: string, value: unknown): this  { return this.push(column, `eq.${operand(value)}`) }
  neq(column: string, value: unknown): this { return this.push(column, `neq.${operand(value)}`) }
  gt(column: string, value: unknown): this  { return this.push(column, `gt.${operand(value)}`) }
  gte(column: string, value: unknown): this { return this.push(column, `gte.${operand(value)}`) }
  lt(column: string, value: unknown): this  { return this.push(column, `lt.${operand(value)}`) }
  lte(column: string, value: unknown): this { return this.push(column, `lte.${operand(value)}`) }
  in(column: string, values: unknown[]): this { return this.push(column, `in.${listOperand(values)}`) }

  like(column: string, pattern: string): this  { return this.push(column, `like.${operand(pattern)}`) }
  ilike(column: string, pattern: string): this { return this.push(column, `ilike.${operand(pattern)}`) }
  likeAllOf(column: string, patterns: string[]): this  { return this.push(column, `like(all).${listOperand(patterns)}`) }
  likeAnyOf(column: string, patterns: string[]): this   { return this.push(column, `like(any).${listOperand(patterns)}`) }
  ilikeAllOf(column: string, patterns: string[]): this  { return this.push(column, `ilike(all).${listOperand(patterns)}`) }
  ilikeAnyOf(column: string, patterns: string[]): this  { return this.push(column, `ilike(any).${listOperand(patterns)}`) }

  is(column: string, value: null | boolean): this {
    return this.push(column, `is.${value === null ? 'null' : String(value)}`)
  }

  /** Array / range / jsonb containment — `@>`. */
  contains(column: string, value: unknown[] | Record<string, unknown> | string): this {
    return this.push(column, `cs.${containmentOperand(value)}`)
  }

  /** Contained by — `<@`. */
  containedBy(column: string, value: unknown[] | Record<string, unknown> | string): this {
    return this.push(column, `cd.${containmentOperand(value)}`)
  }

  /**
   * Array / range overlap — `&&`.
   *
   * Previously "not implemented", which cost the array operators that are the
   * whole reason to choose an array column over jsonb.
   */
  overlaps(column: string, value: unknown[] | string): this {
    return this.push(column, `ov.${containmentOperand(value)}`)
  }

  rangeGt(column: string, range: string): this   { return this.push(column, `sr.${range}`) }
  rangeGte(column: string, range: string): this  { return this.push(column, `nxl.${range}`) }
  rangeLt(column: string, range: string): this   { return this.push(column, `sl.${range}`) }
  rangeLte(column: string, range: string): this  { return this.push(column, `nxr.${range}`) }
  rangeAdjacent(column: string, range: string): this { return this.push(column, `adj.${range}`) }

  textSearch(column: string, query: string, opts?: { type?: 'plain' | 'phrase' | 'websearch'; config?: string }): this {
    const op = opts?.type === 'plain' ? 'plfts' : opts?.type === 'phrase' ? 'phfts' : opts?.type === 'websearch' ? 'wfts' : 'fts'
    return this.push(column, `${op}${opts?.config ? `(${opts.config})` : ''}.${operand(query)}`)
  }

  /**
   * Raw escape hatch — `filter('col', 'gte', 5)`, same as supabase-js: the
   * operand goes as written, so `filter('id', 'in', '(1,2)')` is a list.
   */
  filter(column: string, operator: string, value: unknown): this {
    return this.push(column, `${operator}.${operand(value)}`)
  }

  /** Negation — `.not('status', 'eq', 'draft')`, `.not('id', 'in', '(1,2)')`; the operand as written. */
  not(column: string, operator: string, value: unknown): this {
    return this.push(column, `not.${operator}.${operand(value)}`)
  }

  /** `.match({ a: 1, b: 2 })` → two equality filters. */
  match(query: Record<string, unknown>): this {
    for (const [k, v] of Object.entries(query)) this.eq(k, v)
    return this
  }

  /**
   * Disjunction. `or('is_public.eq.true,author_id.eq.7')`.
   *
   * This used to hard-refuse with "Backenly composes AND filters" — a statement
   * about the old translation layer, not about the database. PostgREST's `or=(…)`
   * has always been available on this data plane, and a Supabase frontend of any
   * size uses it.
   *
   * `referencedTable` scopes the disjunction to an embedded resource, matching
   * supabase-js's `{ referencedTable }` / legacy `{ foreignTable }` option.
   */
  or(filters: string, opts?: { referencedTable?: string; foreignTable?: string }): this {
    const scope = opts?.referencedTable ?? opts?.foreignTable
    return this.push(scope ? `${scope}.or` : 'or', `(${filters})`, /* raw */ true)
  }

  /** Conjunction, for nesting inside `or(...)` — `and=(a.eq.1,b.eq.2)`. */
  and(filters: string, opts?: { referencedTable?: string }): this {
    return this.push(opts?.referencedTable ? `${opts.referencedTable}.and` : 'and', `(${filters})`, true)
  }

  // ── modifiers ────────────────────────────────────────────────────────────────

  order(
    column: string,
    opts?: { ascending?: boolean; nullsFirst?: boolean; referencedTable?: string; foreignTable?: string },
  ): this {
    const dir = opts?.ascending === false ? 'desc' : 'asc'
    const nulls = opts?.nullsFirst === undefined ? '' : opts.nullsFirst ? '.nullsfirst' : '.nullslast'
    const scope = opts?.referencedTable ?? opts?.foreignTable
    this.orderParts.push(`${scope ? `${scope}.` : ''}${column}.${dir}${nulls}`)
    return this
  }

  limit(n: number): this { this.limitN = n; return this }

  range(from: number, to: number): this {
    this.offsetN = from
    this.limitN = to - from + 1
    return this
  }

  single(): this { this.wantSingle = 'strict'; return this }
  maybeSingle(): this { this.wantSingle = 'maybe'; return this }

  /** No-op, kept for source compatibility: every response here is already JSON. */
  csv(): this { return this }

  // ── execution ────────────────────────────────────────────────────────────────

  then<R1 = CompatResult<T[] | T>, R2 = never>(
    onfulfilled?: ((value: CompatResult<T[] | T>) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2> {
    return this.execute().then(onfulfilled ?? undefined, onrejected ?? undefined)
  }

  private push(key: string, value: string, raw = false): this {
    this.filters.push([key, raw ? value : value])
    return this
  }

  /** Assemble the PostgREST query string in the order the chain was written. */
  private queryString(): string {
    const parts: string[] = []
    if (this.mode === 'select' || this.returnRows) {
      parts.push(`select=${encodeURIComponent(this.selectColumns)}`)
    }
    for (const [k, v] of this.filters) {
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    }
    if (this.orderParts.length) parts.push(`order=${encodeURIComponent(this.orderParts.join(','))}`)
    // single()/maybeSingle() ask for 2 so "more than one row" stays detectable —
    // returning the first of many silently would be a wrong answer.
    const effectiveLimit = this.wantSingle ? 2 : this.limitN
    if (effectiveLimit !== null && effectiveLimit !== undefined) parts.push(`limit=${effectiveLimit}`)
    if (this.offsetN !== null) parts.push(`offset=${this.offsetN}`)
    if (this.onConflict) parts.push(`on_conflict=${encodeURIComponent(this.onConflict)}`)
    return parts.join('&')
  }

  private preferHeader(): string | null {
    const prefer = [...this.upsertPrefer]
    if (this.countMode) prefer.push(`count=${this.countMode}`)
    if (this.mode !== 'select') {
      prefer.push(this.returnRows ? 'return=representation' : 'return=minimal')
    }
    return prefer.length ? prefer.join(',') : null
  }

  private async execute(): Promise<CompatResult<T[] | T>> {
    const projectId = this.backend.getProjectId()
    const method =
      this.mode === 'select' ? 'GET' :
      this.mode === 'insert' ? 'POST' :
      this.mode === 'update' ? 'PATCH' : 'DELETE'

    // Unfiltered writes stay refused. PostgREST would happily rewrite the whole
    // table, and a client library is the wrong place to make that easy.
    if ((this.mode === 'update' || this.mode === 'delete') && this.filters.length === 0) {
      return {
        data: null,
        error: err(
          `${this.mode}() requires at least one filter (e.g. .eq("id", …)) — unfiltered ${this.mode}s are refused`,
          'NO_FILTER',
        ),
        count: null,
        status: 400,
        statusText: 'Bad Request',
      }
    }

    const qs = this.queryString()
    const path = `/api/v2/${projectId}/${encodeURIComponent(this.tableName)}${qs ? `?${qs}` : ''}`
    const prefer = this.preferHeader()

    try {
      const res = await this.backend.rawRequest(path, {
        method,
        ...(prefer ? { headers: { Prefer: prefer } } : {}),
        ...(this.mode === 'insert' || this.mode === 'update'
          ? { body: JSON.stringify(this.payload) }
          : {}),
      })

      const count = parseContentRange(res.headers.get('content-range'))
      const text = await res.text()
      const parsed = text ? safeJson(text) : null

      if (!res.ok) {
        // PostgREST error bodies are already { message, code, details, hint } —
        // the exact shape supabase-js surfaces. Pass it through rather than
        // flattening it into a string, which is what loses the code a caller
        // branches on.
        const body: any = parsed ?? {}
        return {
          data: null,
          error: {
            message: body.message ?? `Request failed with ${res.status}`,
            code: body.code ?? String(res.status),
            details: body.details ?? null,
            hint: body.hint ?? null,
          },
          count,
          status: res.status,
          statusText: res.statusText,
        }
      }

      const rows: T[] = Array.isArray(parsed) ? parsed : parsed ? [parsed as T] : []

      if (this.wantSingle) {
        if (rows.length === 0) {
          return this.wantSingle === 'strict'
            ? {
                data: null,
                error: err('JSON object requested, multiple (or no) rows returned', 'PGRST116', 'single() found 0 rows'),
                count,
                status: 406,
                statusText: 'Not Acceptable',
              }
            : { data: null, error: null, count, status: 200, statusText: 'OK' }
        }
        if (rows.length > 1) {
          return {
            data: null,
            error: err('JSON object requested, multiple (or no) rows returned', 'PGRST116', 'single() found more than one row'),
            count,
            status: 406,
            statusText: 'Not Acceptable',
          }
        }
        return { data: rows[0], error: null, count, status: res.status, statusText: res.statusText }
      }

      return {
        data: this.returnRows ? rows : null,
        error: null,
        count: this.countMode ? count : null,
        status: res.status,
        statusText: res.statusText,
      }
    } catch (e) {
      return { data: null, error: fromException(e), count: null, status: 400, statusText: 'Bad Request' }
    }
  }
}

/** `cs` / `cd` / `ov` take an array literal for arrays and JSON for objects. */
function containmentOperand(value: unknown[] | Record<string, unknown> | string): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return arrayLiteral(value)
  return JSON.stringify(value)
}

/** PostgREST reports the exact count in `Content-Range: 0-24/573`. */
function parseContentRange(header: string | null): number | null {
  if (!header) return null
  const total = header.split('/')[1]
  if (!total || total === '*') return null
  const n = Number(total)
  return Number.isFinite(n) ? n : null
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// ── auth ───────────────────────────────────────────────────────────────────────

interface CompatSession {
  access_token: string
  token_type: 'bearer'
  user: Record<string, unknown>
}

class CompatAuth {
  constructor(private backend: BackenlyClient) {}

  async signUp(opts: { email: string; password: string; options?: { data?: Record<string, unknown> } }) {
    try {
      const res: any = await this.backend.auth.signUp({ email: opts.email, password: opts.password })
      return this.sessionResult(res)
    } catch (e) {
      return { data: { user: null, session: null }, error: fromException(e) }
    }
  }

  async signInWithPassword(opts: { email: string; password: string }) {
    try {
      const res: any = await this.backend.auth.signIn({ email: opts.email, password: opts.password })
      return this.sessionResult(res)
    } catch (e) {
      return { data: { user: null, session: null }, error: fromException(e) }
    }
  }

  /**
   * Sign-in by emailed code: emails a six-digit code (Backenly sends a code,
   * with a link to the app, rather than a magic link alone). Email codes must
   * be on for the project. A phone number is not supported.
   */
  async signInWithOtp(opts: { email?: string; phone?: string; options?: Record<string, unknown> }) {
    if (!opts?.email) {
      return {
        data: { user: null, session: null },
        error: err('Sign-in by code takes an email address; Backenly does not send codes by SMS.', 'UNSUPPORTED'),
      }
    }
    try {
      // supabase-js's shouldCreateUser (default true): false sends a code only
      // to an address that has an account.
      const shouldCreateUser = opts.options?.shouldCreateUser
      await this.backend.auth.requestEmailCode({
        email: opts.email,
        ...(typeof shouldCreateUser === 'boolean' ? { createUser: shouldCreateUser } : {}),
      })
      return { data: { user: null, session: null }, error: null }
    } catch (e) {
      return { data: { user: null, session: null }, error: fromException(e) }
    }
  }

  /** The code the user typed: { email, token, type: 'email' }. */
  async verifyOtp(opts: { email?: string; phone?: string; token: string; type?: string }) {
    const type = opts?.type ?? 'email'
    if (!opts?.email || !['email', 'signup', 'magiclink'].includes(type)) {
      return {
        data: { user: null, session: null },
        error: err(`verifyOtp takes { email, token, type: 'email' }: the code from the email.`, 'UNSUPPORTED'),
      }
    }
    try {
      const res: any = await this.backend.auth.verifyEmailCode({ email: opts.email, code: opts.token })
      return this.sessionResult(res)
    } catch (e) {
      return { data: { user: null, session: null }, error: fromException(e) }
    }
  }

  /** The admin users API. It takes a service-role key, from your server. */
  get admin(): CompatAdmin {
    return new CompatAdmin(this.backend)
  }

  /**
   * `scope` as supabase-js names it: 'local' (the default here, as before)
   * ends this session, 'global' every session of the user, 'others' every
   * session but this one. An error when the others were not signed out.
   */
  async signOut(opts?: { scope?: 'global' | 'local' | 'others' }) {
    try {
      await this.backend.auth.logout(opts?.scope ? { scope: opts.scope } : undefined)
      return { error: null }
    } catch (e) {
      return { error: fromException(e) }
    }
  }

  async getUser() {
    try {
      const user = await this.backend.auth.getUser()
      return { data: { user: user ?? null }, error: null }
    } catch (e) {
      return { data: { user: null }, error: fromException(e) }
    }
  }

  async getSession() {
    try {
      const token = (this.backend as any).getUserToken?.() ?? null
      if (!token) return { data: { session: null }, error: null }
      const user = await this.backend.auth.getUser()
      const session: CompatSession | null = user
        ? { access_token: token, token_type: 'bearer', user: user as any }
        : null
      return { data: { session }, error: null }
    } catch (e) {
      return { data: { session: null }, error: fromException(e) }
    }
  }

  private sessionResult(res: any) {
    const user = res?.user ?? res?.data?.user ?? null
    const token = res?.token ?? res?.data?.token ?? (this.backend as any).getUserToken?.() ?? null
    const session: CompatSession | null = token ? { access_token: token, token_type: 'bearer', user } : null
    return { data: { user, session }, error: null }
  }
}

/**
 * An admin-API account in supabase-js's user shape, keeping Backenly's own
 * fields as well. Backenly records whether an address is verified, not when:
 * email_confirmed_at is the account's last change for a verified address.
 */
function compatUser(u: AdminUser | null | undefined) {
  if (!u) return null
  return {
    ...u,
    user_metadata: u.metadata ?? {},
    app_metadata: { provider: u.provider, role: u.role },
    email_confirmed_at: u.emailVerified ? u.updatedAt ?? u.createdAt : null,
    created_at: u.createdAt,
    updated_at: u.updatedAt,
    last_sign_in_at: u.lastSignInAt,
  }
}

type CompatUserAttributes = {
  email?: string
  password?: string
  email_confirm?: boolean
  user_metadata?: Record<string, unknown>
  app_metadata?: { role?: string } & Record<string, unknown>
  role?: string
  /** 'none' lets a blocked user sign in again; any other value blocks the user until then. */
  ban_duration?: string
}

/** supabase-js's attributes as the admin users API names them. */
function adminInput(attrs: CompatUserAttributes): Record<string, unknown> {
  const role = attrs.role ?? attrs.app_metadata?.role
  return {
    ...(attrs.email !== undefined ? { email: attrs.email } : {}),
    ...(attrs.password !== undefined ? { password: attrs.password } : {}),
    ...(attrs.email_confirm !== undefined ? { emailVerified: attrs.email_confirm } : {}),
    ...(attrs.user_metadata !== undefined ? { metadata: attrs.user_metadata } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(attrs.ban_duration !== undefined ? { blocked: attrs.ban_duration !== 'none' } : {}),
  }
}

/** One segment of a name the server stores exactly as given (lib/storage/object-claims.ts, exactObjectName). */
const EXACT_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/

/** Whether the server takes `path` as an exact name: folders and a file name of letters, digits, ".", "_" and "-". */
function takesExactName(path: string): boolean {
  const name = path.trim().replace(/^\/+/, '')
  const segments = name.split('/')
  return (
    name.length > 0 &&
    name.length <= 1024 &&
    segments.length <= 32 &&
    segments.every((s) => EXACT_SEGMENT.test(s) && !/^\.+$/.test(s))
  )
}

class CompatAdmin {
  constructor(private backend: BackenlyClient) {}

  async createUser(attrs: CompatUserAttributes & { email: string }) {
    try {
      const user = await this.backend.auth.admin.createUser(adminInput(attrs) as any)
      return { data: { user: compatUser(user) }, error: null }
    } catch (e) {
      return { data: { user: null }, error: fromException(e) }
    }
  }

  async listUsers(params?: { page?: number; perPage?: number }) {
    try {
      const page = await this.backend.auth.admin.listUsers(params)
      const lastPage = Math.max(1, Math.ceil(page.total / page.perPage))
      return {
        data: {
          users: page.users.map((u) => compatUser(u)),
          total: page.total,
          nextPage: page.page < lastPage ? page.page + 1 : null,
          lastPage,
        },
        error: null,
      }
    } catch (e) {
      return { data: { users: [] }, error: fromException(e) }
    }
  }

  async getUserById(id: string) {
    try {
      return { data: { user: compatUser(await this.backend.auth.admin.getUser(id)) }, error: null }
    } catch (e) {
      return { data: { user: null }, error: fromException(e) }
    }
  }

  async updateUserById(id: string, attrs: CompatUserAttributes) {
    try {
      const user = await this.backend.auth.admin.updateUser(id, adminInput(attrs) as any)
      return { data: { user: compatUser(user) }, error: null }
    } catch (e) {
      return { data: { user: null }, error: fromException(e) }
    }
  }

  async deleteUser(id: string) {
    try {
      await this.backend.auth.admin.deleteUser(id)
      return { data: { user: { id } }, error: null }
    } catch (e) {
      return { data: { user: null }, error: fromException(e) }
    }
  }
}

// ── realtime channels ─────────────────────────────────────────────────────────
//
// Backenly realtime sends a change as `{ type, table, data, old }`
// (lib/services/realtimeTriggers.ts): `data` is the row as the change left it,
// or as a delete found it, and `old` an update's previous row. A stream that is
// not a service-role one receives only the primary key of a deleted row and of
// an update's previous row (lib/realtime/visibility.ts). supabase-js hands a
// handler `{ eventType, new, old }`, with `{}` for the side a change does not
// have. This read the row from `row` or `new`, which Backenly never sends, so
// `new` was always null, and a delete arrived with no row at all.
//
// The stream also sends `connected` and `error` frames, which the SDK hands to
// every table subscriber. They are the channel's state, not changes, and
// supabase-js reports that to subscribe()'s callback.

type Row = Record<string, any>

type ChangePayload = {
  eventType: 'INSERT' | 'UPDATE' | 'DELETE'
  new: Row
  old: Row
  table: string
  schema: string
}

type ChangeCallback = (payload: ChangePayload) => void

type ChannelStatus = 'SUBSCRIBED' | 'CHANNEL_ERROR'

/** A change as supabase-js hands it over, or null for a frame that is not one. */
function changePayload(event: DBChangeEvent): ChangePayload | null {
  const eventType =
    event.type === 'insert' ? 'INSERT' : event.type === 'update' ? 'UPDATE' : event.type === 'delete' ? 'DELETE' : null
  if (!eventType) return null
  // A change too large to send may carry no row (`truncated`).
  const row: Row = event.data ?? {}
  return {
    eventType,
    new: eventType === 'DELETE' ? {} : row,
    old: eventType === 'DELETE' ? row : eventType === 'UPDATE' ? event.old ?? {} : {},
    table: event.table,
    schema: 'public',
  }
}

class CompatChannel {
  private unsubs: Array<() => void> = []
  private pending: Array<{ table: string; event: string; cb: ChangeCallback }> = []
  /** The stream sent an error and has not connected since. */
  private failed = false

  constructor(private backend: BackenlyClient, private name: string) {}

  on(
    type: string,
    filter: { event?: string; schema?: string; table?: string },
    callback: ChangeCallback,
  ): this {
    if (type !== 'postgres_changes' || !filter?.table) return this
    this.pending.push({ table: filter.table, event: (filter.event ?? '*').toUpperCase(), cb: callback })
    return this
  }

  subscribe(statusCallback?: (status: ChannelStatus, err?: Error) => void): this {
    this.pending.forEach((p, i) => {
      const unsub = this.backend.realtime.subscribe(p.table, (event) => {
        if (event.type === 'connected' || event.type === 'error') {
          // Every listener on the channel receives the stream's frames: the first reports them.
          if (i === 0) this.reportStream(event, statusCallback)
          return
        }
        const payload = changePayload(event)
        if (!payload || (p.event !== '*' && p.event !== payload.eventType)) return
        p.cb(payload)
      })
      this.unsubs.push(unsub)
    })
    statusCallback?.('SUBSCRIBED')
    return this
  }

  /**
   * An error frame is CHANNEL_ERROR, with the server's message. Unless the
   * refusal is final, the SDK reconnects, and the next `connected` frame is
   * SUBSCRIBED again, as supabase-js reports a channel that has rejoined.
   */
  private reportStream(
    event: ConnectedEvent | StreamErrorEvent,
    statusCallback?: (status: ChannelStatus, err?: Error) => void,
  ): void {
    if (event.type === 'error') {
      this.failed = true
      statusCallback?.('CHANNEL_ERROR', new Error(event.message))
    } else if (this.failed) {
      this.failed = false
      statusCallback?.('SUBSCRIBED')
    }
  }

  unsubscribe(): void {
    for (const u of this.unsubs.splice(0)) {
      try { u() } catch { /* already closed */ }
    }
  }
}

// ── storage ────────────────────────────────────────────────────────────────────
//
// upload() dropped the bucket and the path, so a file went to the `default`
// bucket under its own name, and a Blob, which has none, under "undefined",
// which a bucket that lists its extensions refuses. It passes both now, and
// leaves the file to its bucket's access policy (lib/storage/access-policy.ts
// clampIsPublic). So, as in Supabase, a file in a public bucket is served to
// anyone at getPublicUrl(), and one in any other bucket is not.

/** A file id, which is what upload() resolves as `path`. */
const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

class CompatStorage {
  constructor(private backend: BackenlyClient) {}

  from(bucket: string) {
    const backend = this.backend
    return {
      async upload(path: string, file: File | Blob, options?: { upsert?: boolean; contentType?: string; cacheControl?: string }) {
        try {
          // FormData sends a Blob as it sends a File. { upsert: false } stores
          // the file under exactly `path`, refused if another file holds it,
          // as supabase-js does, when the path is one the server keeps exactly
          // as given. Any other path (a space, an accent) is stored as before,
          // under the name the server makes of it, rather than refused.
          const exact = options?.upsert === false && takesExactName(path)
          const res = await backend.storage.upload(file as File, path, { bucket, ...(exact ? { exact: true } : {}) })
          const id = res.id ?? null
          return { data: { path: id, id, fullPath: id }, error: null }
        } catch (e) {
          return { data: null, error: fromException(e) }
        }
      },
      // `path` is the file id upload() resolved as `data.path`. This called a
      // storage.getFileUrl() the SDK never had, so publicUrl was always null.
      getPublicUrl(path: string) {
        return { data: { publicUrl: backend.storage.getUrl(path) } }
      },
      // `path` is a file id, as upload() resolves it. A name in the bucket is
      // signed through /storage/sign, which takes a service-role key.
      async createSignedUrl(path: string, expiresIn: number) {
        try {
          if (FILE_ID.test(path)) {
            const link = await backend.storage.createSignedUrl(path, expiresIn)
            return { data: { signedUrl: link.signedUrl }, error: null }
          }
          const [link] = await backend.storage.createSignedUrls({ bucket, paths: [path] }, expiresIn)
          if (!link || 'error' in link) return { data: null, error: err(link?.error ?? 'File not found', 'NOT_FOUND') }
          return { data: { signedUrl: link.signedUrl }, error: null }
        } catch (e) {
          return { data: null, error: fromException(e) }
        }
      },
      // Up to 100 at once, by file id or by name in this bucket; a service-role key.
      async createSignedUrls(paths: string[], expiresIn: number) {
        try {
          const byId = paths.every((p) => FILE_ID.test(p))
          const links = await backend.storage.createSignedUrls(byId ? { fileIds: paths } : { bucket, paths }, expiresIn)
          return {
            data: links.map((link, i) =>
              'error' in link
                ? { path: paths[i], signedUrl: null, error: link.error }
                : { path: paths[i], signedUrl: link.signedUrl, error: null },
            ),
            error: null,
          }
        } catch (e) {
          return { data: null, error: fromException(e) }
        }
      },
      async remove(paths: string[]) {
        try {
          for (const p of paths) await (backend.storage as any).delete?.(p)
          return { data: paths.map((p) => ({ name: p })), error: null }
        } catch (e) {
          return { data: null, error: fromException(e) }
        }
      },
    }
  }
}

// ── client ─────────────────────────────────────────────────────────────────────

export class BackenlySupabaseCompat {
  auth: CompatAuth
  storage: CompatStorage
  private channels: CompatChannel[] = []

  constructor(private backend: BackenlyClient) {
    this.auth = new CompatAuth(backend)
    this.storage = new CompatStorage(backend)
  }

  from<T = any>(table: string): CompatQueryBuilder<T> {
    return new CompatQueryBuilder<T>(this.backend, table)
  }

  channel(name: string): CompatChannel {
    const ch = new CompatChannel(this.backend, name)
    this.channels.push(ch)
    return ch
  }

  removeChannel(ch: CompatChannel): void {
    ch.unsubscribe()
    this.channels = this.channels.filter((c) => c !== ch)
  }

  /**
   * Call one of the project's own PostgreSQL functions. Resolves the function's
   * result as `data`, or PostgreSQL's error ({ message, code, details, hint }).
   * It answers with a promise, not a filter builder: filter a set-returning
   * function's rows in the function, or select from it with from().
   */
  async rpc<T = any>(
    fn: string,
    args: Record<string, unknown> = {},
    opts?: { head?: boolean; get?: boolean; count?: 'exact' | 'planned' | 'estimated' },
  ): Promise<CompatResult<T>> {
    const method = opts?.head ? 'HEAD' : opts?.get ? 'GET' : 'POST'
    const qs = new URLSearchParams()
    if (method !== 'POST') {
      for (const [k, v] of Object.entries(args)) qs.set(k, typeof v === 'string' ? v : JSON.stringify(v))
    }
    const query = qs.toString()
    const path = `/api/v1/${this.backend.getProjectId()}/rpc/${encodeURIComponent(fn)}${query ? `?${query}` : ''}`
    try {
      const res = await this.backend.rawRequest(path, {
        method,
        ...(opts?.count ? { headers: { Prefer: `count=${opts.count}` } } : {}),
        ...(method === 'POST' ? { body: JSON.stringify(args) } : {}),
      })
      const count = parseContentRange(res.headers.get('content-range'))
      const text = method === 'HEAD' ? '' : await res.text()
      const parsed = text ? safeJson(text) : null
      if (!res.ok) {
        const body: any = parsed ?? {}
        return {
          data: null,
          error: {
            message:
              body.message ??
              (typeof body.error === 'string' ? body.error : body.error?.message) ??
              `Request failed with ${res.status}`,
            code: body.code ?? body.error?.code ?? String(res.status),
            details: body.details ?? null,
            hint: body.hint ?? null,
          },
          count,
          status: res.status,
          statusText: res.statusText,
        }
      }
      return {
        data: (parsed as T) ?? null,
        error: null,
        count: opts?.count ? count : null,
        status: res.status,
        statusText: res.statusText,
      }
    } catch (e) {
      return { data: null, error: fromException(e), count: null, status: 400, statusText: 'Bad Request' }
    }
  }

  /** Escape hatch to the full Backenly SDK for anything the shim doesn't cover. */
  get backenly(): BackenlyClient {
    return this.backend
  }
}

/**
 * Drop-in createClient. Accepts the supabase-js signature:
 *   createClient('https://backenly.com/api/v1/<PROJECT_ID>', '<BACKENLY_ANON_KEY>')
 * The project id is extracted from the URL; the origin becomes the API base.
 */
export function createClient(url: string, anonKey: string): BackenlySupabaseCompat {
  const m = url.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)
  if (!m) {
    throw new Error(
      'createClient: could not find a Backenly project id in the URL. Use the shape ' +
      "createClient('https://backenly.com/api/v1/<PROJECT_ID>', '<BACKENLY_ANON_KEY>') — " +
      'copy it from your project → Connect → Frontend SDK.',
    )
  }
  const origin = new URL(url).origin
  const backend = new BackenlyClient({ projectId: m[0], apiKey: anonKey, apiUrl: origin } as any)
  return new BackenlySupabaseCompat(backend)
}
