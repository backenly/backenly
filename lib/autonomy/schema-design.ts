/**
 * SCHEMA DESIGN — the defects that only hurt once the table has real data
 * =======================================================================
 *
 * Every other probe in this catalogue asks whether the backend is wired
 * correctly. This one asks whether it was MODELLED correctly, which is the
 * complaint experienced developers actually make about managed-Postgres
 * platforms: not that the tool broke, but that a schema which looked fine at
 * ten rows became expensive to change at ten million.
 *
 * ── Why this can be honest about a subjective-sounding thing ────────────────
 *
 * "Bad schema design" is not decidable in general and this module does not try.
 * It detects four specific defects that are decidable, each one a case where the
 * DATA ITSELF contradicts the DECLARATION:
 *
 *   nullable_fk         a foreign key declared optional that has never once been
 *                       null. The application already treats it as required; the
 *                       schema does not, so nothing stops the row that breaks it.
 *   missing_unique      an email / slug / handle column whose values are already
 *                       all distinct, with no constraint keeping them that way.
 *                       The duplicate arrives later, usually at signup.
 *   unconstrained_enum  a text column holding a handful of repeated values with
 *                       no CHECK. Every typo'd 'complete' beside 'completed' is
 *                       a row that silently drops out of a filter.
 *   money_as_float      a price or amount stored in binary floating point, where
 *                       0.1 + 0.2 is not 0.3 and totals drift by cents.
 *
 * Every one waits for the data. For the first three the data is the evidence.
 * money_as_float is wrong at zero rows too, but a finding here states what the
 * data shows, and a table still being built shows nothing yet; once it holds
 * data, the finding counts the values that have already drifted.
 *
 * ── Why it costs nothing to run every minute ────────────────────────────────
 *
 * It reads `pg_stats` and `pg_class.reltuples`, which are the planner's OWN
 * statistics, already maintained by autovacuum. There is no table scan, no
 * COUNT(*), and no per-column round trip: one catalog query answers for every
 * column of every table. Scanning user tables once a minute to hunt for design
 * smells would cost more than the smells do.
 *
 * `reltuples` is -1 on a table that has never been analysed, so the row-count
 * gate doubles as the evidence gate — a freshly built backend has no statistics,
 * fails every threshold, and is reported clean. That is deliberate: this probe
 * must never file a finding against output the builder just produced.
 *
 * ── Who reads it ─────────────────────────────────────────────────────────────
 *
 * Nothing here is repaired automatically: every fix changes an existing column.
 * The reconciler runs this probe every minute but records only what it would
 * repair itself, so the workspace observer writes these findings, into
 * "Waiting on you" and `autonomy { action: "findings" }`, each with what was
 * measured and the migration, which the owner or their agent runs through
 * apply_migration. Statistics change with no event to say so (autovacuum
 * analyses a table once enough rows were written), so the reconciler asks the
 * observer for a pass when it sees a defect no finding records yet
 * (observeGapsTheLoopSaw, lib/services/workspace-observer.ts).
 */

import { queryWorkspaceSchema } from '@/lib/services/workspaceDatabase'
import { notReservedTableSql } from '@/lib/security/workspace-schema'
import { probeQueryFailed } from '@/lib/core/drift-detector'
import { isAuthManagedTable } from '@/lib/mcp/schema-introspection'
import { TEAMS_TABLES } from '@/lib/services/rls-ownership'
import type { RawFinding } from '@/lib/core/types'

/**
 * Rows a table needs before anything is said about it: before its statistics
 * are worth drawing a conclusion from.
 *
 * Set by what the claims require rather than by taste. "Every value is distinct"
 * is unremarkable at 5 rows and strong evidence at 50; "this column is never
 * null" says nothing about a table someone inserted twice into. Below this the
 * probe stays silent rather than guessing, because a false design finding costs
 * the owner a migration they did not need.
 */
export const MIN_ROWS_FOR_DESIGN_CLAIM = 50

/** Most values repeated across many rows is the shape of an enum. */
const ENUM_MAX_DISTINCT = 8
const ENUM_MIN_DISTINCT = 2

