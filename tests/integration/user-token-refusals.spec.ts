/**
 * An end-user token that is sent but is not a session of the project answers
 * 401 on every data door; a request with no token is still a signed-out visitor.
 *
 * Production audit 2026-12-05, D8: /db and /api/v2 answered a garbage or
 * expired X-User-Token with 200 and no rows, as if nobody were signed in, while
 * /auth/me answered 401 for the same token. PostgREST answers 401 there,
 * PGRST301 or PGRST303 "JWT expired", with `WWW-Authenticate: Bearer
 * error="invalid_token"`. The runtime's doors (/db, /rpc, /fn, /api/v2, through
 * getProjectIdFromAuth) and the Next v1 routes (v1ApiMiddleware: /database/*,
 * storage, cart…) now refuse such a token the same way.
 *
 * Driven through the real runtime app, as tests/integration/blocked-end-user-tokens.spec.ts is.
 */

import '@/tests/helpers/real-web-standard'

import http from 'http'
import type { AddressInfo } from 'net'
import crypto, { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'

import { NextRequest } from 'next/server'
import app from '@/server/app'
import { v1ApiMiddleware } from '@/lib/api/v1/middleware'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'

let server: http.Server
let base: string
let ownerId: string
let projectId: string
let jwtSecret: string
let publicKey: string
let endUserId: string

const sign = (claims: Record<string, unknown>, secret = jwtSecret, options: jwt.SignOptions = { expiresIn: '1h' }) =>
  jwt.sign({ userId: endUserId, email: 'ana@token-refusals.test', projectId, role: 'user', jti: randomUUID(), ...claims }, secret, {
    algorithm: 'HS256',
    ...options,
  })

beforeAll(async () => {
  ownerId = (
    await prisma.user.create({
      data: {
        email: `token-refusals-${crypto.randomBytes(6).toString('hex')}@example.test`,
        password: 'not-a-real-hash',
        name: 'Token Refusals Suite',
      },
      select: { id: true },
    })
  ).id
  jwtSecret = crypto.randomBytes(32).toString('hex')
  projectId = (
    await prisma.project.create({ data: { name: 'token-refusals', userId: ownerId, jwtSecret }, select: { id: true } })
  ).id
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "workspace_${projectId}"`)
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "workspace_${projectId}"."users" (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password text NOT NULL,
       name text, role text DEFAULT 'user', is_blocked boolean NOT NULL DEFAULT false,
       created_at timestamptz NOT NULL DEFAULT now())`,
  )
  await prisma.$executeRawUnsafe(`CREATE TABLE "workspace_${projectId}"."notes" (id serial PRIMARY KEY, body text)`)
  await prisma.table.create({ data: { projectId, name: 'notes', schema: {} } as any }).catch(() => {})
  endUserId = (
    await prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO "workspace_${projectId}"."users" (email, password) VALUES ($1, 'x') RETURNING id`,
      'ana@token-refusals.test',
    )
  )[0].id

  const raw = `proj_live_${crypto.randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'token-refusals', keyPrefix: raw.slice(0, 16), permissions: ['read', 'write'], capabilities: [],
      userId: ownerId, projectId, keyType: 'public', serviceRole: false, keyHash: hashApiKey(raw),
    },
  })
  publicKey = raw

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 180_000)

afterAll(async () => {
  await flushRecordedRequests().catch(() => {})
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${projectId}" CASCADE`).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.table.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
}, 120_000)

interface Answer { status: number; body: any; challenge: string | null }

async function call(path: string, headers: Record<string, string>, init: RequestInit = {}): Promise<Answer> {
  const res = await fetch(`${base}${path}`, { ...init, headers: { 'x-api-key': publicKey, ...headers } })
  return { status: res.status, body: await res.json().catch(() => ({})), challenge: res.headers.get('www-authenticate') }
}

const db = (headers: Record<string, string>) => call(`/api/v1/${projectId}/db/notes`, headers)
const v2 = (headers: Record<string, string>) => call(`/api/v2/${projectId}/notes`, headers)
const sdkQuery = (headers: Record<string, string>) =>
  call(`/api/v1/${projectId}/database/query`, { 'content-type': 'application/json', ...headers }, {
    method: 'POST',
    body: JSON.stringify({ table: 'notes' }),
  })

/**
 * The Next v1 routes' door (storage, cart, /database/* where Next is the
 * ingress): v1ApiMiddleware, called as a route calls it.
 */
async function nextDoor(headers: Record<string, string>): Promise<Answer> {
  const request = new NextRequest(`http://localhost:3000/api/v1/${projectId}/storage/files`, {
    headers: { 'x-api-key': publicKey, ...headers },
  })
  const { context, response } = await v1ApiMiddleware(request, { projectId })
  if (!response) return { status: 200, body: { endUserId: context.endUserId }, challenge: null }
  return { status: response.status, body: await response.json().catch(() => ({})), challenge: response.headers.get('www-authenticate') }
}

/** The code of a refusal in either shape: { code } or { error: { code } }. */
const codeOf = (a: Answer) => a.body?.code ?? a.body?.error?.code

const garbage = 'not-a-token-at-all'
const expiredToken = () => sign({ exp: Math.floor(Date.now() / 1000) - 60 }, jwtSecret, {})
const otherProjectsToken = () => sign({}, crypto.randomBytes(32).toString('hex'))

