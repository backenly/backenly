/**
 * FIX CLASSIFIER
 * ==============
 * Pillar 4.1 — Decides what to do with each HealthFinding.
 *
 * Three possible outcomes:
 *   auto        — system applies the fix immediately; purely additive, no data risk
 *   approval    — fix is risky; shown in dashboard for one-click human confirmation
 *   notify_only — no automated remediation exists; alert the developer
 *
 * Rules:
 *  - A fix is AUTO only when: it adds protection/data/indexes and cannot delete or corrupt.
 *  - A fix is APPROVAL when: it touches auth, removes endpoints, changes external
 *    services, or runs outside the change ledger (nothing could restore it).
 *  - Everything else is NOTIFY_ONLY.
 */

import { normalizeFindingType } from './types'
import { isDataPlaneOutage } from './fix-actions'
import type { FindingType } from './types'

export type FixDecision = 'auto' | 'approval' | 'notify_only'

/**
 * Every finding type whose repair is "install an RLS policy", and which
 * therefore depends on ownership being derivable from the schema.
 *
 * `rls_denies_everything` belongs here despite being an OUTAGE rather than an
 * exposure: its repair is the same SET_PERMISSION with an inferred template, so
 * it fails in the same way on the same tables.
 */
const RLS_FAMILY: ReadonlySet<string> = new Set([
  'missing_rls',
  'unprotected_user_data',
  'rls_expression_invalid',
  'rls_denies_everything',
])

export interface FixClassification {
  decision: FixDecision
  reason: string
  suggestedAction?: string
  riskNote?: string
}

// ── Purely additive — safe to apply without asking ───────────────────────────

const AUTO_SAFE = new Set<FindingType>([
  'missing_rls',            // Adding RLS protection is always safe
  'rls_denies_everything',  // Installing a policy on a default-deny table RESTORES service
  // 'missing_fk' was here until 2026-08-09, described as "safe when data is
  // consistent". Two things were wrong with that.
  //
  // First, a foreign key is not additive. It permanently changes which writes
  // the database accepts: from that moment an INSERT naming a parent that does
  // not exist is rejected. Application code that relied on writing the child
  // first starts failing, and nothing in the schema says why.
  //
  // Second and worse, the repair also chooses a cascade rule, and
  // getCascadeRule's default branch is ON DELETE CASCADE. So the autonomous fix
  // was inferring, from a column name, that deleting one row should silently
  // delete every row referencing it. That is a destructive semantic change made
  // without asking, on the strength of a naming convention.
  //
  // It is still one click, and the approval now names the target table and the
  // exact ON DELETE rule, so the owner approves the behaviour rather than the
  // word "constraint".
  'missing_fk_index',       // Adding an index — performance only, no data change
  // Same repair, sourced from measured latency instead of a missing FK. The
  // column is parsed from pg_stat_statements and then verified to exist and to
  // be unindexed before the finding is ever raised, so by the time it reaches
  // here it is the same additive CREATE INDEX.
  'slow_query_missing_index',
  // 'infra_hot_table' was here as "the same shape". The statement is the same;
  // the evidence is not. A hot table is one scanned often, which does not show
  // that its queries are slow, and no sensor stands behind the claim, so it
  // reached the loop over the legacy bridge with no size bound: an index of any
  // size, built on Backenly's own authority. It is approved now (NEEDS_APPROVAL);
  // a query measured as slow is still indexed on its own, bounded and judged
  // (slow_query_missing_index, lib/authority/action-classes.ts).
  // Plain VACUUM (ANALYZE) on one table. Changes no row and no schema, holds no
  // exclusive lock, and is idempotent — the safest mutation in the catalogue.
  // Never VACUUM FULL; see executeVacuumTable for why that distinction is the
  // whole reason this can be automatic.
  'infra_table_bloat',
  // REINDEX INDEX CONCURRENTLY. Same class as the VACUUM above: it changes no
  // row, no schema and no semantics, holds no exclusive lock, and the rebuilt
  // index is indistinguishable from the old one except for the empty space it
  // no longer carries. The evidence is a real pgstatindex() density reading,
  // not an estimate, and the finding closes on the next tick because the size
  // change invalidates the measurement.
  'index_bloat',
  'missing_rate_limit',     // Applying rate limit — additive protection
  'unprotected_user_data',  // Applying RLS to protect user rows
  'rls_expression_invalid', // Replacing a broken RLS expression with a correct one
  'realtime_gap',           // Installing a missing NOTIFY trigger
  // Self-healing default (2026-07-18): the fix below is additive and
  // snapshot-protected — the loop heals without asking.
  'orphan_table',           // ADOPT path only (REGISTER_TABLE): metadata + API around existing data — never drops
])

