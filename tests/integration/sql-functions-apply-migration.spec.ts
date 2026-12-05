/**
 * A PROJECT'S OWN SQL FUNCTIONS, CREATED WITH apply_migration
 * ===========================================================
 *
 * Two projects on one database. An agent creates functions in the first with
 * apply_migration; each is SECURITY DEFINER, owned by the project's function
 * role, with search_path pinned to the project's schema and pg_temp, callable
 * by signed-in users and server keys, and by signed-out callers only once a
 * GRANT names anon. Called the way the REST API calls it (a NOSUPERUSER
 * session that switches to `authenticated` with the caller's claims), a
 * function reads what the caller's row rules allow, reaches nothing of the
 * other project's even after rewriting its own claims, and cannot switch role.
 * A clause Backenly writes itself is refused with the whole migration. A
 * function is dropped only through a person's approval, and restoring that
 * change brings it back under the project's function role.
 *
 * Real database, real MCP door, approvals and change ledger; only PostgREST's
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
import { dispatchTool } from '@/lib/ai/brain/tools'
import { createBranch, discardBranch } from '@/lib/branches/engine'
import { forgetProtection } from '@/lib/branches/protection'
import { withChangeAttribution } from '@/lib/changes/ledger'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { recoverChange } from '@/lib/changes/recovery'
import { decideApproval } from '@/lib/mcp/approvals'

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? ''
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

let ownerId: string
let projectA: string
let projectB: string
let schemaA: string
let schemaB: string
let mcpKey: string
const user1 = crypto.randomUUID()
const user2 = crypto.randomUUID()

async function call(tool: string, args: Record<string, unknown> = {}) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': mcpKey },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

const migrate = (sql: string, branchId?: string) => call('apply_migration', { sql, ...(branchId ? { branchId } : {}) })

/**
 * A call the way the REST API makes it: a session as the NOSUPERUSER
 * authenticator, switched to the caller's role, with the caller's claims.
 */
async function asCaller(role: 'anon' | 'authenticated', claims: Record<string, unknown>, sql: string): Promise<{ rows?: any[]; error?: string }> {
  const c = new Client({ connectionString: url })
  await c.connect()
  try {
    await c.query('BEGIN')
    await c.query('SET LOCAL SESSION AUTHORIZATION backenly_authenticator')
    await c.query(`SET LOCAL ROLE ${role}`)
    await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role, ...claims })])
    return { rows: (await c.query(sql)).rows }
  } catch (err) {
    return { error: (err as Error).message }
  } finally {
    await c.query('ROLLBACK').catch(() => {})
    await c.end()
  }
}

async function fn(schema: string, name: string) {
  const rows = await prisma.$queryRawUnsafe<Array<{ owner: string; definer: boolean; config: string[] | null; signature: string }>>(
    `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig AS config,
            p.oid::regprocedure::text AS signature
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2`,
    schema, name)
  return rows[0] ?? null
}

const executable = async (role: string, schema: string, signature: string) =>
  (await prisma.$queryRawUnsafe<Array<{ ok: boolean }>>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, role, `"${schema}".${signature}`))[0].ok

const functionRole = async () =>
  (await prisma.project.findUniqueOrThrow({ where: { id: projectA }, select: { sqlFunctionRole: true } })).sqlFunctionRole

