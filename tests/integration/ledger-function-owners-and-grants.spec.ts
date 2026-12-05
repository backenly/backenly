/**
 * THE CHANGE LEDGER KEEPS A FUNCTION'S OWNER AND CALLERS
 * ======================================================
 *
 * A project's own SQL function runs as its owner, so a restore must bring back
 * the owner and the callers it had, not only its definition. The ledger's
 * checkpoints record both: a change to who may call a function is a change in
 * History that restoring undoes, a dropped function comes back with the
 * callers it had, and a snapshot restore hands a project function back to the
 * project's function role with its grants, instead of leaving it callable by
 * nobody.
 *
 * Real database, MCP door, approvals and change ledger; only PostgREST's
 * schema registry is stubbed.
 */

jest.mock('@/lib/postgrest/registration', () => {
  const actual = jest.requireActual('@/lib/postgrest/registration')
  return {
    ...actual,
    registerSchemaByName: async (schema: string) => ({ registered: true, schema }),
    ensureSchemaRegistered: async (projectId: string) => ({ registered: true, schema: `workspace_${projectId}` }),
    unregisterSchema: async () => {},
  }
})

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { Client } from 'pg'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { forgetProtection } from '@/lib/branches/protection'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { recoverChange } from '@/lib/changes/recovery'
import { decideApproval } from '@/lib/mcp/approvals'
import { captureAccess, restoreAccess } from '@/lib/security/restore-access'
import type { WorkspaceRawClient } from '@/lib/data-plane/regional'

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? ''
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

let ownerId: string
let projectId: string
let schema: string
let mcpKey: string

async function call(tool: string, args: Record<string, unknown> = {}) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': mcpKey },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

async function migrate(sql: string) {
  const r = await call('apply_migration', { sql })
  if (!r.body.ok && r.body.status !== 'awaiting_approval') throw new Error(`migration failed: ${JSON.stringify(r.body)}`)
  return r.body
}

const may = async (role: string, sch: string, signature: string) =>
  (await prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, role, `"${sch}".${signature}`))[0].ok

const ownerOf = async (sch: string, name: string) =>
  (await prisma.$queryRawUnsafe<Array<{ owner: string }>>(
    `SELECT pg_get_userbyid(p.proowner)::text AS owner FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2`,
    sch, name))[0]?.owner ?? null

const functionRole = async () =>
  (await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { sqlFunctionRole: true } })).sqlFunctionRole!

const latestChange = () => prisma.backendChange.findFirst({ where: { projectId }, orderBy: { seq: 'desc' } })

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$`)
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION public.backenly_app_role() RETURNS text LANGUAGE sql STABLE AS $f$
    SELECT coalesce(nullif(current_setting('backenly.app_role', true), ''),
      (SELECT rolname::text FROM pg_roles WHERE rolname = 'backenly_app'),
      (SELECT rolname::text FROM pg_roles WHERE rolname = 'backenly_user'), current_user::text) $f$`)
  const installer = new Client({ connectionString: url })
  await installer.connect()
  await installer.query(fs.readFileSync(path.join(process.cwd(), 'scripts', 'sql', 'sql-functions.sql'), 'utf8'))
  await installer.end()

  const email = `ledger-fn-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Ada Owner' } })).id
  const project = await createProvisionedProject({ name: 'ledger-fn', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
  mcpKey = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'Claude Code', keyPrefix: mcpKey.slice(0, 12), keyHash: hashApiKey(mcpKey),
      userId: ownerId, projectId, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })
  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: false } })
  forgetProtection(projectId)
  await migrate(`CREATE FUNCTION greeting() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'hello' $$`)
  await migrate(`GRANT EXECUTE ON FUNCTION greeting() TO anon`)
}, 240_000)

afterAll(async () => {
  for (const s of [schema, `${schema}_aside`]) if (s) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${s}" CASCADE`).catch(() => {})
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`).catch(() => [])
  for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  const role = projectId ? await functionRole().catch(() => null) : null
  if (role) await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${role}"`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
  forgetProtection()
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 240_000)