// ── Requires human confirmation before executing ─────────────────────────────

// The 1% that always gates on a human — auth, external credentials, anything
// destructive/irreversible, and any repair nothing could restore. This is the
// safety floor, not a dial.
const NEEDS_APPROVAL = new Set<FindingType>([
  // Repairs that run outside the governed change ledger: FIX_API, FIX_WORKFLOW,
  // ADOPT_EXTERNAL_SCHEMA and REGISTER_SCHEMA (REPAIRS_OUTSIDE_THE_CHANGE_LEDGER
  // in fix-actions.ts). Each was rated AUTO for being additive, and additive is
  // not the same as restorable: History cannot roll any of them back, so a
  // person approves each one. tests/core/repairs-outside-the-ledger.test.ts
  // fails if any finding type whose repair is one of the four is rated AUTO.
  'api_drift',              // FIX_API
  'missing_api_definition', // FIX_API
  'missing_api_crud',       // FIX_API
  'shadow_mutation',        // FIX_API, re-syncing the API layer to the observed schema
  'workflow_broken',        // FIX_WORKFLOW
  'verification_failed',    // FIX_WORKFLOW
  'external_schema_change', // ADOPT_EXTERNAL_SCHEMA
  'schema_not_registered',  // REGISTER_SCHEMA

  // Rewrites what writes and deletes the database will accept, with a cascade
  // rule inferred from a column name. See the note in AUTO_SAFE above.
  'missing_fk',
  // An index on the column a hot table's reads filter on. See AUTO_SAFE above.
  'infra_hot_table',
  'broken_webhook',               // Needs action in an external dashboard (e.g. Stripe)
  'broken_auth',                  // Auth changes risk locking all end-users out
  'integration_key_invalid',      // Replacing credentials needs explicit confirmation
  'integration_webhook_failing',  // External service — user must validate endpoint
  'integration_smtp_unreachable', // SMTP config change — user must supply working creds
  'oauth_config_invalid',         // OAuth reconfig can break existing sessions
  'oauth_redirect_uri_missing',   // Redirect URI change requires IdP confirmation
  'dead_api_endpoint',            // Removing an endpoint may break existing clients
  'deploy_failure',               // Deployment decisions belong to the project owner
  // Auth mutations are never auto-executed — safety contract
  'auth_jwt_missing',             // Restoring a JWT secret changes auth for all end-users
  'auth_users_table_missing',     // Creating the users table bootstraps the auth subsystem
  // Dropping an index is the one performance repair where being wrong costs
  // real money. "PostgreSQL never used it in 14 days" is strong evidence and
  // still not proof: only the application's author knows about the job that
  // runs quarterly. The drop is reversible (the pre-fix snapshot carries the
  // full definition) but a rebuild on a large table is slow, and every query
  // that needed the index is degraded for the whole rebuild. So Backenly
  // states the measurement and the owner decides — exactly the line between
  // "add an obviously missing index" and "decide an index is not needed".
  'unused_index',
  // A rule Backenly added from a name, which the request did not ask for. Its
  // removal is a governed DROP CONSTRAINT that History restores, and still a
  // person's call: an app may rely on the rule by now.
  'guessed_constraint',
])

