/**
 * A PROJECT'S OWN POLICIES DECIDE ITS FILES
 * =========================================
 *
 * A bucket set to `policies` (lib/storage/sql-policies.ts): row-level security
 * the project's own migrations write on `storage_objects` decides each upload,
 * read, list and delete, as it does on Supabase's storage.objects.
 *
 * Everything that answers here is the real thing, shaped as production is: one
 * database for one project, the application connected as a role that is not a
 * superuser, the migration run over the project's own read-write login, the
 * PostgREST host with the official postgrest binary (CI sets
 * PGRST_HOST_BINARY), the storage routes, and sessions of real end users. Files
 * go to the local storage driver.
 */

process.env.STORAGE_DRIVER = 'local'
// Long enough to sign links (lib/auth/jwt-secret.ts). process.env is shared by
// the suites of one worker, so one an earlier suite set too short is replaced.
if ((process.env.STORAGE_SECRET ?? '').length < 32) process.env.STORAGE_SECRET = `storage-policies-suite-${'s'.repeat(32)}`

import '@/tests/helpers/real-web-standard'

import { execFileSync } from 'child_process'
import { randomBytes, randomUUID } from 'crypto'
import fs from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import os from 'os'
import path from 'path'
import { Client } from 'pg'

import app from '@/server/app'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/server/lib/end-user-identity'
import { disconnectRegionalClients, forgetProjectDatabase, workspaceRawClient } from '@/lib/data-plane/regional'
import { directAccessRoleNames, syncDirectAccessGrants } from '@/lib/services/direct-access'
import { ensureAuthUsersTable } from '@/lib/services/end-user-auth-table'
import { startSessionFor } from '@/lib/auth/end-user-session'
import { revokeUserSessions } from '@/lib/auth/end-user-sessions'
import { mainAuthEnvironment } from '@/lib/branches/auth-environment'
import { resolveJwtSecret } from '@/lib/services/jwtSecretManager'
import { executeAction } from '@/lib/ai/minimal-executor'
import { readCatalog } from '@/lib/changes/catalog'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { clearStorageObjectsCache, reconcileStorageObjects } from '@/lib/storage/object-metadata'
import { forgetStoragePolicyInstalls } from '@/lib/storage/sql-policies'
import { storageSchemaIsOurs } from '@/lib/postgrest/storage-schema'
import { clearRpcAllowedCache } from '@/lib/postgrest/rpc'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { readConfig } from '@/services/pgrst-host/config'
import { createPgrstHost, type PgrstHost } from '@/services/pgrst-host/server'

jest.setTimeout(180_000)

const BINARY = process.env.PGRST_HOST_BINARY || 'postgrest'
const runnable = (() => {
  if (process.env.CI) return true // a skipped suite fails its run there
  try {
    execFileSync(BINARY, ['--version'], { timeout: 10_000 })
    return true
  } catch {
    return false
  }
})()
const suite = runnable ? describe : describe.skip

const ADMIN_URL = process.env.TEST_DATABASE_URL || ''
const hex = randomBytes(4).toString('hex')
const DATABASE = `p_${randomBytes(16).toString('hex')}`
const APP = `bkn_test_app_${hex}`
const AUTHENTICATOR = `bkn_test_auth_${hex}`
const PASSWORD = `pw-${randomBytes(18).toString('hex')}`
const PGRST_SECRET = randomBytes(32).toString('hex')
const PROJECT_SECRET = `storage-policies-${randomBytes(24).toString('hex')}`
const STORAGE_DIR = path.join(os.tmpdir(), `.storage-policies-${process.pid}-${hex}`)
const projectId = randomUUID()
const schema = `workspace_${projectId}`
const { ro, rw, owner } = directAccessRoleNames(projectId)
const saved = Object.fromEntries(
  ['DATA_DATABASE_URL', 'PGRST_HOST_URL', 'POSTGREST_JWT_SECRET', 'STORAGE_DIR'].map((name) => [name, process.env[name]]),
)

interface Person {
  id: string
  email: string
  token: string
}
const person = (name: string): Person => ({ id: randomUUID(), email: `${name}@example.test`, token: '' })
const ana = person('ana')
const ben = person('ben')
const carol = person('carol')

let ownerId = ''
let managedProjectId = ''
let publicKey = ''
let serviceKey = ''
let host: PgrstHost | null = null
let hostUrl = ''
let server: http.Server
let base = ''

// ── The database ─────────────────────────────────────────────────────────────

const url = (database: string, user?: string) => {
  const u = new URL(ADMIN_URL)
  u.pathname = `/${database}`
  if (user) {
    u.username = user
    u.password = PASSWORD
  }
  return u.toString()
}

async function on<T = any>(connection: string, statements: string[]): Promise<T[]> {
  const client = new Client({ connectionString: connection })
  await client.connect()
  try {
    let rows: T[] = []
    for (const statement of statements) rows = (await client.query(statement)).rows as T[]
    return rows
  } finally {
    await client.end()
  }
}
const asSuper = <T = any>(...statements: string[]) => on<T>(url(DATABASE), statements)
/** The project's own migration: over its read-write login, with the names it would write. */
const migrate = <T = any>(...statements: string[]) => on<T>(url(DATABASE, rw), statements)

/** A statement as PostgREST would run one for a signed-in user, were the table served. */
async function asSignedIn(who: Person, sql: string): Promise<{ code: string; message: string } | 'ok'> {
  const client = new Client({ connectionString: url(DATABASE) })
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('search_path', $1, true), set_config('role', 'authenticated', true), set_config('request.jwt.claims', $2, true)`, [
      `"${schema}"`,
      JSON.stringify({ role: 'authenticated', sub: who.id }),
    ])
    await client.query(sql)
    return 'ok'
  } catch (e: any) {
    return { code: e.code, message: e.message }
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    await client.end()
  }
}

const recorded = () =>
  asSuper<{ id: string; path: string; bucket_name: string; uploaded_by: string | null; size: string }>(
    `SELECT id::text AS id, path, bucket_name, uploaded_by, size::text AS size FROM "${schema}".storage_objects WHERE deleted_at IS NULL ORDER BY created_at, path`,
  )

// ── The routes ───────────────────────────────────────────────────────────────

/** The subset of a Next request the storage routes read. */
function req(opts: { method: string; path: string; key?: string; as?: Person; bearer?: Person; form?: FormData; json?: unknown; query?: string; bytes?: string }): any {
  const headers = new Headers()
  if (opts.key) headers.set('x-api-key', opts.key)
  if (opts.as) headers.set('x-user-token', opts.as.token)
  if (opts.bearer) headers.set('authorization', `Bearer ${opts.bearer.token}`)
  if (opts.json !== undefined) headers.set('content-type', 'application/json')
  const full = `http://localhost:3000${opts.path}${opts.query ?? ''}`
  return {
    method: opts.method,
    url: full,
    nextUrl: new URL(full),
    headers,
    cookies: { get: () => undefined },
    formData: async () => opts.form,
    json: async () => opts.json ?? {},
    text: async () => JSON.stringify(opts.json ?? {}),
    arrayBuffer: async () => new TextEncoder().encode(opts.bytes ?? '').buffer,
  }
}
const params = (extra: Record<string, string> = {}) => ({ params: Promise.resolve({ projectId, ...extra }) }) as any
const answer = async (res: Response) => ({ status: res.status, body: (await res.json()) as any })
const codeOf = (r: { body: any }) => r.body?.error?.code
const wordsOf = (r: { body: any }) => r.body?.error?.message as string
const STORAGE = `/api/v1/${projectId}/storage`