/** Columns whose meaning implies uniqueness in essentially every application. */
const UNIQUE_EXPECTED = new Set(['email', 'slug', 'username', 'handle'])

/** Columns whose meaning implies a closed set of values. */
const ENUM_EXPECTED = new Set(['status', 'state', 'type', 'kind', 'role', 'stage', 'tier'])

/** Columns that hold money, where binary floating point is a correctness bug. */
const MONEY_NAME = /(^|_)(price|amount|total|subtotal|cost|fee|balance|salary|revenue|discount|tax)(_|$)/i

/**
 * Names that hold a rate or a share of an amount rather than the amount:
 * tax_rate, discount_percent. Floating point is an ordinary type for those.
 */
const NOT_AN_AMOUNT = /(^|_)(rate|ratio|percent|percentage|pct|share|factor|multiplier)(_|$)/i

/** Floating-point types. `numeric`/`decimal` are exact and never flagged. */
const FLOAT_TYPES = new Set(['real', 'double precision'])

/**
 * Tables Backenly creates and keeps for the app under names with no leading
 * underscore, which notReservedTableSql lets through: the sign-in table and the
 * three enable_teams makes. Their shape is Backenly's to answer for, not the
 * owner's: `role` holds a handful of values on purpose, and one address may be
 * invited to several teams.
 */
function keptByBackenly(tableName: string): boolean {
  return isAuthManagedTable(tableName) || (TEAMS_TABLES as readonly string[]).includes(tableName)
}

export type DesignDefectKind =
  | 'nullable_fk'
  | 'missing_unique'
  | 'unconstrained_enum'
  | 'money_as_float'

/** One column, as the catalog and the planner's statistics describe it. */
export interface ColumnStat {
  tableName: string
  columnName: string
  dataType: string
  /** `pg_class.reltuples`. -1 when the table has never been analysed. */
  estRows: number
  notNull: boolean
  /** `pg_stats.null_frac`. Null when no statistics exist for this column. */
  nullFrac: number | null
  /**
   * `pg_stats.n_distinct`. Positive is an absolute count; NEGATIVE is a
   * fraction of the table (-1 meaning every value is distinct). Getting that
   * sign convention wrong is the difference between "this is an enum" and "this
   * is a primary key", so it is decoded explicitly below and never compared raw.
   */
  nDistinct: number | null
  hasFk: boolean
  hasCheck: boolean
  hasUnique: boolean
  /**
   * `pg_stats.most_common_vals`, as Postgres prints each value, and their
   * `most_common_freqs`. Read only for the columns a rule looks at (money and
   * enum names), so a wide schema does not ship every column's statistics on
   * every pass. Null when the column has none.
   */
  commonValues?: string[] | null
  commonFreqs?: number[] | null
  /** `pg_stats.histogram_bounds`, as Postgres prints each value. Money columns only. */
  histogramValues?: string[] | null
}

/**
 * How a finding may speak about the data it measured.
 *
 * `quoteValues` lets it name values from the column (a sampled amount, the
 * statuses in use). Only for a project whose data is kept in the same region as
 * the platform's records (lib/data-plane/residency.ts): a finding is a platform
 * row, and elsewhere it keeps counts, never values.
 */
export interface DesignClaimOptions {
  quoteValues?: boolean
}

export interface DesignDefect {
  kind: DesignDefectKind
  tableName: string
  columnName: string
  dataType: string
  /** Plain-language statement of what is wrong. */
  problem: string
  /** The migration that fixes it. Shown to the owner, never executed here. */
  sql: string
  severity: 'critical' | 'warning' | 'info'
  /** What the probe measured, so the owner can judge the claim themselves. */
  evidence: Record<string, unknown>
}

/**
 * Decode `n_distinct` into an absolute count of distinct values.
 * Returns null when there is no usable statistic.
 */
export function distinctCount(nDistinct: number | null, estRows: number): number | null {
  if (nDistinct === null || nDistinct === 0) return null
  if (nDistinct > 0) return nDistinct
  // Negative: a fraction of the table's row count.
  if (estRows <= 0) return null
  return Math.round(-nDistinct * estRows)
}

