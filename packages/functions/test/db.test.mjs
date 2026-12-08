/**
 * db, asService, asCaller and createSession against a real PostgreSQL.
 *
 * The package connects as a login that owns nothing and is not a superuser, as
 * Backenly's function login is, so row-level security applies to it. Each
 * statement must set what Backenly sets (lib/services/rls-session.ts), with
 * request.jwt.claims' sub being the caller's userId, and createSession must sign
 * what sign-in signs. Never a mock: the field report's agent had only a
 * stand-in to test against, and could not confirm either (2026-12-01, P7).
 *
 * TEST_DATABASE_URL is a PostgreSQL URL whose user may create a schema and a
 * role (CI's postgres service). Each run makes its own and drops them. Without
 * it these tests fail rather than skip.
 *
 *   TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres npm test
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import pg from 'pg'
import jwt from 'jsonwebtoken'
import { db, asService, createSession, verifyToken } from '../dist/index.js'
import { configure, asCaller, signToken, close } from '../dist/local.js'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const SUFFIX = crypto.randomBytes(4).toString('hex')
const SCHEMA = `bkf_${SUFFIX}`
const NO_AUTH_SCHEMA = `bkf_${SUFFIX}_noauth`
const LOGIN = `bkf_fn_${SUFFIX}`
const LOGIN_SECRET = crypto.randomBytes(18).toString('base64url')
const JWT_SECRET = `local-test-secret-${SUFFIX}`
const ADMIN_KEY = `local-admin-key-${SUFFIX}`
const PROJECT_ID = 'p-local-test'
const AS_SERVICE_LINE = 'Backenly: a block ran with asService, as the service role; row-level security did not apply to its SQL.'

const logged = []
let admin
let options

const SETTINGS = `SELECT current_setting('app.current_user_id') AS user_id,
                         current_setting('app.is_service_role') AS service,
                         current_setting('app.user_role') AS user_role,
                         current_setting('request.jwt.claims') AS claims,
                         current_schema() AS schema,
                         current_user AS login`

/** The settings a statement ran with, the claims parsed. */
async function settingsAs(caller) {
  const [row] = await asCaller(caller, () => db.$queryRawUnsafe(SETTINGS))
  return { ...row, claims: JSON.parse(row.claims) }
}

before(async () => {
  assert.ok(
    ADMIN_URL,
    'Set TEST_DATABASE_URL to a PostgreSQL URL whose user may create a schema and a role: these tests run against a real database, never a mock.',
  )
  admin = new pg.Client({ connectionString: ADMIN_URL })
  await admin.connect()
  await admin.query(`CREATE ROLE ${LOGIN} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${LOGIN_SECRET}'`)
  await admin.query(`CREATE SCHEMA ${SCHEMA}`)
  await admin.query(`CREATE SCHEMA ${NO_AUTH_SCHEMA}`)
  await admin.query(`
    CREATE TABLE ${SCHEMA}.users (id uuid PRIMARY KEY, email text, name text, role text, is_blocked boolean NOT NULL DEFAULT false);
    CREATE TABLE ${SCHEMA}.notes (
      id serial PRIMARY KEY,
      owner text NOT NULL DEFAULT current_setting('app.current_user_id', true),
      body text NOT NULL
    );
    ALTER TABLE ${SCHEMA}.notes ENABLE ROW LEVEL SECURITY;
    -- PostgREST's dialect: the caller's own rows, by request.jwt.claims' sub.
    CREATE POLICY own_notes ON ${SCHEMA}.notes FOR ALL
      USING (owner = current_setting('request.jwt.claims', true)::jsonb ->> 'sub')
      WITH CHECK (owner = current_setting('request.jwt.claims', true)::jsonb ->> 'sub');
    -- The runtime's dialect: the service role, every row.
    CREATE POLICY service_notes ON ${SCHEMA}.notes FOR ALL
      USING (current_setting('app.is_service_role', true) = 'true')
      WITH CHECK (current_setting('app.is_service_role', true) = 'true');
    ALTER TABLE ${SCHEMA}.users ENABLE ROW LEVEL SECURITY;
    CREATE POLICY service_users ON ${SCHEMA}.users FOR ALL USING (current_setting('app.is_service_role', true) = 'true');
    GRANT USAGE ON SCHEMA ${SCHEMA}, ${NO_AUTH_SCHEMA} TO ${LOGIN};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${SCHEMA} TO ${LOGIN};
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${SCHEMA} TO ${LOGIN};
  `)
  const url = new URL(ADMIN_URL)
  url.username = LOGIN
  url.password = LOGIN_SECRET
  options = {
    databaseUrl: url.toString(),
    schema: SCHEMA,
    jwtSecret: JWT_SECRET,
    adminKey: ADMIN_KEY,
    projectId: PROJECT_ID,
    log: (line) => logged.push(line),
  }
  configure(options)
})

