/**
 * WHO A FUNCTION SAYS IS CALLING
 * ==============================
 * The security audit's checks on what a function's own code decides about its
 * caller, and on what it tells a caller when it fails.
 *
 * A function at /api/v1/{projectId}/fn/{name} answers any request that carries
 * one of the project's keys. The publishable key ships to every browser that
 * loads the app, so holding it proves nothing about who the user is. Function
 * code has three ways to know who is calling, all from '@backenly/functions':
 * verifyToken (a session this project signed), isAdminRequest (the project's
 * admin key, which only a server holds) and an owner's test run. It has no way
 * to tell a service-role API key from the public one: the runner forwards
 * x-api-key as sent and takes the caller's database identity from a verified
 * token or the admin key alone (route-module-runner.ts resolveCallerIdentity),
 * and no setting on a function limits who may call it.
 *
 * A field report found two functions that wrote
 *
 *     const effectiveUserId = callerId || user_id
 *
 * (the verified caller when a token was sent, otherwise whatever user id the
 * body named), so anyone holding the public key created bookings as any renter
 * and accepted, declined or cancelled any booking. The audit scored the project
 * 100/100: it treated every function as authenticated because the route needs
 * a project key, and read function code only for SQL injection and the like.
 *
 * What this flags, for a route module that can be called over HTTP:
 *
 *   critical  An identity fallback: a verified user id combined with a value
 *             the request carries, by ||, ??, a ternary or a later
 *             reassignment. With no token, the request decides who is acting.
 *   high      No token check at all, and a user id the request names (user_id,
 *             owner_id, renter_id and a few like them, from the body, the query
 *             or a header).
 *
 *             Both only where that id decides something: a row an INSERT,
 *             UPDATE or DELETE writes, SQL run inside asService (where
 *             row-level security does not apply), a comparison (the
 *             `booking.owner_id !== uid` that lets an owner accept), or a
 *             session createSession signs.
 *
 *   low       A caught error's own text returned to the caller. A database
 *             error names tables, columns and constraints, and sometimes the
 *             values that broke them. Advisory: it never stops a publish.
 *
 * A false positive stops someone's publish, so what is deliberately NOT
 * flagged:
 *
 *   - A sandbox body (every trigger but http). Its ctx.db runs as the caller
 *     (executor.ts buildDbProxy), so it can write no row the caller could not
 *     write through the REST API, and it has no verified identity to fall back
 *     from.
 *   - A function that refuses every caller but the admin, or chooses between a
 *     named user and the caller with isAdminRequest. A user id from the body is
 *     then the admin's to name (admin-users-suspend does exactly that). The
 *     same when a claim of the verified token chooses (`payload.role ===
 *     "admin" ? body.user_id : payload.userId`): with no token no claim
 *     holds, so a request without one never takes that branch.
 *   - A request's user id compared with the verified one, or only read with
 *     the caller's own access (a public listing filtered by `?owner=`). That
 *     includes rows filtered, mapped or sorted in code by it
 *     (`rows.filter((r) => r.author_id === params.userId)`) in a function that
 *     has no more than the caller's own access: no asService, no
 *     createSession.
 *   - A function that signs a user in (createSession): it takes the user the
 *     request claims to be and proves it its own way, as phone verification
 *     does. A webhook that checks a signature, and a function that checks a
 *     shared secret from its environment, know their caller too.
 *
 * A token check, the admin key, a signature, a shared secret or a sign-in
 * counts for the handler that has it, and the module's own functions that
 * handler calls: a GET that verifies a token does not excuse the POST beside
 * it. Code in no handler (a helper the handlers share) is read with the whole
 * module.
 *
 * Deterministic pattern matching over the code as esbuild normalises it (types
 * and comments gone, one statement per line), never a model.
 */

import type { SecurityFinding } from './security-auditor'

export interface AuditedFunction {
  /** The function's name, for its finding's location. */
  name: string
  code: string
  /** As stored. An http function is stored as `manual` (agent-actions.ts DEPLOY_TRIGGERS). */
  triggerType: string | null
  /** A route module (route-module-runner.ts isRouteModuleFunction), not a ctx sandbox body. */
  routeModule: boolean
}

/** The triggers /fn/{name} answers to (server/routes/dynamic.ts CALLABLE_TRIGGER_TYPES). */
const CALLABLE_TRIGGERS = new Set(['manual', 'http'])

/** Claims of a verified token that name the user. */
const VERIFIED_ID_PROPS = new Set(['sub', 'userId', 'user_id', 'uid', 'id', 'ownerId', 'owner_id'])

/**
 * Names a request gives the user it means, lowercased with `_` and `-`
 * removed. Narrow on purpose: seller_id, member_id or customer_id are as often
 * the user an action is FOR as the one doing it.
 */
const REQUEST_ID_KEYS = new Set(['userid', 'ownerid', 'renterid', 'authorid', 'creatorid', 'createdby', 'senderid', 'buyerid'])

const PROJECT_KEY_NOTE =
  "The project's API key is no proof of a user: the publishable key ships to every browser that loads the app."

// The claim names the user as every Backenly session carries it: sign-in signs
// { userId, email, projectId, role }, and since sessions `sub` too
// (lib/auth/end-user-sessions.ts), but a token from before them has no `sub`,
// so `payload.sub` would read undefined there while `payload.userId` never does.
const IDENTITY_RECOMMENDATION =
  'Take the user only from a verified token: `const payload = verifyToken(token)`, answer 401 when it is null, ' +
  'then use payload.userId, the claim a Backenly session carries. A user id in the body or query may only be compared with it. ' +
  'When a trusted server must name the user, require isAdminRequest(request) first.'

const RAW_ERROR_RECOMMENDATION =
  'Answer with what failed in your own words, and log the error itself (console.error in an http function, ' +
  'ctx.log in a sandbox body): the function’s run logs keep it.'

/** Findings about how the function decides who is calling, and what it answers when it fails. */
export function auditFunctionCaller(fn: AuditedFunction, location: string): SecurityFinding[] {
  if (!fn.code || fn.code.trim().length < 10) return []
  if (!CALLABLE_TRIGGERS.has(String(fn.triggerType ?? 'manual'))) return []

  const src = read(fn)
  const findings: SecurityFinding[] = []

  if (fn.routeModule) {
    // Each handler is read as a module of its own (handlerUnits).
    let fallback: string | null = null
    let unverified: string | null = null
    for (const unit of handlerUnits(src)) {
      const symbols = collectSymbols(unit)
      const sinks = collectSinks(unit)
      fallback ??= identityFallback(unit, symbols, sinks)
      unverified ??= unverifiedIdentityUse(unit, symbols, sinks)
    }
    if (fallback) {
      findings.push({
        severity: 'critical',
        category: 'Caller Identity From Request',
        location,
        description: `Lets the request choose who is acting: with no token, it uses the user the request names. ${PROJECT_KEY_NOTE}`,
        evidence: fallback,
        recommendation: IDENTITY_RECOMMENDATION,
      })
    } else if (unverified) {
      findings.push({
        severity: 'high',
        category: 'Unverified Caller Identity',
        location,
        description: `Lets the request choose who is acting: it acts on the user the request names and checks no token. ${PROJECT_KEY_NOTE}`,
        evidence: unverified,
        recommendation: IDENTITY_RECOMMENDATION,
      })
    }
  }

  const rawError = rawErrorReturned(src)
  if (rawError) {
    findings.push({
      severity: 'low',
      category: 'Raw Error Text Returned',
      location,
      description:
        "Returns the caught error's own text to the caller. A database error names tables, columns and " +
        'constraints, and sometimes the values that broke them.',
      evidence: rawError,
      recommendation: RAW_ERROR_RECOMMENDATION,
    })
  }
  return findings
}

// ── Reading the code ──────────────────────────────────────────────────────────

interface Source {
  /** The code, comments blanked. */
  plain: string
  /** The same, with the inside of every string, template text and regex blanked too. Same length. */
  masked: string
}

type Transform = (code: string, opts: Record<string, unknown>) => { code: string }
let esbuildTransform: Transform | null | undefined

/**
 * esbuild, required where it is not bundled, as route-module-runner.ts does:
 * it is a native package both images copy in. Null when it cannot load; the
 * code is then read as written.
 */
function transformer(): Transform | null {
  if (esbuildTransform !== undefined) return esbuildTransform
  try {
    const req = eval('require') as NodeRequire
    esbuildTransform = req('esbuild').transformSync as Transform
  } catch {
    esbuildTransform = null
  }
  return esbuildTransform
}

function read(fn: AuditedFunction): Source {
  // A sandbox body is the inside of an async function, as the runner wraps it.
  const source = fn.routeModule ? fn.code : `(async function handler(event, ctx) {\n${fn.code}\n})`
  const transform = transformer()
  if (transform) {
    try {
      return scan(transform(source, { loader: 'ts', target: 'esnext' }).code)
    } catch {
      // Code that does not compile does not run either; read it as written.
    }
  }
  return scan(source)
}

