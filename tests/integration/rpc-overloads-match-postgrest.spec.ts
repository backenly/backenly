/**
 * WHICH OF A NAME'S FUNCTIONS A CALL MEANS, AS POSTGREST DECIDES IT
 * ==================================================================
 *
 * A call is sent on only when its caller may run the function PostgREST will
 * run (lib/postgrest/rpc.ts rpcPermission), so the gateway has to choose among
 * several functions of one name exactly as PostgREST does. Wrong one way it
 * lets through a function the caller was refused; wrong the other way it
 * refuses a call that is allowed.
 *
 * Here a real PostgREST, the binary services/pgrst-host pins, is asked: every
 * function raises its own name, so the answer says which one ran. The same
 * call goes through argumentsGiven and rpcMatches, and the two must agree: one
 * match is the function that ran, none is PostgREST's "no such function", and
 * several its "could not choose". Where this will not guess, it says so, and
 * the gateway sends nothing.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { Client } from 'pg'
import { argumentsGiven, rpcCandidates, rpcMatches, rpcPermission, type RpcCandidate } from '@/lib/postgrest/rpc'

const ADMIN_URL = process.env.TEST_DATABASE_URL || ''
const BINARY = process.env.PGRST_HOST_BINARY || 'postgrest'
const hex = randomBytes(4).toString('hex')
const SCHEMA = `rpc_choice_${hex}`
const ROLE = `rpc_choice_role_${hex}`

/** Each function by its arguments: it raises what it is called with here, so a reply names it. */
const FUNCTIONS: Array<[name: string, args: string]> = [
  ['plain', ''],
  ['plain', 'a int'],
  ['plain', 'a int, b int DEFAULT 1'],
  ['lookup', 'slug text'],
  ['lookup', 'id int, full_row boolean DEFAULT false'],
  ['lookup', 'id int, slug text, OUT label text'],
  ['posts', ''],
  ['posts', 'author text'],
  ['whole', 'json'],
  ['whole', 'a int'],
  ['wholeb', 'jsonb'],
  ['wholeb', ''],
  ['letter', 'text'],
  ['letter', 'a int'],
  ['unnamed', 'int'],
  ['unnamed', 'a text'],
  ['unnamed', 'int, int'],
  ['many', 'VARIADIC v int[]'],
  ['many', 'a int'],
  ['reserved', '"order" int'],
  ['reserved', ''],
  ['dashed', '"a-b" int'],
  ['dashed', ''],
  ['outfirst', 'OUT a int, b int'],
  ['outfirst', ''],
  ['optional', 'a int DEFAULT 1, b int DEFAULT 2'],
  ['optional', 'c int'],
]
const signature = (name: string, args: string) => `${name}(${args})`
const COLUMNS = ['a', 'b', 'c', 'v', 'id', 'slug', 'full_row', 'author', 'label', 'x', 'a-b', 'a b', 'é']

