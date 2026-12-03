/**
 * PRODUCTION READINESS SCORER
 * ============================
 * Evaluates a project's readiness before allowing a production deploy.
 *
 * Each check has a severity:
 *   blocking    — must be resolved before deploy proceeds
 *   warning     — should be resolved but will not block deploy
 *   auto-fixable — will be deterministically fixed before re-evaluation
 *
 * Usage:
 *   const report = await scoreReadiness(projectId)                 // a read
 *   const fixed  = await scoreReadiness(projectId, { autoFix: true }) // applies safe fixes
 *   if (!report.ready) { ... show report.blockers ... }
 */

import { prisma } from '@/lib/db'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { sanitizeDiagnostic } from '@/lib/errors/diagnostic-sanitize'
import { aiAvailability } from '@/lib/ai/llm'
import { EVOLUTION_FINDING_TYPE } from '@/lib/core/types'
import { summariseFinding } from '@/lib/core/finding-summaries'
import type { BehavioralVerificationResult } from '@/lib/ai/behavioral-verifier'

// ─── Types ────────────────────────────────────────────────────────────────────

export type CheckSeverity = 'blocking' | 'warning' | 'auto-fixable'
export type CheckStatus = 'pass' | 'fail' | 'skip'

export interface ReadinessCheck {
  id: string
  name: string
  description: string
  severity: CheckSeverity
  status: CheckStatus
  message: string
  details: string[]
  fixApplied: boolean
}

export interface ReadinessReport {
  projectId: string
  /** true only when no blocking checks remain after auto-fixes */
  ready: boolean
  /** 0–100. Deducted per failing check weighted by severity */
  score: number
  checks: ReadinessCheck[]
  blockers: ReadinessCheck[]
  warnings: ReadinessCheck[]
  autoFixed: ReadinessCheck[]
  evaluatedAt: string
}

export interface ReadinessOptions {
  /**
   * When true, run safe deterministic fixes before evaluating blockers.
   * Default false: a readiness read changes nothing. Fixing is asked for
   * explicitly (the deploy itself, POST /readiness, autoFix: true).
   */
  autoFix?: boolean
  /**
   * How the behavioral verification (CHECK 8) is had. A run is not a pure
   * read: it writes test rows inside transactions that are always rolled back
   * (taking sequence values it never gives back), and signs one test user up
   * through the project's own /auth/signup, removed again afterwards.
   *
   *   'fresh'   run it now. The default, and always so with autoFix: a
   *             deploy, a fix, and an agent that asks for a re-run.
   *   'reuse'   the latest run's result while the backend is still the one it
   *             verified (no governed change since, at most five minutes old,
   *             lib/deployment/verification-reuse.ts), else run it now: the
   *             pages that show readiness, and an agent's readiness read.
   *   'recent'  the latest run's result as for 'reuse', else report the check
   *             as not run, never starting one: a read-only key.
   */
  verification?: VerificationMode
  /**
   * A coding agent's fix on a protected production, or a publish a person
   * approved from an agent's request there: the rules autoFix would add to
   * tables that have none, and the placeholder functions it would switch off,
   * wait for a person instead, as every change to who can read and write a
   * protected production's rows, or to the code its functions run, does
   * (lib/branches/protection.ts). Neither is on the card of the request, so
   * neither runs; each check says what it left. Every other fix runs.
   */
  rulesHeld?: boolean
}

export type VerificationMode = 'fresh' | 'reuse' | 'recent'

// ─── Weights ──────────────────────────────────────────────────────────────────

const SCORE_DEDUCTIONS: Record<CheckSeverity, number> = {
  blocking: 30,
  warning: 8,
  'auto-fixable': 5,
}

// ─── Public entry point ───────────────────────────────────────────────────────

export async function scoreReadiness(
  projectId: string,
  options: ReadinessOptions = {},
): Promise<ReadinessReport> {
  const { autoFix = false, verification = 'fresh', rulesHeld = false } = options

  // Load everything we need in one round-trip
  // `apiDefs` was destructured here and never referenced again in this file —
  // a query fetching rows nobody read, from a table nothing writes. Removed
  // 2026-07-30 rather than converted: there was no consumer to convert.
  const [project, triggers, policies] = await Promise.all([
    prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        jwtSecret: true,
        authManifest: true,
        activeGraphId: true,
        projectStatus: true,
        activeGraph: { select: { graphData: true } },
      },
    }),
    prisma.appTrigger.findMany({
      where: { projectId, actionType: 'webhook', enabled: true },
      select: {
        id: true,
        name: true,
        webhookUrl: true,
        webhookSecret: true,
      },
    }),
    prisma.permissionPolicy.findMany({
      where: { projectId },
      select: { tableName: true, policyName: true },
    }),
  ])

  if (!project) {
    return buildEmptyReport(projectId, 'Project not found')
  }

  const graphData = (project.activeGraph?.graphData as any) ?? {}
  const entities: Record<string, any> = graphData.entities ?? {}

  // Run all checks (some may trigger auto-fixes when autoFix=true)
  const checks = await Promise.all([
    checkEnvVars(),
    checkProjectJwt(project, autoFix, projectId),
    checkRouteProtection(projectId),
    checkRlsApplied(projectId, entities, policies, autoFix && !rulesHeld, autoFix && rulesHeld),
    checkWebhookSecurity(triggers),
    checkApiExposure(projectId),
    checkEndUserAuthTable(projectId, project),           // auth enabled → users table ready (or created on first sign-up)
    checkMonitoringBasics(projectId),
    checkBehavioralVerification(projectId, autoFix ? 'fresh' : verification),
    checkSecurityAudit(projectId),          // #31/#7 security — blocks deploy on critical/high findings
    checkFunctionTriggers(projectId, autoFix && !rulesHeld, autoFix && rulesHeld), // signup functions must have auto-triggers; placeholders must be cleaned up
    checkOpenFindings(projectId),           // problems Backenly found and nothing has fixed or dismissed
    checkEmailLinks(projectId, project),    // magic links need an App URL to sign anyone in
  ])

  return buildReport(projectId, checks)
}

// ─── Individual checks ────────────────────────────────────────────────────────

/**
 * CHECK 1 — env_vars (blocking)
 * Verifies the critical runtime variables are present.
 */
