/**
 * THE PARITY GATE: A PROJECT WHOSE SECURITY ITS OWN MIGRATIONS MANAGE, END TO END
 * ===============================================================================
 * The release gate for closed sign-up and the admin users API, email codes,
 * end-user sessions and their claims in SQL, the RPC endpoint, exact storage
 * names, checksums and storage_objects, and security managed by a project's own
 * migrations. It is run against staging before promotion, and against a
 * disposable production project after it. It drives one probe project the way
 * the app built on it does: its migrations over the project's read-write
 * database connection, the app through the SDK with a publishable key and
 * signed-in users, its server with a service-role key. It asserts outcomes:
 * which rows each user sees, which caller is refused, which of two racing calls
 * wins, the bytes that come back.
 *
 *   BACKENLY_PARITY_SERVICE_KEY=svc_live_... BACKENLY_PARITY_PUBLIC_KEY=proj_live_... \
 *   BACKENLY_PARITY_DATABASE_URL='postgresql://...' \
 *   npx tsx scripts/qualify-parity.ts --api https://staging.backenly.com --project <id> \
 *     [--bucket parity] [--code-email <an inbox you read>] [--report parity.json] \
 *     [--connect staging.backenly.com=<ALB DNS>] [--skip-link-expiry]
 *
 * Grants and policies kept through a release's SQL install and through a
 * restore are checked by a snapshot taken before and compared after, with the
 * database URL alone:
 *
 *   npx tsx scripts/qualify-parity.ts --snapshot before.json
 *   ... the release's SQL install, or a restore ...
 *   npx tsx scripts/qualify-parity.ts --compare before.json
 *
 * The keys and the database URL come from the ENVIRONMENT ONLY, never an
 * argument, and are never printed. The probe project is prepared once in the
 * console:
 *   - Settings, Security: "Security managed by your migrations" (RPC is then on)
 *   - Auth: "Allow new sign-ups" off, email codes on with a working sender
 *   - Storage: a private bucket (--bucket, `parity` by default)
 *   - Database, Direct access: a read-write login, whose URL is
 *     BACKENLY_PARITY_DATABASE_URL
 *   - a service-role key and a publishable key
 *
 * What it checks, in order:
 *   preflight  the read-write login lands in the project's schema; RPC answers
 *   fixtures   over the read-write login, as a migration: a notes table whose
 *              insert policy requires the caller's own id and a live session,
 *              a slots table only a definer function touches, an invoker
 *              function, a definer with a fixed search_path and EXECUTE revoked
 *              from PUBLIC, and a function that fails after two writes
 *   ddl        a table created afterwards gets no grant, policy or default from
 *              Backenly, and every other table's grants and policies stay as
 *              they were
 *   admin      the admin users API takes only a service-role key, never from a
 *              browser; it creates accounts that sign in, never returns a
 *              password, finds one by address
 *   signup     sign-up is refused with one answer for an account and a
 *              stranger, and creates nothing
 *   sessions   each sign-in is a session named in its token; a refresh keeps
 *              it; one device signs another out; scope others keeps this one;
 *              blocking ends them all and unblocking brings none back
 *   claims     a function sees the caller's id and session and that it is live;
 *              a write is admitted from a live session and refused from a
 *              signed-out one; each user sees only their own rows
 *   rpc        exactly one of two users racing for one locked row wins, the
 *              other gets the function's P0001; a failure after two writes
 *              leaves neither; an anonymous call to a function whose EXECUTE is
 *              revoked from PUBLIC is refused; Backenly's helpers are not
 *              callable
 *   codes      a code request answers the same for a stranger, sending nothing;
 *              a wrong code is INVALID_CODE; with --code-email, a code is sent
 *              to that inbox for the manual sign-in check
 *   storage    an exact name is refused once taken (409), bytes that do not
 *              match their SHA-256 are refused (400), exactly one of two signed
 *              uploads racing for one name gets it and its bytes come back,
 *              storage_objects has the row and its checksum before the upload
 *              answers, a definer function of the project locks and changes it,
 *              a server signs many links and a publishable key may not, and a
 *              60-second link works now and not after 61 seconds
 *   cleanup    the accounts, files, tables and functions the run made
 *
 * Exit code: 0 when every check passed, 1 when any failed or was skipped, 2
 * when the arguments were refused.
 */

import { randomBytes, createHash } from 'crypto'
import { readFileSync, writeFileSync } from 'fs'
import { Client as PgClient } from 'pg'
import { BackenlyClient, BackenlyError } from '@/packages/sdk/src/index'
import { connectingFetch, describeError } from './qualify-region'

// ── Arguments ────────────────────────────────────────────────────────────────

export interface ParityArgs {
  mode: 'run' | 'snapshot' | 'compare'
  api: string
  project: string
  bucket: string
  connect: Record<string, string>
  report: string | null
  codeEmail: string | null
  skipLinkExpiry: boolean
  /** --snapshot's output file, or --compare's input file. */
  file: string | null
  serviceKey: string
  publicKey: string
  databaseUrl: string
}

