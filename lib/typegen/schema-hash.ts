/**
 * The hash generate_types and the CLI's types report, taken over the schema
 * itself: each table by name, and each of its columns in order with its type,
 * nullability, default, primary key and the column it references.
 *
 * It was taken over the generated text, which starts with the moment it was
 * generated, so two calls in a row on an unchanged schema gave two different
 * hashes, though the tool says to compare them to tell whether the schema
 * drifted (production audit, 2026-12-05). The same schema gives the same hash
 * in every format, and a change to any of these facts gives a new one.
 */

import { createHash } from 'crypto'
import type { WorkspaceSchema } from './schema-reader'

export function schemaHash(schema: WorkspaceSchema): string {
  const tables = schema.tables
    .map((t) => ({
      table: t.tableName,
      columns: [...t.columns]
        .sort((a, b) => a.ordinalPosition - b.ordinalPosition)
        .map((c) => [
          c.columnName, c.dataType, c.udtName, c.isNullable, c.columnDefault,
          c.isPrimaryKey, c.referencedTable ?? null, c.referencedColumn ?? null,
        ]),
    }))
    // By code point, not locale: the same schema hashes the same everywhere.
    .sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : 0))
  return createHash('sha256').update(JSON.stringify(tables)).digest('hex').slice(0, 16)
}
