/**
 * A BUCKET CAN TAKE UPLOADS ONLY FROM THE USERS LISTED IN A TABLE
 * ===============================================================
 *
 * Production QA (2026-11-27, report 32): an agent building a store made the
 * product photo bucket open to every signed-in user, and said why in its
 * report: "Photo uploads aren't admin-only. Any signed-in user can upload to
 * the photo bucket, because Backenly only offers 'any signed-in user' or
 * 'server only' there." A shopper's upload into it returned 200.
 *
 * A bucket's uploads can now be `listed:<table>.<column>`: only the signed-in
 * end users who have a row in that table of the project, their id in that
 * column (lib/storage/upload-access.ts, lib/storage/upload-list.ts).
 *
 *   the rule is refused when it is set if the project has no such table or
 *   column, and nothing changes
 *   a user with a row uploads, by every way an end user uploads; one without
 *   is answered 403 UPLOADS_LISTED_ONLY and nothing is stored
 *   the user is looked up at every upload and at every step of one under way,
 *   so a row removed stops the next step
 *   a service-role key always uploads
 *   once the table or the column is gone, every user is refused in words that
 *   say so (UPLOADS_LIST_MISSING): nobody is let in on a list that is not there
 *   the change is one entry in History, restoring it puts the rule back, and
 *   the console sets and lists the same value
 *
 * Real routes, the real executor and History, a real database, the local
 * storage driver.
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
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomBytes, randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { createProvisionedProject } from '@/lib/projects/provision'
import { createSession } from '@/lib/auth/session'
import { executeAction } from '@/lib/ai/minimal-executor'
import { recoverChange } from '@/lib/changes/recovery'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { storageAdapter } from '@/lib/changes/resources/storage'
import { closeAllWorkspacePools, withWorkspaceTransaction } from '@/lib/services/workspace-pool'
import { rlsSessionParams, rlsSessionSql } from '@/lib/services/rls-session'
import { installChangeLedgerGuard } from '../helpers/change-ledger-guard'

const PROJECT_JWT_SECRET = `bucket-listed-${'u'.repeat(40)}`
const ADMIN = randomUUID()
const SHOPPER = randomUUID()
const RULE = 'listed:admins.user_id'

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

let ownerId = ''
let sessionToken = ''
let projectId = ''
let schema = ''
let publishableKey = ''
let serviceKey = ''

const tokenFor = (userId: string) =>
  jwt.sign({ userId, projectId, role: 'user' }, PROJECT_JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })

const act = (action: string, params: Record<string, unknown>) =>
  executeAction({ action, params } as any, projectId, undefined, 0, undefined, false) as Promise<any>
const bucket = (name: string) => prisma.storageBucket.findFirst({ where: { projectId, name } })
const filesIn = (name: string) => prisma.storageFile.count({ where: { projectId, bucket: { name } } })

/** One statement in the project's schema, as the project itself (the service role's row-level security context). */
async function asProject(sql: string, values: unknown[] = []): Promise<void> {
  await withWorkspaceTransaction(projectId, async (client) => {
    await client.query(rlsSessionSql(), rlsSessionParams({ userId: '', isServiceRole: true, userRole: 'service' }))
    await client.query(sql, values)
  })
}
const list = (userId: string) => asProject(`INSERT INTO "${schema}"."admins" ("user_id") VALUES ($1)`, [userId])
const unlist = (userId: string) => asProject(`DELETE FROM "${schema}"."admins" WHERE "user_id" = $1`, [userId])