// ── Public API ────────────────────────────────────────────────────────────────

export function classifyFix(
  rawType: string,
  details?: Record<string, unknown> | null,
): FixClassification {
  // Normalize dynamic `${category}_${location}` types (e.g. missing_rls_users,
  // schema_drift, n_plus_one_risk_orders) to a canonical base before classifying.
  const norm = normalizeFindingType(rawType, details)
  const type = (norm?.base ?? rawType) as FindingType

  // ── Runtime contract: decided on evidence, not on the type alone ───────────
  //
  // The same finding type covers a repairable fault and an unrepairable one, so
  // this is the one family the type cannot classify by itself. Only the
  // data-plane shape (PostgREST down or wedged) has an executable repair.
  //
  // AUTO is deliberate for that shape. The data plane being down means every
  // /db/* request for the project is ALREADY failing, and the repair
  // (lib/postgrest/supervisor.ts) re-verifies the outage against an independent
  // platform probe before it touches anything, no-ops when PostgREST answers,
  // and is single-flighted platform-wide. Waiting for a human here is what left
  // a critical sitting in a queue while the customer's backend served 502s.
  if (type === 'contract_surface_broken') {
    if (isDataPlaneOutage(details)) {
      return {
        decision: 'auto',
        reason:
          'The REST data plane is not answering. Backenly re-verifies the outage and restarts ' +
          'the data plane itself — the backend is already down, so the repair can only improve it.',
        suggestedAction: 'HEAL_DATA_PLANE',
      }
    }
    return {
      decision: 'notify_only',
      reason:
        'This surface is served by the platform runtime, not by your project\'s schema — ' +
        'Backenly is monitoring it and will clear the finding automatically when it recovers.',
    }
  }

  // ── RLS with no derivable owner: decided on evidence, not on the type ──────
  //
  // The ownership inference (lib/services/rls-ownership.ts) can honestly answer
  // "I cannot tell who owns a row in this table", and when it does, the detector
  // records `rlsBasis: 'undecidable'` and marks the finding not auto-fixable.
  // Nothing read that. `classifyFix` rated every RLS type `auto`, so the
  // reconciler planned WOULD_AUTO_APPLY, called SET_PERMISSION with template
  // 'auto', and applyPermissionPolicy refused — correctly, because enabling RLS
  // with no derivable policy turns a data exposure into an outage where the
  // table reads empty.
  //
  // The outcome was safe and the presentation was wrong: the user saw a fix that
  // had been attempted and failed, re-attempted on a four-step backoff ladder
  // over four days, rather than a clear "tell me the rule and I will enforce it"
  // on the first tick. The refusal is the product's best behaviour; it was being
  // reported as its worst.
  //
  // notify_only rather than approval, for the same reason as
  // service_role_key_exposed: an approval queue implies a repair is waiting
  // behind a yes, and here there is not one. What is missing is the rule itself,
  // which only the owner can state.
  //
  // Keyed on the EXPLICIT basis, never on a missing template. A legacy row with
  // no rlsBasis is decidable far more often than not, and routing those to
  // notify_only would stop the loop healing real exposures.
  if (RLS_FAMILY.has(type) && details?.rlsBasis === 'undecidable') {
    return {
      decision: 'notify_only',
      reason:
        'Backenly could not work out who owns a row in this table, and it will not guess. ' +
        'Enabling row-level security without a correct policy makes the table read empty for ' +
        'everyone, which replaces a data leak with an outage. Say what the rule is and Backenly ' +
        'will enforce it.',
      riskNote:
        'The table is readable by any API client until a policy exists, so this is worth stating ' +
        'a rule for rather than leaving.',
    }
  }

  // ── Hot table: also decided on evidence, for the same reason ───────────────
  //
  // The repair is CREATE_INDEX, which needs a column. The detector only supplies
  // one when it verified the column exists on the table and is not already the
  // leading column of an index; when it cannot, there is genuinely nothing to
  // apply. Rating that `auto` anyway is what produced the reported bug: the
  // dashboard drew an enabled "Fix now" button under copy promising Backenly
  // "can fix them itself", and every click returned a failure.
  //
  // Guessing a column instead is not an option — an index on the wrong column
  // costs write throughput for as long as it exists.
  // Slow queries: decided on evidence for exactly the reason above. The probe
  // only raises this with a column it verified against the catalog, so in
  // practice the column is always there — but the rating must depend on the
  // EVIDENCE rather than on the type, or a finding that arrived without one
  // (an older row, a hand-written entry) would be rated auto, reach
  // buildFixAction with nothing to build, and become a "Fix now" button that
  // fails on every click. That is a bug this repo has already shipped once.
  if (type === 'slow_query_missing_index' && !details?.columnName) {
    return {
      decision: 'notify_only',
      reason:
        'These queries are scanning instead of using an index, but Backenly could not confirm ' +
        'which column to index safely. Naming the wrong one would slow every write to the table.',
    }
  }

  if (type === 'infra_partition') {
    return {
      decision: 'notify_only',
      reason:
        'This table is larger than the memory PostgreSQL expects to cache data in. Nothing is broken: the ' +
        'next step is deciding how long its rows are kept, or whether to partition it.',
    }
  }

  if (type === 'infra_hot_table' && !details?.columnName) {
    return {
      decision: 'notify_only',
      reason:
        'This table is taking heavy sequential scans, but Backenly could not identify a column ' +
        'it is safe to index on its own. Pick the column your queries filter or sort by.',
    }
  }

  // ── Failed sign-ins ────────────────────────────────────────────────────────
  //
  // notify_only: there is nothing in the backend to repair. The sign-in limits
  // (lib/security/end-user-signin-limit.ts) already refuse repeated failures
  // from one address and against one account; what is left is for the owner to
  // judge, a client sending stale credentials or someone trying passwords. It
  // was rated approval and mapped to FIX_AUTH, which re-checks auth
  // configuration that a run of wrong passwords says nothing about: an
  // "Approve & fix" that could change nothing (production QA, 2026-11-16).
  if (type === 'auth_spike') {
    return {
      decision: 'notify_only',
      reason:
        'Most password sign-ins are failing. Backenly already refuses repeated failures from one ' +
        'address and against one account, and there is nothing in the backend to change.',
    }
  }

  // ── Service-role key reaching a browser ────────────────────────────────────
  //
  // notify_only, and deliberately not approval: an approval queue implies there
  // is a repair waiting behind a yes, and here there is not. Revoking the key
  // would stop a breach the runtime is ALREADY refusing and break whatever
  // server code legitimately uses it — trading a blocked attack for a certain
  // outage. The actual fix is in the owner's frontend bundle, which Backenly
  // does not own and must not pretend it can edit.
  //
  // Critical severity with no auto-fix is the honest shape for this one: the
  // platform has already contained it, and the owner still has to act.
  if (type === 'service_role_key_exposed') {
    return {
      decision: 'notify_only',
      reason:
        'Backenly is already refusing these requests, so no data is being served. The remaining ' +
        'fix is in your own code — move the service-role key to a server route, switch the ' +
        'browser to a client key, then revoke and reissue the exposed one.',
      riskNote:
        'Revoking this key automatically would break any server code legitimately using it, so ' +
        'Backenly will not do it without you.',
    }
  }

  // ── Sensitive columns anyone can read ──────────────────────────────────────
  //
  // notify_only: who may read a table is the owner's decision. Narrowing the
  // read policy would break an app that reads these rows in the open, and
  // whether they should be public is something only the owner knows
  // (lib/core/drift-detector.ts, detectSensitiveColumnsAnyoneCanRead).
  if (type === 'sensitive_columns_exposed') {
    return {
      decision: 'notify_only',
      reason:
        'Who may read this table is your decision. Backenly will not narrow a read policy on its own, ' +
        'because an app that reads these rows in the open would stop working.',
    }
  }

  // ── Schema design ─────────────────────────────────────────────────────────
  //
  // notify_only for a reason that is specific rather than cautious: every repair
  // here is a migration against live data. SET NOT NULL takes a lock, a UNIQUE
  // index fails outright the moment a duplicate exists, a CHECK needs the
  // owner's actual value list, and ALTER TYPE on money rounds. None of them is
  // additive, and the platform's own rule is that non-additive schema change
  // belongs to a human. The probe states the exact migration instead.
  if (type === 'schema_design_defect') {
    return {
      decision: 'notify_only',
      reason:
        'Backenly measured this against your live data and can give you the exact migration, ' +
        'but running it changes an existing column, so it is yours to apply.',
      riskNote:
        'Each of these locks or rewrites a column that already holds data. Apply them during ' +
        'a quiet window, not automatically.',
    }
  }

  // ── Intent drift ──────────────────────────────────────────────────────────
  //
  // Same rule as schema_design_defect and for a sharper reason. The remedy is
  // always a migration against live data (ALTER TYPE rewrites and can lose
  // precision; SET NOT NULL fails outright if a null exists), and the intent
  // ledger records what was REQUESTED and is deliberately never reconciled to
  // reality — a ledger that self-heals to match the catalog agrees with it by
  // construction and can never detect drift. So a disagreement is strong
  // evidence and not a verdict: the column may have been changed on purpose
  // after the request was recorded, and only the owner knows.
  if (type === 'intent_drift') {
    return {
      decision: 'notify_only',
      reason:
        'This column is not the type or shape it was asked for. Backenly can give you the exact ' +
        'migration, but changing a column that already holds data is yours to run — and if the ' +
        'change was deliberate, the record of what was requested is what is out of date.',
      riskNote:
        'ALTER TYPE rewrites the column and can lose precision; SET NOT NULL fails if any row is ' +
        'null. Apply during a quiet window.',
    }
  }

  // ── A unique rule nobody asked for, refusing writes ───────────
  //
  // Whether a value may repeat is a question about the owner's data that only
  // the owner can answer: the rule may be wanted after all, and the refusals
  // are then the rule working. Dropping it is theirs to do.
  if (type === 'unrequested_unique_refusing_writes') {
    return {
      decision: 'notify_only',
      reason:
        'Writes to this table are being refused, and the likely cause is a rule that keeps a value ' +
        'unique which nothing recorded asking for. Whether that value may repeat is yours to decide.',
    }
  }

  // ── Behavioural regression ─────────────────────────────────────
  //
  // A deviation is a symptom, and the repair depends on a cause the measurement
  // does not contain. A query that tripled might need an index, or might be
  // scanning ten times more rows because the product got popular — the first
  // deserves a CREATE INDEX and the second deserves nothing at all. Guessing
  // between them would build indexes on healthy backends forever.
  //
  // The shape-based probes remain responsible for the repairable half: if the
  // slowdown IS a missing index, `slow_query_missing_index` sees it from
  // pg_stat_statements and proposes the exact column. This finding is what is
  // left over, and what is left over is a question for the owner.
  if (type === 'behavioural_regression') {
    return {
      decision: 'notify_only',
      reason:
        'This is measurably outside what is normal for your backend. Backenly is not guessing at ' +
        'a repair, because the same measurement can mean a missing index or simply more traffic — ' +
        'it has listed what changed here beforehand so you can tell which.',
    }
  }

  // ── A function that keeps failing ─────────────────────────────
  //
  // The repair is a change to the function's code, and the code belongs to
  // whoever wrote it: a coding agent, a person, or Backenly's own generator,
  // whose functions the executor already tries to fix as they fail. The
  // finding is the run log's evidence and the next step.
  if (type === 'function_failing') {
    return {
      decision: 'notify_only',
      reason:
        'This function keeps failing on real runs. The fix is a change to its code, so Backenly ' +
        'shows what failed and leaves the change to whoever owns the function.',
    }
  }

  // ── A function that uses an integration nobody connected ──────
  //
  // Either the owner connects the provider, with a key only they have, or the
  // function's code changes, which is whoever wrote it. Backenly can do
  // neither.
  if (type === 'function_integration_missing') {
    return {
      decision: 'notify_only',
      reason:
        'This function uses an integration that is not connected. Connecting it needs the ' +
        "provider's key, which only the owner has, so Backenly says what is missing.",
    }
  }

  // ── Migration residue ─────────────────────────────────────────
  //
  // One type, three different residues, three different answers — decided on
  // the evidence rather than the type, the same way contract_surface_broken is.
  //
  // Neither repair is automatic, and neither is merely cautious. Rebuilding an
  // invalid index re-runs the operation that already failed once, and it fails
  // again if the data that stopped it is still there. Validating a constraint
  // scans the whole table. Both are one click, and both are the owner's call.
  // ── Repeated failure across one subsystem ───────────────────────────────────
  //
  // `notify_only` is not caution here, it is the honest classification. The
  // claim this finding makes is "the individual repairs in this area are
  // treating symptoms", and there is no executor verb for that — the remedy is
  // a structural decision about how the subsystem is modelled, which belongs to
  // the owner.
  //
  // Rating it `approval` would be worse than useless: the conformance guard
  // requires anything rated auto or approval to carry a real executor action,
  // and inventing one to satisfy that is precisely how `schema_not_registered`
  // shipped pointing at REGISTER_POSTGREST_SCHEMA, a verb that never existed.
  // ── Usage anomaly (the spend guard) ─────────────────────────────────────────
  //
  // `notify_only`, honestly: there is no executor verb for "your traffic spiked",
  // and whether a spike is a launch or a runaway is the owner's judgement.
  if (type === 'usage_anomaly') {
    return {
      decision: 'notify_only',
      reason: 'Usage on this project jumped far past its own usual daily level.',
      riskNote:
        'No automatic action. Throttling or blocking traffic could break a launch; ' +
        'the owner decides whether this is growth or a fault.',
    }
  }

  // An approval request for a prepared architecture change. notify_only
  // because no generic fix path may act on it: consent is bound to one exact
  // plan version and given through the evolution route, never "Approve & fix".
  if (type === 'architecture_evolution') {
    return {
      decision: 'notify_only',
      reason:
        'Backenly prepared and rehearsed this change and is asking before it runs. Restructuring a table ' +
        'always waits for you.',
      riskNote:
        'Existing clients keep working throughout and every step can be undone; dropping the old columns is ' +
        'never done for you.',
    }
  }

  if (type === 'subsystem_repeat_failure') {
    const n = Number(details?.confirmedRepairCount ?? 0)
    const area = String(details?.membership ?? '')
    return {
      decision: 'notify_only',
      reason:
        `Backenly has applied ${n || 'several'} verified repairs across this area and they are ` +
        `not holding${area ? ` (${area})` : ''}. Individually each fix worked; together they ` +
        'suggest the area itself needs a structural change rather than another repair.',
      riskNote:
        'No automatic action. Deciding whether to restructure a subsystem is a judgement about ' +
        'your data model, not a repair Backenly can make on its own.',
    }
  }

  if (type === 'migration_residue') {
    const kind = details?.residueKind
    if (kind === 'invalid_index') {
      return {
        decision: 'approval',
        reason:
          'This index never finished building, so it costs a write on every insert and is ' +
          'never used to answer a query. Rebuilding finishes what was started.',
        suggestedAction: 'REINDEX_INDEX',
        riskNote:
          'The rebuild re-runs the operation that failed the first time. If the data that ' +
          'stopped it is still there it will fail again — and say so.',
      }
    }
    if (kind === 'unvalidated_constraint') {
      return {
        decision: 'approval',
        reason:
          'This constraint is enforced for new rows and the rows already in the table were ' +
          'never checked. Validating it confirms whether the guarantee is actually true.',
        suggestedAction: 'VALIDATE_CONSTRAINT',
        riskNote:
          'It reads every row in the table, and fails if any of them violates the constraint. ' +
          'That failure is the useful outcome, not an error.',
      }
    }
    // A prepared transaction. Committing applies work the owner may not want and
    // rolling back discards work they may — there is no safe default, and an
    // approval queue implying a repair waits behind a yes would be a lie.
    return {
      decision: 'notify_only',
      reason:
        'A two-phase commit was left hanging, and it is holding locks and blocking vacuum for ' +
        'the whole database until it is resolved. Backenly will not resolve it: committing ' +
        'applies work you may not want and rolling back discards work you may.',
      riskNote:
        'This does not clear on its own and survives a restart. It gets worse every hour it ' +
        'is left.',
    }
  }

  if (AUTO_SAFE.has(type)) {
    return {
      decision: 'auto',
      reason: 'This fix is purely additive and cannot cause data loss or break existing behaviour.',
      suggestedAction: AUTO_ACTION_MAP[type],
    }
  }

  if (NEEDS_APPROVAL.has(type)) {
    return {
      decision: 'approval',
      reason: APPROVAL_REASON_MAP[type] ?? 'This fix requires human review before execution.',
      riskNote: (type === 'missing_fk' && fkRiskNote(details)) || RISK_NOTE_MAP[type],
    }
  }

  return {
    decision: 'notify_only',
    reason: 'No automated remediation is available for this finding type.',
  }
}