const REGEX_AFTER = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^'])
const REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'instanceof', 'new', 'delete', 'void', 'throw', 'yield', 'await'])

/** Comments blanked in both views; strings, template text and regular expressions blanked in `masked`. */
function scan(code: string): Source {
  const plain = code.split('')
  const masked = code.split('')
  const n = code.length
  const blank = (into: string[], from: number, to: number) => {
    for (let k = from; k < to && k < n; k++) if (into[k] !== '\n') into[k] = ' '
  }
  // The brace depth at which each open template expression `${ … }` closes.
  const templateExpressions: number[] = []
  let depth = 0

  const regexMayStartAt = (at: number): boolean => {
    let k = at - 1
    while (k >= 0 && /\s/.test(masked[k])) k--
    if (k < 0) return true
    if (/[\w$]/.test(masked[k])) {
      let s = k
      while (s > 0 && /[\w$]/.test(masked[s - 1])) s--
      return REGEX_AFTER_WORDS.has(masked.slice(s, k + 1).join(''))
    }
    return REGEX_AFTER.has(masked[k])
  }

  /** Template text from `from` (just past a backtick or an expression's `}`): where code resumes. */
  const templateText = (from: number): number => {
    let j = from
    while (j < n) {
      if (code[j] === '\\') { j += 2; continue }
      if (code[j] === '`') { blank(masked, from, j); return j + 1 }
      if (code[j] === '$' && code[j + 1] === '{') {
        blank(masked, from, j)
        templateExpressions.push(depth)
        depth++
        return j + 2
      }
      j++
    }
    blank(masked, from, n)
    return n
  }

  let i = 0
  while (i < n) {
    const c = code[i]
    const next = code[i + 1]
    if (c === '/' && next === '/') {
      const nl = code.indexOf('\n', i)
      const end = nl === -1 ? n : nl
      blank(plain, i, end)
      blank(masked, i, end)
      i = end
      continue
    }
    if (c === '/' && next === '*') {
      const close = code.indexOf('*/', i + 2)
      const end = close === -1 ? n : close + 2
      blank(plain, i, end)
      blank(masked, i, end)
      i = end
      continue
    }
    if (c === '"' || c === "'") {
      let j = i + 1
      while (j < n && code[j] !== c && code[j] !== '\n') j += code[j] === '\\' ? 2 : 1
      blank(masked, i + 1, j)
      i = j + 1
      continue
    }
    if (c === '`') {
      i = templateText(i + 1)
      continue
    }
    if (c === '/' && regexMayStartAt(i)) {
      let j = i + 1
      let inClass = false
      while (j < n && code[j] !== '\n') {
        const d = code[j]
        if (d === '\\') { j += 2; continue }
        if (d === '[') inClass = true
        else if (d === ']') inClass = false
        else if (d === '/' && !inClass) break
        j++
      }
      blank(masked, i + 1, j)
      i = j + 1
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (templateExpressions.length > 0 && templateExpressions[templateExpressions.length - 1] === depth) {
        templateExpressions.pop()
        i = templateText(i + 1)
        continue
      }
    }
    i++
  }
  return { plain: plain.join(''), masked: masked.join('') }
}

/** The bracket closing the one at `open`, or -1. Reads the masked view. */
function closing(m: string, open: number): number {
  let depth = 0
  for (let k = open; k < m.length; k++) {
    const c = m[k]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      depth--
      if (depth === 0) return k
    }
  }
  return -1
}

/** The bracket opening the one at `close`, or -1. */
function opening(m: string, close: number): number {
  let depth = 0
  for (let k = close; k >= 0; k--) {
    const c = m[k]
    if (c === ')' || c === ']' || c === '}') depth++
    else if (c === '(' || c === '[' || c === '{') {
      depth--
      if (depth === 0) return k
    }
  }
  return -1
}

/** Where the expression starting at `from` ends: a top-level `;` (or `,`), or a closer it did not open. */
function expressionEnd(m: string, from: number, stopAtComma: boolean): number {
  let depth = 0
  for (let k = from; k < m.length; k++) {
    const c = m[k]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return k
      depth--
    } else if (depth === 0 && (c === ';' || (stopAtComma && c === ','))) return k
  }
  return m.length
}

/** [from, to) trimmed of whitespace. */
function trim(m: string, from: number, to: number): [number, number] {
  while (from < to && /\s/.test(m[from])) from++
  while (to > from && /\s/.test(m[to - 1])) to--
  return [from, to]
}

/** Top-level positions in [from, to) where `test` matches, skipping nested brackets. */
function topLevel(m: string, from: number, to: number, test: (k: number) => number): Array<[number, number]> {
  const hits: Array<[number, number]> = []
  let depth = 0
  for (let k = from; k < to; k++) {
    const c = m[k]
    if (c === '(' || c === '[' || c === '{') { depth++; continue }
    if (c === ')' || c === ']' || c === '}') { depth--; continue }
    if (depth !== 0) continue
    const len = test(k)
    if (len > 0) {
      hits.push([k, k + len])
      k += len - 1
    }
  }
  return hits
}

const isOr = (m: string) => (k: number) =>
  (m[k] === '|' && m[k + 1] === '|' && m[k + 2] !== '=') || (m[k] === '?' && m[k + 1] === '?' && m[k + 2] !== '=') ? 2 : 0

/** The line of `plain` holding index `at`, for a finding's evidence. */
function lineAt(src: Source, at: number): string {
  const start = src.plain.lastIndexOf('\n', at) + 1
  const nl = src.plain.indexOf('\n', at)
  return src.plain.slice(start, nl === -1 ? src.plain.length : nl).trim().slice(0, 200)
}

/** A string literal's text at [from, to), or null when it is not one. */
function stringAt(src: Source, from: number, to: number): string | null {
  const [a, b] = trim(src.masked, from, to)
  const q = src.plain[a]
  if (b - a < 2 || (q !== '"' && q !== "'" && q !== '`') || src.plain[b - 1] !== q) return null
  return src.plain.slice(a + 1, b - 1)
}

// ── What the names in the code hold ──────────────────────────────────────────

interface Symbols {
  /** The request each handler receives (its first parameter). */
  requests: Set<string>
  /** Route parameters; the runner merges the query string into them. */
  params: Set<string>
  /** new URL(request.url) */
  urls: Set<string>
  /** ….searchParams */
  searches: Set<string>
  /** The body, the query or another object the request carries, as a whole. */
  requestObjects: Set<string>
  /** A value the request carries, and the name it came under. */
  requestValues: Map<string, string | null>
  /** verifyToken(…)'s claims, as a whole. */
  verifiedObjects: Set<string>
  /** A value read from a verified token: true when it is the user's id. */
  verifiedValues: Map<string, boolean>
  /** Locals declared with let or var: what each was declared with and assigned since, and where. */
  reassignable: Map<string, Array<{ kind: Kind; at: number }>>
  /** Locals declared from an array or object literal: [from, to) of the literal. */
  literals: Map<string, [number, number]>
  /** Request values compared with a verified id, by their written form. */
  comparedWithVerified: Set<string>
}

type Kind =
  | { kind: 'verified'; id: boolean }
  | { kind: 'verified-object' }
  | { kind: 'request'; key: string | null }
  | { kind: 'request-object' }
  | { kind: 'mixed' }
  | { kind: 'literal' }
  | null

const HANDLER_PARAMS = [
  /export\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE)\s*\(\s*([A-Za-z_$][\w$]*)?\s*(?:,\s*(\{[^}]*\}|[A-Za-z_$][\w$]*))?/g,
  /export\s+(?:const|let|var)\s+(?:GET|POST|PUT|PATCH|DELETE)\s*=\s*(?:async\s*)?(?:function\s*[\w$]*\s*)?\(\s*([A-Za-z_$][\w$]*)?\s*(?:,\s*(\{[^}]*\}|[A-Za-z_$][\w$]*))?/g,
]

