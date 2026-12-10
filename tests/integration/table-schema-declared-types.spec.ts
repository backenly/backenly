/**
 * get_table_schema says each column's type as SQL declares it, and lists the
 * table's unique indexes in its summary.
 *
 * The Hack Hour rehearsal on production (2026-12-10): an agent changed
 * orders.total to numeric(12,2), added a CHECK and a unique index on
 * customers.email, then read both tables back to confirm. The schema said only
 * `total numeric` (information_schema's data_type has no precision or scale),
 * and the summary it reads first never mentioned the unique index. Its verdict:
 * "the schema read shows plain numeric … I haven't verified the precision."
 *
 * Through the real /api/mcp/tool route an agent calls, on a provisioned project.
 */

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { indexCoverage } from '@/lib/mcp/schema-introspection'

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
    data: { email: `declared-types-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'types' },
  })).id
  const project = await createProvisionedProject({ name: 'declared-types', userId: ownerId })
  projectId = project.id
  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: false } })
  schema = project.postgresSchema
  await prisma.apiKey.create({
    data: {
      name: 'agent', keyPrefix: KEY.slice(0, 12), keyHash: hashApiKey(KEY), userId: ownerId, projectId,
      scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })
  const made = await call('apply_migration', {
    sql: [
      'CREATE TABLE qa_orders (email text NOT NULL, total numeric(12,2) NOT NULL, code varchar(12), tags text[], status text NOT NULL)',
      'CREATE UNIQUE INDEX qa_orders_email_key ON qa_orders (email)',
    ].join(';\n'),
  })
  expect(made.body.ok).toBe(true)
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

describe('get_table_schema', () => {
  it('gives each column its declared type, with precision, length and element type', async () => {
    const r = await call('get_table_schema', { tableName: 'qa_orders' })
    expect(r.body.ok).toBe(true)
    const col = (name: string) => r.body.data.columns.find((c: any) => c.name === name)
    expect(col('total')).toMatchObject({ type: 'numeric', sqlType: 'numeric(12,2)' })
    expect(col('code')).toMatchObject({ type: 'character varying', sqlType: 'character varying(12)', maxLength: 12 })
    expect(col('tags')).toMatchObject({ type: 'ARRAY', sqlType: 'text[]' })
    expect(col('email')).toMatchObject({ type: 'text', sqlType: 'text' })

    expect(r.body.summary).toContain('  • total numeric(12,2) NOT NULL')
    expect(r.body.summary).toContain('  • code character varying(12)')
    expect(r.body.summary).toContain('  • tags text[]')
  }, 60_000)

  it('lists the unique indexes, not the primary key, in its summary', async () => {
    const r = await call('get_table_schema', { tableName: 'qa_orders' })
    expect(r.body.summary).toContain('**Unique:**\n  • qa_orders_email_key (email)')
    expect(r.body.summary).not.toMatch(/qa_orders_pkey/)
    const byName = (name: string) => r.body.data.indexes.find((i: any) => i.name === name)
    expect(byName('qa_orders_email_key')).toMatchObject({ unique: true, primary: false })
    expect(byName('qa_orders_pkey')).toMatchObject({ unique: true, primary: true })
  }, 60_000)

  it('says nothing about unique indexes for a table that has none', async () => {
    expect((await call('apply_migration', { sql: 'CREATE TABLE qa_notes (body text)' })).body.ok).toBe(true)
    const r = await call('get_table_schema', { tableName: 'qa_notes' })
    expect(r.body.ok).toBe(true)
    expect(r.body.summary).not.toContain('**Unique:**')
  }, 120_000)
})

describe('indexCoverage', () => {
  it('keeps what an index covers and drops its name, schema and method', () => {
    expect(indexCoverage('CREATE UNIQUE INDEX a_key ON "workspace_x".a USING btree (email)')).toBe('(email)')
    expect(indexCoverage('CREATE UNIQUE INDEX a_live ON "workspace_x".a USING btree (code, quantity) WHERE (deleted_at IS NULL)'))
      .toBe('(code, quantity) WHERE (deleted_at IS NULL)')
    expect(indexCoverage('CREATE UNIQUE INDEX a_lower ON "workspace_x".a USING btree (lower(email))')).toBe('(lower(email))')
    expect(indexCoverage('not an index definition')).toBe('not an index definition')
  })
})