async function checkEnvVars(): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'env_vars',
    name: 'Required environment variables',
    description: 'DATABASE_URL and JWT_SECRET must be set for the backend to function',
    severity: 'blocking',
  }

  const missing: string[] = []

  if (!process.env.DATABASE_URL) missing.push('DATABASE_URL')
  if (!process.env.JWT_SECRET) missing.push('JWT_SECRET')

  const jwtSecret = process.env.JWT_SECRET ?? ''
  if (jwtSecret && jwtSecret.length < 32) missing.push('JWT_SECRET (too short — must be ≥ 32 characters)')

  const warnings: string[] = []
  if (process.env.NODE_ENV === 'production' && !process.env.NEXT_PUBLIC_APP_URL) {
    warnings.push('NEXT_PUBLIC_APP_URL is not set — public API URLs will fall back to localhost')
  }
  const ai = aiAvailability()
  if (process.env.ENABLE_AI_FEATURES !== 'false' && 'reason' in ai) {
    warnings.push(`${ai.reason} AI features will be unavailable.`)
  }

  if (missing.length > 0) {
    return {
      ...base,
      status: 'fail',
      message: `${missing.length} required variable${missing.length > 1 ? 's' : ''} missing`,
      details: [...missing.map(v => `✗ ${v}`), ...warnings.map(v => `⚠ ${v}`)],
      fixApplied: false,
    }
  }

  return {
    ...base,
    status: 'pass',
    message: 'All critical environment variables are set',
    details: warnings.map(v => `⚠ ${v}`),
    fixApplied: false,
  }
}

/**
 * CHECK 2 — project_jwt (auto-fixable)
 * Every project needs its own JWT secret to sign end-user tokens.
 * Auto-fix: generate and persist a cryptographically secure secret.
 */
async function checkProjectJwt(
  project: { id: string; jwtSecret: string | null },
  autoFix: boolean,
  projectId: string,
): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'project_jwt',
    name: 'Project JWT secret',
    description: 'Each project must have a unique JWT secret for signing end-user auth tokens',
    severity: 'auto-fixable',
  }

  if (project.jwtSecret && project.jwtSecret.length >= 32) {
    return {
      ...base,
      status: 'pass',
      message: 'Project JWT secret is configured',
      details: [],
      fixApplied: false,
    }
  }

  if (autoFix) {
    try {
      const { randomBytes } = await import('crypto')
      const secret = randomBytes(40).toString('hex')
      await prisma.project.update({
        where: { id: projectId },
        data: { jwtSecret: secret },
      })
      return {
        ...base,
        status: 'pass',
        message: 'Project JWT secret was auto-generated and saved',
        details: ['✓ Generated a 80-character hex secret'],
        fixApplied: true,
      }
    } catch (err: any) {
      return {
        ...base,
        severity: 'blocking',
        status: 'fail',
        message: 'Failed to auto-generate project JWT secret',
        details: [sanitizeDiagnostic(err)],
        fixApplied: false,
      }
    }
  }

  return {
    ...base,
    status: 'fail',
    message: 'Project JWT secret is not set',
    details: ['End-user authentication (sign-up / sign-in) will not work without this'],
    fixApplied: false,
  }
}

/**
 * CHECK 3 — route_protection (blocking)
 *
 * Can an UNAUTHENTICATED caller mutate a table?
 *
 * Under the PostgREST data plane that question is answered by two things in the
 * live catalog — the grants held by the `anon` role, and whether the table
 * enforces RLS — not by an `authRequired` flag on an ApiDefinition row. That
 * flag was the old Express runtime's gate; the data plane no longer reads it,
 * so a project could hold zero ApiDefinition rows, be fully exposed over
 * PostgREST, and have this check report "All mutating endpoints require
 * authentication" because it iterated an empty list.
 *
 * A vacuous pass on a blocking security gate is worse than no gate. This reads
 * what actually decides the answer, in the database that holds the project's
 * schema and its roles: its region's (lib/data-plane/regional.ts). Asked of the
 * home database, a regional project had no tables there, so this passed without
 * looking at any. A catalog it cannot read is reported as unverified, never as
 * protected.
 */
async function checkRouteProtection(projectId: string): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'route_protection',
    name: 'API route protection',
    // What the table grants and row-level security allow over the REST API.
    // What a function's own code lets a caller do is the security audit's
    // (lib/ai/build-runtime/function-caller-audit.ts): a pass here once read
    // as covering functions that let anyone act as any user.
    description: 'Unauthenticated callers must not be able to insert, update or delete rows through the REST API',
    severity: 'blocking',
  }

  const schema = `workspace_${projectId}`

  let rows: Array<{ table_name: string; privs: string; rls: boolean }>
  let rolesExist: Array<{ ok: boolean }>
  try {
    const db = await workspaceRawClient(projectId)
    // `anon` is the role an unauthenticated request runs as. If it holds a write
    // privilege on a table that does not enforce RLS, that table is writable by
    // anyone holding the public key — no policy stands between them and the row.
    rows = await db.$queryRawUnsafe<Array<{ table_name: string; privs: string; rls: boolean }>>(
      `SELECT c.relname AS table_name,
              string_agg(DISTINCT g.privilege_type, ', ' ORDER BY g.privilege_type) AS privs,
              c.relrowsecurity AS rls
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN information_schema.role_table_grants g
           ON g.table_schema = n.nspname AND g.table_name = c.relname
        WHERE n.nspname = $1
          AND c.relkind = 'r'
          AND g.grantee = 'anon'
          AND g.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
          AND NOT c.relrowsecurity
        GROUP BY c.relname, c.relrowsecurity
        ORDER BY c.relname`,
      schema,
    )
    // A dev/CI database may have no PostgREST roles at all. "The role does not
    // exist" is not "the check passed" — say which one it is.
    rolesExist = await db.$queryRawUnsafe<Array<{ ok: boolean }>>(
      `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AS ok`,
    )
  } catch (err) {
    return {
      ...base,
      status: 'fail',
      message: 'Could not read which tables an unauthenticated caller can write, so route protection is unverified',
      details: [`⚠ ${sanitizeDiagnostic(err) || 'Unknown error'}`],
      fixApplied: false,
    }
  }

  if (!rolesExist[0]?.ok) {
    return {
      ...base,
      status: 'skip',
      message: 'No `anon` role on this database — route exposure cannot be evaluated here',
      details: [],
      fixApplied: false,
    }
  }

  const unprotected = rows.filter((r) => isExposedTableName(r.table_name))

  if (unprotected.length > 0) {
    return {
      ...base,
      status: 'fail',
      message: `${unprotected.length} table${unprotected.length > 1 ? 's are' : ' is'} writable by unauthenticated callers`,
      details: unprotected.map(
        (r) => `✗ ${r.table_name}: anon holds ${r.privs} and RLS is not enabled — any caller can mutate it`,
      ),
      fixApplied: false,
    }
  }

  return {
    ...base,
    status: 'pass',
    message: 'No table accepts REST writes from an unauthenticated caller. Functions are checked by the security audit.',
    details: [],
    fixApplied: false,
  }
}

