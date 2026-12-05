/**
 * PREVIEW BRANCHES CARRY A PROJECT'S OWN SQL FUNCTIONS
 * ====================================================
 *
 * A branch is cut with production's functions, re-pointed at the branch's
 * schema, owned by the project's function role and callable by the same
 * callers. A function created or replaced on the branch reaches production
 * through the merge, which replays the branch's statement. A merge is refused
 * while production's function has changed since the branch was cut, as it is
 * for a table the branch touches.
 *
 * Real database, MCP door, branch engine and change ledger; only PostgREST's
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
import { createBranch, discardBranch, mergeBranch } from '@/lib/branches/engine'
import { forgetProtection } from '@/lib/branches/protection'
import { closeChangeLockPool } from '@/lib/changes/lock'

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? ''
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

let ownerId: string
let projectId: string
let schema: string
let mcpKey: string

async function migrate(sql: string, branchId?: string) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': mcpKey },
    body: JSON.stringify({ tool: 'apply_migration', args: { sql, ...(branchId ? { branchId } : {}) } }),
  }))
  const body = await res.json() as any
  if (!body.ok) throw new Error(`migration failed: ${JSON.stringify(body)}`)
  return body
}

async function newBranch(name: string) {
  const made = await createBranch(projectId, ownerId, name)
  if (!made.ok) throw new Error(`createBranch failed: ${(made as any).error}`)
  return (made as any).branch as { id: string; schemaName: string }
}

const result = async (sch: string, name: string) =>
  (await prisma.$queryRawUnsafe<Array<{ v: string }>>(`SELECT "${sch}".${name}() AS v`))[0].v

async function fn(sch: string, name: string) {
  const rows = await prisma.$queryRawUnsafe<Array<{ owner: string; config: string[] | null; anon: boolean }>>(
    `SELECT pg_get_userbyid(p.proowner)::text AS owner, p.proconfig AS config, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2`,
    sch, name)
  return rows[0] ?? null
}

const functionRole = async () =>
  (await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { sqlFunctionRole: true } })).sqlFunctionRole!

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

  const email = `branch-fn-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Ada Owner' } })).id
  const project = await createProvisionedProject({ name: 'branch-fn', userId: ownerId })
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
  await migrate(`CREATE FUNCTION farewell() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'bye' $$`)
}, 240_000)

afterAll(async () => {
  const branches = await prisma.workspaceBranch.findMany({ where: { projectId }, select: { schemaName: true } }).catch(() => [])
  for (const b of branches) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${b.schemaName}" CASCADE`).catch(() => {})
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`).catch(() => [])
  for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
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

describe('cutting a branch', () => {
  it('copies production\'s functions, re-pointed at the branch, owned by the function role, with their callers', async () => {
    const branch = await newBranch('copies-functions')
    try {
      const copied = await fn(branch.schemaName, 'greeting')
      expect(copied?.owner).toBe(await functionRole())
      expect(copied?.config).toEqual([`search_path="${branch.schemaName}", pg_temp`])
      expect(copied?.anon).toBe(true)
      expect((await fn(branch.schemaName, 'farewell'))?.anon).toBe(false)
      expect(await result(branch.schemaName, 'greeting')).toBe('hello')
    } finally {
      await discardBranch(projectId, ownerId, branch.id)
    }
  })
})

describe('merging a branch', () => {
  it('brings a function replaced or created on the branch to production', async () => {
    const branch = await newBranch('replaces-greeting')
    await migrate(`CREATE OR REPLACE FUNCTION greeting() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'hello from the branch' $$`, branch.id)
    await migrate(`CREATE FUNCTION branch_made() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'new' $$`, branch.id)
    expect(await result(schema, 'greeting')).toBe('hello')
    expect(await fn(schema, 'branch_made')).toBeNull()
    const merged = await mergeBranch(projectId, ownerId, branch.id)
    expect(merged).toMatchObject({ ok: true })
    expect(await result(schema, 'greeting')).toBe('hello from the branch')
    expect(await result(schema, 'branch_made')).toBe('new')
    const greeting = await fn(schema, 'greeting')
    expect(greeting?.owner).toBe(await functionRole())
    expect(greeting?.anon).toBe(true)
  })

  it('is refused while production\'s function has changed since the branch was cut', async () => {
    const branch = await newBranch('replaces-farewell')
    try {
      await migrate(`CREATE OR REPLACE FUNCTION farewell() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'bye from the branch' $$`, branch.id)
      await migrate(`CREATE OR REPLACE FUNCTION farewell() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'bye from production' $$`)
      const merged = await mergeBranch(projectId, ownerId, branch.id) as any
      expect(merged.ok).toBe(false)
      expect(merged.code).toBe('MERGE_CONFLICT')
      expect(merged.error).toContain('function farewell()')
      expect(await result(schema, 'farewell')).toBe('bye from production')
    } finally {
      await discardBranch(projectId, ownerId, branch.id).catch(() => {})
    }
  })
})
