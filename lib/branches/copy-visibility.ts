/**
 * CAN A BRANCH'S DATA COPY SEE EVERY ROW OF A TABLE?
 * ==================================================
 * A branch created with data copies each of main's tables with one
 * INSERT … SELECT, as Backenly: the service-role session every policy Backenly
 * writes admits (lib/data-plane/as-owner.ts). The role it connects as owns the
 * tables without bypassing row-level security, and every workspace table forces
 * it, so what the copy reads is what the table's policies show that session.
 *
 * Counting cannot tell whether that is every row: rows a policy hides are
 * missing from main's count as much as from the copy, and two partial views
 * agree perfectly. So, as the structural-evolution ladder decides whether it
 * sees a whole host (lib/structural-evolution/reconcile.ts, hostVisibility),
 * this decides it from the catalog, for each table, before anything is copied:
 *
 *   yes  row-level security does not apply to the copy's role at all
 *        (row_security_active: off on the table, the owner of a table that does
 *        not force it, a superuser or BYPASSRLS role); or a PERMISSIVE read
 *        policy binding the role admits the service role outright (a top-level
 *        OR branch that is Backenly's service-role test, or `true`), and no
 *        RESTRICTIVE read policy binding it fails to
 *   no   anything else, with the reason, naming the table and its policies
 *
 * A policy a project wrote itself that admits Backenly in some other form is
 * read as hiding rows: the copy is refused with the reason, never made from
 * part of the table.
 */

import type { PoolClient } from 'pg'

export interface HiddenRows {
  table: string
  /** Why the copy cannot see every row, in words a person can act on. */
  reason: string
}

/** Strip parentheses that enclose the whole expression, as pg_get_expr writes them. */
function stripEnclosing(expr: string): string {
  let out = expr.trim()
  for (;;) {
    if (!out.startsWith('(') || !out.endsWith(')')) return out
    // The first '(' must close at the very end, or the parentheses do not enclose it all: `(a) OR (b)`.
    let depth = 0
    let quote: "'" | '"' | null = null
    let closesAtEnd = false
    for (let i = 0; i < out.length; i++) {
      const ch = out[i]
      if (quote) {
        if (ch === quote) {
          if (out[i + 1] === quote) i++
          else quote = null
        }
        continue
      }
      if (ch === "'" || ch === '"') { quote = ch; continue }
      if (ch === '(') depth++
      if (ch === ')') {
        depth--
        if (depth === 0) { closesAtEnd = i === out.length - 1; break }
      }
    }
    if (!closesAtEnd) return out
    out = out.slice(1, -1).trim()
  }
}

/**
 * The top-level OR branches of an expression as pg_get_expr writes it.
 * Parentheses, single-quoted literals and double-quoted identifiers are tracked,
 * so an OR inside any of them is not a branch boundary.
 */