let admin: Client
let server: ChildProcess
let base = ''
const candidates = new Map<string, Array<RpcCandidate & { is: string }>>()

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo
      probe.close(() => resolve(port))
    })
  })

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  if (!ADMIN_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
  admin = new Client({ connectionString: ADMIN_URL })
  await admin.connect()
  await admin.query(`CREATE ROLE ${ROLE} NOLOGIN`)
  await admin.query(`CREATE SCHEMA ${SCHEMA}`)
  await admin.query(`GRANT USAGE ON SCHEMA ${SCHEMA} TO ${ROLE}`)
  // What they return: rows with every column a filter below names, so a filter is a good request.
  await admin.query(`CREATE TABLE ${SCHEMA}.rows_of (${COLUMNS.map((c) => `"${c}" text`).join(', ')})`)
  for (const [name, args] of FUNCTIONS) {
    const returns = args.includes('OUT ') ? '' : `RETURNS SETOF ${SCHEMA}.rows_of`
    await admin.query(
      `CREATE FUNCTION ${SCHEMA}.${name}(${args}) ${returns} LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION USING MESSAGE = 'ran ${signature(name, args)}'; END $f$`,
    )
  }
  // The candidates as the gateway reads them, with the function each one is.
  const db = { $queryRawUnsafe: async (sql: string, ...params: unknown[]) => (await admin.query(sql, params)).rows } as any
  for (const name of new Set(FUNCTIONS.map(([n]) => n))) {
    const { rows } = await admin.query(
      `SELECT p.oid, p.prosrc FROM pg_proc p WHERE p.pronamespace = '${SCHEMA}'::regnamespace AND p.proname = $1`,
      [name],
    )
    const all: Array<RpcCandidate & { is: string }> = []
    for (const row of rows) {
      // One at a time, so each candidate is known by the function it came from.
      await admin.query(`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ${SCHEMA} FROM PUBLIC, ${ROLE}`)
      const identity = (await admin.query(`SELECT $1::oid::regprocedure::text AS f`, [row.oid])).rows[0].f
      await admin.query(`GRANT EXECUTE ON FUNCTION ${identity} TO ${ROLE}`)
      const [mine] = (await rpcCandidates(db, SCHEMA, name, ROLE)).filter((c) => c.allowed)
      if (mine) all.push({ ...mine, is: /ran ([^']*)'/.exec(row.prosrc)![1] })
    }
    candidates.set(name, all)
  }
  await admin.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${SCHEMA} TO ${ROLE}`)

  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  server = spawn(BINARY, [], {
    env: {
      ...process.env,
      PGRST_DB_URI: ADMIN_URL,
      PGRST_DB_SCHEMAS: SCHEMA,
      PGRST_DB_ANON_ROLE: ROLE,
      PGRST_SERVER_HOST: '127.0.0.1',
      PGRST_SERVER_PORT: String(port),
      PGRST_DB_POOL: '2',
      PGRST_LOG_LEVEL: 'crit',
    },
    stdio: 'ignore',
  })
  const failed = new Promise<never>((_, reject) => server.once('error', (err) => reject(new Error(`could not start ${BINARY}: ${err.message}`))))
  const ready = (async () => {
    for (let i = 0; i < 150; i += 1) {
      const r = await fetch(`${base}/rpc/posts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null)
      if (r && (await r.text()).includes('ran posts()')) return
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    throw new Error('PostgREST did not become ready')
  })()
  await Promise.race([ready, failed])
}, 120_000)

afterAll(async () => {
  server?.kill('SIGTERM')
  await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {})
  await admin?.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {})
  await admin?.end().catch(() => {})
}, 60_000)

interface Call {
  fn: string
  method: 'GET' | 'POST'
  /** As a caller writes it; it is read and written again by the gateway before it goes on, and so it is here. */
  query?: string
  body?: unknown
}

/** What PostgREST did: the function that ran, or why none did. */
async function postgrestRan(call: Call): Promise<string> {
  const query = new URLSearchParams(call.query ?? '').toString()
  const r = await fetch(`${base}/rpc/${call.fn}${query ? `?${query}` : ''}`, {
    method: call.method,
    ...(call.method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(call.body && typeof call.body === 'object' ? call.body : {}) } : {}),
  })
  const reply = (await r.json()) as { code?: string; message?: string } | null
  // An empty array for a body calls the function it chose no times at all.
  if (!reply?.code && Array.isArray(call.body) && call.body.length === 0) return 'refused: nothing to call it with'
  if (!reply?.code) throw new Error(`${JSON.stringify(call)} answered ${r.status} ${JSON.stringify(reply)}`)
  if (reply.code === 'P0001') return String(reply.message).replace(/^ran /, '')
  if (reply.code === 'PGRST202') return 'none'
  if (reply.code === 'PGRST203') return 'several'
  // The request itself is refused, before a function is chosen, or the chosen
  // one's arguments do not read as its types. Nothing ran.
  return `refused ${reply.code}`
}

/** What the gateway says it will do, in the same words; null where it will not say. */
function predicted(call: Call): string | null {
  const given = argumentsGiven(call.method, new URLSearchParams(call.query ?? ''), call.body)
  if (!given) return null
  const meant = rpcMatches(candidates.get(call.fn) ?? [], given, call.method === 'POST') as Array<RpcCandidate & { is: string }>
  return meant.length === 0 ? 'none' : meant.length === 1 ? meant[0].is : 'several'
}

