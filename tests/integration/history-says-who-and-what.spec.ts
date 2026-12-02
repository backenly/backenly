/**
 * HISTORY SAYS WHO MADE A CHANGE, WHAT WAS ASKED FOR, AND WHERE IT BELONGS
 * ========================================================================
 *
 * Production QA (2026-11-27, report 78), three labels in History:
 *
 *   1. Both bucket changes made in the console said they were made by
 *      Backenly. The storage routes authorize through withTenantIsolation,
 *      which resolved the person and told the ledger nobody.
 *   2. A table drop's details said "Asked for: DROP_TABLE reviews": the
 *      executor's own name for the action, shown as it is stored.
 *   3. "Turned on email and password sign-in" was filed under Database, not
 *      Auth: all the checkpoint sees of it is a users table.
 *
 * The real console route with a real session, the real executor and ledger, a
 * real database.
 */

jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'SANDBOX', logRetentionDays: 7 }) }
})
// No PostgREST runs beside the tests; registering a schema with it is not what
// these cases are about.
jest.mock('@/lib/postgrest/registration', () => {
  const actual = jest.requireActual('@/lib/postgrest/registration')
  return {
    ...actual,
    registerSchemaByName: async (schema: string) => ({ registered: true, schema }),
    ensureSchemaRegistered: async (projectId: string) => ({ registered: true, schema: `workspace_${projectId}` }),
    unregisterSchema: async () => {},
  }
})
// The console's routes read the session through next/headers, which only a
// real Next request carries. The session behind the token is a real row.
let mockSessionToken = ''
jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'auth-token' && mockSessionToken ? { value: mockSessionToken } : undefined),
  }),
  headers: async () => new Map<string, string>(),
}))

import '@/tests/helpers/real-web-standard'
import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { createSession } from '@/lib/auth/session'
import { executeAction } from '@/lib/ai/minimal-executor'
import { getChange, listChanges } from '@/lib/changes/history'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { installChangeLedgerGuard } from '../helpers/change-ledger-guard'

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

let ownerId = ''
let sessionToken = ''
let projectId = ''
let schema = ''

const act = (action: string, params: Record<string, unknown>) =>
  executeAction({ action, params } as any, projectId, undefined, 0, undefined, false) as Promise<any>

/** The console's own request: a signed-in platform session, for this project. */
function consoleReq(method: string, url: string, body?: unknown): any {
  mockSessionToken = sessionToken
  const headers: Record<string, string> = {
    authorization: `Bearer ${sessionToken}`,
    'content-type': 'application/json',
    'x-project-id': projectId,
  }
  return {
    method,
    url: `http://localhost:3000${url}`,
    nextUrl: new URL(`http://localhost:3000${url}`),
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    cookies: { get: () => undefined },
    json: async () => body ?? {},
    clone() {
      return this
    },
  }
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  await installChangeLedgerGuard()
  const email = `history-labels-${randomUUID()}@test.invalid`
  ownerId = (await prisma.user.create({ data: { email, name: 'Priya Shah' }, select: { id: true } })).id
  sessionToken = (await createSession(ownerId, email, 'user')).token
  const project = await createProvisionedProject({ name: `history-labels-${randomUUID().slice(0, 8)}`, userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
}, 120_000)

afterAll(async () => {
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(
    `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`,
  ).catch(() => [])
  for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
  process.env.BACKENLY_EDITION = originalEdition
  process.env.ENGINE_MODE = originalEngineMode
})

describe('a change made in the console', () => {
  it('is recorded as the person’s, not Backenly’s: a bucket’s settings', async () => {
    const bucket = await prisma.storageBucket.create({ data: { projectId, name: 'photos', uploadPolicy: 'server_only' } })
    const { PATCH } = await import('@/app/api/storage/buckets/[bucketId]/route')
    const res: any = await PATCH(
      consoleReq('PATCH', `/api/storage/buckets/${bucket.id}`, { uploads: 'signed_in' }),
      { params: Promise.resolve({ bucketId: bucket.id }) },
    )
    expect(res.status).toBe(200)

    const { changes } = await listChanges(projectId)
    expect(changes[0].summary).toBe('Changed bucket photos: upload policy')
    expect(changes[0].source).toBe('dashboard')
    expect(changes[0].actor).toMatchObject({ type: 'person', label: 'Priya Shah', userId: ownerId })
    const row = await prisma.backendChange.findUniqueOrThrow({ where: { id: changes[0].id } })
    expect(row).toMatchObject({ source: 'dashboard', actorUserId: ownerId })
  }, 120_000)
})

describe('what was asked for', () => {
  it('is in words where History shows it, and as the executor wrote it where it is stored', async () => {
    expect((await act('CREATE_TABLE', { tableName: 'reviews', columns: [{ name: 'body', type: 'text' }] })).success).toBe(true)
    const dropped = await act('DROP_TABLE', { tableName: 'reviews', confirmed: true })
    expect(dropped.success).toBe(true)
    expect(dropped.change?.id).toBeTruthy()

    const row = await prisma.backendChange.findUniqueOrThrow({ where: { id: dropped.change.id } })
    expect(row.title).toBe('DROP_TABLE reviews')

    const listed = (await listChanges(projectId)).changes.find((c) => c.id === dropped.change.id)!
    expect(listed.title).toBe('Drop table reviews')
    expect((await getChange(projectId, dropped.change.id))!.title).toBe('Drop table reviews')
  }, 180_000)
})

describe('turning on sign-in', () => {
  it('is filed under Auth as well as Database, and the Auth filter finds it', async () => {
    const on = await act('ENABLE_AUTH', {})
    expect(on.success).toBe(true)
    expect(on.change?.id).toBeTruthy()

    const row = await prisma.backendChange.findUniqueOrThrow({ where: { id: on.change.id } })
    expect(row.summary).toBe('Turned on email and password sign-in')
    expect([...row.resources].sort()).toEqual(['auth', 'database'])

    const underAuth = await listChanges(projectId, { resource: 'auth' })
    expect(underAuth.changes.map((c) => c.id)).toContain(on.change.id)
    // Nothing else here is an Auth change: the bucket and the table are not.
    expect(underAuth.changes.map((c) => c.id)).toEqual([on.change.id])
  }, 180_000)
})