/** A quoted SQL identifier. */
function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/** A SQL string literal. standard_conforming_strings is on, so only quotes need doubling. */
function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** Decimal places in a number as JavaScript prints it: 27.3 → 1, 3e-7 → 7, 1.5e-7 → 8, 1e+21 → 0. */
function decimalsPrinted(n: number): number {
  const [digits, exponent = '0'] = String(n).split('e')
  return Math.max(0, (digits.split('.')[1] ?? '').length - Number(exponent))
}

/**
 * The fewest decimal places that state a stored float to within its rounding
 * error: 27.299999999999997 → 1, since 27.3 is what was stored; 0.0045 → 4.
 * Twelve at most, past which a value is not an amount anyone wrote.
 */
function decimalsMeant(n: number): number {
  for (let places = 0; places < 12; places++) {
    const scale = 10 ** places
    if (Math.abs(Math.round(n * scale) / scale - n) <= Math.abs(n) * 1e-12) return places
  }
  return 12
}

/** What Postgres's statistics show about the values of a money column. */
export interface MoneySample {
  /** Values Postgres sampled from the column: its most common values and histogram bounds. */
  sampled: number
  /** Of those, values printed with more decimal places than the amount they hold, as 27.299999999999997 holds 27.30. */
  withFloatError: number
  /** The first of those, as Postgres prints it, and the amount it was meant to be. */
  example: { printed: string; meant: string } | null
  /** Decimal places the amounts need, at least two: the scale the numeric type keeps. */
  scale: number
  /** Digits before the point in the largest amount, at least ten, as in numeric(12,2). */
  wholeDigits: number
}

/**
 * Read a money column's sampled values. Postgres and JavaScript both print a
 * float as the shortest text that reads back as the same value, so a value
 * that prints as 27.299999999999997 is exactly what a developer sees in a query
 * result, and the drift is shown, not inferred.
 */
export function sampleMoney(c: ColumnStat): MoneySample {
  const sample: MoneySample = { sampled: 0, withFloatError: 0, example: null, scale: 2, wholeDigits: 10 }
  for (const printed of [...(c.commonValues ?? []), ...(c.histogramValues ?? [])]) {
    const n = Number(printed)
    if (!Number.isFinite(n)) continue
    sample.sampled++
    const meant = decimalsMeant(n)
    sample.scale = Math.max(sample.scale, meant)
    const whole = Math.abs(n) < 1e21 ? String(Math.trunc(Math.abs(n))).length : 22
    sample.wholeDigits = Math.max(sample.wholeDigits, whole)
    if (decimalsPrinted(n) > meant) {
      sample.withFloatError++
      sample.example ??= { printed, meant: n.toFixed(Math.max(2, meant)) }
    }
  }
  return sample
}

/**
 * Every value the column holds, sorted, when its most-common-values list
 * accounts for every row that has one: ANALYZE lists all of a column's values
 * there when it found few enough of them. Null otherwise, because a CHECK
 * written from a partial list would refuse the rows it left out.
 */
export function everyValueOf(c: ColumnStat): string[] | null {
  const values = c.commonValues
  const freqs = c.commonFreqs
  if (!values?.length || !freqs || freqs.length !== values.length) return null
  if (values.length !== distinctCount(c.nDistinct, c.estRows)) return null
  const covered = freqs.reduce((sum, f) => sum + f, 0) + (c.nullFrac ?? 0)
  return covered >= 0.999 ? [...values].sort() : null
}

/**
 * The whole rule set, as a pure function over catalog rows.
 *
 * Pure on purpose: these four judgements decide whether an owner is told their
 * schema is wrong, and a rule that can only be exercised against a live database
 * is a rule nobody re-checks. Every threshold and sign convention below is
 * covered by tests/unit/schema-design.spec.ts without a Postgres anywhere.
 */
