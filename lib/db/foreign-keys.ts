/**
 * Foreign keys as PostgreSQL records them: one row per column pair, read from
 * pg_constraint.
 *
 * Every reader used to join information_schema's table_constraints,
 * key_column_usage, constraint_column_usage and referential_constraints on
 * the constraint's name and schema. A constraint's name is unique per table,
 * not per schema: two tables may each have a foreign key named `fk_link`. Then
 * each of those views matched both, and the join multiplied them, so
 * get_table_schema listed 8 foreign keys for a table that has 1, mixing up
 * columns and targets (production audit, 2026-12-05). The same join paired
 * every column of a composite key with every column it references.
 *
 * pg_constraint names the constrained table and the referenced table by oid,
 * and conkey/confkey list the column pairs in order. unnest of the two arrays
 * WITH ORDINALITY keeps each pair together.
 *
 * Every query takes the schema as $1; `table` adds the constrained table as
 * $2, `touching` the table on either side as $2. Rows come ordered by table,
 * constraint and column position.
 */

export interface ForeignKeyRow {
  constraint_name: string
  /** The table the foreign key is on. */
  table_name: string
  column_name: string
  foreign_table_schema: string
  foreign_table_name: string
  foreign_column_name: string
  /** As information_schema says it: NO ACTION, RESTRICT, CASCADE, SET NULL or SET DEFAULT. */
  delete_rule: string
  update_rule: string
  /** The pair's place in the key, from 1. */
  position: number
}

const RULE = (column: string) =>
  `CASE ${column} WHEN 'a' THEN 'NO ACTION' WHEN 'r' THEN 'RESTRICT' WHEN 'c' THEN 'CASCADE' ` +
  `WHEN 'n' THEN 'SET NULL' WHEN 'd' THEN 'SET DEFAULT' END`

export function foreignKeysSql(scope: 'schema' | 'table' | 'touching' = 'schema'): string {
  const filter =
    scope === 'table' ? ' AND rel.relname = $2'
    : scope === 'touching' ? ' AND (rel.relname = $2 OR frel.relname = $2)'
    : ''
  return `SELECT con.conname::text AS constraint_name,
       rel.relname::text AS table_name,
       att.attname::text AS column_name,
       fnsp.nspname::text AS foreign_table_schema,
       frel.relname::text AS foreign_table_name,
       fatt.attname::text AS foreign_column_name,
       ${RULE('con.confdeltype')} AS delete_rule,
       ${RULE('con.confupdtype')} AS update_rule,
       k.ord::int AS position
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
  JOIN pg_class frel ON frel.oid = con.confrelid
  JOIN pg_namespace fnsp ON fnsp.oid = frel.relnamespace
  CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(attnum, fattnum, ord)
  JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
  JOIN pg_attribute fatt ON fatt.attrelid = con.confrelid AND fatt.attnum = k.fattnum
 WHERE con.contype = 'f' AND nsp.nspname = $1${filter}
 ORDER BY rel.relname, con.conname, k.ord`
}
