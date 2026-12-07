/**
 * verifyToken, signToken and isAdminRequest, which need no database.
 *
 * verifyToken answers with the claims Backenly signs into a session's first
 * token (lib/auth/end-user-sessions.ts signSessionToken): userId, email,
 * projectId, role and jti, then the session's sub, session_id, amr, aal and
 * auth_time, with iat and exp seven days apart. A field report's agent could
 * not confirm what it answers before deploying, because this package did not
 * exist (2026-12-01, P7).
 *
 *   npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import { verifyToken, isAdminRequest } from '../dist/index.js'
import { configure, signToken } from '../dist/local.js'

const SECRET = 'a-local-test-secret-that-signs-nothing-real'
const ADMIN_KEY = 'a-local-admin-key-for-these-tests'
// Never connected: nothing here reaches a database.
const BASE = { databaseUrl: 'postgresql://localhost:1/never', schema: 'app', jwtSecret: SECRET, adminKey: ADMIN_KEY, projectId: 'p1' }
configure(BASE)

const SEVEN_DAYS = 7 * 24 * 60 * 60

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test("verifyToken reads the claims Backenly signs into a session's first token: the id is userId, and sub is it as a string", () => {
  const before = Math.floor(Date.now() / 1000)
  const claims = verifyToken(signToken({ userId: 'u1', email: 'u1@example.com' }))
  assert.deepEqual(Object.keys(claims), [
    'userId', 'email', 'projectId', 'role', 'jti', 'sub', 'session_id', 'amr', 'aal', 'auth_time', 'iat', 'exp',
  ])
  assert.equal(claims.userId, 'u1')
  assert.equal(claims.email, 'u1@example.com')
  assert.equal(claims.projectId, 'p1')
  assert.equal(claims.role, 'user')
  assert.match(claims.jti, UUID_V4)
  assert.equal(claims.exp - claims.iat, SEVEN_DAYS)
  // The session: its id, how and when the user signed in.
  assert.equal(claims.sub, 'u1')
  assert.match(claims.session_id, UUID_V4)
  assert.notEqual(claims.session_id, claims.jti)
  assert.equal(claims.aal, 'aal1')
  assert.ok(claims.auth_time >= before && claims.auth_time <= claims.iat, String(claims.auth_time))
  assert.deepEqual(claims.amr, [{ method: 'password', timestamp: claims.auth_time }])

  // An integer key stays a number, and sub is its string; a role column's value is the role.
  const admin = verifyToken(signToken({ userId: 42, role: 'admin' }))
  assert.deepEqual([admin.userId, admin.sub, admin.role, admin.email], [42, '42', 'admin', null])

  // Each token is a session of its own.
  assert.notEqual(verifyToken(signToken({ userId: 'u1' })).session_id, verifyToken(signToken({ userId: 'u1' })).session_id)
})

test('signToken records how the user signed in, as a session does, and refuses a way Backenly does not know', () => {
  for (const method of ['password', 'otp', 'oauth', 'recovery', 'custom']) {
    const claims = verifyToken(signToken({ userId: 'u1' }, { method }))
    assert.deepEqual(claims.amr, [{ method, timestamp: claims.auth_time }], method)
  }
  assert.throws(() => signToken({ userId: 'u1' }, { method: 'magic' }), {
    name: 'TypeError',
    message: "signToken's method is how the user signed in, one of: password, otp, oauth, recovery, custom",
  })
})

test('verifyToken is null for a token this project did not sign, one that has expired, or none', () => {
  const now = Math.floor(Date.now() / 1000)
  const claims = { userId: 'u1', email: null, projectId: 'p1', role: 'user', jti: crypto.randomUUID() }
  assert.equal(verifyToken(jwt.sign(claims, 'another-projects-secret', { expiresIn: '7d' })), null)
  assert.equal(verifyToken(jwt.sign({ ...claims, exp: now - 1 }, SECRET)), null)
  assert.equal(verifyToken(jwt.sign({ ...claims, nbf: now + 3600 }, SECRET, { expiresIn: '7d' })), null)
  // HS256 only, as Backenly verifies them.
  assert.equal(verifyToken(jwt.sign(claims, SECRET, { algorithm: 'HS512', expiresIn: '7d' })), null)
  for (const none of [undefined, null, '', 'not-a-token', `Bearer ${signToken({ userId: 'u1' })}`]) {
    assert.equal(verifyToken(none), null, String(none))
  }
  // A token signed with the same secret by other code verifies, as it does in Backenly.
  assert.equal(verifyToken(jwt.sign(claims, SECRET, { expiresIn: '1h' })).userId, 'u1')
})

test("verifyToken is null for a token naming the project that is not one of its end users' sessions, as deployed", () => {
  const signed = (claims) => jwt.sign(claims, SECRET, { expiresIn: '1h' })
  const base = { userId: 'u1', email: null, projectId: 'p1', role: 'user', jti: crypto.randomUUID() }
  const session = verifyToken(signToken({ userId: 'u1' }))
  const own = { sub: session.sub, session_id: session.session_id, amr: session.amr, aal: session.aal, auth_time: session.auth_time }
  // Each of these verifies with the secret, and Backenly reads none of them as a user.
  const refused = {
    "another project's": { ...base, projectId: 'p2' },
    'one without a user': { ...base, userId: '' },
    'a realtime ticket': { ...base, typ: 'sse' },
    "a preview branch's": { ...base, br: 'a-branch' },
    'one with a malformed session id': { ...base, ...own, session_id: 'not-a-session' },
    'one whose session names another user': { ...base, ...own, sub: 'u2' },
    'one with no sign-in method': { ...base, ...own, amr: [] },
  }
  for (const [what, claims] of Object.entries(refused)) assert.equal(verifyToken(signed(claims)), null, what)
  // A session token and one from before sessions are both read.
  assert.equal(verifyToken(signed({ ...base, ...own })).session_id, own.session_id)
  assert.equal(verifyToken(signed(base)).userId, 'u1')
  // A token without a project claim, signed by code holding the secret, verifies on its signature alone.
  assert.equal(verifyToken(signed({ sub: 'someone', typ: 'whatever' })).sub, 'someone')
})

test('isAdminRequest takes the admin key in x-admin-key or as Authorization: Bearer', () => {
  const request = (headers) => new Request('http://localhost/fn/admin', { headers })
  assert.equal(isAdminRequest(request({ 'x-admin-key': ADMIN_KEY })), true)
  assert.equal(isAdminRequest(request({ authorization: `Bearer ${ADMIN_KEY}` })), true)
  assert.equal(isAdminRequest(request({ 'x-admin-key': 'not-the-key' })), false)
  assert.equal(isAdminRequest(request({ authorization: 'Bearer not-the-key' })), false)
  assert.equal(isAdminRequest(request({})), false)
  // x-admin-key decides when it is sent, as Backenly reads it.
  assert.equal(isAdminRequest(request({ 'x-admin-key': 'not-the-key', authorization: `Bearer ${ADMIN_KEY}` })), false)
  // An end user's session is not the admin key.
  assert.equal(isAdminRequest(request({ authorization: `Bearer ${signToken({ userId: 'u1' })}` })), false)
})

test('with no admin key configured nothing is an admin request, and tokens name the default project', () => {
  try {
    configure({ databaseUrl: BASE.databaseUrl, schema: BASE.schema, jwtSecret: SECRET })
    assert.equal(isAdminRequest(new Request('http://localhost/', { headers: { 'x-admin-key': ADMIN_KEY } })), false)
    assert.equal(verifyToken(signToken({ userId: 'u1' })).projectId, 'local')
  } finally {
    configure(BASE)
  }
})

test('configure and signToken say what they are missing', () => {
  assert.throws(() => configure({ databaseUrl: 'postgresql://localhost/app', schema: 'app' }), /configure needs jwtSecret/)
  assert.throws(() => signToken({}), /signToken needs the user's id/)
  assert.throws(() => signToken({ userId: '' }), /signToken needs the user's id/)
})