// ── Detail maps ───────────────────────────────────────────────────────────────

const AUTO_ACTION_MAP: Partial<Record<FindingType, string>> = {
  missing_rls:              'SET_PERMISSION (own_rows template)',
  rls_denies_everything:    'SET_PERMISSION (schema-inferred template)',
  api_drift:                'FIX_API',
  missing_fk_index:         'CREATE_INDEX',
  slow_query_missing_index: 'CREATE_INDEX',
  infra_table_bloat:        'VACUUM_TABLE',
  index_bloat:              'REINDEX_INDEX',
  missing_api_definition:   'GENERATE_API',
  missing_api_crud:         'GENERATE_API',
  missing_rate_limit:       'SET_RATE_LIMIT',
  external_schema_change:   'ADOPT_EXTERNAL_SCHEMA',
  unprotected_user_data:    'SET_PERMISSION (own_rows)',
  rls_expression_invalid:   'SET_PERMISSION (own_rows)',
  realtime_gap:             'FIX_REALTIME',
  // Was 'REGISTER_POSTGREST_SCHEMA' — an action name that never existed in the
  // executor. The rating was right and the label was fiction, so an approval
  // that reached buildFixAction found no mapping and dead-ended.
  schema_not_registered:    'REGISTER_SCHEMA',
  contract_surface_broken:  'HEAL_DATA_PLANE',
}