/** The subset of a Next request the v1 routes read. */
function req(opts: { method: string; path: string; key: string; userToken?: string; form?: FormData; json?: unknown; query?: string; bytes?: string }): any {
  const headers = new Headers()
  headers.set('x-api-key', opts.key)
  if (opts.userToken) headers.set('x-user-token', opts.userToken)
  if (opts.json !== undefined) headers.set('content-type', 'application/json')
  return {
    method: opts.method,
    url: `http://localhost:3000${opts.path}${opts.query ?? ''}`,
    nextUrl: { pathname: opts.path, searchParams: new URLSearchParams((opts.query ?? '').replace(/^\?/, '')) },
    headers,
    cookies: { get: () => undefined },
    formData: async () => opts.form,
    json: async () => opts.json ?? {},
    text: async () => JSON.stringify(opts.json ?? {}),
    arrayBuffer: async () => new TextEncoder().encode(opts.bytes ?? '').buffer,
  }
}
const params = () => ({ params: Promise.resolve({ projectId }) })
const answer = async (res: any) => ({ status: res.status as number, body: await res.json() })
const codeOf = (body: any) => body?.error?.code ?? body?.code

/** POST /storage/upload, as the SDK sends it. */
async function upload(key: string, bucketName: string, userId?: string) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
  const form = new FormData()
  form.set('file', new File(['hello'], 'note.txt', { type: 'text/plain' }))
  form.set('bucket', bucketName)
  form.set('path', `note-${randomBytes(3).toString('hex')}.txt`)
  return answer(await POST(req({
    method: 'POST', path: `/api/v1/${projectId}/storage/upload`, key, userToken: userId ? tokenFor(userId) : undefined, form,
  }), params()))
}

/** POST /storage/signed-upload. */
async function signedUpload(key: string, bucketName: string, userId?: string) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/signed-upload/route')
  return answer(await POST(req({
    method: 'POST', path: `/api/v1/${projectId}/storage/signed-upload`, key, userToken: userId ? tokenFor(userId) : undefined,
    json: { bucket: bucketName, filename: 'photo.png', contentType: 'image/png', contentLength: 10 },
  }), params()))
}

const MULTIPART = () => `/api/v1/${projectId}/storage/upload-multipart`

/** POST /storage/upload-multipart?action=initiate. */
async function startMultipart(key: string, bucketName: string, userId?: string) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
  return answer(await POST(req({
    method: 'POST', path: MULTIPART(), key, userToken: userId ? tokenFor(userId) : undefined, query: '?action=initiate',
    json: { bucket: bucketName, filename: 'clip.txt', contentType: 'text/plain', contentLength: 11 },
  }), params()))
}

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
  process.env.STORAGE_DRIVER = 'local'
  process.env.STORAGE_DIR = path.join(os.tmpdir(), `.bucket-listed-test-${process.pid}`)
  process.env.STORAGE_SECRET = process.env.STORAGE_SECRET || `t${'0'.repeat(40)}`
  await installChangeLedgerGuard()
  const email = `bucket-listed-${randomUUID()}@test.invalid`
  ownerId = (await prisma.user.create({ data: { email, name: 'Bucket listed' }, select: { id: true } })).id
  sessionToken = (await createSession(ownerId, email, 'user')).token
  const project = await createProvisionedProject({ name: `bucket-listed-${randomUUID().slice(0, 8)}`, userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
  await prisma.project.update({ where: { id: projectId }, data: { jwtSecret: PROJECT_JWT_SECRET } })
  const mk = async (name: string, serviceRole: boolean) => {
    const raw = `${serviceRole ? 'svc' : 'proj'}_live_${randomBytes(24).toString('hex')}`
    await prisma.apiKey.create({
      data: {
        name, keyPrefix: raw.slice(0, 16), keyHash: hashApiKey(raw), permissions: ['read', 'write'], capabilities: [],
        userId: ownerId, projectId, keyType: 'public', scope: 'runtime', serviceRole, rateLimit: 1000,
      },
    })
    return raw
  }
  publishableKey = await mk('publishable', false)
  serviceKey = await mk('server', true)
  const made = await act('CREATE_BUCKET', { bucketName: 'products', isPublic: true })
  expect(made.success).toBe(true)
}, 120_000)

afterAll(async () => {
  await prisma.storageFile.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await closeAllWorkspacePools().catch(() => {})
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(
    `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`,
  ).catch(() => [])
  for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  fs.rmSync(process.env.STORAGE_DIR!, { recursive: true, force: true })
  await closeChangeLockPool()
  process.env.BACKENLY_EDITION = originalEdition
  process.env.ENGINE_MODE = originalEngineMode
})

