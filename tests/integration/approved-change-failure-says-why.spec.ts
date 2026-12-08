/**
 * AN APPROVED CHANGE THAT FAILS SAYS WHY, AND HISTORY SAYS IT WAS AN ATTEMPT
 * ==========================================================================
 *
 * A rule parked on a protected production can still fail after a person
 * approves it: here a person drops the column it names in between. The person
 * and the agent then read "failed part-way. Backenly restored the previous
 * state and verified it. … Whether any part of it took effect is not known
 * here": no reason, and two sentences that contradict each other. History
 * held the reason under "Changed the access policies on orders", though
 * nothing changed (production audit, 2026-12-04).
 *
 * Real database, real MCP door and approval; only PostgREST's schema registry
 * is stubbed.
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
import { decideApproval } from '@/lib/mcp/approvals'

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

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  await prisma.$executeRawUnsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$`)
  const email = `approved-fails-${crypto.randomBytes(6).toString('hex')}@example.test`
  ownerId = (await prisma.user.create({ data: { email, password: 'not-a-real-hash', name: 'Ada Owner' } })).id
  const project = await createProvisionedProject({ name: 'approved-fails', userId: ownerId })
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

describe('a rule approved after the column it names was dropped', () => {
  let approvalId: string
  let decided: Awaited<ReturnType<typeof decideApproval>>

  beforeAll(async () => {
    const parked = await call('set_rls', { tableName: 'orders', select: 'total > 0' })
    expect(parked.body.status).toBe('awaiting_approval')
    approvalId = parked.body.approval.id
    // A person changes production while the request waits.
    await prisma.$executeRawUnsafe(`ALTER TABLE "${schema}"."orders" DROP COLUMN total`)
    decided = await decideApproval({ projectId, approvalId, approverUserId: ownerId, decision: 'approve' })
  }, 120_000)

  it('fails with PostgreSQL\'s reason, saying the previous state was restored', () => {
    expect(decided.status).toBe('failed')
    expect(decided.resultSummary).toContain('column "total" does not exist')
    expect(decided.resultSummary).toContain('Backenly restored the previous state and verified it.')
  })

  it('does not also say that what took effect is not known', () => {
    expect(decided.resultSummary).not.toContain('is not known here')
    expect(decided.resultSummary).toContain('Nothing from the approved call is in effect.')
  })

  it('is in History as an attempt, not as a change that happened', async () => {
    const change = await prisma.backendChange.findFirst({ where: { projectId, title: 'SET_PERMISSION orders' }, orderBy: { seq: 'desc' } })
    expect(change?.status).toBe('recovered')
    expect(change?.summary).toMatch(/^Tried to /)
  })
})
