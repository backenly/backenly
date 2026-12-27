/**
 * A REALTIME STREAM'S END USER COMES FROM A TICKET, NEVER FROM ITS URL (#621)
 * ==========================================================================
 * The agent realtime doc said "the older `?apiKey=&userToken=` query form still
 * works". Nothing reads a user token from a query string, so a client that
 * followed it opened a stream with no end user, which receives nothing from
 * tables whose rows only their owners may read, and no error. It also said
 * `old` carries the previous row on updates, when a stream that is not a
 * service-role one receives only the primary key. These pin what the doc now
 * says to what both doors do:
 *
 *   Next (lib/api/v1/middleware.ts)   a user token in the URL is not read; the
 *                                     same token as X-User-Token is the user
 *   the runtime (server/lib/auth.ts)  a stream opened with ?apiKey= has no end
 *                                     user, whatever its URL carries
 *   POST /realtime/ticket             a ticket minted with X-User-Token speaks
 *                                     for that user when the stream redeems it
 *
 * `old` reduced to the primary key is pinned in tests/unit/realtime-visibility.spec.ts
 * and, against real row-level security, __tests__/database/realtime-row-visibility.test.ts.
 *
 * Real database: the project, its end-user table and user, the key, the ticket.
 */
import '@/tests/helpers/real-web-standard'

import fs from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import path from 'path'
import { randomBytes, randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { installRealtimeTrigger } from '@/lib/services/realtimeTriggers'
import type { RealtimeSubscriber } from '@/lib/realtime/visibility'
import { hashApiKey } from '@/server/lib/end-user-identity'
const observedSubscribers: RealtimeSubscriber[] = []
jest.mock('@/lib/realtime/visibility', () => {
  const actual = jest.requireActual('@/lib/realtime/visibility')
  return {
    ...actual,
    createVisibleEventQueue: (subscriber: RealtimeSubscriber, send: any, checker?: any) => {
      observedSubscribers.push(subscriber)
      return actual.createVisibleEventQueue(subscriber, send, checker)
    },
  }
})

import { v1ApiMiddleware } from '@/lib/api/v1/middleware'
import { redeemRealtimeTicketParam } from '@/lib/realtime/ticket-auth'
import { v1AuthMiddleware } from '@/server/lib/auth'
import { POST as mintTicket } from '@/app/api/v1/[projectId]/realtime/ticket/route'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import app from '@/server/app'

const ALICE = `rt-identity-${randomUUID().slice(0, 8)}@test.invalid`
const BOB = `rt-identity-bob-${randomUUID().slice(0, 8)}@test.invalid`

let ownerId = ''
let projectId = ''
let jwtSecret = ''
let clientKey = ''
let aliceId = ''
let bobId = ''
let aliceToken = ''
let bobToken = ''
let blockedId = ''
let blockedToken = ''
let runtime: http.Server
let runtimeBase = ''

const streamUrl = (query: string) => `https://backenly.test/api/v1/${projectId}/realtime?${query}`

beforeAll(async () => {
  ownerId = (await prisma.user.create({
    data: { email: `rt-identity-owner-${randomUUID()}@test.invalid`, name: 'Realtime Identity' },
    select: { id: true },
  })).id
  jwtSecret = randomBytes(32).toString('hex')
  projectId = (await prisma.project.create({
    data: { name: `rt-identity-${randomUUID().slice(0, 8)}`, userId: ownerId, jwtSecret },
    select: { id: true },
  })).id
  const schema = `workspace_${projectId}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  await ensureAuthUsersTable(projectId, { email: ALICE })
  aliceId = (await executeWithUserContext<{ id: string }>(
    projectId,
    '',
    true,
    `INSERT INTO "${schema}"."users" (email, password) VALUES ($1, 'x') RETURNING id::text AS id`,
    [ALICE],
  ))[0].id
  bobId = (await executeWithUserContext<{ id: string }>(
    projectId,
    '',
    true,
    `INSERT INTO "${schema}"."users" (email, password) VALUES ($1, 'x') RETURNING id::text AS id`,
    [BOB],
  ))[0].id
  blockedId = (await executeWithUserContext<{ id: string }>(
    projectId,
    '',
    true,
    `INSERT INTO "${schema}"."users" (email, password, is_blocked) VALUES ($1, 'x', true) RETURNING id::text AS id`,
    [`rt-blocked-${randomUUID().slice(0, 8)}@test.invalid`],
  ))[0].id
  aliceToken = jwt.sign({ userId: aliceId, email: ALICE, projectId, role: 'user', jti: randomUUID() }, jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  })
  bobToken = jwt.sign({ userId: bobId, email: BOB, projectId, role: 'user', jti: randomUUID() }, jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  })
  blockedToken = jwt.sign({ userId: blockedId, email: 'blocked@test.invalid', projectId, role: 'user', jti: randomUUID() }, jwtSecret, {
    algorithm: 'HS256',
    expiresIn: '1h',
  })
  await prisma.$executeRawUnsafe(`
    CREATE TABLE "${schema}".notes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      title text NOT NULL
    )
  `)
  await prisma.$executeRawUnsafe(`ALTER TABLE "${schema}".notes ENABLE ROW LEVEL SECURITY`)
  await prisma.$executeRawUnsafe(`ALTER TABLE "${schema}".notes FORCE ROW LEVEL SECURITY`)
  await prisma.$executeRawUnsafe(`
    CREATE POLICY notes_own_rows ON "${schema}".notes
      FOR SELECT
      USING (user_id::text = NULLIF(current_setting('app.current_user_id', true), ''))
  `)
  await installRealtimeTrigger(projectId, 'notes')
  clientKey = `proj_live_${randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'rt-identity', keyPrefix: clientKey.slice(0, 16), keyHash: hashApiKey(clientKey),
      permissions: ['read', 'write'], capabilities: [], userId: ownerId, projectId,
      keyType: 'public', scope: 'runtime', serviceRole: false, rateLimit: 1000,
    },
  })

  runtime = http.createServer(app)
  await new Promise<void>((resolve) => runtime.listen(0, '127.0.0.1', resolve))
  runtimeBase = `http://127.0.0.1:${(runtime.address() as AddressInfo).port}`
}, 60_000)