describe('naming the list', () => {
  it('is refused while the project has no such table, and nothing changes', async () => {
    const set = await act('SET_BUCKET_UPLOADS', { bucketName: 'products', uploads: RULE })
    expect(set.success).toBe(false)
    expect(set.error).toBe('UPLOAD_LIST_NOT_FOUND')
    expect(set.message).toContain('This project has no table "admins"')
    expect((await bucket('products'))?.uploadPolicy).toBe('server_only')

    const made = await act('CREATE_BUCKET', { bucketName: 'banners', uploads: RULE })
    expect(made.success).toBe(false)
    expect(made.error).toBe('UPLOAD_LIST_NOT_FOUND')
    expect(await bucket('banners')).toBeNull()
  }, 60_000)

  it('is refused for a column the table does not have, and for a rule that names neither', async () => {
    const table = await act('CREATE_TABLE', {
      tableName: 'admins', asWritten: true, noAutoProvision: true, columns: [{ name: 'user_id', type: 'UUID', sqlType: 'uuid' }],
    })
    expect(table.success).toBe(true)

    const wrongColumn = await act('SET_BUCKET_UPLOADS', { bucketName: 'products', uploads: 'listed:admins.member' })
    expect(wrongColumn.success).toBe(false)
    expect(wrongColumn.error).toBe('UPLOAD_LIST_NOT_FOUND')
    expect(wrongColumn.message).toContain('Table "admins" has no column "member"')

    for (const malformed of ['listed', 'listed:admins', 'listed:admins.user_id.extra', 'listed:ad mins.user_id', 'listed:admins."user_id"']) {
      const refused = await act('SET_BUCKET_UPLOADS', { bucketName: 'products', uploads: malformed })
      expect(refused.success).toBe(false)
      expect(refused.error).toBe('UNKNOWN_UPLOADS_RULE')
      expect(refused.message).toContain('listed:admins.user_id')
    }
    expect((await bucket('products'))?.uploadPolicy).toBe('server_only')
  }, 120_000)

  it('is taken once the table and column are there, and the answer says who may upload', async () => {
    const set = await act('SET_BUCKET_UPLOADS', { bucketName: 'products', uploads: RULE })
    expect(set.success).toBe(true)
    expect(set.data).toMatchObject({ bucketName: 'products', uploads: RULE })
    expect(set.message).toContain('only signed-in users with a row in admins (their id in user_id) can upload into it')
    expect((await bucket('products'))?.uploadPolicy).toBe(RULE)

    const buckets = await act('LIST_BUCKETS', {})
    expect(buckets.message).toContain(`uploads: ${RULE}`)
  }, 60_000)

  it('makes a bucket with the rule, and its creation says who may upload and how', async () => {
    const made = await act('CREATE_BUCKET', { bucketName: 'banners', isPublic: true, uploads: RULE })
    expect(made.success).toBe(true)
    expect(made.data).toMatchObject({ bucketName: 'banners', uploads: RULE })
    expect(made.message).toContain('Only signed-in users with a row in admins (their id in user_id) can upload into banners')
    expect(made.message).toContain('Upload from the app as a signed-in user who has a row in admins')
    expect((await bucket('banners'))?.uploadPolicy).toBe(RULE)
  }, 60_000)
})