export function topLevelOrBranches(expr: string): string[] {
  const body = stripEnclosing(expr)
  const branches: string[] = []
  let depth = 0
  let quote: "'" | '"' | null = null
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (quote) {
      if (ch === quote) {
        if (body[i + 1] === quote) i++
        else quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth--; continue }
    if (depth === 0 && /\s/.test(ch) && /^\sOR\s/i.test(body.slice(i, i + 4))) {
      branches.push(body.slice(start, i).trim())
      start = i + 4
      i += 3
    }
  }
  branches.push(body.slice(start).trim())
  return branches.filter(Boolean).map(stripEnclosing)
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Whether a policy's USING expression, as pg_get_expr writes it with the
 * search path pinned to pg_catalog, admits Backenly's service-role session on
 * every row: it is `true`, or one of its top-level OR branches is the
 * service-role test, in either contract (lib/services/rls-session.ts sets
 * both). The claim reader must be the one in `schema`, where Backenly installs
 * it; with the search path pinned, pg_get_expr always names its schema.
 */
export function admitsServiceRole(expr: string | null, schema: string): boolean {
  if (expr == null) return false
  const qualifier = `(?:${escapeRe(schema)}|"${escapeRe(schema.replace(/"/g, '""'))}")\\.`
  const claim = new RegExp(`^${qualifier}backenly_jwt_claim\\('role'::text\\) = 'service_role'::text$`)
  const legacy = /^current_setting\('app\.is_service_role'::text, true\) = 'true'::text$/
  return topLevelOrBranches(expr).some((branch) => branch === 'true' || claim.test(branch) || legacy.test(branch))
}

interface TableReadPolicies {
  table: string
  active: boolean
  /** Whether this transaction runs as Backenly's service role (lib/services/rls-session.ts). */
  service: boolean
  reads: Array<{ name: string; permissive: boolean; qual: string }>
}

/**
 * Main's tables, among `tables`, of which the copy (this connection, in this
 * transaction's session) cannot be shown to see every row. Empty when it sees
 * all of them. Read-only.
 */
export async function tablesHidingRows(client: Pick<PoolClient, 'query'>, schema: string, tables: readonly string[]): Promise<HiddenRows[]> {
  if (tables.length === 0) return []
  // Pinned to pg_catalog while it reads, as the restore's catalog reads are
  // (lib/changes/recovery.ts), so pg_get_expr names every function's schema.
  const prev = (await client.query<{ search_path: string }>('SHOW search_path')).rows[0]?.search_path ?? '"$user", public'
  await client.query(`SELECT set_config('search_path', 'pg_catalog', true)`)
  let rows: TableReadPolicies[]
  try {
    const res = await client.query<TableReadPolicies>(
      `SELECT c.relname AS "table",
              row_security_active(c.oid::regclass) AS active,
              (COALESCE(current_setting('app.is_service_role', true), '') = 'true'
                OR COALESCE(current_setting('request.jwt.claims', true), '') LIKE '%"role":"service_role"%') AS service,
              COALESCE((
                SELECT json_agg(json_build_object('name', p.polname, 'permissive', p.polpermissive, 'qual', pg_get_expr(p.polqual, p.polrelid))
                                ORDER BY p.polname)
                  FROM pg_policy p
                 WHERE p.polrelid = c.oid AND p.polcmd IN ('r', '*') AND p.polqual IS NOT NULL
                   AND (0 = ANY (p.polroles)
                        OR EXISTS (SELECT 1 FROM unnest(p.polroles) pr WHERE pr <> 0 AND pg_has_role(current_user, pr, 'USAGE')))
              ), '[]'::json) AS reads
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = ANY($2::text[]) AND c.relkind IN ('r', 'p')
        ORDER BY c.relname`,
      [schema, [...tables]],
    )
    rows = res.rows
  } finally {
    // A failed read has already ended the transaction; its rollback restores the path.
    await client.query(`SELECT set_config('search_path', $1, true)`, [prev]).catch(() => {})
  }

  const hidden: HiddenRows[] = []
  for (const t of rows) {
    if (!t.active) continue
    if (!t.service) {
      hidden.push({ table: t.table, reason: `the copy of ${t.table} did not run as Backenly's service role, so its row-level policies hide rows from it` })
      continue
    }
    const restricting = t.reads.filter((p) => !p.permissive && !admitsServiceRole(p.qual, schema)).map((p) => p.name)
    if (restricting.length > 0) {
      hidden.push({
        table: t.table,
        reason: `the restrictive row-level ${restricting.length === 1 ? 'policy' : 'policies'} ${restricting.join(', ')} on ${t.table} ` +
          `${restricting.length === 1 ? 'hides' : 'hide'} rows from Backenly`,
      })
      continue
    }
    if (!t.reads.some((p) => p.permissive && admitsServiceRole(p.qual, schema))) {
      const named = t.reads.filter((p) => p.permissive).map((p) => p.name)
      hidden.push({
        table: t.table,
        reason: named.length > 0
          ? `no read policy on ${t.table} (${named.join(', ')}) lets Backenly's service role read every row`
          : `${t.table} forces row-level security and has no read policy for Backenly's role, so its rows are hidden from Backenly`,
      })
    }
  }
  return hidden
}