afterAll(async () => {
  runtime?.closeAllConnections?.()
  await new Promise((resolve) => runtime?.close(resolve))
  await flushRecordedRequests().catch(() => {})
  if (projectId) {
    await prisma.$executeRawUnsafe(`DELETE FROM backenly_realtime.channel_secrets WHERE schema_name = $1`, `workspace_${projectId}`).catch(() => {})
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${projectId}" CASCADE`).catch(() => {})
    await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  }
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  const { disconnectRegionalClients } = require('@/lib/data-plane/regional')
  await disconnectRegionalClients().catch(() => {})
}, 60_000)

describe('the Next door', () => {
  it('does not read a user token from the stream URL', async () => {
    const out = await v1ApiMiddleware(
      new NextRequest(streamUrl(`apiKey=${clientKey}&userToken=${aliceToken}`)),
      { projectId },
    )
    expect(out.response).toBeFalsy()
    expect(out.context.endUserId ?? null).toBeNull()
  })

  it('takes the same token as the user from X-User-Token', async () => {
    const out = await v1ApiMiddleware(
      new NextRequest(streamUrl(''), { headers: { 'x-api-key': clientKey, 'x-user-token': aliceToken } }),
      { projectId },
    )
    expect(out.response).toBeFalsy()
    expect(out.context.endUserId).toBe(aliceId)
  })
})

describe('the runtime door', () => {
  it('gives a stream opened with ?apiKey= no end user, whatever its URL carries', async () => {
    const req: any = {
      params: { projectId },
      headers: {},
      query: { apiKey: clientKey, userToken: aliceToken },
      method: 'GET',
      url: `/api/v1/${projectId}/realtime?apiKey=${clientKey}&userToken=${aliceToken}`,
      originalUrl: `/api/v1/${projectId}/realtime?apiKey=${clientKey}&userToken=${aliceToken}`,
    }
    const res: any = {
      locals: {},
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string) { this.headers[name] = value },
      status(code: number) { this.statusCode = code; return this },
      json(body: unknown) { this.body = body; return this },
    }
    const next = jest.fn()

    await v1AuthMiddleware(req, res, next)

    expect(res.statusCode).toBeUndefined()
    expect(next).toHaveBeenCalled()
    expect(req.v1Context).toMatchObject({ projectId })
    expect(req.v1Context.endUserId).toBeUndefined()
  })
})

