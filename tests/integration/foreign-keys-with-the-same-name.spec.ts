/**
 * Two tables whose foreign keys have the same name are read as two keys, one
 * per table, and a composite key as its column pairs.
 *
 * A constraint's name is unique per table, not per schema. Every foreign-key
 * reader joined information_schema's views on the name and schema alone, so
 * with `fk_link` on qa_child and on qa_grand, get_table_schema qa_child listed
 * 8 foreign keys that mixed up columns and targets (production audit,
 * 2026-12-05). They now read pg_constraint (lib/db/foreign-keys.ts).
 *
 * Through the real /api/mcp/tool route for what agents read, and the readers
 * the SDK include, generated types, the change snapshot and the console use.
 */

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { foreignKeysSql } from '@/lib/db/foreign-keys'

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

const QA = (t: { from?: string; table?: string }) => (t.from ?? t.table ?? '').startsWith('qa_')

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (await prisma.user.create({
    data: { email: `fk-names-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'fk' },
  })).id
  const project = await createProvisionedProject({ name: 'fk-same-name', userId: ownerId })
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
      'CREATE TABLE qa_parent (label text)',
      'CREATE TABLE qa_child (parent_id uuid, CONSTRAINT fk_link FOREIGN KEY (parent_id) REFERENCES qa_parent (id) ON DELETE CASCADE)',
      'CREATE TABLE qa_grand (child_id uuid, CONSTRAINT fk_link FOREIGN KEY (child_id) REFERENCES qa_child (id))',
    ].join(';\n'),
  })
  expect(made.body.ok).toBe(true)
  // A composite key, made directly: each column pairs with the one it references.
  await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}".qa_pair (a int, b int, UNIQUE (a, b))`)
  await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}".qa_pair_ref (x int, y int, CONSTRAINT fk_link FOREIGN KEY (x, y) REFERENCES "${schema}".qa_pair (a, b))`)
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

describe('foreign keys that share a name', () => {
  it('reads one row per column pair from pg_constraint', async () => {
    const rows = await prisma.$queryRawUnsafe<any[]>(foreignKeysSql(), schema)
    expect(rows.filter((r) => r.table_name.startsWith('qa_')).map((r) => `${r.table_name}.${r.column_name}->${r.foreign_table_name}.${r.foreign_column_name}:${r.delete_rule}`)).toEqual([
      'qa_child.parent_id->qa_parent.id:CASCADE',
      'qa_grand.child_id->qa_child.id:NO ACTION',
      'qa_pair_ref.x->qa_pair.a:NO ACTION',
      'qa_pair_ref.y->qa_pair.b:NO ACTION',
    ])
    expect((await prisma.$queryRawUnsafe<any[]>(foreignKeysSql('table'), schema, 'qa_grand')).map((r) => r.column_name)).toEqual(['child_id'])
    expect((await prisma.$queryRawUnsafe<any[]>(foreignKeysSql('touching'), schema, 'qa_child')).map((r) => r.table_name).sort()).toEqual(['qa_child', 'qa_grand'])
  })

  it('get_table_schema lists each table\'s own foreign key', async () => {
    const child = await call('get_table_schema', { tableName: 'qa_child' })
    expect(child.body.data.foreignKeys).toEqual([{ column: 'parent_id', references: 'qa_parent.id', onDelete: 'CASCADE' }])
    const grand = await call('get_table_schema', { tableName: 'qa_grand' })
    expect(grand.body.data.foreignKeys).toEqual([{ column: 'child_id', references: 'qa_child.id', onDelete: 'NO ACTION' }])
    const ref = await call('get_table_schema', { tableName: 'qa_pair_ref' })
    expect(ref.body.data.foreignKeys).toEqual([
      { column: 'x', references: 'qa_pair.a', onDelete: 'NO ACTION' },
      { column: 'y', references: 'qa_pair.b', onDelete: 'NO ACTION' },
    ])
  }, 60_000)

  it('read_backend_state schema maps each relationship once', async () => {
    const r = await call('read_backend_state', { section: 'schema' })
    expect(r.body.data.relationships.filter(QA)).toEqual([
      { from: 'qa_child', column: 'parent_id', to: 'qa_parent', toColumn: 'id' },
      { from: 'qa_grand', column: 'child_id', to: 'qa_child', toColumn: 'id' },
      { from: 'qa_pair_ref', column: 'x', to: 'qa_pair', toColumn: 'a' },
      { from: 'qa_pair_ref', column: 'y', to: 'qa_pair', toColumn: 'b' },
    ])
  }, 60_000)

  it('generated types point each column at the table it references', async () => {
    const { readWorkspaceSchema } = await import('@/lib/typegen/schema-reader')
    const read = await readWorkspaceSchema(projectId)
    const col = (t: string, c: string) => read.tables.find((x) => x.tableName === t)?.columns.find((x) => x.columnName === c)
    expect(col('qa_child', 'parent_id')).toMatchObject({ referencedTable: 'qa_parent', referencedColumn: 'id' })
    expect(col('qa_grand', 'child_id')).toMatchObject({ referencedTable: 'qa_child', referencedColumn: 'id' })
    expect(col('qa_pair_ref', 'y')).toMatchObject({ referencedTable: 'qa_pair', referencedColumn: 'b' })
  }, 60_000)

  it('the SDK include offers each table its real relations', async () => {
    const { listAvailableRelations, invalidateRelationMeta } = await import('@/lib/services/relational-include')
    invalidateRelationMeta(projectId)
    expect(await listAvailableRelations(projectId, 'qa_child')).toEqual(['parent', 'qa_grand'])
    expect(await listAvailableRelations(projectId, 'qa_grand')).toEqual(['child'])
  }, 60_000)

  it('the change snapshot records each foreign key once', async () => {
    const { captureSchemaSnapshot } = await import('@/lib/services/workspace-schema-snapshot')
    const snap: any = await captureSchemaSnapshot(projectId, 'manual')
    expect(snap).not.toBeNull()
    const fks = (t: string) => snap.tables.find((x: any) => x.name === t)?.foreignKeys
    expect(fks('qa_child')).toEqual([expect.objectContaining({ column: 'parent_id', referencedTable: 'qa_parent', onDelete: 'CASCADE' })])
    expect(fks('qa_pair_ref')).toHaveLength(2)
  }, 60_000)
})
