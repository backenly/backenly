/**
 * TEAMS ON A PROTECTED PRODUCTION, BUILT ON A PREVIEW BRANCH
 * ==========================================================
 *
 * auth { action: "enable_teams" } is a schema change, so on a protected
 * production an agent's call without a branch is refused; with a branchId it
 * was refused too, as an argument it does not take, and nothing pointed to
 * another way (production audit, 2026-12-05). Now the refusal names the call
 * with a branchId, that call builds the three tables and their teams rules on
 * the branch, production stays as it was, and the merge brings the tables, the
 * rules and the invitations' unique indexes to production.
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
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { dispatchTool } from '@/lib/ai/brain/tools'
import { createBranch, mergeBranch } from '@/lib/branches/engine'
import { forgetProtection } from '@/lib/branches/protection'
import { withChangeAttribution } from '@/lib/changes/ledger'
import { closeChangeLockPool } from '@/lib/changes/lock'

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

let ownerId: string
let projectId: string
let schema: string
let mcpKey: string
let branch: { id: string; schemaName: string }
/** The rules each table had on the branch, which the merge must bring to production unchanged. */
const branchPolicies: Record<string, string[]> = {}

const TABLES = ['organizations', 'organization_members', 'organization_invitations']

async function call(tool: string, args: Record<string, unknown> = {}) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': mcpKey },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

const tablesIn = async (sch: string) =>
  (await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT table_name::text AS name FROM information_schema.tables WHERE table_schema = $1 AND table_name = ANY($2::text[]) ORDER BY 1`,
    sch, TABLES)).map((r) => r.name)

const policiesOn = async (sch: string, table: string) =>
  (await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT policyname::text AS name FROM pg_policies WHERE schemaname = $1 AND tablename = $2 ORDER BY 1`, sch, table)).map((r) => r.name)

const indexesOn = async (sch: string, table: string) =>
  (await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT indexname::text AS name FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY 1`, sch, table)).map((r) => r.name)

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$`)
  const email = `teams-branch-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Ada Owner' } })).id
  const project = await createProvisionedProject({ name: 'teams-branch', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
  mcpKey = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'Claude Code', keyPrefix: mcpKey.slice(0, 12), keyHash: hashApiKey(mcpKey),
      userId: ownerId, projectId, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })
  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: true } })
  forgetProtection(projectId)
  const made = await createBranch(projectId, ownerId, 'teams')
  if (!made.ok) throw new Error(`createBranch failed: ${(made as any).error}`)
  branch = (made as any).branch
}, 240_000)

afterAll(async () => {
  const branches = await prisma.workspaceBranch.findMany({ where: { projectId }, select: { schemaName: true } }).catch(() => [])
  for (const b of branches) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${b.schemaName}" CASCADE`).catch(() => {})
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(`SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`).catch(() => [])
  for (const v of vaults) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${v.nspname}" CASCADE`).catch(() => {})
  if (schema) await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  if (projectId) await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  if (ownerId) await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool()
  forgetProtection()
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
}, 240_000)

describe('enable_teams on a protected production', () => {
  it('needs sign-in first, and says how to turn it on', async () => {
    const r = await call('auth', { action: 'enable_teams', branchId: branch.id })
    expect(r.body.ok).toBe(false)
    expect(JSON.stringify(r.body)).toContain('auth { \\"action\\": \\"enable\\" }')
    expect(await tablesIn(branch.schemaName)).toEqual([])
  })

  it('without a branch, is refused with the call that builds it on one', async () => {
    const r = await call('auth', { action: 'enable_teams' })
    expect(r.body.ok).toBe(false)
    expect(JSON.stringify(r.body)).toContain('BRANCH_REQUIRED')
    expect(JSON.stringify(r.body)).toContain('auth { \\"action\\": \\"enable_teams\\", \\"branchId\\": \\"<id>\\" }')
  })

  describe('with a branch', () => {
    beforeAll(async () => {
      // A person turns sign-in on, as the dashboard does.
      const on = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
        dispatchTool('enable_auth', {}, { projectId, userId: ownerId, createdThisTurn: new Set<string>() }))
      if (!on.ok) throw new Error(`enable_auth failed: ${on.summary}`)
    }, 120_000)

    it('builds the tables and their teams rules on the branch, and leaves production as it was', async () => {
      const r = await call('auth', { action: 'enable_teams', branchId: branch.id })
      if (!r.body.ok) throw new Error(`enable_teams failed: ${JSON.stringify(r.body)}`)
      expect(await tablesIn(branch.schemaName)).toEqual([...TABLES].sort())
      for (const t of TABLES) {
        branchPolicies[t] = await policiesOn(branch.schemaName, t)
        expect(branchPolicies[t].some((name) => name.startsWith('backenly_teams_'))).toBe(true)
      }
      expect(await indexesOn(branch.schemaName, 'organization_invitations')).toEqual(
        expect.arrayContaining(['organization_invitations_pending_email_key', 'organization_invitations_org_token_key', 'idx_org_invites_token']),
      )
      expect(await tablesIn(schema)).toEqual([])
    })

    it('brings the tables, their rules and the invitations\' unique indexes to production when merged', async () => {
      const merged = await mergeBranch(projectId, ownerId, branch.id)
      expect(merged).toMatchObject({ ok: true })
      expect(await tablesIn(schema)).toEqual([...TABLES].sort())
      for (const t of TABLES) expect(await policiesOn(schema, t)).toEqual(branchPolicies[t])
      expect(await indexesOn(schema, 'organization_invitations')).toEqual(
        expect.arrayContaining(['organization_invitations_pending_email_key', 'organization_invitations_org_token_key']),
      )
    })
  })
})
