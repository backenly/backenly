/**
 * Unconfigured, the package says what it is.
 *
 * A deployed function never loads this package: Backenly's runtime hands it
 * its own '@backenly/functions'. Code that runs this copy without configuring
 * it is told so, and how to configure it for a local test, by every helper
 * alike. Its own process, so nothing has configured it.
 *
 *   npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as functions from '../dist/index.js'
import * as local from '../dist/local.js'

function isNotConfigured(err) {
  assert.equal(err.code, 'BACKENLY_FUNCTIONS_NOT_CONFIGURED')
  assert.equal(
    err.message,
    '@backenly/functions is not configured, so it cannot run here. A deployed function never loads this package: ' +
      "Backenly's runtime hands it its own @backenly/functions. To run one locally, in a test, first call " +
      "configure({ databaseUrl, schema, jwtSecret }) from '@backenly/functions/local'.",
  )
  return true
}

test('every helper refuses with the one error that says where it runs and how to run it locally', async () => {
  const { db, asService, verifyToken, isAdminRequest, createSession } = functions
  assert.throws(() => verifyToken('token'), isNotConfigured)
  assert.throws(() => isAdminRequest(new Request('http://localhost/')), isNotConfigured)
  await assert.rejects(db.$queryRawUnsafe('SELECT 1'), isNotConfigured)
  await assert.rejects(db.$executeRawUnsafe('SELECT 1'), isNotConfigured)
  await assert.rejects(db.$queryRaw`SELECT 1`, isNotConfigured)
  await assert.rejects(db.$executeRaw`SELECT 1`, isNotConfigured)
  await assert.rejects(db.$transaction(async () => 1), isNotConfigured)
  await assert.rejects(asService(async () => 1), isNotConfigured)
  await assert.rejects(createSession('u1'), isNotConfigured)
  assert.throws(() => local.signToken({ userId: 'u1' }), isNotConfigured)
  await assert.rejects(local.asCaller(null, () => 1), isNotConfigured)
})

// Names Node adds to a CommonJS module's namespace ('module.exports' on Node 24), not exports of this one.
const INTEROP = new Set(['default', '__esModule', 'module.exports'])

test('it exports what the runtime hands a route module, with the Web classes as the globals', () => {
  const exported = Object.keys(functions).filter((name) => !INTEROP.has(name))
  assert.deepEqual(exported.sort(), ['Headers', 'Request', 'Response', 'asService', 'createSession', 'db', 'isAdminRequest', 'verifyToken'])
  assert.equal(functions.Response, globalThis.Response)
  assert.equal(functions.Request, globalThis.Request)
  assert.equal(functions.Headers, globalThis.Headers)
})
