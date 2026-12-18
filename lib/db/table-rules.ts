/**
 * A workspace table's unique indexes, NOT NULL columns and foreign keys, read
 * from its catalog, for a refused write PostgreSQL did not explain
 * (TableRules in lib/db/query-errors.ts says why it does not). Read only after
 * a write has failed, from the project's own database in its region.
 */

import { workspaceRawClient } from '@/lib/data-plane/regional'
import type { TableRules } from '@/lib/db/query-errors'

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`

export async function readTableRules(projectId: string, schema: string, table: string): Promise<TableRules> {
  const db = await workspaceRawClient(projectId)
  const relation = `${quoteIdent(schema)}.${quoteIdent(table)}`

  // Key columns only (indnkeyatts): an INCLUDE column is not part of the rule.
  const unique = await db.$queryRawUnsafe<Array<{ name: string; columns: string[]; expression: boolean; predicate: string | null }>>(
    `SELECT i.relname::text AS name,
            ARRAY(SELECT a.attname::text
                    FROM unnest(x.indkey) WITH ORDINALITY AS k(attnum, n)
                    JOIN pg_catalog.pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
                   WHERE k.n <= x.indnkeyatts
                   ORDER BY k.n) AS columns,
            x.indexprs IS NOT NULL AS expression,
            pg_catalog.pg_get_expr(x.indpred, x.indrelid) AS predicate
       FROM pg_catalog.pg_index x
       JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid
      WHERE x.indrelid = pg_catalog.to_regclass($1) AND x.indisunique
      ORDER BY x.indisprimary DESC, i.relname`,
    relation,
  )

  const required = await db.$queryRawUnsafe<Array<{ column: string; filled: boolean }>>(
    `SELECT a.attname::text AS column,
            (a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '') AS filled
       FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = pg_catalog.to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull
      ORDER BY a.attnum`,
    relation,
  )

  const foreignKeys = await db.$queryRawUnsafe<Array<{ name: string; columns: string[]; ref_table: string; ref_columns: string[] }>>(
    `SELECT c.conname::text AS name,
            ARRAY(SELECT a.attname::text
                    FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, n)
                    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
                   ORDER BY k.n) AS columns,
            r.relname::text AS ref_table,
            ARRAY(SELECT a.attname::text
                    FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, n)
                    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum
                   ORDER BY k.n) AS ref_columns
       FROM pg_catalog.pg_constraint c
       JOIN pg_catalog.pg_class r ON r.oid = c.confrelid
      WHERE c.conrelid = pg_catalog.to_regclass($1) AND c.contype = 'f'
      ORDER BY c.conname`,
    relation,
  )

  return {
    // An index on an expression keys on no column it can name.
    unique: unique.map((u) => ({ name: u.name, columns: u.expression ? [] : u.columns, predicate: u.predicate })),
    required: required.map((r) => ({ column: r.column, filled: r.filled === true })),
    foreignKeys: foreignKeys.map((f) => ({ name: f.name, columns: f.columns, refTable: f.ref_table, refColumns: f.ref_columns })),
  }
}