describe('a ticket', () => {
  async function ticketFor(url: string, headers: Record<string, string>) {
    const res = await (mintTicket as any)(new NextRequest(url, { method: 'POST', headers }), {
      params: Promise.resolve({ projectId }),
    })
    expect(res.status).toBe(200)
    return (await res.json()) as { ticket: string; endUserId: string | null }
  }

  it('minted with X-User-Token speaks for that user when the stream redeems it', async () => {
    const minted = await ticketFor(`https://backenly.test/api/v1/${projectId}/realtime/ticket`, {
      'x-api-key': clientKey,
      'x-user-token': aliceToken,
    })
    expect(minted.endUserId).toBe(aliceId)
    const redeemed = await redeemRealtimeTicketParam(projectId, minted.ticket)
    expect(redeemed).toMatchObject({ ok: true, claims: { endUserId: aliceId } })
  })

  it('carries no user when the token was only in the URL', async () => {
    const minted = await ticketFor(`https://backenly.test/api/v1/${projectId}/realtime/ticket?userToken=${aliceToken}`, {
      'x-api-key': clientKey,
    })
    expect(minted.endUserId ?? null).toBeNull()
  })
})

describe('Express runtime realtime auth (#1120)', () => {
  function openSse(urlPath: string, headers: Record<string, string> = {}) {
    const frames: Array<Record<string, any>> = []
    let buffer = ''
    const req = http.get(`${runtimeBase}${urlPath}`, { headers })
    req.on('response', (res) => {
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        buffer += chunk
        let at: number
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, at)
          buffer = buffer.slice(at + 2)
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6)))
          }
        }
      })
      res.on('error', () => {})
    })
    req.on('error', () => {})
    const has = async (match: (f: Record<string, any>) => boolean, ms = 5000) => {
      const deadline = Date.now() + ms
      while (Date.now() < deadline) {
        if (frames.some(match)) return true
        await new Promise((r) => setTimeout(r, 25))
      }
      return false
    }
    return { frames, has, close: () => req.destroy() }
  }

  async function mintExpressTicket(query = '', headers: Record<string, string> = {}) {
    const res = await fetch(`${runtimeBase}/api/v1/${projectId}/realtime/ticket${query}`, {
      method: 'POST',
      headers: { 'x-api-key': clientKey, ...headers },
    })
    return { res, body: await res.json() as any }
  }

  it('mints an end-user ticket on POST /realtime/ticket with X-User-Token', async () => {
    const { res, body } = await mintExpressTicket('', { 'x-user-token': aliceToken })
    expect(res.status).toBe(200)
    expect(body.endUserId).toBe(aliceId)
    const redeemed = await redeemRealtimeTicketParam(projectId, body.ticket)
    expect(redeemed).toMatchObject({
      ok: true,
      claims: { endUserId: aliceId, endUserRole: 'user', endUserClaims: { iat: expect.any(Number), exp: expect.any(Number), session: null } },
    })
  })

  it('accepts Authorization: Bearer <endUserJwt> alongside x-api-key on POST /realtime/ticket', async () => {
    const { res, body } = await mintExpressTicket('', { authorization: `Bearer ${bobToken}` })
    expect(res.status).toBe(200)
    expect(body.endUserId).toBe(bobId)
    const redeemed = await redeemRealtimeTicketParam(projectId, body.ticket)
    expect(redeemed).toMatchObject({
      ok: true,
      claims: { endUserId: bobId, endUserRole: 'user', endUserClaims: { iat: expect.any(Number), exp: expect.any(Number), session: null } },
    })
  })

  it('still ignores ?userToken= in the URL on POST /realtime/ticket', async () => {
    const { res, body } = await mintExpressTicket(`?userToken=${aliceToken}`)
    expect(res.status).toBe(200)
    expect(body.endUserId ?? null).toBeNull()
  })

  it('refuses invalid, expired, and blocked end-user tokens on POST /realtime/ticket', async () => {
    const expiredToken = jwt.sign({ userId: aliceId, email: ALICE, projectId, role: 'user', jti: randomUUID() }, jwtSecret, {
      algorithm: 'HS256',
      expiresIn: -10,
    })
    const expired = await mintExpressTicket('', { 'x-user-token': expiredToken })
    expect(expired.res.status).toBe(401)
    expect(expired.res.headers.get('www-authenticate')).toContain('invalid_token')

    const blocked = await mintExpressTicket('', { 'x-user-token': blockedToken })
    expect(blocked.res.status).toBe(403)

    const revokedJti = randomUUID()
    const revokedToken = jwt.sign({ userId: aliceId, email: ALICE, projectId, role: 'user', jti: revokedJti }, jwtSecret, {
      algorithm: 'HS256',
      expiresIn: '1h',
    })
    const schema = `workspace_${projectId}`
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "${schema}"."_token_blacklist" (
        jti TEXT PRIMARY KEY,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
    await prisma.$executeRawUnsafe(
      `INSERT INTO "${schema}"."_token_blacklist" (jti, expires_at) VALUES ($1, NOW() + interval '1 hour')`,
      revokedJti,
    )
    const revoked = await mintExpressTicket('', { 'x-user-token': revokedToken })
    expect(revoked.res.status).toBe(401)
  })

  it('refuses invalid/expired X-User-Token before opening GET /realtime', async () => {
    const expiredToken = jwt.sign({ userId: aliceId, email: ALICE, projectId, role: 'user', jti: randomUUID() }, jwtSecret, {
      algorithm: 'HS256',
      expiresIn: -10,
    })
    const res = await fetch(`${runtimeBase}/api/v1/${projectId}/realtime?table=notes`, {
      headers: { 'x-api-key': clientKey, 'x-user-token': expiredToken },
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('invalid_token')
  })

  it('attaches Alice\'s subscriber identity on GET /realtime via an Express ticket and via X-User-Token header', async () => {
    const { res, body } = await mintExpressTicket('', { 'x-user-token': aliceToken })
    expect(res.status).toBe(200)

    const before = observedSubscribers.length
    const ticketStream = openSse(`/api/v1/${projectId}/realtime?table=notes&ticket=${encodeURIComponent(body.ticket)}`)
    const headerStream = openSse(`/api/v1/${projectId}/realtime?table=notes`, {
      'x-api-key': clientKey,
      'x-user-token': aliceToken,
    })
    try {
      expect(await ticketStream.has((f) => f.type === 'connected')).toBe(true)
      expect(await headerStream.has((f) => f.type === 'connected')).toBe(true)

      const subscribers = observedSubscribers.slice(before)
      expect(subscribers).toHaveLength(2)
      for (const subscriber of subscribers) {
        expect(subscriber).toMatchObject({
          projectId,
          endUserId: aliceId,
          endUserRole: 'user',
          serviceRole: false,
        })
      }

      const schema = `workspace_${projectId}`
      const aliceRowId = randomUUID()
      await executeWithUserContext(
        projectId,
        '',
        true,
        `INSERT INTO "${schema}".notes (id, user_id, title) VALUES ($1::uuid, $2::uuid, 'alice')`,
        [aliceRowId, aliceId],
      )

      expect(await ticketStream.has((f) => f.type === 'insert' && f.data?.id === aliceRowId)).toBe(true)
      expect(await headerStream.has((f) => f.type === 'insert' && f.data?.id === aliceRowId)).toBe(true)
    } finally {
      ticketStream.close()
      headerStream.close()
    }
  })
})

describe('the agent realtime doc', () => {
  const doc = fs.readFileSync(path.join(process.cwd(), 'public', 'docs', 'agents', 'realtime.md'), 'utf8')

  it('points a signed-in stream to a ticket, and promises no user-token query form', () => {
    expect(doc).toContain("A signed-in user's stream needs a ticket: the stream reads no user token from its URL")
    expect(doc).toContain('POST /api/v1/{projectId}/realtime/ticket')
    expect(doc).not.toMatch(/userToken=/)
  })

  it('describes `old` as it is delivered', () => {
    expect(doc).toContain(
      "On an update, `old` carries only the previous row's primary key, unless the stream was opened with a service-role key",
    )
    expect(doc).not.toContain('`old` carries the previous row on updates')
  })
})