describe('a bucket whose uploads are listed in a table', () => {
  it('takes the upload of a user with a row in it, by every way an end user uploads', async () => {
    await list(ADMIN)
    const form = await upload(publishableKey, 'products', ADMIN)
    expect(form.status).toBe(200)
    const row = await prisma.storageFile.findUnique({ where: { id: form.body.data.id }, select: { uploadedBy: true } })
    expect(row?.uploadedBy).toBe(ADMIN)
    expect((await signedUpload(publishableKey, 'products', ADMIN)).status).toBe(200)
    expect((await startMultipart(publishableKey, 'products', ADMIN)).status).toBe(200)
  }, 60_000)

  it('refuses a signed-in user with no row in it, the same ways, and stores nothing of theirs', async () => {
    const before = await filesIn('products')
    const form = await upload(publishableKey, 'products', SHOPPER)
    expect(form.status).toBe(403)
    expect(codeOf(form.body)).toBe('UPLOADS_LISTED_ONLY')
    expect(form.body.error.message).toBe(
      'Bucket "products" takes uploads only from users with a row in admins (their id in user_id), and from your app\'s server. This user has no such row.',
    )

    const signed = await signedUpload(publishableKey, 'products', SHOPPER)
    expect(signed.status).toBe(403)
    expect(codeOf(signed.body)).toBe('UPLOADS_LISTED_ONLY')

    const multipart = await startMultipart(publishableKey, 'products', SHOPPER)
    expect(multipart.status).toBe(403)
    expect(codeOf(multipart.body)).toBe('UPLOADS_LISTED_ONLY')

    expect(await filesIn('products')).toBe(before)
  }, 60_000)

  it('takes the upload of a server with a service-role key, whoever is listed', async () => {
    expect((await upload(serviceKey, 'products')).status).toBe(200)
  })

  it('looks the user up at every upload: a row added lets the next one in, and a row removed stops it', async () => {
    await list(SHOPPER)
    expect((await upload(publishableKey, 'products', SHOPPER)).status).toBe(200)
    await unlist(SHOPPER)
    const again = await upload(publishableKey, 'products', SHOPPER)
    expect(again.status).toBe(403)
    expect(codeOf(again.body)).toBe('UPLOADS_LISTED_ONLY')
  }, 60_000)

  it('follows the list at each step of a multipart upload under way', async () => {
    const { POST, PUT } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
    await list(SHOPPER)
    const started = await startMultipart(publishableKey, 'products', SHOPPER)
    expect(started.status).toBe(200)
    const uploadId = started.body.data.uploadId as string
    const part = async () => answer(await PUT(req({
      method: 'PUT', path: MULTIPART(), key: publishableKey, userToken: tokenFor(SHOPPER), bytes: 'hello world',
      query: `?action=upload&uploadId=${uploadId}&partNumber=1&totalParts=1`,
    }), params()))
    expect((await part()).status).toBe(200)

    await unlist(SHOPPER)
    const refusedPart = await part()
    expect(refusedPart.status).toBe(403)
    expect(codeOf(refusedPart.body)).toBe('UPLOADS_LISTED_ONLY')
    const complete = await answer(await POST(req({
      method: 'POST', path: MULTIPART(), key: publishableKey, userToken: tokenFor(SHOPPER),
      query: `?action=complete&uploadId=${uploadId}&totalParts=1`,
    }), params()))
    expect(complete.status).toBe(403)
    expect(codeOf(complete.body)).toBe('UPLOADS_LISTED_ONLY')
  }, 60_000)

  it('confirms a signed upload only for a user still in the list', async () => {
    const { POST } = await import('@/app/api/v1/[projectId]/storage/confirm-upload/route')
    const products = await bucket('products')
    const pending = await prisma.storageFile.create({
      data: {
        bucketId: products!.id, projectId, name: 'photo.png', path: `projects/${projectId}/buckets/products/${randomUUID()}/photo.png`,
        size: BigInt(10), mimeType: 'image/png', isPublic: false, uploadedBy: SHOPPER,
        metadata: { uploadId: randomUUID(), status: 'pending' },
      },
    })
    const confirm = async () =>
      answer(await POST(req({
        method: 'POST', path: `/api/v1/${projectId}/storage/confirm-upload`, key: publishableKey, userToken: tokenFor(SHOPPER), json: { fileId: pending.id },
      }), params()))
    const unlisted = await confirm()
    expect(unlisted.status).toBe(403)
    expect(codeOf(unlisted.body)).toBe('UPLOADS_LISTED_ONLY')
    expect(((await prisma.storageFile.findUnique({ where: { id: pending.id } }))!.metadata as any).status).toBe('pending')
  })
})

