/**
 * DRIFT DETECTOR
 * ==============
 * Pillar 3.1 — Schema Drift Detection
 * Pillar 3.2 — Auth Integrity
 * Pillar 3.5 — API Coverage
 *
 * Detects deviations between the AI's intended state and the actual live state:
 *  - FK-pattern columns with no FK constraint (correctness)
 *  - Tables with no API definition (completeness)
 *  - Columns added directly to the DB, bypassing the AI (shadow mutations)
 *  - FK columns missing an index (performance)
 *  - Auth configuration gaps (security)
 *  - API endpoint coverage gaps (completeness)
 *
 * Every function returns RawFinding[] and is safe to call concurrently.
 * Each detector swallows its own errors so one failure cannot break the loop.
 */

import { prisma } from '@/lib/db/prisma'
import { queryWorkspaceSchema } from '@/lib/services/workspaceDatabase'
import { listSchemaSnapshots, getSchemaSnapshot } from '@/lib/services/workspace-schema-snapshot'
import { isReservedWorkspaceTable, notReservedTableSql } from '@/lib/security/workspace-schema'
import { isRegionError } from '@/lib/data-plane/regional'
import type { RawFinding } from './types'

// ─── 3.1 Schema Drift ────────────────────────────────────────────────────────

/**
 * Tables that have a *_id column but no FK constraint on it.
 * Detects referential correctness gaps created when the AI builds relations
 * without explicitly wiring up FOREIGN KEY constraints.
 */
/**
 * Fail a probe loudly when its catalog query cannot run.
 *
 * Every probe below previously ended its query with `.catch(() => ({ rows: [] }))`,
 * which turns "I could not look" into "I looked and found nothing". That is the
 * precise defect that killed detectMissingRls: a duplicate bind parameter made
 * the query throw, the catch swallowed it, the probe reported no findings in
 * every environment, and the dashboard rendered green for months while the
 * flagship security check was dead.
 *
 * Throwing instead is safe and correct here: computeDesiredStateDiff runs every
 * probe under Promise.allSettled, isolates the rejection, records it in
 * `errors`, and marks the invariant UNSATISFIED — because unknown state is not
 * the same as healthy. A loud failure degrades one invariant; a silent one
 * fakes confidence across the whole report.
 */
/**
 * Exported so probes outside this file share ONE definition of "a probe that
 * could not look must not report nothing found". Copying it would let the two
 * drift, and the copy that quietly returned [] is exactly the bug this exists
 * to prevent.
 *
 * A region error (this process has no connection to the project's region) is
 * rethrown unchanged, so callers can still tell it apart from a failed query.
 */
