/**
 * Agents and the console set which files a bucket takes.
 *
 * Production audit (2026-12-05, S2): every bucket, the SDK's default one
 * included, took files up to 10 MB of .jpg .jpeg .png .gif .webp .pdf .txt
 * .csv, and nothing could change that: create_bucket took no type or size,
 * list_buckets showed none, the console offered none (its route took the raw
 * columns unchecked). A 12 MB photo was refused 413 PLAN_LIMIT_EXCEEDED,
 * though no plan has a per-file limit.
 *
 * Real routes, the real executor and History, a real database, the local
 * storage driver.
 */
// The plan's storage, in MB: unlimited unless a case sets it.
let mockMaxFileStorageMb: number | null = null
jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER', maxFileStorageMb: mockMaxFileStorageMb }) }
})
jest.mock('@/lib/postgrest/registration', () => {
  const actual = jest.requireActual('@/lib/postgrest/registration')
  return {
    ...actual,
    registerSchemaByName: async (schema: string) => ({ registered: true, schema }),
    ensureSchemaRegistered: async (projectId: string) => ({ registered: true, schema: `workspace_${projectId}` }),
    unregisterSchema: async () => {},
  }
})
let mockSessionToken = ''
jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'auth-token' && mockSessionToken ? { value: mockSessionToken } : undefined),
  }),
  headers: async () => new Map<string, string>(),
}))