export function classifyDesignDefects(
  columns: readonly ColumnStat[],
  opts: DesignClaimOptions = {},
): DesignDefect[] {
  const out: DesignDefect[] = []

  for (const c of columns) {
    if (keptByBackenly(c.tableName)) continue
    // Named as the finding's title names it (lib/core/finding-summaries.ts).
    const q = `${c.tableName}.${c.columnName}`
    const table = ident(c.tableName)
    const column = ident(c.columnName)
    const lower = c.columnName.toLowerCase()
    if (c.estRows < MIN_ROWS_FOR_DESIGN_CLAIM) continue

    // ── money_as_float ────────────────────────────────────────────────────────
    // The type is the defect, so this needs no pattern in the data; the values
    // Postgres sampled say how far it has already drifted.
    if (FLOAT_TYPES.has(c.dataType) && MONEY_NAME.test(c.columnName) && !NOT_AN_AMOUNT.test(c.columnName)) {
      const sample = sampleMoney(c)
      const drift =
        sample.withFloatError > 0
          ? `, and the drift is already in the data: ${sample.withFloatError} of the ${sample.sampled} ` +
            `values Postgres sampled from this column ${sample.withFloatError === 1 ? 'carries' : 'carry'} ` +
            `floating-point error` +
            (opts.quoteValues && sample.example
              ? `, such as ${sample.example.printed} where ${sample.example.meant} was meant`
              : '') +
            `. Sums drift by fractions of a cent, and two totals that should match will not.`
          : `. Values like 0.1 cannot be represented exactly, so sums drift by fractions ` +
            `of a cent and two totals that should match will not.`
      // numeric(12,2) would round 0.0045 to 0.00: keep the places the data uses.
      const wider =
        sample.scale > 2
          ? ` Some amounts here use ${sample.scale} decimal places, so the migration keeps ${sample.scale}.`
          : ''
      out.push({
        kind: 'money_as_float',
        tableName: c.tableName,
        columnName: c.columnName,
        dataType: c.dataType,
        problem: `${q} holds money in ${c.dataType}, which is binary floating point${drift}${wider}`,
        sql:
          `ALTER TABLE ${table} ALTER COLUMN ${column} ` +
          `TYPE numeric(${sample.wholeDigits + sample.scale},${sample.scale});`,
        severity: 'warning',
        evidence: {
          dataType: c.dataType,
          estRows: c.estRows,
          sampledValues: sample.sampled,
          valuesWithFloatError: sample.withFloatError,
          scale: sample.scale,
        },
      })
      continue
    }

    // ── nullable_fk ───────────────────────────────────────────────────────────
    // A declared-optional relationship the data says is mandatory. Requires a
    // real FK: a bare `*_id` with no constraint is detectFkColumnsMissingConstraints'
    // finding, and reporting both would bill one mistake to the owner twice.
    if (c.hasFk && !c.notNull && c.nullFrac === 0) {
      out.push({
        kind: 'nullable_fk',
        tableName: c.tableName,
        columnName: c.columnName,
        dataType: c.dataType,
        problem:
          `${q} is a foreign key marked optional, but not one of the ` +
          `${c.estRows.toLocaleString()} rows has ever left it empty. The application ` +
          `already treats it as required; the database does not, so the first row that ` +
          `omits it will be accepted and every join will quietly skip it.`,
        sql: `ALTER TABLE ${table} ALTER COLUMN ${column} SET NOT NULL;`,
        severity: 'warning',
        evidence: { estRows: c.estRows, nullFraction: c.nullFrac },
      })
      continue
    }

    // ── missing_unique ────────────────────────────────────────────────────────
    // Every value already distinct, nothing keeping it that way. Named columns
    // only: "all values happen to be distinct" is true of plenty of columns where
    // uniqueness is not intended, and a wrong UNIQUE breaks writes.
    if (UNIQUE_EXPECTED.has(lower) && !c.hasUnique && c.nullFrac === 0) {
      const distinct = distinctCount(c.nDistinct, c.estRows)
      const allDistinct = c.nDistinct !== null && c.nDistinct === -1
      if (allDistinct) {
        out.push({
          kind: 'missing_unique',
          tableName: c.tableName,
          columnName: c.columnName,
          dataType: c.dataType,
          problem:
            `${q} holds ${c.estRows.toLocaleString()} values and every one is already ` +
            `distinct, but nothing enforces that. Duplicates get in through the path ` +
            `nobody tests, usually a second signup with the same address, and by then ` +
            `there are two rows and no way to tell which is the real one.`,
          sql:
            `CREATE UNIQUE INDEX CONCURRENTLY ${ident(`uq_${c.tableName}_${c.columnName}`)} ` +
            `ON ${table} (${column});`,
          severity: 'warning',
          evidence: { estRows: c.estRows, distinctValues: distinct, allDistinct: true },
        })
        continue
      }
    }

    // ── unconstrained_enum ────────────────────────────────────────────────────
    // A closed set of values held in an open type. Excludes FK columns, whose
    // allowed values are already constrained by the referenced table.
    if (
      ENUM_EXPECTED.has(lower) &&
      !c.hasCheck &&
      !c.hasFk &&
      (c.dataType === 'text' || c.dataType.startsWith('character varying'))
    ) {
      const distinct = distinctCount(c.nDistinct, c.estRows)
      if (distinct !== null && distinct >= ENUM_MIN_DISTINCT && distinct <= ENUM_MAX_DISTINCT) {
        // The statuses in use are the column's data: listed only where they
        // may be quoted, and only when the statistics hold every one of them.
        const values = opts.quoteValues ? everyValueOf(c) : null
        const check =
          `ALTER TABLE ${table} ADD CONSTRAINT ${ident(`ck_${c.tableName}_${c.columnName}`)} ` +
          `CHECK (${column} IN (${(values ?? ['value_a', 'value_b']).map(literal).join(', ')}));`
        out.push({
          kind: 'unconstrained_enum',
          tableName: c.tableName,
          columnName: c.columnName,
          dataType: c.dataType,
          problem:
            `${q} only ever holds ${distinct} different values across ` +
            `${c.estRows.toLocaleString()} rows, so it is an enum stored in a free-text ` +
            `column. Nothing rejects a typo: one row written as 'complete' beside ` +
            `'completed' disappears from every filter and no error is raised.`,
          sql: values
            ? `-- The values in use today. Add any other value your app writes before you run it.\n${check}`
            : `-- Replace the list with the values your app writes. To see the ones in use:\n` +
              `-- SELECT ${column}, count(*) FROM ${table} GROUP BY 1;\n${check}`,
          severity: 'info',
          evidence: { estRows: c.estRows, distinctValues: distinct },
        })
      }
    }
  }

  return out
}