/** Mirrors lib/mcp/schema-introspection#isExposedTable without the import cycle. */
function isExposedTableName(name: string): boolean {
  return !!name && !name.startsWith('_') && !name.startsWith('pg_') && name !== 'spatial_ref_sys'
}

/**
 * CHECK 4 — rls_applied (auto-fixable)
 *
 * Reads the LIVE schema, not the BackendGraph entity list, and infers ownership
 * from foreign keys as well as column names — the same rules the autonomy loop
 * and CREATE_TABLE use (lib/services/rls-ownership.ts).
 *
 * The previous version had its own copy of the heuristic and passed a project
 * whose `order_items` was world-readable: no `user_id` column meant "no
 * ownership", which meant "not a candidate", which meant the check reported
 * PASS on an unprotected table. A readiness gate that can only see the tables
 * already easy to protect is not a gate.
 *
 * Tables where ownership is genuinely undecidable are reported as a fail a
 * human must resolve — never auto-"fixed", because enabling RLS with no
 * derivable policy makes the table read empty.
 */
async function checkRlsApplied(
  projectId: string,
  entities: Record<string, any>,
  policies: Array<{ tableName: string; policyName: string }>,
  autoFix: boolean,
  /** A fix was asked for, and the rules wait for a person: production is protected (ReadinessOptions.rulesHeld). */
  held = false,
): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'rls_applied',
    name: 'Row-level security (RLS)',
    description: 'Every client-reachable table should carry an RLS policy so users only see rows they own',
    severity: 'auto-fixable',
  }

  const { loadOwnershipCatalog, inferRlsPlanFromCatalog } = await import('@/lib/services/rls-ownership')
  const catalog = await loadOwnershipCatalog(projectId)

  const tablesWithPolicies = new Set(policies.map((p) => p.tableName.toLowerCase()))

  const needsRls: Array<{ tableName: string; plan: Awaited<ReturnType<typeof inferRlsPlanFromCatalog>> }> = []
  const undecidable: Array<{ tableName: string; reason: string }> = []

  for (const tableName of catalog.columns.keys()) {
    if (tableName.startsWith('_')) continue
    if (tablesWithPolicies.has(tableName.toLowerCase())) continue

    const plan = inferRlsPlanFromCatalog(catalog, tableName)
    if (plan.kind === 'undecidable') {
      undecidable.push({ tableName, reason: plan.reason })
      continue
    }
    needsRls.push({ tableName, plan })
  }

  if (needsRls.length === 0 && undecidable.length === 0) {
    // Every table carries a policy; that says nothing of whether each fits. A
    // child table's default rule can let a user add rows under another user's
    // parent row (lib/services/rls-parent-ownership.ts). Whether that is wrong
    // depends on what the table is for (a booking is made on someone else's
    // item), so it is said here, not failed, with the set_rls that narrows it.
    const { parentOwnershipGaps, parentOwnershipNote } = await import('@/lib/services/rls-parent-ownership')
    const gaps = await parentOwnershipGaps(projectId).catch(() => [])
    const named = [...new Set(gaps.map((g) => g.table))]
    return {
      ...base,
      status: 'pass',
      message:
        'Every table carries an RLS policy' +
        (named.length
          ? `. Read ${named.length === 1 ? 'one' : named.length}: ${named.join(', ')} ` +
            `${named.length === 1 ? 'lets' : 'let'} a user add rows under another user's parent row`
          : ''),
      details: gaps.map((g) => `⚠ ${parentOwnershipNote(g)}`),
      fixApplied: false,
    }
  }

  const undecidableDetails = undecidable.map((u) => `✗ ${u.tableName} — ${u.reason}`)

  // A project whose migrations write its policies is told what is missing and
  // given nothing: every go-live deploy runs this with autoFix, and the rules
  // belong in its next migration.
  const { isCustomerManaged } = await import('@/lib/security/security-mode')
  const customerManaged = autoFix && (await isCustomerManaged(projectId))

  if (!autoFix || customerManaged) {
    const total = needsRls.length + undecidable.length
    return {
      ...base,
      status: 'fail',
      message:
        `${total} table${total > 1 ? 's are' : ' is'} missing RLS` +
        (customerManaged
          ? ': security is managed by your migrations, so Backenly applied nothing'
          : held
            ? '. Not fixed: this project\'s production is protected, so a rule for them waits for a person. set_rls ' +
              'asks for rules written out, or add_rls { "policy": "<template>" } for a named one; set_rls with a ' +
              'branchId tests them on that preview branch, and they reach production with its merge'
            : ''),
      details: [
        // Held or customer-managed, nothing is applied: what would fit is said, not what will happen.
        ...needsRls.map((t) =>
          customerManaged
            ? `✗ ${t.tableName}: no row-level security policy`
            : held
              ? `✗ ${t.tableName} — no rule yet; ${t.plan.template} fits: ${t.plan.reason.replace(/\.$/, '')}. ` +
                `add_rls { "tableName": "${t.tableName}", "policy": "auto" } asks for it, and its card lists each rule`
              : `✗ ${t.tableName} — will apply ${t.plan.template}: ${t.plan.reason}`),
        ...undecidableDetails,
      ],
      fixApplied: false,
    }
  }

  const { applyPermissionPolicy } = await import('@/lib/services/workspace-rls')
  const fixed: string[] = []
  const failed: string[] = []

  await Promise.all(
    needsRls.map(async ({ tableName, plan }) => {
      const result = await applyPermissionPolicy(projectId, { tableName, template: 'auto' })
      if (result.success) {
        fixed.push(`${tableName} (${plan.template})`)
      } else {
        failed.push(`${tableName}: ${result.message}`)
      }
    }),
  )

  if (failed.length > 0 || undecidable.length > 0) {
    return {
      ...base,
      status: 'fail',
      message:
        `Auto-fix applied to ${fixed.length} table${fixed.length !== 1 ? 's' : ''}` +
        (failed.length ? `, ${failed.length} failed` : '') +
        (undecidable.length ? `, ${undecidable.length} need${undecidable.length === 1 ? 's' : ''} your decision` : ''),
      details: [
        ...fixed.map((t) => `✓ RLS applied to "${t}"`),
        ...failed.map((f) => `✗ ${f}`),
        ...undecidableDetails,
      ],
      fixApplied: fixed.length > 0,
    }
  }

  return {
    ...base,
    status: 'pass',
    message: `Auto-applied RLS policies to ${fixed.length} table${fixed.length !== 1 ? 's' : ''}`,
    details: fixed.map((t) => `✓ "${t}" is now protected`),
    fixApplied: true,
  }
}

