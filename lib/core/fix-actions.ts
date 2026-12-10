/**
 * FIX ACTIONS — the single answer to "can this finding actually be repaired?"
 *
 * ── Why this is its own module ──────────────────────────────────────────────
 *
 * This mapping used to live inside `auto-fix-engine.ts`, which imports prisma
 * and therefore cannot be imported by a client component. So the Autonomy queue
 * rendered its "Approve & fix" button without ever being able to ask whether a
 * fix existed — and rendered it for EVERY row, including the ones the engine
 * would answer with "Backenly flagged this but has no automatic repair for it
 * yet". A user clicked a button the code already knew would fail.
 *
 * Splitting the mapping out (pure: no prisma, no server-only imports, the same
 * contract as `finding-summaries` and `finding-groups`) means the button and the
 * engine read the SAME function. The UI cannot promise a repair the executor
 * does not have, because both sides compute it from one switch.
 *
 * `auto-fix-engine` re-exports `buildFixAction` / `getManualRemediationHint` so
 * every existing import keeps working — this is a move, not a fork. Do not
 * re-add a copy of the switch anywhere else; a second copy drifts, and the drift
 * is invisible until it reaches a user as a dead button.
 */

import { normalizeFindingType } from './types'
import { triggerPhrase } from './function-trigger-words'
import { sizeWords } from './size-words'
import { missingFrom, missingIntegrationHint } from './function-integration-words'
import { guessedConstraintHint } from './guessed-constraint-words'
import type { AIAction } from '@/lib/ai/minimal-executor'
import { WITHHELD } from '@/lib/mcp/withhold-secrets'
import { unsealParams } from '@/lib/operational-memory/sealed-params'

/**
 * The exact arguments a held action was held with, or null when they cannot be
 * known, in which case nothing may run. A row with a sealed copy replays only
 * from it: when that copy cannot be opened (corrupt, or sealed under another
 * deployment's JWT_SECRET), the display copy is no substitute, since its
 * secret-named values read WITHHELD and replaying them would run something
 * nobody approved. A legacy row, from before the split, has no sealed copy and
 * kept the raw arguments, which still replay; a copy carrying WITHHELD never does.
 */
function heldArguments(details: Record<string, unknown>): Record<string, unknown> | null {
  const sealed = details.executorParamsSealed
  if (sealed !== undefined && sealed !== null) return unsealParams(sealed)
  const raw = (details.executorParams as Record<string, unknown> | undefined) ?? {}
  return JSON.stringify(raw).includes(WITHHELD) ? null : raw
}

// ── Data-plane outage discrimination ─────────────────────────────────────────

/**
 * Is this `contract_surface_broken` finding a DATA-PLANE outage (PostgREST down
 * or wedged) rather than some other probe failure?
 *
 * The distinction decides whether an executable repair exists, so it is made on
 * evidence rather than on the surface name alone:
 *
 *   • `db` is the only surface PostgREST serves. `auth`/`functions` run on the
 *     Express runtime and `storage`/`healthz` on the Next app — both are the
 *     processes executing this code, and a process cannot autonomously restart
 *     itself mid-request without dropping the very request doing the healing.
 *   • Only upstream-failure statuses qualify. A 404 from `/db/x` means no API
 *     definition; a 403 means RLS. Restarting the data plane for either would
 *     be a guess dressed up as a repair.
 *
 * `httpStatus: null` DOES qualify — the probe's fetch threw before any response
 * (connection refused / DNS / socket hangup), which is the most common shape of
 * a genuinely dead PostgREST.
 */
export function isDataPlaneOutage(details: Record<string, unknown> | null | undefined): boolean {
  const d = (details ?? {}) as Record<string, unknown>
  if (d.surface !== 'db') return false

  const status = d.httpStatus
  if (status === null || status === undefined) return true
  const code = Number(status)
  return code === 502 || code === 503 || code === 504
}

// ── Repairs that run outside the change ledger ───────────────────────────────

/**
 * The repair actions that run outside the governed change ledger, and so leave
 * nothing History can restore.
 *
 * `executeAction` records an action as a governed change (lib/changes/ledger.ts:
 * a checkpoint before it, verification after it, a restore point) only when it
 * is in GOVERNED_ACTIONS in lib/ai/minimal-executor.ts. These four are
 * not, and each changes more than the platform could put back:
 *
 *   FIX_API                regenerates a table's API layer
 *   FIX_WORKFLOW           runs the sub-repairs a broken workflow names
 *                          (auth, policies, APIs) as direct calls
 *   ADOPT_EXTERNAL_SCHEMA  rewrites the stored contract and grants to match DDL
 *                          run over a direct connection, and prunes the
 *                          metadata of tables that are gone
 *   REGISTER_SCHEMA        re-registers the workspace schema with PostgREST
 *
 * So no autonomous loop applies one on its own: a person approves it first. The
 * classifier rates every finding these repair `approval` (fix-classifier.ts),
 * the reconciler parks those findings in the Review Queue, and the agentic fix
 * loop skips a candidate naming one. A developer's agent asking for one by name
 * (fix_backend, adopt_external_schema) is not autonomy, and runs as asked.
 */
export const REPAIRS_OUTSIDE_THE_CHANGE_LEDGER: ReadonlySet<string> = new Set([
  'FIX_API',
  'FIX_WORKFLOW',
  'ADOPT_EXTERNAL_SCHEMA',
  'REGISTER_SCHEMA',
])

export function runsOutsideChangeLedger(action: string | null | undefined): boolean {
  return typeof action === 'string' && REPAIRS_OUTSIDE_THE_CHANGE_LEDGER.has(action)
}

// ── Fix action mapping ────────────────────────────────────────────────────────

