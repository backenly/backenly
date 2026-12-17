/**
 * STORAGE FROM THE APP'S SERVER: LINK LIFETIMES, BATCH SIGNING, NO OVERWRITES,
 * CHECKSUMS AND THE PROJECT'S OWN RECORD OF ITS FILES
 * ==========================================================================
 *
 *   - a private file's link lasts what the caller asked (60 s works at 59 s and
 *     not at 61 s), longer than the default only for a server key or the
 *     file's uploader;
 *   - POST /storage/sign signs many links for a service-role key and refuses a
 *     public key;
 *   - an `exact` upload, or one into a bucket that refuses overwrites, never
 *     takes a name another file holds, on the form upload, the signed upload
 *     and the multipart upload, including two uploads racing for one name;
 *   - the bytes' SHA-256 is recorded, and a declared one that does not match
 *     is refused;
 *   - two signed uploads whose claims on one name both ran out, confirming
 *     at once: exactly one is stored;
 *   - a customer-managed project keeps storage_objects in its own schema,
 *     matching every upload, delete, restore and removal, reconciled when it
 *     drifts, with row-level security on and its rows lockable by a function;
 *     a storage_objects table the project made itself is never written or
 *     reconciled, and is captured like any of its tables;
 *   - owner_only refuses other users.
 *
 * Real routes, a real database, the local storage driver.
 */

process.env.STORAGE_DRIVER = 'local'
// Long enough to sign links (lib/auth/jwt-secret.ts). process.env is shared by the
// suites of one worker, so one an earlier suite set too short is replaced too.
if ((process.env.STORAGE_SECRET ?? '').length < 32) process.env.STORAGE_SECRET = `storage-objects-suite-${'s'.repeat(32)}`

