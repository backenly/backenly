/**
 * read_backend_state answers "conformance" and "sensors".
 *
 * check_intent_conformance (does each column match what was asked for) and
 * check_sensor_health (can each health probe still detect anything) answered
 * when called by name, but tools/list never showed them, so an agent never
 * found them (Hack Hour rehearsal on production, 2026-12-10). They are now two
 * sections of read_backend_state, the read door every agent already uses,
 * answered by the same code and recorded as read_backend_state.
 *
 * Through the real /api/mcp/tool route an agent calls, on a provisioned project.
 */

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { buildCatalog } from '@/lib/mcp/catalog'
import { POST } from '@/app/api/mcp/tool/route'

let ownerId: string
let projectId: string
let schema: string
let keyId: string
const KEY = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
const READ_KEY = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

async function call(tool: string, args: Record<string, unknown>, key = KEY) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (await prisma.user.create({
    data: { email: `state-sections-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'sections' },
  })).id
  const project = await createProvisionedProject({ name: 'state-sections', userId: ownerId })
  projectId = project.id
  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: false } })
  schema = project.postgresSchema
  const key = (readOnly: boolean, value: string) => prisma.apiKey.create({
    data: {
      name: readOnly ? 'reader' : 'agent', keyPrefix: value.slice(0, 12), keyHash: hashApiKey(value), userId: ownerId, projectId,
      scope: 'mcp', mcpReadOnly: readOnly, permissions: [], capabilities: [],
    },
  })
  keyId = (await key(false, KEY)).id
  await key(true, READ_KEY)
  const made = await call('apply_migration', {
    sql: 'CREATE TABLE qa_orders (email text NOT NULL, total numeric(12,2) NOT NULL)',
  })
  expect(made.body.ok).toBe(true)
}, 180_000)

afterAll(async () => {
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.schemaIntent.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe('read_backend_state conformance and sensors', () => {
  it('offers both sections in tools/list, to read-write and read-only keys', () => {
    for (const readOnly of [false, true]) {
      const state = buildCatalog({ readOnly }).find((t) => t.name === 'read_backend_state')!
      const sections = (state.inputSchema.properties as any).section.enum as string[]
      expect({ readOnly, sections }).toEqual({ readOnly, sections: expect.arrayContaining(['conformance', 'sensors']) })
    }
  })

  it('conformance compares each column with what was asked for', async () => {
    const clean = await call('read_backend_state', { section: 'conformance' })
    expect(clean.status).toBe(200)
    expect(clean.body.ok).toBe(true)
    expect(clean.body.summary).toMatch(/^No drift across \d+ recorded column intent\(s\)\./)
    // A pass says what it did not check.
    expect(clean.body.summary).toContain(
      '\nCompared: each column\'s type, nullability and foreign key with what was asked for. ' +
      'CHECK constraints and unique keys are not compared; get_table_schema shows them.',
    )
    expect(clean.body.data.checked).toBeGreaterThanOrEqual(2)
    expect(clean.body.data.findings).toEqual([])

    // Changed behind Backenly's back: the request still says numeric(12,2).
    await prisma.$executeRawUnsafe(`ALTER TABLE "${schema}".qa_orders ALTER COLUMN total TYPE numeric(10,2)`)
    const drifted = await call('read_backend_state', { section: 'conformance', tableName: 'qa_orders' })
    expect(drifted.status).toBe(200)
    expect(drifted.body.data.findings).toEqual([
      expect.objectContaining({ table: 'qa_orders', column: 'total', kind: 'type_drift', requested: 'numeric(12,2)', actual: 'numeric(10,2)' }),
    ])
    expect(drifted.body.summary).toMatch(/^1 conformance issue\(s\):\n {2}• Column "total" on "qa_orders"/)

    // The same answer the tool gives by name.
    const byName = await call('check_intent_conformance', { tableName: 'qa_orders' })
    expect(byName.body.summary).toBe(drifted.body.summary)
    expect(byName.body.data.findings).toEqual(drifted.body.data.findings)
  }, 60_000)

  it('sensors says whether each health probe can still detect anything', async () => {
    const r = await call('read_backend_state', { section: 'sensors' })
    expect(r.status).toBe(200)
    expect(r.body.ok).toBe(true)
    expect(r.body.summary).toMatch(/^\d+ probe\(s\): \d+ firing, \d+ verified clean/)
    expect(r.body.data.probes.length).toBeGreaterThan(0)
    for (const p of r.body.data.probes) {
      expect(['fired', 'clean', 'unverified', 'errored', 'disabled']).toContain(p.status)
    }
    const byName = await call('check_sensor_health', {})
    expect(byName.body.data.probes.map((p: any) => p.id)).toEqual(r.body.data.probes.map((p: any) => p.id))
  }, 120_000)

  it('takes tableName for conformance only, and answers neither for a preview branch', async () => {
    const sensors = await call('read_backend_state', { section: 'sensors', tableName: 'qa_orders' })
    expect(sensors.status).toBe(400)
    expect(sensors.body).toMatchObject({ code: 'UNKNOWN_PARAMS', unsupported: ['tableName'] })

    const onBranch = await call('read_backend_state', { section: 'conformance', branchId: crypto.randomUUID() })
    expect(onBranch.status).toBe(400)
    expect(onBranch.body.code).toBe('BRANCH_SECTION_UNSUPPORTED')
  }, 60_000)

  it('serves a read-only key both reads, as sections and by name', async () => {
    for (const [tool, args] of [
      ['read_backend_state', { section: 'conformance' }],
      ['read_backend_state', { section: 'sensors' }],
      ['check_intent_conformance', {}],
      ['check_sensor_health', {}],
    ] as const) {
      const r = await call(tool, args, READ_KEY)
      expect({ tool, args, status: r.status, ok: r.body.ok }).toEqual({ tool, args, status: 200, ok: true })
    }
  }, 120_000)

  it('records each call as the tool the agent called', async () => {
    // Earlier tests called it both ways with this key; the records are written
    // after the answer, so they are waited for.
    const recorded = async () => {
      const rows = await prisma.apiKeyUsage.findMany({ where: { apiKeyId: keyId }, select: { metadata: true } })
      return new Set(rows
        .map((r) => r.metadata as { tool?: string; summary?: string } | null)
        .filter((m) => m?.summary?.startsWith('conformance:'))
        .map((m) => m!.tool))
    }
    let tools = await recorded()
    for (let i = 0; i < 40 && tools.size < 2; i++) {
      await new Promise((res) => setTimeout(res, 50))
      tools = await recorded()
    }
    expect(tools).toEqual(new Set(['read_backend_state', 'check_intent_conformance']))
  }, 60_000)
})