/**
 * CHECK 5 — webhook_security (blocking for payment providers, warning otherwise)
 * Webhook triggers without a signing secret allow any caller to forge events.
 */
async function checkWebhookSecurity(
  triggers: Array<{ id: string; name: string; webhookUrl: string | null; webhookSecret: string | null }>,
): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied' | 'severity'> = {
    id: 'webhook_security',
    name: 'Webhook signing secrets',
    description: 'Webhook triggers should have HMAC signing secrets to verify caller identity',
  }

  if (triggers.length === 0) {
    return {
      ...base,
      severity: 'warning',
      status: 'pass',
      message: 'No outbound webhook triggers configured',
      details: [],
      fixApplied: false,
    }
  }

  const PAYMENT_KEYWORDS = ['stripe', 'paddle', 'paypal', 'braintree', 'square', 'mollie', 'razorpay']

  const unsecured: string[] = []
  let hasPaymentProvider = false

  for (const trigger of triggers) {
    if (!trigger.webhookSecret || trigger.webhookSecret.trim() === '') {
      const url = (trigger.webhookUrl ?? '').toLowerCase()
      const isPayment = PAYMENT_KEYWORDS.some((kw) => url.includes(kw))
      if (isPayment) hasPaymentProvider = true
      unsecured.push(
        isPayment
          ? `✗ ${trigger.name} — PAYMENT webhook missing secret (critical)`
          : `⚠ ${trigger.name} — webhook missing secret`,
      )
    }
  }

  if (unsecured.length === 0) {
    return {
      ...base,
      severity: 'warning',
      status: 'pass',
      message: `All ${triggers.length} webhook trigger${triggers.length > 1 ? 's are' : ' is'} secured with signing secrets`,
      details: [],
      fixApplied: false,
    }
  }

  return {
    ...base,
    severity: hasPaymentProvider ? 'blocking' : 'warning',
    status: 'fail',
    message: `${unsecured.length} webhook trigger${unsecured.length > 1 ? 's are' : ' is'} missing signing secrets`,
    details: unsecured,
    fixApplied: false,
  }
}

/**
 * CHECK 6 — api_exposure (warning)
 *
 * Reads the LIVE catalog, the same projection `list_apis` returns.
 *
 * This check used to count `prisma.apiDefinition` rows. That model stopped
 * being the source of truth when the API surface became a projection of the
 * schema — every exposed table HAS full CRUD the instant it exists, with no
 * separate record to generate. The row count stayed at zero, so the gate that
 * guards production told users "3 tables exist but no API endpoints have been
 * generated" about a backend whose endpoints were live and serving. A readiness
 * gate reporting fiction is worse than one that is absent: it sends people to
 * fix something that is not broken and teaches them to ignore the panel.
 */
async function checkApiExposure(projectId: string): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'verification',
    name: 'API endpoint generation',
    description: 'Every data table should be reachable over the REST API',
    severity: 'warning',
  }

  const { listExposedTables, isAuthManagedTable } = await import('@/lib/mcp/schema-introspection')
  const tables = (await listExposedTables(projectId)).filter((t) => !isAuthManagedTable(t.name))

  if (tables.length === 0) {
    return {
      ...base,
      status: 'skip',
      message: 'No data tables yet — the built-in auth API needs no generation',
      details: [],
      fixApplied: false,
    }
  }

  return {
    ...base,
    status: 'pass',
    message: `${tables.length} table${tables.length > 1 ? 's are' : ' is'} exposed over REST with full CRUD`,
    // Named on /api/v2, the REST API; /db is deprecated (lib/api/v1/deprecation.ts).
    details: tables.map((t) => `✓ /api/v2/{projectId}/${t.name} — list, get, create, update, delete`),
    fixApplied: false,
  }
}

/**
 * CHECK 7 — monitoring_basics (warning)
 * Basic observability should be enabled before going live.
 * Checks: metrics enabled, no active incidents, at least one alert rule configured.
 */
async function checkMonitoringBasics(projectId: string): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'monitoring_basics',
    name: 'Monitoring configuration',
    description: 'Metrics collection, alert rules, and incident tracking help detect issues in production',
    severity: 'warning',
  }

  const issues: string[] = []
  const passing: string[] = []

  const metricsEnabled = process.env.ENABLE_METRICS
  if (metricsEnabled === 'false' || metricsEnabled === '0') {
    issues.push('⚠ ENABLE_METRICS is disabled — no request metrics will be collected')
  } else {
    passing.push('✓ Metrics collection enabled')
  }

  // Check for unresolved incidents that might signal instability
  try {
    const activeIncidents = await prisma.incident.count({
      where: { projectId, status: 'active' },
    })
    if (activeIncidents > 0) {
      issues.push(
        `⚠ ${activeIncidents} active incident${activeIncidents > 1 ? 's' : ''} — resolve before deploying to production`,
      )
    } else {
      passing.push('✓ No active incidents')
    }
  } catch {
    // Incident model may not exist in all environments — skip
  }

  // Alert rule coverage:
  //   Every Backenly project is watched by the autonomy runtime out of the box
  //   (error-rate, p95 latency, anomaly detection, incident freeze). User-defined
  //   alert rules are an *additive* upgrade, not a requirement — and treating
  //   "no custom rules" as a warning was deducting from every freshly-built
  //   project regardless of state. See feedback_issues_only_dashboard_autonomy:
  //   monitoring stays neutral; gaps surface on the dashboard, not as red dots.
  try {
    const monitoringAlertModel = (prisma as any).monitoringAlert
    if (monitoringAlertModel) {
      const alertRuleCount = await monitoringAlertModel.count({
        where: { projectId, enabled: true },
      })
      if (alertRuleCount > 0) {
        passing.push(`✓ ${alertRuleCount} custom alert rule${alertRuleCount !== 1 ? 's' : ''} configured`)
      } else {
        passing.push('✓ Autonomy default coverage active (error-rate, p95 latency, anomaly detection)')
      }
    } else {
      passing.push('✓ Autonomy default coverage active (error-rate, p95 latency, anomaly detection)')
    }
  } catch {
    // Counting failed — autonomy still runs; surface as informational, not a deduction.
    passing.push('✓ Autonomy default coverage active')
  }

  if (issues.length > 0) {
    return {
      ...base,
      status: 'fail',
      message: `Monitoring has ${issues.length} configuration gap${issues.length !== 1 ? 's' : ''}`,
      details: [...issues, ...passing],
      fixApplied: false,
    }
  }

  return {
    ...base,
    status: 'pass',
    message: 'Monitoring is configured',
    details: passing,
    fixApplied: false,
  }
}

