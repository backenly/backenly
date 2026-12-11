/**
 * The SQL tab's starting points (components/database/SqlWorkspace.tsx), not a
 * library. Each is one statement, as the route requires, and each runs on any
 * of the project's tables through the read-only path; "Count by a column"
 * names a column to change. __tests__/database/sql-workspace-snippets.test.ts
 * runs every one.
 *
 * None reads the PostgreSQL catalogs (information_schema, pg_*): the read-only
 * path refuses them all, because they describe every project on the instance
 * (lib/mcp/read-query.ts). A table's columns are on its Schema tab.
 */

export interface SqlSnippet {
  label: string
  sql: (table: string) => string
}

/** A table name as SQL: quoted unless it is a plain lowercase name, so "Orders" stays one name. */
export function sqlName(table: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(table) ? table : `"${table.replace(/"/g, '""')}"`
}

export const SQL_SNIPPETS: readonly SqlSnippet[] = [
  { label: 'Recent rows', sql: (t) => `SELECT *\nFROM ${sqlName(t)}\nORDER BY 1 DESC\nLIMIT 50` },
  { label: 'Count by a column', sql: (t) => `SELECT status, count(*) AS n\nFROM ${sqlName(t)}\nGROUP BY status\nORDER BY n DESC` },
  { label: 'Row count', sql: (t) => `SELECT count(*) AS rows\nFROM ${sqlName(t)}` },
  { label: 'Search every column', sql: (t) => `SELECT *\nFROM ${sqlName(t)} AS r\nWHERE r::text ILIKE '%search%'\nLIMIT 50` },
]