function collectSymbols(src: Source): Symbols {
  const m = src.masked
  const s: Symbols = {
    requests: new Set(),
    params: new Set(['params']),
    urls: new Set(),
    searches: new Set(),
    requestObjects: new Set(),
    requestValues: new Map(),
    verifiedObjects: new Set(),
    verifiedValues: new Map(),
    reassignable: new Map(),
    literals: new Map(),
    comparedWithVerified: new Set(),
  }
  for (const re of HANDLER_PARAMS) {
    for (const h of m.matchAll(re)) {
      if (h[1]) s.requests.add(h[1])
      const second = h[2]?.trim()
      if (second && !second.startsWith('{')) s.params.add(`${second}.params`)
    }
  }
  if (s.requests.size === 0) {
    s.requests.add('request')
    s.requests.add('req')
  }

  // Declarations, in the order written: a name is read after it is declared.
  for (const d of m.matchAll(/(^|[^\w$.])(const|let|var)\s+/g)) {
    let at = d.index! + d[0].length
    for (;;) {
      const declarator = readDeclarator(src, at)
      if (!declarator) break
      record(src, s, declarator, d[2] !== 'const')
      if (m[declarator.end] !== ',') break
      at = declarator.end + 1
    }
  }

  // Later assignments to a let or var: `let callerId = null` set from a token
  // inside an if holds a verified id all the same.
  for (const [name, held] of s.reassignable) {
    const re = new RegExp(`(^|[^\\w$.])${escapeName(name)}\\s*(?:\\|\\|=|\\?\\?=|=)(?![=>])`, 'g')
    for (const a of m.matchAll(re)) {
      const lead = m.slice(Math.max(0, a.index! - 8), a.index! + a[1].length)
      if (/(?:^|[^\w$])(?:let|var|const)\s*$/.test(lead)) continue // the declaration itself
      const at = a.index! + a[0].length
      held.push({ kind: classify(src, s, at, expressionEnd(m, at, true)), at })
    }
    const kinds = held.map((h) => h.kind).filter((k) => k !== null && k.kind !== 'literal')
    if (kinds.length === 0 || s.verifiedValues.has(name) || s.requestValues.has(name)) continue
    if (kinds.every(isVerifiedId)) s.verifiedValues.set(name, true)
    else if (kinds.every((k) => k?.kind === 'request')) {
      const keys = kinds.map((k) => (k?.kind === 'request' ? k.key : null))
      s.requestValues.set(name, keys.find((key) => isIdKey(key)) ?? keys[0] ?? null)
    }
  }

  // Request values compared with a verified id: `user_id !== payload.sub`.
  for (const c of m.matchAll(/[!=]==?/g)) {
    const op = c.index!
    if (m[op - 1] === '!' || m[op - 1] === '=' || m[op - 1] === '<' || m[op - 1] === '>') continue
    const left = operandBefore(m, op)
    const right = operandAfter(m, op + c[0].length)
    if (!left || !right) continue
    const l = classify(src, s, left[0], left[1])
    const r = classify(src, s, right[0], right[1])
    if (isRequest(l) && isVerifiedId(r)) s.comparedWithVerified.add(compact(m, left))
    if (isRequest(r) && isVerifiedId(l)) s.comparedWithVerified.add(compact(m, right))
  }
  return s
}

interface Declarator {
  /** An identifier, or the [from, to) of a `{ … }` pattern. */
  name: string | null
  pattern: [number, number] | null
  rhs: [number, number]
  end: number
}

function readDeclarator(src: Source, at: number): Declarator | null {
  const m = src.masked
  let k = at
  while (k < m.length && /\s/.test(m[k])) k++
  let name: string | null = null
  let pattern: [number, number] | null = null
  if (m[k] === '{') {
    const close = closing(m, k)
    if (close < 0) return null
    pattern = [k + 1, close]
    k = close + 1
  } else if (m[k] === '[') {
    const close = closing(m, k)
    if (close < 0) return null
    k = close + 1
  } else {
    const id = /^[A-Za-z_$][\w$]*/.exec(m.slice(k, k + 100))
    if (!id) return null
    name = id[0]
    k += id[0].length
  }
  while (k < m.length && /\s/.test(m[k])) k++
  if (m[k] !== '=' || m[k + 1] === '=' || m[k + 1] === '>') return null
  const from = k + 1
  const end = expressionEnd(m, from, true)
  return { name, pattern, rhs: trim(m, from, end), end }
}

function record(src: Source, s: Symbols, d: Declarator, reassignable: boolean): void {
  const m = src.masked
  const [from, to] = d.rhs
  const kind = classify(src, s, from, to)
  if (d.name) {
    const name = d.name
    const bare = unwrap(m, from, to)
    const text = compact(m, bare)
    if (/^newURL\([\w$]+\.url\)$/.test(text) && [...s.requests].some((r) => text === `newURL(${r}.url)`)) s.urls.add(name)
    if (/\.searchParams$/.test(text) && searchBase(s, text.slice(0, -'.searchParams'.length))) s.searches.add(name)
    if (m[bare[0]] === '[' || m[bare[0]] === '{') s.literals.set(name, bare)
    if (kind?.kind === 'verified-object') s.verifiedObjects.add(name)
    else if (kind?.kind === 'verified') s.verifiedValues.set(name, kind.id)
    else if (kind?.kind === 'request-object') s.requestObjects.add(name)
    else if (kind?.kind === 'request') s.requestValues.set(name, kind.key)
    if (reassignable) s.reassignable.set(name, [{ kind, at: from }])
    return
  }
  if (!d.pattern) return
  const base = compact(m, unwrap(m, from, to))
  for (const entry of patternEntries(m, d.pattern)) {
    if (entry.rest) {
      if (kind?.kind === 'request-object') s.requestObjects.add(entry.local)
      continue
    }
    if (kind?.kind === 'request-object') s.requestValues.set(entry.local, entry.key)
    else if (kind?.kind === 'verified-object') s.verifiedValues.set(entry.local, VERIFIED_ID_PROPS.has(entry.key))
    else if (isParamsBase(s, base)) s.requestValues.set(entry.local, entry.key)
    else if (entry.key === 'searchParams' && searchBase(s, base)) s.searches.add(entry.local)
    if (reassignable) {
      const held: Kind = s.requestValues.has(entry.local)
        ? { kind: 'request', key: entry.key }
        : s.verifiedValues.has(entry.local)
          ? { kind: 'verified', id: s.verifiedValues.get(entry.local)! }
          : null
      s.reassignable.set(entry.local, [{ kind: held, at: from }])
    }
  }
}

/** `{ a, b: c, d = 1, ...rest }`: each local and the key it reads. Nested patterns are skipped. */
function patternEntries(m: string, [from, to]: [number, number]): Array<{ key: string; local: string; rest?: true }> {
  const entries: Array<{ key: string; local: string; rest?: true }> = []
  let start = from
  const parts: Array<[number, number]> = []
  for (const [a] of topLevel(m, from, to, (k) => (m[k] === ',' ? 1 : 0))) {
    parts.push([start, a])
    start = a + 1
  }
  parts.push([start, to])
  for (const [a, b] of parts) {
    const text = m.slice(a, b).trim()
    if (!text) continue
    const rest = /^\.\.\.\s*([A-Za-z_$][\w$]*)$/.exec(text)
    if (rest) { entries.push({ key: rest[1], local: rest[1], rest: true }); continue }
    const renamed = /^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)\s*(?:=[\s\S]*)?$/.exec(text)
    if (renamed) { entries.push({ key: renamed[1], local: renamed[2] }); continue }
    const plain = /^([A-Za-z_$][\w$]*)\s*(?:=[\s\S]*)?$/.exec(text)
    if (plain) entries.push({ key: plain[1], local: plain[1] })
  }
  return entries
}

/** The text at [from, to) with every space removed, so `a ?. b` and `a?.b` read alike. */
function compact(m: string, [from, to]: [number, number]): string {
  return m.slice(from, to).replace(/\s+/g, '')
}

function isParamsBase(s: Symbols, text: string): boolean {
  return s.params.has(text)
}

function searchBase(s: Symbols, text: string): boolean {
  if (s.urls.has(text)) return true
  return [...s.requests].some((r) => text === `newURL(${r}.url)` || text === `${r}.nextUrl`)
}

// ── Classifying an expression ────────────────────────────────────────────────

const isRequest = (k: Kind) => k?.kind === 'request' || k?.kind === 'request-object'
const isVerifiedId = (k: Kind) => k?.kind === 'verified' && k.id