describe('who may call a function', () => {
  it('is a change in History when it changes', async () => {
    const before = await latestChange()
    await migrate(`REVOKE EXECUTE ON FUNCTION greeting() FROM anon`)
    const change = await latestChange()
    expect(change?.seq).toBeGreaterThan(before?.seq ?? 0)
    expect(JSON.stringify(change?.footprint)).toContain('owner or callers changed')
    expect(await may('anon', schema, 'greeting()')).toBe(false)
  })

  it('comes back when that change is restored', async () => {
    const change = await latestChange()
    const restored = await recoverChange(projectId, change!.id, { mode: 'manual', actorUserId: ownerId, acknowledged: null })
    expect(restored).toMatchObject({ ok: true })
    expect(await may('anon', schema, 'greeting()')).toBe(true)
    expect(await ownerOf(schema, 'greeting')).toBe(await functionRole())
  })
})

describe('a dropped function, restored', () => {
  it('comes back with the owner and the callers it had', async () => {
    const parked = await migrate(`DROP FUNCTION greeting()`)
    expect(parked.status).toBe('awaiting_approval')
    expect((await decideApproval({ projectId, approvalId: parked.approval.id, approverUserId: ownerId, decision: 'approve' })).status).toBe('executed')
    expect(await ownerOf(schema, 'greeting')).toBeNull()
    const drop = await prisma.backendChange.findFirst({ where: { projectId, title: { contains: 'DROP_SQL_FUNCTION' } }, orderBy: { seq: 'desc' } })
    const restored = await recoverChange(projectId, drop!.id, { mode: 'manual', actorUserId: ownerId, acknowledged: null })
    expect(restored).toMatchObject({ ok: true })
    expect(await ownerOf(schema, 'greeting')).toBe(await functionRole())
    expect(await may('anon', schema, 'greeting()')).toBe(true)
    expect(await may('authenticated', schema, 'greeting()')).toBe(true)
    expect(await may('public', schema, 'greeting()')).toBe(false)
    const recovery = await latestChange()
    expect(recovery?.status).toBe('healthy')
  })
})

describe('a snapshot restore', () => {
  /** restoreAccess and captureAccess read and write through these two calls. */
  const raw = (client: Client): WorkspaceRawClient => ({
    $queryRawUnsafe: async (query: string, ...params: unknown[]) => (await client.query(query, params)).rows,
    $executeRawUnsafe: async (query: string, ...params: unknown[]) => (await client.query(query, params)).rowCount ?? 0,
  }) as unknown as WorkspaceRawClient

  it('hands a project function back to the function role with the callers it had, not to nobody', async () => {
    const aside = `${schema}_aside`
    // The schema the restore replaces, kept aside, and the one replayed from a
    // dump with no owners or privileges: the function is the replay's, callable by PUBLIC.
    await prisma.$executeRawUnsafe(`ALTER SCHEMA "${schema}" RENAME TO "${aside}"`)
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION "${schema}".greeting() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = "${schema}", pg_temp AS $$ SELECT 'hello' $$`)
    const client = new Client({ connectionString: url })
    await client.connect()
    try {
      const db = raw(client)
      const result = await restoreAccess(db, {
        schema,
        captured: await captureAccess(db, aside),
        ownerRole: 'bkn_own_000000000000',
        customerManaged: false,
      })
      expect(result.functionsClosed).toEqual([])
      expect(result.functionsReowned).toEqual([`"${schema}"."greeting"()`])
    } finally {
      await client.end()
    }
    expect(await ownerOf(schema, 'greeting')).toBe(await functionRole())
    expect(await may('anon', schema, 'greeting()')).toBe(true)
    expect(await may('public', schema, 'greeting()')).toBe(false)
  })
})