/** Who asks: an end user with the app's public key, the app's server (a service-role key), or a visitor. */
type Caller = Person | 'server' | 'visitor'
const credentials = (who: Caller) => ({ key: who === 'server' ? serviceKey : publicKey, as: typeof who === 'object' ? who : undefined })

async function upload(who: Caller, name: string, opts: { bucket?: string; bytes?: string; type?: string } = {}) {
  const { POST } = await import('@/app/api/v1/[projectId]/storage/upload/route')
  const form = new FormData()
  form.set('file', new File([opts.bytes ?? 'hello'], path.basename(name) || 'x.txt', { type: opts.type ?? 'text/plain' }))
  form.set('bucket', opts.bucket ?? 'photos')
  form.set('path', name)
  return answer(await POST(req({ method: 'POST', path: `${STORAGE}/upload`, ...credentials(who), form }), params()))
}

async function list(who: Caller, opts: { bucket?: string; prefix?: string; limit?: number; offset?: number } = {}) {
  const { GET } = await import('@/app/api/v1/[projectId]/storage/files/route')
  const query = new URLSearchParams({ bucket: opts.bucket ?? 'photos' })
  for (const key of ['prefix', 'limit', 'offset'] as const) if (opts[key] !== undefined) query.set(key, String(opts[key]))
  const r = await answer(await GET(req({ method: 'GET', path: `${STORAGE}/files`, query: `?${query}`, ...credentials(who) }), params()))
  return { ...r, names: ((r.body?.data ?? []) as Array<{ name: string }>).map((f) => f.name), total: r.body?.meta?.total as number, more: r.body?.meta?.hasMore as boolean }
}

async function info(who: Caller, fileId: string) {
  const { GET } = await import('@/app/api/v1/[projectId]/storage/files/[fileId]/route')
  return answer(await GET(req({ method: 'GET', path: `${STORAGE}/files/${fileId}`, ...credentials(who) }), params({ fileId })))
}

async function remove(who: Caller, fileId: string) {
  const { DELETE } = await import('@/app/api/v1/[projectId]/storage/files/[fileId]/route')
  return answer(await DELETE(req({ method: 'DELETE', path: `${STORAGE}/files/${fileId}`, ...credentials(who) }), params({ fileId })))
}

/** The file's bytes, from its address: with a link's own token, as a signed-in user, or as nobody. */
async function download(fileId: string, how: { link?: string; as?: Person } = {}): Promise<{ status: number; text: string }> {
  const { GET } = await import('@/app/api/storage/files/[fileId]/download/route')
  const link = how.link ? new URL(how.link, 'http://localhost:3000').search : ''
  const res = (await GET(req({ method: 'GET', path: `/api/storage/files/${fileId}/download`, query: link, bearer: how.as }), {
    params: Promise.resolve({ fileId }),
  } as any)) as Response
  return { status: res.status, text: await res.text() }
}

async function multipart(who: Caller, query: string, opts: { json?: unknown; bytes?: string; method?: 'POST' | 'PUT' } = {}) {
  const route = await import('@/app/api/v1/[projectId]/storage/upload-multipart/route')
  const method = opts.method ?? 'POST'
  return answer(
    (await route[method](
      req({ method, path: `${STORAGE}/upload-multipart`, query, ...credentials(who), json: opts.bytes === undefined ? (opts.json ?? {}) : undefined, bytes: opts.bytes }),
      params(),
    )) as Response,
  )
}