describe('the function a call means', () => {
  it('is the one PostgREST runs, by a POST', async () => {
    const ran = async (call: Omit<Call, 'method'>, expected: string) => {
      expect({ call, ran: await postgrestRan({ ...call, method: 'POST' }) }).toEqual({ call, ran: expected })
      expect({ call, says: predicted({ ...call, method: 'POST' }) }).toEqual({ call, says: expected })
    }
    await ran({ fn: 'lookup', body: { slug: 'a' } }, 'lookup(slug text)')
    await ran({ fn: 'lookup', body: { id: 1 } }, 'lookup(id int, full_row boolean DEFAULT false)')
    await ran({ fn: 'lookup', body: { id: 1, slug: 'a' } }, 'lookup(id int, slug text, OUT label text)')
    await ran({ fn: 'lookup', body: { nothing: 1 } }, 'none')
    // `columns` says which of the body's keys are arguments.
    await ran({ fn: 'lookup', query: 'columns=id', body: { slug: 'a', id: 1 } }, 'lookup(id int, full_row boolean DEFAULT false)')
    await ran({ fn: 'lookup', query: 'columns=slug', body: { slug: 'a', id: 1 } }, 'lookup(slug text)')
    // An array is called with its first element.
    await ran({ fn: 'lookup', body: [{ slug: 'a' }] }, 'lookup(slug text)')
    await ran({ fn: 'lookup', body: [{ id: 1 }] }, 'lookup(id int, full_row boolean DEFAULT false)')
    await ran({ fn: 'plain', body: {} }, 'plain()')
    await ran({ fn: 'plain', body: { a: 1 } }, 'several')
    await ran({ fn: 'plain', body: { a: 1, b: 2 } }, 'plain(a int, b int DEFAULT 1)')
    // One unnamed json or jsonb argument takes the body, only where the keys are no other function's arguments.
    await ran({ fn: 'whole', body: { a: 1 } }, 'whole(a int)')
    await ran({ fn: 'whole', body: { x: 1 } }, 'whole(json)')
    await ran({ fn: 'wholeb', body: { x: 1 } }, 'wholeb(jsonb)')
    await ran({ fn: 'wholeb', body: {} }, 'wholeb()')
    await ran({ fn: 'letter', body: { x: 1 } }, 'none')
    await ran({ fn: 'unnamed', body: { a: 1 } }, 'unnamed(a text)')
    await ran({ fn: 'many', body: { v: [1, 2] } }, 'many(VARIADIC v int[])')
    await ran({ fn: 'reserved', body: { order: 1 } }, 'reserved("order" int)')
    await ran({ fn: 'optional', body: { b: 1 } }, 'optional(a int DEFAULT 1, b int DEFAULT 2)')
  })

  it('is the one PostgREST runs, by a GET: an operator makes a filter, not an argument', async () => {
    const ran = async (fn: string, query: string, expected: string) => {
      expect({ fn, query, ran: await postgrestRan({ fn, query, method: 'GET' }) }).toEqual({ fn, query, ran: expected })
      expect({ fn, query, says: predicted({ fn, query, method: 'GET' }) }).toEqual({ fn, query, says: expected })
    }
    await ran('posts', 'author=7', 'posts(author text)')
    await ran('posts', 'author=', 'posts(author text)')
    await ran('posts', 'author=equal', 'posts(author text)')
    await ran('posts', 'author=eq(x).7', 'posts(author text)')
    for (const filter of ['eq.7', 'not.eq.7', 'in.(1,2)', 'is.null', 'gte(any).{1,2}', 'fts(english).x', 'isdistinct.7', 'neq.7', 'imatch.x']) {
      await ran('posts', `author=${filter}`, 'posts()')
    }
    await ran('posts', 'select=*&limit=5&order=id', 'posts()')
    await ran('reserved', 'order=id', 'reserved()')
    await ran('whole', 'x=1', 'none')
    await ran('dashed', 'a-b=1', 'dashed("a-b" int)')
    await ran('lookup', 'id=1&slug=a', 'lookup(id int, slug text, OUT label text)')
  })

  it('agrees with PostgREST over a thousand calls nobody chose', async () => {
    // Seeded, so a failure here fails again.
    let seed = 20261217
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    const one = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]
    const names = [...new Set(FUNCTIONS.map(([n]) => n))]
    const keys = ['a', 'b', 'c', 'v', 'id', 'slug', 'full_row', 'author', 'label', 'order', 'limit', 'select', 'a-b', 'x', 'and', 'b.a', 'a.order', '"a"', 'a->b', 'a)', ' a', 'a b', 'é', '']
    const values = ['1', '', 'x', 'eq.1', 'eq', 'not.1', 'not.eq.1', 'in.(1)', 'in.1', 'is.null', 'is.x', 'lt.1', 'ltx.1', 'eq(any).{1}', 'eq(some).1', 'fts.x', 'fts(a).x', 'fts(a-b).x', 'fts(é).x', 'cs.{1}', 'nxr.1', 'like.x', 'isdistinct.1', 'Eq.1', '1.eq']
    const columns = ['a', 'a,b', 'id', 'slug', 'slug,id', ' a , b', '"a"', '', 'a,', 'a.b', 'v']
    const bodyKeys = keys.filter((k) => k !== '')
    const wrong: string[] = []
    let sure = 0
    let compared = 0
    for (let i = 0; i < 1000; i += 1) {
      const fn = one(names)
      let call: Call
      if (next() < 0.5) {
        const query = new URLSearchParams()
        for (let n = Math.floor(next() * 4); n > 0; n -= 1) query.append(one(keys), one(values))
        call = { fn, method: 'GET', query: query.toString() }
      } else {
        const body: Record<string, unknown> = {}
        for (let n = Math.floor(next() * 4); n > 0; n -= 1) body[one(bodyKeys)] = 1
        const given = next() < 0.2 ? (next() < 0.2 ? [] : [body]) : body
        call = { fn, method: 'POST', body: given, ...(next() < 0.3 ? { query: new URLSearchParams({ columns: one(columns) }).toString() } : {}) }
      }
      const says = predicted(call)
      const ran = await postgrestRan(call)
      if (says === null) continue
      sure += 1
      if (ran.startsWith('refused')) continue
      compared += 1
      if (ran !== says) wrong.push(`${call.method} ${call.fn}?${call.query ?? ''} ${JSON.stringify(call.body ?? null)}: PostgREST ${ran}, here ${says}`)
    }
    expect(wrong).toEqual([])
    // It is sure of most calls, odd as these are, and PostgREST answered most of those with a function or none.
    expect(sure).toBeGreaterThan(600)
    expect(compared).toBeGreaterThan(400)
  }, 120_000)
})