// Shared by every finding whose repair runs outside the change ledger. The
// Review Queue shows it as the reason the finding is waiting for a person.
const OUTSIDE_LEDGER_REASON = 'it runs outside your change history, so History could not undo it.'

const APPROVAL_REASON_MAP: Partial<Record<FindingType, string>> = {
  api_drift:                    `Backenly can regenerate this table's API, but ${OUTSIDE_LEDGER_REASON}`,
  missing_api_definition:       `Backenly can regenerate this table's API, but ${OUTSIDE_LEDGER_REASON}`,
  missing_api_crud:             `Backenly can regenerate this table's API, but ${OUTSIDE_LEDGER_REASON}`,
  shadow_mutation:              `Backenly can re-sync this table's API to the columns it has now, but ${OUTSIDE_LEDGER_REASON}`,
  workflow_broken:              `Backenly can add what this workflow is missing, but ${OUTSIDE_LEDGER_REASON}`,
  verification_failed:          `Backenly can repair what this check found missing, but ${OUTSIDE_LEDGER_REASON}`,
  external_schema_change:       `Backenly can adopt these changes into your APIs, schema baseline and access grants, but ${OUTSIDE_LEDGER_REASON}`,
  schema_not_registered:        `Backenly can register this project's schema with the data plane again, but ${OUTSIDE_LEDGER_REASON}`,
  missing_fk:                   'Adding a foreign key changes which writes the database accepts from that moment on, and the delete rule is inferred from the column name — so it is stated for you to approve rather than applied.',
  infra_hot_table:              'This table is scanned often and its reads filter on one column, so an index on it should absorb them. How often a table is scanned does not show that its queries are slow, so the index waits for you; Backenly indexes a query it has measured as slow on its own.',
  broken_webhook:               'Webhook repair requires action in an external dashboard (e.g. Stripe, GitHub).',
  broken_auth:                  'Auth configuration changes carry high risk of locking out all end-users.',
  integration_key_invalid:      'Replacing integration credentials requires explicit confirmation from the project owner.',
  integration_webhook_failing:  'The receiving endpoint is external — the user must validate that it is live.',
  integration_smtp_unreachable: 'SMTP configuration change requires working credentials supplied by the user.',
  oauth_config_invalid:         'OAuth reconfiguration can invalidate existing user sessions.',
  oauth_redirect_uri_missing:   'Changing redirect URIs requires confirmation from the identity provider.',
  dead_api_endpoint:            'Removing an endpoint may break existing client integrations.',
  deploy_failure:               'Deployment decisions should be made by the project owner.',
  auth_jwt_missing:             'Restoring or rotating a JWT secret invalidates all existing end-user sessions — project owner must confirm.',
  auth_users_table_missing:     'Creating the users table bootstraps the entire auth subsystem — project owner must confirm before activation.',
  unused_index:                 'Backenly measured that PostgreSQL never used this index, but only you know whether something that runs rarely still needs it.',
  guessed_constraint:           'Removing a rule changes which rows production accepts, and only you know whether your app relies on it by now.',
}