/**
 * CHECK 8 — behavioral_verification (blocking)
 * Runs the Phase 3 behavioral verification engine against the project's live
 * workspace.  A project whose tables, auth, RLS, triggers, and webhooks do not
 * actually behave correctly must not be allowed to go to production.
 *
 * Skipped checks (not applicable to this project) never count as failures.
 * Only checks that ran and failed will block the deploy.
 */
const BEHAVIORAL_BASE: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
  id: 'behavioral_verification',
  name: 'Behavioral verification',
  description:
    'CRUD, auth, RLS isolation, trigger execution, and webhook HMAC must all pass live end-to-end checks',
  severity: 'blocking',
}

/** A behavioral check's name without its parenthesised gloss: "CRUD lifecycle". */
const shortCheckName = (name: string) => name.replace(/\s*\(.*$/, '')

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/**
 * The readiness row for a behavioral verification, in four states:
 *
 *   failed     a check ran and an assertion failed: blocks a publish, and
 *              names the checks that failed
 *   not run    no check failed, but one could not get a database connection
 *              in time: a warning that says so, never a block, because it
 *              established nothing about the backend
 *   passed     every check that ran passed
 *   skipped    no check applied to this project yet
 *
 * Every check is listed in the details: ✗ failed, ✓ passed, ⚠ could not run,
 * ⏭ did not apply, so a skipped check is never silently left out. One
 * platform timeout used to reach the Deploy page as three different errors
 * under "backend does not behave correctly", on a backend serving its traffic
 * without one error, and the two skipped checks were not shown at all
 * (production, 2026-12-01).
 */
export function behavioralReadiness(result: Pick<BehavioralVerificationResult, 'checks'>): ReadinessCheck {
  const ran = result.checks.filter((c) => !c.skipped)
  const failed = ran.filter((c) => !c.passed)
  const passed = ran.filter((c) => c.passed)
  const notRun = result.checks.filter((c) => c.skipped && c.notRun)
  const notApplicable = result.checks.filter((c) => c.skipped && !c.notRun)

  const details: string[] = []
  for (const c of failed) {
    details.push(`✗ ${c.name}: ${c.error ?? 'assertion failed'}`)
    for (const d of c.details.filter((l) => l.startsWith('✗'))) details.push(`    ${d}`)
  }
  for (const c of passed) details.push(`✓ ${c.name}`)
  for (const c of notRun) details.push(`⚠ ${c.name}: ${c.skipReason}`)
  for (const c of notApplicable) details.push(`⏭ ${c.name}: ${c.skipReason}`)

  const notRunNote =
    notRun.length > 0
      ? `${notRun.length} could not run (no database connection came free in time, which is not a fault in the backend)`
      : ''

  if (failed.length > 0) {
    return {
      ...BEHAVIORAL_BASE,
      status: 'fail',
      message:
        `${failed.length} of ${ran.length} behavioral ${plural(ran.length, 'check', 'checks')} failed: ` +
        `${failed.map((c) => shortCheckName(c.name)).join(', ')}` +
        (notRunNote ? `; ${notRunNote}` : ''),
      details,
      fixApplied: false,
    }
  }

  if (notRun.length > 0) {
    return {
      ...BEHAVIORAL_BASE,
      severity: 'warning',
      status: 'fail',
      message:
        `${notRun.length} behavioral ${plural(notRun.length, 'check', 'checks')} could not run: no database connection ` +
        `came free in time. ${passed.length > 0 ? `${passed.length} other${passed.length === 1 ? '' : 's'} passed. ` : ''}` +
        `This is not a fault in the backend, and it does not stop a publish; the checks run again on the next readiness check.`,
      details,
      fixApplied: false,
    }
  }

  // All checks were skipped (no tables/auth/etc. yet) → not a blocking failure
  if (ran.length === 0) {
    return {
      ...BEHAVIORAL_BASE,
      severity: 'warning',
      status: 'skip',
      message: 'No behavioral checks applicable yet — deploy pending first content',
      details,
      fixApplied: false,
    }
  }

  return {
    ...BEHAVIORAL_BASE,
    status: 'pass',
    message:
      `All ${ran.length} behavioral ${plural(ran.length, 'check', 'checks')} passed` +
      (notApplicable.length > 0 ? ` (${notApplicable.length} skipped — not applicable)` : ''),
    details,
    fixApplied: false,
  }
}

/** What a read that may start no run says when no recent one covers the backend as it is now. */
export const BEHAVIORAL_NOT_RUN_FOR_READ =
  'Not run for this read: no run in the last five minutes covers the backend as it is now, and a run writes ' +
  'test rows (rolled back) and signs one test user up, which a read-only key never causes. The Deploy page ' +
  'runs it, and so does a read-write key with rerun: true.'

async function checkBehavioralVerification(projectId: string, mode: VerificationMode): Promise<ReadinessCheck> {
  const base = BEHAVIORAL_BASE

  try {
    const reuse = await import('./verification-reuse')
    const result =
      mode === 'fresh'
        ? await reuse.freshBehavioralVerification(projectId)
        : mode === 'reuse'
          ? await reuse.recentBehavioralVerification(projectId)
          : await reuse.keptBehavioralVerification(projectId)
    if (!result) {
      return { ...base, severity: 'warning', status: 'skip', message: BEHAVIORAL_NOT_RUN_FOR_READ, details: [], fixApplied: false }
    }
    return behavioralReadiness(result)
  } catch (err: any) {
    // If the behavioral verifier itself errors (e.g. DB unreachable), treat as warning
    // so a transient infra issue does not permanently block deploys.
    return {
      ...base,
      severity: 'warning',
      status: 'fail',
      message: 'Behavioral verification could not run — verify your database connection',
      details: [`⚠ ${sanitizeDiagnostic(err) || 'Unknown error running behavioral verifier'}`],
      fixApplied: false,
    }
  }
}

/**
 * CHECK 7b — end_user_auth_table (blocking)
 * Whether end-user auth is on, and its `users` table ready. A table not created
 * yet is not a failure: the first sign-up creates it.
 */
async function checkEndUserAuthTable(
  projectId: string,
  project: { authManifest: any },
): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'end_user_auth_table',
    name: 'End-user auth table',
    description: 'Projects with auth enabled need a workspace `users` table for sign-up/sign-in',
    severity: 'blocking',
  }

  // Whether auth is on, as every other surface says it (isEndUserAuthEnabled).
  // This read `authManifest.enabled`, which nothing that enables auth sets, so
  // after the first sign-up every auth project failed here until a person
  // pressed Apply safe fixes, and before it the check said auth was off.
  const { isEndUserAuthEnabled } = await import('@/lib/services/auth-status')
  const authEnabled = await isEndUserAuthEnabled(projectId, project.authManifest)

  const schemaName = `workspace_${projectId}`

  try {
    // In the project's region, which holds its schema: asked of the home
    // database, a regional project's users table was always missing.
    const db = await workspaceRawClient(projectId)
    const rows = await db.$queryRawUnsafe<{ count: string }[]>(
      `SELECT COUNT(*)::text AS count
         FROM information_schema.tables
        WHERE table_schema = $1
          AND table_name = 'users'`,
      schemaName,
    )
    const usersTableExists = parseInt(rows[0]?.count ?? '0', 10) > 0

    if (!authEnabled) {
      return {
        ...base,
        severity: 'warning',
        status: 'skip',
        message: 'Auth is not enabled — skipping end-user users table check',
        details: [],
        fixApplied: false,
      }
    }

    if (usersTableExists) {
      return {
        ...base,
        status: 'pass',
        message: 'The users table exists — end-user auth is ready',
        details: [],
        fixApplied: false,
      }
    }

    // Not a defect: sign-up, OAuth sign-in and enabling auth each create the
    // table, with its policy, on first use (ensureAuthUsersTable). Auth
    // enabled before that happened has none until someone signs up.
    return {
      ...base,
      status: 'pass',
      message: 'End-user auth is on — the users table is created on the first sign-up',
      details: [],
      fixApplied: false,
    }
  } catch (err: any) {
    return {
      ...base,
      severity: 'warning',
      status: 'fail',
      message: 'Could not verify end-user users table — check DB connectivity',
      details: [`⚠ ${sanitizeDiagnostic(err) || 'Unknown error'}`],
      fixApplied: false,
    }
  }
}