import '@/tests/helpers/real-web-standard'
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto, { randomBytes, randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { clearStorageObjectsCache, reconcileStorageObjects } from '@/lib/storage/object-metadata'
import { SIGNED_UPLOAD_CLAIM_MS } from '@/lib/storage/object-claims'
import { readCatalog } from '@/lib/changes/catalog'
import { directAccessRoleNames } from '@/lib/services/direct-access'

jest.setTimeout(120_000)

const PROJECT_SECRET = `storage-objects-${'s'.repeat(40)}`
const STORAGE_DIR = path.join(os.tmpdir(), `.storage-objects-test-${process.pid}`)
process.env.STORAGE_DIR = STORAGE_DIR

let ownerId = ''
let projectId = ''
let customerProjectId = ''
let foreignProjectId = ''
let serviceKey = ''
let publicKey = ''
let customerServiceKey = ''

const tokenFor = (userId: string, project = projectId) =>
  jwt.sign({ userId, projectId: project, role: 'user' }, PROJECT_SECRET, { algorithm: 'HS256', expiresIn: '1h' })

/** The subset of a Next request the v1 routes read. */
function req(opts: { method: string; path: string; key: string; userToken?: string; form?: FormData; json?: unknown; query?: string; headers?: Record<string, string> }): any {
  const headers = new Headers()
  headers.set('x-api-key', opts.key)
  if (opts.userToken) headers.set('x-user-token', opts.userToken)
  if (opts.json !== undefined) headers.set('content-type', 'application/json')
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers.set(k, v)
  return {
    method: opts.method,
    url: `http://localhost:3000${opts.path}${opts.query ?? ''}`,
    nextUrl: { pathname: opts.path, searchParams: new URLSearchParams((opts.query ?? '').replace(/^\?/, '')) },
    headers,
    cookies: { get: () => undefined },
    formData: async () => opts.form,
    json: async () => opts.json ?? {},
    text: async () => JSON.stringify(opts.json ?? {}),
  }
}
const params = (project: string, extra: Record<string, string> = {}) => ({ params: Promise.resolve({ projectId: project, ...extra }) })
const answer = async (res: any) => ({ status: res.status as number, body: await res.json() })
const codeOf = (body: any) => body?.error?.code ?? body?.code

async function upload(opts: {
  project?: string
  key?: string
  bucket?: string
  path: string
  bytes?: string
  exact?: boolean
  userToken?: string
  checksum?: string
}) {
  const project = opts.project ?? projectId
  const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
  const form = new FormData()
  form.set('file', new File([opts.bytes ?? 'hello'], 'x.txt', { type: 'text/plain' }))
  form.set('bucket', opts.bucket ?? 'reviews')
  form.set('path', opts.path)
  if (opts.exact) form.set('exact', 'true')
  return answer(
    await POST(
      req({
        method: 'POST',
        path: `/api/v1/${project}/storage/upload`,
        key: opts.key ?? serviceKey,
        userToken: opts.userToken,
        form,
        headers: opts.checksum ? { 'x-amz-checksum-sha256': opts.checksum } : {},
      }),
      params(project),
    ),
  )
}

async function fileInfo(fileId: string, opts: { key?: string; expiresIn?: number; userToken?: string; project?: string } = {}) {
  const project = opts.project ?? projectId
  const { GET } = await import('@/app/api/v1/[projectId]/storage/files/[fileId]/route')
  return answer(
    await GET(
      req({
        method: 'GET',
        path: `/api/v1/${project}/storage/files/${fileId}`,
        key: opts.key ?? serviceKey,
        userToken: opts.userToken,
        query: opts.expiresIn !== undefined ? `?expiresIn=${opts.expiresIn}` : '',
      }),
      params(project, { fileId }),
    ),
  )
}

async function download(fileId: string, token: string): Promise<number> {
  const { GET } = await import('@/app/api/storage/files/[fileId]/download/route')
  const url = `http://localhost:3000/api/storage/files/${fileId}/download?token=${encodeURIComponent(token)}`
  const request: any = {
    method: 'GET',
    url,
    nextUrl: new URL(url),
    headers: new Headers(),
    cookies: { get: () => undefined },
  }
  const res = await GET(request, { params: Promise.resolve({ fileId }) } as any)
  return res.status
}

const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest('base64')

async function makeKey(project: string, serviceRole: boolean): Promise<string> {
  const raw = `${serviceRole ? 'svc' : 'proj'}_live_${randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: `storage-objects-${serviceRole ? 'service' : 'public'}`,
      keyPrefix: raw.slice(0, 16),
      permissions: ['read', 'write', 'admin'],
      capabilities: [],
      userId: ownerId,
      projectId: project,
      keyType: 'public',
      serviceRole,
      keyHash: hashApiKey(raw),
    },
  })
  return raw
}

beforeAll(async () => {
  fs.mkdirSync(STORAGE_DIR, { recursive: true })
  ownerId = (await prisma.user.create({ data: { email: `storage-objects-${randomUUID()}@example.test`, name: 'owner' } })).id
  projectId = (await prisma.project.create({ data: { name: 'storage-objects', userId: ownerId, jwtSecret: PROJECT_SECRET } })).id
  customerProjectId = (
    await prisma.project.create({ data: { name: 'storage-objects-customer', userId: ownerId, jwtSecret: PROJECT_SECRET, securityMode: 'customer' } })
  ).id
  for (const id of [projectId, customerProjectId]) {
    await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "workspace_${id}"`)
    await prisma.storageBucket.create({ data: { name: 'reviews', projectId: id, isPublic: false, accessPolicy: 'private', uploadPolicy: 'signed_in' } })
  }
  await prisma.storageBucket.create({ data: { name: 'immutable', projectId, isPublic: false, accessPolicy: 'private', overwriteStrategy: 'deny' } })
  await prisma.storageBucket.create({ data: { name: 'mine', projectId, isPublic: false, accessPolicy: 'owner_only', uploadPolicy: 'signed_in' } })
  serviceKey = await makeKey(projectId, true)
  publicKey = await makeKey(projectId, false)
  customerServiceKey = await makeKey(customerProjectId, true)
}, 120_000)

afterEach(() => {
  jest.restoreAllMocks()
  clearStorageObjectsCache()
})