import '@/tests/helpers/real-web-standard'
import os from 'os'
import path from 'path'
import { randomBytes, randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { createProvisionedProject } from '@/lib/projects/provision'
import { createSession } from '@/lib/auth/session'
import { executeAction } from '@/lib/ai/minimal-executor'
import { closeChangeLockPool } from '@/lib/changes/lock'

const MB = 1024 * 1024
const env = { BACKENLY_EDITION: process.env.BACKENLY_EDITION, ENGINE_MODE: process.env.ENGINE_MODE }
let ownerId = ''
let sessionToken = ''
let projectId = ''
let schema = ''
let serviceKey = ''

const act = (action: string, params: Record<string, unknown>) =>
  executeAction({ action, params } as any, projectId, undefined, 0, undefined, false) as Promise<any>
const bucket = (name: string) => prisma.storageBucket.findFirst({ where: { projectId, name } })

async function upload(bucketName: string, name: string, type: string, bytes: number | string = 'hello') {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
  const { NextRequest } = await import('next/server')
  const form = new FormData()
  form.set('file', new File([typeof bytes === 'number' ? Buffer.alloc(bytes) : bytes], name, { type }))
  form.set('bucket', bucketName)
  form.set('path', name)
  const res = await POST(
    new NextRequest(`http://localhost:3000/api/v1/${projectId}/storage/upload`, { method: 'POST', headers: { 'x-api-key': serviceKey }, body: form }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

/** The console's own request: a signed-in platform session, for this project. */
function consoleReq(method: string, url: string, body?: unknown): any {
  mockSessionToken = sessionToken
  const headers: Record<string, string> = { authorization: `Bearer ${sessionToken}`, 'content-type': 'application/json', 'x-project-id': projectId }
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
async function consolePatch(bucketId: string, body: unknown) {
  const { PATCH } = await import('@/app/api/storage/buckets/[bucketId]/route')
  const res = await PATCH(consoleReq('PATCH', `/api/storage/buckets/${bucketId}`, body), { params: Promise.resolve({ bucketId }) })
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  process.env.STORAGE_DRIVER = 'local'
  process.env.STORAGE_DIR = path.join(os.tmpdir(), `.bucket-file-rules-${process.pid}`)
  process.env.STORAGE_SECRET = process.env.STORAGE_SECRET || `t${'0'.repeat(40)}`
  const email = `bucket-file-rules-${randomUUID()}@test.invalid`
  ownerId = (await prisma.user.create({ data: { email, name: 'Bucket file rules' }, select: { id: true } })).id
  sessionToken = (await createSession(ownerId, email, 'user')).token
  const project = await createProvisionedProject({ name: `bucket-file-rules-${randomUUID().slice(0, 8)}`, userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
  const raw = 'svc_' + 'live_' + randomBytes(24).toString('hex')
  await prisma.apiKey.create({
    data: {
      name: 'server', keyPrefix: raw.slice(0, 16), keyHash: hashApiKey(raw), permissions: ['read', 'write'], capabilities: [],
      userId: ownerId, projectId, keyType: 'public', scope: 'runtime', serviceRole: true, rateLimit: 1000,
    },
  })
  serviceKey = raw
}, 240_000)

afterAll(async () => {
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool().catch(() => {})
  process.env.BACKENLY_EDITION = env.BACKENLY_EDITION
  process.env.ENGINE_MODE = env.ENGINE_MODE
})

describe('an agent sets the rules', () => {
  it('create_bucket takes allowedTypes and maxFileSizeMb, and answers the rules it made', async () => {
    const r = await act('CREATE_BUCKET', { bucketName: 'docs', allowedTypes: ['application/pdf', 'image/*'], maxFileSizeMb: 25 })
    expect(r.success).toBe(true)
    const row = await bucket('docs')
    expect([...row!.allowedMimeTypes].sort()).toEqual(['application/pdf', 'image/*'])
    expect(row!.allowedExtensions).toEqual([])
    expect(Number(row!.maxFileSizeBytes)).toBe(25 * MB)
    expect(r.data.rules).toMatchObject({ allowedTypes: ['application/pdf', 'image/*'], maxFileSizeMb: 25 })
    expect(r.message).toContain('up to 25 MB')
  }, 120_000)

  it('a bucket made without rules says the defaults it takes, and how to change them', async () => {
    const r = await act('CREATE_BUCKET', { bucketName: 'plain' })
    expect(r.success).toBe(true)
    expect(r.message).toContain('up to 10 MB of image/jpeg')
    expect(r.message).toContain('set_file_rules')
  }, 120_000)

  it('refuses a rule that is not one, and makes nothing', async () => {
    const bad = await act('CREATE_BUCKET', { bucketName: 'bad', allowedTypes: ['images'] })
    expect(bad).toMatchObject({ success: false, error: 'INVALID_FILE_RULES' })
    const huge = await act('CREATE_BUCKET', { bucketName: 'bad', maxFileSizeMb: 5000 })
    expect(huge).toMatchObject({ success: false, error: 'INVALID_FILE_RULES' })
    expect(await bucket('bad')).toBeNull()
  }, 120_000)

  it('set_file_rules changes a bucket in one History entry, and list_buckets shows the rules', async () => {
    const before = await prisma.backendChange.count({ where: { projectId } })
    const r = await act('SET_BUCKET_FILE_RULES', { bucketName: 'plain', allowedTypes: ['application/json'], maxFileSizeMb: 1 })
    expect(r.success).toBe(true)
    const row = await bucket('plain')
    expect(row!.allowedMimeTypes).toEqual(['application/json'])
    expect(row!.allowedExtensions).toEqual([])
    expect(Number(row!.maxFileSizeBytes)).toBe(MB)
    expect(await prisma.backendChange.count({ where: { projectId } })).toBe(before + 1)
    const list = await act('LIST_BUCKETS', {})
    expect(list.data.buckets.find((b: any) => b.name === 'plain').rules).toMatchObject({ allowedTypes: ['application/json'], maxFileSizeMb: 1 })
    expect(list.message).toContain('takes files up to 1 MB of application/json')
  }, 120_000)
})

describe('uploads meet the rules', () => {
  it('a type/* family takes any image, and nothing outside the list', async () => {
    expect((await upload('docs', 'photo.heic', 'image/heic')).status).toBe(200)
    const refused = await upload('docs', 'notes.txt', 'text/plain')
    expect(refused.status).toBe(400)
    expect(refused.body.error.details).toEqual({ reason: 'MIME_TYPE_NOT_ALLOWED' })
  }, 60_000)

  it('a file over the bucket’s own size is FILE_TOO_LARGE, not a plan limit', async () => {
    await prisma.storageBucket.create({ data: { name: 'small', projectId, maxFileSizeBytes: BigInt(1024), allowedExtensions: [], allowedMimeTypes: [], uploadPolicy: 'server_only' } })
    const res = await upload('small', 'data.json', 'application/json', 4096)
    expect(res.status).toBe(413)
    expect(res.body.error).toMatchObject({ code: 'FILE_TOO_LARGE', details: { reason: 'FILE_TOO_LARGE' } })
  }, 60_000)

  it('a full storage quota is the plan’s limit: 413 PLAN_LIMIT_EXCEEDED', async () => {
    // A plan whose storage this account has already filled.
    mockMaxFileStorageMb = 0
    try {
      const res = await upload('docs', 'photo.png', 'image/png')
      expect(res.status).toBe(413)
      expect(res.body.error.code).toBe('PLAN_LIMIT_EXCEEDED')
    } finally {
      mockMaxFileStorageMb = null
    }
  }, 60_000)
})

describe('the console sets the rules', () => {
  it('as an agent gives them, and the bucket list carries them', async () => {
    const docs = await bucket('docs')
    const res = await consolePatch(docs!.id, { allowedTypes: ['video/*'], maxFileSizeMb: 500 })
    expect(res.status).toBe(200)
    expect(res.body.bucket.rules).toMatchObject({ allowedTypes: ['video/*'], maxFileSizeMb: 500 })
    const { GET } = await import('@/app/api/storage/buckets/route')
    const list = await GET(consoleReq('GET', '/api/storage/buckets'))
    const listed = (await list.json()).buckets.find((b: any) => b.name === 'docs')
    expect(listed.rules).toMatchObject({ allowedTypes: ['video/*'], maxFileSizeMb: 500 })
  }, 60_000)

  it('refuses raw columns of the wrong shape with 400, changing nothing', async () => {
    const docs = await bucket('docs')
    for (const body of [{ allowedMimeTypes: 'image/png' }, { maxFileSizeBytes: -5 }, { allowedExtensions: ['png'] }, { allowedTypes: ['not a type'] }]) {
      const res = await consolePatch(docs!.id, body)
      expect({ body, status: res.status, code: res.body.code }).toEqual({ body, status: 400, code: 'INVALID_FILE_RULES' })
    }
    expect((await bucket('docs'))!.allowedMimeTypes).toEqual(['video/*'])
  }, 60_000)
})