/**
 * open_findings — problems Backenly found that nothing has fixed or dismissed.
 *
 * Readiness never read them. Production QA (2026-11-09, report 86) saw "11 of
 * 11 passing" while anonymous uploads were open, an unrequested UNIQUE(email)
 * blocked orders and a function sent email with no provider connected; the
 * self-healing loop had findings for some of those, and the Deploy page did not
 * show one of them.
 *
 * A critical finding blocks, the way a critical security audit result does; a
 * warning warns. Each is named in the words the Autonomy page uses
 * (lib/core/finding-summaries.ts). An architecture change Backenly prepared is
 * a request waiting on a person, not a problem, so it is not counted, as on
 * Overview. Informational findings are not counted either.
 */
async function checkOpenFindings(projectId: string): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'open_findings',
    name: 'Open problems',
    description: 'Problems Backenly found that are not fixed or dismissed',
    severity: 'blocking',
  }
  try {
    const rows = await prisma.healthFinding.findMany({
      where: {
        projectId,
        status: { in: ['open', 'pending_approval'] },
        type: { not: EVOLUTION_FINDING_TYPE },
        severity: { in: ['critical', 'warning'] },
      },
      orderBy: { detectedAt: 'desc' },
      select: { type: true, severity: true, details: true },
      take: 200,
    })
    const named = (severity: string) => [
      ...new Set(
        rows
          .filter((r) => r.severity === severity)
          .map((r) => summariseFinding(r.type, r.details as Record<string, unknown> | null)),
      ),
    ]
    const critical = named('critical')
    const warnings = named('warning')
    const where = 'Fix or dismiss them on the Autonomy page.'
    if (critical.length > 0) {
      return {
        ...base,
        status: 'fail',
        message:
          `${critical.length === 1 ? '1 critical problem is' : `${critical.length} critical problems are`} open: ` +
          `${critical[0]}${critical.length > 1 ? ', and more' : ''}. ${where}`,
        details: [...critical.map((t) => `✗ ${t}`), ...warnings.map((t) => `⚠ ${t}`)],
        fixApplied: false,
      }
    }
    if (warnings.length > 0) {
      return {
        ...base,
        severity: 'warning',
        status: 'fail',
        message:
          `${warnings.length === 1 ? '1 problem is' : `${warnings.length} problems are`} open: ` +
          `${warnings[0]}${warnings.length > 1 ? ', and more' : ''}. ${where}`,
        details: warnings.map((t) => `⚠ ${t}`),
        fixApplied: false,
      }
    }
    return { ...base, status: 'pass', message: 'No problems are open', details: [], fixApplied: false }
  } catch (err) {
    return {
      ...base,
      severity: 'warning',
      status: 'fail',
      message: 'Could not read the open problems',
      details: [`⚠ ${sanitizeDiagnostic(err) || 'Unknown error'}`],
      fixApplied: false,
    }
  }
}

/**
 * email_links — where the links in end users' auth emails go.
 *
 * Password reset links open a page the runtime hosts when no App URL is set.
 * A magic link can only sign someone in to the app, so magic links are offered
 * only with an App URL and are off without one
 * (lib/services/end-user-auth-email.ts, magicLinksOffered). This used to warn
 * on every project from the moment sign-in was enabled, because magic links
 * read as on by default (production QA, 2026-11-27); it now says where the
 * links open. Skipped while end-user auth is off.
 */
async function checkEmailLinks(projectId: string, project: { authManifest: any }): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'email_links',
    name: 'Links in auth emails',
    description: 'Magic links need the App URL to sign anyone in',
    severity: 'warning',
  }
  try {
    const { isEndUserAuthEnabled } = await import('@/lib/services/auth-status')
    if (!(await isEndUserAuthEnabled(projectId, project.authManifest))) {
      return { ...base, status: 'skip', message: 'End-user auth is off', details: [], fixApplied: false }
    }
    const { getAuthEmailPolicy } = await import('@/lib/services/auth-email-policy')
    const policy = await getAuthEmailPolicy(projectId)
    // Magic links are offered only with an App URL (magicLinksOffered,
    // lib/services/end-user-auth-email.ts), so with none set they are off and
    // there is nothing to warn about. The branch below is what a project would
    // get if that ever stopped holding.
    if (!policy || policy.effectiveAppUrl || !policy.magicLinksEnabled) {
      return {
        ...base,
        status: 'pass',
        message: policy?.effectiveAppUrl
          ? policy.magicLinksEnabled
            ? `Reset and magic links open ${policy.effectiveAppUrl}`
            : `Reset links open ${policy.effectiveAppUrl}; magic links are off`
          : 'Reset links open the page Backenly hosts; magic links are off',
        details: [],
        fixApplied: false,
      }
    }
    return {
      ...base,
      status: 'fail',
      message:
        'No App URL is set, so magic links can’t sign anyone in. Set the App URL under Auth → Email, or turn magic links off.',
      details: ['Password reset links still work: they open a page Backenly hosts.'],
      fixApplied: false,
    }
  } catch (err) {
    return {
      ...base,
      status: 'fail',
      message: 'Could not read the auth email settings',
      details: [`⚠ ${sanitizeDiagnostic(err) || 'Unknown error'}`],
      fixApplied: false,
    }
  }
}