export function probeQueryFailed(probe: string): (err: unknown) => never {
  return (err) => {
    if (isRegionError(err)) throw err
    throw new Error(
      `[${probe}] catalog query failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

export async function detectFkColumnsMissingConstraints(
  projectId: string,
): Promise<RawFinding[]> {
  const schema = `workspace_${projectId}`
  const rows = await queryWorkspaceSchema(
    projectId,
    `
    SELECT c.table_name, c.column_name, c.is_nullable
    FROM information_schema.columns c
    WHERE c.table_schema = $1
      AND c.column_name LIKE '%_id'
      AND c.column_name <> 'id'
      AND ${notReservedTableSql('c.table_name')}
      AND NOT EXISTS (
        SELECT 1
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema   = kcu.table_schema
          AND tc.table_name = kcu.table_name
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_schema    = $1
          AND tc.table_name      = c.table_name
          AND kcu.column_name    = c.column_name
      )
      AND NOT EXISTS (
        SELECT 1
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema   = kcu.table_schema
          AND tc.table_name = kcu.table_name
        WHERE tc.constraint_type = 'PRIMARY KEY'
          AND tc.table_schema    = $1
          AND tc.table_name      = c.table_name
          AND kcu.column_name    = c.column_name
      )
    ORDER BY c.table_name, c.column_name
    `,
    schema,
  ).catch(probeQueryFailed('detectFkColumnsMissingConstraints'))

  const hits: Array<{ table_name: string; column_name: string; is_nullable: string }> =
    rows?.rows ?? rows ?? []

  if (hits.length === 0) return []

  // Infer the referenced table for each hit so the fix is deterministic and the
  // auto-fix engine can complete it without guessing. Build the table-name map
  // once and reuse it across every hit. When a table can be inferred the finding
  // is auto-fixable (the loop adds the FK silently); when it can't, it is left
  // for human review rather than pointed at the wrong table.
  const { buildWorkspaceTableNameMap, resolveReferencedTable, plannedCascadeRule, loadWorkspaceColumnTypes, keyCanBeMade } =
    await import('@/lib/ai/fk-repair')
  const tableMap = await buildWorkspaceTableNameMap(projectId).catch(() => new Map<string, string>())
  // Every column's type. A key is offered only where PostgreSQL could make one:
  // `user_id text` beside `users.id uuid` was offered on the column's name
  // alone, and approving it could only fail (production QA, 2026-11-21). A
  // read that fails is a probe that could not look, so it throws.
  const columnTypes = await loadWorkspaceColumnTypes(projectId).catch(probeQueryFailed('detectFkColumnsMissingConstraints'))

  // Only flag a *_id column as a missing FK when we can name the table it should
  // reference. A `*_id` column with no resolvable local target is not a missing
  // foreign key — it is almost always an EXTERNAL identifier (stripe_session_id,
  // payment_intent_id) or a POLYMORPHIC reference (entity_id, subject_id). We
  // used to emit these anyway with autoFixable:false; since missing_fk became
  // auto-safe, the loop then tried to fix them and the executor correctly
  // refused ("no matching table found"), leaving a permanent false-positive
  // stuck in the review queue that nothing could ever resolve. The resolver
  // already covers plural/exact/role (sellerId→users)/self-ref/`_user` shapes,
  // so an unresolved column is real evidence it is not a foreign key at all.
  return hits.flatMap((r) => {
    const referencedTable = resolveReferencedTable(r.column_name, tableMap, r.table_name) ?? undefined
    if (!referencedTable) return []
    // Nor is it one when its type cannot be linked to the key it would point
    // at: there is no constraint to add, only a column to retype, and that is
    // a change to data its owner asks for, not a gap Backenly found.
    if (!keyCanBeMade(columnTypes, r.table_name, r.column_name, referencedTable).ok) return []

    // State the cascade rule the repair would install, not just "a constraint".
    //
    // The repair picks ON DELETE CASCADE by default, and a finding that says
    // only "has no FK constraint" gives the owner no way to see that approving
    // it makes deleting a parent row silently delete every child. Computed with
    // the same function the executor uses, so the preview and the DDL cannot
    // disagree.
    const selfRef = referencedTable.toLowerCase() === r.table_name.toLowerCase()
    const cascade = plannedCascadeRule(r.column_name, r.table_name, {
      selfRef,
      nullable: r.is_nullable !== 'NO',
    })
    const consequence =
      cascade.onDelete === 'CASCADE'
        ? `Deleting a "${referencedTable}" row would then also delete every "${r.table_name}" row pointing at it.`
        : cascade.onDelete === 'SET NULL'
          ? `Deleting a "${referencedTable}" row would then blank "${r.column_name}" on the "${r.table_name}" rows pointing at it.`
          : `Deleting a "${referencedTable}" row would then be refused while "${r.table_name}" rows still point at it.`

    return [{
      type: 'missing_fk' as const,
      severity: 'warning' as const,
      details: {
        tableName: r.table_name,
        columnName: r.column_name,
        schemaName: schema,
        referencedTable,
        referencedColumn: 'id',
        onDelete: cascade.onDelete,
        onUpdate: cascade.onUpdate,
        reason:
          `Column "${r.column_name}" points at "${referencedTable}" but nothing enforces it, so ` +
          `rows referencing a deleted "${referencedTable}" can accumulate unnoticed. Adding the ` +
          `constraint would enforce it with ON DELETE ${cascade.onDelete}. ${consequence}`,
      },
      // Approval-gated by the classifier: adding a foreign key rewrites what
      // writes and deletes are allowed to do from that moment on, and the
      // cascade rule above is inferred from a column name.
      autoFixable: false,
    }]
  })
}

/**
 * Tables that exist in PostgreSQL but have no generated REST API.
 *
 * NO LONGER A GAP — returns no findings. Kept exported so the observer's
 * detector list and the missing_api_definition classifier entries stay valid
 * until that vocabulary is retired in its own pass.
 *
 * This probe has been round-tripped twice, so the reasoning is worth keeping.
 * It was stubbed once as "obsolete under catalog auto-exposure", then revived
 * because it was the exact check that would have caught a real defect:
 * create_table installed a table with its RLS and realtime triggers but never
 * wrote an ApiDefinition, so list_apis answered "You don't have any APIs yet"
 * on a backend full of working tables.
 *
 * The revival diagnosed the right incident and blamed the wrong layer. Nothing
 * about reachability was broken — those tables were queryable the whole time.
 * What was broken was list_apis reading a stored projection instead of the
 * catalog, so it disagreed with the runtime. That has now been fixed at the
 * source (executeListAPIs reads listExposedTables), and executeGenerateAPI no
 * longer writes ApiDefinition rows at all.
 *
 * With the writes gone this probe would flag every table on every healthy
 * project, forever. Exposure is a question for the catalog and the grants —
 * see lib/postgrest/exposure.ts, which is what actually decides.
 */
export async function detectTablesWithNoApiDefinition(
  _projectId: string,
): Promise<RawFinding[]> {
  return []
}

/**
 * Detect columns that were added directly to the database without going through
 * the AI (shadow mutations). Compares the latest post_migration snapshot against
 * the live schema and flags new columns that appeared outside the AI pipeline.
 */
export async function detectShadowMutations(
  projectId: string,
): Promise<RawFinding[]> {
  const schema = `workspace_${projectId}`

  const snapshots = await listSchemaSnapshots(projectId, 5).catch(() => [])
  const lastAiSnapshot = snapshots.find(
    (s) => s.trigger === 'post_migration' || s.trigger === 'build_complete',
  )
  if (!lastAiSnapshot) return []

  const historic = await getSchemaSnapshot(projectId, lastAiSnapshot.versionNum).catch(() => null)
  if (!historic) return []

  const liveRows = await queryWorkspaceSchema(
    projectId,
    `
    SELECT c.table_name, c.column_name, c.data_type
    FROM information_schema.columns c
    WHERE c.table_schema = $1
      AND ${notReservedTableSql('c.table_name')}
    ORDER BY c.table_name, c.ordinal_position
    `,
    schema,
  ).catch(probeQueryFailed('detectShadowMutations'))

  const live: Array<{ table_name: string; column_name: string; data_type: string }> =
    liveRows?.rows ?? liveRows ?? []

  // Build snapshot column set: tableName:columnName
  const snapshotCols = new Set<string>()
  for (const t of historic.tables) {
    for (const c of t.columns) {
      snapshotCols.add(`${t.name}:${c.name}`)
    }
  }

  const findings: RawFinding[] = []
  // Group shadow columns by table
  const byTable = new Map<string, string[]>()
  for (const row of live) {
    if (!snapshotCols.has(`${row.table_name}:${row.column_name}`)) {
      const cols = byTable.get(row.table_name) ?? []
      cols.push(row.column_name)
      byTable.set(row.table_name, cols)
    }
  }

  for (const [tableName, columns] of byTable) {
    findings.push({
      type: 'shadow_mutation' as const,
      severity: 'warning' as const,
      details: {
        tableName,
        shadowColumns: columns,
        comparedToSnapshotVersion: lastAiSnapshot.versionNum,
        reason: `${columns.length} column(s) added to "${tableName}" outside the AI pipeline`,
      },
      autoFixable: false,
    })
  }

  return findings
}

/**
 * Reference columns (not primary key) that no index leads with.
 * Missing indexes on FK columns cause full-table scans on joins — performance risk.
 *
 * A column is a reference when it carries a FOREIGN KEY constraint, whatever it
 * is called, or when it is named `<something>_id`. The constraint half is read
 * from the catalog: a foreign key on `author` or `parent` is as much a join
 * column as one on `author_id`, and a name-only rule never saw it.
 *
 * An index covers a column only when the column LEADS it, read from pg_index.
 * Matching the name inside `indexdef` missed a composite index that starts with
 * the column, so a covered column was reported unindexed.
 */
export async function detectMissingFkIndexes(
  projectId: string,
): Promise<RawFinding[]> {
  const schema = `workspace_${projectId}`

  const rows = await queryWorkspaceSchema(
    projectId,
    `
    WITH candidates AS (
      -- Named like a reference. The underscore is escaped: unescaped, "_" in
      -- LIKE matches any one character, so "paid" and "uuid" qualified.
      SELECT c.table_name::text AS table_name, c.column_name::text AS column_name, false AS has_fk
      FROM information_schema.columns c
      WHERE c.table_schema = $1
        AND c.column_name LIKE '%\\_id' ESCAPE '\\'
      UNION ALL
      -- Declared references, whatever the column is called.
      SELECT cl.relname::text, a.attname::text, true
      FROM pg_constraint con
      JOIN pg_class cl     ON cl.oid = con.conrelid
      JOIN pg_namespace n  ON n.oid = cl.relnamespace
      JOIN pg_attribute a  ON a.attrelid = cl.oid AND a.attnum = con.conkey[1]
      WHERE con.contype = 'f'
        AND n.nspname = $1
        AND array_length(con.conkey, 1) = 1
    )
    SELECT k.table_name, k.column_name, bool_or(k.has_fk) AS has_fk
    FROM candidates k
    WHERE k.column_name <> 'id'
      AND ${notReservedTableSql('k.table_name')}
      AND NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class t     ON t.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
        WHERE n.nspname = $1
          AND t.relname = k.table_name
          AND a.attname = k.column_name
      )
      AND NOT EXISTS (
        SELECT 1
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema   = kcu.table_schema
          AND tc.table_name = kcu.table_name
        WHERE tc.constraint_type = 'PRIMARY KEY'
          AND tc.table_schema    = $1
          AND tc.table_name      = k.table_name
          AND kcu.column_name    = k.column_name
      )
    GROUP BY k.table_name, k.column_name
    ORDER BY k.table_name, k.column_name
    `,
    schema,
  ).catch(probeQueryFailed('detectMissingFkIndexes'))

  const found: Array<{ table_name: string; column_name: string; has_fk: boolean }> =
    rows?.rows ?? rows ?? []

  // A table declared in SQL is asked about the keys it declares, never about a
  // column only named like one (session_id, ext_id): it has the indexes its SQL
  // declares (lib/ai/minimal-executor.ts, executeCreateTable). Unreadable marks
  // leave every candidate in, as before.
  const { tablesDeclaredInSql } = await import('@/lib/db/declared-tables')
  const declared = await tablesDeclaredInSql(projectId).catch(() => new Set<string>())
  const hits = found.filter((r) => r.has_fk || !declared.has(r.table_name))

  return hits.map((r) => ({
    type: 'missing_fk_index' as const,
    severity: 'info' as const,
    details: {
      tableName: r.table_name,
      columnName: r.column_name,
      schemaName: schema,
      // What made it a reference column: a declared constraint, or only its name.
      basis: r.has_fk ? 'foreign_key' : 'name',
      reason: r.has_fk
        ? `Column "${r.column_name}" has a foreign key but no index — joins will scan the full table`
        : `Column "${r.column_name}" is a likely FK column but has no index — joins will scan the full table`,
    },
    // No inline fix. The repair loop's CREATE_INDEX repair (runAutoFix) is the
    // only one, so the index is a governed change that a restore can see.
    autoFixable: true,
  }))
}

// ─── Self-Protect — over-permissive RLS ──────────────────────────────────────

/**
 * Tables that have RLS *enabled* but carry a policy whose USING expression is
 * effectively unconditional (NULL or `true`) for SELECT/ALL — i.e. every row
 * is exposed to every caller the policy covers. RLS is on, so it looks
 * protected, but the policy makes it a no-op. This is a common, high-impact
 * misconfiguration that a missing-RLS check cannot catch (RLS *is* enabled).
 *
 * A policy that only opens READS is flagged on tables that have a user/owner
 * column, where tightening to the `own_rows` template is the correct
 * remediation; on a table with none it is usually a public catalog read on
 * purpose (Supabase's linter leaves SELECT USING (true) alone for the same
 * reason, supabase/splinter lint 0024). Maps to `rls_expression_invalid`, which
 * the kernel repairs via SET_PERMISSION(own_rows).
 *
 * A policy that opens WRITES (INSERT, UPDATE, DELETE or ALL, always true) is
 * flagged on every table, as splinter's 0024 does: it lets everyone it covers
 * change any row, whatever the table holds. It was skipped when the table had
 * no owner column, so a table anyone could rewrite read as protected. With no
 * column saying whose a row is, there is no rule Backenly can choose, so that
 * finding is the owner's to answer (rlsBasis 'undecidable': notify-only, with
 * the question in the hint). Deterministic; no LLM.
 */
export async function detectOverPermissiveRls(
  projectId: string,
): Promise<RawFinding[]> {
  const schema = `workspace_${projectId}`

  const rows = await queryWorkspaceSchema(
    projectId,
    `
    SELECT DISTINCT p.tablename, p.policyname, p.cmd,
           EXISTS (
             SELECT 1 FROM information_schema.columns col
             WHERE col.table_schema = $1
               AND col.table_name   = p.tablename
               AND col.column_name IN ('user_id', 'userId', 'owner_id')
           ) AS has_owner
    FROM pg_policies p
    JOIN pg_class c     ON c.relname = p.tablename
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = $1
    WHERE p.schemaname = $1
      AND c.relrowsecurity
      AND ${notReservedTableSql('p.tablename')}
      -- Reads AND writes. This used to test p.cmd IN (ALL, SELECT, *) against
      -- qual alone, which made a whole class of exposure invisible: a
      -- FOR UPDATE USING (true) policy lets tenant A overwrite tenant B's row
      -- with an unqualified UPDATE while reads stay correctly scoped, so every
      -- read-based audit reports the table healthy. FOR INSERT WITH CHECK
      -- (true) was equally unreachable, because with_check was never read.
      --
      -- coalesce(..., '') rather than qual IS NULL: an INSERT policy always
      -- has a NULL qual, so the old NULL test would have flagged every one of
      -- them the moment the cmd filter came off.
      --
      -- PERMISSIVE only. RESTRICTIVE policies AND with everything else, so a
      -- restrictive USING (true) cannot widen access and is not an exposure.
      AND p.permissive = 'PERMISSIVE'
      AND (
        btrim(lower(coalesce(p.qual, ''))) IN ('true', '(true)')
        OR btrim(lower(coalesce(p.with_check, ''))) IN ('true', '(true)')
      )
      -- Role scope matters: a USING(true) policy is only an exposure if it
      -- applies to a principal the runtime request path can run as. The
      -- platform's own direct-access pass-throughs (bkn_direct_read/write,
      -- created BY DESIGN in scripts/setup-direct-access.sql, scoped to the
      -- backenly_external group / per-project bkn_% roles) are the owner's own
      -- credential — Supabase-precedent. Flagging them queued an "auto-safe"
      -- repair that could never remove them (correctly!), so every attempt
      -- failed verification and escalated to the human: 9 false approvals in
      -- prod on 2026-07-20. Keep flagging policies that reach PUBLIC (pg
      -- renders polroles = 0 as '{public}') or any non-internal role.
      AND EXISTS (
        SELECT 1 FROM unnest(p.roles) AS pr(role)
        WHERE pr.role <> 'backenly_external'
          AND pr.role NOT LIKE 'bkn\\_%' ESCAPE '\\'
      )
      -- Reads only where a column says whose a row is; writes everywhere.
      AND (
        p.cmd <> 'SELECT'
        OR EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = $1
            AND col.table_name   = p.tablename
            AND col.column_name IN ('user_id', 'userId', 'owner_id')
        )
      )
    ORDER BY p.tablename
    `,
    schema,
  ).catch(probeQueryFailed('detectOverPermissiveRls'))

  const hits: Array<{ tablename: string; policyname: string; cmd: string; has_owner: boolean }> =
    rows?.rows ?? rows ?? []

  // One finding per table (collapse multiple permissive policies).
  const seen = new Set<string>()
  const out: RawFinding[] = []
  for (const r of hits) {
    if (seen.has(r.tablename)) continue
    seen.add(r.tablename)
    // Name the command. "exposes every row" reads as a read leak, and for a
    // write-path hole that is the wrong mental model: reads can be correctly
    // isolated while any tenant overwrites any row.
    const cmd = (r.cmd ?? 'ALL').toUpperCase()
    const surface =
      cmd === 'SELECT' ? 'every row is readable by every caller'
      : cmd === 'ALL'  ? 'every row is readable and writable by every caller'
      : `every row is open to ${cmd} by every caller`
    const reason = `RLS is enabled on "${r.tablename}" but policy "${r.policyname}" (FOR ${cmd}) matches unconditionally — ${surface}, so protection is effectively off`
    if (!r.has_owner) {
      // Only a write policy reaches here without an owner column (above).
      out.push({
        type: 'rls_expression_invalid' as const,
        severity: 'warning' as const,
        details: {
          tableName: r.tablename,
          policyName: r.policyname,
          policyCommand: cmd,
          schemaName: schema,
          reason,
          openWrites: true,
          rlsBasis: 'undecidable',
          rlsRationale: `No column on "${r.tablename}" says whose a row is, so Backenly will not choose who may change rows.`,
        },
        autoFixable: false,
      })
      continue
    }
    out.push({
      type: 'rls_expression_invalid' as const,
      severity: 'warning' as const,
      details: {
        tableName: r.tablename,
        policyName: r.policyname,
        policyCommand: cmd,
        schemaName: schema,
        reason,
      },
      autoFixable: true,
    })
  }
  return out
}

/**
 * Column names that mark a credential, a personal identifier, financial,
 * health or device data, or a key. Supabase's database linter, lint 0023
 * sensitive_columns_exposed (github.com/supabase/splinter,
 * lints/0023_sensitive_columns_exposed.sql, Apache-2.0), taken as published.
 * Matched as it matches them: the column's name in lower case, with "-" read
 * as "_", equal to an entry.
 */
export const SENSITIVE_COLUMN_NAMES: readonly string[] = [
  // Authentication and credentials
  'password', 'passwd', 'pwd', 'passphrase',
  'secret', 'secret_key', 'private_key', 'api_key', 'apikey',
  'auth_key', 'token', 'jwt', 'access_token', 'refresh_token',
  'oauth_token', 'session_token', 'bearer_token', 'auth_code',
  'session_id', 'session_key', 'session_secret',
  'recovery_code', 'backup_code', 'verification_code',
  'otp', 'two_factor', '2fa_secret', '2fa_code',
  // Personal identifiers
  'ssn', 'social_security', 'social_security_number',
  'driver_license', 'drivers_license', 'license_number',
  'passport_number', 'passport_id', 'national_id', 'tax_id',
  // Financial information
  'credit_card', 'card_number', 'cvv', 'cvc', 'cvn',
  'bank_account', 'account_number', 'routing_number',
  'iban', 'swift_code', 'bic',
  // Health and medical
  'health_record', 'medical_record', 'patient_id',
  'insurance_number', 'health_insurance', 'medical_insurance',
  'treatment',
  // Device identifiers
  'mac_address', 'macaddr', 'imei', 'device_uuid',
  // Digital keys and certificates
  'pgp_key', 'gpg_key', 'ssh_key', 'certificate',
  'license_key', 'activation_key',
  // Biometric data
  'facial_recognition',
]

/**
 * Tables anyone holding the publishable key can read in full that have a
 * column named on SENSITIVE_COLUMN_NAMES: row-level security is on, and a
 * permissive SELECT (or ALL) policy for everyone (PUBLIC) or for the
 * publishable key's role (anon) is always true.
 *
 * Production QA (2026-11-16): `product_views` came out of a build with
 * `backenly_public_read_select` (SELECT USING (true)), and an anonymous request
 * read its session ids. detectOverPermissiveRls looks only at tables with an
 * owner column and detectMissingRls only at tables with RLS off, so neither
 * said a word. Splinter's 0023 flags such columns when RLS is off; RLS on with
 * an always-true read is the same exposure, and the case Backenly's templates
 * produce.
 *
 * Notify-only (fix-classifier.ts): whether those rows should be public is the
 * owner's call, and narrowing the read would break an app that reads them in
 * the open. The hint says what to ask the coding agent. Critical, as splinter
 * rates 0023: the publishable key ships in the frontend, so "anyone" is
 * literal.
 */
export async function detectSensitiveColumnsAnyoneCanRead(projectId: string): Promise<RawFinding[]> {
  const schema = `workspace_${projectId}`
  const rows = await queryWorkspaceSchema(
    projectId,
    `
    SELECT p.tablename,
           array_agg(DISTINCT p.policyname::text ORDER BY p.policyname::text) AS policies,
           (
             SELECT array_agg(a.attname::text ORDER BY a.attname)
             FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
               AND replace(lower(a.attname), '-', '_') = ANY($2::text[])
           ) AS columns
    FROM pg_policies p
    JOIN pg_class c     ON c.relname = p.tablename AND c.relkind = 'r'
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = $1
    WHERE p.schemaname = $1
      AND c.relrowsecurity
      AND ${notReservedTableSql('p.tablename')}
      AND p.permissive = 'PERMISSIVE'
      AND p.cmd IN ('SELECT', 'ALL')
      -- Normalised as splinter normalises it: no whitespace, lower case.
      AND replace(replace(replace(lower(coalesce(p.qual, '')), ' ', ''), E'\\n', ''), E'\\t', '')
          IN ('true', '(true)', '1=1', '(1=1)')
      AND p.roles && ARRAY['public', 'anon']::name[]
      -- The publishable key's role can read the table at all. Guarded: the
      -- REST API's roles may not exist in a dev database, and
      -- has_table_privilege errors on an unknown role.
      AND CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
               THEN has_table_privilege('anon', c.oid, 'SELECT')
               ELSE false END
    GROUP BY p.tablename, c.oid
    ORDER BY p.tablename
    `,
    schema,
    [...SENSITIVE_COLUMN_NAMES],
  ).catch(probeQueryFailed('detectSensitiveColumnsAnyoneCanRead'))

  const hits: Array<{ tablename: string; policies: string[]; columns: string[] | null }> =
    rows?.rows ?? rows ?? []
  return hits
    .filter((r) => Array.isArray(r.columns) && r.columns.length > 0)
    .map((r) => ({
      type: 'sensitive_columns_exposed' as const,
      severity: 'critical' as const,
      details: {
        tableName: r.tablename,
        columnNames: r.columns!,
        policyNames: r.policies,
        schemaName: schema,
        category: 'security',
        reason:
          `Anyone with the publishable key can read every row of "${r.tablename}", including ` +
          `${r.columns!.join(', ')}: policy ${r.policies.map((p) => `"${p}"`).join(', ')} allows every read.`,
      },
      autoFixable: false,
    }))
}

// ─── 3.2 Auth Integrity ───────────────────────────────────────────────────────

/**
 * Runs all auth integrity checks for a project and returns findings.
 *
 * Checks:
 *  - jwtSecret present on the project
 *  - users table exists in workspace DB when jwtSecret is set
 *  - OAuth providers have redirectUri configured
 *  - PermissionPolicy USING expressions reference current_user_id (not a stale pattern)
 *  - Tables with a user_id column but no PermissionPolicy (unprotected user data)
 */
export async function checkAuthIntegrity(
  projectId: string,
): Promise<RawFinding[]> {
  const findings: RawFinding[] = []

  const project = await prisma.project
    .findUnique({
      where: { id: projectId },
      select: { jwtSecret: true },
    })
    .catch(() => null)

  // Evidence gate: jwtSecret and the users table are both provisioned lazily
  // (bootstrap seeds the secret; the first signup creates the table). Their
  // absence on a project with no auth usage is a provisioning state, not a
  // failure — a fresh empty project must produce zero auth findings.
  const { getEndUserAuthUsage } = await import('@/lib/services/auth-status')
  const usage = await getEndUserAuthUsage(projectId)

  // 1. jwtSecret missing while auth is demonstrably in use — real users (or a
  //    configured auth surface) exist but no token can be signed or verified.
  if (usage.inUse && !project?.jwtSecret) {
    findings.push({
      type: 'auth_jwt_missing',
      severity: 'critical',
      details: { reason: 'Project has no jwtSecret — end-user auth tokens cannot be signed' },
      autoFixable: false,
    })
  }

  // 2. users table missing although it existed: a policy was installed on it.
  //    Auth being configured is not that evidence. Enabling email auth made
  //    `configuredEvidence` true at once, while the table is created on first
  //    use (sign-up, OAuth, enabling auth, a key into it), so every project that
  //    turned auth on was reported critical, then "fixed", before anyone could
  //    have signed up.
  if (!usage.usersTableExists && usage.usersTableExpected) {
    findings.push({
      type: 'auth_users_table_missing',
      severity: 'critical',
      details: {
        reason: 'Auth is configured for this project but the workspace "users" table does not exist',
      },
      autoFixable: false,
    })
  }

  // 3. OAuth providers missing redirect URI
  const oauthConfigs = await prisma.workspaceOAuthConfig
    .findMany({
      where: { projectId, enabled: true },
      select: { provider: true, redirectUri: true, clientId: true },
    })
    .catch(() => [])

  for (const cfg of oauthConfigs) {
    if (!cfg.redirectUri) {
      findings.push({
        type: 'oauth_redirect_uri_missing',
        severity: 'warning',
        details: {
          provider: cfg.provider,
          reason: `OAuth provider "${cfg.provider}" is configured but has no redirect URI — OAuth flow will fail`,
        },
        autoFixable: false,
      })
    }
  }

  // 4. RLS policies with likely broken USING expressions
  const policies = await prisma.permissionPolicy
    .findMany({
      where: { projectId, enabled: true },
      select: { tableName: true, policyName: true, using: true, operation: true },
    })
    .catch(() => [])

  for (const p of policies) {
    if (!p.using) continue
    // The correct pattern references current_user_id (Backenly's session function)
    // Flag policies that reference raw 'auth.uid()' — a foreign dialect, wrong in this stack
    if (p.using.includes('auth.uid()') && !p.using.includes('current_user_id')) {
      findings.push({
        type: 'rls_expression_invalid',
        severity: 'warning',
        details: {
          tableName: p.tableName,
          policyName: p.policyName,
          using: p.using,
          reason: 'RLS USING expression references auth.uid() which is not available in this stack — use current_user_id()',
        },
        autoFixable: false,
      })
    }
  }

  // 5. Tables with user_id column but no PermissionPolicy (unprotected user data)
  const schema = `workspace_${projectId}`
  const userDataRows = await queryWorkspaceSchema(
    projectId,
    `
    SELECT DISTINCT t.tablename
    FROM pg_tables t
    JOIN information_schema.columns c
      ON c.table_schema = $1
      AND c.table_name  = t.tablename
      AND c.column_name IN ('user_id', 'userId', 'owner_id')
    WHERE t.schemaname = $1
      AND ${notReservedTableSql('t.tablename')}
    `,
    schema,
  ).catch(probeQueryFailed('checkAuthIntegrity'))

  const userDataTables: string[] = (userDataRows?.rows ?? userDataRows ?? []).map(
    (r: any) => r.tablename,
  )

  // Protected is what PostgreSQL enforces, read from its catalog: row-level
  // security on, with at least one permissive policy, the rule the
  // verification reaper and detectMissingRls apply. Backenly's own rule records
  // (permission_policies) are not that. Policies a project writes itself, as
  // customer-managed security does, have no record, so a table they protected
  // was reported unprotected on every pass and never cleared; and a record
  // outlives the policy it describes when that policy is dropped.
  const protectedRows = userDataTables.length
    ? await queryWorkspaceSchema(
        projectId,
        `
        SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1
          AND c.relkind IN ('r', 'p')
          AND c.relrowsecurity
          AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polpermissive)
        `,
        schema,
      ).catch(probeQueryFailed('checkAuthIntegrity'))
    : []
  const protectedTables = new Set<string>(
    ((protectedRows as any)?.rows ?? protectedRows ?? []).map((r: any) => r.relname),
  )

  for (const tableName of userDataTables) {
    if (!protectedTables.has(tableName)) {
      findings.push({
        type: 'unprotected_user_data',
        severity: 'critical',
        details: {
          tableName,
          reason: `Table "${tableName}" stores user data (has a user_id column) but row-level security is off or no policy admits anyone`,
        },
        autoFixable: false,
      })
    }
  }

  return findings
}

// ─── 3.5 API Coverage ────────────────────────────────────────────────────────

/**
 * RETIRED 2026-07-30 — every check here read `ApiDefinition`, a table with no
 * writers left in the codebase.
 *
 * `executeGenerateAPI` stopped writing ApiDefinition rows on 2026-07-21 when the
 * PostgreSQL catalog became the source of truth for exposure (see
 * lib/postgrest/exposure.ts and the note on `detectTablesWithNoApiDefinition`
 * above, which was stubbed for exactly this reason). `prisma.apiDefinition`
 * has no `.create` / `.update` / `.upsert` call anywhere in the repo. What was
 * left was a frozen projection that three separate branches still treated as
 * the truth about a project's REST surface:
 *
 *   • missing_api_crud    — read `operations` on rows nothing can update, so the
 *                           condition was IMMUTABLE. It is classified `auto`
 *                           with GENERATE_API as its repair, and GENERATE_API
 *                           cannot touch ApiDefinition, so every "fix" was a
 *                           guaranteed no-op recorded as a success. On prod this
 *                           re-fired on the same five tables once every 24 hours
 *                           (the reconciler's recurrence window) and reported
 *                           five autonomous fixes each time.
 *   • dead_api_endpoint   — the inverse, from the same frozen rows.
 *   • realtime_gap        — fired when a trigger-bearing table had no
 *                           ApiDefinition row. Since nothing writes those rows,
 *                           that is now EVERY trigger-bearing table on every
 *                           project created after the cutover. Subscribing never
 *                           needed an ApiDefinition (see the LISTEN hub), and
 *                           FIX_REALTIME installs a NOTIFY trigger — it cannot
 *                           create the row this branch demanded either.
 *
 * The mirror-image bug matters just as much: for a project created AFTER the
 * cutover there are no rows at all, so `apiDefByTable` is empty and all three
 * loops iterate nothing. The invariant reported "every table has full CRUD and
 * no dead endpoints" as SATISFIED on every new project regardless of its real
 * API state. Agent-built backends are exactly the projects with zero rows, so
 * the loop was simultaneously loud about fake API problems on legacy projects
 * and blind to real ones on new projects.
 *
 * Anything genuinely re-added here must read the catalog + grants (the runtime's
 * own source of truth), never a projection of them. Legacy ApiDefinition rows
 * are inert once nothing reads them; purging them is a separate one-shot sweep,
 * in the shape of scripts/purge-internal-table-metadata.ts.
 */
export async function detectApiCoverageGaps(
  _projectId: string,
): Promise<RawFinding[]> {
  return []
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