/**
 * Maps a FindingType + its details to the concrete AIAction(s) that repair it.
 * Returns null only when there is genuinely no executable repair (e.g. the
 * remediation requires user input that we surface elsewhere — Stripe webhook
 * secret modal, OAuth credentials flow, etc.).
 *
 * Goal: every detected finding either flows through an executable action or
 * has a clearly documented manual remediation path. No silent dead ends.
 */
export function buildFixAction(
  type: string,
  rawDetails: Record<string, unknown>,
): Pick<AIAction, 'action' | 'params'> | null {
  const norm = normalizeFindingType(type, rawDetails)
  if (!norm) return null

  // Resolve the target table from explicit details first, then the table
  // recovered from a `${category}_${location}` dynamic type.
  const details: Record<string, unknown> = {
    ...rawDetails,
    tableName: rawDetails.tableName ?? norm.tableName,
  }

  switch (norm.base) {
    // ── RLS / Permissions ───────────────────────────────────────────────────
    case 'missing_rls':
    case 'rls_denies_everything':
    case 'unprotected_user_data':
    case 'rls_expression_invalid':
      // `'auto'` resolves against the live schema at execution time rather than
      // asserting a policy here. The previous hardcoded
      // `own_rows` + `userIdColumn: 'user_id'` was correct only for tables that
      // happened to carry that exact column: on `order_items` (owned through
      // `orders`) it failed with `column "user_id" does not exist`, and on a
      // public catalog it would have locked reads that are meant to be open.
      // Both surfaced to the user as an escalated, un-repaired critical.
      //
      // `details.rlsTemplate` is what the detector already inferred; honouring it
      // keeps the approve modal's description and the executed repair identical.
      // Anything else falls through to inference. See lib/services/rls-ownership.ts.
      //
      // Except when the inference already answered "undecidable". Returning an
      // action here produced a "Fix now" button whose only possible outcome was
      // applyPermissionPolicy refusing — the dead-end button shape this file
      // exists to prevent. getManualRemediationHint carries the real deliverable
      // for this case: the question, with the columns already checked named.
      if (details.rlsBasis === 'undecidable') return null
      return {
        action: 'SET_PERMISSION',
        params: {
          tableName: details.tableName,
          template: (typeof details.rlsTemplate === 'string' && details.rlsTemplate) || 'auto',
          ...(details.userIdColumn ? { userIdColumn: details.userIdColumn } : {}),
        },
      }

    // ── API coverage ────────────────────────────────────────────────────────
    case 'api_drift':
    case 'missing_api_definition':
    case 'missing_api_crud':
    case 'dead_api_endpoint':
      return {
        action: 'FIX_API',
        params: { tableName: details.tableName },
      }

    // ── Schema integrity ────────────────────────────────────────────────────
    case 'missing_fk':
      return {
        action: 'ADD_CONSTRAINT',
        params: {
          tableName: details.tableName,
          columnName: details.columnName,
          referencedTable: details.referencedTable,
          referencedColumn: details.referencedColumn ?? 'id',
        },
      }

    // Every index Backenly builds as a repair is built online (CREATE INDEX
    // CONCURRENTLY): these tables are live, and a plain build blocks their
    // writes for as long as it runs.
    case 'missing_fk_index':
      return {
        action: 'CREATE_INDEX',
        params: {
          tableName: details.tableName,
          // executeCreateIndex reads `columnName` — emitting `columns: [...]`
          // here silently failed every FK-index fix with "Missing parameters".
          columnName: details.columnName,
          online: true,
        },
      }

    // Same repair as missing_fk_index, reached from measured latency instead of
    // schema shape. Both fields are already verified by the probe (the column
    // exists on the table and no index leads with it), but they are re-checked
    // here rather than assumed: this function is the last gate before DDL, and
    // an undefined columnName would reach executeCreateIndex as "Missing
    // parameters" — a failure the user sees as a dead "Fix now" button.
    case 'slow_query_missing_index':
      if (!details.tableName || !details.columnName) return null
      return {
        action: 'CREATE_INDEX',
        params: {
          tableName: details.tableName,
          columnName: details.columnName,
          online: true,
        },
      }

    // Two repairable residues and one that is not. `residueKind` decides, and
    // an unknown kind returns null so the hint speaks instead of a button that
    // has nothing behind it.
    case 'migration_residue': {
      const table = details.tableName ?? details.table
      if (details.residueKind === 'invalid_index') {
        if (!table || !details.indexName) return null
        return {
          action: 'REINDEX_INDEX',
          params: { tableName: table, indexName: details.indexName },
        }
      }
      if (details.residueKind === 'unvalidated_constraint') {
        if (!table || !details.constraintName) return null
        return {
          action: 'VALIDATE_CONSTRAINT',
          params: { tableName: table, constraintName: details.constraintName },
        }
      }
      return null
    }

    // Rebuild a btree that is mostly empty space. Needs the index NAME for the
    // same reason the drop does — a table normally has several.
    case 'index_bloat': {
      const table = details.tableName ?? details.table
      if (!table || !details.indexName) return null
      return {
        action: 'REINDEX_INDEX',
        params: { tableName: table, indexName: details.indexName },
      }
    }

    // The inverse repair: remove an index the database has measurably never
    // used. Gated on `approval` by the classifier, so this only ever builds
    // after a human said yes. `indexName` is the required key — never derived
    // from the table, because two indexes on one table are the normal case and
    // guessing would drop the wrong one.
    case 'unused_index': {
      const table = details.tableName ?? details.table
      if (!table || !details.indexName) return null
      return {
        action: 'DROP_INDEX',
        params: { tableName: table, indexName: details.indexName },
      }
    }

    // Remove a rule Backenly added from a name that the request did not ask
    // for. Approval-gated (fix-classifier.ts), so it only ever runs after a
    // person said yes, as a governed DROP CONSTRAINT that History restores.
    // The constraint is named by the detector, never derived from the column:
    // a declared rule on the same column must not be the one dropped.
    case 'guessed_constraint': {
      const table = details.tableName ?? details.table
      if (!table || typeof details.constraintName !== 'string' || !details.constraintName) return null
      return {
        action: 'DROP_CONSTRAINT',
        params: { tableName: table, constraintName: details.constraintName },
      }
    }

    // A hot table is repairable only when the detector could name a column that
    // actually exists to index. When it could not, returning null here is the
    // honest answer and getManualRemediationHint explains it — emitting
    // CREATE_INDEX with an undefined columnName would fail in the executor with
    // "Missing parameters", which is the dead-end shape this file exists to
    // prevent. Never reconstruct the column from the type suffix: the whole
    // production bug was SQL naming a column the table does not have.
    case 'infra_hot_table': {
      const table = details.tableName ?? details.table
      if (!table || !details.columnName) return null
      return {
        action: 'CREATE_INDEX',
        params: { tableName: table, columnName: details.columnName, online: true },
      }
    }

    // Dead-tuple bloat. Unlike infra_hot_table this needs no column — the whole
    // table is the target — so it is always repairable and never dead-ends.
    case 'infra_table_bloat': {
      const table = details.tableName ?? details.table
      if (!table) return null
      return {
        action: 'VACUUM_TABLE',
        params: { tableName: table },
      }
    }

    case 'missing_rate_limit':
      return {
        action: 'SET_RATE_LIMIT',
        params: { tableName: details.tableName },
      }

    case 'shadow_mutation':
      // Schema was edited outside the AI — re-run API generation to reconcile.
      return {
        action: 'FIX_API',
        params: { tableName: details.tableName },
      }

    // ── PostgREST registration ──────────────────────────────────────────────
    // The detector self-heals this at detection time via its own `fix` closure
    // (lib/autonomy/schema-registration.ts). That closure can FAIL — PostgREST
    // unreachable, the SQL function erroring — and a failed detector fix demotes
    // the finding to `pending_approval`, which puts it in front of the user with
    // an approve button. Without this case that button hit `default: return
    // null` and answered "this issue needs your manual review" for a repair the
    // platform performs automatically everywhere else. The classifier has rated
    // it AUTO since it shipped; this is the executable action that rating always
    // implied. Idempotent and additive — see lib/postgrest/registration.ts.
    case 'schema_not_registered':
      return {
        action: 'REGISTER_SCHEMA',
        params: {},
      }

    // ── Runtime contract — a live probe of an advertised surface failed ─────
    // Only the data-plane outage shape has an executable repair; see
    // `isDataPlaneOutage` for why the other surfaces deliberately do not.
    case 'contract_surface_broken':
      return isDataPlaneOutage(rawDetails)
        ? { action: 'HEAL_DATA_PLANE', params: { surface: 'db' } }
        : null

    // ── Realtime ────────────────────────────────────────────────────────────
    case 'realtime_gap':
      return {
        action: 'FIX_REALTIME',
        params: { tableName: details.tableName },
      }

    // ── Auth ────────────────────────────────────────────────────────────────
    case 'auth_jwt_missing':
    case 'auth_users_table_missing':
    case 'broken_auth':
      return {
        action: 'FIX_AUTH',
        params: { issue: type },
      }

    case 'oauth_config_invalid':
    case 'oauth_redirect_uri_missing':
      return {
        action: 'FIX_AUTH',
        params: { issue: type, provider: details.provider },
      }

    // auth_spike has no repair: a run of failed sign-ins is diagnosed, not
    // fixed. It mapped to FIX_AUTH, which re-checks auth configuration a wave of
    // wrong passwords says nothing about, and that put "Approve & fix" on it.
    // getManualRemediationHint says what to look at.

    // ── Integrations ────────────────────────────────────────────────────────
    case 'integration_key_invalid':
    case 'integration_webhook_failing':
    case 'integration_smtp_unreachable':
    case 'broken_webhook':
      return {
        action: 'FIX_INTEGRATION',
        params: {
          integrationId: details.integration ?? details.integrationId,
          host: details.host,
          port: details.port,
        },
      }

    // ── Workflow ────────────────────────────────────────────────────────────
    case 'workflow_broken':
    case 'verification_failed':
      return {
        action: 'FIX_WORKFLOW',
        params: {
          workflow: details.workflow,
          missingComponents: details.missingComponents ?? [],
          details,
        },
      }

    // ── Deploy ──────────────────────────────────────────────────────────────
    case 'deploy_failure':
      return {
        action: 'FIX_DEPLOY',
        params: { reason: details.reason },
      }

    // ── Orphan / cleanup ────────────────────────────────────────────────────
    case 'orphan_table':
      // The safe, non-destructive repair is to ADOPT the table: register its
      // platform metadata + generate its REST API + protect it with RLS. This
      // never touches the table's data. (Dropping it is the destructive path and
      // stays a manual action in the Database section.)
      return {
        action: 'REGISTER_TABLE',
        params: { tableName: details.tableName },
      }

    // ── Open loop — DDL observed over a direct database connection ──────────
    case 'external_schema_change':
      // Bookkeeping-only reconciliation (register/refresh/prune metadata,
      // re-baseline snapshot, re-sync grants). Never executes DDL — see
      // lib/autonomy/drift-watch.ts.
      return {
        action: 'ADOPT_EXTERNAL_SCHEMA',
        params: {},
      }

    // ── Phase 4 — risk-flagged action queued from AI chat / orchestration ───
    // Unlike every other case, this one carries the exact already-decided
    // AIAction to re-run once approved — there is nothing to infer from type.
    //
    // CRITICAL: inject `confirmed: true`. buildFixAction is only ever reached
    // on a human-approved path (dashboard approve, or resolve-from-chat), and
    // the executor's medium/high-risk gate (executeSingleAction) re-fires on
    // `!params.confirmed`. Without this flag, approving a gated finding would
    // re-trip the gate, fail with APPROVAL_REQUIRED, and spawn a duplicate
    // pending finding on every attempt — i.e. the action could never actually
    // be approved. The approval IS the confirmation.
    case 'ai_action_pending': {
      const executorAction = rawDetails.executorAction as string | undefined
      if (!executorAction) return null
      // A project kept in another region keeps the target and arguments there,
      // and its row only their shape and `keptInRegion`
      // (lib/operational-memory/held-action-targets.ts). Approval reads them
      // back before it gets here; a row still marked was not read back, and
      // replaying the shape, or nothing, would run something nobody approved.
      if (rawDetails.keptInRegion === true) return null
      // The sealed copy carries the exact arguments; the stored executorParams
      // are the DISPLAY copy with secret fields withheld. Without arguments
      // that can be known exactly, nothing runs (heldArguments).
      const executorParams = heldArguments(rawDetails)
      if (!executorParams) return null
      return {
        action: executorAction as AIAction['action'],
        params: { ...executorParams, confirmed: true },
      }
    }

    default:
      return null
  }
}