export function parseArgs(argv: string[], env: Record<string, string | undefined>): ParityArgs {
  const flags = new Map<string, string | true>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`)
    const name = a.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(name, next)
      i++
    } else flags.set(name, true)
  }
  for (const secret of ['key', 'password', 'database-url', 'service-key', 'public-key']) {
    if (flags.has(secret)) throw new Error(`--${secret}: keys and the database URL come from the environment only`)
  }
  const known = new Set(['api', 'project', 'bucket', 'connect', 'report', 'code-email', 'skip-link-expiry', 'snapshot', 'compare'])
  for (const name of flags.keys()) if (!known.has(name)) throw new Error(`unknown flag --${name}`)
  const str = (name: string): string | null => {
    const v = flags.get(name)
    if (v === undefined) return null
    if (v === true) throw new Error(`--${name} needs a value`)
    return v
  }

  const databaseUrl = env.BACKENLY_PARITY_DATABASE_URL ?? ''
  if (!databaseUrl) throw new Error('BACKENLY_PARITY_DATABASE_URL is not set: the read-write login of the probe project')
  const snapshot = str('snapshot')
  const compare = str('compare')
  if (snapshot && compare) throw new Error('--snapshot and --compare are separate runs')
  const mode: ParityArgs['mode'] = snapshot ? 'snapshot' : compare ? 'compare' : 'run'

  const connect: Record<string, string> = {}
  const connectArg = str('connect')
  if (connectArg) {
    for (const pair of connectArg.split(',')) {
      const [host, target] = pair.split('=')
      if (!host || !target) throw new Error(`--connect takes host=target pairs, not ${pair}`)
      connect[host.trim().toLowerCase()] = target.trim()
    }
  }

  const api = str('api') ?? ''
  const project = str('project') ?? ''
  const serviceKey = env.BACKENLY_PARITY_SERVICE_KEY ?? ''
  const publicKey = env.BACKENLY_PARITY_PUBLIC_KEY ?? ''
  if (mode === 'run') {
    if (!api) throw new Error('--api is required: the host the project is served at')
    if (!/^https?:\/\//.test(api)) throw new Error('--api must be an http(s) URL')
    if (!project) throw new Error('--project is required')
    if (!serviceKey) throw new Error('BACKENLY_PARITY_SERVICE_KEY is not set: a service-role key of the probe project')
    if (!publicKey) throw new Error('BACKENLY_PARITY_PUBLIC_KEY is not set: a publishable key of the probe project')
  }
  const bucket = str('bucket') ?? 'parity'
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(bucket)) throw new Error(`--bucket ${bucket} is not a bucket name`)
  const codeEmail = str('code-email')
  if (codeEmail !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(codeEmail)) throw new Error('--code-email is not an address')

  return {
    mode,
    api: api.replace(/\/+$/, ''),
    project,
    bucket,
    connect,
    report: str('report'),
    codeEmail,
    skipLinkExpiry: flags.has('skip-link-expiry'),
    file: snapshot ?? compare,
    serviceKey,
    publicKey,
    databaseUrl,
  }
}

// ── Security snapshot: what a release or a restore must leave as it was ─────

export interface SecuritySnapshot {
  schema: string
  takenAt: string
  schemaAcl: string[]
  relations: Array<{ name: string; kind: string; owner: string; rls: boolean; force: boolean; acl: string[] }>
  columnAcls: Array<{ table: string; column: string; acl: string[] }>
  policies: Array<{ table: string; name: string; permissive: string; roles: string[]; cmd: string; qual: string | null; withCheck: string | null }>
  functions: Array<{ signature: string; owner: string; definer: boolean; acl: string[]; config: string[] }>
  defaults: Array<{ table: string; column: string; default: string }>
}

/**
 * An ACL item without its grantor: `authenticated=r/rdsadmin` and
 * `authenticated=r/bkn_own_x` grant the same thing, and on RDS every grant the
 * master makes is recorded as rdsadmin's, so a restore that grants again
 * changes the grantor and nothing else.
 */
export function normalizeAcl(acl: string[] | null | undefined): string[] {
  return [...(acl ?? [])].map((item) => item.replace(/\/[^/]*$/, '')).sort()
}

/** Backenly's own objects, which a release may change: its helpers, its tables, its policies. */
export function isBackenlysOwn(name: string): boolean {
  return /^backenly_/i.test(name) || name.startsWith('_') || name === 'users'
}

export async function takeSnapshot(db: PgClient): Promise<SecuritySnapshot> {
  const [{ schema }] = (await db.query<{ schema: string }>('SELECT current_schema() AS schema')).rows
  const one = async <T>(sql: string) => (await db.query(sql, [schema])).rows as T[]
  const [ns] = await one<{ acl: string[] | null }>(`SELECT nspacl::text[] AS acl FROM pg_namespace WHERE nspname = $1`)
  const relations = await one<any>(
    `SELECT c.relname AS name, c.relkind::text AS kind, pg_get_userbyid(c.relowner) AS owner,
            c.relrowsecurity AS rls, c.relforcerowsecurity AS force, c.relacl::text[] AS acl
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      ORDER BY c.relname`,
  )
  const columnAcls = await one<any>(
    `SELECT c.relname AS "table", a.attname AS "column", a.attacl::text[] AS acl
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
      ORDER BY 1, 2`,
  )
  const policies = await one<any>(
    `SELECT tablename AS "table", policyname AS name, permissive, roles::text[] AS roles, cmd, qual, with_check AS "withCheck"
       FROM pg_policies WHERE schemaname = $1 ORDER BY 1, 2`,
  )
  const functions = await one<any>(
    `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature,
            pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proacl::text[] AS acl, p.proconfig AS config
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 ORDER BY 1`,
  )
  const defaults = await one<any>(
    `SELECT table_name AS "table", column_name AS "column", column_default AS "default"
       FROM information_schema.columns WHERE table_schema = $1 AND column_default IS NOT NULL ORDER BY 1, 2`,
  )
  return {
    schema,
    takenAt: new Date().toISOString(),
    schemaAcl: normalizeAcl(ns?.acl),
    relations: relations.map((r) => ({ ...r, acl: normalizeAcl(r.acl) })),
    columnAcls: columnAcls.map((c) => ({ ...c, acl: normalizeAcl(c.acl) })),
    policies: policies.map((p) => ({ ...p, roles: [...(p.roles ?? [])].sort() })),
    functions: functions.map((f) => ({ ...f, acl: normalizeAcl(f.acl), config: [...(f.config ?? [])].sort() })),
    defaults,
  }
}

export interface SnapshotDiff {
  /** Differences in the project's own objects: each one fails the comparison. */
  own: string[]
  /** Differences in Backenly's own objects, which a release may make: reported, not failed. */
  backenly: string[]
}

/**
 * What changed between two snapshots, object by object. `only`, when given,
 * limits the comparison to the objects it accepts (a run compares the tables
 * that existed before its own DDL).
 */
export function diffSnapshots(before: SecuritySnapshot, after: SecuritySnapshot, only?: (name: string) => boolean): SnapshotDiff {
  const out: SnapshotDiff = { own: [], backenly: [] }
  const note = (owner: string, line: string) => (isBackenlysOwn(owner) ? out.backenly : out.own).push(line)
  const keep = (name: string) => (only ? only(name) : true)
  if (before.schema !== after.schema) out.own.push(`schema: ${before.schema} became ${after.schema}`)
  if (JSON.stringify(before.schemaAcl) !== JSON.stringify(after.schemaAcl)) {
    out.own.push(`schema grants: ${before.schemaAcl.join(' ')} became ${after.schemaAcl.join(' ')}`)
  }
  const compare = <T>(label: string, a: T[], b: T[], key: (x: T) => string, owner: (x: T) => string) => {
    const left = new Map(a.filter((x) => keep(owner(x))).map((x) => [key(x), x]))
    const right = new Map(b.filter((x) => keep(owner(x))).map((x) => [key(x), x]))
    for (const [k, x] of left) {
      const y = right.get(k)
      if (!y) note(owner(x), `${label} ${k}: gone`)
      else if (JSON.stringify(x) !== JSON.stringify(y)) note(owner(x), `${label} ${k}: ${JSON.stringify(x)} became ${JSON.stringify(y)}`)
    }
    for (const [k, y] of right) if (!left.has(k)) note(owner(y), `${label} ${k}: new ${JSON.stringify(y)}`)
  }
  compare('relation', before.relations, after.relations, (r) => r.name, (r) => r.name)
  compare('column grant', before.columnAcls, after.columnAcls, (c) => `${c.table}.${c.column}`, (c) => c.table)
  compare('policy', before.policies, after.policies, (p) => `${p.table}.${p.name}`, (p) => (isBackenlysOwn(p.name) ? p.name : p.table))
  compare('function', before.functions, after.functions, (f) => f.signature, (f) => f.signature)
  compare('default', before.defaults, after.defaults, (d) => `${d.table}.${d.column}`, (d) => d.table)
  return out
}

// ── The run ──────────────────────────────────────────────────────────────────

interface Result {
  phase: string
  check: string
  status: 'pass' | 'fail' | 'skip'
  detail: string
  ms: number
}

/** What no run of this gate checks, said in the report rather than passed. */
const NOT_RUN = [
  'adoption: Backenly recording a table made over the read-write login, installing nothing (the customer-managed-security-app suite in CI); compare a --snapshot taken before against the project after it is recorded',
  'delivery and rendering of a code email on an iPhone: manual, with --code-email',
  'OAuth sign-in to an account the team created: needs a provider app for the probe project',
]

/** The payload of a JWT, read without verifying it: the gate checks what the token names, the API checks its signature. */
export function tokenClaims(token: string): Record<string, any> {
  const part = token.split('.')[1]
  if (!part) throw new Error('not a JWT')
  return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
}

const sha256Base64 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('base64')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function qualifyParity(args: ParityArgs, log: (line: string) => void = console.log): Promise<{ ok: boolean; results: Result[] }> {
  const results: Result[] = []
  const manual: string[] = []
  const run = randomBytes(3).toString('hex')
  const prefix = `parity_${run}`
  const startedAt = new Date().toISOString()
  const originalFetch = globalThis.fetch
  if (Object.keys(args.connect).length) globalThis.fetch = connectingFetch(args.connect)

  const failed = new Set<string>()
  async function check(phase: string, name: string, needs: string[], body: () => Promise<string>): Promise<boolean> {
    const missing = needs.filter((n) => failed.has(n))
    if (missing.length) {
      results.push({ phase, check: name, status: 'skip', detail: `needs ${missing.join(', ')}`, ms: 0 })
      log(`  skip  ${phase}/${name}: needs ${missing.join(', ')}`)
      failed.add(name)
      return false
    }
    const started = Date.now()
    try {
      const detail = await body()
      results.push({ phase, check: name, status: 'pass', detail, ms: Date.now() - started })
      log(`  ok    ${phase}/${name}: ${detail}`)
      return true
    } catch (err) {
      const detail = describeError(err)
      results.push({ phase, check: name, status: 'fail', detail, ms: Date.now() - started })
      log(`  FAIL  ${phase}/${name}: ${detail}`)
      failed.add(name)
      return false
    }
  }
  const must = (cond: unknown, message: string) => {
    if (!cond) throw new Error(message)
  }
  /** The error a call ends on, or a failure when it did not end on one. */
  const refusal = async (call: () => Promise<unknown>, what: string): Promise<BackenlyError> => {
    try {
      await call()
    } catch (err) {
      if (err instanceof BackenlyError) return err
      throw err
    }
    throw new Error(`${what} was not refused`)
  }

  const v1 = (path: string) => `${args.api}/api/v1/${args.project}${path}`
  const v2 = (path: string) => `${args.api}/api/v2/${args.project}${path}`
  const raw = async (method: string, url: string, opts: { key?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) }
    if (opts.key) headers['x-api-key'] = opts.key
    if (opts.token) headers['X-User-Token'] = opts.token
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await fetch(url, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
    const text = await res.text()
    let body: any = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { raw: text.slice(0, 200) }
    }
    return { status: res.status, body }
  }
  const sdk = (key: string) => new BackenlyClient({ projectId: args.project, apiKey: key, apiUrl: args.api })
  const server = sdk(args.serviceKey)

  const PASSWORD = `Parity-${randomBytes(6).toString('hex')}-9x`
  const address = (label: string) => `${prefix.replace(/_/g, '-')}-${label}@example.test`
  type Member = { id: string; email: string }
  const members: Record<string, Member> = {}
  const madeUserIds: string[] = []
  const madeFileIds: string[] = []
  /** A signed-in device: a client of its own holding its own session. */
  const device = async (m: Member): Promise<BackenlyClient> => {
    const c = sdk(args.publicKey)
    await c.auth.signIn({ email: m.email, password: PASSWORD })
    must(c.getUserToken(), `signing ${m.email} in left no token`)
    return c
  }

  let db: PgClient | null = null
  let schema = ''
  let ownerRole = ''
  let tablesBefore: SecuritySnapshot | null = null
  let link: { url: string; at: number } | null = null
  const table = (name: string) => `"${prefix}_${name}"`

  log(`Parity gate ${run}: project ${args.project} at ${args.api}`)
  try {
    // ── preflight ────────────────────────────────────────────────────────────
    await check('preflight', 'database', [], async () => {
      db = new PgClient({ connectionString: args.databaseUrl, application_name: 'qualify-parity' })
      await db.connect()
      const [row] = (await db.query<{ schema: string; who: string }>('SELECT current_schema() AS schema, current_user AS who')).rows
      schema = row.schema
      ownerRole = row.who
      must(schema === `workspace_${args.project}`, `the read-write login lands in ${schema}, not workspace_${args.project}: is it this project's?`)
      return `${row.who} in ${schema}`
    })
    await check('preflight', 'rpc-on', [], async () => {
      const r = await raw('POST', v1(`/rpc/${prefix}_nothing_here`), { key: args.serviceKey, body: {} })
      must(r.body?.code !== 'RPC_DISABLED', 'RPC is off: is the project\'s security managed by its migrations?')
      must(r.status === 404 || r.status === 400, `an unknown function answered ${r.status}`)
      return `an unknown function answers ${r.status} ${r.body?.code ?? ''}`.trim()
    })

    // ── fixtures, as a migration over the read-write login ───────────────────
    await check('fixtures', 'migration', ['database'], async () => {
      tablesBefore = await takeSnapshot(db!)
      const statements = [
        `CREATE TABLE ${table('notes')} (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner text NOT NULL, body text NOT NULL)`,
        `ALTER TABLE ${table('notes')} ENABLE ROW LEVEL SECURITY`,
        `CREATE POLICY notes_read ON ${table('notes')} FOR SELECT TO authenticated USING (owner = backenly_jwt_claim('sub'))`,
        `CREATE POLICY notes_write ON ${table('notes')} FOR INSERT TO authenticated
           WITH CHECK (owner = backenly_jwt_claim('sub') AND backenly_session_is_live())`,
        `GRANT SELECT, INSERT ON ${table('notes')} TO authenticated`,
        `CREATE TABLE ${table('slots')} (id int PRIMARY KEY, taken_by text)`,
        `ALTER TABLE ${table('slots')} ENABLE ROW LEVEL SECURITY`,
        `INSERT INTO ${table('slots')} (id) VALUES (1), (2)`,
        `CREATE FUNCTION ${table('whoami')}() RETURNS json LANGUAGE sql STABLE SECURITY INVOKER AS $$
           SELECT json_build_object('sub', backenly_jwt_claim('sub'), 'session', backenly_jwt_claim('session_id'), 'live', backenly_session_is_live())
         $$`,
        `REVOKE EXECUTE ON FUNCTION ${table('whoami')}() FROM PUBLIC`,
        `GRANT EXECUTE ON FUNCTION ${table('whoami')}() TO authenticated`,
        `CREATE FUNCTION ${table('my_notes')}() RETURNS SETOF ${table('notes')} LANGUAGE sql STABLE SECURITY INVOKER AS $$
           SELECT * FROM ${table('notes')} ORDER BY id
         $$`,
        `GRANT EXECUTE ON FUNCTION ${table('my_notes')}() TO authenticated`,
        `CREATE FUNCTION ${table('claim')}(p_slot int) RETURNS int LANGUAGE plpgsql SECURITY DEFINER
           SET search_path = pg_catalog, "${schema}" AS $$
           DECLARE holder text;
           BEGIN
             IF backenly_jwt_claim('sub') IS NULL THEN RAISE EXCEPTION 'sign in first' USING ERRCODE = '42501'; END IF;
             SELECT taken_by INTO holder FROM "${prefix}_slots" WHERE id = p_slot FOR UPDATE;
             PERFORM pg_sleep(0.3);
             IF holder IS NOT NULL THEN RAISE EXCEPTION 'slot taken' USING ERRCODE = 'P0001'; END IF;
             UPDATE "${prefix}_slots" SET taken_by = backenly_jwt_claim('sub') WHERE id = p_slot;
             RETURN p_slot;
           END $$`,
        `REVOKE EXECUTE ON FUNCTION ${table('claim')}(int) FROM PUBLIC`,
        `GRANT EXECUTE ON FUNCTION ${table('claim')}(int) TO authenticated`,
        `CREATE FUNCTION ${table('add_two_then_fail')}() RETURNS void LANGUAGE plpgsql SECURITY INVOKER
           SET search_path = pg_catalog, "${schema}" AS $$
           BEGIN
             INSERT INTO "${prefix}_notes" (owner, body) VALUES (backenly_jwt_claim('sub'), 'half 1');
             INSERT INTO "${prefix}_notes" (owner, body) VALUES (backenly_jwt_claim('sub'), 'half 2');
             RAISE EXCEPTION 'quota reached' USING ERRCODE = 'P0001';
           END $$`,
        `GRANT EXECUTE ON FUNCTION ${table('add_two_then_fail')}() TO authenticated`,
        `CREATE FUNCTION ${table('publish_object')}(p_id uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
           SET search_path = pg_catalog, "${schema}" AS $$
           DECLARE found_path text;
           BEGIN
             SELECT path INTO found_path FROM storage_objects WHERE id = p_id AND deleted_at IS NULL FOR UPDATE;
             IF found_path IS NULL THEN RAISE EXCEPTION 'no such object' USING ERRCODE = 'P0002'; END IF;
             UPDATE storage_objects SET metadata = metadata || '{"published": true}'::jsonb WHERE id = p_id;
             RETURN found_path || ' as ' || current_user;
           END $$`,
        `REVOKE EXECUTE ON FUNCTION ${table('publish_object')}(uuid) FROM PUBLIC`,
      ]
      await db!.query('BEGIN')
      try {
        for (const s of statements) await db!.query(s)
        await db!.query('COMMIT')
      } catch (err) {
        await db!.query('ROLLBACK').catch(() => {})
        throw err
      }
      // PostgREST serves what was created once it reloads; Backenly asks it to.
      const deadline = Date.now() + 60_000
      for (;;) {
        const r = await raw('POST', v1(`/rpc/${prefix}_whoami`), { key: args.publicKey, body: {} })
        if (r.body?.code !== 'PGRST202' && r.status !== 404) break
        if (Date.now() > deadline) throw new Error('PostgREST did not serve the new functions within 60 s')
        await sleep(2_000)
      }
      return `${statements.length} statements as ${ownerRole}`
    })

    // ── ddl: what Backenly does to a table created afterwards ────────────────
    await check('ddl', 'grants-kept', ['migration'], async () => {
      const before = await takeSnapshot(db!)
      await db!.query(`CREATE TABLE ${table('later')} (id int PRIMARY KEY, label text)`)
      await sleep(2_000)
      const after = await takeSnapshot(db!)
      const diff = diffSnapshots(before, after, (name) => !name.startsWith(`${prefix}_later`))
      must(diff.own.length === 0, `creating a table changed others: ${diff.own.join('; ')}`)
      const later = after.relations.find((r) => r.name === `${prefix}_later`)
      must(later, 'the new table is not there')
      const apiGrants = later!.acl.filter((a) => /^(anon|authenticated|service_role)=/.test(a))
      must(apiGrants.length === 0, `Backenly granted the new table: ${apiGrants.join(' ')}`)
      must(!after.policies.some((p) => p.table === `${prefix}_later`), 'Backenly added a policy to the new table')
      must(!after.defaults.some((d) => d.table === `${prefix}_later`), 'Backenly added a column default to the new table')
      return `no grant, policy or default on the new table; ${before.relations.length} relations unchanged`
    })

    // ── admin users API ──────────────────────────────────────────────────────
    await check('admin', 'service-role-only', [], async () => {
      const none = await raw('GET', v1('/auth/admin/users'))
      must(none.status === 401, `no key answered ${none.status}`)
      const pub = await raw('GET', v1('/auth/admin/users'), { key: args.publicKey })
      must(pub.status === 403 && pub.body?.error?.code === 'SERVICE_ROLE_REQUIRED', `a publishable key answered ${pub.status} ${JSON.stringify(pub.body?.error)}`)
      const browser = await raw('GET', v1('/auth/admin/users'), {
        key: args.serviceKey,
        headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'empty', origin: 'https://parity.example.test' },
      })
      must(browser.status === 403 && browser.body?.data === undefined, `a service-role key from a browser answered ${browser.status}`)
      return 'no key 401; publishable 403 SERVICE_ROLE_REQUIRED; service-role from a browser 403'
    })
    await check('admin', 'create-users', [], async () => {
      for (const label of ['alice', 'bob', 'carol']) {
        const made = await server.auth.admin.createUser({ email: address(label), password: PASSWORD, role: 'user', emailVerified: true })
        must(!('password' in (made as any)) && !('password_hash' in (made as any)), 'the created account came back with its password')
        members[label] = { id: String(made.id), email: address(label) }
        madeUserIds.push(String(made.id))
      }
      const found = await server.auth.admin.listUsers({ email: members.alice.email })
      must(found.users.length === 1 && String(found.users[0].id) === members.alice.id, 'listing by address did not find exactly the account')
      must(String((await server.auth.admin.getUser(members.bob.id)).id) === members.bob.id, 'getUser did not return the account')
      return 'three accounts created, none returned a password; found by address and by id'
    })

    // ── closed sign-up ───────────────────────────────────────────────────────
    await check('signup', 'closed', ['create-users'], async () => {
      const stranger = address('stranger')
      const forStranger = await raw('POST', v1('/auth/signup'), { key: args.publicKey, body: { email: stranger, password: PASSWORD } })
      const forMember = await raw('POST', v1('/auth/signup'), { key: args.publicKey, body: { email: members.alice.email, password: PASSWORD } })
      must(forStranger.status === 403 && forStranger.body?.error?.code === 'SIGNUP_CLOSED', `a stranger's sign-up answered ${forStranger.status} ${JSON.stringify(forStranger.body)}`)
      must(JSON.stringify(forMember) === JSON.stringify(forStranger), 'sign-up answered an account differently from a stranger')
      const left = await server.auth.admin.listUsers({ email: stranger })
      must(left.users.length === 0, 'the refused sign-up created an account')
      return '403 SIGNUP_CLOSED, the same for an account and a stranger; nothing created'
    })

    // ── sessions ─────────────────────────────────────────────────────────────
    let aliceA: BackenlyClient | null = null
    let aliceB: BackenlyClient | null = null
    await check('sessions', 'named-in-token', ['create-users'], async () => {
      aliceA = await device(members.alice)
      aliceB = await device(members.alice)
      const a = tokenClaims(aliceA.getUserToken()!)
      const b = tokenClaims(aliceB.getUserToken()!)
      must(a.sub === members.alice.id, 'the token does not name the user')
      must(/^[0-9a-f-]{36}$/.test(String(a.session_id)) && a.session_id !== b.session_id, 'two sign-ins did not make two sessions')
      const listed = await aliceA.auth.listSessions()
      must(listed.length >= 2, `listed ${listed.length} sessions`)
      must(listed.filter((s) => s.current).length === 1, 'not exactly one session is marked current')
      return `two sign-ins, two sessions, ${listed.length} listed, this one marked`
    })
    await check('sessions', 'refresh-keeps-session', ['named-in-token'], async () => {
      const before = tokenClaims(aliceA!.getUserToken()!).session_id
      await aliceA!.auth.refreshToken()
      const after = tokenClaims(aliceA!.getUserToken()!).session_id
      must(after === before, `the refresh moved the session from ${before} to ${after}`)
      return 'same session after a refresh'
    })
    // claims, while alice's second device is still signed in
    await check('claims', 'whoami', ['named-in-token', 'migration'], async () => {
      const me = await aliceA!.rpc<{ sub: string; session: string; live: boolean }>(`${prefix}_whoami`)
      must(me.sub === members.alice.id, `the function saw ${me.sub}`)
      must(me.session === tokenClaims(aliceA!.getUserToken()!).session_id, 'the function saw another session')
      must(me.live === true, 'the function saw the session as not live')
      return 'the function sees the caller, their session, live'
    })
    await check('claims', 'own-rows', ['named-in-token', 'migration'], async () => {
      const bob = await device(members.bob)
      for (const [c, m, body] of [[aliceA!, members.alice, 'from alice'], [bob, members.bob, 'from bob']] as const) {
        const r = await c.rawRequest(`/api/v2/${args.project}/${prefix}_notes`, {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ owner: m.id, body }),
        })
        must(r.ok, `${m.email}'s own insert answered ${r.status}: ${(await r.text()).slice(0, 200)}`)
      }
      const forged = await bob.rawRequest(`/api/v2/${args.project}/${prefix}_notes`, {
        method: 'POST',
        body: JSON.stringify({ owner: members.alice.id, body: 'as alice' }),
      })
      must(!forged.ok, `bob wrote a row as alice: ${forged.status}`)
      const mine = await aliceA!.rpc<Array<{ body: string }>>(`${prefix}_my_notes`)
      must(JSON.stringify(mine.map((n) => n.body)) === JSON.stringify(['from alice']), `alice saw ${JSON.stringify(mine)}`)
      const listed = await raw('GET', v2(`/${prefix}_notes?select=body`), { key: args.publicKey, token: bob.getUserToken()! })
      must(listed.status === 200 && JSON.stringify(listed.body) === JSON.stringify([{ body: 'from bob' }]), `bob's read answered ${listed.status} ${JSON.stringify(listed.body)}`)
      return 'each user writes and sees only their own rows; a row written as another is refused'
    })
    await check('sessions', 'revoke-one', ['named-in-token'], async () => {
      const victim = tokenClaims(aliceB!.getUserToken()!).session_id
      const tokenB = aliceB!.getUserToken()!
      await aliceA!.auth.revokeSession(victim)
      const meB = await raw('GET', v1('/auth/me'), { key: args.publicKey, token: tokenB })
      must(meB.status === 401, `the signed-out device still answered ${meB.status}`)
      const write = await raw('POST', v2(`/${prefix}_notes`), { key: args.publicKey, token: tokenB, body: { owner: members.alice.id, body: 'after sign-out' } })
      must(write.status >= 400, `a write from the signed-out device answered ${write.status}`)
      const [{ n }] = (await db!.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table('notes')} WHERE body = 'after sign-out'`)).rows
      must(n === 0, 'the signed-out device wrote a row')
      const meA = await raw('GET', v1('/auth/me'), { key: args.publicKey, token: aliceA!.getUserToken()! })
      must(meA.status === 200, `the other device answered ${meA.status}`)
      return `the signed-out device is refused (${write.status} on a write, nothing written); the other still works`
    })
    await check('sessions', 'scope-others', ['named-in-token'], async () => {
      const aliceC = await device(members.alice)
      const tokenC = aliceC.getUserToken()!
      await aliceA!.auth.logout({ scope: 'others' })
      must((await raw('GET', v1('/auth/me'), { key: args.publicKey, token: tokenC })).status === 401, 'another device survived scope others')
      must((await raw('GET', v1('/auth/me'), { key: args.publicKey, token: aliceA!.getUserToken()! })).status === 200, 'this device was signed out by scope others')
      return 'every other device signed out, this one kept'
    })
    await check('sessions', 'block', ['create-users'], async () => {
      const carol = await device(members.carol)
      const token = carol.getUserToken()!
      await server.auth.admin.updateUser(members.carol.id, { blocked: true })
      must((await raw('GET', v1('/auth/me'), { key: args.publicKey, token })).status === 401, 'a blocked user is still signed in')
      must((await server.auth.admin.listSessions(members.carol.id)).length === 0, 'a blocked user still has sessions')
      await server.auth.admin.updateUser(members.carol.id, { blocked: false })
      must((await raw('GET', v1('/auth/me'), { key: args.publicKey, token })).status === 401, 'unblocking brought a session back')
      return 'blocking ended every session; unblocking brought none back'
    })

    // ── rpc ──────────────────────────────────────────────────────────────────
    await check('rpc', 'one-winner', ['named-in-token', 'migration'], async () => {
      const bob = await device(members.bob)
      const outcomes = await Promise.allSettled([aliceA!.rpc<number>(`${prefix}_claim`, { p_slot: 1 }), bob.rpc<number>(`${prefix}_claim`, { p_slot: 1 })])
      const won = outcomes.filter((o) => o.status === 'fulfilled') as PromiseFulfilledResult<number>[]
      const lost = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[]
      must(won.length === 1 && lost.length === 1, `${won.length} won, ${lost.length} lost`)
      const err = lost[0].reason
      must(err instanceof BackenlyError && err.code === 'P0001', `the loser got ${describeError(err)}`)
      const [{ taken_by }] = (await db!.query<{ taken_by: string }>(`SELECT taken_by FROM ${table('slots')} WHERE id = 1`)).rows
      must([members.alice.id, members.bob.id].includes(taken_by), `the slot is held by ${taken_by}`)
      return `one winner; the other got P0001 (${err.message})`
    })
    await check('rpc', 'no-partial-write', ['named-in-token', 'migration'], async () => {
      const err = await refusal(() => aliceA!.rpc(`${prefix}_add_two_then_fail`), 'the failing function')
      must(err.code === 'P0001', `it ended on ${err.code}`)
      const [{ n }] = (await db!.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table('notes')} WHERE body LIKE 'half %'`)).rows
      must(n === 0, `${n} of its writes were left`)
      return 'P0001, and neither write was left'
    })
    await check('rpc', 'execute-revoked', ['migration'], async () => {
      const anon = sdk(args.publicKey)
      const err = await refusal(() => anon.rpc(`${prefix}_whoami`), 'an anonymous call')
      must(err.code === '42501' || err.status === 401 || err.status === 403, `an anonymous call ended on ${err.code} ${err.status}`)
      return `an anonymous call is refused (${err.status} ${err.code})`
    })
    await check('rpc', 'helpers-refused', [], async () => {
      const r = await raw('POST', v1('/rpc/backenly_jwt_claim'), { key: args.serviceKey, body: { name: 'sub' } })
      must(r.status >= 400 && r.status < 500, `calling Backenly's helper answered ${r.status}`)
      return `Backenly's helper is not callable (${r.status} ${r.body?.code ?? r.body?.error?.code ?? ''})`.trim()
    })

    // ── email codes ──────────────────────────────────────────────────────────
    await check('codes', 'neutral', [], async () => {
      const app = sdk(args.publicKey)
      const stranger = address('code-stranger')
      const asked = await app.auth.requestEmailCode({ email: stranger })
      must(typeof asked.message === 'string', 'the request did not answer with a message')
      const err = await refusal(() => app.auth.verifyEmailCode({ email: stranger, code: '000000' }), 'a wrong code')
      must(err.code === 'INVALID_CODE' && err.status === 400, `a wrong code ended on ${err.status} ${err.code}`)
      return 'a stranger gets the same answer and no mail; a wrong code is 400 INVALID_CODE'
    })
    if (args.codeEmail) {
      await check('codes', 'sent-for-manual-check', [], async () => {
        const existing = await server.auth.admin.listUsers({ email: args.codeEmail! })
        if (existing.users.length === 0) {
          const made = await server.auth.admin.createUser({ email: args.codeEmail!, role: 'user', emailVerified: true })
          madeUserIds.push(String(made.id))
        }
        await sdk(args.publicKey).auth.requestEmailCode({ email: args.codeEmail! })
        manual.push('A code was sent to the --code-email inbox: open it on an iPhone, check the six digits and the sender (SPF, DKIM, DMARC pass), and sign in with it in the app.')
        return 'a code was requested for the manual check'
      })
    }

    // ── storage ──────────────────────────────────────────────────────────────
    const file = (text: string) => new Blob([text], { type: 'text/plain' })
    await check('storage', 'exact-name', [], async () => {
      const name = `${prefix}/exact.txt`
      const first = await server.storage.upload(file('first'), name, { bucket: args.bucket, exact: true })
      madeFileIds.push(first.id)
      const err = await refusal(() => server.storage.upload(file('second'), name, { bucket: args.bucket, exact: true }), 'a second exact upload')
      must(err.status === 409, `the second upload ended on ${err.status} ${err.code}`)
      return `the second upload to a taken name is 409 ${err.code}`
    })
    let checked: { id: string; sum: string } | null = null
    await check('storage', 'checksum', [], async () => {
      const bytes = `checked ${run}`
      const ok = await server.storage.upload(file(bytes), `${prefix}/sum.txt`, { bucket: args.bucket, exact: true, checksumSha256: sha256Base64(bytes) })
      madeFileIds.push(ok.id)
      checked = { id: ok.id, sum: sha256Base64(bytes) }
      const err = await refusal(
        () => server.storage.upload(file('other bytes'), `${prefix}/bad.txt`, { bucket: args.bucket, exact: true, checksumSha256: sha256Base64(bytes) }),
        'bytes that do not match their checksum',
      )
      must(err.status === 400, `mismatched bytes ended on ${err.status} ${err.code}`)
      return `matching bytes stored; mismatched bytes 400 ${err.code}`
    })
    await check('storage', 'storage-objects', ['checksum', 'database'], async () => {
      const [row] = (await db!.query<{ path: string; checksum_sha256: string | null }>(`SELECT path, checksum_sha256 FROM storage_objects WHERE id = $1::uuid`, [checked!.id])).rows
      must(row, 'storage_objects has no row for the upload')
      must(row.checksum_sha256 === checked!.sum, `storage_objects has checksum ${row.checksum_sha256}`)
      const [published] = (await db!.query<{ p: string }>(`SELECT ${table('publish_object')}($1::uuid) AS p`, [checked!.id])).rows
      must(/ as /.test(published.p), `the definer returned ${published.p}`)
      const [meta] = (await db!.query<{ metadata: any }>(`SELECT metadata FROM storage_objects WHERE id = $1::uuid`, [checked!.id])).rows
      must(meta?.metadata?.published === true, 'the definer function did not change the row')
      return `row and checksum there; locked and changed by a definer running ${published.p.split(' as ')[1]}`
    })
    await check('storage', 'signed-upload-race', [], async () => {
      const bytes = `raced ${run}`
      // application/octet-stream: signed uploads take media types and this
      // one, and refuse text/plain, so with text/plain the race could never
      // run and the check could never pass. The bytes go up as the same type.
      const type = 'application/octet-stream'
      const opts = { bucket: args.bucket, path: `${prefix}/race`, filename: 'one.bin', contentType: type, contentLength: Buffer.byteLength(bytes), exact: true }
      const outcomes = await Promise.allSettled([server.storage.createSignedUploadUrl(opts), server.storage.createSignedUploadUrl(opts)])
      const won = outcomes.filter((o) => o.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof server.storage.createSignedUploadUrl>>>[]
      const lost = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[]
      must(won.length === 1 && lost.length === 1, `${won.length} links made, ${lost.length} refused`)
      must(lost[0].reason instanceof BackenlyError && lost[0].reason.status === 409, `the second signer got ${describeError(lost[0].reason)}`)
      const stored = await server.storage.uploadToSignedUrl(won[0].value, new Blob([bytes], { type }))
      madeFileIds.push(stored.id)
      const [signed] = await server.storage.createSignedUrls({ fileIds: [stored.id] }, 60)
      must('signedUrl' in signed, `the stored file could not be signed: ${JSON.stringify(signed)}`)
      const got = await fetch(new URL((signed as any).signedUrl, args.api).toString())
      must(got.status === 200 && (await got.text()) === bytes, `the stored bytes did not come back (${got.status})`)
      return 'one signer got the name, the other 409; its bytes came back'
    })
    await check('storage', 'batch-sign', ['exact-name'], async () => {
      const links = await server.storage.createSignedUrls({ bucket: args.bucket, paths: [`${prefix}/exact.txt`, `${prefix}/missing.txt`] }, 60)
      must(links.length === 2 && 'signedUrl' in links[0] && 'error' in links[1], `signed ${JSON.stringify(links)}`)
      const pub = await raw('POST', v1('/storage/sign'), { key: args.publicKey, body: { fileIds: [madeFileIds[0]] } })
      must(pub.status === 403, `a publishable key's batch answered ${pub.status}`)
      return 'a server signs by name and says which it could not find; a publishable key 403'
    })
    await check('storage', 'link-signed', ['exact-name'], async () => {
      const signed = await server.storage.createSignedUrl(madeFileIds[0], 60)
      const url = new URL(signed.signedUrl, args.api).toString()
      must((await fetch(url)).status === 200, 'a fresh 60-second link did not work')
      link = { url, at: Date.now() }
      return 'a 60-second link works now'
    })

    // The link's expiry, after everything else has had its time.
    if (args.skipLinkExpiry) {
      results.push({ phase: 'storage', check: 'link-expires', status: 'skip', detail: '--skip-link-expiry', ms: 0 })
      log('  skip  storage/link-expires: --skip-link-expiry')
    } else {
      await check('storage', 'link-expires', ['link-signed'], async () => {
        const wait = link!.at + 61_000 - Date.now()
        if (wait > 0) await sleep(wait)
        const status = (await fetch(link!.url)).status
        must(status !== 200, 'the 60-second link still works after 61 s')
        return `refused after 61 s (${status})`
      })
    }
  } finally {
    // ── cleanup ──────────────────────────────────────────────────────────────
    const leftovers: string[] = []
    for (const id of madeFileIds) await server.storage.delete(id).catch((e) => leftovers.push(`file ${id}: ${describeError(e)}`))
    for (const id of madeUserIds) await server.auth.admin.deleteUser(id).catch((e) => leftovers.push(`user ${id}: ${describeError(e)}`))
    if (db) {
      const conn: PgClient = db
      for (const fn of ['whoami()', 'my_notes()', 'claim(int)', 'add_two_then_fail()', 'publish_object(uuid)']) {
        await conn.query(`DROP FUNCTION IF EXISTS "${prefix}_${fn.replace('(', '"(')}`).catch((e) => leftovers.push(`function ${fn}: ${describeError(e)}`))
      }
      for (const t of ['notes', 'slots', 'later']) {
        await conn.query(`DROP TABLE IF EXISTS ${table(t)}`).catch((e) => leftovers.push(`table ${t}: ${describeError(e)}`))
      }
      if (tablesBefore) {
        const after = await takeSnapshot(conn).catch(() => null)
        const diff = after ? diffSnapshots(tablesBefore, after, (name) => !name.startsWith(prefix)) : null
        if (diff?.own.length) leftovers.push(`the project's own objects differ from before the run: ${diff.own.join('; ')}`)
      }
      await conn.end().catch(() => {})
    }
    results.push({
      phase: 'cleanup',
      check: 'cleanup',
      status: leftovers.length ? 'fail' : 'pass',
      detail: leftovers.length ? leftovers.join('; ') : 'the run left nothing behind',
      ms: 0,
    })
    log(`  ${leftovers.length ? 'FAIL' : 'ok  '}  cleanup/cleanup: ${leftovers.length ? leftovers.join('; ') : 'the run left nothing behind'}`)
    globalThis.fetch = originalFetch
  }

  const ok = results.every((r) => r.status === 'pass')
  const counts = { pass: 0, fail: 0, skip: 0 }
  for (const r of results) counts[r.status]++
  log(`\n${ok ? 'PARITY PASS' : 'PARITY FAIL'}: ${counts.pass} passed, ${counts.fail} failed, ${counts.skip} skipped`)
  for (const m of manual) log(`MANUAL: ${m}`)
  for (const n of NOT_RUN) log(`not run: ${n}`)
  if (args.report) {
    writeFileSync(
      args.report,
      JSON.stringify({ ok, run, project: args.project, api: args.api, startedAt, finishedAt: new Date().toISOString(), counts, results, manual, notRun: NOT_RUN }, null, 2) + '\n',
      { mode: 0o600 },
    )
    log(`Report: ${args.report}`)
  }
  return { ok, results }
}

