/**
 * ACCESS RULES ARE CHECKED AGAINST THE TABLE BEFORE A PERSON IS ASKED
 * ===================================================================
 *
 * On a protected production an agent's set_rls waits for a person. A rule
 * naming a column the table does not have, or the shorthand `insert: "public"`
 * (a rule sent as a string is that command's predicate, so it reads as a
 * column named public), used to be parked unchecked, and failed only after the
 * person approved it (production audit, 2026-12-04). PostgreSQL now plans each
 * predicate against the table first, and its words are the refusal; nothing is
 * parked. A rule PostgreSQL accepts is parked as before.
 *
 * Real database, real MCP door; only PostgREST's schema registry is stubbed.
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
import { forgetProtection } from '@/lib/branches/protection'
import { withChangeAttribution } from '@/lib/changes/ledger'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { checkCustomRules } from '@/lib/services/workspace-rls'

let ownerId: string
let projectId: string
let schema: string
let mcpKey: string

const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

async function call(tool: string, args: Record<string, unknown> = {}) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': mcpKey },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

const pending = () => prisma.agentApprovalRequest.count({ where: { projectId, status: 'pending' } })
const said = (body: any) => JSON.stringify(body)

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$`)

  const email = `rules-checked-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Ada Owner' } })).id
  const project = await createProvisionedProject({ name: 'rules-checked', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema

  mcpKey = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
  await prisma.apiKey.create({
    data: {
      name: 'Claude Code', keyPrefix: mcpKey.slice(0, 12), keyHash: hashApiKey(mcpKey),
      userId: ownerId, projectId, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })

  const made = await withChangeAttribution({ source: 'dashboard', actorUserId: ownerId }, () =>
    dispatchTool('create_table', {
      tableName: 'orders',
      columns: [{ name: 'owner_id', type: 'uuid' }, { name: 'total', type: 'integer' }],
    }, { projectId, userId: ownerId, createdThisTurn: new Set<string>() }))
  if (!made.ok) throw new Error(`setup create_table failed: ${made.summary}`)

  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: true } })
  forgetProtection(projectId)
}, 180_000)

afterAll(async () => {
  const vaults = await prisma.$queryRawUnsafe<Array<{ nspname: string }>>(
    `SELECT nspname FROM pg_namespace WHERE nspname LIKE 'workspace_${projectId}_r%'`,
  ).catch(() => [])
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
}, 180_000)

describe('set_rls on a protected production', () => {
  it('refuses a rule naming a column the table does not have, in PostgreSQL\'s words, and parks nothing', async () => {
    const before = await pending()
    const r = await call('set_rls', { tableName: 'orders', select: 'no_such_col = 1' })
    expect(r.body.ok).toBe(false)
    expect(r.body.status).not.toBe('awaiting_approval')
    expect(said(r.body)).toContain('column \\"no_such_col\\" does not exist')
    expect(await pending()).toBe(before)
  })

  it('refuses the one-word shorthand insert: "public", and says what to send instead', async () => {
    const before = await pending()
    const r = await call('set_rls', { tableName: 'orders', insert: 'public' })
    const text = said(r.body)
    expect(text).toContain('column \\"public\\" does not exist')
    expect(text).toContain('insert: { check: \\"true\\" }')
    expect(r.body.ok).toBe(false)
    expect(r.body.status).not.toBe('awaiting_approval')
    expect(await pending()).toBe(before)
  })

  it('still parks a rule PostgreSQL accepts, for a person to approve', async () => {
    const before = await pending()
    const r = await call('set_rls', { tableName: 'orders', select: "owner_id::text = backenly_jwt_claim('sub')" })
    expect(r.body.status).toBe('awaiting_approval')
    expect(await pending()).toBe(before + 1)
  })
})

describe('checkCustomRules', () => {
  it('refuses a predicate that is not a boolean, as CREATE POLICY would', async () => {
    const r = await checkCustomRules(projectId, { tableName: 'orders', commands: { select: 'total + 1' } })
    expect(r.ok).toBe(false)
    expect((r as { reason: string }).reason).toMatch(/boolean/)
  })

  it('accepts a predicate over the table\'s own columns', async () => {
    const r = await checkCustomRules(projectId, { tableName: 'orders', commands: { select: 'total > 0' } })
    expect(r.ok).toBe(true)
  })
})
