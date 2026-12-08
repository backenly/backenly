/**
 * read_backend_state's rules section shows the live rules, whole, and says how
 * many more there are when they do not all fit.
 *
 * It listed Backenly's registry of the rules it installed, described from the
 * template's name, and was cut at 800 characters in the middle of a rule:
 * "Permission Policies (30)", then 9 rules, the last stopping at "EXISTS (…",
 * with no "and 21 more"; and products, a public_read table with no owner
 * column, read "only the owner (via "user_id") can write" though only server
 * keys may write (production audit, 2026-12-05).
 *
 * Through the real /api/mcp/tool route, against Postgres.
 */

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'

let ownerId: string
let projectId: string
let schema: string
const KEY = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

async function call(tool: string, args: Record<string, unknown>) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (await prisma.user.create({
    data: { email: `rules-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'rules' },
  })).id
  const project = await createProvisionedProject({ name: 'rules-section', userId: ownerId })
  projectId = project.id
  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: false } })
  schema = project.postgresSchema
  await prisma.apiKey.create({
    data: {
      name: 'agent', keyPrefix: KEY.slice(0, 12), keyHash: hashApiKey(KEY), userId: ownerId, projectId,
      scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })
  // Enough owner tables that their rules do not fit in one summary.
  const owned = Array.from({ length: 8 }, (_, i) => `CREATE TABLE notes_${i} (user_id uuid, body text)`)
  const made = await call('apply_migration', { sql: ['CREATE TABLE categories (name text)', ...owned].join(';\n') })
  expect(made.body.ok).toBe(true)
  // Reference data: anyone reads, only server keys write (no owner column).
  const { dispatchTool } = await import('@/lib/ai/brain/tools')
  const rls = await dispatchTool('add_rls', { tableName: 'categories', template: 'public_read' }, {
    projectId, userId: ownerId, sessionToken: undefined, destructiveConfirmed: false, mcpOwnerConfirmed: true,
    createdThisTurn: new Set<string>(),
  } as any)
  expect(rls.ok).toBe(true)
}, 180_000)

afterAll(async () => {
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('the rules section', () => {
  let summary: string
  let policies: any[]
  let live: number

  beforeAll(async () => {
    const r = await call('read_backend_state', { section: 'rls' })
    expect(r.status).toBe(200)
    summary = r.body.summary
    policies = r.body.data.policies
    live = (await prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = $1 AND tablename NOT LIKE '\\_%'`, schema,
    ))[0].n
  }, 60_000)

  it('counts the live rules', () => {
    expect(live).toBeGreaterThan(9)
    expect(policies).toHaveLength(live)
    expect(summary).toContain(`Row-level security: ${live} rules on `)
  })

  it('shows whole rules only, then how many more there are', () => {
    const shown = summary.split('\n').filter((l) => l.startsWith('🔒 **') && !l.startsWith('🔒 **Row-level'))
    for (const line of shown) expect(line).toMatch(/^🔒 \*\*\w+\*\* (ALL|SELECT|INSERT|UPDATE|DELETE)\b.* — may (target|write): .+[^…]$/)
    const more = /… and (\d+) more rules? on \d+ tables?: data\.policies lists every rule/.exec(summary)
    expect(more).not.toBeNull()
    expect(shown.length + Number(more![1])).toBe(live)
  })

  it('describes each rule from its live expression, never a guessed owner column', () => {
    expect(JSON.stringify({ summary, policies })).not.toContain('via \\"user_id\\"')
    const categories = policies.filter((p) => p.tableName === 'categories')
    expect(categories.map((p) => p.description)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^SELECT.* — may target: anyone$/),
      expect.stringMatching(/^INSERT.* — may write: server keys only$/),
    ]))
    const owned = policies.find((p) => p.tableName === 'notes_0' && p.operation === 'SELECT')
    expect(owned.description).toMatch(/user_id/)
    expect(owned).toMatchObject({ using: expect.any(String) })
  })
})