describe('a token that is not a session of this project is refused with 401', () => {
  it.each([
    ['/db', db],
    ['/api/v2', v2],
    ['/database/query', sdkQuery],
    ['the Next v1 routes', nextDoor],
  ])('%s: a garbage X-User-Token is INVALID_USER_TOKEN, with the challenge', async (_door, door) => {
    const out = await door({ 'x-user-token': garbage })
    expect(out.status).toBe(401)
    expect(codeOf(out)).toBe('INVALID_USER_TOKEN')
    expect(out.challenge).toMatch(/^Bearer error="invalid_token", error_description="/)
  }, 60_000)

  it.each([
    ['/db', db],
    ['/api/v2', v2],
    ['/database/query', sdkQuery],
    ['the Next v1 routes', nextDoor],
  ])('%s: an expired token is USER_TOKEN_EXPIRED, saying how to refresh', async (_door, door) => {
    const out = await door({ 'x-user-token': expiredToken() })
    expect(out.status).toBe(401)
    expect(codeOf(out)).toBe('USER_TOKEN_EXPIRED')
    expect(JSON.stringify(out.body)).toContain('refresh-token')
    expect(out.challenge).toContain('invalid_token')
  }, 60_000)

  it.each([
    ['/db', db],
    ['/database/query', sdkQuery],
    ['the Next v1 routes', nextDoor],
  ])("%s: another project's token is INVALID_USER_TOKEN", async (_door, door) => {
    const out = await door({ 'x-user-token': otherProjectsToken() })
    expect(out.status).toBe(401)
    expect(codeOf(out)).toBe('INVALID_USER_TOKEN')
  }, 60_000)

  it('an expired token in Authorization: Bearer is refused too', async () => {
    const out = await db({ authorization: `Bearer ${expiredToken()}` })
    expect(out.status).toBe(401)
    expect(codeOf(out)).toBe('USER_TOKEN_EXPIRED')
  }, 60_000)

  it('a token signed out with /auth/logout is refused on the runtime, as on the Next routes', async () => {
    const jti = randomUUID()
    const token = sign({ jti })
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "workspace_${projectId}"."_token_blacklist" (jti text PRIMARY KEY, expires_at timestamptz)`,
    )
    await prisma.$executeRawUnsafe(`INSERT INTO "workspace_${projectId}"."_token_blacklist" (jti) VALUES ($1)`, jti)
    const out = await db({ 'x-user-token': token })
    expect(out.status).toBe(401)
    expect(codeOf(out)).toBe('SESSION_NOT_VALID')
    expect(out.challenge).toContain('invalid_token')
  }, 60_000)
})

describe('a function call leaves a token Backenly cannot read to the function', () => {
  // A function may sign and check tokens of its own, so on /fn (and the Next
  // routes that call a function) only this project's own expired token is
  // refused; any other is passed to the function as before.
  const fn = (headers: Record<string, string>) => call(`/api/v1/${projectId}/fn/no-such-function`, headers)
  const nextFunctionDoor = async (headers: Record<string, string>): Promise<Answer> => {
    const request = new NextRequest(`http://localhost:3000/api/v1/${projectId}/functions/invoke`, {
      method: 'POST',
      headers: { 'x-api-key': publicKey, ...headers },
    })
    const { response } = await v1ApiMiddleware(request, { projectId }, { functionCall: true })
    if (!response) return { status: 200, body: {}, challenge: null }
    return { status: response.status, body: await response.json().catch(() => ({})), challenge: response.headers.get('www-authenticate') }
  }

  it.each([
    ['/fn', fn],
    ['the Next function routes', nextFunctionDoor],
  ])("%s: a token of the function's own making passes the door", async (_door, door) => {
    const out = await door({ 'x-user-token': otherProjectsToken() })
    expect(out.status).not.toBe(401)
    expect(['INVALID_USER_TOKEN', 'USER_TOKEN_EXPIRED']).not.toContain(codeOf(out))
  }, 60_000)

  it.each([
    ['/fn', fn],
    ['the Next function routes', nextFunctionDoor],
  ])("%s: this project's expired token is refused", async (_door, door) => {
    const out = await door({ 'x-user-token': expiredToken() })
    expect(out.status).toBe(401)
    expect(codeOf(out)).toBe('USER_TOKEN_EXPIRED')
  }, 60_000)
})

describe('no token is still a signed-out visitor', () => {
  it.each([
    ['no header', {}],
    ['an empty X-User-Token', { 'x-user-token': '' }],
    ['X-User-Token: null', { 'x-user-token': 'null' }],
    ['X-User-Token: undefined', { 'x-user-token': 'undefined' }],
    // supabase-js sends Authorization: Bearer <the key> when nobody is signed in.
    ['the key as a Bearer value', { authorization: 'Bearer <the key>' }],
  ])('%s passes authentication on /db, /api/v2, /database/query and the Next v1 routes', async (_label, headers) => {
    const sent = Object.fromEntries(
      Object.entries(headers as Record<string, string>).map(([k, v]) => [k, v.replace('<the key>', publicKey)]),
    )
    for (const door of [db, v2, sdkQuery, nextDoor]) {
      const out = await door(sent)
      expect([401, 403]).not.toContain(out.status)
      expect(['INVALID_USER_TOKEN', 'USER_TOKEN_EXPIRED']).not.toContain(codeOf(out))
    }
  }, 60_000)

  it('a valid token passes authentication, as that user on the Next routes', async () => {
    const token = sign({})
    for (const door of [db, sdkQuery, nextDoor]) {
      const out = await door({ 'x-user-token': token })
      expect([401, 403]).not.toContain(out.status)
    }
    expect((await nextDoor({ 'x-user-token': token })).body.endUserId).toBe(endUserId)
  }, 60_000)
})