afterAll(async () => {
  for (const id of [projectId, customerProjectId, foreignProjectId].filter(Boolean)) {
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${id}" CASCADE`).catch(() => {})
    // The owner role the lock test made, once nothing of the schema depends on it.
    if (id) await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${directAccessRoleNames(id).owner}"`).catch(() => {})
    await prisma.storageFile.deleteMany({ where: { projectId: id } }).catch(() => {})
    await prisma.storageBucket.deleteMany({ where: { projectId: id } }).catch(() => {})
    await prisma.apiKey.deleteMany({ where: { projectId: id } }).catch(() => {})
  }
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  fs.rmSync(STORAGE_DIR, { recursive: true, force: true })
}, 120_000)

describe('a private file\'s link', () => {
  it('lasts what the server asked: a 60-second link works at 59 s and not at 61 s', async () => {
    const stored = await upload({ path: `link-${randomBytes(3).toString('hex')}.txt` })
    expect(stored.status).toBe(200)
    const start = Date.now()
    const info = await fileInfo(stored.body.data.id, { expiresIn: 60 })
    expect(info.status).toBe(200)
    expect(new Date(info.body.data.expiresAt).getTime()).toBeGreaterThanOrEqual(start + 59_000)
    const token = new URL(info.body.data.url, 'http://localhost').searchParams.get('token')!

    jest.spyOn(Date, 'now').mockReturnValue(start + 59_000)
    expect(await download(stored.body.data.id, token)).toBe(200)
    jest.spyOn(Date, 'now').mockReturnValue(start + 61_000)
    expect(await download(stored.body.data.id, token)).not.toBe(200)
  })

  it('may be made shorter by anyone allowed to read it, and longer only by a server key or the uploader', async () => {
    const user = randomUUID()
    const stored = await upload({ bucket: 'mine', path: `own-${randomBytes(3).toString('hex')}.txt`, key: publicKey, userToken: tokenFor(user) })
    expect(stored.status).toBe(200)
    const own = await fileInfo(stored.body.data.id, { key: publicKey, userToken: tokenFor(user), expiresIn: 86_400 })
    expect(own.status).toBe(200)
    expect(new Date(own.body.data.expiresAt).getTime()).toBeGreaterThan(Date.now() + 80_000_000)
    expect((await fileInfo(stored.body.data.id, { expiresIn: 'soon' as any })).status).toBe(400)
  })
})

describe('owner_only', () => {
  it('refuses another user the file, and gives it to its uploader', async () => {
    const owner = randomUUID()
    const stored = await upload({ bucket: 'mine', path: `secret-${randomBytes(3).toString('hex')}.txt`, key: publicKey, userToken: tokenFor(owner) })
    expect((await fileInfo(stored.body.data.id, { key: publicKey, userToken: tokenFor(randomUUID()) })).status).toBe(404)
    expect((await fileInfo(stored.body.data.id, { key: publicKey, userToken: tokenFor(owner) })).status).toBe(200)
  })
})

describe('POST /storage/sign', () => {
  async function sign(key: string, body: unknown) {
    const { POST } = await import('@/app/api/v1/[projectId]/storage/sign/route')
    return answer(await POST(req({ method: 'POST', path: `/api/v1/${projectId}/storage/sign`, key, json: body }), params(projectId)))
  }

  it('signs many links for a service-role key, by id and by name, and says which it could not find', async () => {
    const a = await upload({ path: `photos/a-${randomBytes(3).toString('hex')}.txt` })
    const bName = `photos/b-${randomBytes(3).toString('hex')}.txt`
    const b = await upload({ path: bName })
    const signed = await sign(serviceKey, { fileIds: [a.body.data.id, randomUUID()], bucket: 'reviews', paths: [bName], expiresIn: 60 })
    expect(signed.status).toBe(200)
    const [first, missing, byName] = signed.body.data
    expect(first).toMatchObject({ fileId: a.body.data.id, signedUrl: expect.stringContaining('token=') })
    expect(missing).toMatchObject({ error: 'File not found' })
    expect(byName).toMatchObject({ fileId: b.body.data.id, path: bName })
  })

  it('refuses a public key', async () => {
    const r = await sign(publicKey, { fileIds: [randomUUID()] })
    expect(r.status).toBe(403)
  })
})