describe('what the gateway does with a call it is not sure of', () => {
  const only = async (allowed: string[], call: Call) => {
    await admin.query(`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ${SCHEMA} FROM PUBLIC, ${ROLE}`)
    for (const f of allowed) await admin.query(`GRANT EXECUTE ON FUNCTION ${SCHEMA}.${f} TO ${ROLE}`)
    const db = { $queryRawUnsafe: async (sql: string, ...params: unknown[]) => (await admin.query(sql, params)).rows } as any
    const given = argumentsGiven(call.method, new URLSearchParams(call.query ?? ''), call.body)
    return rpcPermission(db, SCHEMA, call.fn, ROLE as any, given, call.method === 'POST')
  }

  it('sends it when the caller may run every function of the name, and never when one is refused', async () => {
    const odd: Call = { fn: 'posts', method: 'GET', query: 'x.author=7' }
    expect(argumentsGiven('GET', new URLSearchParams(odd.query), undefined)).toBeNull()
    expect(await postgrestRan(odd)).toBe('posts(author text)')
    expect(await only(['posts()', 'posts(text)'], odd)).toBe('allowed')
    expect(await only(['posts()'], odd)).toBe('no_match')
    expect(await only([], odd)).toBe('refused')
  })

  it('never lets a refused function through, nor holds an allowed one back', async () => {
    const byColumns: Call = { fn: 'lookup', method: 'POST', query: 'columns=id', body: { slug: 'a', id: 1 } }
    expect(await only(['lookup(text)'], byColumns)).toBe('refused')
    expect(await only(['lookup(int, boolean)'], byColumns)).toBe('allowed')
    const inAnArray: Call = { fn: 'lookup', method: 'POST', body: [{ id: 1 }] }
    expect(await only(['lookup(text)'], inAnArray)).toBe('refused')
    const filtered: Call = { fn: 'posts', method: 'GET', query: 'author=eq.7' }
    expect(await only(['posts()'], filtered)).toBe('allowed')
    expect(await only(['posts(text)'], filtered)).toBe('refused')
  })
})
