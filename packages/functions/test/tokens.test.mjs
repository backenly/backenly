/**
 * verifyToken, signToken and isAdminRequest, which need no database.
 *
 * verifyToken answers with the claims Backenly signs into an end user's
 * session (lib/auth/end-user-session.ts signEndUserToken): userId, email,
 * projectId, role and jti, with iat and exp seven days apart, and no `sub`.
 * A field report's agent could not confirm that before deploying, because this
 * package did not exist (2026-12-01, P7).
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

test('verifyToken reads the claims Backenly signs: the id is userId, and there is no sub', () => {
  const claims = verifyToken(signToken({ userId: 'u1', email: 'u1@example.com' }))
  assert.deepEqual(Object.keys(claims).sort(), ['email', 'exp', 'iat', 'jti', 'projectId', 'role', 'userId'])
  assert.equal(claims.userId, 'u1')
  assert.equal(claims.email, 'u1@example.com')
  assert.equal(claims.projectId, 'p1')
  assert.equal(claims.role, 'user')
  assert.match(claims.jti, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(claims.exp - claims.iat, SEVEN_DAYS)
  assert.equal(claims.sub, undefined)

  // An integer key stays a number; a role column's value is the role.
  const admin = verifyToken(signToken({ userId: 42, role: 'admin' }))
  assert.equal(admin.userId, 42)
  assert.equal(admin.role, 'admin')
  assert.equal(admin.email, null)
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