interface RawRow {
  table_name: string
  column_name: string
  data_type: string
  est_rows: string | number
  not_null: boolean
  null_frac: string | number | null
  n_distinct: string | number | null
  has_fk: boolean
  has_check: boolean
  has_unique: boolean
  common_values: unknown
  common_freqs: unknown
  histogram_values: unknown
}

function num(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

/** A JSON array from the catalog, as the driver hands it back (parsed, or as text). */
function jsonArray(v: unknown): unknown[] | null {
  const parsed = typeof v === 'string' ? (() => { try { return JSON.parse(v) } catch { return null } })() : v
  return Array.isArray(parsed) ? parsed : null
}

/**
 * INVARIANT PROBE — read the planner's statistics and report design defects.
 *
 * One query, no table scans. Fails loudly rather than returning [] when the
 * catalog cannot be read, per probeQueryFailed: a probe that could not look must
 * never be recorded as having looked and found nothing.
 *
 * `opts.quoteValues` lets a finding name values from the data; the observer,
 * which writes these findings, passes it for a project whose data is kept where
 * the findings are (lib/data-plane/residency.ts). The loop's own pass leaves it
 * off: it records only counts.
 */
export async function detectSchemaDesignDefects(
  projectId: string,
  opts: DesignClaimOptions = {},
): Promise<RawFinding[]> {
  const schema = `workspace_${projectId}`

  const res = await queryWorkspaceSchema(
    projectId,
    `
    SELECT
      c.relname                            AS table_name,
      a.attname                            AS column_name,
      format_type(a.atttypid, a.atttypmod) AS data_type,
      c.reltuples::bigint                  AS est_rows,
      a.attnotnull                         AS not_null,
      s.null_frac,
      s.n_distinct,
      EXISTS (
        SELECT 1 FROM pg_constraint fk
         WHERE fk.conrelid = c.oid AND fk.contype = 'f'
           AND a.attnum = ANY(fk.conkey)
      ) AS has_fk,
      EXISTS (
        SELECT 1 FROM pg_constraint ck
         WHERE ck.conrelid = c.oid AND ck.contype = 'c'
           AND a.attnum = ANY(ck.conkey)
      ) AS has_check,
      -- Single-key unique indexes only. A composite unique index does not keep
      -- THIS column unique, and treating it as if it did would suppress a real
      -- finding. One key over an expression of this column, lower(email) say,
      -- does: two equal values would give two equal keys.
      EXISTS (
        SELECT 1 FROM pg_index i
         WHERE i.indrelid = c.oid AND i.indisunique AND i.indnkeyatts = 1
           AND (
             i.indkey[0] = a.attnum
             OR (i.indkey[0] = 0 AND EXISTS (
               SELECT 1 FROM pg_depend d
                WHERE d.classid = 'pg_class'::regclass AND d.objid = i.indexrelid
                  AND d.refclassid = 'pg_class'::regclass AND d.refobjid = c.oid
                  AND d.refobjsubid = a.attnum
             ))
           )
      ) AS has_unique,
      -- The values the rules read, for the columns they read them from: a
      -- float's sampled values, an enum-named column's list of common values.
      CASE WHEN a.atttypid IN ('float4'::regtype, 'float8'::regtype) OR lower(a.attname) = ANY($2::text[])
           THEN array_to_json(s.most_common_vals::text::text[]) END AS common_values,
      CASE WHEN a.atttypid IN ('float4'::regtype, 'float8'::regtype) OR lower(a.attname) = ANY($2::text[])
           THEN array_to_json(s.most_common_freqs) END AS common_freqs,
      CASE WHEN a.atttypid IN ('float4'::regtype, 'float8'::regtype)
           THEN array_to_json(s.histogram_bounds::text::text[]) END AS histogram_values
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_stats s
      ON s.schemaname = n.nspname AND s.tablename = c.relname AND s.attname = a.attname
     AND NOT s.inherited
    WHERE n.nspname = $1
      AND c.relkind = 'r'
      AND ${notReservedTableSql('c.relname')}
    `,
    schema,
    [...ENUM_EXPECTED],
  ).catch(probeQueryFailed('detectSchemaDesignDefects'))

  const rows: RawRow[] = res?.rows ?? res ?? []

  const columns: ColumnStat[] = rows.map(r => ({
    tableName: r.table_name,
    columnName: r.column_name,
    dataType: r.data_type,
    estRows: num(r.est_rows) ?? -1,
    notNull: !!r.not_null,
    nullFrac: num(r.null_frac),
    nDistinct: num(r.n_distinct),
    hasFk: !!r.has_fk,
    hasCheck: !!r.has_check,
    hasUnique: !!r.has_unique,
    commonValues: jsonArray(r.common_values)?.map(String) ?? null,
    commonFreqs: jsonArray(r.common_freqs)?.map(Number) ?? null,
    histogramValues: jsonArray(r.histogram_values)?.map(String) ?? null,
  }))

  return classifyDesignDefects(columns, opts).map(d => ({
    type: 'schema_design_defect' as const,
    severity: d.severity,
    // Every repair here is a migration against live data: a type change that can
    // truncate, a NOT NULL that takes a lock, a UNIQUE that fails on the first
    // duplicate. The platform states the change and the owner runs it.
    autoFixable: false,
    details: {
      reason: d.problem,
      // The KIND is part of the identity: one column can carry more than one
      // defect, and a table-scoped key would let fixing the first withdraw the
      // finding for the second.
      location: `${d.kind}:${d.tableName}.${d.columnName}`,
      kind: d.kind,
      tableName: d.tableName,
      columnName: d.columnName,
      dataType: d.dataType,
      sql: d.sql,
      evidence: d.evidence,
    },
  }))
}