after(async () => {
  await close()
  if (!admin) return
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`)
  await admin.query(`DROP SCHEMA IF EXISTS ${NO_AUTH_SCHEMA} CASCADE`)
  await admin.query(`DROP ROLE IF EXISTS ${LOGIN}`)
  await admin.end()
})

test('outside asCaller each statement runs as an anonymous caller, in the project schema, on the configured login', async () => {
  assert.deepEqual(await settingsAs(null), {
    user_id: '',
    service: 'false',
    user_role: 'user',
    claims: { role: 'anon' },
    schema: SCHEMA,
    login: LOGIN,
  })
  const [row] = await db.$queryRawUnsafe(SETTINGS)
  assert.equal(row.claims, JSON.stringify({ role: 'anon' }))
})

test('a request or token carrying an end user runs as that user, with sub = userId and their session in the claims', async () => {
  const token = signToken({ userId: 'u1', email: 'u1@example.com' })
  const payload = jwt.decode(token)
  const expected = {
    user_id: 'u1',
    service: 'false',
    user_role: 'user',
    // What a REST request with this token sets: who, their address, their session and the token's times.
    claims: {
      role: 'authenticated',
      sub: 'u1',
      user_role: 'user',
      email: 'u1@example.com',
      session_id: payload.session_id,
      amr: [{ method: 'password', timestamp: payload.auth_time }],
      aal: 'aal1',
      auth_time: payload.auth_time,
      iat: payload.iat,
      exp: payload.exp,
    },
    schema: SCHEMA,
    login: LOGIN,
  }
  const request = (headers) => new Request('http://localhost/fn/notes', { headers })
  assert.deepEqual(await settingsAs(request({ authorization: `Bearer ${token}` })), expected)
  assert.deepEqual(await settingsAs(request({ 'x-user-token': `Bearer ${token}` })), expected)
  assert.deepEqual(await settingsAs(token), expected)

  // A token from before sessions: who, their address and the token's times, no session.
  const legacy = jwt.sign({ userId: 'u1', email: null, projectId: PROJECT_ID, role: 'user', jti: crypto.randomUUID() }, JWT_SECRET, {
    expiresIn: '1h',
  })
  const old = jwt.decode(legacy)
  assert.deepEqual((await settingsAs(legacy)).claims, { role: 'authenticated', sub: 'u1', user_role: 'user', iat: old.iat, exp: old.exp })

  // { userId } names the user only: no address, session or token.
  assert.deepEqual(await settingsAs({ userId: 'u1' }), { ...expected, claims: { role: 'authenticated', sub: 'u1', user_role: 'user' } })
  const numeric = await settingsAs({ userId: 7, role: 'admin' })
  assert.deepEqual([numeric.user_id, numeric.user_role, numeric.claims], ['7', 'admin', { role: 'authenticated', sub: '7', user_role: 'admin' }])
})

test('a token Backenly would not accept is no user', async () => {
  const now = Math.floor(Date.now() / 1000)
  const claims = { userId: 'u1', email: null, role: 'user', jti: crypto.randomUUID() }
  const session = jwt.decode(signToken({ userId: 'u1' }))
  const own = { sub: session.sub, session_id: session.session_id, amr: session.amr, aal: session.aal, auth_time: session.auth_time }
  const refused = [
    jwt.sign({ ...claims, projectId: PROJECT_ID }, 'another-projects-secret', { expiresIn: '1h' }),
    jwt.sign({ ...claims, projectId: PROJECT_ID, exp: now - 1 }, JWT_SECRET),
    jwt.sign({ ...claims, projectId: 'another-project' }, JWT_SECRET, { expiresIn: '1h' }),
    jwt.sign({ ...claims, projectId: PROJECT_ID, br: 'a-preview-branch' }, JWT_SECRET, { expiresIn: '1h' }),
    // A realtime ticket names the project and its user, and is not a session.
    jwt.sign({ ...claims, projectId: PROJECT_ID, typ: 'sse' }, JWT_SECRET, { expiresIn: '60s' }),
    // Session claims Backenly never signs: malformed, or naming another user.
    jwt.sign({ ...claims, projectId: PROJECT_ID, ...own, session_id: 'not-a-session' }, JWT_SECRET, { expiresIn: '1h' }),
    jwt.sign({ ...claims, projectId: PROJECT_ID, ...own, amr: [] }, JWT_SECRET, { expiresIn: '1h' }),
    jwt.sign({ ...claims, projectId: PROJECT_ID, ...own, auth_time: undefined }, JWT_SECRET, { expiresIn: '1h' }),
    jwt.sign({ ...claims, projectId: PROJECT_ID, ...own, sub: 'u2' }, JWT_SECRET, { expiresIn: '1h' }),
  ]
  for (const token of refused) {
    const seen = await settingsAs(new Request('http://localhost/', { headers: { authorization: `Bearer ${token}` } }))
    assert.deepEqual([seen.user_id, seen.claims], ['', { role: 'anon' }], token)
  }
})

test('the admin key in x-admin-key, and every asService block, run as the service role; asService is logged', async () => {
  const viaKey = await settingsAs(new Request('http://localhost/', { headers: { 'x-admin-key': ADMIN_KEY } }))
  assert.deepEqual([viaKey.user_id, viaKey.service, viaKey.claims], ['', 'true', { role: 'service_role' }])
  assert.deepEqual((await settingsAs({ service: true })).claims, { role: 'service_role' })

  const before = logged.length
  const [inBlock] = await asCaller({ userId: 'u1' }, () => asService((tx) => tx.$queryRawUnsafe(SETTINGS)))
  assert.deepEqual([inBlock.user_id, inBlock.service, JSON.parse(inBlock.claims)], ['', 'true', { role: 'service_role' }])
  assert.deepEqual(logged.slice(before), [AS_SERVICE_LINE])
})

test('row-level security applies to the caller, and not inside asService', async () => {
  await asCaller({ userId: 'u1' }, () => db.$executeRawUnsafe('INSERT INTO notes (body) VALUES ($1)', 'note of u1'))
  await asCaller({ userId: 'u2' }, () => db.$executeRawUnsafe('INSERT INTO notes (body) VALUES ($1)', 'note of u2'))
  assert.deepEqual(await asCaller({ userId: 'u1' }, () => db.$queryRawUnsafe('SELECT owner, body FROM notes ORDER BY id')), [
    { owner: 'u1', body: 'note of u1' },
  ])
  assert.deepEqual(await db.$queryRawUnsafe('SELECT body FROM notes'), [])
  await assert.rejects(
    db.$executeRawUnsafe('INSERT INTO notes (owner, body) VALUES ($1, $2)', 'u1', 'forged'),
    (err) => err.code === '42501' && err.meta?.code === '42501',
  )
  const every = await asService((tx) => tx.$queryRawUnsafe('SELECT owner FROM notes ORDER BY id'))
  assert.deepEqual(every.map((row) => row.owner), ['u1', 'u2'])
})

test('$transaction is one transaction, rolled back when fn throws', async () => {
  await assert.rejects(
    asCaller({ userId: 'u3' }, () =>
      db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('INSERT INTO notes (body) VALUES ($1)', 'rolled back')
        const [seen] = await tx.$queryRawUnsafe('SELECT count(*) AS n FROM notes')
        assert.equal(seen.n, 1n)
        throw new Error('stop here')
      }),
    ),
    /stop here/,
  )
  const [{ n }] = await asCaller({ userId: 'u3' }, () => db.$queryRawUnsafe('SELECT count(*) AS n FROM notes'))
  assert.equal(n, 0n)
})

test('bigint is a BigInt, $executeRawUnsafe answers a count, and $queryRaw takes only a tagged template', async () => {
  const [{ n }] = await asService((tx) => tx.$queryRawUnsafe('SELECT count(*) AS n FROM notes'))
  assert.equal(typeof n, 'bigint')
  assert.equal(await asService((tx) => tx.$executeRawUnsafe('UPDATE notes SET body = body')), 2)
  assert.deepEqual(await db.$queryRaw`SELECT ${'x'}::text AS v, ${2}::int AS w`, [{ v: 'x', w: 2 }])
  await assert.rejects(db.$queryRaw('SELECT 1'), { name: 'TypeError', message: /tagged templates/ })
})

test('a database error carries its SQLSTATE as pg and as Prisma give it', async () => {
  await assert.rejects(db.$queryRawUnsafe('SELECT * FROM no_such_table'), (err) => err.code === '42P01' && err.meta?.code === '42P01')
})

test("createSession signs what sign-in signs, the method 'custom', for a user in the users table, and the session is that user", async () => {
  const id = crypto.randomUUID()
  await admin.query(`INSERT INTO ${SCHEMA}.users (id, email, name, role) VALUES ($1, $2, $3, $4)`, [id, 'ada@example.com', 'Ada', 'member'])
  const before = logged.length
  const { token, user } = await createSession(id)
  assert.deepEqual(user, { id, email: 'ada@example.com', name: 'Ada', role: 'member' })
  assert.deepEqual(logged.slice(before), [`Backenly: createSession signed in end user ${id}.`])

  const claims = verifyToken(token)
  assert.deepEqual(Object.keys(claims), [
    'userId', 'email', 'projectId', 'role', 'jti', 'sub', 'session_id', 'amr', 'aal', 'auth_time', 'iat', 'exp',
  ])
  assert.deepEqual(
    [claims.userId, claims.email, claims.projectId, claims.role, claims.sub, claims.aal, claims.exp - claims.iat],
    [id, 'ada@example.com', PROJECT_ID, 'member', id, 'aal1', 7 * 24 * 60 * 60],
  )
  assert.deepEqual(claims.amr, [{ method: 'custom', timestamp: claims.auth_time }])
  const seen = await settingsAs(token)
  assert.deepEqual(
    [seen.user_id, seen.user_role, seen.claims.sub, seen.claims.email, seen.claims.session_id, seen.claims.amr],
    [id, 'member', id, 'ada@example.com', claims.session_id, claims.amr],
  )
})

test('createSession refuses whom Backenly refuses, in its words', async () => {
  const blocked = crypto.randomUUID()
  await admin.query(`INSERT INTO ${SCHEMA}.users (id, email, is_blocked) VALUES ($1, $2, true)`, [blocked, 'blocked@example.com'])
  await assert.rejects(createSession(blocked), { message: 'This account has been suspended.' })
  await assert.rejects(createSession(crypto.randomUUID()), { message: "No user with that id in this project's users table" })
  for (const none of ['', '   ', undefined, {}]) await assert.rejects(createSession(none), { message: "createSession needs the user's id" })
  try {
    configure({ ...options, schema: NO_AUTH_SCHEMA })
    await assert.rejects(createSession(blocked), { message: 'Authentication is not enabled for this project' })
  } finally {
    configure(options)
  }
})