async function personCreatesTable(projectId: string, tableName: string, columns: Array<{ name: string; type: string }>) {
  const made = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
    dispatchTool('create_table', { tableName, columns }, { projectId, userId: ownerId, createdThisTurn: new Set<string>() }))
  if (!made.ok) throw new Error(`setup create_table ${tableName} failed: ${made.summary}`)
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backenly_authenticator') THEN CREATE ROLE backenly_authenticator LOGIN NOINHERIT; END IF;
  END $$`)
  await prisma.$executeRawUnsafe(`GRANT anon, authenticated, service_role TO backenly_authenticator`)
  // The installer's helper, in the suite's database, as scripts/postgrest-install.sh puts it there.
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION public.backenly_app_role() RETURNS text LANGUAGE sql STABLE AS $f$
    SELECT coalesce(nullif(current_setting('backenly.app_role', true), ''),
      (SELECT rolname::text FROM pg_roles WHERE rolname = 'backenly_app'),
      (SELECT rolname::text FROM pg_roles WHERE rolname = 'backenly_user'), current_user::text) $f$`)
  const installer = new Client({ connectionString: url })
  await installer.connect()
  await installer.query(fs.readFileSync(path.join(process.cwd(), 'scripts', 'sql', 'sql-functions.sql'), 'utf8'))
  await installer.end()

  const email = `sqlfn-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Ada Owner' } })).id
  const a = await createProvisionedProject({ name: 'sqlfn-a', userId: ownerId })
  const b = await createProvisionedProject({ name: 'sqlfn-b', userId: ownerId })
  projectA = a.id
  schemaA = a.postgresSchema
  projectB = b.id
  schemaB = b.postgresSchema
  mcpKey = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'Claude Code', keyPrefix: mcpKey.slice(0, 12), keyHash: hashApiKey(mcpKey),
      userId: ownerId, projectId: projectA, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })

  await personCreatesTable(projectA, 'items', [{ name: 'owner_id', type: 'uuid' }, { name: 'title', type: 'text' }])
  await personCreatesTable(projectB, 'secret', [{ name: 'note', type: 'text' }])
  await prisma.$executeRawUnsafe(`INSERT INTO "${schemaA}".items (owner_id, title) VALUES ($1::uuid, 'first of one'), ($2::uuid, 'first of two')`, user1, user2)
  await prisma.$executeRawUnsafe(`INSERT INTO "${schemaB}".secret (note) VALUES ('belongs to b')`)
  // What registering a project's schema gives the REST API's roles
  // (backenly_pgrst_prepare_schema), on both projects as production has it.
  for (const s of [schemaA, schemaB]) {
    await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA "${s}" TO anon, authenticated, service_role`)
    await prisma.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${s}" TO authenticated, service_role`)
    await prisma.$executeRawUnsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA "${s}" TO anon`)
  }
  // Production takes the migrations directly here; a branch is tested on its own below.
  await prisma.project.update({ where: { id: projectA }, data: { protectedProduction: false } })
  forgetProtection(projectA)
}, 240_000)

afterAll(async () => {
  for (const id of [projectA, projectB]) {
    if (!id) continue
    const branches = await prisma.workspaceBranch.findMany({ where: { projectId: id }, select: { schemaName: true } }).catch(() => [])
    for (const br of branches) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${br.schemaName}" CASCADE`).catch(() => {})
    const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${id}_r%'`).catch(() => [])
    for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${id}" CASCADE`).catch(() => {})
  }
  const role = projectA ? await functionRole().catch(() => null) : null
  if (role) await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${role}"`).catch(() => {})
  for (const id of [projectA, projectB]) if (id) await prisma.project.delete({ where: { id } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
  forgetProtection()
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 240_000)

describe('creating a function', () => {
  beforeAll(async () => {
    const r = await migrate(`CREATE FUNCTION item_titles() RETURNS SETOF text LANGUAGE sql STABLE AS $$ SELECT title FROM items ORDER BY title $$`)
    if (!r.body.ok) throw new Error(`create failed: ${JSON.stringify(r.body)}`)
  }, 60_000)

  it('makes it SECURITY DEFINER, owned by the project\'s function role, with search_path pinned to the project\'s schema', async () => {
    const f = await fn(schemaA, 'item_titles')
    expect(f).not.toBeNull()
    expect(f!.definer).toBe(true)
    expect(f!.owner).toBe(await functionRole())
    expect(f!.config).toEqual([`search_path="${schemaA}", pg_temp`])
  })

  it('lets signed-in users and server keys call it, and not signed-out callers', async () => {
    expect(await executable('authenticated', schemaA, 'item_titles()')).toBe(true)
    expect(await executable('service_role', schemaA, 'item_titles()')).toBe(true)
    expect(await executable('anon', schemaA, 'item_titles()')).toBe(false)
  })

  it('is a governed change in History', async () => {
    const change = await prisma.backendChange.findFirst({ where: { projectId: projectA }, orderBy: { seq: 'desc' } })
    expect(change?.summary).toContain('item_titles')
    expect(change?.status).toBe('healthy')
  })
})

describe('calling a function the way the REST API does', () => {
  it('reads what the caller\'s row rules allow, and nothing more', async () => {
    const one = await asCaller('authenticated', { sub: user1 }, `SELECT * FROM "${schemaA}".item_titles() AS t(title)`)
    expect(one.error).toBeUndefined()
    expect(one.rows!.map((r) => r.title)).toEqual(['first of one'])
  })

  it('reaches no other project\'s tables, even after rewriting its own claims', async () => {
    const made = await migrate(
      `CREATE FUNCTION peek() RETURNS bigint LANGUAGE plpgsql AS $$
       BEGIN
         PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
         RETURN (SELECT count(*) FROM "${schemaB}".secret);
       END $$`)
    expect(made.body.ok).toBe(true)
    // The caller's own role may use the other project's schema, as the REST
    // roles may on a shared database; the function runs as its project's role.
    const r = await asCaller('authenticated', { sub: user1 }, `SELECT "${schemaA}".peek() AS n`)
    expect(r.error).toBe(`permission denied for schema ${schemaB}`)
    // Called by the platform's own connection too: it runs as the function role.
    await expect(prisma.$queryRawUnsafe(`SELECT "${schemaA}".peek() AS n`)).rejects.toThrow(`permission denied for schema ${schemaB}`)
  })

  it('cannot switch to another role', async () => {
    const made = await migrate(`CREATE FUNCTION become() RETURNS text LANGUAGE plpgsql AS $$ BEGIN EXECUTE 'SET ROLE service_role'; RETURN current_user; END $$`)
    expect(made.body.ok).toBe(true)
    const r = await asCaller('authenticated', { sub: user1 }, `SELECT "${schemaA}".become() AS who`)
    expect(r.error).toMatch(/cannot set parameter "role" within security-definer function/)
  })
})

describe('what Backenly writes itself is refused, with the whole migration', () => {
  it('refuses SECURITY DEFINER sent by the agent, and applies nothing else', async () => {
    const r = await migrate(
      `CREATE TABLE never_made (x text);
       CREATE FUNCTION mine() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$`)
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('FUNCTION_SECURITY_CLAUSE')
    const [made] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'never_made'`, schemaA)
    expect(made.n).toBe(0)
  })

  it('refuses a built-in function\'s name', async () => {
    const r = await migrate(`CREATE FUNCTION lower(x text) RETURNS text LANGUAGE sql AS $$ SELECT x $$`)
    expect(r.body.ok).toBe(false)
    expect(JSON.stringify(r.body)).toContain('built-in PostgreSQL function')
    expect(await fn(schemaA, 'lower')).toBeNull()
  })
})

describe('who may call a function', () => {
  it('opens it to signed-out callers only when a GRANT names anon', async () => {
    const r = await migrate(`GRANT EXECUTE ON FUNCTION item_titles() TO anon`)
    if (!r.body.ok) throw new Error(`grant failed: ${JSON.stringify(r.body)}`)
    expect(await executable('anon', schemaA, 'item_titles()')).toBe(true)
    const anon = await asCaller('anon', {}, `SELECT * FROM "${schemaA}".item_titles() AS t(title)`)
    expect(anon.error).toBeUndefined()
    expect(anon.rows).toEqual([])
  })

  it('never grants to PUBLIC', async () => {
    const r = await migrate(`GRANT EXECUTE ON FUNCTION item_titles() TO PUBLIC`)
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('GRANT_TO_PUBLIC')
  })
})

describe('on a preview branch', () => {
  it('creates the function in the branch\'s schema only, pinned to that schema', async () => {
    const made = await createBranch(projectA, ownerId, 'functions-branch')
    if (!made.ok) throw new Error(`createBranch failed: ${(made as any).error}`)
    const branch = (made as any).branch as { id: string; schemaName: string }
    try {
      const r = await migrate(`CREATE FUNCTION branch_only() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`, branch.id)
      expect(r.body.ok).toBe(true)
      const f = await fn(branch.schemaName, 'branch_only')
      expect(f?.owner).toBe(await functionRole())
      expect(f?.config).toEqual([`search_path="${branch.schemaName}", pg_temp`])
      expect(await fn(schemaA, 'branch_only')).toBeNull()
    } finally {
      await discardBranch(projectA, ownerId, branch.id)
    }
  })
})

describe('dropping a function', () => {
  let approvalId: string

  it('waits for a person, on a card that names the function and says why it waits', async () => {
    const r = await migrate(`DROP FUNCTION item_titles()`)
    expect(r.body.status).toBe('awaiting_approval')
    approvalId = r.body.approval.id
    const row = await prisma.agentApprovalRequest.findUniqueOrThrow({ where: { id: approvalId } })
    expect(row.tool).toBe('drop_sql_function')
    expect(JSON.stringify(row)).toContain('item_titles()')
    expect(row.message).toContain('/rpc/item_titles stop working')
    expect(await fn(schemaA, 'item_titles')).not.toBeNull()
  })

  it('is dropped once approved', async () => {
    const decided = await decideApproval({ projectId: projectA, approvalId, approverUserId: ownerId, decision: 'approve' })
    expect(decided.status).toBe('executed')
    expect(await fn(schemaA, 'item_titles')).toBeNull()
  })

  it('comes back under the project\'s function role when the drop is restored', async () => {
    const change = await prisma.backendChange.findFirst({ where: { projectId: projectA, title: { contains: 'DROP_SQL_FUNCTION' } }, orderBy: { seq: 'desc' } })
    expect(change).not.toBeNull()
    const restored = await recoverChange(projectA, change!.id, { mode: 'manual', actorUserId: ownerId, acknowledged: null })
    expect(restored).toMatchObject({ ok: true })
    const f = await fn(schemaA, 'item_titles')
    expect(f?.owner).toBe(await functionRole())
    expect(f?.definer).toBe(true)
  })
})

describe('another project', () => {
  it('has no function role until it creates a function', async () => {
    const b = await prisma.project.findUniqueOrThrow({ where: { id: projectB }, select: { sqlFunctionRole: true } })
    expect(b.sqlFunctionRole).toBeNull()
  })
})