/**
 * CHECK 9 — security_audit (blocking on critical/high findings)
 * Runs the automated security scanner against every function's code and the
 * project's sensitive tables. Critical findings (SQL injection, path
 * traversal, exposed admin endpoints, a function that falls back to the user
 * the request names) and high findings (mass assignment, a function that acts
 * on a user the request names with no token checked, a sensitive table without
 * RLS) block the deploy. Medium/low findings are surfaced as warnings only.
 *
 * Skipped when no table is exposed yet (nothing to audit).
 */
async function checkSecurityAudit(projectId: string): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'security_audit',
    name: 'Security audit',
    description:
      "Functions must take who is calling from a verified token, never from the request (a project key proves no user), " +
      'and have no SQL injection, path traversal, mass assignment, or exposed admin routes',
    severity: 'blocking',
  }

  try {
    // Skip only when there is genuinely nothing exposed.
    //
    // This counted ApiDefinition rows, which have had no create path since the
    // PostgREST cutover. So on every project built after it the count was 0 and
    // this returned `skip` — "Generate APIs first to enable security scanning" —
    // meaning the security scan has not run on any modern project, and said so
    // in words that read like ordinary setup advice rather than a gap.
    //
    // Reachability is the catalog's answer, so ask it.
    const { listExposedTables } = await import('@/lib/mcp/schema-introspection')
    const exposedCount = (await listExposedTables(projectId).catch(() => [])).length
    if (exposedCount === 0) {
      return {
        ...base,
        severity: 'warning',
        status: 'skip',
        message: 'No tables are exposed over REST yet — security scan skipped',
        details: ['⏭ Create a table to enable security scanning'],
        fixApplied: false,
      }
    }

    const { auditGeneratedAPIs, functionsLabel } = await import('@/lib/ai/build-runtime/security-auditor')
    // Use a synthetic nodeId — the auditor only uses it for report correlation
    const report = await auditGeneratedAPIs(projectId, 'readiness-check')

    // Critical + high findings block the deploy
    const blockingCount = report.criticalCount + report.highCount
    const details: string[] = []

    if (report.criticalCount > 0) {
      details.push(`✗ ${report.criticalCount} CRITICAL finding${report.criticalCount !== 1 ? 's' : ''} — must fix before deploying`)
      report.findings
        .filter(f => f.severity === 'critical')
        .forEach(f => details.push(`    ✗ ${f.category} at ${f.location}: ${f.description.slice(0, 100)}`))
    }

    if (report.highCount > 0) {
      details.push(`✗ ${report.highCount} HIGH finding${report.highCount !== 1 ? 's' : ''} — must fix before deploying`)
      report.findings
        .filter(f => f.severity === 'high')
        .forEach(f => details.push(`    ✗ ${f.category} at ${f.location}: ${f.description.slice(0, 100)}`))
    }

    if (report.mediumCount > 0) {
      details.push(`⚠ ${report.mediumCount} MEDIUM finding${report.mediumCount !== 1 ? 's' : ''} (advisory)`)
    }
    if (report.lowCount > 0) {
      details.push(`⚠ ${report.lowCount} LOW finding${report.lowCount !== 1 ? 's' : ''} (advisory)`)
    }

    // endpointsAudited counts functions, whose code is what the audit reads.
    const audited = functionsLabel(report.endpointsAudited)
    details.push(`Security score: ${report.score}/100 (${audited} audited)`)

    if (blockingCount > 0) {
      return {
        ...base,
        status: 'fail',
        message: `Security audit failed — ${blockingCount} blocking finding${blockingCount !== 1 ? 's' : ''} (score: ${report.score}/100)`,
        details,
        fixApplied: false,
      }
    }

    return {
      ...base,
      status: 'pass',
      message: `Security audit passed — score ${report.score}/100, ${audited} audited`,
      details,
      fixApplied: false,
    }
  } catch (err: any) {
    // Treat auditor errors as a warning, not a hard block — infra issues shouldn't
    // permanently prevent deploys, but the team should know the audit couldn't run.
    return {
      ...base,
      severity: 'warning',
      status: 'fail',
      message: 'Security audit could not run — check build runtime configuration',
      details: [`⚠ ${sanitizeDiagnostic(err) || 'Unknown error running security auditor'}`],
      fixApplied: false,
    }
  }
}

/**
 * CHECK 11 — function_triggers (warning)
 * Detects two mis-configuration patterns that commonly break production:
 *   a) Placeholder functions (template description never filled in) that somehow
 *      acquired a live DB trigger — these will error on every insert/update.
 *   b) Functions whose name implies an on-signup side-effect (welcome email, etc.)
 *      but whose triggerType is still 'manual' — they will never run automatically.
 *
 * Placeholder functions with active triggers are auto-deactivated.
 */