/** [from, to) with `await`, wrapping parentheses, String()/Number() and .trim()/.toString() taken off. */
function unwrap(m: string, from: number, to: number): [number, number] {
  let [a, b] = trim(m, from, to)
  for (;;) {
    const text = m.slice(a, b)
    const awaited = /^await\s+/.exec(text)
    if (awaited) { [a, b] = trim(m, a + awaited[0].length, b); continue }
    if (m[a] === '(' && closing(m, a) === b - 1) { [a, b] = trim(m, a + 1, b - 1); continue }
    const wrapped = /^(?:String|Number|BigInt)\s*\(/.exec(text)
    if (wrapped && closing(m, a + wrapped[0].length - 1) === b - 1) {
      [a, b] = trim(m, a + wrapped[0].length, b - 1)
      continue
    }
    const method = /(?:\?\.|\.)\s*(?:trim|toString|toLowerCase|toUpperCase)\s*\(\s*\)$/.exec(text)
    if (method) { [a, b] = trim(m, a, b - method[0].length); continue }
    return [a, b]
  }
}

const LITERAL = /^(?:null|undefined|void\s+0|true|false|-?\d[\d_.]*|""|''|``|\{\s*\}|\[\s*\]|"\s*"|'\s*'|`\s*`)$/

/** What the expression at [from, to) holds. Null for anything it cannot read for certain. */
function classify(src: Source, s: Symbols, from: number, to: number): Kind {
  const m = src.masked
  const [a, b] = unwrap(m, from, to)
  if (a >= b) return null
  const text = m.slice(a, b)
  if (LITERAL.test(text.trim()) || (/^["'`]/.test(text) && stringAt(src, a, b) !== null)) return { kind: 'literal' }

  // a || b ?? c: each side.
  const ors = topLevel(m, a, b, isOr(m))
  if (ors.length > 0) {
    const kinds: Kind[] = []
    let start = a
    for (const [x, y] of ors) {
      kinds.push(classify(src, s, start, x))
      start = y
    }
    kinds.push(classify(src, s, start, b))
    return combine(kinds)
  }

  // c ? x : y: either branch.
  const ternary = ternaryParts(m, a, b)
  if (ternary) return combine([classify(src, s, ternary[1][0], ternary[1][1]), classify(src, s, ternary[2][0], ternary[2][1])])

  return classifyPostfix(src, s, a, b)
}

function combine(kinds: Kind[]): Kind {
  const real = kinds.filter((k) => k?.kind !== 'literal')
  if (real.length === 0) return { kind: 'literal' }
  if (real.some((k) => k === null)) {
    // An unknown side: still mixed when the known sides are.
    return real.some(isVerifiedId) && real.some(isRequest) ? { kind: 'mixed' } : null
  }
  if (real.some((k) => k?.kind === 'mixed')) return { kind: 'mixed' }
  if (real.some(isVerifiedId) && real.some(isRequest)) return { kind: 'mixed' }
  if (real.every((k) => k?.kind === 'verified')) return { kind: 'verified', id: real.every(isVerifiedId) }
  if (real.every((k) => k?.kind === 'verified-object')) return { kind: 'verified-object' }
  if (real.every((k) => k?.kind === 'request')) {
    const keys = real.map((k) => (k?.kind === 'request' ? k.key : null))
    return { kind: 'request', key: keys.find((key) => key !== null && isIdKey(key)) ?? keys[0] ?? null }
  }
  if (real.every(isRequest)) return { kind: 'request-object' }
  return null
}

/** `c ? x : y` at the top level of [a, b): the three parts, or null. */
function ternaryParts(m: string, a: number, b: number): [[number, number], [number, number], [number, number]] | null {
  const q = topLevel(m, a, b, (k) =>
    m[k] === '?' && m[k + 1] !== '.' && m[k + 1] !== '?' && m[k - 1] !== '?' ? 1 : 0,
  )[0]
  if (!q) return null
  // The `:` that pairs with this `?`, counting nested ternaries.
  let nested = 0
  const colon = topLevel(m, q[1], b, (k) => {
    if (m[k] === '?' && m[k + 1] !== '.' && m[k + 1] !== '?' && m[k - 1] !== '?') { nested++; return 0 }
    if (m[k] === ':') {
      if (nested === 0) return 1
      nested--
    }
    return 0
  })[0]
  if (!colon) return null
  return [[a, q[0]], [q[1], colon[0]], [colon[1], b]]
}

interface Segment {
  /** A property name, or a string index's text. */
  prop?: string
  /** A call: [from, to) of its arguments. */
  call?: [number, number]
}

/** root.a?.b["c"](…) at [a, b): its root and segments, or null when anything else is there. */
function postfix(src: Source, a: number, b: number): { root: string; isNew: boolean; rootCall?: [number, number]; segments: Segment[] } | null {
  const m = src.masked
  let k = a
  let isNew = false
  const neu = /^new\s+/.exec(m.slice(k, b))
  if (neu) { isNew = true; k += neu[0].length }
  const id = /^[A-Za-z_$][\w$]*/.exec(m.slice(k, b))
  if (!id) return null
  const root = id[0]
  k += root.length
  const segments: Segment[] = []
  let rootCall: [number, number] | undefined
  while (k < b) {
    while (k < b && /\s/.test(m[k])) k++
    if (k >= b) break
    let optional = false
    if (m[k] === '?' && m[k + 1] === '.') { optional = true; k += 2; while (k < b && /\s/.test(m[k])) k++ }
    if (m[k] === '.' && !optional) {
      k++
      while (k < b && /\s/.test(m[k])) k++
      const p = /^[A-Za-z_$][\w$]*/.exec(m.slice(k, b))
      if (!p) return null
      segments.push({ prop: p[0] })
      k += p[0].length
      continue
    }
    if (optional && /[A-Za-z_$]/.test(m[k])) {
      const p = /^[A-Za-z_$][\w$]*/.exec(m.slice(k, b))!
      segments.push({ prop: p[0] })
      k += p[0].length
      continue
    }
    if (m[k] === '[') {
      const close = closing(m, k)
      if (close < 0 || close >= b) return null
      const key = stringAt(src, k + 1, close)
      segments.push({ prop: key ?? undefined })
      k = close + 1
      continue
    }
    if (m[k] === '(') {
      const close = closing(m, k)
      if (close < 0 || close >= b) return null
      if (segments.length === 0 && !rootCall) rootCall = [k + 1, close]
      else segments.push({ call: [k + 1, close] })
      k = close + 1
      continue
    }
    return null
  }
  return { root, isNew, rootCall, segments }
}

const NAME_METHODS = new Set(['trim', 'toString', 'toLowerCase', 'toUpperCase', 'valueOf'])

/** The last property name read, ignoring trailing string methods. */
function lastProp(segments: Segment[]): string | null {
  for (let k = segments.length - 1; k >= 0; k--) {
    const p = segments[k].prop
    if (p && !NAME_METHODS.has(p)) return p
  }
  return null
}

function classifyPostfix(src: Source, s: Symbols, a: number, b: number): Kind {
  const m = src.masked
  const parsed = postfix(src, a, b)
  if (!parsed) return null
  const { root, isNew, rootCall, segments } = parsed

  // new URL(request.url).searchParams.get("k")
  if (isNew) {
    if (root !== 'URL' || !rootCall) return null
    const arg = compact(m, rootCall)
    if (![...s.requests].some((r) => arg === `${r}.url`)) return null
    return searchGet(src, segments, true)
  }

  // verifyToken(t), jwt.verify(t, secret), verify(t, secret): the claims.
  if ((root === 'verifyToken' || root === 'verify') && rootCall) return verifiedFrom(segments)
  if (!rootCall && segments[0]?.prop === 'verify' && segments[1]?.call) return verifiedFrom(segments.slice(2))
  if (rootCall) return null

  if (s.verifiedObjects.has(root)) return verifiedFrom(segments)
  if (s.verifiedValues.has(root)) {
    if (segments.length === 0 || lastProp(segments) === null) return { kind: 'verified', id: s.verifiedValues.get(root)! }
    return { kind: 'verified', id: VERIFIED_ID_PROPS.has(lastProp(segments)!) }
  }

  if (s.requests.has(root)) {
    const first = segments[0]
    if (first?.prop && ['json', 'formData', 'text'].includes(first.prop) && segments[1]?.call) {
      // await request.json().catch(() => ({})): the body as a whole.
      const after = segments.slice(2)
      if (after.every((seg) => seg.call || seg.prop === 'catch' || seg.prop === 'then')) return { kind: 'request-object' }
      return null
    }
    if (first?.prop === 'headers' && segments[1]?.prop === 'get' && segments[2]?.call) {
      const name = stringAt(src, segments[2].call[0], segments[2].call[1])
      return { kind: 'request', key: name ? `header:${name}` : null }
    }
    if (first?.prop === 'cookies' && segments[1]?.prop === 'get' && segments[2]?.call) {
      return { kind: 'request', key: stringAt(src, segments[2].call[0], segments[2].call[1]) }
    }
    if (first?.prop === 'nextUrl') return searchGet(src, segments.slice(1), true)
    return null
  }

  if (s.params.has(root) || s.params.has(`${root}.${segments[0]?.prop}`)) {
    const rest = s.params.has(root) ? segments : segments.slice(1)
    if (rest.length === 0) return { kind: 'request-object' }
    return { kind: 'request', key: lastProp(rest) }
  }
  if (s.urls.has(root)) return searchGet(src, segments, true)
  if (s.searches.has(root)) return searchGet(src, segments, false)
  if (s.requestObjects.has(root)) {
    if (segments.length === 0) return { kind: 'request-object' }
    return { kind: 'request', key: lastProp(segments) }
  }
  if (s.requestValues.has(root)) {
    if (segments.length === 0 || lastProp(segments) === null) return { kind: 'request', key: s.requestValues.get(root)! }
    return { kind: 'request', key: lastProp(segments) }
  }
  return null
}

function verifiedFrom(segments: Segment[]): Kind {
  const prop = lastProp(segments)
  if (prop === null) return segments.some((seg) => seg.call) ? null : { kind: 'verified-object' }
  return { kind: 'verified', id: VERIFIED_ID_PROPS.has(prop) }
}

/** (.searchParams).get("k"): the request value k. */
function searchGet(src: Source, segments: Segment[], throughSearchParams: boolean): Kind {
  let k = 0
  if (throughSearchParams) {
    if (segments[0]?.prop !== 'searchParams') return null
    k = 1
  }
  if (segments[k]?.prop === 'get' && segments[k + 1]?.call) {
    const call = segments[k + 1].call!
    return { kind: 'request', key: stringAt(src, call[0], call[1]) }
  }
  return segments.length === k ? { kind: 'request-object' } : null
}

/** A request's name for the user it means: user_id, x-user-id, ownerId… */
function isIdKey(key: string | null): boolean {
  if (!key) return false
  const header = key.startsWith('header:')
  let k = (header ? key.slice('header:'.length) : key).toLowerCase().replace(/[-_]/g, '')
  if (header && k.startsWith('x')) k = k.slice(1)
  return REQUEST_ID_KEYS.has(k)
}

// ── An operand next to an operator ───────────────────────────────────────────

/** The postfix operand that ends just before `at`, as [from, to), or null. */
function operandBefore(m: string, at: number): [number, number] | null {
  let k = at - 1
  while (k >= 0 && /\s/.test(m[k])) k--
  const end = k + 1
  while (k >= 0) {
    const c = m[k]
    if (c === ')' || c === ']') {
      const open = opening(m, k)
      if (open < 0) return null
      k = open - 1
      continue
    }
    if (/[\w$]/.test(c)) {
      while (k >= 0 && /[\w$]/.test(m[k])) k--
      // `a.b`, `a?.b`, `new X`
      let j = k
      while (j >= 0 && /\s/.test(m[j])) j--
      if (m[j] === '.') {
        k = m[j - 1] === '?' ? j - 2 : j - 1
        while (k >= 0 && /\s/.test(m[k])) k--
        continue
      }
      if (m.slice(Math.max(0, j - 2), j + 1) === 'new') k = j - 3
      break
    }
    if (c === '"' || c === "'" || c === '`') return null
    break
  }
  const start = k + 1
  return start < end ? trim(m, start, end) : null
}

/** The postfix operand that starts at or after `at`, as [from, to), or null. */
function operandAfter(m: string, at: number): [number, number] | null {
  let k = at
  while (k < m.length && /\s/.test(m[k])) k++
  const start = k
  const word = /^(?:await\s+|new\s+)?[A-Za-z_$][\w$]*/.exec(m.slice(k, k + 200))
  if (!word) {
    if (m[k] === '(') {
      const close = closing(m, k)
      return close < 0 ? null : [start, close + 1]
    }
    return null
  }
  k += word[0].length
  for (;;) {
    let j = k
    while (j < m.length && /\s/.test(m[j])) j++
    if (m[j] === '?' && m[j + 1] === '.') j += 2
    else if (m[j] === '.' && m[j + 1] !== '.') j += 1
    else if (m[j] === '(' || m[j] === '[') {
      const close = closing(m, j)
      if (close < 0) return null
      k = close + 1
      continue
    } else break
    while (j < m.length && /\s/.test(m[j])) j++
    if (m[j] === '(' || m[j] === '[') { k = j; continue }
    const p = /^[A-Za-z_$][\w$]*/.exec(m.slice(j, j + 100))
    if (!p) break
    k = j + p[0].length
  }
  return [start, k]
}

// ── Where a value decides something ──────────────────────────────────────────
//
// A user id the request names only matters where it decides something: a row
// it writes, SQL it reads as the service role (asService, where row-level
// security does not apply), a check it passes (`booking.owner_id !== uid`), or
// a session it signs. A public read filtered by it (`?owner=` on a listing)
// decides nothing the table's own policies do not, and is not flagged.

interface Sinks {
  /** Each SQL call: [from, to) of everything passed to it, whether it writes, and whether it runs as the service role. */
  sql: Array<{ from: number; to: number; write: boolean; service: boolean }>
  /** createSession(…): [from, to) of its arguments. */
  sessions: Array<[number, number]>
  /** Whether the code can do more than its caller: it calls asService or createSession anywhere. */
  privileged: boolean
}

const WRITE_SQL = /\b(?:insert\s+into|update\s+[\s\S]*?\bset\b|delete\s+from|merge\s+into)\b/i

function collectSinks(src: Source): Sinks {
  const m = src.masked
  const service: Array<[number, number]> = []
  for (const a of m.matchAll(/\basService\s*\(/g)) {
    const open = a.index! + a[0].length - 1
    const close = closing(m, open)
    if (close > 0) service.push([open, close])
  }
  const asService = (at: number) => service.some(([a, b]) => at > a && at < b)

  const sql: Sinks['sql'] = []
  for (const call of m.matchAll(/\.\s*\$(?:executeRawUnsafe|queryRawUnsafe|executeRaw|queryRaw)\s*([(`])/g)) {
    const open = call.index! + call[0].length - 1
    if (call[1] === '`') {
      const close = m.indexOf('`', open + 1)
      if (close < 0) continue
      sql.push({ from: open, to: close, write: WRITE_SQL.test(src.plain.slice(open + 1, close)), service: asService(open) })
      continue
    }
    const close = closing(m, open)
    if (close < 0) continue
    const first = topLevel(m, open + 1, close, (k) => (m[k] === ',' ? 1 : 0))[0]
    const text = sqlText(src, [open + 1, first ? first[0] : close])
    sql.push({ from: open, to: close, write: text !== null && WRITE_SQL.test(text), service: asService(open) })
  }

  const sessions: Array<[number, number]> = []
  for (const c of m.matchAll(/\bcreateSession\s*\(/g)) {
    const open = c.index! + c[0].length - 1
    const close = closing(m, open)
    if (close > 0) sessions.push([open, close])
  }
  return { sql, sessions, privileged: service.length > 0 || sessions.length > 0 }
}

/** The SQL a call's first argument holds: a literal, or a local declared as one. */
function sqlText(src: Source, [from, to]: [number, number]): string | null {
  const literal = stringAt(src, from, to)
  if (literal !== null) return literal
  const name = src.masked.slice(from, to).trim()
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null
  const decl = new RegExp(`(^|[^\\w$.])(?:const|let|var)\\s+${escapeName(name)}\\s*=\\s*`).exec(src.masked)
  if (!decl) return null
  const at = decl.index + decl[0].length
  return stringAt(src, at, expressionEnd(src.masked, at, true))
}

/** Whether a value read at [from, to) decides something: written, read as the service role, compared, or signed in. */
function decides(src: Source, s: Symbols, sinks: Sinks, [from, to]: [number, number]): boolean {
  if (sinks.sessions.some(([a, b]) => from > a && to <= b)) return true
  if (sinks.sql.some((c) => from > c.from && to <= c.to && (c.write || c.service))) return true
  if (!comparedWithSomething(src, s, [from, to])) return false
  // Rows filtered, mapped or sorted by it in code that has only its caller's
  // access shape what the caller may read already, as a WHERE clause does.
  return sinks.privileged || !inDataCallback(src.masked, from)
}

/** filter, map, flatMap, sort, toSorted, reduce and forEach: methods that shape data. find, some and every decide. */
const DATA_METHOD = /(?:\?\.|\.)\s*(?:filter|map|flatMap|sort|toSorted|reduce|forEach)\s*$/

/** Whether `at` is inside a callback handed to one of DATA_METHOD's methods. */
function inDataCallback(m: string, at: number): boolean {
  let depth = 0
  for (let k = at - 1; k >= 0; k--) {
    const c = m[k]
    if (c === ')' || c === ']' || c === '}') depth++
    else if (c === '(' || c === '[' || c === '{') {
      if (depth > 0) {
        depth--
        continue
      }
      if (c === '(' && DATA_METHOD.test(m.slice(Math.max(0, k - 24), k))) return true
    }
  }
  return false
}

/** A literal starts at `at` (`void 0` is how esbuild writes undefined), or ends just before it. */
const LITERAL_AHEAD = /^\s*(?:void\s+0\b|null\b|undefined\b|true\b|false\b|-?\d|["'`])/
const LITERAL_BEHIND = /(?:\bvoid\s+0|\bnull|\bundefined|\btrue|\bfalse|\d|["'`])\s*$/

/** Whether the operand at [from, to) is compared (===, !==, ==, !=) with anything but a literal. */
function comparedWithSomething(src: Source, s: Symbols, [from, to]: [number, number]): boolean {
  const m = src.masked
  let j = to
  while (j < m.length && /\s/.test(m[j])) j++
  const after = /^[!=]==?/.exec(m.slice(j, j + 3))
  if (after && m[j + after[0].length] !== '>') {
    const at = j + after[0].length
    const other = operandAfter(m, at)
    if (!LITERAL_AHEAD.test(m.slice(at, at + 12)) && other && classify(src, s, other[0], other[1])?.kind !== 'literal') return true
  }
  let k = from - 1
  while (k >= 0 && /\s/.test(m[k])) k--
  const before = /[!=]==?$/.exec(m.slice(Math.max(0, k - 2), k + 1))
  if (before && !/[<>]$/.test(m.slice(0, k + 1 - before[0].length))) {
    const at = k + 1 - before[0].length
    const other = operandBefore(m, at)
    if (!LITERAL_BEHIND.test(m.slice(Math.max(0, at - 12), at)) && other && classify(src, s, other[0], other[1])?.kind !== 'literal') {
      return true
    }
  }
  return false
}

/** Each place `name` is read (not declared, assigned or used as an object key), as its full operand. Spreads count. */
function readsOf(m: string, name: string): Array<[number, number]> {
  const reads: Array<[number, number]> = []
  for (const o of m.matchAll(new RegExp(`(\\.\\.\\.|^|[^\\w$.])(${escapeName(name)})(?![\\w$])`, 'g'))) {
    const at = o.index! + o[1].length
    const lead = m.slice(Math.max(0, at - 8), at)
    if (/(?:^|[^\w$])(?:const|let|var)\s+$/.test(lead)) continue
    const rest = m.slice(at + name.length, at + name.length + 4)
    if (/^\s*(?:=(?![=>])|\|\|=|\?\?=)/.test(rest)) continue
    if (/^\s*:/.test(rest) && /[{,]\s*$/.test(m.slice(Math.max(0, at - 40), at))) continue
    const operand = operandAfter(m, at)
    if (operand) reads.push(operand)
  }
  return reads
}

/** The name `const name = …` or `name = …` gives the expression starting at `start`, or null. */
function assignedTo(m: string, start: number): string | null {
  let k = start - 1
  while (k >= 0 && /\s/.test(m[k])) k--
  if (m[k] !== '=' || '=!<>'.includes(m[k - 1] ?? '')) return null
  k--
  while (k >= 0 && /\s/.test(m[k])) k--
  const id = /[A-Za-z_$][\w$]*$/.exec(m.slice(Math.max(0, k - 80), k + 1))
  if (!id) return null
  const before = m[k - id[0].length]
  return before === '.' ? null : id[0]
}

/** Whether `name` decides something wherever it is read, following `const alias = name` a few steps. */
function nameDecides(src: Source, s: Symbols, sinks: Sinks, name: string, depth = 0): boolean {
  for (const read of readsOf(src.masked, name)) {
    if (decides(src, s, sinks, read)) return true
    if (depth < 3) {
      const alias = assignedTo(src.masked, read[0])
      const end = expressionEnd(src.masked, read[1], true)
      if (alias && alias !== name && src.masked.slice(read[1], end).trim() === '' && nameDecides(src, s, sinks, alias, depth + 1)) {
        return true
      }
    }
  }
  return false
}

// ── A claim of the verified token choosing ───────────────────────────────────

/** A claim's name that holds a flag: isAdmin, is_staff, admin, superuser, staff. */
const FLAG_CLAIM = /^(?:is_?[A-Za-z][\w$]*|admin|superuser|staff)$/i
/** A literal a claim equals only when a token carries it: not null, undefined or an empty string. */
const HELD_LITERAL = /^(?:"[^"]+"|'[^']+'|`[^`$]+`|-?\d[\d_.]*|true|false)$/

/**
 * The branch of a condition that only a request with a token can take, or
 * null: a claim of the verified token compared with a literal that is not
 * null or undefined (`payload.role === "admin"`), a flag claim on its own
 * (`payload?.isAdmin`), or a conjunction holding either. With no token every
 * claim is undefined, so that branch is never the one a request without a
 * token reaches: the token chooses, as isAdminRequest does. 'then' when the
 * branch is taken on true, 'else' on false (`!==`, `!payload.isAdmin`).
 */
function tokenOnlyBranch(src: Source, s: Symbols, [from, to]: [number, number]): 'then' | 'else' | null {
  const m = src.masked
  let [a, b] = unwrap(m, from, to)
  let negated = false
  while (m[a] === '!' && m[a + 1] !== '=') {
    negated = !negated
    ;[a, b] = unwrap(m, a + 1, b)
  }
  const on = (taken: boolean): 'then' | 'else' => (taken !== negated ? 'then' : 'else')

  // c1 && c2 holds only when every part does: one part only a token passes is enough.
  const ands = topLevel(m, a, b, (k) => (m[k] === '&' && m[k + 1] === '&' && m[k + 2] !== '=' ? 2 : 0))
  if (ands.length > 0) {
    if (negated) return null
    let start = a
    for (const [x, y] of [...ands, [b, b] as [number, number]]) {
      if (tokenOnlyBranch(src, s, [start, x]) === 'then') return 'then'
      start = y
    }
    return null
  }
  if (topLevel(m, a, b, isOr(m)).length > 0) return null

  const ops = topLevel(m, a, b, (k) => {
    const op = /^[!=]==?/.exec(m.slice(k, k + 3))
    return op && !'=!<>'.includes(m[k - 1] ?? '') && m[k + op[0].length] !== '>' ? op[0].length : 0
  })
  if (ops.length === 0) {
    const kind = classify(src, s, a, b)
    const prop = /([A-Za-z_$][\w$]*)\s*$/.exec(m.slice(a, b))?.[1] ?? ''
    return kind?.kind === 'verified' && !kind.id && FLAG_CLAIM.test(prop) ? on(true) : null
  }
  if (ops.length !== 1) return null
  const [x, y] = ops[0]
  const left = trim(m, a, x)
  const right = trim(m, y, b)
  const literal =
    classify(src, s, left[0], left[1])?.kind === 'verified' ? right : classify(src, s, right[0], right[1])?.kind === 'verified' ? left : null
  if (!literal || !HELD_LITERAL.test(src.plain.slice(literal[0], literal[1]).trim())) return null
  return on(m[x] === '=')
}

/** The condition of the `if` whose branch holds the assignment at `at` (`if (c) x = …`, `if (c) { … x = … }`), or null. */
function ifConditionAround(m: string, at: number): [number, number] | null {
  // Back past `=` (or ||=, ??=) and the name to what stands before the statement.
  let k = at - 1
  while (k >= 0 && /[\s=|?]/.test(m[k])) k--
  while (k >= 0 && /[\w$]/.test(m[k])) k--
  while (k >= 0 && /\s/.test(m[k])) k--
  if (m[k] !== ')') {
    // Not straight after a condition: the block the statement is in.
    let depth = 0
    for (; k >= 0; k--) {
      const c = m[k]
      if (c === ')' || c === ']' || c === '}') depth++
      else if (c === '(' || c === '[' || c === '{') {
        if (depth === 0) break
        depth--
      }
    }
    if (k < 0 || m[k] !== '{') return null
    k--
    while (k >= 0 && /\s/.test(m[k])) k--
    if (m[k] !== ')') return null
  }
  const open = opening(m, k)
  if (open < 0 || !/(?:^|[^\w$.])if\s*$/.test(m.slice(Math.max(0, open - 8), open))) return null
  return [open + 1, k]
}

/**
 * Whether the value a let or var takes at `at` is the request's only where
 * the token chooses: `if (payload.role === "admin") uid = body.user_id`, or
 * `payload.role === "admin" ? body.user_id : payload.userId`.
 */
function tokenLetsIn(src: Source, s: Symbols, at: number, kind: Kind): boolean {
  const m = src.masked
  if (kind?.kind === 'mixed') {
    const [a, b] = unwrap(m, at, expressionEnd(m, at, true))
    const parts = ternaryParts(m, a, b)
    if (!parts) return false
    const t = isRequest(classify(src, s, parts[1][0], parts[1][1]))
    const f = isRequest(classify(src, s, parts[2][0], parts[2][1]))
    if (t === f) return false
    return tokenOnlyBranch(src, s, parts[0]) === (t ? 'then' : 'else')
  }
  if (!isRequest(kind)) return false
  const condition = ifConditionAround(m, at)
  return condition !== null && tokenOnlyBranch(src, s, condition) === 'then'
}

// ── Each handler on its own ──────────────────────────────────────────────────
//
// A token check, the admin key, a signature or a shared secret tells who is
// calling the handler that has it, not its neighbours. Read as a whole, a
// module whose GET verifies a token and whose POST takes the user from the body
// drew nothing: the GET's check excused the POST. So each exported handler is
// read as a module of its own: its export, and every top-level declaration it
// refers to, as deep as the references go (a helper it calls, a guard a factory
// made, a function it hands on, an object or class whose method it calls).
// Its names, what it writes and what it checks are its own, so one handler's
// `owner_id` or asService never colours another's. Code no handler reaches is
// never run by a request. A module is read whole, as before, when no handler is
// found, when an export names a method this cannot map to code (`export const
// { POST } = handlers`), or when a handler assigns a top-level let or var,
// state every handler shares.

const HANDLER_EXPORT = [
  /(^|[^\w$.])export\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*\(/g,
  /(^|[^\w$.])export\s+(?:const|let|var)\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*=(?![=>])/g,
]
/** `export { create as POST, GET }`: which local each method is. */
const EXPORT_LIST = /(^|[^\w$.])export\s*\{([^}]*)\}/g
const METHOD_NAME = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/
/** A top-level function or class declaration's keyword and name. */
const TOP_FUNCTION_OR_CLASS = /(^|[^\w$.])(?:export\s+)?(async\s+function\s*\*?|function\s*\*?|class)\s+([A-Za-z_$][\w$]*)/g
/** A top-level variable statement: `const a = …, b = …`, `const { a, b: c } = …`, `let [x] = …`. */
const TOP_VARIABLES = /(^|[^\w$.])(?:export\s+)?(const|let|var)\s+(?=[{[A-Za-z_$])/g
/** A name read in code, or spread (`...steps`): not a property (`a.name`). */
const NAME_READ = /(^|\.\.\.|[^\w$.])([A-Za-z_$][\w$]*)/g

/** Bracket depth at each position of the masked code. */
function depths(m: string): Int32Array {
  const out = new Int32Array(m.length + 1)
  let depth = 0
  for (let k = 0; k < m.length; k++) {
    out[k] = depth
    const c = m[k]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
  }
  out[m.length] = depth
  return out
}

/** Where a function declared at `from` ends: past its body, or its expression. */
function declarationEnd(m: string, from: number, paramsOpen: number | null): number {
  if (paramsOpen !== null) {
    const paramsClose = closing(m, paramsOpen)
    if (paramsClose < 0) return m.length
    const body = m.indexOf('{', paramsClose)
    const close = body < 0 ? -1 : closing(m, body)
    return close < 0 ? m.length : close + 1
  }
  return expressionEnd(m, from, false)
}

interface TopLevel {
  /** Each name a top-level statement binds: [from, to) of the whole statement. */
  declared: Map<string, [number, number]>
  /** The names top-level let and var statements bind: state every handler shares. */
  mutable: Set<string>
}

/** The names a variable statement's declarators bind: plain names, and every name in a destructuring pattern. */
function boundNames(m: string, from: number, to: number): string[] {
  const names: string[] = []
  let start = from
  for (const [x, y] of [...topLevel(m, from, to, (k) => (m[k] === ',' ? 1 : 0)), [to, to] as [number, number]]) {
    // The declarator's target: what stands before its own `=` (not `==` or `=>`).
    const eq = topLevel(m, start, x, (k) =>
      m[k] === '=' && m[k + 1] !== '=' && m[k + 1] !== '>' && !'=!<>'.includes(m[k - 1] ?? '') ? 1 : 0,
    )[0]
    const target = m.slice(start, eq ? eq[0] : x)
    // Every name in it but a pattern's keys (`{ a: b }` binds b).
    for (const n of target.matchAll(/[A-Za-z_$][\w$]*/g)) {
      if (!/^\s*:/.test(target.slice(n.index! + n[0].length))) names.push(n[0])
    }
    start = y
  }
  return names
}

function topDeclarations(m: string, depth: Int32Array): TopLevel {
  const declared = new Map<string, [number, number]>()
  const mutable = new Set<string>()
  for (const d of m.matchAll(TOP_FUNCTION_OR_CLASS)) {
    const from = d.index! + d[1].length
    if (depth[from] !== 0 || declared.has(d[3])) continue
    const after = d.index! + d[0].length
    let to: number
    if (/function/.test(d[2])) {
      const open = m.indexOf('(', after)
      to = open < 0 ? m.length : declarationEnd(m, after, open)
    } else {
      const body = m.indexOf('{', after)
      const close = body < 0 ? -1 : closing(m, body)
      to = close < 0 ? m.length : close + 1
    }
    declared.set(d[3], [from, to])
  }
  // `const a = …, b = guard(a)` and `const { requireUser } = makeAuth()`: each name it binds, to the whole statement.
  for (const v of m.matchAll(TOP_VARIABLES)) {
    const from = v.index! + v[1].length
    if (depth[from] !== 0) continue
    const after = v.index! + v[0].length
    const to = expressionEnd(m, after, false)
    for (const name of boundNames(m, after, to)) {
      if (!declared.has(name)) declared.set(name, [from, to])
      if (v[2] !== 'const') mutable.add(name)
    }
  }
  return { declared, mutable }
}

/**
 * The module each handler is, read on its own: its code, and every top-level
 * declaration it refers to, as deep as they go, in the order written. The
 * whole module when no handler is found.
 */
function handlerUnits(src: Source): Source[] {
  const m = src.masked
  const depth = depths(m)
  const { declared, mutable } = topDeclarations(m, depth)
  const handlers: Array<[number, number]> = []
  for (const [i, re] of HANDLER_EXPORT.entries()) {
    for (const h of m.matchAll(re)) {
      const from = h.index! + h[1].length
      if (depth[from] !== 0) continue
      const end = h.index! + h[0].length
      handlers.push([from, i === 0 ? declarationEnd(m, end, end - 1) : declarationEnd(m, end, null)])
    }
  }
  // export { create as POST } and export { POST }: the local declared for each method.
  for (const list of m.matchAll(EXPORT_LIST)) {
    for (const entry of list[2].split(',')) {
      const [local, exported = local] = entry.trim().split(/\s+as\s+/).map((x) => x.trim())
      if (!METHOD_NAME.test(exported)) continue
      const range = declared.get(local)
      // A method exported from something this cannot see as code: read the whole module.
      if (!range) return [src]
      if (!handlers.some(([a, b]) => a === range[0] && b === range[1])) handlers.push(range)
    }
  }
  // export const { POST } = handlers: a method this cannot map to code.
  for (const e of m.matchAll(/(^|[^\w$.])export\s+(?:const|let|var)\s*([{[][^}\]]*[}\]])/g)) {
    if (/\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/.test(e[2])) return [src]
  }
  if (handlers.length === 0) return [src]
  // A handler that assigns a top-level let or var shares that state with every other: read the whole module.
  for (const name of mutable) {
    const assigned = new RegExp(`(^|[^\\w$.])${escapeName(name)}\\s*(?:[-+*/%&|^]?=(?!=)|\\+\\+|--)|(?:\\+\\+|--)\\s*${escapeName(name)}(?![\\w$])`)
    if (handlers.some(([a, b]) => assigned.test(m.slice(a, b)))) return [src]
  }

  return handlers.map((handler) => {
    const reached: Array<[number, number]> = [handler]
    const seen = new Set<string>()
    for (let i = 0; i < reached.length; i++) {
      const [a, b] = reached[i]
      for (const n of m.slice(a, b).matchAll(NAME_READ)) {
        const range = declared.get(n[2])
        if (!range || seen.has(n[2]) || (range[0] >= a && range[1] <= b)) continue
        seen.add(n[2])
        reached.push(range)
      }
    }
    reached.sort((x, y) => x[0] - y[0])
    // Each piece ends its own statement: a const's range stops before its `;`, and
    // without one its value would run on into the next piece.
    return {
      masked: reached.map(([a, b]) => m.slice(a, b)).join(';\n'),
      plain: reached.map(([a, b]) => src.plain.slice(a, b)).join(';\n'),
    }
  })
}

// ── Rule 1: a verified identity that falls back to the request's ───────────

/** A handler that refuses everyone but the admin: the admin names the user. */
const ADMIN_ONLY = /\bif\s*\(\s*!\s*isAdminRequest\s*\(/

/** The evidence line of the first identity fallback that decides something, or null. */
function identityFallback(src: Source, s: Symbols, sinks: Sinks): string | null {
  const m = src.masked
  if (ADMIN_ONLY.test(m)) return null

  // The same line choosing with isAdminRequest is the admin naming the user;
  // a request value checked against the verified id cannot be someone else's.
  const excused = (at: number, requestSide: [number, number]) =>
    /\bisAdminRequest\s*\(/.test(lineAt(src, at)) || s.comparedWithVerified.has(compact(m, requestSide))
  // Assigned to a name: wherever that name is read. Otherwise where it stands.
  const carried = (start: number, end: number) => {
    const name = assignedTo(m, start)
    return name ? nameDecides(src, s, sinks, name) : decides(src, s, sinks, [start, end])
  }

  // a || b and a ?? b
  for (const [x, y] of allOrs(m)) {
    const left = operandBefore(m, x)
    const right = operandAfter(m, y)
    if (!left || !right) continue
    const l = classify(src, s, left[0], left[1])
    const r = classify(src, s, right[0], right[1])
    const requestSide = isVerifiedId(l) && isRequest(r) ? right : isVerifiedId(r) && isRequest(l) ? left : null
    if (!requestSide) continue
    const [start, end] = chainBounds(m, left, right)
    if (!inValuePosition(m, start, end) || excused(x, requestSide)) continue
    if (carried(start, end)) return lineAt(src, x)
  }

  // const uid = payload ? payload.sub : body.user_id
  for (const d of m.matchAll(/(^|[^\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(?![=>])/g)) {
    const from = d.index! + d[0].length
    const [a, b] = unwrap(m, from, expressionEnd(m, from, true))
    const parts = ternaryParts(m, a, b)
    if (!parts || /\bisAdminRequest\s*\(/.test(m.slice(parts[0][0], parts[0][1]))) continue
    const t = classify(src, s, parts[1][0], parts[1][1])
    const f = classify(src, s, parts[2][0], parts[2][1])
    const requestSide = isVerifiedId(t) && isRequest(f) ? parts[2] : isVerifiedId(f) && isRequest(t) ? parts[1] : null
    if (!requestSide || excused(from, requestSide)) continue
    // `payload.role === "admin" ? body.user_id : payload.userId`: the token chooses.
    if (tokenOnlyBranch(src, s, parts[0]) === (requestSide === parts[1] ? 'then' : 'else')) continue
    if (nameDecides(src, s, sinks, d[2])) return lineAt(src, from)
  }

  // let uid = body.user_id; if (payload) uid = payload.sub
  // A handler that consults the admin key anywhere chooses with it.
  if (/\bisAdminRequest\s*\(/.test(m)) return null
  for (const [name, held] of s.reassignable) {
    let verified = false
    let request = false
    for (const { kind, at } of held) {
      // `if (payload.role === "admin") uid = body.user_id`: the token chooses.
      if (tokenLetsIn(src, s, at, kind)) continue
      verified ||= isVerifiedId(kind)
      request ||= isRequest(kind)
      if (((verified && request) || kind?.kind === 'mixed') && nameDecides(src, s, sinks, name)) return lineAt(src, at)
    }
  }
  return null
}

/** Every `||` and `??` in the code (not `||=` / `??=`), as [at, after). */
function allOrs(m: string): Array<[number, number]> {
  const hits: Array<[number, number]> = []
  for (let k = 0; k < m.length - 1; k++) {
    const len = isOr(m)(k)
    if (len > 0) {
      hits.push([k, k + len])
      k += len - 1
    }
  }
  return hits
}

/**
 * A name as a regular expression matches it literally. A JavaScript
 * identifier can hold `$`, which a pattern reads as an anchor; every other
 * metacharacter, the backslash included, is escaped too, so the pattern means
 * the name and nothing else whatever it is given.
 */
function escapeName(name: string): string {
  return name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
}

/** The whole `a || b ?? c` chain holding the pair [left … right]. */
function chainBounds(m: string, left: [number, number], right: [number, number]): [number, number] {
  let start = left[0]
  for (;;) {
    let k = start - 1
    while (k >= 0 && /\s/.test(m[k])) k--
    if (k >= 1 && ((m[k] === '|' && m[k - 1] === '|') || (m[k] === '?' && m[k - 1] === '?'))) {
      const prev = operandBefore(m, k - 1)
      if (!prev) break
      start = prev[0]
      continue
    }
    break
  }
  let end = right[1]
  for (;;) {
    let k = end
    while (k < m.length && /\s/.test(m[k])) k++
    if ((m[k] === '|' && m[k + 1] === '|' && m[k + 2] !== '=') || (m[k] === '?' && m[k + 1] === '?' && m[k + 2] !== '=')) {
      const next = operandAfter(m, k + 2)
      if (!next) break
      end = next[1]
      continue
    }
    break
  }
  return [start, end]
}

/**
 * Whether the chain at [start, end) is a value code uses (assigned, returned,
 * passed, put in an object), not a condition: `if (a || b)` chooses no one.
 */
function inValuePosition(m: string, start: number, end: number): boolean {
  let k = start - 1
  while (k >= 0 && /\s/.test(m[k])) k--
  const before = m[k]
  let j = end
  while (j < m.length && /\s/.test(m[j])) j++
  const after = m[j]
  if (after !== undefined && !';,)]}:'.includes(after)) return false

  if (before === '=') return !'=!<>'.includes(m[k - 1] ?? '')
  if (before === '>' && m[k - 1] === '=') return true // arrow body
  if (before === ',' || before === ':' || before === '[' || before === '?') return true
  if (before === '(') {
    let w = k - 1
    while (w >= 0 && /\s/.test(m[w])) w--
    const word = /[\w$]+$/.exec(m.slice(Math.max(0, w - 20), w + 1))?.[0]
    if (word && ['if', 'while', 'for', 'switch'].includes(word)) return false
    return m[w] !== '!' && m[w] !== '&' && m[w] !== '|'
  }
  return /\breturn$/.test(m.slice(Math.max(0, k - 5), k + 1))
}

// ── Rule 2: a user the request names, deciding something, with no token checked ─

/** Code that knows its caller another way than a token: the admin key, a signature, a shared secret, a sign-in. */
function knowsCallerOtherwise(src: Source): boolean {
  const m = src.masked
  if (/\bisAdminRequest\s*\(/.test(m)) return true
  if (/\bcreateSession\s*\(/.test(m)) return true
  if (/\b(?:createHmac|timingSafeEqual|constructEvent|constructEventAsync)\s*\(/.test(m)) return true
  if (/\b(?:compare|compareSync)\s*\(/.test(m) && /\bbcrypt/.test(m)) return true
  if (/(?:[!=]==?)\s*process\s*\.\s*env\b|\bprocess\s*\.\s*env\s*(?:\.\s*[\w$]+|\[[^\]]*\])\s*[!=]==?/.test(m)) return true
  return /headers\s*\.\s*get\s*\(\s*["'](?:stripe-signature|x-webhook-signature|x-signature|x-hub-signature(?:-256)?|svix-signature|webhook-signature)["']/i.test(
    src.plain,
  )
}

const CHECKS_TOKEN = /\bverifyToken\s*\(|\.\s*verify\s*\(|(^|[^\w$.])verify\s*\(/

/** The evidence line of the first place a request's user id decides something in code that checks no token, or null. */
function unverifiedIdentityUse(src: Source, s: Symbols, sinks: Sinks): string | null {
  const m = src.masked
  if (CHECKS_TOKEN.test(m)) return null
  if (knowsCallerOtherwise(src)) return null

  for (const o of m.matchAll(/(^|[^\w$.])([A-Za-z_$][\w$]*)/g)) {
    const at = o.index! + o[1].length
    const rest = m.slice(at + o[2].length, at + o[2].length + 4)
    if (/^\s*:/.test(rest) && /[{,]\s*$/.test(m.slice(Math.max(0, at - 40), at))) continue // an object key
    const operand = operandAfter(m, at)
    if (!operand) continue
    const k = classify(src, s, operand[0], operand[1])
    if (k?.kind !== 'request' || !isIdKey(k.key)) continue
    if (decides(src, s, sinks, operand)) return lineAt(src, operand[0])
    // Passed on in an array or object: `const values = [user_id, item_id]` … `...values`.
    for (const [name, [a, b]] of s.literals) {
      if (operand[0] > a && operand[1] < b && nameDecides(src, s, sinks, name)) return lineAt(src, operand[0])
    }
  }
  return null
}

// ── Rule 3: the error's own text, returned ──────────────────────────────────

/** The evidence line of the first catch block that returns its error's text, or null. */
function rawErrorReturned(src: Source): string | null {
  const m = src.masked
  for (const c of m.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{/g)) {
    const name = escapeName(c[1])
    const open = c.index! + c[0].length - 1
    const close = closing(m, open)
    if (close < 0) continue
    const leaks = new RegExp(`\\b${name}\\s*(?:\\?\\.|\\.)\\s*message\\b|\\bString\\s*\\(\\s*${name}\\s*\\)|\\$\\{\\s*${name}\\s*\\}`)
    for (const r of m.slice(open, close).matchAll(/\breturn\b/g)) {
      const at = open + r.index!
      const end = expressionEnd(m, at + 'return'.length, false)
      if (leaks.test(m.slice(at, end))) return lineAt(src, at)
    }
  }
  return null
}