describe('no file is written over a name another holds', () => {
  it('refuses an exact upload to a taken name, and keeps the first file', async () => {
    const name = `sha256/${randomBytes(8).toString('hex')}.txt`
    const first = await upload({ path: name, exact: true, bytes: 'first' })
    expect(first.status).toBe(200)
    const second = await upload({ path: name, exact: true, bytes: 'second' })
    expect(second.status).toBe(409)
    expect(codeOf(second.body)).toBeTruthy()
    const rows = await prisma.storageFile.findMany({ where: { projectId, name, deletedAt: null } })
    expect(rows.map((r) => r.id)).toEqual([first.body.data.id])
  })

  it('lets exactly one of two uploads racing for one name have it', async () => {
    const name = `race/${randomBytes(8).toString('hex')}.txt`
    const answers = await Promise.all([upload({ path: name, exact: true, bytes: 'one' }), upload({ path: name, exact: true, bytes: 'two' })])
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409])
    expect(await prisma.storageFile.count({ where: { projectId, name, deletedAt: null } })).toBe(1)
  })

  it('treats every upload into a bucket that refuses overwrites as exact', async () => {
    const name = `deny-${randomBytes(4).toString('hex')}.txt`
    expect((await upload({ bucket: 'immutable', path: name })).status).toBe(200)
    expect((await upload({ bucket: 'immutable', path: name })).status).toBe(409)
  })

  it('refuses an exact name that is not one, and a signed or multipart upload to a taken name', async () => {
    expect((await upload({ path: '../escape.txt', exact: true })).status).toBe(400)

    const name = `claimed/${randomBytes(6).toString('hex')}.txt`
    expect((await upload({ path: name, exact: true })).status).toBe(200)

    const { POST: signedUpload } = await import('@/app/api/v1/[projectId]/storage/signed-upload/route')
    const signed = await answer(
      await signedUpload(
        req({
          method: 'POST',
          path: `/api/v1/${projectId}/storage/signed-upload`,
          key: serviceKey,
          json: { bucket: 'reviews', path: 'claimed', filename: name.split('/')[1], contentType: 'application/octet-stream', contentLength: 5, exact: true },
        }),
        params(projectId),
      ),
    )
    expect(signed.status).toBe(409)

    const { POST: multipart } = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
    const started = await answer(
      await multipart(
        req({
          method: 'POST',
          path: `/api/v1/${projectId}/storage/upload-multipart`,
          key: serviceKey,
          query: '?action=initiate',
          json: { bucket: 'reviews', filename: name, contentType: 'text/plain', contentLength: 5, exact: true },
        }),
        params(projectId),
      ),
    )
    expect(started.status).toBe(409)
  })
})

describe('two uploads whose claims on one name both ran out', () => {
  it('are not both stored when they confirm at once: one is, the other is refused', async () => {
    const bucket = await prisma.storageBucket.findFirstOrThrow({ where: { projectId, name: 'reviews' } })
    const name = `expired/${randomBytes(6).toString('hex')}.txt`
    const longAgo = new Date(Date.now() - SIGNED_UPLOAD_CLAIM_MS - 60_000)
    const rows = await Promise.all(
      [0, 1].map(() =>
        prisma.storageFile.create({
          data: {
            bucketId: bucket.id, projectId, name, path: `${bucket.id}/${randomUUID()}`, size: BigInt(5),
            mimeType: 'text/plain', createdAt: longAgo, metadata: { status: 'pending', exact: true },
          },
        }),
      ),
    )
    const { POST: confirm } = await import('@/app/api/v1/[projectId]/storage/confirm-upload/route')
    const answers = await Promise.all(
      rows.map(async (r) =>
        answer(
          await confirm(
            req({ method: 'POST', path: `/api/v1/${projectId}/storage/confirm-upload`, key: serviceKey, json: { fileId: r.id } }),
            params(projectId),
          ),
        ),
      ),
    )
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409])
    expect(codeOf(answers.find((a) => a.status === 409)!.body)).toBe('CONFLICT')

    const after = await prisma.storageFile.findMany({ where: { bucketId: bucket.id, name }, select: { deletedAt: true, metadata: true } })
    const status = (m: unknown) => (m as { status?: string } | null)?.status
    expect(after.filter((r) => r.deletedAt === null && status(r.metadata) === 'complete')).toHaveLength(1)
    expect(after.filter((r) => r.deletedAt !== null && status(r.metadata) === 'conflict')).toHaveLength(1)
  })
})