async function checkFunctionTriggers(
  projectId: string,
  autoFix: boolean,
  /** A fix was asked for, and switching a function off waits for a person: production is protected (ReadinessOptions.rulesHeld). */
  held = false,
): Promise<ReadinessCheck> {
  const base: Omit<ReadinessCheck, 'status' | 'message' | 'details' | 'fixApplied'> = {
    id: 'function_triggers',
    name: 'Function trigger configuration',
    description: 'Placeholder functions must not have live triggers; signup functions must have on-signup triggers',
    severity: 'warning',
  }

  try {
    const fns = await prisma.aiFunction.findMany({
      where: { projectId },
      select: { id: true, name: true, description: true, triggerType: true, status: true },
    })

    if (fns.length === 0) {
      return { ...base, status: 'skip', message: 'No functions defined', details: [], fixApplied: false }
    }

    const { isPlaceholderDescription, PLACEHOLDER_NAME_RE } = await import('@/lib/ai/function-validation')

    const issues: string[] = []
    const toDeactivate: string[] = []
    const toDeactivateNames: string[] = []

    for (const fn of fns) {
      const isPlaceholder =
        isPlaceholderDescription(fn.description) ||
        PLACEHOLDER_NAME_RE.test(fn.name)

      if (isPlaceholder && fn.status === 'active' && fn.triggerType !== 'manual') {
        issues.push(`✗ Placeholder function "${fn.name}" has an active ${fn.triggerType} trigger — will error on every event`)
        toDeactivate.push(fn.id)
        toDeactivateNames.push(fn.name)
        continue
      }
      if (isPlaceholder) {
        issues.push(`⚠ Placeholder function "${fn.name}" exists — fill in its description or delete it`)
        continue
      }

      // Detect signup-implied functions left on manual
      const impliesSignup = /signup|sign_up|on_signup|welcome.*user|user.*welcome|new.*user.*email/i.test(fn.name)
      if (impliesSignup && fn.triggerType === 'manual') {
        issues.push(`⚠ Function "${fn.name}" appears to be a signup hook but triggerType is "manual" — it will never auto-run on user signup`)
      }
    }

    // Auto-deactivate placeholder functions that have live triggers, only
    // when fixing was asked for: a read (autoFix false) reports and changes nothing.
    let fixApplied = false
    if (toDeactivate.length > 0 && !autoFix) {
      issues.push(
        held
          ? `→ Not switched off: this project's production is protected, so turning ${toDeactivate.length === 1 ? 'a placeholder function' : `${toDeactivate.length} placeholder functions`} ` +
            `off waits for a person. ${toDeactivateNames
              .map((n) => `functions { "action": "set_active", "name": ${JSON.stringify(n)}, "active": false }`)
              .join('; ')} asks for ${toDeactivate.length === 1 ? 'it' : 'them, one call each'}.`
          : `→ Applying safe fixes deactivates ${toDeactivate.length} placeholder function${toDeactivate.length !== 1 ? 's' : ''} with live triggers`,
      )
    }
    if (toDeactivate.length > 0 && autoFix) {
      try {
        const { governedChange } = await import('@/lib/changes/ledger')
        await governedChange(projectId, `Switch off ${toDeactivate.length === 1 ? 'a placeholder function' : `${toDeactivate.length} placeholder functions`} with live triggers`, () => prisma.aiFunction.updateMany({
          where: { id: { in: toDeactivate }, projectId },
          data: { status: 'inactive' },
        }))
        fixApplied = true
        issues.push(`✓ Auto-deactivated ${toDeactivate.length} placeholder function${toDeactivate.length !== 1 ? 's' : ''} that had live triggers`)
      } catch { /* non-fatal */ }
    }

    if (issues.length === 0) {
      return {
        ...base,
        status: 'pass',
        message: `All ${fns.length} function${fns.length !== 1 ? 's' : ''} have correct trigger configuration`,
        details: [],
        fixApplied: false,
      }
    }

    const hasBlocking = issues.some(i => i.startsWith('✗'))
    return {
      ...base,
      status: 'fail',
      message: `${issues.filter(i => i.startsWith('✗') || i.startsWith('⚠')).length} function trigger issue${issues.length !== 1 ? 's' : ''} detected`,
      details: issues,
      fixApplied,
    }
  } catch (err: any) {
    return {
      ...base,
      status: 'fail',
      message: 'Could not check function trigger configuration',
      details: [`⚠ ${sanitizeDiagnostic(err) || 'Unknown error'}`],
      fixApplied: false,
    }
  }
}

// ─── Report builder ───────────────────────────────────────────────────────────

function buildReport(projectId: string, checks: ReadinessCheck[]): ReadinessReport {
  const blockers = checks.filter(
    (c) =>
      (c.severity === 'blocking' || (c.severity === 'auto-fixable' && !c.fixApplied)) &&
      c.status === 'fail',
  )
  const warnings = checks.filter((c) => c.severity === 'warning' && c.status === 'fail')
  const autoFixed = checks.filter((c) => c.fixApplied)

  let score = 100
  for (const check of checks) {
    if (check.status === 'fail' && !check.fixApplied) {
      score -= SCORE_DEDUCTIONS[check.severity]
    }
  }
  score = Math.max(0, score)

  return {
    projectId,
    ready: blockers.length === 0,
    score,
    checks,
    blockers,
    warnings,
    autoFixed,
    evaluatedAt: new Date().toISOString(),
  }
}

function buildEmptyReport(projectId: string, reason: string): ReadinessReport {
  const check: ReadinessCheck = {
    id: 'project_exists',
    name: 'Project exists',
    description: 'The project must exist to evaluate readiness',
    severity: 'blocking',
    status: 'fail',
    message: reason,
    details: [],
    fixApplied: false,
  }
  return {
    projectId,
    ready: false,
    score: 0,
    checks: [check],
    blockers: [check],
    warnings: [],
    autoFixed: [],
    evaluatedAt: new Date().toISOString(),
  }
}

// ─── Formatting helpers (used by AI executor and API) ─────────────────────────

/**
 * Produce a concise human-readable summary of a failed readiness report.
 * Suitable for returning as an AI chat message.
 */
export function formatReadinessReport(report: ReadinessReport): string {
  const lines: string[] = []

  lines.push(`**Readiness Score: ${report.score}/100**`)
  lines.push('')

  if (report.autoFixed.length > 0) {
    lines.push(`✅ **Auto-fixed ${report.autoFixed.length} issue${report.autoFixed.length > 1 ? 's' : ''}:**`)
    for (const fix of report.autoFixed) {
      lines.push(`  • ${fix.name}: ${fix.message}`)
    }
    lines.push('')
  }

  if (report.blockers.length > 0) {
    lines.push(`🚫 **${report.blockers.length} blocking issue${report.blockers.length > 1 ? 's' : ''} must be resolved:**`)
    for (const blocker of report.blockers) {
      lines.push(`  • **${blocker.name}**: ${blocker.message}`)
      for (const detail of blocker.details) {
        lines.push(`    ${detail}`)
      }
    }
    lines.push('')
  }

  if (report.warnings.length > 0) {
    lines.push(`⚠️ **${report.warnings.length} warning${report.warnings.length > 1 ? 's' : ''} (deploy allowed but recommended to fix):**`)
    for (const warn of report.warnings) {
      lines.push(`  • **${warn.name}**: ${warn.message}`)
      for (const detail of warn.details) {
        lines.push(`    ${detail}`)
      }
    }
    lines.push('')
  }

  if (report.ready) {
    lines.push('✅ **Project passed all readiness checks and is cleared for deployment.**')
  } else {
    lines.push('**Fix the blocking issues above, then deploy again.**')
  }

  return lines.join('\n')
}