/**
 * A missing_fk finding's risk under the delete rule it names (details.onDelete,
 * drift-detector.ts), so the note cannot say CASCADE beside a finding that
 * installs NO ACTION. Null for a finding recorded without the rule.
 */
function fkRiskNote(details: Record<string, unknown> | null | undefined): string | null {
  const rule = typeof details?.onDelete === 'string' ? details.onDelete : null
  if (!rule) return null
  const effect =
    rule === 'CASCADE' ? 'deleting a parent row also deletes every row referencing it'
    : rule === 'SET NULL' ? 'deleting a parent row blanks this column on every row referencing it'
    : 'deleting a parent row is refused while rows still reference it'
  return `Under ON DELETE ${rule}, ${effect}. Existing rows pointing at a missing parent will make the constraint fail until they are cleaned up.`
}

const RISK_NOTE_MAP: Partial<Record<FindingType, string>> = {
  missing_fk:       'Under ON DELETE CASCADE, deleting a parent row also deletes every row referencing it. Existing rows pointing at a missing parent will make the constraint fail until they are cleaned up.',
  broken_auth:      'An incorrect fix could lock all end-users out of the application.',
  dead_api_endpoint:            'Client apps calling this endpoint would receive 404 after removal.',
  auth_jwt_missing:             'An incorrect or premature JWT secret rotation locks all end-users out immediately.',
  auth_users_table_missing:     'Auto-creating the users table without owner confirmation may interfere with existing auth flows.',
  unused_index:                 'If a rarely-run query does need it, that query gets slow until the index is rebuilt.',
  guessed_constraint:           'Once it is removed, rows it refused are accepted. Restoring the change in History puts it back while the rows still meet it.',
  infra_hot_table:              'Every index costs a little on each insert and update to this table. It is built without blocking writes.',
}