describe('a list that is no longer there', () => {
  it('refuses every user in words that say so, and still takes the server’s upload', async () => {
    await asProject(`ALTER TABLE "${schema}"."admins" RENAME COLUMN "user_id" TO "member_id"`)
    try {
      const listed = await upload(publishableKey, 'products', ADMIN)
      expect(listed.status).toBe(403)
      expect(codeOf(listed.body)).toBe('UPLOADS_LIST_MISSING')
      expect(listed.body.error.message).toContain(
        'Bucket "products" takes uploads only from users listed in admins.user_id, and this project has no such table or column now, so no user can upload into it.',
      )
      expect(listed.body.error.message).toContain('storage { action: "set_uploads", bucketName: "products", uploads: "listed:<table>.<column>" }')
      expect((await upload(serviceKey, 'products')).status).toBe(200)
    } finally {
      await asProject(`ALTER TABLE "${schema}"."admins" RENAME COLUMN "member_id" TO "user_id"`)
    }
    expect((await upload(publishableKey, 'products', ADMIN)).status).toBe(200)
  }, 60_000)
})

describe('changing who may upload', () => {
  it('is one entry in History, and restoring it puts the list back', async () => {
    const changed = await act('SET_BUCKET_UPLOADS', { bucketName: 'banners', uploads: 'server_only' })
    expect(changed.success).toBe(true)
    expect(changed.change?.id).toBeTruthy()
    expect((await upload(publishableKey, 'banners', ADMIN)).status).toBe(403)

    const restored = await recoverChange(projectId, changed.change.id, { mode: 'manual', actorUserId: ownerId, acknowledged: null })
    expect(restored).toMatchObject({ ok: true, status: 'restored' })
    expect((await bucket('banners'))?.uploadPolicy).toBe(RULE)
    expect((await upload(publishableKey, 'banners', ADMIN)).status).toBe(200)
    expect((await upload(publishableKey, 'banners', SHOPPER)).status).toBe(403)
  }, 120_000)

  it('records the rule with the list it names', async () => {
    const banners = await bucket('banners')
    expect((await storageAdapter.capture(projectId))[`bucket:${banners!.id}`].fields).toMatchObject({ uploadPolicy: RULE })
  })

  it('is offered by the console, which lists the rule, sets it, and refuses a list the project does not have', async () => {
    // A bucket the console has not touched, so this is its one governed change here.
    const covers = await prisma.storageBucket.create({ data: { projectId, name: 'covers', uploadPolicy: 'server_only' } })
    const { PATCH } = await import('@/app/api/storage/buckets/[bucketId]/route')
    const { GET } = await import('@/app/api/storage/buckets/route')
    const patch = async (body: unknown) =>
      answer(await PATCH(consoleReq('PATCH', `/api/storage/buckets/${covers.id}`, body), { params: Promise.resolve({ bucketId: covers.id }) }))

    const listedNow = await answer(await GET(consoleReq('GET', '/api/storage/buckets')))
    expect(listedNow.status).toBe(200)
    expect(listedNow.body.buckets.find((b: any) => b.name === 'products')).toMatchObject({ uploads: RULE })
    expect(listedNow.body.buckets.find((b: any) => b.name === 'covers')).toMatchObject({ uploads: 'server_only' })

    const ghosts = await patch({ uploads: 'listed:ghosts.user_id' })
    expect(ghosts.status).toBe(422)
    expect(ghosts.body.code).toBe('UPLOAD_LIST_NOT_FOUND')
    expect(ghosts.body.error).toContain('This project has no table "ghosts"')

    const bad = await patch({ uploads: 'listed:admins' })
    expect(bad.status).toBe(400)
    expect(bad.body.code).toBe('UNKNOWN_UPLOADS_RULE')
    expect((await bucket('covers'))?.uploadPolicy).toBe('server_only')

    const set = await patch({ uploads: RULE })
    expect(set.status).toBe(200)
    expect(set.body.bucket).toMatchObject({ name: 'covers', uploads: RULE })
    expect((await bucket('covers'))?.uploadPolicy).toBe(RULE)
  }, 120_000)
})