// ── Snapshot and compare ─────────────────────────────────────────────────────

async function snapshotOrCompare(args: ParityArgs, log: (line: string) => void = console.log): Promise<boolean> {
  const db = new PgClient({ connectionString: args.databaseUrl, application_name: 'qualify-parity' })
  await db.connect()
  try {
    const now = await takeSnapshot(db)
    if (args.mode === 'snapshot') {
      writeFileSync(args.file!, JSON.stringify(now, null, 2) + '\n', { mode: 0o600 })
      log(`Snapshot of ${now.schema}: ${now.relations.length} relations, ${now.policies.length} policies, ${now.functions.length} functions -> ${args.file}`)
      return true
    }
    const before = JSON.parse(readFileSync(args.file!, 'utf8')) as SecuritySnapshot
    const diff = diffSnapshots(before, now)
    for (const line of diff.backenly) log(`  note  Backenly's own: ${line}`)
    for (const line of diff.own) log(`  FAIL  ${line}`)
    log(diff.own.length ? `COMPARE FAIL: ${diff.own.length} of the project's own grants, policies or owners changed` : `COMPARE PASS: the project's own grants, policies and owners are as they were at ${before.takenAt}`)
    return diff.own.length === 0
  } finally {
    await db.end().catch(() => {})
  }
}

async function main(): Promise<void> {
  let args: ParityArgs
  try {
    args = parseArgs(process.argv.slice(2), process.env)
  } catch (err) {
    console.error(`refusing: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 2
    return
  }
  if (args.mode !== 'run') {
    process.exitCode = (await snapshotOrCompare(args)) ? 0 : 1
    return
  }
  const { ok } = await qualifyParity(args)
  process.exitCode = ok ? 0 : 1
}

if (require.main === module) main()