/** What storage holds: rows of the platform's record and files on disk. Neither may move for a refused upload. */
async function stored() {
  const files = fs.existsSync(STORAGE_DIR) ? (fs.readdirSync(STORAGE_DIR, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile()).length : 0
  return { rows: await prisma.storageFile.count({ where: { projectId, deletedAt: null } }), files }
}

const act = (action: string, args: Record<string, unknown>, project = projectId) =>
  executeAction({ action, params: args } as any, project, undefined, 0, undefined, false) as Promise<any>

// ── The fixture ──────────────────────────────────────────────────────────────

async function makeKey(serviceRole: boolean): Promise<string> {
  const raw = `${serviceRole ? 'svc' : 'proj'}_live_${randomBytes(24).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: `storage-policies-${serviceRole ? 'server' : 'public'}`, keyPrefix: raw.slice(0, 16), keyHash: hashApiKey(raw), permissions: ['read', 'write'],
      capabilities: [], userId: ownerId, projectId, keyType: 'public', scope: 'runtime', serviceRole, rateLimit: 100_000,
    },
  })
  return raw
}

async function signIn(who: Person): Promise<void> {
  const started = await startSessionFor({
    projectId, env: mainAuthEnvironment(projectId), projectSecret: resolveJwtSecret(PROJECT_SECRET),
    user: { id: who.id, email: who.email, role: 'user' }, method: 'password',
  })
  who.token = started.token
}

suite('storage policies', () => {
  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
    if (!ADMIN_URL) throw new Error('Refusing: TEST_DATABASE_URL is not set')
    process.env.STORAGE_DIR = STORAGE_DIR
    fs.mkdirSync(STORAGE_DIR, { recursive: true })

    await on(url('postgres'), [
      `CREATE ROLE ${APP} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOCREATEROLE NOBYPASSRLS`,
      `CREATE ROLE ${AUTHENTICATOR} LOGIN NOINHERIT PASSWORD '${PASSWORD}'`,
      `CREATE DATABASE ${DATABASE}`,
    ])
    await on(url('postgres'), [
      `ALTER DATABASE ${DATABASE} SET backenly.app_role = '${APP}'`,
      `ALTER DATABASE ${DATABASE} SET backenly.database_tenancy = 'dedicated'`,
      `REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC`,
      `GRANT CONNECT, TEMPORARY, CREATE ON DATABASE ${DATABASE} TO ${APP}`,
      `GRANT CONNECT ON DATABASE ${DATABASE} TO ${AUTHENTICATOR}`,
    ])
    for (const file of ['postgrest-schema-registry.sql', 'postgrest-ddl-sync.sql']) {
      await asSuper(fs.readFileSync(path.join('scripts', 'sql', file), 'utf8').replace(/backenly_authenticator/g, AUTHENTICATOR))
    }
    await on(url('postgres'), [`GRANT anon, authenticated, service_role TO ${AUTHENTICATOR}`])
    execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', 'scripts/setup-direct-access.sql', '-d', url(DATABASE)], { stdio: 'pipe' })

    ownerId = (await prisma.user.create({ data: { email: `storage-policies-${hex}@example.test`, name: 'owner' }, select: { id: true } })).id
    await prisma.project.create({
      data: {
        id: projectId, name: `storage-policies-${hex}`, userId: ownerId, jwtSecret: PROJECT_SECRET, databaseTenancy: 'dedicated', databaseName: DATABASE,
        databaseInstance: 'primary', securityMode: 'customer', rpcEnabled: true,
      } as any,
    })
    await prisma.workspace.create({ data: { name: 'storage policies', projectId, postgresSchema: schema, userId: ownerId } as any })
    managedProjectId = (await prisma.project.create({ data: { name: `storage-policies-managed-${hex}`, userId: ownerId, jwtSecret: PROJECT_SECRET } })).id
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "workspace_${managedProjectId}"`)
    publicKey = await makeKey(false)
    serviceKey = await makeKey(true)

    host = createPgrstHost({
      config: readConfig({ PGRST_HOST_JWT_SECRET: PGRST_SECRET, PGRST_HOST_DB_URI: url('postgres', AUTHENTICATOR), PGRST_HOST_BINARY: BINARY }),
      log: () => {},
    })
    hostUrl = `http://127.0.0.1:${(await host.listen(0, '127.0.0.1')).port}`
    process.env.DATA_DATABASE_URL = url('postgres', APP)
    process.env.PGRST_HOST_URL = hostUrl
    process.env.POSTGREST_JWT_SECRET = PGRST_SECRET
    forgetProjectDatabase(projectId)

    const db = await workspaceRawClient(projectId)
    await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
    await db.$queryRawUnsafe(`SELECT public.backenly_pgrst_set_security_mode($1, 'customer')`, schema)
    await db.$queryRawUnsafe(`SELECT public.backenly_direct_create_role($1, $2, $3, 'READ_WRITE')`, rw, PASSWORD, schema)
    await db.$queryRawUnsafe(`SELECT public.backenly_direct_set_schema_changes($1, true)`, rw)
    await prisma.databaseCredential.create({ data: { projectId, mode: 'READ_WRITE', roleName: rw, passwordCipher: 'x', passwordIv: 'x', passwordTag: 'x' } })
    await syncDirectAccessGrants(projectId)

    const users = await ensureAuthUsersTable(projectId, { email: null })
    for (const who of [ana, ben, carol]) {
      await asSuper(`INSERT INTO "${schema}".users (id, email, "${users.passwordColumn}", role) VALUES ('${who.id}', '${who.email}', 'x', 'user')`)
      await signIn(who)
    }

    server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    server?.closeAllConnections()
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
    await host?.close().catch(() => {})
    await flushRecordedRequests().catch(() => {})
    await closeChangeLockPool().catch(() => {})
    await disconnectRegionalClients().catch(() => {})
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    for (const id of [projectId, managedProjectId].filter(Boolean)) {
      await prisma.storageFile.deleteMany({ where: { projectId: id } }).catch(() => {})
      await prisma.storageBucket.deleteMany({ where: { projectId: id } }).catch(() => {})
      await prisma.apiKey.deleteMany({ where: { projectId: id } }).catch(() => {})
      await prisma.databaseCredential.deleteMany({ where: { projectId: id } }).catch(() => {})
      await prisma.workspace.deleteMany({ where: { projectId: id } }).catch(() => {})
      await prisma.project.deleteMany({ where: { id } }).catch(() => {})
    }
    if (managedProjectId) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${managedProjectId}" CASCADE`).catch(() => {})
    await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
    await on(url('postgres'), [`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`]).catch(() => {})
    for (const role of [ro, rw, owner, APP, AUTHENTICATOR]) await on(url('postgres'), [`DROP ROLE IF EXISTS "${role}"`]).catch(() => {})
    fs.rmSync(STORAGE_DIR, { recursive: true, force: true })
  })

  describe('setting a bucket to policies', () => {
    it('is refused where Backenly manages the security, and changes nothing', async () => {
      expect((await act('CREATE_BUCKET', { bucketName: 'photos' }, managedProjectId)).success).toBe(true)
      for (const [action, args] of [['SET_BUCKET_POLICY', { bucketName: 'photos', policy: 'policies' }], ['SET_BUCKET_UPLOADS', { bucketName: 'photos', uploads: 'policies' }]] as const) {
        const refused = await act(action, args, managedProjectId)
        expect(refused).toMatchObject({ success: false, error: 'CUSTOMER_MANAGED_ONLY' })
        expect(refused.message).toContain('Security managed by your migrations')
      }
      const bucket = await prisma.storageBucket.findFirstOrThrow({ where: { projectId: managedProjectId, name: 'photos' } })
      expect(bucket).toMatchObject({ accessPolicy: 'private', uploadPolicy: 'server_only' })
    })

    it('is taken on a customer-managed project, for uploads as the bucket is made and for reads after', async () => {
      const made = await act('CREATE_BUCKET', { bucketName: 'photos', uploads: 'policies' })
      expect(made).toMatchObject({ success: true, data: { bucketName: 'photos', uploads: 'policies' } })
      const set = await act('SET_BUCKET_POLICY', { bucketName: 'photos', policy: 'policies' })
      expect(set.success).toBe(true)
      expect(await prisma.storageBucket.findFirstOrThrow({ where: { projectId, name: 'photos' } })).toMatchObject({ accessPolicy: 'policies', uploadPolicy: 'policies', isPublic: false })
    })

    it('adds nothing to the project’s own schema as History reads it', async () => {
      const client = new Client({ connectionString: url(DATABASE) })
      await client.connect()
      try {
        await client.query(`SET search_path = pg_catalog`)
        const catalog = await readCatalog({ query: async (sql: string, values?: unknown[]) => (await client.query(sql, values)).rows } as any, schema)
        expect(Object.keys(catalog.objects ?? {}).filter((name) => name.startsWith('backenly_storage'))).toEqual([])
        expect(Object.keys(catalog.tables)).not.toContain('storage_objects')
      } finally {
        await client.end()
      }
    })
  })

  describe('before the project has written a policy', () => {
    it('lets no user upload, see or find anything, and the app’s server everything', async () => {
      const before = await stored()
      const refused = await upload(ana, `${ana.id}/first.txt`)
      expect(refused.status).toBe(403)
      expect(codeOf(refused)).toBe('UPLOADS_NOT_ALLOWED')
      expect(await stored()).toEqual(before)

      const byServer = await upload('server', 'public/logo.txt')
      expect(byServer.status).toBe(200)
      expect((await list('server')).names).toEqual(['public/logo.txt'])
      for (const who of [ana, 'visitor'] as const) {
        const seen = await list(who)
        expect({ status: seen.status, names: seen.names, total: seen.total }).toEqual({ status: 200, names: [], total: 0 })
        expect((await info(who, byServer.body.data.id)).status).toBe(404)
      }
      expect((await download(byServer.body.data.id)).status).toBe(401)
      expect((await download(byServer.body.data.id, { as: ana })).status).toBe(403)
    })
  })

  describe('with policies written for Supabase, on storage_objects in place of storage.objects', () => {
    let anasTeamPhoto = ''
    let logo = ''

    beforeAll(async () => {
      logo = (await recorded()).find((r) => r.path === 'public/logo.txt')!.id
      await migrate(
        `CREATE TABLE members (team text NOT NULL, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (team, user_id))`,
        `ALTER TABLE members ENABLE ROW LEVEL SECURITY`,
        `GRANT SELECT ON members TO authenticated`,
        `CREATE POLICY "Own memberships" ON members FOR SELECT TO authenticated USING (user_id = auth.uid())`,
        `CREATE POLICY "Own folder" ON storage_objects FOR INSERT TO authenticated
           WITH CHECK (bucket_name = 'photos' AND (storage.foldername(path))[1] = (SELECT auth.uid()::text))`,
        `CREATE POLICY "Own files" ON storage_objects FOR SELECT TO authenticated USING (uploaded_by = (SELECT auth.uid()::text))`,
        `CREATE POLICY "Team files" ON storage_objects FOR SELECT TO authenticated
           USING (bucket_name = 'photos' AND EXISTS (SELECT 1 FROM members m WHERE m.team = (storage.foldername(path))[2] AND m.user_id = auth.uid()))`,
        `CREATE POLICY "Delete own" ON storage_objects FOR DELETE TO authenticated USING (uploaded_by = (SELECT auth.uid()::text))`,
        `CREATE POLICY "Site files" ON storage_objects FOR SELECT TO anon USING (bucket_name = 'photos' AND (storage.foldername(path))[1] = 'public')`,
      )
    })

    it('takes an upload into the user’s own folder and no other, and stores nothing of one it refuses', async () => {
      const mine = await upload(ana, `${ana.id}/blue/team.txt`, { bytes: 'team photo' })
      expect(mine.status).toBe(200)
      anasTeamPhoto = mine.body.data.id

      const before = { ...(await stored()), recorded: (await recorded()).length }
      for (const name of [`${ben.id}/blue/team.txt`, 'blue/team.txt', 'team.txt']) {
        const refused = await upload(ana, name)
        expect({ status: refused.status, code: codeOf(refused) }).toEqual({ status: 403, code: 'UPLOADS_NOT_ALLOWED' })
        expect(wordsOf(refused)).toBe('The policies on storage_objects do not let this user upload this file into "photos".')
      }
      expect({ ...(await stored()), recorded: (await recorded()).length }).toEqual(before)
    })

    it('records each file once: asking leaves no row of its own', async () => {
      const rows = (await recorded()).filter((r) => r.uploaded_by === ana.id)
      expect(rows).toEqual([{ id: anasTeamPhoto, path: `${ana.id}/blue/team.txt`, bucket_name: 'photos', uploaded_by: ana.id, size: String('team photo'.length) }])
    })

    it('refuses a name that is taken, instead of storing the file under one no policy was asked about', async () => {
      const before = await stored()
      for (const who of [ana, 'server'] as const) {
        const again = await upload(who, `${ana.id}/blue/team.txt`, { bytes: 'another' })
        expect({ status: again.status, reason: again.body.error?.details?.reason }).toEqual({ status: 409, reason: 'FILE_EXISTS' })
      }
      expect(await stored()).toEqual(before)
      expect((await recorded()).filter((r) => r.uploaded_by === ana.id).map((r) => r.path)).toEqual([`${ana.id}/blue/team.txt`])
    })

    it('shows each user the files their SELECT policies show, and answers the rest as not there', async () => {
      expect(await list(ana)).toMatchObject({ names: [`${ana.id}/blue/team.txt`], total: 1 })
      for (const who of [ben, carol]) {
        expect(await list(who)).toMatchObject({ status: 200, names: [], total: 0 })
        expect((await info(who, anasTeamPhoto)).status).toBe(404)
        expect((await download(anasTeamPhoto, { as: who })).status).toBe(403)
      }
    })

    it('follows a policy that looks the user up in another table, from the next request', async () => {
      await migrate(`INSERT INTO members (team, user_id) VALUES ('blue', '${ben.id}')`)
      expect(await list(ben)).toMatchObject({ names: [`${ana.id}/blue/team.txt`], total: 1 })
      const found = await info(ben, anasTeamPhoto)
      expect(found.status).toBe(200)
      // The link was the question: whoever holds it reads the file until it ends.
      expect(await download(anasTeamPhoto, { link: found.body.data.url })).toEqual({ status: 200, text: 'team photo' })
      expect(await download(anasTeamPhoto, { as: ben })).toEqual({ status: 200, text: 'team photo' })
      expect((await info(carol, anasTeamPhoto)).status).toBe(404)

      await migrate(`DELETE FROM members WHERE user_id = '${ben.id}'`)
      expect((await info(ben, anasTeamPhoto)).status).toBe(404)
      await migrate(`INSERT INTO members (team, user_id) VALUES ('blue', '${ben.id}')`)
    })

    it('shows a visitor what a policy for anon shows, and a signed-in user not that', async () => {
      expect(await list('visitor')).toMatchObject({ names: ['public/logo.txt'], total: 1 })
      expect((await info('visitor', logo)).status).toBe(200)
      expect((await download(logo)).status).toBe(200)
      expect((await download(anasTeamPhoto)).status).toBe(401)
      expect((await list(carol)).names).toEqual([])
    })

    it('pages and counts only what the user may see, newest first, with the folder asked for', async () => {
      for (const name of ['one', 'two', 'three']) expect((await upload(ana, `${ana.id}/red/${name}.txt`)).status).toBe(200)
      const first = await list(ana, { limit: 2 })
      expect(first).toMatchObject({ names: [`${ana.id}/red/three.txt`, `${ana.id}/red/two.txt`], total: 4, more: true })
      expect(await list(ana, { limit: 2, offset: 2 })).toMatchObject({ names: [`${ana.id}/red/one.txt`, `${ana.id}/blue/team.txt`], total: 4, more: false })
      expect(await list(ana, { prefix: `${ana.id}/red/` })).toMatchObject({ total: 3 })
      // Ben's policy shows the blue folder alone.
      expect(await list(ben, { limit: 2 })).toMatchObject({ names: [`${ana.id}/blue/team.txt`], total: 1, more: false })
      expect((await list('server')).total).toBe(5)
    })

    it('lets a user delete what their DELETE policy says, and what is deleted is gone for everyone', async () => {
      const refused = await remove(ben, anasTeamPhoto)
      expect(refused.status).toBe(403)
      // The policy, not who uploaded it: its uploader is refused without one, and another user allowed by one.
      await migrate(`ALTER POLICY "Delete own" ON storage_objects USING (false)`)
      expect((await remove(ana, anasTeamPhoto)).status).toBe(403)
      expect((await info(ana, anasTeamPhoto)).status).toBe(200)
      await migrate(`ALTER POLICY "Delete own" ON storage_objects USING (uploaded_by = (SELECT auth.uid()::text) OR (storage.foldername(path))[2] = 'blue')`)
      expect((await remove(ben, anasTeamPhoto)).status).toBe(200)
      await migrate(`ALTER POLICY "Delete own" ON storage_objects USING (uploaded_by = (SELECT auth.uid()::text))`)
      expect((await info(ana, anasTeamPhoto)).status).toBe(404)
      expect((await list(ben)).names).toEqual([])
      expect((await remove('visitor', logo)).status).toBeGreaterThanOrEqual(401)
      expect((await info('server', logo)).status).toBe(200)
    })

    it('refuses a signed-out session at once, before any policy is asked', async () => {
      const gone = { ...ana }
      await signIn(gone)
      expect((await upload(gone, `${ana.id}/red/four.txt`)).status).toBe(200)
      await revokeUserSessions(await workspaceRawClient(projectId), schema, ana.id, { reason: 'test' })
      expect((await upload(gone, `${ana.id}/red/five.txt`)).status).toBe(401)
      expect((await list(gone)).status).toBe(401)
      await signIn(ana)
    })

    it('leaves the app’s server to write anywhere and read everything', async () => {
      const put = await upload('server', `${ben.id}/from-the-server.txt`)
      expect(put.status).toBe(200)
      expect((await info('server', put.body.data.id)).status).toBe(200)
      expect((await remove('server', put.body.data.id)).status).toBe(200)
    })
  })

  describe('an upload in steps', () => {
    const withoutInsert = async (work: () => Promise<void>) => {
      await migrate(`ALTER POLICY "Own folder" ON storage_objects WITH CHECK (false)`)
      try {
        await work()
      } finally {
        await migrate(`ALTER POLICY "Own folder" ON storage_objects WITH CHECK (bucket_name = 'photos' AND (storage.foldername(path))[1] = (SELECT auth.uid()::text))`)
      }
    }

    /** Run `work` on the S3 driver, with S3's own answers given by `answers`; the commands it was sent. */
    async function onS3(answers: Record<string, (input: any) => unknown>, work: () => Promise<void>): Promise<string[]> {
      const { S3Client } = await import('@aws-sdk/client-s3')
      const names = ['STORAGE_DRIVER', 'STORAGE_S3_BUCKET', 'STORAGE_S3_REGION', 'STORAGE_S3_ACCESS_KEY', 'STORAGE_S3_SECRET_KEY', 'STORAGE_S3_ENDPOINT'] as const
      const before = names.map((name) => [name, process.env[name]] as const)
      Object.assign(process.env, { STORAGE_DRIVER: 's3', STORAGE_S3_BUCKET: 'storage-policies', STORAGE_S3_REGION: 'ap-south-1', STORAGE_S3_ACCESS_KEY: 'not-a-real-key', STORAGE_S3_SECRET_KEY: 'not-a-real-secret' })
      delete process.env.STORAGE_S3_ENDPOINT
      const sent: string[] = []
      const send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: any) => {
        const name = String(command?.constructor?.name).replace(/Command$/, '')
        sent.push(name)
        return (answers[name]?.(command.input) ?? {}) as any
      })
      try {
        await work()
        return sent
      } finally {
        send.mockRestore()
        for (const [name, value] of before) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
      }
    }
    const smallFilesOnly = async (work: () => Promise<void>) => {
      await migrate(`CREATE POLICY "Small files" ON storage_objects AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (size <= 10)`)
      try {
        await work()
      } finally {
        await migrate(`DROP POLICY "Small files" ON storage_objects`)
      }
    }

    it('asks before a link to upload with is signed, when it is confirmed, and about the size S3 has', async () => {
      const { POST: sign } = await import('@/app/api/v1/[projectId]/storage/signed-upload/route')
      const { POST: confirm } = await import('@/app/api/v1/[projectId]/storage/confirm-upload/route')
      const ask = async (folder: string) =>
        answer((await sign(
          req({ method: 'POST', path: `${STORAGE}/signed-upload`, ...credentials(ana), json: { bucket: 'photos', path: folder, filename: 'steps.png', contentType: 'image/png', contentLength: 5 } }),
          params(),
        )) as Response)
      const finish = async (fileId: string) =>
        answer((await confirm(req({ method: 'POST', path: `${STORAGE}/confirm-upload`, ...credentials(ana), json: { fileId } }), params())) as Response)
      const isRecorded = async (fileId: string) => (await recorded()).some((r) => r.id === fileId)

      let bytes = 5
      await onS3({ HeadObject: () => ({ ContentLength: bytes, ETag: '"e"' }) }, async () => {
        expect((await ask(ben.id)).status).toBe(403)
        const signed = await ask(ana.id)
        expect(signed.status).toBe(200)
        const { fileId } = signed.body.data

        await withoutInsert(async () => {
          const refused = await finish(fileId)
          expect({ status: refused.status, code: codeOf(refused) }).toEqual({ status: 403, code: 'UPLOADS_NOT_ALLOWED' })
        })
        // Not stored yet, so not a file anyone can read.
        expect((await info(ana, fileId)).status).toBe(404)
        await smallFilesOnly(async () => {
          bytes = 500
          expect((await finish(fileId)).status).toBe(403)
          expect(await isRecorded(fileId)).toBe(false)
          bytes = 5
          expect((await finish(fileId)).status).toBe(200)
        })
        expect(await isRecorded(fileId)).toBe(true)
        expect((await info(ana, fileId)).status).toBe(200)
      })
    })

    it('hands the uploader a link only to a file their SELECT policy shows, however it was uploaded and however often they ask', async () => {
      const { POST: sign } = await import('@/app/api/v1/[projectId]/storage/signed-upload/route')
      const { POST: confirm } = await import('@/app/api/v1/[projectId]/storage/confirm-upload/route')
      const confirmed = async (fileId: string) =>
        (await answer((await confirm(req({ method: 'POST', path: `${STORAGE}/confirm-upload`, ...credentials(ana), json: { fileId } }), params())) as Response)).body.data
      const inParts = async (name: string) => {
        const started = await multipart(ana, '?action=initiate', { json: { bucket: 'photos', filename: `${ana.id}/${name}`, contentType: 'text/plain', contentLength: 5 } })
        const { uploadId } = started.body.data
        await multipart(ana, `?action=upload&uploadId=${uploadId}&partNumber=1&totalParts=1`, { bytes: 'parts', method: 'PUT' })
        return (await multipart(ana, `?action=complete&uploadId=${uploadId}&totalParts=1`)).body.data
      }
      expect((await upload(ana, `${ana.id}/shown.txt`)).body.data.url).toContain('token=')
      expect((await inParts('shown-parts.txt')).url).toContain('token=')

      // A bucket people hand files in to, and do not see again.
      await migrate(`ALTER POLICY "Own files" ON storage_objects USING (false)`)
      let fileId = ''
      try {
        const sent = await upload(ana, `${ana.id}/handed-in.txt`)
        expect({ status: sent.status, url: sent.body.data.url }).toEqual({ status: 200, url: null })
        expect((await inParts('handed-in-parts.txt')).url).toBeNull()
        await onS3({ HeadObject: () => ({ ContentLength: 5 }) }, async () => {
          const signed = await answer((await sign(
            req({ method: 'POST', path: `${STORAGE}/signed-upload`, ...credentials(ana), json: { bucket: 'photos', path: ana.id, filename: 'handed-in.png', contentType: 'image/png', contentLength: 5 } }),
            params(),
          )) as Response)
          fileId = signed.body.data.fileId
          for (let i = 0; i < 2; i++) expect(await confirmed(fileId)).toMatchObject({ status: 'complete', url: null })
        })
        expect((await upload('server', `${ana.id}/from-the-server.txt`)).body.data.url).toContain('token=')
      } finally {
        await migrate(`ALTER POLICY "Own files" ON storage_objects USING (uploaded_by = (SELECT auth.uid()::text))`)
      }
      expect((await confirmed(fileId)).url).toContain('token=')
    })

    it('asks about the size a multipart upload’s parts have on S3 before S3 puts them together', async () => {
      let parts = [4, 400]
      const sent: string[][] = []
      const answers = {
        CreateMultipartUpload: () => ({ UploadId: 'S3-upload' }),
        // Two pages, as S3 answers a long upload.
        ListParts: (input: any) =>
          input.PartNumberMarker
            ? { Parts: [{ PartNumber: 2, Size: parts[1] }, { PartNumber: 3, Size: 9_999 }] }
            : { Parts: [{ PartNumber: 1, Size: parts[0] }], IsTruncated: true, NextPartNumberMarker: '1' },
        CompleteMultipartUpload: () => ({ ETag: '"whole"' }),
      }
      await smallFilesOnly(async () => {
        let uploadId = ''
        sent.push(await onS3(answers, async () => {
          const started = await multipart(ana, '?action=initiate', { json: { bucket: 'photos', filename: `${ana.id}/long.txt`, contentType: 'text/plain', contentLength: 8 } })
          expect(started.status).toBe(200)
          uploadId = started.body.data.uploadId
          expect((await multipart(ana, `?action=complete&uploadId=${uploadId}&totalParts=2`, { json: { parts: [{ partNumber: 1, etag: '"1"' }, { partNumber: 2, etag: '"2"' }] } })).status).toBe(403)
        }))
        // The third part was sent and left out of the file, so it is not counted.
        parts = [4, 5]
        sent.push(await onS3(answers, async () => {
          const done = await multipart(ana, `?action=complete&uploadId=${uploadId}&totalParts=2`, { json: { parts: [{ partNumber: 1, etag: '"1"' }, { partNumber: 2, etag: '"2"' }] } })
          expect(done.status).toBe(200)
          expect((await recorded()).find((r) => r.id === done.body.data.id)).toMatchObject({ path: `${ana.id}/long.txt`, size: '9' })
        }))
      })
      expect(sent[0]).not.toContain('CompleteMultipartUpload')
      expect(sent[1]).toContain('CompleteMultipartUpload')
    })

    it('asks at each part of a multipart upload, and about the size the parts add up to', async () => {
      const start = (folder: string, contentLength: number, name = 'clip.txt') =>
        multipart(ana, '?action=initiate', { json: { bucket: 'photos', filename: `${folder}/${name}`, contentType: 'text/plain', contentLength } })
      const part = (uploadId: string, bytes: string) => multipart(ana, `?action=upload&uploadId=${uploadId}&partNumber=1&totalParts=1`, { bytes, method: 'PUT' })
      const complete = (uploadId: string) => multipart(ana, `?action=complete&uploadId=${uploadId}&totalParts=1`)

      expect((await start(ben.id, 5)).status).toBe(403)
      const started = await start(ana.id, 5)
      expect(started.status).toBe(200)
      const { uploadId } = started.body.data
      await withoutInsert(async () => expect((await part(uploadId, 'parts')).status).toBe(403))
      expect((await part(uploadId, 'parts')).status).toBe(200)
      await withoutInsert(async () => expect((await complete(uploadId)).status).toBe(403))
      const done = await complete(uploadId)
      expect(done.status).toBe(200)
      expect((await recorded()).find((r) => r.id === done.body.data.id)).toMatchObject({ path: `${ana.id}/clip.txt`, size: '5' })

      // A policy on the file's size is asked about the file, not about what was said of it.
      await smallFilesOnly(async () => {
        expect((await start(ana.id, 11, 'small.txt')).status).toBe(403)
        const small = await start(ana.id, 10, 'small.txt')
        expect(small.status).toBe(200)
        const before = { ...(await stored()), recorded: (await recorded()).length }
        expect((await part(small.body.data.uploadId, 'much more than ten bytes')).status).toBe(200)
        expect((await complete(small.body.data.uploadId)).status).toBe(403)
        // Its parts and its place in the bucket are gone with it.
        expect({ ...(await stored()), recorded: (await recorded()).length }).toEqual({ ...before, rows: before.rows - 1 })
      })
    })
  })

  describe('a bucket that replaces files of the same name', () => {
    it('asks for UPDATE on the file an upload would replace, as an upsert does', async () => {
      expect((await act('CREATE_BUCKET', { bucketName: 'avatars', uploads: 'policies' })).success).toBe(true)
      expect((await act('SET_BUCKET_POLICY', { bucketName: 'avatars', policy: 'policies' })).success).toBe(true)
      await prisma.storageBucket.updateMany({ where: { projectId, name: 'avatars' }, data: { overwriteStrategy: 'replace' } })
      await migrate(`CREATE POLICY "Own avatar" ON storage_objects FOR INSERT TO authenticated WITH CHECK (bucket_name = 'avatars' AND storage.filename(path) = auth.uid()::text || '.txt')`)
      const face = `${ana.id}.txt`
      expect((await upload(ana, face, { bucket: 'avatars', bytes: 'one' })).status).toBe(200)

      const refused = await upload(ana, face, { bucket: 'avatars', bytes: 'second' })
      expect({ status: refused.status, code: codeOf(refused) }).toEqual({ status: 403, code: 'UPLOADS_NOT_ALLOWED' })
      const at = async () => (await recorded()).filter((r) => r.bucket_name === 'avatars').map((r) => [r.path, r.size])
      expect(await at()).toEqual([[face, '3']])

      await migrate(`CREATE POLICY "Replace own avatar" ON storage_objects FOR UPDATE TO authenticated USING (uploaded_by = auth.uid()::text)`)
      expect((await upload(ana, face, { bucket: 'avatars', bytes: 'second' })).status).toBe(200)
      expect(await at()).toEqual([[face, '6']])
    })
  })

  describe('an upload the project reserves in its own table', () => {
    beforeAll(async () => {
      expect((await act('CREATE_BUCKET', { bucketName: 'submissions', uploads: 'policies' })).success).toBe(true)
      await migrate(
        `CREATE TABLE reservations (path text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), size bigint NOT NULL, expires_at timestamptz NOT NULL)`,
        `ALTER TABLE reservations ENABLE ROW LEVEL SECURITY`,
        `CREATE FUNCTION reserved(p_path text, p_size bigint) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
           DECLARE r "${schema}".reservations;
           BEGIN
             SELECT * INTO r FROM "${schema}".reservations x WHERE x.path = p_path AND x.user_id = auth.uid();
             IF NOT FOUND THEN RAISE EXCEPTION 'Reserve this upload first'; END IF;
             IF r.expires_at < now() THEN RAISE EXCEPTION 'This reservation has expired'; END IF;
             RETURN r.size = p_size;
           END $$`,
        `GRANT EXECUTE ON FUNCTION reserved(text, bigint) TO authenticated`,
        `CREATE POLICY "Reserved" ON storage_objects FOR INSERT TO authenticated WITH CHECK (bucket_name = 'submissions' AND reserved(path, size))`,
      )
    })

    it('is taken with a live reservation of its size, and refused in the project’s own words without one', async () => {
      const send = (bytes: string) => upload(ana, 'essay.txt', { bucket: 'submissions', bytes })
      const none = await send('words')
      expect({ status: none.status, code: codeOf(none), said: wordsOf(none) }).toEqual({ status: 403, code: 'UPLOADS_NOT_ALLOWED', said: 'Reserve this upload first' })

      await migrate(`INSERT INTO reservations VALUES ('essay.txt', '${ana.id}', 5, now() + interval '1 hour')`)
      expect((await send('too many words')).status).toBe(403)
      await migrate(`UPDATE reservations SET expires_at = now() - interval '1 second'`)
      expect(wordsOf(await send('words'))).toBe('This reservation has expired')
      await migrate(`UPDATE reservations SET expires_at = now() + interval '1 hour'`)
      expect((await send('words')).status).toBe(200)
    })

    it('runs the project’s own trigger for the file that is stored, and keeps nothing a question made it do', async () => {
      await migrate(
        `CREATE TABLE arrivals (path text)`,
        `CREATE FUNCTION note_arrival() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ BEGIN INSERT INTO "${schema}".arrivals VALUES (NEW.path); RETURN NULL; END $$`,
        `CREATE TRIGGER note_arrival AFTER INSERT ON storage_objects FOR EACH ROW EXECUTE FUNCTION note_arrival()`,
      )
      try {
        expect((await upload(ana, `${ana.id}/arrives.txt`)).status).toBe(200)
        expect((await upload(ana, `${ben.id}/arrives.txt`)).status).toBe(403)
        expect(await asSuper(`SELECT path FROM "${schema}".arrivals`)).toEqual([{ path: `${ana.id}/arrives.txt` }])
      } finally {
        await migrate(`DROP TRIGGER note_arrival ON storage_objects`)
      }
    })
  })

  describe('a policy that fails instead of answering', () => {
    const during = async (policy: string, work: () => Promise<void>) => {
      await migrate(policy)
      try {
        await work()
      } finally {
        await migrate(`DROP POLICY "Broken" ON storage_objects`)
      }
    }

    it('refuses in PostgreSQL’s words, never as an empty bucket, when it reads a table the user may not', async () => {
      await migrate(`CREATE TABLE IF NOT EXISTS blocked (user_id uuid)`)
      const mine = (await recorded()).find((r) => r.uploaded_by === ana.id && r.bucket_name === 'photos')!
      await during(`CREATE POLICY "Broken" ON storage_objects AS RESTRICTIVE FOR ALL TO authenticated USING (NOT EXISTS (SELECT 1 FROM blocked b WHERE b.user_id = auth.uid()))`, async () => {
        for (const r of [await list(ana), await info(ana, mine.id)]) {
          expect({ status: r.status, code: codeOf(r) }).toEqual({ status: 403, code: 'STORAGE_POLICY_FAILED' })
          expect(wordsOf(r)).toBe('A policy on storage_objects failed, so nothing was shown: permission denied for table blocked')
        }
        const refused = await upload(ana, `${ana.id}/blocked.txt`)
        expect({ status: refused.status, said: wordsOf(refused) }).toEqual({ status: 403, said: 'permission denied for table blocked' })
      })
      expect((await list(ana)).status).toBe(200)
    })

    it('refuses an upload whose folder a policy cannot read as a uuid, and says so', async () => {
      await during(`CREATE POLICY "Broken" ON storage_objects FOR INSERT TO authenticated WITH CHECK ((storage.foldername(path))[1]::uuid = auth.uid())`, async () => {
        const refused = await upload(ana, 'not-a-uuid/x.txt')
        expect(refused.status).toBe(403)
        expect(wordsOf(refused)).toContain('invalid input syntax for type uuid: "not-a-uuid"')
        expect((await upload(ana, `${ana.id}/a-uuid.txt`)).status).toBe(200)
      })
    })
  })

  describe('storage_objects itself', () => {
    it('is not served by the REST API, to users or to the app’s server', async () => {
      for (const key of [publicKey, serviceKey]) {
        for (const door of [`/api/v2/${projectId}/storage_objects`, `/api/v1/${projectId}/db/storage_objects`]) {
          const res = await fetch(`${base}${door}`, { headers: { 'x-api-key': key, ...(key === publicKey ? { 'x-user-token': ana.token } : {}) } })
          expect({ door, status: res.status }).toEqual({ door, status: 404 })
        }
      }
    })

    it('does not answer the question itself over RPC', async () => {
      clearRpcAllowedCache(projectId)
      for (const key of [publicKey, serviceKey]) {
        const res = await fetch(`${base}/api/v1/${projectId}/rpc/backenly_storage_may`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify({ p_operation: 'read', p_object: {} }),
        })
        expect({ status: res.status, code: ((await res.json()) as any).code }).toEqual({ status: 403, code: 'RESERVED_FUNCTION' })
      }
    })

    it('takes no row written by hand, even one the project’s policies would let in', async () => {
      const row = `(gen_random_uuid(), 'b', 'photos', '${ana.id}/by-hand.txt', 1, '${ana.id}')`
      const refused = await asSignedIn(ana, `INSERT INTO storage_objects (id, bucket_id, bucket_name, path, size, uploaded_by) VALUES ${row}`)
      expect(refused).toMatchObject({ code: '42501', message: expect.stringContaining('it is changed by storing and deleting files, not directly') })
      expect(await asSignedIn(ana, `DELETE FROM storage_objects WHERE uploaded_by = '${ana.id}'`)).toMatchObject({ code: '42501' })
    })

    it('keeps a privilege the project’s migration takes away taken away', async () => {
      await migrate(`REVOKE INSERT, SELECT ON storage_objects FROM authenticated`)
      try {
        for (let i = 0; i < 2; i++) {
          const refused = await upload(ana, `${ana.id}/revoked.txt`)
          expect({ status: refused.status, code: codeOf(refused) }).toEqual({ status: 403, code: 'UPLOADS_NOT_ALLOWED' })
          expect(await list(ana)).toMatchObject({ status: 200, names: [], total: 0 })
          // As another server starting would look.
          forgetStoragePolicyInstalls()
        }
        expect((await act('SET_BUCKET_UPLOADS', { bucketName: 'photos', uploads: 'policies' })).success).toBe(true)
        expect((await upload(ana, `${ana.id}/revoked.txt`)).status).toBe(403)
      } finally {
        await migrate(`GRANT INSERT, SELECT ON storage_objects TO authenticated`)
      }
      expect((await upload(ana, `${ana.id}/granted.txt`)).status).toBe(200)
    })

    it('keeps its record when the project’s migration forces row-level security on it', async () => {
      await migrate(`ALTER TABLE storage_objects FORCE ROW LEVEL SECURITY`)
      try {
        clearStorageObjectsCache()
        const put = await upload(ana, `${ana.id}/forced.txt`)
        expect(put.status).toBe(200)
        expect((await recorded()).map((r) => r.id)).toContain(put.body.data.id)
        expect((await info(ana, put.body.data.id)).status).toBe(200)
        expect(await reconcileStorageObjects(projectId)).toEqual({ inserted: 0, updated: 0, removed: 0 })
        expect((await info(carol, put.body.data.id)).status).toBe(404)
      } finally {
        await migrate(`ALTER TABLE storage_objects NO FORCE ROW LEVEL SECURITY`)
      }
    })
  })

  describe('when the question cannot be asked', () => {
    it('puts back what a restore took, and answers', async () => {
      await asSuper(`DROP FUNCTION "${schema}".backenly_storage_may(text, jsonb)`, `DROP FUNCTION "${schema}".backenly_storage_list(text, text, int, int)`)
      expect((await upload(ana, `${ana.id}/after-a-restore.txt`)).status).toBe(200)
      expect((await list(ana)).names).toContain(`${ana.id}/after-a-restore.txt`)
    })

    it('takes up again on a table the project dropped, once its policies are written on the new one', async () => {
      const policies = await asSuper<{ sql: string }>(
        `SELECT format('CREATE POLICY %I ON storage_objects AS %s FOR %s TO %s%s%s', policyname, permissive, cmd, array_to_string(roles, ', '),
                       ' USING (' || qual || ')', ' WITH CHECK (' || with_check || ')') AS sql
           FROM pg_policies WHERE schemaname = '${schema}' AND tablename = 'storage_objects' AND roles && ARRAY['anon', 'authenticated']::name[]`,
      )
      const mine = (await recorded()).filter((r) => r.uploaded_by === ana.id)
      await migrate(`DROP TABLE storage_objects CASCADE`)
      // Made again by the next upload, the app's server's here, and by the daily reconciliation.
      expect((await upload('server', 'public/after-a-drop.txt')).status).toBe(200)
      await reconcileStorageObjects(projectId)
      expect((await recorded()).filter((r) => r.uploaded_by === ana.id).map((r) => r.id).sort()).toEqual(mine.map((r) => r.id).sort())

      expect((await upload(ana, `${ana.id}/no-policy-now.txt`)).status).toBe(403)
      expect(await list(ana)).toMatchObject({ status: 200, names: [], total: 0 })
      expect(await asSignedIn(ana, `SELECT 1 FROM storage_objects`)).toBe('ok')

      await syncDirectAccessGrants(projectId)
      await migrate(...policies.map((p) => p.sql))
      expect((await upload(ana, `${ana.id}/policies-back.txt`)).status).toBe(200)
      expect((await list(ana)).names).toContain(`${ana.id}/policies-back.txt`)
    })

    it('answers 503 and allows nothing while the data plane is away', async () => {
      const before = await stored()
      const mine = (await recorded()).find((r) => r.uploaded_by === ana.id && r.bucket_name === 'photos')!
      process.env.PGRST_HOST_URL = 'http://127.0.0.1:9'
      try {
        for (const r of [await upload(ana, `${ana.id}/away.txt`), await list(ana), await info(ana, mine.id), await remove(ana, mine.id)]) {
          expect({ status: r.status, code: codeOf(r) }).toEqual({ status: 503, code: 'STORAGE_POLICY_UNAVAILABLE' })
        }
        expect((await download(mine.id, { as: ana })).status).toBe(503)
        // The app's server is not asked, so it carries on.
        expect((await info('server', mine.id)).status).toBe(200)
      } finally {
        process.env.PGRST_HOST_URL = hostUrl
      }
      expect(await stored()).toEqual(before)
      expect((await info(ana, mine.id)).status).toBe(200)
    })

    it('refuses every user once Backenly manages the security again, and the app’s server nothing', async () => {
      const mine = (await recorded()).find((r) => r.uploaded_by === ana.id && r.bucket_name === 'photos')!
      await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'managed' } })
      clearStorageObjectsCache()
      try {
        expect((await upload(ana, `${ana.id}/managed.txt`)).status).toBe(503)
        expect((await info(ana, mine.id)).status).toBe(503)
        expect((await info('server', mine.id)).status).toBe(200)
      } finally {
        await prisma.project.update({ where: { id: projectId }, data: { securityMode: 'customer' } })
        clearStorageObjectsCache()
      }
    })
  })

  describe('storage.foldername, storage.filename and storage.extension', () => {
    it('answer as Supabase’s own do', async () => {
      const rows = await migrate<{ name: string; folders: string[] | null; file: string | null; ext: string | null }>(
        `SELECT name, storage.foldername(name) AS folders, storage.filename(name) AS file, storage.extension(name) AS ext
           FROM unnest(ARRAY['a/b/c.png', 'c.png', 'a/b/', '/a/b.txt', 'archive.tar.gz', 'a.b/noext', '.env', 'é/ü/ñ.jpg']) WITH ORDINALITY AS t(name, n) ORDER BY n`,
      )
      expect(rows).toEqual([
        { name: 'a/b/c.png', folders: ['a', 'b'], file: 'c.png', ext: 'png' },
        { name: 'c.png', folders: [], file: 'c.png', ext: 'png' },
        { name: 'a/b/', folders: ['a', 'b'], file: '', ext: '' },
        { name: '/a/b.txt', folders: ['', 'a'], file: 'b.txt', ext: 'txt' },
        { name: 'archive.tar.gz', folders: [], file: 'archive.tar.gz', ext: 'gz' },
        { name: 'a.b/noext', folders: ['a.b'], file: 'noext', ext: 'noext' },
        { name: '.env', folders: [], file: '.env', ext: 'env' },
        { name: 'é/ü/ñ.jpg', folders: ['é', 'ü'], file: 'ñ.jpg', ext: 'jpg' },
      ])
    })

    it('are Backenly’s, and not the project’s to change', async () => {
      expect(await storageSchemaIsOurs(await workspaceRawClient(projectId))).toBe(true)
      const changed = await migrate(`CREATE OR REPLACE FUNCTION storage.filename(name text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT '' $$`).then(() => 'ok', (e: any) => e.code)
      expect(changed).toBe('42501')
    })
  })
})