describe('checksums', () => {
  it('records the SHA-256 of what was stored, and refuses bytes that do not match a declared one', async () => {
    const ok = await upload({ path: `sum-${randomBytes(4).toString('hex')}.txt`, bytes: 'checked bytes', checksum: sha256('checked bytes') })
    expect(ok.status).toBe(200)
    const row = await prisma.storageFile.findUnique({ where: { id: ok.body.data.id } })
    expect((row?.metadata as any)?.checksumSha256).toBe(sha256('checked bytes'))

    const bad = await upload({ path: `bad-${randomBytes(4).toString('hex')}.txt`, bytes: 'other bytes', checksum: sha256('checked bytes') })
    expect(bad.status).toBe(400)
  })
})

describe('storage_objects, for a customer-managed project', () => {
  const objectRows = () =>
    prisma.$queryRawUnsafe<Array<{ id: string; path: string; size: string; checksum_sha256: string | null; deleted_at: Date | null }>>(
      `SELECT id::text AS id, path, size::text AS size, checksum_sha256, deleted_at FROM "workspace_${customerProjectId}".storage_objects ORDER BY created_at`,
    )

  it('has a row for an upload before it reports success, and follows delete, restore and removal', async () => {
    const name = `ledger/${randomBytes(6).toString('hex')}.txt`
    const stored = await upload({ project: customerProjectId, key: customerServiceKey, path: name, bytes: '{"a":1}', exact: true })
    expect(stored.status).toBe(200)
    const id = stored.body.data.id
    let row = (await objectRows()).find((r) => r.id === id)
    expect(row).toMatchObject({ path: name, size: String(Buffer.byteLength('{"a":1}')), checksum_sha256: sha256('{"a":1}'), deleted_at: null })

    // The driver itself: restore and removal are not on the service's shared interface.
    const storageService: any = (await import('@/lib/services/storage')).storageService
    await storageService.deleteFile(id, customerProjectId)
    row = (await objectRows()).find((r) => r.id === id)
    expect(row?.deleted_at).not.toBeNull()

    await storageService.restoreFile(id, customerProjectId)
    row = (await objectRows()).find((r) => r.id === id)
    expect(row?.deleted_at).toBeNull()

    await storageService.permanentlyDeleteFile(id, customerProjectId)
    expect((await objectRows()).find((r) => r.id === id)).toBeUndefined()
  })

  it('is reconciled with storage_files when it drifts', async () => {
    const stored = await upload({ project: customerProjectId, key: customerServiceKey, path: `drift-${randomBytes(4).toString('hex')}.txt` })
    const id = stored.body.data.id
    await prisma.$executeRawUnsafe(`DELETE FROM "workspace_${customerProjectId}".storage_objects WHERE id = $1::uuid`, id)
    await prisma.$executeRawUnsafe(
      `INSERT INTO "workspace_${customerProjectId}".storage_objects (id, bucket_id, bucket_name, path, size) VALUES ($1::uuid, 'x', 'x', 'ghost', 1)`,
      randomUUID(),
    )
    const result = await reconcileStorageObjects(customerProjectId)
    expect(result).toMatchObject({ inserted: 1, removed: 1 })
    const rows = await objectRows()
    expect(rows.some((r) => r.id === id)).toBe(true)
    expect(rows.some((r) => r.path === 'ghost')).toBe(false)
  })

  it('has row-level security on, closed to the API roles, and its rows can be locked by a function', async () => {
    const [rls] = await prisma.$queryRawUnsafe<Array<{ on: boolean }>>(
      `SELECT relrowsecurity AS on FROM pg_class WHERE oid = to_regclass($1)`,
      `"workspace_${customerProjectId}".storage_objects`,
    )
    expect(rls.on).toBe(true)

    // The function runs as the project's owner role, as one created over the
    // read-write login does after the direct-access sync, on a table the
    // platform made: not as this suite's superuser, which row-level security
    // never applies to and which hid that the owner role saw no rows.
    const schema = `workspace_${customerProjectId}`
    const owner = directAccessRoleNames(customerProjectId).owner
    await prisma.$executeRawUnsafe(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${owner}') THEN CREATE ROLE "${owner}" NOLOGIN; END IF;
    END $$`)
    await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA "${schema}" TO "${owner}"`)
    const stored = await upload({ project: customerProjectId, key: customerServiceKey, path: `lock-${randomBytes(4).toString('hex')}.txt` })
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "${schema}".publish_object(p_id uuid) RETURNS text
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, "${schema}" AS $$
      DECLARE found_path text;
      BEGIN
        SELECT path INTO found_path FROM storage_objects WHERE id = p_id AND deleted_at IS NULL FOR UPDATE;
        IF found_path IS NULL THEN RAISE EXCEPTION 'no such object' USING ERRCODE = 'P0002'; END IF;
        UPDATE storage_objects SET metadata = metadata || '{"published": true}'::jsonb WHERE id = p_id;
        RETURN found_path || ' as ' || current_user;
      END $$`)
    await prisma.$executeRawUnsafe(`ALTER FUNCTION "${schema}".publish_object(uuid) OWNER TO "${owner}"`)
    const [tableOwner] = await prisma.$queryRawUnsafe<Array<{ owner: string }>>(
      `SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = to_regclass($1)`,
      `"${schema}".storage_objects`,
    )
    expect(tableOwner.owner).not.toBe(owner)
    const [published] = await prisma.$queryRawUnsafe<Array<{ path: string }>>(`SELECT "${schema}".publish_object($1::uuid) AS path`, stored.body.data.id)
    expect(published.path).toMatch(new RegExp(`^lock-.* as ${owner}$`))
    const [meta] = await prisma.$queryRawUnsafe<Array<{ metadata: any }>>(`SELECT metadata FROM "${schema}".storage_objects WHERE id = $1::uuid`, stored.body.data.id)
    expect(meta.metadata).toMatchObject({ published: true })
    // The policies admit the owner role and Backenly's, which writes the record, and nobody else.
    const [{ me }] = await prisma.$queryRawUnsafe<Array<{ me: string }>>(`SELECT current_user::text AS me`)
    const policies = await prisma.$queryRawUnsafe<Array<{ policyname: string; roles: string[] }>>(
      `SELECT policyname, roles::text[] AS roles FROM pg_policies WHERE schemaname = $1 AND tablename = 'storage_objects' ORDER BY policyname`,
      schema,
    )
    expect(policies).toEqual([
      { policyname: 'storage_objects_backenly_writes', roles: [me] },
      { policyname: 'storage_objects_owner_reads', roles: [owner] },
      { policyname: 'storage_objects_owner_updates', roles: [owner] },
    ])

    // Where the role had it only because everybody did, which Backenly takes away, it keeps it as its own.
    await prisma.$executeRawUnsafe(`REVOKE ALL ON "${schema}".storage_objects FROM "${owner}"`)
    await prisma.$executeRawUnsafe(`GRANT SELECT, UPDATE ON "${schema}".storage_objects TO PUBLIC`)
    clearStorageObjectsCache()
    const next = await upload({ project: customerProjectId, key: customerServiceKey, path: `lock-${randomBytes(4).toString('hex')}.txt` })
    const [everybody] = await prisma.$queryRawUnsafe<Array<{ reads: boolean }>>(`SELECT has_table_privilege('public', to_regclass($1), 'SELECT') AS reads`, `"${schema}".storage_objects`)
    expect(everybody.reads).toBe(false)
    const [again] = await prisma.$queryRawUnsafe<Array<{ path: string }>>(`SELECT "${schema}".publish_object($1::uuid) AS path`, next.body.data.id)
    expect(again.path).toMatch(new RegExp(`^lock-.* as ${owner}$`))
  })

  it("leaves a storage_objects table the project made itself alone, and captures it like any of the project's tables", async () => {
    foreignProjectId = (
      await prisma.project.create({ data: { name: 'storage-objects-own-table', userId: ownerId, jwtSecret: PROJECT_SECRET, securityMode: 'customer' } })
    ).id
    const schema = `workspace_${foreignProjectId}`
    await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
    await prisma.storageBucket.create({ data: { name: 'reviews', projectId: foreignProjectId, isPublic: false, accessPolicy: 'private', uploadPolicy: 'signed_in' } })
    const key = await makeKey(foreignProjectId, true)
    await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}".storage_objects (id uuid PRIMARY KEY, note text NOT NULL)`)
    const mine = randomUUID()
    await prisma.$executeRawUnsafe(`INSERT INTO "${schema}".storage_objects (id, note) VALUES ($1::uuid, 'the app keeps this')`, mine)

    // An upload still succeeds; nothing is written to the project's table.
    expect((await upload({ project: foreignProjectId, key, path: `own-${randomBytes(4).toString('hex')}.txt` })).status).toBe(200)
    const theirs = await prisma.$queryRawUnsafe<Array<{ id: string; note: string }>>(`SELECT id::text AS id, note FROM "${schema}".storage_objects`)
    expect(theirs).toEqual([{ id: mine, note: 'the app keeps this' }])
    const [comment] = await prisma.$queryRawUnsafe<Array<{ note: string | null }>>(
      `SELECT obj_description(to_regclass($1), 'pg_class') AS note`,
      `"${schema}".storage_objects`,
    )
    expect(comment.note).toBeNull()

    // The reconciliation, which deletes rows it does not know, refuses the table.
    await expect(reconcileStorageObjects(foreignProjectId)).rejects.toMatchObject({ code: 'STORAGE_OBJECTS_TABLE_TAKEN' })
    expect(await prisma.$queryRawUnsafe(`SELECT id::text AS id FROM "${schema}".storage_objects`)).toEqual([{ id: mine }])

    // Nor can a bucket be given to policies, which are written on Backenly's table: said with what to do.
    const { enableStoragePolicies, storagePoliciesRefusal } = await import('@/lib/storage/sql-policies')
    const refused = storagePoliciesRefusal(await enableStoragePolicies(foreignProjectId).then(() => null, (e) => e))
    expect(refused).toMatchObject({ status: 409, code: 'STORAGE_OBJECTS_TABLE_TAKEN', message: expect.stringContaining('Rename yours, then set the bucket again.') })

    // The change history sees the project's table, and not Backenly's.
    const runner = { query: async <T,>(sql: string, values: unknown[] = []) => prisma.$queryRawUnsafe<T[]>(sql, ...values) }
    expect(Object.keys((await readCatalog(runner, schema)).tables)).toContain('storage_objects')
    await reconcileStorageObjects(customerProjectId)
    expect(Object.keys((await readCatalog(runner, `workspace_${customerProjectId}`)).tables)).not.toContain('storage_objects')
  })

  it('is not kept for a project Backenly manages', async () => {
    await upload({ path: `managed-${randomBytes(4).toString('hex')}.txt` })
    const [present] = await prisma.$queryRawUnsafe<Array<{ t: boolean }>>(`SELECT to_regclass($1) IS NOT NULL AS t`, `"workspace_${projectId}".storage_objects`)
    expect(present.t).toBe(false)
  })
})
