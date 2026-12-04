/**
 * REALTIME FAILS CLOSED FOR A PROJECT WHOSE SECURITY ITS MIGRATIONS MANAGE
 * ======================================================================
 * Realtime delivers a change only if the subscriber could read the row: the
 * row is selected again under the subscriber's claims (lib/realtime/
 * visibility.ts). That check runs as the application's role, which owns (or is
 * a member of the role that owns) a project's tables. A table whose own
 * migrations enable row-level security without forcing it, with policies
 * written TO authenticated (the Supabase way), is not filtered for its owner at
 * all: on such a table every subscriber received every row, another user's
 * included (found before customer-managed security could be switched on,
 * 2026-12-05).
 *
 * Until the check runs under the subscriber's own database role, such a
 * project's changes reach service-role subscribers only. Pinned against a real
 * Postgres and both realtime routes:
 *
 *  1. The row another user wrote, which the project's own policy keeps from
 *     the subscriber, is not delivered; nor is anything else, to any key but a
 *     service-role one, which still receives every change.
 *  2. A stream opened with a publishable key is refused with
 *     REALTIME_NOT_AVAILABLE, by the runtime and by the web service alike.
 *  3. A project whose security Backenly manages is not refused.
 */

import '@/tests/helpers/real-web-standard'
import http from 'http'
import type { AddressInfo } from 'net'
import { randomBytes, randomUUID } from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { listenerHub } from '@/lib/realtime/listener-hub'
import { ensureSessionHelpers } from '@/lib/auth/end-user-sessions'
import { realtimeRefusal, REALTIME_NOT_AVAILABLE, visibleChange, type RealtimeSubscriber } from '@/lib/realtime/visibility'

let ownerId = ''
let customerProject = ''
let managedProject = ''
let customerKey = ''
let managedKey = ''
let server: http.Server
let base = ''

const schemaOf = (projectId: string) => `workspace_${projectId}`
const as = (projectId: string, endUserId: string | null, serviceRole = false): RealtimeSubscriber => ({
  projectId,
  endUserId,
  endUserRole: endUserId ? 'user' : null,
  serviceRole,
})