// ── The statement a finding hands over ──────────────────────────────────────

/**
 * The statement a finding hands its owner to run, when its probe derived one:
 * the queue shows it as code under the hint, and `autonomy findings` gives it
 * to agents as `sql`. Named per type, because `details.sql` is not always a
 * fix: behavioural_regression's is the slow statement itself.
 */
export function suggestedStatementOf(
  type: string,
  details: Record<string, unknown> | null | undefined,
): string | null {
  if (normalizeFindingType(type, details ?? null)?.base !== 'schema_design_defect') return null
  const sql = details?.sql
  return typeof sql === 'string' && sql.trim() ? sql.trim() : null
}

// ── Friendly remediation hints for findings without an executable fix ─────────

/**
 * Returns a human-readable next-step hint for findings that can't be auto-fixed
 * because they require user input or external action. Surfaced in the approve
 * modal so the user knows what to do instead of seeing a generic error.
 */
export function getManualRemediationHint(
  type: string,
  details?: Record<string, unknown> | null,
): string | null {
  // A migration Backenly's architecture review proposed
  // (lib/ai/architecture-evolution.ts): advice that hands over its statement.
  // Applying it is the owner's call, through the coding agent's governed
  // apply_migration, never a repair Backenly runs on its own.
  if (type.startsWith('arch_migration')) {
    const sql = typeof details?.sqlFix === 'string' && details.sqlFix.trim() ? details.sqlFix.trim() : null
    const proposal = 'This is a proposal from Backenly’s architecture review, not a fault, and Backenly does not apply it on its own.'
    return sql
      ? `${proposal} To apply it, ask your coding agent to run it with apply_migration:\n\n${sql}`
      : `${proposal} If you want it, ask your coding agent to plan and apply it.`
  }

  const norm = normalizeFindingType(type, details ?? null)
  switch (norm?.base) {
    case 'orphan_table':
      // Registration is handled by buildFixAction (REGISTER_TABLE), so this hint
      // is only a fallback. It describes the safe path, not dropping.
      return 'This table exists in your database but is not yet managed by the platform. Click Register to generate its REST API and adopt it — your data is untouched. (To remove it instead, drop it from the Database section.)'
    // A table larger than PostgreSQL's cache: advice with two ways forward,
    // neither Backenly's to take on its own. One raised under the retired
    // row-count rule carries no sizes, and is not said to be larger than anything.
    case 'infra_partition': {
      const t = norm.tableName
      const bytes = details?.bytes
      const cache = details?.cacheBytes
      if (typeof bytes !== 'number' || typeof cache !== 'number') {
        return (
          'Raised by a check Backenly has retired, which counted rows rather than size. The next scan ' +
          `withdraws it unless ${t ?? 'the table'} is larger than PostgreSQL's cache. Nothing is broken.`
        )
      }
      return (
        `${t ?? 'This table'} takes ${sizeWords(bytes)}, more than the ${sizeWords(cache)} PostgreSQL expects ` +
        'to have cached on this server, so reads of it cannot all come from memory. Nothing is broken.\n\n' +
        `If old rows in ${t ?? 'the table'} can go after a while, keep the table smaller: ask your coding agent ` +
        'to deploy a scheduled function that deletes rows older than the retention you choose. If every row ' +
        `must stay, ask your coding agent to plan partitioning ${t ?? 'it'} by the column your queries filter ` +
        'on, usually a date. That means creating a partitioned table and moving the rows across, which ' +
        'Backenly does not do on its own.'
      )
    }

    // Only reached when the detector found no indexable column, since
    // buildFixAction handles the repairable case. Names the real numbers so the
    // owner can judge it, and asks for the column instead of guessing one — an
    // index on the wrong column costs write throughput permanently.
    case 'infra_hot_table': {
      const t = (details?.tableName ?? details?.table ?? 'this table') as string
      const scans = details?.seqScans as number | undefined
      const pct = details?.idxHitPct as number | undefined
      const measured = scans !== undefined && pct !== undefined
        ? ` It was read ${scans.toLocaleString()}× with ${pct}% index coverage.`
        : ''
      return `"${t}" is taking heavy sequential scans and Backenly could not find a column it is safe to index automatically.${measured} Add an index on the column your queries on "${t}" filter or sort by: ask your coding agent to add it with apply_migration (CREATE INDEX ON ${t} (<column>)).`
    }

    // No executable repair exists and none is coming: the finding's whole claim
    // is that repairing individual gaps here has stopped working. So the hint
    // hands over the evidence rather than a command, because the next step is a
    // decision about the data model and Backenly cannot make it.
    // No repair exists for a spike: it may be a launch as easily as a runaway.
    // The hint hands over where the traffic went and what to check.
    case 'usage_anomaly': {
      const axis = String(details?.axis ?? '')
      const paths = Array.isArray(details?.topPaths)
        ? (details!.topPaths as Array<{ path?: string }>).map((p) => p?.path).filter(Boolean).slice(0, 3)
        : []
      const where = paths.length
        ? `Start with ${paths.join(', ')}, which carried most of the day's requests.`
        : axis === 'egress_bytes'
          ? 'It did not go through the API, so look at file downloads: a public file shared widely, or a client re-downloading one in a loop.'
          : 'Look at what changed that day: a deploy, a new client, or a job running more often than intended.'
      return (
        `This project's ${axis === 'egress_bytes' ? 'egress' : axis === 'fn_runs' ? 'function runs' : 'new end users'} ` +
        `jumped far past its usual daily level. ${where} If it is expected growth, dismiss this; if it is not, ` +
        'fix the cause before it reaches your plan limit or spend limit (the Usage page shows both).'
      )
    }

    // A table anyone with the publishable key can read in full, holding
    // columns named like credentials or personal data
    // (drift-detector.ts detectSensitiveColumnsAnyoneCanRead). Nothing to
    // repair on Backenly's side: the hint is what to ask for.
    case 'sensitive_columns_exposed': {
      const t = (details?.tableName ?? details?.table ?? 'this table') as string
      const cols = Array.isArray(details?.columnNames)
        ? (details!.columnNames as unknown[]).filter((c): c is string => typeof c === 'string')
        : []
      const which = cols.length ? cols.join(', ') : 'columns named like credentials or personal data'
      return (
        `Anyone with your publishable key, which ships in your frontend, can read every row of "${t}", ` +
        `including ${which}. If those rows should be private, tell your coding agent, for example: set_rls ` +
        `on ${t} so a row is visible only to the signed-in user it belongs to, or so only your server (the ` +
        `service role) reads it. If the table is meant to be public, keep ${which} out of it. Backenly will ` +
        'not change who can read it on its own.'
      )
    }

    case 'architecture_evolution': {
      const ev = (details?.evolution ?? {}) as { summary?: { change?: string; reason?: string } }
      return (
        `${ev.summary?.change ?? 'Backenly prepared a change to how part of your data is stored.'} ` +
        `${ev.summary?.reason ?? ''} Review it in the approval queue on the Autonomy page: approve it there, ` +
        'or dismiss it and Backenly will not raise it again without new evidence.'
      ).replace(/\s+/g, ' ').trim()
    }

    case 'subsystem_repeat_failure': {
      const area = Array.isArray(details?.membership)
        ? (details!.membership as string[]).join(', ')
        : String(details?.membership ?? 'this area')
      const n = Number(details?.confirmedRepairCount ?? 0)
      const gaps = Array.isArray(details?.distinctGapIdentities)
        ? (details!.distinctGapIdentities as string[]).length
        : 0
      return (
        `Backenly applied ${n || 'several'} verified repairs across ${area}` +
        `${gaps ? `, spanning ${gaps} different problems` : ''}, and this area is still failing. ` +
        'Each repair worked on its own, so the pattern points at how the area is modelled rather ' +
        'than at any one gap. Review the evidence on this finding and decide whether to restructure ' +
        'it. Dismiss this if the repeated repairs are expected here — Backenly will stop raising it.'
      )
    }

    // Only the prepared-transaction kind reaches here — the other two have real
    // repairs. It hands over the exact commands and refuses to pick between
    // them, because the choice discards or applies work Backenly cannot see.
    case 'migration_residue': {
      if (details?.residueKind === 'invalid_index') {
        return (
          `"${details?.indexName}" on "${details?.tableName}" never finished building. ` +
          `Approve the rebuild above, or drop it: DROP INDEX CONCURRENTLY "${details?.indexName}";`
        )
      }
      if (details?.residueKind === 'unvalidated_constraint') {
        return (
          `"${details?.constraintName}" on "${details?.tableName}" was added NOT VALID and the ` +
          `VALIDATE step never ran. Approve it above, or run: ALTER TABLE "${details?.tableName}" ` +
          `VALIDATE CONSTRAINT "${details?.constraintName}";`
        )
      }
      const gid = details?.gid ?? 'the transaction'
      return (
        `A prepared transaction ("${gid}") has been hanging for ${details?.ageMinutes ?? 'some'} ` +
        `minutes, holding locks and blocking vacuum across the whole database. Find out what it ` +
        `was doing — SELECT * FROM pg_prepared_xacts; — then either COMMIT PREPARED '${gid}'; to ` +
        `apply that work or ROLLBACK PREPARED '${gid}'; to discard it. Backenly will not choose ` +
        `for you: one applies changes you may not want and the other throws away changes you may.`
      )
    }

    // The hint is the investigation, not a repair — there is no repair that
    // follows from a deviation alone. What it can do is hand over the specific
    // numbers and the specific changes, which is what the developer was about
    // to go and look up.
    // The refusals are evidence; the rule is the likely cause, not a proven one
    // (a conflict can also be a reference to a row that does not exist).
    case 'unrequested_unique_refusing_writes': {
      const t = typeof details?.tableName === 'string' ? details.tableName : 'This table'
      const col = typeof details?.columnName === 'string' ? details.columnName : 'a column'
      const refused = Number(details?.refused ?? 0)
      const writes = Number(details?.writes ?? 0)
      const hours = Number(details?.windowHours ?? 24)
      const others = Array.isArray(details?.otherRules) && details.otherRules.length > 0
        ? ` ${t} has other rules against repeated values too (${(details.otherRules as string[]).join('; ')}), so some refusals may be theirs.`
        : ''
      const drop = typeof details?.drop === 'string' ? `\n\n  ${details.drop}` : ''
      return (
        `${t} refused ${refused} of its ${writes} writes in the last ${hours} hours with a conflict. ` +
        `${t}.${col} is kept unique by a rule that nothing recorded for ${t} asked for.${others}` +
        `\n\nIf the same ${col} can appear on more than one row, ask your coding agent to remove the ` +
        `rule with apply_migration:${drop}\n\nIf it should stay unique, dismiss this: the refusals are ` +
        `the rule working.`
      )
    }

    // What the rule does, why Backenly says nobody asked for it, and who removes it.
    case 'guessed_constraint':
      return guessedConstraintHint(details)

    case 'behavioural_regression': {
      const measure = String(details?.measure ?? 'this measure').replace(/_/g, ' ')
      const ratio = details?.ratio ? `${details.ratio}x` : 'well above'
      const changes = Array.isArray(details?.changesBefore)
        ? (details!.changesBefore as Array<{ summary: string; minutesBefore: number }>)
        : []
      const list = changes.length > 0
        ? `\n\nWhat landed beforehand:\n${changes
            .map(c => `  · ${c.minutesBefore} min before — ${c.summary}`)
            .join('\n')}`
        : '\n\nNothing Backenly records changed on this backend beforehand, so look at your own ' +
          'application code and traffic for the same window.'
      const sql = typeof details?.sql === 'string' ? `\n\nThe statement:\n  ${details.sql}` : ''
      return (
        `${measure} is ${ratio} this backend's own normal, measured across ` +
        `${details?.observedHours ?? 'several'} hours of history.${sql}${list}` +
        `\n\nBackenly is not claiming any of these caused it.`
      )
    }

    // The hint IS the deliverable, same as schema_design_defect: the probe has
    // already derived the exact statement, so printing it beats describing it.
    case 'intent_drift': {
      const t = (details?.tableName ?? 'this table') as string
      const col = (details?.columnName ?? 'the column') as string
      const migration = typeof details?.migration === 'string' ? `

${details.migration}` : ''
      return (
        `"${t}"."${col}" was asked for as ${details?.requested ?? 'one type'} and the database ` +
        `has ${details?.actual ?? 'another'}. If the request is still what you want, run:${migration}` +
        `

If the column is deliberately different now, tell your coding agent to rebuild it ` +
        `through Backenly so the recorded intent matches what you actually have.`
      )
    }

    // The function's code is its owner's: the hint is what the run log shows
    // and what to ask for.
    case 'function_failing': {
      const name = typeof details?.functionName === 'string' ? details.functionName : 'This function'
      // Found in its code before any run (lib/autonomy/function-failures.ts).
      if (details?.reason === 'reads_withheld_variable') {
        const variable = typeof details?.variable === 'string' ? details.variable : 'JWT_SECRET'
        const instead =
          variable === 'JWT_SECRET'
            ? `To sign a user in once the function has proved who they are, it calls createSession(userId) from ` +
              `'@backenly/functions', which returns the session Backenly signs. To check a caller's session, it ` +
              `calls verifyToken(token) from the same module.`
            : `To admit only the project's admin key, it calls isAdminRequest(request) from '@backenly/functions', ` +
              `which checks the key without the function holding it.`
        return (
          `${name} ${triggerPhrase(details?.trigger, details?.tableName)}, and its code reads ` +
          `process.env.${variable}, which Backenly no longer gives function code, so every call to it fails.` +
          `\n\n${instead}` +
          `\n\nAsk your coding agent to change ${name} that way and deploy it again. This clears once its code ` +
          `no longer reads ${variable}.`
        )
      }
      const failures = Number(details?.failures ?? 0)
      const runs = Number(details?.runs ?? 0)
      const hours = Number(details?.windowHours ?? 24)
      const error = typeof details?.lastError === 'string' ? `\n\nThe last failure: ${details.lastError}` : ''
      return (
        `${name} ${triggerPhrase(details?.trigger, details?.tableName)}, and it failed ${failures} of its ` +
        `${runs} runs in the last ${hours} hours, the latest one included.${error}` +
        `\n\nAsk your coding agent to fix ${name} and deploy it again. Its runs are on the Functions ` +
        `page, and this clears once a run succeeds.`
      )
    }

    // The key is the owner's and the code is whoever wrote it: the hint says
    // which calls have nothing behind them and both ways out.
    case 'function_integration_missing': {
      const name = typeof details?.functionName === 'string' ? details.functionName : 'This function'
      return missingIntegrationHint(name, triggerPhrase(details?.trigger, details?.tableName), missingFrom(details?.missing))
    }

    // No repair exists and none should. Terminating a backend rolls back
    // whatever that session was doing, which Backenly cannot see and did not
    // start. The hint gives the owner the exact query to find it themselves.
    case 'idle_in_transaction': {
      const n = (details?.sessions as number | undefined) ?? 1
      const secs = (details?.maxIdleSeconds as number | undefined) ?? 0
      const mins = Math.max(1, Math.round(secs / 60))
      return (
        `${n} of your direct database connection${n === 1 ? '' : 's'} ${n === 1 ? 'has' : 'have'} ` +
        `been inside an open transaction for ${mins} minute${mins === 1 ? '' : 's'}. Commit or close ` +
        `it — usually a psql window, a notebook, or a migration tool that ran BEGIN and stopped. ` +
        `To find it: SELECT pid, usename, state_change, query FROM pg_stat_activity WHERE state = ` +
        `'idle in transaction'; then COMMIT in that session, or pg_terminate_backend(pid) if you ` +
        `are certain its work can be discarded. Backenly will not terminate it for you — it cannot ` +
        `see what would be rolled back.`
      )
    }

    // Reached when the ownership inference answered "undecidable". The hint IS
    // the deliverable: there is no repair to run, only a question to answer, and
    // the probe already recorded exactly which columns it checked. Repeating
    // that back is what makes the request answerable instead of accusatory.
    case 'missing_rls':
    case 'unprotected_user_data':
    case 'rls_expression_invalid':
    case 'rls_denies_everything': {
      if (details?.rlsBasis !== 'undecidable') return null
      const t = (details?.tableName ?? details?.table ?? 'this table') as string
      // An always-true write policy on a table with no owner column
      // (drift-detector.ts detectOverPermissiveRls). RLS is on; the question is
      // who may change rows, which only the owner can answer.
      if (details?.openWrites === true) {
        const policy = typeof details?.policyName === 'string' ? `"${details.policyName}"` : 'A policy'
        const cmd = typeof details?.policyCommand === 'string' ? details.policyCommand : 'change'
        return (
          `${policy} lets anyone it covers ${cmd} any row of "${t}": its condition is always true. ` +
          `No column on "${t}" says whose a row is, so Backenly will not choose who may. Tell your coding ` +
          `agent who should, for example: set_rls on ${t} so only your server (the service role) changes ` +
          `rows, or so a row can be changed when <column> equals the signed-in user. If anyone should, dismiss this.`
        )
      }
      const rationale = typeof details?.rlsRationale === 'string' ? ` ${details.rlsRationale}` : ''
      return (
        `Backenly will not enable row-level security on "${t}" until it knows who owns a row, ` +
        `because a policy that matches nothing makes the table read empty for every user.${rationale} ` +
        `Tell it the rule and it will install and verify the policy — in your coding agent, ` +
        `something like: set_rls on ${t} so a row is visible when <column> equals the signed-in ` +
        `user, or when it belongs to a <parent table> row that does.`
      )
    }

    // Only reached when the finding arrived without the index name — an older
    // row, or a hand-written one. buildFixAction refuses to derive it from the
    // table, because two indexes on one table is the normal case and guessing
    // would drop the wrong one; a wrong DROP INDEX is a rebuild on a table that
    // may be very large. Ask for the name instead.
    case 'unused_index': {
      const t = (details?.tableName ?? details?.table ?? 'this table') as string
      const idx = details?.indexName as string | undefined
      const days = details?.observedDays as number | undefined
      const window = days ? ` across ${days} days of observation` : ''
      return idx
        ? `PostgreSQL never used "${idx}" on "${t}"${window}, so it is being maintained on every write for nothing. Approve the drop above, or run it yourself: DROP INDEX CONCURRENTLY "${idx}";`
        : `An index on "${t}" has gone unused${window}, but this finding does not name which one — Backenly will not guess, because dropping the wrong index means rebuilding it. Check pg_stat_user_indexes for "${t}" and drop the one with no scans.`
    }

    // Already contained by the runtime — every one of these requests was refused
    // before it reached the database, so this hint describes cleanup, not an
    // emergency. It still has to be explicit about rotation: refusing the browser
    // calls stops Backenly serving the data, but the key itself is sitting in a
    // shipped bundle where anyone can read it, and it will keep working from any
    // non-browser client until it is revoked.
    case 'service_role_key_exposed': {
      const name = (details?.keyName as string | undefined) ?? 'this key'
      const origins = Array.isArray(details?.origins) ? (details!.origins as string[]) : []
      const where = origins.length > 0 ? ` It was called from ${origins.slice(0, 3).join(', ')}.` : ''
      return (
        `"${name}" is a service-role key and it is being called from a browser.${where} ` +
        `Backenly refused those requests, so no rows were served — but the key is readable by ` +
        `anyone who views your site's source, and it still works from curl or any server. ` +
        `Three steps: swap the browser code to a client key (Project → API keys), move this key ` +
        `to a server route or a Backenly function, then revoke and reissue it.`
      )
    }

    // A run of failed sign-ins (workspace-observer.ts detectAuthSpike). Nothing
    // to repair; the hint says what tells the two usual causes apart.
    case 'auth_spike': {
      const failed = Number(details?.failedSignIns ?? details?.errorCount) || 0
      const ok = Number(details?.successfulSignIns) || 0
      const counts = failed > 0 ? `${failed} password sign-ins failed and ${ok} succeeded in the last 10 minutes. ` : ''
      return (
        `${counts}Backenly already refuses an address or an account after repeated failures, so no ` +
        'setting needs changing. If one of your clients keeps sending a password that has since ' +
        'changed, fix that client. If your users do not sign in at this rate, someone is trying ' +
        'passwords; magic-link sign-in (Auth settings) leaves no password to guess. Dismiss this once you know which.'
      )
    }

    // The hint IS the deliverable for this family: the probe already measured
    // the defect against live statistics and derived the migration, so the only
    // thing left to hand over is the SQL itself. Printing it beats describing it.
    // Only reached when the probe raised a finding without a verified column,
    // which its own filters should prevent. Kept because a notify_only path with
    // no hint is the dead end this function exists to close, and "should not
    // happen" is not a reason to render an empty row.
    case 'slow_query_missing_index': {
      const t = (details?.tableName as string | undefined) ?? 'a table'
      const ms = details?.avgMs as number | undefined
      const timing = typeof ms === 'number' ? ` averaging ${ms}ms` : ''
      return (
        `Queries against "${t}"${timing} are scanning rather than using an index, and Backenly ` +
        `could not confirm which column to index safely. Add an index on the column your ` +
        `queries filter by: ask your coding agent to add it with apply_migration ` +
        `(CREATE INDEX ON ${t} (<column>)).`
      )
    }

    case 'schema_design_defect': {
      const sql = suggestedStatementOf(type, details)
      const problem = details?.reason as string | undefined
      // Must never answer null. A notify_only finding with no hint is the exact
      // dead end this function exists to prevent ("No fix action mapped for
      // finding type"), and the probe is not the only caller — the conformance
      // guards ask for a hint with no details at all.
      if (!sql && !problem) {
        return (
          'Backenly compared this column against your live data and found the declaration ' +
          'does not match it. Open the finding for the measurement and the exact migration ' +
          'to run. These change an existing column, so apply them during a quiet window.'
        )
      }
      if (!sql) return problem!
      return (
        `${problem ? problem + ' ' : ''}Backenly does not make this change on its own. When you are ` +
        `ready, ask your coding agent to run this with apply_migration:\n\n${sql}`
      )
    }

    case 'missing_archival_job': {
      const t = (details?.tableName ?? details?.table ?? 'this table') as string
      return `${t} will keep growing without bound. If its old rows can go after a while, ask your coding agent to deploy a scheduled function that deletes ${t}'s rows older than the retention you choose (90 days, say).`
    }
    case 'missing_token_cleanup_cron': {
      const t = (details?.tableName ?? details?.table ?? 'the token table') as string
      return `Expired tokens are accumulating in ${t}. Ask your coding agent to deploy a scheduled function that deletes the expired rows from ${t} once a day.`
    }

    // Informational by design: an integration you connected has no code path
    // using it yet. There is nothing to repair — the finding exists so a
    // half-finished setup does not sit forgotten.
    case 'integration_connected_unused':
      return 'This integration is connected but nothing calls it yet. Use it from a function (ctx.integrations), or disconnect it in Integrations if it was set up by mistake.'

    // The one fault that is invisible to every other instrument, so the hint has
    // to carry the whole explanation. A policy written against the legacy app.*
    // GUCs evaluates against an identity PostgREST never sets: it matches no
    // rows, the API answers 200 with an empty array, and nothing errors or logs.
    // Monitoring sees healthy traffic while the customer sees their data gone.
    //
    // Deliberately NOT auto-fixed: rewriting a live RLS policy is a security
    // mutation on the exact code path that decides who can read what, and
    // getting it wrong the other way exposes rows. It states the repair
    // precisely instead, so the user (or their coding agent) can apply it.
    case 'runtime_engine_mismatch':
      return 'One or more RLS policies on this project read the legacy app.* session variables, which the current data plane never sets — so those policies match no rows and the API returns an empty list instead of an error. Nothing looks broken from the outside, which is why this is flagged rather than waited on. Ask your coding agent to rewrite the affected policies to the claim form (current_setting(\'request.jwt.claims\', true)::json ->> \'sub\'). Backenly does not rewrite live policies on its own.'

    // A gated action re-runs from the exact AIAction recorded in its details.
    // Without that payload there is nothing to re-run, and inventing one from
    // the type would execute something the user never approved.
    case 'ai_action_pending':
      // Recorded, but in the project's region, which this view could not read.
      if (details?.keptInRegion === true) {
        return 'This change’s target and arguments are kept in your project’s region, which could not be read just now. It stays queued: reload to review and approve it once the region answers.'
      }
      // Recorded, but its exact arguments cannot be opened: nothing ran, and
      // the withheld display copy is never replayed in their place.
      if (details?.executorAction && !heldArguments(details)) {
        return 'The exact arguments of this held change could not be opened, so nothing was run: the copy shown here has its secret values withheld and is never replayed in their place. Dismiss it and ask your agent to make the change again; it will be held again for your approval.'
      }
      return 'The details of this queued change were not recorded, so it cannot be replayed automatically. Dismiss it and ask your coding agent to make the change again; it will be held again with a full record.'

    // Surface probes that are NOT a data-plane outage. Named per surface,
    // because "check your dashboard" is useless for a fault whose cause is in
    // the serving chain rather than in the user's backend. The data-plane shape
    // never reaches here — it maps to HEAL_DATA_PLANE above.
    case 'contract_surface_broken': {
      const surface = (details ?? {})['surface']
      switch (surface) {
        case 'auth':
          return 'The live signup → signin round-trip is failing. Open Auth & Users and confirm a provider is enabled and the JWT secret is set. This is a runtime fault, not a schema one — Backenly does not change auth configuration on its own.'
        case 'storage':
          return 'The storage endpoints are not answering. Backenly has detected this and is monitoring it; storage is served by the platform, so there is nothing to change in your project. It will clear automatically once the surface recovers.'
        case 'functions':
          return 'The functions dispatcher did not answer as expected. Open Functions and re-deploy the most recently changed function — a failed deploy is the usual cause.'
        default:
          return 'A live probe of this API surface failed. Backenly re-checks every reconcile pass and will clear this automatically the moment the surface answers correctly again.'
      }
    }

    default:
      // Unrecognized type with no executable fix — give a generic, non-dev
      // friendly next step instead of a silent dead end.
      if (!norm) {
        return 'Backenly flagged this but has no automatic repair for it yet. Open the relevant section of your dashboard, or ask your coding agent to look into it.'
      }
      return null
  }
}

// ── The predicate the UI reads ────────────────────────────────────────────────

/**
 * Does this finding have a repair the executor can actually run?
 *
 * The ONE question the Autonomy queue must ask before rendering a fix button.
 * Pure and side-effect free, so the client can call it per row on every render.
 *
 * Deliberately derived from `buildFixAction` rather than from a parallel list of
 * types: a list would be a second copy of the switch, and the whole reason this
 * module exists is that a second copy is how the button and the engine came to
 * disagree in the first place.
 */
export function hasExecutableFix(
  type: string,
  details: Record<string, unknown> | null | undefined,
): boolean {
  return buildFixAction(type, (details ?? {}) as Record<string, unknown>) !== null
}
