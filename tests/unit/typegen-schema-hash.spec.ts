/**
 * The schema hash depends on the schema alone: not on when it was read, nor on
 * the order the catalog listed tables and columns in (lib/typegen/schema-hash.ts).
 */
import { schemaHash } from '@/lib/typegen/schema-hash'
import type { ColumnInfo, WorkspaceSchema } from '@/lib/typegen/schema-reader'

const col = (tableName: string, columnName: string, ordinalPosition: number, over: Partial<ColumnInfo> = {}): ColumnInfo => ({
  tableName, columnName, dataType: 'text', udtName: 'text', isNullable: true, columnDefault: null,
  isPrimaryKey: false, isForeignKey: false, ordinalPosition, ...over,
})
const schema = (generatedAt: string, reverse = false): WorkspaceSchema => {
  const tables = [
    { tableName: 'authors', columns: [col('authors', 'id', 1, { dataType: 'uuid', udtName: 'uuid', isPrimaryKey: true }), col('authors', 'name', 2)] },
    { tableName: 'posts', columns: [col('posts', 'id', 1, { dataType: 'uuid', udtName: 'uuid', isPrimaryKey: true }), col('posts', 'author_id', 2, { dataType: 'uuid', udtName: 'uuid', isForeignKey: true, referencedTable: 'authors', referencedColumn: 'id' })] },
  ]
  return {
    projectId: 'p', schemaName: 'workspace_p', generatedAt,
    tables: reverse ? tables.reverse().map((t) => ({ ...t, columns: [...t.columns].reverse() })) : tables,
  }
}

it('is the same whenever the schema is read', () => {
  expect(schemaHash(schema('2026-12-05T10:00:00.000Z'))).toBe(schemaHash(schema('2026-12-05T10:00:01.234Z')))
})

it('is the same whatever order the catalog listed tables and columns in', () => {
  expect(schemaHash(schema('a', true))).toBe(schemaHash(schema('a')))
})

it('changes when a column\'s type, nullability, default, key or reference changes', () => {
  const base = schemaHash(schema('a'))
  const changed = (over: Partial<ColumnInfo>) => {
    const s = schema('a')
    s.tables[0].columns[1] = { ...s.tables[0].columns[1], ...over }
    return schemaHash(s)
  }
  for (const over of [{ dataType: 'integer' }, { isNullable: false }, { columnDefault: "'x'::text" }, { isPrimaryKey: true }, { referencedTable: 'posts' }]) {
    expect(changed(over)).not.toBe(base)
  }
})