async function publishableKey(projectId: string): Promise<string> {
  const key = `proj_live_${randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'realtime-fail-closed',
      keyPrefix: key.slice(0, 16),
      keyHash: hashApiKey(key),
      permissions: ['read', 'write'],
      capabilities: [],
      userId: ownerId,
      projectId,
      keyType: 'public',
      scope: 'runtime',
      serviceRole: false,
      rateLimit: 1000,
    },
  })
  return key
}

/** The frames a stream sent before it ended (or until `ms`). */
async function framesFromRuntime(projectId: string, key: string, ms = 5_000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}/api/v1/${projectId}/realtime?apiKey=${key}`, (res) => {
      let text = ''
      const done = () => resolve(text.split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6))))
      const timer = setTimeout(() => {
        req.destroy()
        done()
      }, ms)
      res.on('data', (chunk) => (text += chunk))
      res.on('end', () => {
        clearTimeout(timer)
        done()
      })
    })
    req.on('error', (err: any) => (err?.code === 'ECONNRESET' ? undefined : reject(err)))
  })
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (
    await prisma.user.create({ data: { email: `rt-closed-${randomUUID()}@test.invalid`, name: 'realtime fail closed' }, select: { id: true } })
  ).id
  customerProject = (
    await prisma.project.create({ data: { name: `rt-closed-${randomUUID().slice(0, 8)}`, userId: ownerId, securityMode: 'customer' }, select: { id: true } })
  ).id
  managedProject = (
    await prisma.project.create({ data: { name: `rt-open-${randomUUID().slice(0, 8)}`, userId: ownerId }, select: { id: true } })
  ).id
  customerKey = await publishableKey(customerProject)
  managedKey = await publishableKey(managedProject)

  // The customer's own migration, Supabase-style: row-level security on, not
  // forced, and a policy for authenticated users that shows each their own rows.
  const s = `"${schemaOf(customerProject)}"`
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  END $$`)
  await prisma.$executeRawUnsafe(`CREATE SCHEMA ${s}`)
  await ensureSessionHelpers(prisma, schemaOf(customerProject))
  await prisma.$executeRawUnsafe(`CREATE TABLE ${s}.notes (id uuid PRIMARY KEY, owner text NOT NULL, body text)`)
  await prisma.$executeRawUnsafe(`ALTER TABLE ${s}.notes ENABLE ROW LEVEL SECURITY`)
  await prisma.$executeRawUnsafe(`CREATE POLICY own_read ON ${s}.notes FOR SELECT TO authenticated USING (owner = ${s}.backenly_jwt_claim('sub'))`)
  await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA ${s} TO authenticated`)
  await prisma.$executeRawUnsafe(`GRANT SELECT ON ${s}.notes TO authenticated`)

  // Streams are opened for real; the hub only stands in for the LISTEN connection.
  jest.spyOn(listenerHub, 'subscribe').mockImplementation(async () => ({ ok: true as const, channel: 'test-channel', unsubscribe: () => {} }))
  const { default: app } = await import('@/server/app')
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  jest.restoreAllMocks()
  if (server) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaOf(customerProject)}" CASCADE`).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId: { in: [customerProject, managedProject] } } }).catch(() => {})
  await prisma.project.deleteMany({ where: { id: { in: [customerProject, managedProject] } } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('a change on a customer-managed project', () => {
  it('reaches no subscriber but a service-role one: not the user the project’s own policy keeps it from, nor anyone else', async () => {
    const id = randomUUID()
    await prisma.$executeRawUnsafe(`INSERT INTO "${schemaOf(customerProject)}".notes (id, owner, body) VALUES ($1::uuid, 'user-a', 'a secret')`, id)
    const change = { type: 'insert', table: 'notes', data: { id, owner: 'user-a', body: 'a secret' }, old: null }

    expect(await visibleChange(as(customerProject, 'user-b'), change)).toBeNull()
    expect(await visibleChange(as(customerProject, 'user-a'), change)).toBeNull()
    expect(await visibleChange(as(customerProject, null), change)).toBeNull()
    expect(await visibleChange(as(customerProject, null, true), change)).toBe(change)
  })

  it('refuses a stream opened with any key but a service-role one', async () => {
    expect(await realtimeRefusal(as(customerProject, 'user-b'))).toMatchObject({ type: 'error', code: REALTIME_NOT_AVAILABLE })
    expect(await realtimeRefusal(as(customerProject, null, true))).toBeNull()
  })
})

describe('the realtime routes', () => {
  it('refuse a publishable key’s stream on a customer-managed project in the runtime', async () => {
    const frames = await framesFromRuntime(customerProject, customerKey)
    expect(frames[0]).toMatchObject({ type: 'error', code: REALTIME_NOT_AVAILABLE })
    expect(frames.some((f) => f.type === 'connected')).toBe(false)
  }, 30_000)

  it('refuse it in the web service the same way', async () => {
    const { GET } = await import('@/app/api/v1/[projectId]/realtime/route')
    const res = await GET(new NextRequest(`https://backenly.test/api/v1/${customerProject}/realtime?apiKey=${customerKey}`), {
      params: Promise.resolve({ projectId: customerProject }),
    })
    const text = await res.text()
    const frames = text.split('\n\n').filter((b) => b.startsWith('data: ')).map((b) => JSON.parse(b.slice(6)))
    expect(frames[0]).toMatchObject({ type: 'error', code: REALTIME_NOT_AVAILABLE })
  }, 30_000)

  it('open a stream on a project whose security Backenly manages', async () => {
    const frames = await framesFromRuntime(managedProject, managedKey, 1_500)
    expect(frames[0]).toMatchObject({ type: 'connected', projectId: managedProject })
  }, 30_000)
})
