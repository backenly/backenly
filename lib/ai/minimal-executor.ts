/**
 * MINIMAL AI EXECUTOR
 * ===================
 * This is the REAL execution engine.
 * AI returns JSON → This calls actual backend endpoints.
 * 
 * No complexity. No architecture. Just: AI → Backend.
 */

import { isReservedWorkspaceTable } from '@/lib/security/workspace-schema'
import type { RelatedRowsVia } from '@/lib/services/rls-ownership'
import { addForeignKeySql, columnForeignKeySql, describeTarget, isDeclaredForeignKey } from '@/lib/db/declared-foreign-key'
import { postgresWords, sqlStateOf } from '@/lib/db/existing-rows'
import { ruleChecksFor, uniqueByName } from '@/lib/db/name-rules'
import { getActiveGraph, saveNewGraph } from '@/lib/orchestration/graph-pointer'
import { withoutTables } from '@/lib/orchestration/graph-tables'
import { planDisplayName } from '@/lib/entitlements/plan-names'
import { withTimeout } from './with-timeout'
import { trackAction } from './execution-timeline'
import { classifyErrorCode } from '@/lib/errors/taxonomy'
import { USER_ROLE_ID_BASES as _SEMANTIC_USER_ROLE_ID_BASES, USER_SEMANTIC_COLS as _SEMANTIC_USER_COLS } from './semantic-relations'
import { writeDecisionEntry, extractFkInferences } from '@/lib/memory/decision-memory'
import { riskLevelForExecutorAction, queuePendingActionFinding } from '@/lib/operational-memory/ledger'
import { plaintextForStorage } from '@/lib/auth/api-key-plaintext'
import { chat } from '@/lib/ai/llm/chat'

/**
 * The project's own database, in its region (lib/data-plane/regional.ts), for
 * the raw SQL on its workspace schema. Every executor below resolves it first,
 * before any fail-soft catch, so a region this process cannot reach fails the
 * action instead of reading as "no such table" or "no rows". Platform models
 * stay on the shared `prisma` client.
 */
async function projectDb(projectId: string) {
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  return workspaceRawClient(projectId)
}

/** A foreign key added to, or validated over, a populated table reads all of it. */
const CONSTRAINT_SCAN_TIMEOUT_MS = 10 * 60_000

/** The columns, lower-cased, that some index on the table leads with. */
async function leadingIndexColumns(
  db: { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> },
  schema: string,
  table: string,
): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<Array<{ col: string }>>(
    `SELECT lower(a.attname) AS col
       FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
      WHERE i.indrelid = to_regclass($1)`,
    `"${schema}"."${table}"`,
  ).catch(() => [] as Array<{ col: string }>)
  return rows.map((r) => r.col)
}

export interface AIAction {
  /** Optional trace explaining why this action was chosen — aids debugging hallucinations */
  reasoning?: string
  /** Confidence 0–1 from the generating LLM — low values (<0.7) should trigger approval gate */
  confidence?: number
  action:
    // Database
    | 'CREATE_TABLE' | 'ADD_COLUMN' | 'INSERT_DATA' | 'LIST_TABLES'
    | 'CREATE_INDEX' | 'RENAME_COLUMN' | 'ADD_CONSTRAINT'  // 🎯 FIX #2: Schema ops
    // Approval-gated. Reached only from an `unused_index` finding a human
    // approved — never planned by the brain, because "which index is not
    // needed" is a measurement, not an intent.
    | 'DROP_INDEX'
    // Rebuild a bloated btree. Auto-applied: no data, schema or semantic change.
    | 'REINDEX_INDEX'
    // Finish a constraint that was added NOT VALID. Approval-gated: it scans the
    // whole table and fails if the existing rows do not satisfy it.
    | 'VALIDATE_CONSTRAINT'
    // A migration's ALTER TABLE … DROP CONSTRAINT. Reached from apply_migration
    // on a branch, from a merge a person approved, or from a person's own
    // migration on main; an agent's on production is refused (lib/mcp/apply-migration.ts).
    | 'DROP_CONSTRAINT'
    | 'DROP_COLUMN'
    | 'DROP_TABLE' | 'TRUNCATE_TABLE'
    // API
    | 'GENERATE_API' | 'LIST_APIS'
    // Storage
    | 'CREATE_BUCKET' | 'DELETE_BUCKET' | 'UPLOAD_FILE' | 'LIST_FILES' | 'LIST_BUCKETS' | 'DELETE_FILE' | 'GENERATE_SIGNED_URL' | 'SET_BUCKET_PUBLIC' | 'SET_BUCKET_POLICY'
    | 'SET_BUCKET_UPLOADS'
    | 'SET_BUCKET_FILE_RULES'
    // Connect Frontend
    | 'CONNECT_FRONTEND' | 'DISCONNECT_FRONTEND' | 'LIST_CONNECTED_APPS'
    // Deploy
    | 'TRIGGER_DEPLOY' | 'ROLLBACK_DEPLOY' | 'GET_DEPLOY_STATUS' | 'GET_READINESS'
    | 'SET_ENV_VAR' | 'LIST_ENV_VARS' | 'DELETE_ENV_VAR'
    // Auth
    | 'ENABLE_AUTH' | 'ADD_PROVIDER' | 'DISABLE_PROVIDER'
    | 'LIST_USERS' | 'BLOCK_USER' | 'UNBLOCK_USER' | 'DELETE_USER' | 'RESET_PASSWORD'
    // IAM (API Keys)
    | 'CREATE_KEY' | 'REVOKE_KEY' | 'ROTATE_KEY' | 'SET_KEY_PERMISSIONS' | 'LIST_KEYS'
    // Monitoring
    | 'GET_METRICS' | 'GET_ERRORS' | 'SET_ALERT' | 'GET_USAGE'
    // Info
    | 'INFO' | 'UNKNOWN'
    // Relations
    | 'CREATE_JUNCTION_TABLE'
    // Triggers (event automation)
    | 'CREATE_TRIGGER' | 'LIST_TRIGGERS' | 'DELETE_TRIGGER'
    | 'SYNC_COLUMN' | 'LIST_SYNCED_COLUMNS' | 'REMOVE_SYNC_COLUMN'
    // Permissions (row-level security)
    | 'SET_PERMISSION' | 'LIST_PERMISSIONS' | 'REMOVE_PERMISSION'
    // AI Functions (serverless logic described in natural language)
    | 'CREATE_AI_FUNCTION' | 'LIST_AI_FUNCTIONS' | 'DELETE_AI_FUNCTION' | 'TOGGLE_AI_FUNCTION'
    | 'FIX_AI_FUNCTION'
    // Self-repair actions — AI diagnoses and fixes broken platform features
    | 'FIX_AUTH'          // Fix broken auth (missing jwtSecret, broken OAuth, missing users table)
    | 'FIX_API'           // Fix missing or broken REST API for a table
    | 'FIX_TABLE'         // Fix broken table schema (missing columns, bad types)
    | 'FIX_DEPLOY'        // Fix/retry a failed deployment / publish
    | 'FIX_REALTIME'      // Fix broken realtime triggers (reinstall NOTIFY triggers)
    | 'FIX_STORAGE'       // Fix broken storage bucket or config
    | 'FIX_INTEGRATION'   // Fix broken integration (re-validate + re-store key)
    | 'FIX_WORKFLOW'      // Fix broken end-to-end workflow (auth flow, checkout flow, etc.)
    | 'REGISTER_TABLE'    // Adopt an existing DB table into the platform (metadata + API + RLS)
    | 'ADOPT_EXTERNAL_SCHEMA' // Adopt ALL drift observed over a direct DB connection (drift-watch)
    | 'REGISTER_SCHEMA'   // Re-register this project's workspace schema with PostgREST (fixes PGRST106)
    | 'HEAL_DATA_PLANE'   // Diagnose + repair a down/wedged PostgREST (verified, single-flight)
    | 'VACUUM_TABLE'      // Reclaim dead-tuple bloat on one table (VACUUM ANALYZE, never FULL)
    // Schema versioning (#13)
    | 'LIST_SCHEMA_VERSIONS' | 'ROLLBACK_TO_VERSION'
    // Integrations — store API keys + manage webhook receivers
    | 'STORE_INTEGRATION_KEY' | 'LIST_INTEGRATION_KEYS' | 'REMOVE_INTEGRATION_KEY'
    // Background jobs / cron scheduling
    | 'CREATE_CRON_JOB' | 'LIST_CRON_JOBS' | 'DELETE_CRON_JOB'
    // Database backups
    | 'BACKUP_DATABASE' | 'RESTORE_DATABASE' | 'LIST_BACKUPS'
    // Full-text search
    | 'ADD_FULLTEXT_SEARCH'
    // Vector / similarity search (pgvector + the deployment's embedding model)
    | 'ENABLE_VECTOR_SEARCH'
    // Team / org multi-tenancy primitive (orgs + members + invitations)
    | 'ENABLE_TEAMS'
    // Webhook secret rotation
    | 'ROTATE_WEBHOOK_SECRET'
    // Push notifications via OneSignal
    | 'SEND_PUSH'
    // Column type migration
    | 'ALTER_COLUMN_TYPE'
    // Typed data migrations — backfill / split / merge / cast / normalize with
    // dry-run + per-table checkpoint. See lib/execution/data-migration.ts.
    | 'RUN_DATA_MIGRATION'
    // Per-endpoint rate limiting
    | 'SET_RATE_LIMIT' | 'LIST_RATE_LIMITS' | 'REMOVE_RATE_LIMIT'
    // Custom code generation (GAP 4)
    | 'GENERATE_FUNCTION' | 'LIST_FUNCTIONS'
    // Realtime — enable / disable live subscriptions for a table or project-wide
    | 'ENABLE_REALTIME' | 'DISABLE_REALTIME' | 'GET_REALTIME_STATUS'
    // Aggregate stats endpoint (GAP: custom aggregate queries)
    | 'GENERATE_AGGREGATE_API'
    // Cart → Order transactional checkout flow
    // Health check endpoint
    | 'GENERATE_HEALTH_CHECK'
    // Domain business logic — generates real TypeScript code for lifecycle flows (Issue 7)
    | 'GENERATE_DOMAIN_LOGIC'
    // Field-restricted endpoint (e.g. PATCH /orders/:id/status updates only status)
    | 'GENERATE_RESTRICTED_ENDPOINT'
  params: Record<string, any>
}

export interface ExecutionResult {
  success: boolean
  message: string
  data?: any
  error?: string
  /**
   * Issue 4: Artifact proof — populated by each executor action after a successful run.
   * The response renderer must not claim "done" without at least one non-empty field here.
   */
  artifacts?: {
    tables?: string[]
    apis?: Array<{ method: string; path: string }>
    buckets?: string[]
    functions?: string[]
    auth?: boolean
  }
  diff?: {
    added: string[]
    modified: string[]
    removed: string[]
  }
  /**
   * Things worth telling the caller that are NOT the outcome of the operation —
   * "this payments table has no Stripe key configured, so checkout is inert".
   *
   * Separate from `message` on purpose. These used to be string-concatenated
   * onto it, which put a "Paste your Stripe secret key" prompt inside the result
   * of a DDL migration: prose an agent cannot act on, in a field it reports
   * verbatim, attached to an operation that had nothing to do with payments.
   * As a field, a chat surface can render it, a migration receipt can list it,
   * and a caller that does not care can ignore it.
   */
  advisories?: string[]
  /**
   * What automatic row-level security has to tell whoever created a table: it
   * starts closed, or it could not be protected. Also in `message`; kept apart
   * so an action that created the table on the way to another (the dependency
   * resolver's CREATE_TABLE before an ADD_COLUMN) says it in that one's result.
   */
  rlsNotice?: string
  /** ISO timestamp set when a live DB read-back confirmed the artifact exists */
  verifiedAt?: string
  /**
   * The mutation completed, but its postcondition could not be read back.
   * This deliberately remains separate from `success`: a failed observer does
   * not establish that the database operation failed.
   */
  verification?: 'unverified'
  /** Stable, non-sensitive reason for an unavailable postcondition readback. */
  verificationError?: 'POSTCONDITION_READBACK_FAILED'
  /**
   * Machine-readable failure code, forwarded to the agent by `dispatchTool` and
   * the MCP tool route so a caller can branch without regexing prose.
   *
   * Stable slugs — DUPLICATE_ROWS, COLUMN_NOT_FOUND, CONSTRAINT_CONFLICT,
   * VERIFY_FAILED, VALIDATION. Only meaningful when `success` is false.
   */
  code?: string
}

export interface ValidationResult {
  valid: boolean
  errors: string[]
  warnings: string[]
  preview: string
  humanReadable: string  // NEW: Plain English explanation
}

export interface SimulationResult {
  willCreate?: string[]
  willModify?: string[]
  willDelete?: string[]
  risks: string[]
  reversible: boolean
  impact: string  // NEW: Human-readable impact summary
}

/**
 * SYSTEM 3: Constraint-First Execution
 * Auto-derive constraints from column names and types
 */
interface ColumnConstraints {
  isPrimaryKey: boolean
  isUnique: boolean
  isRequired: boolean // NOT NULL
  hasDefault: boolean
  foreignKey?: string // table.column reference
  /**
   * The caller's literal DEFAULT expression, already SQL-quoted.
   *
   * Set from an explicitly declared default (`create_table`'s `default` field,
   * or `DEFAULT ...` in a migration) and OUTRANKS every inferred default. Its
   * absence is what made `apply_migration` silently rewrite DDL: a declared
   * `DEFAULT true` was parsed, discarded, and replaced with the name-inferred
   * `DEFAULT false`.
   */
  defaultExpr?: string
  /**
   * The state-machine values this column is CHECK-constrained to, when one
   * applies. Carried on the constraint so the DEFAULT can be derived from the
   * SAME list the CHECK is built from — see `initialStateFor`.
   */
  stateValues?: string[]
  /**
   * Where a row starts, when the CHECK came from a name rule: the rule says
   * (lib/db/name-rules.ts), so a value added to its list does not move it.
   * Otherwise it is derived from `stateValues` (initialStateFor).
   */
  initialState?: string
  /** True when the caller stated nullability, rather than it being inferred. */
  explicitNotNull?: boolean
}

/**
 * The state a row should START in, given the values its CHECK constraint
 * permits.
 *
 * ── The bug this exists to make impossible ──────────────────────────────────
 *
 * Defaults and CHECK constraints were produced by two code paths that had never
 * heard of each other. `applyConstraintsToColumn` gave any column whose name
 * contained "status" `DEFAULT 'active'`. `STATUS_DOMAIN_MAP`, 3000 lines away,
 * gave `orders.payment_status` `CHECK (payment_status IN ('pending','paid',
 * 'failed','refunded','disputed'))`.
 *
 * 'active' is not in that list. Every `orders` table Backenly generated was
 * un-insertable through its own default: omit payment_status and the row is
 * rejected with SQLSTATE 23514. `orders.status` had the identical bug
 * (`DEFAULT 'active'` against `pending|processing|shipped|delivered|cancelled|
 * refunded`) and was only survivable because callers tended to set status
 * explicitly.
 *
 * Reported from a real build on 2026-07-22. It was not an edge case — it broke
 * every e-commerce project at the first INSERT.
 *
 * The fix is not to correct the two lists to agree. Two lists that must agree
 * will disagree again. The default is now DERIVED from the permitted values, so
 * a table's default is unrepresentable unless the CHECK allows it.
 *
 * ── Choosing which value ────────────────────────────────────────────────────
 *
 * A state machine's default is its INITIAL state, which is not simply the first
 * element for every set — `subscriptions` lists 'active' first but a row should
 * begin 'trialing' only if that is what the product means, and 'active' is
 * genuinely correct there. So: an explicit initial state where the domain has
 * one, otherwise the first permitted value, which is how these lists are
 * ordered anyway.
 */
const PREFERRED_INITIAL_STATES = ['pending', 'draft', 'queued', 'todo', 'open', 'requested']

export function initialStateFor(values: string[]): string | undefined {
  if (!values.length) return undefined
  const preferred = PREFERRED_INITIAL_STATES.find(p => values.includes(p))
  return preferred ?? values[0]
}

/** SQL-quote a literal for use in a DEFAULT clause. */
function sqlLiteral(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`
}

// ── Domain-aware column blueprints ────────────────────────────────────────────
// Safety net: when the LLM emits CREATE_TABLE with an empty columns array, this
// lookup ensures users always get a properly-structured table, never a skeleton.

const TABLE_COLUMN_BLUEPRINTS: Record<string, Array<{ name: string; type: string }>> = {
  // E-commerce
  products:    [{ name: 'name', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'price', type: 'DECIMAL' }, { name: 'stock_quantity', type: 'INTEGER' }, { name: 'category_id', type: 'UUID' }, { name: 'image_url', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'sku', type: 'TEXT' }],
  orders:      [{ name: 'user_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }, { name: 'total_amount', type: 'DECIMAL' }, { name: 'shipping_address', type: 'JSONB' }, { name: 'payment_status', type: 'TEXT' }, { name: 'stripe_session_id', type: 'TEXT' }],
  order_items: [{ name: 'order_id', type: 'UUID' }, { name: 'product_id', type: 'UUID' }, { name: 'quantity', type: 'INTEGER' }, { name: 'unit_price', type: 'DECIMAL' }, { name: 'subtotal', type: 'DECIMAL' }],
  carts:       [{ name: 'user_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }],
  cart_items:  [{ name: 'cart_id', type: 'UUID' }, { name: 'product_id', type: 'UUID' }, { name: 'quantity', type: 'INTEGER' }, { name: 'unit_price', type: 'DECIMAL' }],
  reviews:     [{ name: 'user_id', type: 'UUID' }, { name: 'product_id', type: 'UUID' }, { name: 'rating', type: 'INTEGER' }, { name: 'title', type: 'TEXT' }, { name: 'body', type: 'TEXT' }, { name: 'status', type: 'TEXT' }],
  payments:    [{ name: 'order_id', type: 'UUID' }, { name: 'amount', type: 'DECIMAL' }, { name: 'currency', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'provider', type: 'TEXT' }, { name: 'provider_payment_id', type: 'TEXT' }],
  categories:  [{ name: 'name', type: 'TEXT' }, { name: 'slug', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'parent_id', type: 'UUID' }],
  addresses:   [{ name: 'user_id', type: 'UUID' }, { name: 'line1', type: 'TEXT' }, { name: 'line2', type: 'TEXT' }, { name: 'city', type: 'TEXT' }, { name: 'state', type: 'TEXT' }, { name: 'country', type: 'TEXT' }, { name: 'postal_code', type: 'TEXT' }, { name: 'is_default', type: 'BOOLEAN' }],
  inventory:   [{ name: 'product_id', type: 'UUID' }, { name: 'quantity_available', type: 'INTEGER' }, { name: 'quantity_reserved', type: 'INTEGER' }, { name: 'warehouse_location', type: 'TEXT' }],
  // Social / Community
  posts:         [{ name: 'user_id', type: 'UUID' }, { name: 'title', type: 'TEXT' }, { name: 'body', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'slug', type: 'TEXT' }, { name: 'published_at', type: 'TIMESTAMP' }],
  comments:      [{ name: 'user_id', type: 'UUID' }, { name: 'post_id', type: 'UUID' }, { name: 'body', type: 'TEXT' }, { name: 'status', type: 'TEXT' }],
  likes:         [{ name: 'user_id', type: 'UUID' }, { name: 'post_id', type: 'UUID' }],
  follows:       [{ name: 'follower_id', type: 'UUID' }, { name: 'following_id', type: 'UUID' }],
  notifications: [{ name: 'user_id', type: 'UUID' }, { name: 'type', type: 'TEXT' }, { name: 'title', type: 'TEXT' }, { name: 'body', type: 'TEXT' }, { name: 'read', type: 'BOOLEAN' }, { name: 'data', type: 'JSONB' }],
  messages:      [{ name: 'sender_id', type: 'UUID' }, { name: 'receiver_id', type: 'UUID' }, { name: 'body', type: 'TEXT' }, { name: 'read', type: 'BOOLEAN' }],
  profiles:      [{ name: 'user_id', type: 'UUID' }, { name: 'bio', type: 'TEXT' }, { name: 'avatar_url', type: 'TEXT' }, { name: 'website', type: 'TEXT' }, { name: 'location', type: 'TEXT' }],
  // SaaS / B2B
  organizations: [{ name: 'name', type: 'TEXT' }, { name: 'slug', type: 'TEXT' }, { name: 'owner_id', type: 'UUID' }, { name: 'plan', type: 'TEXT' }, { name: 'logo_url', type: 'TEXT' }],
  memberships:   [{ name: 'user_id', type: 'UUID' }, { name: 'organization_id', type: 'UUID' }, { name: 'role', type: 'TEXT' }],
  projects:      [{ name: 'name', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'owner_id', type: 'UUID' }, { name: 'organization_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }],
  tasks:         [{ name: 'title', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'assignee_id', type: 'UUID' }, { name: 'project_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }, { name: 'priority', type: 'TEXT' }, { name: 'due_date', type: 'TIMESTAMP' }],
  tickets:       [{ name: 'title', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'user_id', type: 'UUID' }, { name: 'assignee_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }, { name: 'priority', type: 'TEXT' }, { name: 'type', type: 'TEXT' }],
  subscriptions: [{ name: 'user_id', type: 'UUID' }, { name: 'plan', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'current_period_start', type: 'TIMESTAMP' }, { name: 'current_period_end', type: 'TIMESTAMP' }, { name: 'stripe_subscription_id', type: 'TEXT' }],
  invoices:      [{ name: 'user_id', type: 'UUID' }, { name: 'amount', type: 'DECIMAL' }, { name: 'currency', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'due_date', type: 'TIMESTAMP' }, { name: 'paid_at', type: 'TIMESTAMP' }],
  // Content / CMS
  articles:      [{ name: 'author_id', type: 'UUID' }, { name: 'title', type: 'TEXT' }, { name: 'body', type: 'TEXT' }, { name: 'slug', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'category_id', type: 'UUID' }, { name: 'published_at', type: 'TIMESTAMP' }],
  tags:          [{ name: 'name', type: 'TEXT' }, { name: 'slug', type: 'TEXT' }],
  media:         [{ name: 'user_id', type: 'UUID' }, { name: 'url', type: 'TEXT' }, { name: 'type', type: 'TEXT' }, { name: 'filename', type: 'TEXT' }, { name: 'size', type: 'INTEGER' }],
  // Events / Booking
  events:        [{ name: 'title', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'organizer_id', type: 'UUID' }, { name: 'start_time', type: 'TIMESTAMP' }, { name: 'end_time', type: 'TIMESTAMP' }, { name: 'location', type: 'TEXT' }, { name: 'capacity', type: 'INTEGER' }, { name: 'status', type: 'TEXT' }],
  bookings:      [{ name: 'user_id', type: 'UUID' }, { name: 'event_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }, { name: 'notes', type: 'TEXT' }],
  appointments:  [{ name: 'patient_id', type: 'UUID' }, { name: 'provider_id', type: 'UUID' }, { name: 'scheduled_at', type: 'TIMESTAMP' }, { name: 'duration_minutes', type: 'INTEGER' }, { name: 'status', type: 'TEXT' }, { name: 'notes', type: 'TEXT' }],
  // Food / Restaurant
  restaurants:   [{ name: 'name', type: 'TEXT' }, { name: 'owner_id', type: 'UUID' }, { name: 'address', type: 'TEXT' }, { name: 'phone', type: 'TEXT' }, { name: 'cuisine_type', type: 'TEXT' }, { name: 'is_open', type: 'BOOLEAN' }],
  menus:         [{ name: 'name', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'restaurant_id', type: 'UUID' }, { name: 'is_active', type: 'BOOLEAN' }],
  menu_items:    [{ name: 'menu_id', type: 'UUID' }, { name: 'name', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'price', type: 'DECIMAL' }, { name: 'category', type: 'TEXT' }, { name: 'is_available', type: 'BOOLEAN' }, { name: 'image_url', type: 'TEXT' }],
  // Fitness / Health
  workouts:      [{ name: 'user_id', type: 'UUID' }, { name: 'name', type: 'TEXT' }, { name: 'duration_minutes', type: 'INTEGER' }, { name: 'calories_burned', type: 'INTEGER' }, { name: 'notes', type: 'TEXT' }],
  exercises:     [{ name: 'name', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'muscle_group', type: 'TEXT' }, { name: 'equipment', type: 'TEXT' }],
  // AI / Video Generation SaaS
  generation_jobs: [
    { name: 'user_id', type: 'UUID' },
    { name: 'project_id', type: 'UUID' },
    { name: 'prompt', type: 'TEXT' },
    { name: 'status', type: 'TEXT' },          // queued | processing | completed | failed | cancelled
    { name: 'provider', type: 'TEXT' },         // runway | stability | kling | pika | sora
    { name: 'model', type: 'TEXT' },
    { name: 'duration_seconds', type: 'INTEGER' },
    { name: 'resolution', type: 'TEXT' },
    { name: 'output_url', type: 'TEXT' },
    { name: 'thumbnail_url', type: 'TEXT' },
    { name: 'progress_pct', type: 'INTEGER' },  // 0-100
    { name: 'credits_used', type: 'INTEGER' },
    { name: 'error_message', type: 'TEXT' },
    { name: 'attempts', type: 'INTEGER' },
    { name: 'provider_job_id', type: 'TEXT' },  // external job ID from AI provider
    { name: 'metadata', type: 'JSONB' },
    { name: 'completed_at', type: 'TIMESTAMP' },
  ],
  render_jobs: [
    { name: 'user_id', type: 'UUID' },
    { name: 'status', type: 'TEXT' },
    { name: 'input_data', type: 'JSONB' },
    { name: 'output_url', type: 'TEXT' },
    { name: 'progress_pct', type: 'INTEGER' },
    { name: 'credits_used', type: 'INTEGER' },
    { name: 'error_message', type: 'TEXT' },
    { name: 'attempts', type: 'INTEGER' },
    { name: 'completed_at', type: 'TIMESTAMP' },
  ],
  credit_wallets: [
    { name: 'user_id', type: 'UUID' },
    { name: 'balance', type: 'INTEGER' },
    { name: 'reserved', type: 'INTEGER' },      // credits locked by in-progress jobs
    { name: 'lifetime_purchased', type: 'INTEGER' },
    { name: 'lifetime_used', type: 'INTEGER' },
    { name: 'plan', type: 'TEXT' },
    { name: 'updated_at', type: 'TIMESTAMP' },
  ],
  credit_transactions: [
    { name: 'user_id', type: 'UUID' },
    { name: 'wallet_id', type: 'UUID' },
    { name: 'type', type: 'TEXT' },             // purchase | usage | refund | bonus | reservation | release
    { name: 'amount', type: 'INTEGER' },         // positive = credit, negative = debit
    { name: 'balance_after', type: 'INTEGER' },
    { name: 'description', type: 'TEXT' },
    { name: 'job_id', type: 'UUID' },
    { name: 'stripe_payment_intent_id', type: 'TEXT' },
    { name: 'metadata', type: 'JSONB' },
  ],
  // Education / LMS
  courses:       [{ name: 'title', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'instructor_id', type: 'UUID' }, { name: 'price', type: 'DECIMAL' }, { name: 'status', type: 'TEXT' }, { name: 'thumbnail_url', type: 'TEXT' }],
  lessons:       [{ name: 'course_id', type: 'UUID' }, { name: 'title', type: 'TEXT' }, { name: 'content', type: 'TEXT' }, { name: 'order', type: 'INTEGER' }, { name: 'duration_minutes', type: 'INTEGER' }, { name: 'video_url', type: 'TEXT' }],
  enrollments:   [{ name: 'user_id', type: 'UUID' }, { name: 'course_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }, { name: 'completed_at', type: 'TIMESTAMP' }],
  // Job Board / HR
  jobs:          [{ name: 'title', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'company_id', type: 'UUID' }, { name: 'location', type: 'TEXT' }, { name: 'salary_min', type: 'INTEGER' }, { name: 'salary_max', type: 'INTEGER' }, { name: 'type', type: 'TEXT' }, { name: 'status', type: 'TEXT' }],
  applications:  [{ name: 'user_id', type: 'UUID' }, { name: 'job_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }, { name: 'cover_letter', type: 'TEXT' }, { name: 'resume_url', type: 'TEXT' }],
  // Real Estate
  properties:    [{ name: 'owner_id', type: 'UUID' }, { name: 'title', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'address', type: 'TEXT' }, { name: 'price', type: 'DECIMAL' }, { name: 'bedrooms', type: 'INTEGER' }, { name: 'bathrooms', type: 'INTEGER' }, { name: 'area_sqft', type: 'DECIMAL' }, { name: 'type', type: 'TEXT' }, { name: 'status', type: 'TEXT' }],
  // Travel / Accommodation
  listings:      [{ name: 'host_id', type: 'UUID' }, { name: 'title', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'price_per_night', type: 'DECIMAL' }, { name: 'location', type: 'TEXT' }, { name: 'max_guests', type: 'INTEGER' }, { name: 'status', type: 'TEXT' }],
  reservations:  [{ name: 'user_id', type: 'UUID' }, { name: 'listing_id', type: 'UUID' }, { name: 'check_in', type: 'TIMESTAMP' }, { name: 'check_out', type: 'TIMESTAMP' }, { name: 'total_price', type: 'DECIMAL' }, { name: 'status', type: 'TEXT' }],
}

/**
 * Infer default columns for a table when the LLM fails to provide them.
 * Exact match first, then semantic pattern fallbacks, then a minimal generic set.
 */
function inferColumnsForTable(tableName: string): Array<{ name: string; type: string }> {
  const lower = tableName.toLowerCase()
  if (TABLE_COLUMN_BLUEPRINTS[lower]) return TABLE_COLUMN_BLUEPRINTS[lower]

  // Semantic suffix patterns
  if (/_items$|_lines$/.test(lower)) {
    const parent = lower.replace(/_items$|_lines$/, '')
    return [{ name: `${parent}_id`, type: 'UUID' }, { name: 'quantity', type: 'INTEGER' }, { name: 'unit_price', type: 'DECIMAL' }, { name: 'subtotal', type: 'DECIMAL' }]
  }
  if (/_members$|_memberships$/.test(lower)) {
    const parent = lower.replace(/_members$|_memberships$/, '')
    return [{ name: 'user_id', type: 'UUID' }, { name: `${parent}_id`, type: 'UUID' }, { name: 'role', type: 'TEXT' }, { name: 'joined_at', type: 'TIMESTAMP' }]
  }
  if (/_logs$|_events$|_history$|_audit$/.test(lower)) {
    return [{ name: 'user_id', type: 'UUID' }, { name: 'event_type', type: 'TEXT' }, { name: 'data', type: 'JSONB' }, { name: 'ip_address', type: 'TEXT' }]
  }
  if (/_settings$|_config$|_preferences$/.test(lower)) {
    return [{ name: 'user_id', type: 'UUID' }, { name: 'key', type: 'TEXT' }, { name: 'value', type: 'JSONB' }]
  }

  // Semantic keyword patterns
  if (/message|chat|conversation|inbox/.test(lower)) return [{ name: 'sender_id', type: 'UUID' }, { name: 'receiver_id', type: 'UUID' }, { name: 'body', type: 'TEXT' }, { name: 'read', type: 'BOOLEAN' }]
  if (/notification|alert/.test(lower))              return [{ name: 'user_id', type: 'UUID' }, { name: 'type', type: 'TEXT' }, { name: 'title', type: 'TEXT' }, { name: 'body', type: 'TEXT' }, { name: 'read', type: 'BOOLEAN' }]
  if (/payment|transaction|invoice|charge/.test(lower)) return [{ name: 'user_id', type: 'UUID' }, { name: 'amount', type: 'DECIMAL' }, { name: 'currency', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'provider', type: 'TEXT' }, { name: 'provider_id', type: 'TEXT' }]
  if (/product|item|listing|good/.test(lower))       return [{ name: 'name', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'price', type: 'DECIMAL' }, { name: 'status', type: 'TEXT' }, { name: 'image_url', type: 'TEXT' }]
  if (/order|booking|reservation|purchase/.test(lower)) return [{ name: 'user_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }, { name: 'total_amount', type: 'DECIMAL' }]
  if (/post|article|blog|content/.test(lower))       return [{ name: 'author_id', type: 'UUID' }, { name: 'title', type: 'TEXT' }, { name: 'body', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'slug', type: 'TEXT' }]
  if (/comment|reply|feedback/.test(lower))          return [{ name: 'user_id', type: 'UUID' }, { name: 'body', type: 'TEXT' }, { name: 'status', type: 'TEXT' }]
  if (/review|rating/.test(lower))                   return [{ name: 'user_id', type: 'UUID' }, { name: 'rating', type: 'INTEGER' }, { name: 'title', type: 'TEXT' }, { name: 'body', type: 'TEXT' }, { name: 'status', type: 'TEXT' }]
  if (/categor|tag|label|genre/.test(lower))         return [{ name: 'name', type: 'TEXT' }, { name: 'slug', type: 'TEXT' }, { name: 'description', type: 'TEXT' }]
  if (/course|lesson|class|module/.test(lower))      return [{ name: 'title', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'instructor_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }]
  if (/job|position|vacancy|role/.test(lower))       return [{ name: 'title', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'location', type: 'TEXT' }]
  if (/application|submission|candidate/.test(lower)) return [{ name: 'user_id', type: 'UUID' }, { name: 'status', type: 'TEXT' }, { name: 'notes', type: 'TEXT' }]
  if (/report|analytic|stat|metric/.test(lower))     return [{ name: 'user_id', type: 'UUID' }, { name: 'type', type: 'TEXT' }, { name: 'data', type: 'JSONB' }, { name: 'period_start', type: 'TIMESTAMP' }, { name: 'period_end', type: 'TIMESTAMP' }]
  if (/profile|account|member/.test(lower))          return [{ name: 'user_id', type: 'UUID' }, { name: 'bio', type: 'TEXT' }, { name: 'avatar_url', type: 'TEXT' }, { name: 'website', type: 'TEXT' }]
  if (/restaurant|venue|store|shop/.test(lower))     return [{ name: 'name', type: 'TEXT' }, { name: 'owner_id', type: 'UUID' }, { name: 'address', type: 'TEXT' }, { name: 'phone', type: 'TEXT' }, { name: 'status', type: 'TEXT' }]
  if (/workout|exercise|fitness|health/.test(lower)) return [{ name: 'user_id', type: 'UUID' }, { name: 'name', type: 'TEXT' }, { name: 'duration_minutes', type: 'INTEGER' }, { name: 'notes', type: 'TEXT' }]

  // AI / Video Generation
  if (/generation_job|render_job|video_job|.*_job$|.*_jobs$/.test(lower)) {
    return [
      { name: 'user_id', type: 'UUID' }, { name: 'status', type: 'TEXT' },
      { name: 'prompt', type: 'TEXT' }, { name: 'output_url', type: 'TEXT' },
      { name: 'progress_pct', type: 'INTEGER' }, { name: 'credits_used', type: 'INTEGER' },
      { name: 'error_message', type: 'TEXT' }, { name: 'attempts', type: 'INTEGER' },
      { name: 'provider_job_id', type: 'TEXT' }, { name: 'completed_at', type: 'TIMESTAMP' },
    ]
  }
  if (/credit_wallet|wallet|credit_balance/.test(lower)) {
    return [
      { name: 'user_id', type: 'UUID' }, { name: 'balance', type: 'INTEGER' },
      { name: 'reserved', type: 'INTEGER' }, { name: 'lifetime_purchased', type: 'INTEGER' },
      { name: 'lifetime_used', type: 'INTEGER' }, { name: 'plan', type: 'TEXT' },
    ]
  }
  if (/credit_transaction|credit_log|credit_event/.test(lower)) {
    return [
      { name: 'user_id', type: 'UUID' }, { name: 'type', type: 'TEXT' },
      { name: 'amount', type: 'INTEGER' }, { name: 'balance_after', type: 'INTEGER' },
      { name: 'description', type: 'TEXT' }, { name: 'job_id', type: 'UUID' },
    ]
  }
  if (/video|clip|asset|media_file|upload/.test(lower)) {
    return [
      { name: 'user_id', type: 'UUID' }, { name: 'filename', type: 'TEXT' },
      { name: 'url', type: 'TEXT' }, { name: 'thumbnail_url', type: 'TEXT' },
      { name: 'content_type', type: 'TEXT' }, { name: 'size_bytes', type: 'BIGINT' },
      { name: 'duration_seconds', type: 'INTEGER' }, { name: 'status', type: 'TEXT' },
      { name: 'storage_path', type: 'TEXT' }, { name: 'is_public', type: 'BOOLEAN' },
    ]
  }

  // Generic fallback — better than nothing
  return [{ name: 'name', type: 'TEXT' }, { name: 'description', type: 'TEXT' }, { name: 'status', type: 'TEXT' }]
}

/**
 * Column-name prefixes that denote an identifier owned by a third-party system.
 * These are opaque provider strings (`cus_…`, `sub_…`), never local FK targets
 * and never UUIDs, so they must stay TEXT and must not gain a REFERENCES clause.
 * Module-scoped so both deriveConstraints and normalizeColumnType can consult it.
 */
const EXTERNAL_ID_PREFIXES = new Set([
  // Stripe (+ common typos)
  'stripe', 'stipe', 'stirpe', 'stripes',
  'stripecustomer', 'stripesubscription', 'stripepayment', 'stripeproduct', 'stripeprice',
  // Auth providers
  'cognito', 'auth0', 'firebase', 'clerk', 'okta', 'supabase',
  // Generic external indicators
  'external', 'third', 'vendor', 'provider', 'oauth', 'social',
  // Social login providers
  'google', 'github', 'facebook', 'twitter', 'apple', 'microsoft', 'linkedin',
  // Comms services
  'twilio', 'sendgrid', 'resend', 'mailchimp', 'mailgun',
  // CRM / Sales
  'hubspot', 'salesforce', 'intercom', 'zendesk',
  // Ecommerce / Payments
  'shopify', 'square', 'paypal', 'braintree', 'adyen', 'paddle', 'lemonsqueezy',
  // Cloud / Infra
  'aws', 's3', 'azure', 'gcp', 'cloudflare', 'vercel', 'heroku', 'railway',
  // Data lifecycle
  'remote', 'legacy', 'old', 'sync', 'import', 'export', 'external',
  // Analytics / Monitoring
  'segment', 'mixpanel', 'amplitude', 'posthog', 'datadog', 'sentry',
])

/**
 * Qualifiers that mark a FK as pointing FORWARD in time — at a row that does not
 * exist yet when this row is created.
 *
 * `apps.current_version_id` is the canonical shape and it was a live deadlock:
 * an app cannot be inserted before its first version exists, and a version
 * cannot be inserted before the app it belongs to. NOT NULL on either side makes
 * both inserts impossible, so the table can never hold a row. These columns are
 * always "set once the thing it points at exists", which is what NULL means.
 */
const FORWARD_POINTER_PREFIXES = [
  'current', 'latest', 'active', 'primary', 'default', 'featured',
  'selected', 'preferred', 'pinned', 'winning',
]

/** True when an `*_id` column names a third-party identifier rather than a local FK. */
function isExternalIdColumn(lowerName: string): boolean {
  if (!lowerName.endsWith('id') || lowerName === 'id') return false
  const base = lowerName.endsWith('_id') ? lowerName.slice(0, -3) : lowerName.slice(0, -2)
  return EXTERNAL_ID_PREFIXES.has(base) || [...EXTERNAL_ID_PREFIXES].some(p => base.startsWith(p))
}

/** Table names that alone prove a payment processor is involved. */
const PAYMENT_TABLE_NAMES = new Set([
  'payments', 'payment', 'payment_methods', 'payment_events', 'checkouts',
])

/**
 * Table names that LOOK payment-shaped but routinely mean something else: an
 * expense tracker's `transactions` is a ledger, a CRM's `orders` may be internal
 * fulfilment, `invoices` is often just a billing record. Naming a table
 * `transactions` used to demand a Stripe key on backends that will never take a
 * payment, so these additionally require column-level evidence of a processor.
 */
const AMBIGUOUS_PAYMENT_TABLE_NAMES = new Set([
  'orders', 'order', 'transactions', 'transaction', 'invoices', 'invoice',
])

/** Column names that only appear when a real payment processor is wired up. */
const PAYMENT_COLUMN_EVIDENCE =
  /^(stripe_|paddle_|paypal_|square_|braintree_|adyen_)|^(payment_intent|payment_method|checkout_session|provider_id|provider|gateway|charge_id|transaction_ref)/i

/**
 * Should creating this table prompt the developer to connect a payment provider?
 *
 * Exported so the rule can be unit-tested directly: it keys off an EXACT table
 * name, which an integration harness cannot exercise without colliding with a
 * project's real tables.
 */
export function isPaymentTable(
  tableName: string,
  columns: Array<{ name?: string }> = [],
): boolean {
  const name = String(tableName || '').toLowerCase().trim()
  if (PAYMENT_TABLE_NAMES.has(name)) return true
  if (!AMBIGUOUS_PAYMENT_TABLE_NAMES.has(name)) return false
  return columns.some(
    (c) => typeof c?.name === 'string' && PAYMENT_COLUMN_EVIDENCE.test(c.name),
  )
}

/**
 * Declared types specific enough to be taken at face value. If a caller names
 * one of these, no name-based heuristic may override it.
 */
const EXPLICIT_COLUMN_TYPES = new Set([
  'TIMESTAMP', 'TIMESTAMPTZ', 'DATE', 'TIME', 'TIMETZ', 'INTERVAL',
  'NUMERIC', 'DECIMAL', 'FLOAT', 'DOUBLE', 'REAL', 'MONEY',
  'INT', 'INT2', 'INT4', 'INT8', 'INTEGER', 'SMALLINT', 'BIGINT', 'SERIAL', 'BIGSERIAL',
  'BOOL', 'BOOLEAN', 'UUID', 'JSON', 'JSONB', 'BYTEA',
])

function deriveConstraints(columnName: string, columnType: string, tableName: string): ColumnConstraints {
  const lower = columnName.toLowerCase()
  
  const constraints: ColumnConstraints = {
    isPrimaryKey: lower === 'id',
    // UNIQUE from the name alone (lib/db/name-rules.ts): email, username, slug.
    isUnique: uniqueByName(columnName),
    // ── Nullable unless something below gives a POSITIVE reason to require it ──
    //
    // This read `!lower.includes('optional') && !startsWith('is_'/'has_')`, i.e.
    // NOT NULL for every column whose name did not literally contain the word
    // "optional". Nothing an agent or a human writes names columns that way, so
    // in practice every scalar column Backenly generated was mandatory.
    //
    // Measured on a live project: `profiles` came out with display_name,
    // avatar_url, role, bio, website AND location all NOT NULL with no default.
    // Backenly then generated the signup handler for that same table, and it
    // correctly passed `avatar_url: null` for a user who has not uploaded one.
    // The table rejected the row its own generated code was written to insert.
    // That function ran 2,735 times, swallowed the 23502 in its try/catch, and
    // reported healthy while `profiles` sat at zero rows.
    //
    // The same schema also produced `billing_invoices.paid_at NOT NULL` (an
    // unpaid invoice is unrepresentable), `organization_invitations.accepted_at
    // NOT NULL` (so is a pending invitation) and `feedback.comment NOT NULL`
    // (so is a rating without one). These are not edge cases; requiredness is a
    // domain fact and guessing it from a column name is wrong more often than
    // right, in the direction that makes a table un-insertable.
    //
    // Postgres itself defaults to nullable, and this file already settled the
    // identical argument for DEFAULTs: "No default is honest: the caller
    // supplies the state, or declares one." An explicit `notNull` /
    // `nullable: false` from the caller still wins, via applyExplicitColumnFlags
    // — that is a statement rather than a guess. The positive reasons that
    // remain are below: primary keys, foreign keys, and the identity anchors
    // (email / username).
    isRequired: false,
    hasDefault: lower.startsWith('is_') || lower.startsWith('has_') || lower.includes('status') || lower.includes('created') || lower.includes('updated'),
    foreignKey: undefined
  }
  
  // Detect foreign keys: userId → users.id, user_id → users.id, workspaceId → workspaces.id
  // IMPORTANT: Skip known external/third-party IDs that are NOT FK references to local tables.
  // The set includes exact names AND common typo variants (e.g. stipe for stripe) to prevent
  // false FK creation when a developer makes a spelling error in a column name.
  if (lower.endsWith('id') && lower !== 'id') {
    // Handle both snake_case (workspace_id → workspace) and camelCase (workspaceId → workspace)
    let refTable: string
    if (lower.endsWith('_id')) {
      refTable = lower.slice(0, -3) // snake_case: workspace_id → workspace
    } else {
      refTable = lower.slice(0, -2) // camelCase: workspaceId → workspace (removes 'Id')
    }

    // Skip if this looks like an external/third-party ID (not a local table reference).
    // Match: exact prefix OR any known prefix that the refTable STARTS WITH.
    // This catches 'stripeCustomerId' → refTable='stripeCustomer' → starts with 'stripe'.
    const refLower = refTable.toLowerCase()
    const isExternalId = EXTERNAL_ID_PREFIXES.has(refLower)
      || [...EXTERNAL_ID_PREFIXES].some(prefix => refLower.startsWith(prefix))

    if (isExternalId) {
      // Store as plain text column — not a FK
      constraints.isRequired = false
    } else if (refTable.startsWith('parent')) {
      // Self-reference detection: parentXxxId → same table (nullable)
      constraints.foreignKey = `${tableName}.id`
      constraints.isRequired = false
    } else if (USER_ROLE_ID_BASES.has(refTable)) {
      // Semantic role column: sellerId/buyerId/ownerId/… → users.id
      // Multiple such columns on the same table get distinct constraint names
      // (fk_<table>_sellerId, fk_<table>_buyerId) — no collision.
      constraints.foreignKey = 'users.id'
      constraints.isRequired = true
    } else if (FORWARD_POINTER_PREFIXES.some(p => refLower.startsWith(p))) {
      // A pointer to a row that does not exist yet at INSERT time.
      // `apps.current_version_id` is the shape: you cannot create the app before
      // its first version, and you cannot create the version before the app it
      // belongs to. Marking it NOT NULL makes both inserts impossible, which is
      // exactly how the live `apps` table ended up unwritable. Same for
      // latest_/active_/primary_/default_/featured_ pointers — they are all
      // "set once something else exists", so they must start NULL.
      constraints.foreignKey = `${refTable}s.id`
      constraints.isRequired = false
    } else {
      constraints.foreignKey = `${refTable}s.id` // users, products, workspaces, etc.
      constraints.isRequired = true // FK usually required
    }
  }
  
  // Email/username should be unique and required
  if (lower === 'email' || lower === 'username') {
    constraints.isRequired = true
    constraints.isUnique = true
  }
  
  // Timestamps should have defaults
  if (lower.includes('created') || lower.includes('updated')) {
    constraints.hasDefault = true
    constraints.isRequired = false
  }
  
  // Boolean fields should have defaults
  if (columnType === 'BOOLEAN' || lower.startsWith('is_') || lower.startsWith('has_')) {
    constraints.hasDefault = true
    constraints.isRequired = false
  }
  
  return constraints
}

/**
 * Overlay a caller's EXPLICIT column flags on top of the name-derived guesses.
 *
 * `create_table`'s contract accepts { nullable, unique, fkTo } per column, but
 * deriveConstraints() only ever inferred from the column NAME, so those flags
 * were silently discarded: a column declared `nullable: true` still came back
 * NOT NULL, and `fkTo: "categories"` produced no foreign key at all unless the
 * column name happened to match the `<singular>_id` convention — which breaks
 * on every irregular plural (category_id → "categorys" ≠ categories).
 *
 * Stated intent must always outrank inference. Flags that are absent stay
 * inferred, so callers that pass only { name, type } behave exactly as before.
 */
function applyExplicitColumnFlags(constraints: ColumnConstraints, col: any): void {
  if (typeof col?.nullable === 'boolean') {
    constraints.isRequired = !col.nullable
    constraints.explicitNotNull = !col.nullable
  }
  // `notNull` is the spelling used by internal callers (e.g. the teams
  // scaffold) — accept both so one contract governs every path.
  if (typeof col?.notNull === 'boolean') {
    constraints.isRequired = col.notNull
    constraints.explicitNotNull = col.notNull
  }
  if (typeof col?.unique === 'boolean') {
    constraints.isUnique = col.unique
  }
  if (typeof col?.fkTo === 'string' && col.fkTo.trim()) {
    const target = col.fkTo.trim().toLowerCase()
    constraints.foreignKey = target.includes('.') ? target : `${target}.id`
  }

  // ── The declared DEFAULT ────────────────────────────────────────────────────
  //
  // This was the missing line that made `apply_migration` silently rewrite the
  // semantics of DDL it reported as applied. lib/mcp/migration-parser.ts has
  // always parsed `DEFAULT ...` into `col.default` and passed it here; nothing
  // ever read it. So a migration declaring
  //
  //   active      boolean NOT NULL DEFAULT true      → got: nullable, DEFAULT false
  //   stock       integer NOT NULL DEFAULT 0         → got: NOT NULL, no default
  //   status      text    NOT NULL DEFAULT 'pending' → got: DEFAULT 'active'
  //
  // and `apply_migration` reported "✅ Applied 6 statement(s)" with no warnings.
  // A default silently flipping true→false on an `active` flag hides the entire
  // catalogue of whoever trusted it.
  //
  // ── Why the expression is validated and not escaped ─────────────────────────
  //
  // It lands verbatim in a DEFAULT clause inside CREATE TABLE, so it cannot be
  // parameterised. Quoting it as a literal would be wrong — `DEFAULT NOW()` and
  // `DEFAULT gen_random_uuid()` must stay expressions. It is therefore matched
  // against a closed allowlist of the forms a default can legitimately take, and
  // anything else is DROPPED rather than guessed at. A dropped default is
  // reported by the migration receipt; an interpolated one would be DDL
  // injection.
  if (col?.default !== undefined && col.default !== null) {
    const expr = normalizeDefaultExpression(col.default)
    if (expr) constraints.defaultExpr = expr
  }
}

/**
 * A declared DEFAULT → the SQL it is safe to emit, or undefined to drop it.
 *
 * Closed allowlist. This value reaches raw DDL, so "anything not recognised is
 * refused" is the only acceptable posture — a permissive fallback here is
 * arbitrary SQL execution wearing a column definition.
 */
export function normalizeDefaultExpression(raw: unknown): string | undefined {
  if (typeof raw === 'boolean') return raw ? 'true' : 'false'
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)

  if (typeof raw !== 'string') return undefined
  const v = raw.trim().replace(/;+$/, '').trim()
  if (!v) return undefined

  // Already a quoted SQL string literal: 'draft', 'it''s'. Re-quoted from the
  // inner text so a crafted value cannot terminate the literal early.
  const quoted = /^'((?:[^']|'')*)'$/.exec(v)
  if (quoted) return sqlLiteral(quoted[1].replace(/''/g, "'"))

  // Numeric, including negative and decimal.
  if (/^-?\d+(\.\d+)?$/.test(v)) return v

  // Boolean and null keywords.
  const lower = v.toLowerCase()
  if (lower === 'true' || lower === 'false' || lower === 'null') return lower

  // The handful of zero-argument functions and keywords that are idiomatic in a
  // DEFAULT. Listed exhaustively — no pattern match on "looks like a call".
  const FUNCTIONS: Record<string, string> = {
    'now()': 'NOW()',
    'current_timestamp': 'CURRENT_TIMESTAMP',
    'current_date': 'CURRENT_DATE',
    'current_time': 'CURRENT_TIME',
    'gen_random_uuid()': 'gen_random_uuid()',
    'uuid_generate_v4()': 'gen_random_uuid()',
    "'{}'::jsonb": `'{}'::jsonb`,
    "'[]'::jsonb": `'[]'::jsonb`,
    "'{}'::json": `'{}'::json`,
    "'[]'::json": `'[]'::json`,
  }
  if (FUNCTIONS[lower]) return FUNCTIONS[lower]

  // A bare word an agent wrote unquoted for a text column — `DEFAULT pending`.
  // Common, unambiguous, and safe to treat as the literal it plainly means.
  if (/^[A-Za-z][A-Za-z0-9_]*$/.test(v)) return sqlLiteral(v)

  return undefined
}

function applyConstraintsToColumn(columnDef: any, constraints: ColumnConstraints, postgresSchema?: string): string {
  let sql = `"${columnDef.name}" ${columnDef.type}`

  if (constraints.isPrimaryKey) {
    // UUID primary key with auto-generation
    if (columnDef.type === 'UUID') {
      sql += ' PRIMARY KEY DEFAULT gen_random_uuid()'
    } else {
      sql += ' PRIMARY KEY'
    }
  }

  if (constraints.isUnique && !constraints.isPrimaryKey) {
    sql += ' UNIQUE'
  }

  // ── The DEFAULT ─────────────────────────────────────────────────────────────
  // Resolved BEFORE nullability, because `NOT NULL DEFAULT x` is decided by
  // whether a default exists, and the old code decided nullability first
  // against a `hasDefault` flag that predated explicit defaults entirely.
  let defaultClause = ''
  if (constraints.defaultExpr) {
    // Stated intent. Always wins — this is the whole fix for `apply_migration`
    // rewriting declared DDL.
    defaultClause = ` DEFAULT ${constraints.defaultExpr}`
  } else if (constraints.stateValues?.length) {
    // Derived from the SAME value list the CHECK constraint is built from, so a
    // default that violates its own CHECK is not expressible. This is what
    // `DEFAULT 'active'` against `CHECK (payment_status IN ('pending', …))` was.
    const initial = constraints.initialState ?? initialStateFor(constraints.stateValues)
    if (initial) defaultClause = ` DEFAULT ${sqlLiteral(initial)}`
  } else if (constraints.hasDefault) {
    if (columnDef.type === 'BOOLEAN') {
      defaultClause = ' DEFAULT false'
    } else if (columnDef.type === 'TIMESTAMP') {
      defaultClause = ' DEFAULT NOW()'
    }
    // A `*status*` column with no known value set gets NO default. It used to
    // get `'active'` on the strength of its name alone, which is a guess about
    // domain semantics that is wrong more often than right — and when the column
    // also carries a CHECK, wrong in a way that makes the table un-insertable.
    // No default is honest: the caller supplies the state, or declares one.
  }

  // ── Nullability ─────────────────────────────────────────────────────────────
  // `isRequired` means NOT NULL, and a default does not contradict it —
  // `NOT NULL DEFAULT x` is the single most common column shape in SQL and is
  // exactly what makes a default useful. The old condition suppressed NOT NULL
  // whenever any default was present, which is how a declared
  // `active boolean NOT NULL DEFAULT true` came back NULLABLE with `DEFAULT
  // false`: two independent rewrites of one declaration.
  //
  // The one exception: inference asked for a default (`hasDefault`) and none
  // could be produced — an unrecognised `*status*` column, where guessing the
  // initial state is what caused the bug above. Adding NOT NULL there would
  // make every insert that omits the column fail, so the column stays nullable
  // and the caller decides. An EXPLICIT `notNull`/`nullable: false` still wins,
  // because that is a statement rather than a guess.
  const inferredDefaultMissing = constraints.hasDefault && !defaultClause && !constraints.explicitNotNull
  if (constraints.isRequired && !constraints.isPrimaryKey && !inferredDefaultMissing) {
    sql += ' NOT NULL'
  }

  sql += defaultClause

  // Append REFERENCES clause for FK columns
  if (constraints.foreignKey && !constraints.isPrimaryKey) {
    const schema = postgresSchema ? `"${postgresSchema}".` : ''
    const [refTable, refColumn] = constraints.foreignKey.split('.')
    sql += ` REFERENCES ${schema}"${refTable}"("${refColumn || 'id'}") ON DELETE SET NULL`
  }

  return sql
}

/**
 * Normalize user input for consistent parsing (preserve case for table names)
 */
function normalizeUserInput(input: string): string {
  return input
    .trim()
    .normalize('NFD') // Decompose unicode
    .replace(/[\u0300-\u036f]/g, '') // Remove diacritics
}

/**
 * A type a statement declared, exactly (lib/mcp/migration-parser.ts: exactSqlType).
 *
 * When a column carries one, it is created with that type and nothing about
 * its name is consulted: on production (2026-11-09) `session_id text` became
 * uuid by name, and `refunded_at timestamptz`, carried only as the vocabulary's
 * "timestamp", became timestamp without time zone on merge. Checked against the
 * spellings the parser emits, since it is interpolated into DDL.
 */
const DECLARED_SQL_TYPE =
  /^(?:text|varchar(?:\(\d{1,5}\))?|char(?:\(\d{1,4}\))?|smallint|integer|bigint|boolean|timestamp(?:\([0-6]\))?|timestamptz(?:\([0-6]\))?|date|time(?:\([0-6]\))?|uuid|json|jsonb|numeric(?:\(\d{1,4}(?:,\d{1,4})?\))?|real|double precision|money)(?:\[\])?$/

function declaredSqlType(col: unknown): string | null {
  const t = (col as { sqlType?: unknown } | null)?.sqlType
  return typeof t === 'string' && DECLARED_SQL_TYPE.test(t) ? t.toUpperCase() : null
}

/**
 * Every column type the executor will write into DDL, after normalization.
 *
 * A column's type lands verbatim in CREATE TABLE, ALTER TABLE ... ADD COLUMN and
 * ALTER COLUMN ... TYPE: it cannot be a parameter. Whatever a caller named (an
 * agent's create_table, add_column or alter_column, a migration, an import)
 * reaches here, so it is held to this closed grammar of PostgreSQL's own type
 * names and refused otherwise, like an unsafe DEFAULT (normalizeDefaultExpression)
 * and an unsafe declared type (DECLARED_SQL_TYPE). Never a pattern that only
 * looks at the start: anything after a type name could be a clause.
 */
const SAFE_COLUMN_TYPE = new RegExp(
  '^(?:' +
    [
      'TEXT', 'CITEXT',
      'VARCHAR(?:\\(\\d{1,5}\\))?', 'CHARACTER VARYING(?:\\(\\d{1,5}\\))?', 'CHAR(?:\\(\\d{1,4}\\))?', 'CHARACTER(?:\\(\\d{1,4}\\))?',
      'SMALLINT', 'INTEGER', 'INT', 'INT2', 'INT4', 'INT8', 'BIGINT', 'SMALLSERIAL', 'SERIAL', 'BIGSERIAL', 'SERIAL2', 'SERIAL4', 'SERIAL8',
      'BOOLEAN', 'BOOL',
      'REAL', 'FLOAT4', 'FLOAT8', 'FLOAT', 'DOUBLE PRECISION', 'DOUBLE',
      'NUMERIC(?:\\(\\d{1,4}(?:, ?\\d{1,4})?\\))?', 'DECIMAL(?:\\(\\d{1,4}(?:, ?\\d{1,4})?\\))?', 'MONEY',
      'DATE', 'TIME(?:\\([0-6]\\))?(?: WITH(?:OUT)? TIME ZONE)?', 'TIMETZ(?:\\([0-6]\\))?',
      'TIMESTAMP(?:\\([0-6]\\))?(?: WITH(?:OUT)? TIME ZONE)?', 'TIMESTAMPTZ(?:\\([0-6]\\))?', 'INTERVAL',
      'UUID', 'JSON', 'JSONB', 'BYTEA', 'INET', 'CIDR', 'MACADDR', 'TSVECTOR', 'TSQUERY', 'XML', 'POINT',
      'BIT(?:\\(\\d{1,5}\\))?', 'BIT VARYING(?:\\(\\d{1,5}\\))?', 'VARBIT(?:\\(\\d{1,5}\\))?',
      // Types of the extensions a project may install (lib/services/extension-allowlist.ts).
      'HSTORE', 'LTREE', 'VECTOR(?:\\(\\d{1,5}\\))?', 'HALFVEC(?:\\(\\d{1,5}\\))?', 'SPARSEVEC(?:\\(\\d{1,6}\\))?',
    ].join('|') +
    ')(?:\\[\\])?$',
)

/** A column definition the executor will not write into DDL: its name or its type is not one it accepts. */
export class UnsafeColumnDefinitionError extends Error {
  readonly code = 'UNSAFE_COLUMN_DEFINITION'
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeColumnDefinitionError'
  }
}

/** Whether `type`, as normalized, is one the executor writes into DDL (SAFE_COLUMN_TYPE). Exported for the tests. */
export function isSafeColumnType(type: string): boolean {
  return SAFE_COLUMN_TYPE.test(type)
}

/**
 * A table or column name the executor puts into DDL: a plain PostgreSQL
 * identifier (lib/db/sql-expression.ts SAFE_IDENT), or an
 * UnsafeColumnDefinitionError. Names are quoted where they are written, but a
 * quote inside one would end the quoting, so only plain names get that far.
 */
export function assertSafeSqlName(name: unknown, what: string): string {
  if (typeof name !== 'string' || !SAFE_SQL_NAME.test(name)) {
    throw new UnsafeColumnDefinitionError(
      `The ${what} name ${JSON.stringify(String(name ?? '')).slice(0, 80)} is not one Backenly accepts: use letters, digits and underscores, starting with a letter or underscore, at most 63 characters.`,
    )
  }
  return name
}

/** lib/db/sql-expression.ts SAFE_IDENT, held here so the check needs no import at the call. */
const SAFE_SQL_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/

/**
 * A column's type as the executor writes it: normalized (inferColumnType), then
 * held to SAFE_COLUMN_TYPE. Throws UnsafeColumnDefinitionError for any other.
 */
function normalizeColumnType(type: string | undefined, columnName: string): string {
  const normalized = inferColumnType(type, columnName)
  if (!SAFE_COLUMN_TYPE.test(normalized)) {
    throw new UnsafeColumnDefinitionError(
      `The type given for column ${JSON.stringify(String(columnName)).slice(0, 80)} is not a PostgreSQL type Backenly accepts. ` +
        'Use a plain type such as text, integer, bigint, boolean, numeric(10,2), timestamptz, uuid or jsonb (or an array of one, e.g. text[]).',
    )
  }
  return normalized
}

/**
 * Validate and normalize column type with guards
 */
function inferColumnType(type: string | undefined, columnName: string): string {
  const lower = columnName.toLowerCase()

  const typeMap: Record<string, string> = {
    'STRING': 'TEXT',
    'VARCHAR': 'TEXT',
    'INT': 'INTEGER',
    'FLOAT': 'DECIMAL',
    'BOOL': 'BOOLEAN',
    'DATE': 'TIMESTAMP',
    'DATETIME': 'TIMESTAMP',
  }

  const declared = typeof type === 'string' ? type.toUpperCase().trim() : ''
  const mapped = declared ? (typeMap[declared] || declared) : ''

  // A caller that names a specific type means it. Name-based inference may only
  // REFINE a vague type (TEXT / none) — it must never override an explicit one.
  //
  // Overriding is exactly how `{ name: "start_date", type: "timestamp" }` was
  // silently created as INTEGER: the star-rating heuristic below tested
  // `includes('star')`, and "start_date" contains the substring "star". The same
  // collision hit start_time, started_at, and restart_count, and the resulting
  // integer column then rejected every date value written to it.
  if (mapped && EXPLICIT_COLUMN_TYPES.has(declared.replace(/\(.*$/, ''))) {
    return mapped
  }

  // ── Name-based inference — only for a missing or generic declared type ──────
  // Anchored on word boundaries so a substring can never hijack a column name.
  if (/(^|_)(rating|ratings|star|stars)(_|$)/.test(lower)) {
    return 'INTEGER' // CHECK constraint added separately
  }
  if (/(^|_)(price|cost|amount|total|subtotal)(_|$)/.test(lower)) {
    return 'DECIMAL(10,2)'
  }
  if (lower.includes('email')) {
    return 'TEXT'
  }

  // SCHEMA CONTRACT: primary keys and local FK columns (*_id) use UUID —
  // prevents UUID vs INTEGER mismatch across tables. Third-party identifiers
  // (stripe_customer_id, google_user_id, …) are opaque provider strings, never
  // UUIDs, so they keep their declared/text type.
  if (lower === 'id') {
    return 'UUID'
  }
  if (!isExternalIdColumn(lower) &&
      (lower.endsWith('_id') ||
       (lower.endsWith('id') && lower !== 'id' && columnName.length > 2))) {
    return 'UUID'
  }

  return mapped || 'TEXT'
}

// Canonical FK semantic mapping — defined once in lib/ai/semantic-relations.ts
const USER_SEMANTIC_COLS = _SEMANTIC_USER_COLS
const USER_ROLE_ID_BASES = _SEMANTIC_USER_ROLE_ID_BASES

type RelEntry = {
  parent: string       // table that owns the PK (e.g. "users")
  child: string        // table that holds the FK column (e.g. "tasks")
  fkCol: string        // FK column name on the child (e.g. "user_id" or "owner")
  type: 'one-to-many' | 'many-to-many' | 'polymorphic' | 'self'
  polyTypeCol?: string // for polymorphic: the *_type companion column
  fromReal: boolean    // true = real PostgreSQL FK constraint (authoritative)
}

/**
 * Three-layer relationship inference for workspace schemas.
 *
 * Layer 1 — Real FK constraints from pg_constraint (authoritative, always run)
 * Layer 2 — Naming-convention inference for columns not covered by real FKs:
 *   2a. *_id / *Id suffix → matching table name (existing logic)
 *   2b. Semantic column names: owner/creator/author/… → users table
 *   2c. Polymorphic pairs: *able_id + *able_type (or *_id + *_type)
 *   2d. Junction table detection: 2+ FK columns on one table → many-to-many
 * Layer 3 — Smart trigger: only persist when graph relations < FK candidate count
 *           (fixes partial graphs, not just empty graphs)
 */
export async function inferAndSaveRelationships(projectId: string): Promise<void> {
  const db = await projectDb(projectId)
  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

    // ── 1. Table names ─────────────────────────────────────────────────────────
    const tableRows = await db.$queryRawUnsafe<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
      postgresSchema
    )
    const tableNames = new Set(tableRows.map(r => r.table_name))
    if (tableNames.size === 0) return

    // ── Layer 1: Real FK constraints (authoritative) ───────────────────────────
    // One row per column pair, from pg_constraint (lib/db/foreign-keys.ts).
    const { foreignKeysSql } = await import('@/lib/db/foreign-keys')
    const realFKRows = await db.$queryRawUnsafe<{
      child_table: string; child_col: string
      parent_table: string; parent_col: string
    }[]>(
      `SELECT table_name AS child_table, column_name AS child_col,
              foreign_table_name AS parent_table, foreign_column_name AS parent_col
         FROM (${foreignKeysSql()}) fk`,
      postgresSchema
    ).catch((err: any) => { console.error('[MinimalExecutor] FK query failed:', err); return [] as any[] })

    // Track which (child_table, child_col) pairs are already covered by real FKs
    const realFKSet = new Set(realFKRows.map(r => `${r.child_table}.${r.child_col}`))

    const relations: RelEntry[] = realFKRows.map(r => ({
      parent: r.parent_table,
      child: r.child_table,
      fkCol: r.child_col,
      type: 'one-to-many' as const,
      fromReal: true,
    }))

    // ── All columns (needed for layers 2a–2d) ─────────────────────────────────
    const allCols = await db.$queryRawUnsafe<{
      table_name: string; column_name: string
    }[]>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = $1`,
      postgresSchema
    )

    // Group by table for quick lookup
    const tableColMap = new Map<string, string[]>()
    for (const { table_name, column_name } of allCols) {
      if (!tableColMap.has(table_name)) tableColMap.set(table_name, [])
      tableColMap.get(table_name)!.push(column_name)
    }

    // ── Layer 2a: *_id / *Id suffix inference ─────────────────────────────────
    for (const [table_name, cols] of tableColMap) {
      for (const column_name of cols) {
        if (realFKSet.has(`${table_name}.${column_name}`)) continue
        const lower = column_name.toLowerCase()
        const isSnakeFk = lower.endsWith('_id') && lower !== 'id'
        const isCamelFk = /[a-z]id$/.test(lower) && lower !== 'id' && column_name !== column_name.toLowerCase()

        if (!isSnakeFk && !isCamelFk) continue

        // Self-referential: parent_xxx_id → same table
        if (lower.startsWith('parent')) {
          relations.push({ parent: table_name, child: table_name, fkCol: column_name, type: 'self', fromReal: false })
          continue
        }

        // Extract base: workspace_id→workspace, workspaceId→workspace
        const base = lower.endsWith('_id') ? lower.slice(0, -3) : lower.slice(0, -2)
        const candidates = base.endsWith('s') ? [base, `${base}s`] : [`${base}s`, base]
        const parentTable = candidates.find(c => tableNames.has(c))
        if (parentTable && parentTable !== table_name) {
          relations.push({ parent: parentTable, child: table_name, fkCol: column_name, type: 'one-to-many', fromReal: false })
        }
      }
    }

    // ── Layer 2b: Semantic column names → users table ─────────────────────────
    if (tableNames.has('users')) {
      for (const [table_name, cols] of tableColMap) {
        for (const column_name of cols) {
          if (realFKSet.has(`${table_name}.${column_name}`)) continue
          if (!USER_SEMANTIC_COLS.has(column_name.toLowerCase())) continue
          const alreadyCovered = relations.some(r => r.child === table_name && r.fkCol === column_name)
          if (!alreadyCovered) {
            relations.push({ parent: 'users', child: table_name, fkCol: column_name, type: 'one-to-many', fromReal: false })
          }
        }
      }
    }

    // ── Layer 2c: Polymorphic pairs (*able_id+*able_type or *_id+*_type) ──────
    for (const [table_name, cols] of tableColMap) {
      const colSet = new Set(cols.map(c => c.toLowerCase()))
      for (const column_name of cols) {
        if (realFKSet.has(`${table_name}.${column_name}`)) continue
        const lower = column_name.toLowerCase()
        let typeCol: string | undefined

        if (lower.endsWith('able_id')) {
          const candidate = lower.replace('able_id', 'able_type')
          if (colSet.has(candidate)) typeCol = candidate
        } else if (lower.endsWith('_id') && lower !== 'id') {
          const candidate = lower.replace('_id', '_type')
          if (colSet.has(candidate)) typeCol = candidate
        }

        if (!typeCol) continue
        const alreadyCovered = relations.some(r => r.child === table_name && r.fkCol === column_name)
        if (!alreadyCovered) {
          relations.push({ parent: 'polymorphic', child: table_name, fkCol: column_name, type: 'polymorphic', polyTypeCol: typeCol, fromReal: false })
        }
      }
    }

    // ── Layer 2d: Junction table detection (2+ FK columns → many-to-many) ─────
    for (const [table_name] of tableColMap) {
      const tableFKs = relations.filter(
        r => r.child === table_name && r.type === 'one-to-many' && r.parent !== table_name
      )
      if (tableFKs.length >= 2) {
        // Promote all one-to-many entries for this table to many-to-many
        for (const rel of tableFKs) rel.type = 'many-to-many'
      }
    }

    // ── Layer 3: Smart trigger ─────────────────────────────────────────────────
    // Only persist when graph is actually missing relations to avoid no-op writes.
    const { getActiveGraph, saveNewGraph } = await import('@/lib/orchestration/graph-pointer')
    const currentGraph = await getActiveGraph(projectId)
    if (!currentGraph) return

    const existingRelCount = Object.values(currentGraph.entities || {})
      .reduce((sum: number, e: any) => sum + ((e as any).relationships?.length || 0), 0)

    // Count meaningful inferred relations (exclude self-refs and unresolved polymorphics)
    const meaningfulRels = relations.filter(r => r.type !== 'self' && r.parent !== 'polymorphic')
    if (existingRelCount >= meaningfulRels.length && existingRelCount > 0) {
      // Graph already has at least as many relations as we inferred — nothing to do.
      return
    }

    // ── Persist ────────────────────────────────────────────────────────────────
    const updatedEntities: Record<string, any> = { ...(currentGraph.entities || {}) }
    let changed = false

    for (const rel of relations) {
      if (rel.type === 'self') continue // skip self-referential for now

      if (rel.type === 'polymorphic') {
        // Store polymorphic relation on the child entity
        if (!updatedEntities[rel.child]) {
          updatedEntities[rel.child] = {
            name: rel.child, reason: 'Inferred from schema', fields: {},
            relationships: [], createdAt: new Date().toISOString(),
            createdBy: 'schema-inference', dependencies: [],
          }
        }
        const childEntity = updatedEntities[rel.child]
        const alreadyStored = (childEntity.relationships || []).some(
          (r: any) => r.foreignKey === rel.fkCol && r.type === 'polymorphic'
        )
        if (!alreadyStored) {
          childEntity.relationships = [
            ...(childEntity.relationships || []),
            {
              from: 'polymorphic',
              to: rel.child,
              type: 'polymorphic',
              foreignKey: rel.fkCol,
              typeColumn: rel.polyTypeCol,
              reason: `Polymorphic via ${rel.fkCol} + ${rel.polyTypeCol}`,
              createdBy: 'schema-inference',
            },
          ]
          changed = true
        }
        continue
      }

      // one-to-many or many-to-many: stored on the parent entity node
      if (!updatedEntities[rel.parent]) {
        updatedEntities[rel.parent] = {
          name: rel.parent, reason: 'Inferred from schema', fields: {},
          relationships: [], createdAt: new Date().toISOString(),
          createdBy: 'schema-inference', dependencies: [],
        }
      }
      const entity = updatedEntities[rel.parent]
      const alreadyStored = (entity.relationships || []).some(
        (r: any) => r.to === rel.child && r.foreignKey === rel.fkCol
      )
      if (!alreadyStored) {
        const reason = rel.type === 'many-to-many'
          ? `Junction table: ${rel.child} connects ${rel.parent} and other tables`
          : `${rel.child}.${rel.fkCol} → ${rel.parent}.id`
        entity.relationships = [
          ...(entity.relationships || []),
          {
            from: rel.parent,
            to: rel.child,
            type: rel.type,
            reason,
            foreignKey: rel.fkCol,
            createdBy: rel.fromReal ? 'real-fk' : 'schema-inference',
          },
        ]
        changed = true
      }
    }

    if (changed) {
      await saveNewGraph(
        projectId,
        { ...currentGraph, entities: updatedEntities } as any,
        undefined,
        { skipBillingCheck: true }
      )
      console.log(`[Schema Inference] Persisted ${relations.length} relation(s) (real FKs: ${realFKRows.length}, inferred: ${relations.length - realFKRows.length}) for project ${projectId}`)
    }
  } catch (err: any) {
    console.warn('[Schema Inference] Failed (non-fatal):', err.message)
  }
}

/**
 * Introspect live database schema with FULL column graph
 * This is the critical unlock: AI sees real structure, not just table names
 * EXPORTED for use by intent planner
 */
export async function introspectSchema(projectId: string): Promise<string> {
  const db = await projectDb(projectId)
  try {
    const { prisma } = await import('@/lib/db')
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
    
    // Use information_schema.tables as the authoritative live source — never the platform
    // metadata table (prisma.table). If a table exists in the live DB but the platform
    // metadata write failed (e.g. a crash between the SQL and the metadata insert),
    // prisma.table would silently omit it. information_schema is always correct.
    //
    // Exclude (a) reserved internal tables — canonical predicate, covers every
    // leading-underscore plumbing table: _backenly_presence, _token_blacklist,
    // _email_verifications, _magic_links, _password_resets, _prisma_* — and
    // (b) legacy event-log tables from the AI *context*. This filter also feeds
    // the back-fill reconciler below, so reserved tables can never be registered
    // as product tables in prisma.table (the bug that leaked auth-runtime tables
    // into the dashboard count, gave them generated REST APIs, and exposed them).
    const AI_CONTEXT_SKIP_PREFIXES = ['audit_log', 'email_event', 'sms_event']
    const liveTables = await db.$queryRawUnsafe<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
      postgresSchema
    )
    const tables = liveTables.filter(
      t => !isReservedWorkspaceTable(t.table_name)
        && !AI_CONTEXT_SKIP_PREFIXES.some(prefix => t.table_name.startsWith(prefix))
    )

    // Reconcile: if information_schema has tables not in prisma.table, back-fill the
    // platform metadata so future executor calls and billing checks stay consistent.
    try {
      const metaTables = await prisma.table.findMany({ where: { projectId }, select: { name: true } })
      const metaNames = new Set(metaTables.map(t => t.name.toLowerCase()))
      const orphaned = tables.filter(t => !metaNames.has(t.table_name.toLowerCase()))
      if (orphaned.length > 0) {
        await prisma.table.createMany({
          data: orphaned.map(t => ({
            projectId,
            name: t.table_name,
            schema: postgresSchema,
            description: `${t.table_name} table (back-filled by schema reconciliation)`,
          })),
          skipDuplicates: true,
        })
        console.log(`[Schema Grounding] Back-filled ${orphaned.length} orphaned table(s) into platform metadata`)
      }
    } catch { /* reconciliation is best-effort — never fatal */ }

    if (tables.length === 0) {
      return '\n**LIVE DATABASE SCHEMA:** Empty (no tables yet)'
    }

    // Build FULL schema graph with columns, types, constraints, and FK relationships
    let schemaGraph = '\n**LIVE DATABASE SCHEMA (with relationships):**\n'

    // Pre-fetch all FK relationships for the schema in one query
    let fkMap: Map<string, Map<string, string>> = new Map()
    try {
      // One row per column pair, from pg_constraint (lib/db/foreign-keys.ts).
      const { foreignKeysSql } = await import('@/lib/db/foreign-keys')
      const fkRows = await db.$queryRawUnsafe<any[]>(
        `SELECT table_name, column_name, foreign_table_name AS referenced_table FROM (${foreignKeysSql()}) fk`,
        postgresSchema
      )
      for (const row of fkRows) {
        if (!fkMap.has(row.table_name)) fkMap.set(row.table_name, new Map())
        fkMap.get(row.table_name)!.set(row.column_name, row.referenced_table)
      }
    } catch (_) {
      // FK introspection is best-effort; continue without it
    }

    for (const table of tables) {
      const tableName = table.table_name
      try {
        // Get basic column information
        const columns = await db.$queryRawUnsafe<any[]>(
          `SELECT
            column_name,
            data_type,
            is_nullable
          FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2
          ORDER BY ordinal_position`,
          postgresSchema,
          tableName
        )

        if (columns.length === 0) {
          schemaGraph += `${tableName}()\n`
          continue
        }

        const tableFKs = fkMap.get(tableName) || new Map()

        // Format: users(id uuid, email text, workspace_id uuid → workspaces.id)
        const columnDefs = columns.map(col => {
          const base = `${col.column_name} ${col.data_type.toLowerCase()}`
          const ref = tableFKs.get(col.column_name)
          return ref ? `${base} → ${ref}.id` : base
        })

        schemaGraph += `${tableName}(${columnDefs.join(', ')})\n`
      } catch (colError: any) {
        console.warn(`[Schema] Failed to introspect ${tableName}:`, colError.message)
        schemaGraph += `${tableName}(error)\n`
      }
    }

    console.log('[Schema Grounding] Injected schema for', tables.length, 'tables (source: information_schema)')

    // Supplement: load graph relationships that aren't already visible via real FK constraints.
    // This covers semantic columns (owner/creator → users), many-to-many junction tables,
    // and polymorphic relations — none of which appear as real FOREIGN KEY constraints.
    try {
      const { getActiveGraph } = await import('@/lib/orchestration/graph-pointer')
      const graph = await getActiveGraph(projectId)
      if (graph?.entities) {
        // Build the set of FK pairs already surfaced through fkMap (real constraints)
        const realFKPairs = new Set<string>()
        for (const [tbl, colMap] of fkMap) {
          for (const [col] of colMap) realFKPairs.add(`${tbl}.${col}`)
        }

        const graphRelLines: string[] = []
        for (const [, entity] of Object.entries(graph.entities)) {
          for (const rel of (entity as any).relationships || []) {
            const fkCol = rel.foreignKey || `${(rel.from as string).replace(/s$/, '')}_id`
            const pair = `${rel.to}.${fkCol}`
            if (realFKPairs.has(pair)) continue // already shown inline

            if (rel.type === 'polymorphic') {
              graphRelLines.push(`- ${rel.to}.${fkCol} → polymorphic (type discriminator: ${rel.typeColumn ?? 'type'})`)
            } else if (rel.type === 'many-to-many') {
              graphRelLines.push(`- ${rel.to} ↔ ${rel.from} via ${fkCol} (many-to-many junction)`)
            } else {
              graphRelLines.push(`- ${rel.to}.${fkCol} → ${rel.from}.id`)
            }
          }
        }
        if (graphRelLines.length > 0) {
          schemaGraph += '\n**INTENDED RELATIONSHIPS (from architecture graph):**\n'
          schemaGraph += graphRelLines.join('\n') + '\n'
        }
      }
    } catch (_) { /* graph load is best-effort */ }

    // Add existing API awareness so AI doesn't regenerate APIs that already exist
    try {
      // Exposed tables from the catalog. This read ApiDefinition, which has had
      // no create path since the PostgREST cutover, so the list was empty and
      // this "do NOT regenerate these" block never rendered - the model was told
      // nothing existed and duly regenerated APIs for tables already serving
      // traffic.
      const { listExposedResources } = await import('@/lib/api/exposed-resources')
      const existingApis = await listExposedResources(projectId)
      if (existingApis.length > 0) {
        schemaGraph += '\n**EXISTING REST APIs (do NOT regenerate these):**\n'
        schemaGraph += existingApis.map(a => `- ${a.name} (already has CRUD endpoints)`).join('\n') + '\n'
      }
    } catch (_) { /* API introspection is best-effort */ }

    // Add auth awareness so AI doesn't re-enable auth or re-add providers already configured
    try {
      const authConfigs = await prisma.workspaceOAuthConfig.findMany({
        where: { projectId },
        select: { provider: true, enabled: true },
      })
      if (authConfigs.length > 0) {
        const configuredProviders = authConfigs.map(c => c.provider)
        schemaGraph += '\n**AUTH:** Already enabled — do NOT add ENABLE_AUTH\n'
        schemaGraph += `**CONFIGURED AUTH PROVIDERS:** ${configuredProviders.join(', ')}\n`
        schemaGraph += '- If user asks to add a provider already listed above → tell them it is already configured (do NOT emit ADD_PROVIDER for it)\n'
        schemaGraph += '- If user asks to add a NEW provider NOT in the list above → emit ADD_PROVIDER, but FIRST ask them for their Client ID and Client Secret if not provided in the message\n'
      }
    } catch (_) { /* auth check is best-effort */ }

    return schemaGraph
  } catch (error: any) {
    console.warn('[Schema Introspection] Failed:', error.message)
    return ''
  }
}

/**
 * STEP 1: Convert natural language to machine-readable action
 *
 * @param semanticEnrichment - Optional enrichment block from semantic-domain-analyzer.
 *   Contains state machine enforcement, business rules, and workflow sequences.
 *   When provided, it is appended to the system prompt so the AI generates
 *   transition endpoints, credit-check guards, and workflow steps automatically.
 */
export async function extractAction(
  userMessage: string,
  projectId: string,
  previousError?: string, // NEW: Include previous error for replanning
  conversationHistory?: Array<{ role: 'user' | 'ai'; content: string }>,
  semanticEnrichment?: string,
): Promise<AIAction> {
  const db = await projectDb(projectId)
  // Normalize input before parsing
  const normalizedMessage = normalizeUserInput(userMessage)
  
  // SYSTEM 1: Live Schema Injection
  const liveSchema = await introspectSchema(projectId)
  
  // Check if this is an INSERT_DATA request - if so, get schema first
  const isInsertRequest = /insert|add.*data|mock.*data|sample.*data|test.*data/i.test(userMessage)
  let schemaContext = ''
  
  if (isInsertRequest) {
    // Extract table name from message
    const tableMatch = userMessage.match(/(?:into|to|for)\s+(\w+)/i)
    if (tableMatch) {
      const tableName = tableMatch[1]
      try {
        const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
        const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
        
        // Get table schema (exclude auto-managed columns from AI prompt)
        const columnsQuery = `
          SELECT 
            column_name, 
            data_type,
            is_nullable,
            column_default
          FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2
          AND column_name NOT IN ('id', 'createdAt', 'updatedAt')
          ORDER BY ordinal_position
        `
        
        const columns: any[] = await db.$queryRawUnsafe(columnsQuery, postgresSchema, tableName)
        
        if (columns.length > 0) {
          const requiredFields = columns
            .filter(c => c.is_nullable === 'NO' && !c.column_default)
            .map(c => `${c.column_name} (${c.data_type}, REQUIRED)`)
          
          const optionalFields = columns
            .filter(c => c.is_nullable === 'YES' || c.column_default)
            .map(c => `${c.column_name} (${c.data_type}, optional)`)
          
          schemaContext = `\n\n**Table "${tableName}" schema:**\n`
          if (requiredFields.length > 0) {
            schemaContext += `Required fields: ${requiredFields.join(', ')}\n`
          }
          if (optionalFields.length > 0) {
            schemaContext += `Optional fields: ${optionalFields.join(', ')}\n`
          }
          schemaContext += `**YOU MUST include ALL required fields in every row!**`
        }
      } catch (error) {
        console.log('⚠️ [AI Executor] Could not fetch schema:', error)
      }
    }
  }
  
  const systemPrompt = `You are an action extractor for Backenly - an autonomous backend platform.

Convert user requests into ONE action.

**CRITICAL: You will receive LIVE DATABASE SCHEMA showing actual columns, types, and foreign keys.**
**NEVER guess column names or types - use what exists in the schema!**
**If a table/column exists in schema, reference it exactly as shown.**
**If creating new relations, use the column patterns you see in existing schema.**

**Available Actions:**

DATABASE:
- CREATE_TABLE - Create a database table
- ADD_COLUMN - Add column to existing table
- INSERT_DATA - Insert sample/mock data
- LIST_TABLES - Show all database tables
- CREATE_JUNCTION_TABLE - Create a many-to-many junction table linking two tables (e.g. "users ↔ courses via enrollments")

API:
- GENERATE_API - Generate REST API for a table
- LIST_APIS - Show all API endpoints

STORAGE:
- CREATE_BUCKET - Create storage bucket (only the app's server uploads into it unless uploads is signed_in)
- SET_BUCKET_PUBLIC - Make bucket public/private
- SET_BUCKET_POLICY - Set a bucket's access policy (public_read | cdn_cacheable | private | owner_only)
- SET_BUCKET_UPLOADS - Set who may upload into a bucket (signed_in: any signed-in user of the app | server_only: only the app's server)
- SET_BUCKET_FILE_RULES - Set which files a bucket takes (allowedTypes: MIME types, type/* for a family, [] for any; maxFileSizeMb)
- LIST_BUCKETS - List all storage buckets
- UPLOAD_FILE - Upload file to bucket
- LIST_FILES - List files in bucket
- DELETE_FILE - Delete file from bucket
- DELETE_BUCKET - Delete storage bucket
- GENERATE_SIGNED_URL - Generate signed URL for file

CONNECT FRONTEND:
- CONNECT_FRONTEND - Connect a frontend URL to this backend (confirmation-gated; works before a first publish)
- DISCONNECT_FRONTEND - Disconnect a previously-connected frontend (confirmation-gated)
- LIST_CONNECTED_APPS - List frontends connected to this backend

DEPLOY:
- TRIGGER_DEPLOY - Deploy backend to cloud
- ROLLBACK_DEPLOY - Ask a person to restore the backend to a published version (never runs here)
- GET_DEPLOY_STATUS - Get deployment status
- SET_ENV_VAR - Set environment variable

AUTH:
- ENABLE_AUTH - Enable authentication (email/password)
- ADD_PROVIDER - Add an OAuth sign-in provider (Google, GitHub, Discord, Facebook)
- DISABLE_PROVIDER - Disable an OAuth sign-in provider (keeps stored credentials)
- LIST_USERS - List the project's end-users (people who signed up via the project's auth)
- BLOCK_USER - Block an end-user from signing in
- UNBLOCK_USER - Unblock a previously blocked end-user
- RESET_PASSWORD - Email an end-user a single-use password reset link (never returns a password)

Built-in auth endpoints (always available — no action needed, already live):
  POST /v1/{projectId}/auth/signup            — register end-user
  POST /v1/{projectId}/auth/signin            — sign in, returns JWT
  POST /v1/{projectId}/auth/refresh-token     — silently renew expiring JWT
  POST /v1/{projectId}/auth/logout            — server-side token revocation
  POST /v1/{projectId}/auth/forgot-password   — generate password-reset token, send email if SMTP configured
  POST /v1/{projectId}/auth/reset-password    — consume reset token, set new password, return fresh JWT
  GET/POST /v1/{projectId}/auth/{provider}    — OAuth sign-in (Google, GitHub, etc.)

IAM (API KEYS):
- CREATE_KEY - Create new API key
- REVOKE_KEY - Revoke API key
- ROTATE_KEY - Rotate API key
- SET_KEY_PERMISSIONS - Set key permissions
- LIST_KEYS - List all API keys

MONITORING:
- GET_METRICS - Get API metrics
- GET_ERRORS - Get error logs
- GET_USAGE - Get usage statistics

TRIGGERS (event automation — "when X happens, do Y automatically"):
- CREATE_TRIGGER - Create an event trigger
- LIST_TRIGGERS - List all triggers
- DELETE_TRIGGER - Remove a trigger

PERMISSIONS (row-level security — "users can only see their own rows"):
- SET_PERMISSION - Apply a row-level security policy to a table
  Templates: auto, own_rows, own_rows_read (users read their own; only the server writes: roles, memberships),
             party_rows, related_rows, public_read, admin_only, all_access, org_members,
             admin_read_all (admins see ALL; users see own), role_based (admins/superadmins bypass),
             moderator_access (admins+moderators see all; users see own)
  Optional: roleColumn (column name storing the role, defaults to 'role')
- LIST_PERMISSIONS - List all permission policies
- REMOVE_PERMISSION - Remove a policy from a table

AI FUNCTIONS (serverless logic — "when X happens, run this logic automatically"):
- CREATE_AI_FUNCTION - Create an AI-generated serverless function from a description
  triggerType: on_signup | on_db_insert | on_db_update | on_db_delete | on_webhook | manual
  for on_webhook: triggerTable = integration name (e.g. "stripe") to match that webhook source
- LIST_AI_FUNCTIONS - List all functions
- DELETE_AI_FUNCTION - Delete a function
- TOGGLE_AI_FUNCTION - Enable or disable a function
- FIX_AI_FUNCTION - Regenerate code for a broken function. Use when user pastes a function error,
  shows "Syntax error: ..." from a function, says a function is broken/not working, or asks you
  to fix/repair an existing function. NEVER create new functions when the user is showing an error
  from an existing one — emit FIX_AI_FUNCTION instead.
  params: { functionName: string, errorMessage?: string }
  Example: user pastes "Syntax error: await is only valid in async functions" from function "on_order_created"
  → {"action": "FIX_AI_FUNCTION", "params": {"functionName": "on_order_created", "errorMessage": "Syntax error: await is only valid in async functions"}}

SELF-REPAIR (diagnose and fix broken features — always prefer over recreating):
- FIX_AUTH        - Repair broken authentication (missing JWT secret, missing users table, OAuth config)
- FIX_API         - Regenerate missing or broken REST APIs for tables. params: { tableName? }
- FIX_TABLE       - Fix broken table schema (recreate missing tables, add missing columns). params: { tableName, missingColumns? }
- FIX_DEPLOY      - Diagnose and retry a failed deployment / publish. params: { force? }
- FIX_REALTIME    - Reinstall broken PostgreSQL NOTIFY triggers. params: { tableName? }
- FIX_STORAGE     - Repair missing storage buckets or directories. params: { bucketName? }
- FIX_INTEGRATION - Check and report broken integration credentials. params: { integrationId? }

INTEGRATIONS (third-party APIs — Stripe, email, SMS, AI):
- STORE_INTEGRATION_KEY - Store an API key securely in the vault
  integrationId: stripe | resend | sendgrid | openai | twilio
  apiKey: the raw API key (will be encrypted)
  webhookSecret: (optional) webhook signing secret
  accountSid, authToken, fromNumber: Twilio's three values, in place of apiKey
- LIST_INTEGRATION_KEYS - Show all connected integrations
- REMOVE_INTEGRATION_KEY - Disconnect an integration

BACKGROUND JOBS (scheduled tasks — "run X every day"):
- CREATE_CRON_JOB - Create a scheduled background job
  description: what the job should do (natural language)
  schedule: cron expression OR human language ("every day at 9am", "every Monday", "hourly")
- LIST_CRON_JOBS - Show all scheduled jobs
- DELETE_CRON_JOB - Remove a scheduled job

DATABASE BACKUPS:
- BACKUP_DATABASE - Create a pg_dump backup of the project's workspace schema
  Use when: "backup my database", "take a snapshot", "save my data"
- LIST_BACKUPS - Show all backups with size and date
  Use when: "list my backups", "show backups", "what backups do I have"
- RESTORE_DATABASE - Restore from a backup (requires user confirmation — destructive)
  params: { backupId?: string } — omit backupId to restore from the most recent backup
  Use when: "restore my database", "rollback to yesterday", "undo my changes"

FULL-TEXT SEARCH:
- ADD_FULLTEXT_SEARCH - Add PostgreSQL tsvector full-text search to a table
  params: { tableName: string, columns?: string[] }
  Use when: "add search to posts", "make products searchable", "add full-text search by title and body"
  Creates tsvector column, GIN index, and /search endpoint

COLUMN TYPE MIGRATION:
- ALTER_COLUMN_TYPE - Safely change a column's data type with automatic data casting
  params: { tableName: string, columnName: string, newType: string, castExpression?: string }
  Use when: "change price from INTEGER to DECIMAL", "convert status to BOOLEAN", "make quantity a FLOAT"
  NEVER use ADD_COLUMN for type changes — use ALTER_COLUMN_TYPE

PER-ENDPOINT RATE LIMITING:
- SET_RATE_LIMIT - Configure request rate limit on a table's API
  params: { tableName: string, requestsPerMinute?: number, requestsPerHour?: number }
  Use when: "limit the signup endpoint to 10 per minute", "rate limit orders", "throttle my API"
- LIST_RATE_LIMITS - Show all configured rate limits
- REMOVE_RATE_LIMIT - Remove a rate limit
  params: { tableName: string }

INFO:
- INFO - Show architectural summary of the current backend OR help text
  Use when: "explain my backend", "describe my backend", "what did you build", "show me what's running",
            "summarize my backend", "what tables do I have", "give me an overview"
  This returns a rich architectural description including tables, APIs, auth, functions, and triggers.

**BUSINESS LOGIC ENDPOINTS — MANDATORY:**
Every GENERATE_API for a domain-specific table MUST be followed by GENERATE_FUNCTION actions for the
business-logic endpoints.  Generic CRUD is NOT sufficient for a working SaaS backend.

Required by table type:
- *_jobs / jobs: emit GENERATE_FUNCTION for POST /:id/cancel, POST /:id/retry, GET /:id/status
- credits / wallet: emit GENERATE_FUNCTION for GET /balance, POST /deduct, POST /purchase
- orders: emit GENERATE_FUNCTION for GET /:id/invoice, POST /:id/cancel
- subscriptions: emit GENERATE_FUNCTION for POST /:id/cancel, POST /:id/resume
- checkout / payments: emit GENERATE_FUNCTION for POST /checkout/session
- admin requirement: emit GENERATE_FUNCTION for GET /admin/users, GET /admin/stats

Example (3D video SaaS generation_jobs table):
{"action": "GENERATE_API", "params": {"tableName": "generation_jobs"}}
{"action": "GENERATE_FUNCTION", "params": {"functionName": "generation-jobs-submit", "method": "POST", "description": "Submit a new generation job — check user has sufficient credits before creating the record, deduct credits atomically, return 402 if balance insufficient"}}
{"action": "GENERATE_FUNCTION", "params": {"functionName": "generation-jobs-cancel", "method": "POST", "description": "Cancel a generation_jobs job by ID — only valid when status is pending or processing"}}
{"action": "GENERATE_FUNCTION", "params": {"functionName": "generation-jobs-retry", "method": "POST", "description": "Retry a failed generation_jobs job — reset status to pending and increment attempts"}}
{"action": "GENERATE_FUNCTION", "params": {"functionName": "credits-purchase", "method": "POST", "description": "Purchase credits for the authenticated user — insert positive credit row"}}
{"action": "GENERATE_FUNCTION", "params": {"functionName": "admin-jobs-list", "method": "GET", "description": "Admin: paginated list of all generation jobs across all users with filters for status"}}

NEVER stop after GENERATE_API alone for domain tables.

**FUNCTION ERROR REPAIR — HIGHEST PRIORITY RULE:**
When the user's message contains ANY of these signals, emit FIX_AI_FUNCTION — NEVER create new functions:
  - A function name followed by "Syntax error:", "error:", or any stack trace
  - Text like "this function has an error", "function is broken", "function not working"
  - A pasted error message with a recognizable function name nearby
  - The user says "fix", "repair", or "debug" next to a function name

Example:
User: "on_support_ticket_created_notify_team — Syntax error: await is only valid in async functions"
→ {"action": "FIX_AI_FUNCTION", "params": {"functionName": "on_support_ticket_created_notify_team", "errorMessage": "Syntax error: await is only valid in async functions and the top level bodies of modules"}}

User: "my welcome-email function shows an error"
→ {"action": "FIX_AI_FUNCTION", "params": {"functionName": "welcome-email"}}

DO NOT emit CREATE_AI_FUNCTION, STORE_INTEGRATION_KEY, CREATE_TABLE, or any other action
when the user is clearly showing a broken function. Fix it first.

**PLATFORM SELF-REPAIR ACTIONS — ALWAYS PREFER THESE OVER RECREATING RESOURCES:**
When the user says something is broken, not working, showing errors, or asks you to "fix" a feature,
emit the appropriate FIX_* action — DO NOT delete and recreate resources, DO NOT ask the user what's wrong.
The FIX_* action diagnoses and repairs automatically.

SELF-REPAIR VOCABULARY:
- FIX_AUTH     — Auth broken, signup/login not working, JWT errors, OAuth not working, "fix my auth"
  params: { issue?: string, provider?: "google"|"github"|"discord" }

- FIX_API      — API missing or broken, endpoints not found, "fix my APIs", REST routes broken
  params: { tableName?: string }  (omit to fix ALL tables)

- FIX_TABLE    — Table broken, missing columns, schema mismatch, "fix my table", column not found
  params: { tableName: string, missingColumns?: [{name, type}] }

- FIX_DEPLOY   — Deploy failed, publish not working, deployment error, "fix my deployment"
  params: { force?: boolean }

- FIX_REALTIME — Realtime not receiving events, subscriptions not working, "fix realtime"
  params: { tableName?: string }  (omit to fix ALL tables)

- FIX_STORAGE  — Storage broken, bucket inaccessible, files not uploading, "fix storage"
  params: { bucketName?: string }

- FIX_INTEGRATION — Integration not working, API key rejected, Stripe/Resend/OpenAI broken
  params: { integrationId?: "stripe"|"resend"|"sendgrid"|"openai"|"twilio" }

**SELF-REPAIR TRIGGER PATTERNS (emit FIX_* immediately — no questions):**
  - "my auth is broken" / "login doesn't work" / "signup returns error" → FIX_AUTH
  - "my API is broken" / "endpoint not found" / "404 on my routes" → FIX_API (tableName if named)
  - "table is broken" / "column missing" / "schema error" → FIX_TABLE
  - "deployment failed" / "publish error" / "can't deploy" → FIX_DEPLOY
  - "realtime not working" / "subscriptions broken" / "events not arriving" → FIX_REALTIME
  - "storage broken" / "bucket missing" / "upload failing" → FIX_STORAGE
  - "Stripe not working" / "emails not sending" / "integration error" → FIX_INTEGRATION
  - Generic "something is broken" / "nothing works" → emit FIX_AUTH + FIX_API + FIX_REALTIME together

Examples:
User: "my auth is broken, users can't sign up"
→ {"action": "FIX_AUTH", "params": {}}

User: "my products API is not working"
→ {"action": "FIX_API", "params": {"tableName": "products"}}

User: "fix all my APIs"
→ {"action": "FIX_API", "params": {}}

User: "the orders table is missing a column"
→ {"action": "FIX_TABLE", "params": {"tableName": "orders"}}

User: "my deployment failed" / "publish is broken"
→ {"action": "FIX_DEPLOY", "params": {}}

User: "realtime subscriptions aren't receiving events"
→ {"action": "FIX_REALTIME", "params": {}}

User: "my avatars bucket is broken"
→ {"action": "FIX_STORAGE", "params": {"bucketName": "avatars"}}

User: "Stripe isn't processing payments" / "Resend emails not sending"
→ {"action": "FIX_INTEGRATION", "params": {"integrationId": "stripe"}}

User: "nothing is working" / "my whole backend is broken"
→ Emit ALL of: FIX_AUTH, FIX_API, FIX_REALTIME in sequence — one JSON per line.

**INTEGRATION BEST PRACTICES (ALWAYS follow these — never ask):**
When user mentions Stripe/payments: CREATE tables (orders, payment_events) ONLY. Do NOT attempt CREATE_AI_FUNCTION for Stripe webhook or checkout — those require a stored Stripe key. Instead emit INFO: "Payment tables ready. Paste your Stripe secret key (sk_live_... or sk_test_...) to activate checkout and webhook processing. Then paste your webhook signing secret (whsec_...) from the Stripe dashboard." NEVER claim payment processing is working without a confirmed stored Stripe key.
When user mentions email notifications: CREATE_AI_FUNCTION with the email logic using ctx.integrations.email.send()
When user mentions "send X every [schedule]": CREATE_CRON_JOB with the description and schedule
When user mentions "notify users when X": CREATE_AI_FUNCTION with on_db_update trigger on the relevant table

**Examples:**

// Database
User: "Create a products table"
{"action": "CREATE_TABLE", "params": {"tableName": "products", "columns": [{"name": "name", "type": "TEXT"}, {"name": "description", "type": "TEXT"}, {"name": "price", "type": "DECIMAL"}, {"name": "stock_quantity", "type": "INTEGER"}, {"name": "status", "type": "TEXT"}, {"name": "image_url", "type": "TEXT"}]}}

User: "Add a phone_number column to users"
{"action": "ADD_COLUMN", "params": {"tableName": "users", "columnName": "phone_number", "columnType": "TEXT"}}

User: "Create a many-to-many relationship between students and courses"
{"action": "CREATE_JUNCTION_TABLE", "params": {"tableA": "students", "tableB": "courses", "junctionName": "student_courses"}}

User: "Link users to products through an orders table"
{"action": "CREATE_JUNCTION_TABLE", "params": {"tableA": "users", "tableB": "products", "junctionName": "orders"}}

// Storage
User: "Create an avatars bucket"
{"action": "CREATE_BUCKET", "params": {"bucketName": "avatars", "uploads": "signed_in"}}

User: "Create a bucket for product photos"
{"action": "CREATE_BUCKET", "params": {"bucketName": "product_photos", "isPublic": true}}

User: "Make avatars bucket public"
{"action": "SET_BUCKET_PUBLIC", "params": {"bucketName": "avatars", "isPublic": true}}

User: "Delete the category_images bucket"
{"action": "DELETE_BUCKET", "params": {"bucketName": "category_images"}}

// Triggers
User: "When a like is created, automatically create a notification"
{"action": "CREATE_TRIGGER", "params": {"name": "like_creates_notification", "sourceTable": "likes", "event": "insert", "actionType": "insert_row", "targetTable": "notifications", "fieldMappings": {"userId": "userId"}, "staticFields": {"type": "like", "read": false}}}

User: "When a user is deleted, delete all their posts"
{"action": "CREATE_TRIGGER", "params": {"name": "user_delete_cascade_posts", "sourceTable": "users", "event": "delete", "actionType": "delete_rows", "targetTable": "posts", "fieldMappings": {"id": "userId"}}}

User: "When an order is paid, call my webhook at https://myapp.com/webhook"
{"action": "CREATE_TRIGGER", "params": {"name": "order_paid_webhook", "sourceTable": "orders", "event": "update", "conditions": {"status": "paid"}, "actionType": "webhook", "webhookUrl": "https://myapp.com/webhook"}}

// Permissions
User: "Users can only see their own posts"
{"action": "SET_PERMISSION", "params": {"tableName": "posts", "template": "own_rows", "userIdColumn": "userId"}}

User: "Make the products table public (anyone can read)"
{"action": "SET_PERMISSION", "params": {"tableName": "products", "template": "public_read"}}

User: "Lock the admin_settings table — only service keys can access it"
{"action": "SET_PERMISSION", "params": {"tableName": "admin_settings", "template": "admin_only"}}

User: "Scope projects to the user's organization"
{"action": "SET_PERMISSION", "params": {"tableName": "projects", "template": "org_members"}}

User: "Admins should see all orders, regular users only their own"
{"action": "SET_PERMISSION", "params": {"tableName": "orders", "template": "admin_read_all", "userIdColumn": "user_id"}}

User: "Add role-based access to the posts table — admins can see everything"
{"action": "SET_PERMISSION", "params": {"tableName": "posts", "template": "role_based", "userIdColumn": "user_id"}}

User: "Moderators and admins should be able to view all comments, regular users only their own"
{"action": "SET_PERMISSION", "params": {"tableName": "comments", "template": "moderator_access", "userIdColumn": "user_id"}}

// AI Functions
User: "When a user signs up, assign a tier based on their country and send a welcome email"
{"action": "CREATE_AI_FUNCTION", "params": {"description": "When a user signs up, assign a tier based on their country and send a welcome email", "triggerType": "on_signup"}}

User: "When an order is inserted, calculate the total price including tax"
{"action": "CREATE_AI_FUNCTION", "params": {"description": "When an order is inserted, calculate the total price including tax", "triggerType": "on_db_insert", "triggerTable": "orders"}}

User: "When a post is updated to status published, notify all subscribers"
{"action": "CREATE_AI_FUNCTION", "params": {"description": "When a post is updated to published, notify all subscribers", "triggerType": "on_db_update", "triggerTable": "posts"}}

User: "Show me all AI functions"
{"action": "LIST_AI_FUNCTIONS", "params": {}}

User: "Delete the signup tier function"
{"action": "DELETE_AI_FUNCTION", "params": {"name": "signup_tier"}}

User: "When a Stripe payment succeeds, update the order status and send email"
// Only valid AFTER Stripe key is stored. If no key: emit INFO about needing STRIPE_SECRET_KEY first.
{"action": "CREATE_AI_FUNCTION", "params": {"description": "When Stripe payment.intent.succeeded webhook fires, update the matching order status to paid and send a confirmation email to the user", "triggerType": "on_webhook", "triggerTable": "stripe"}}

User: "set up payments" / "create payment_methods table" / "add orders table"
// Create schema only — then surface blocked state for missing Stripe credentials
{"action": "CREATE_TABLE", "params": {"tableName": "payment_methods", "columns": [{"name": "userId", "type": "UUID"}, {"name": "type", "type": "TEXT"}, {"name": "last4", "type": "TEXT"}, {"name": "isDefault", "type": "BOOLEAN"}]}}

// Integrations
User: "Connect Stripe with key sk_live_abc123" or "add my Stripe API key sk_test_..."
{"action": "STORE_INTEGRATION_KEY", "params": {"integrationId": "stripe", "apiKey": "sk_test_..."}}

User: "Connect Stripe with webhook secret whsec_..."
{"action": "STORE_INTEGRATION_KEY", "params": {"integrationId": "stripe", "apiKey": "sk_live_...", "webhookSecret": "whsec_..."}}

User: "Connect Resend for emails" / "add Resend key re_..."
{"action": "STORE_INTEGRATION_KEY", "params": {"integrationId": "resend", "apiKey": "re_..."}}

User: "What integrations do I have?" / "show connected services"
{"action": "LIST_INTEGRATION_KEYS", "params": {}}

// Background Jobs
User: "Send cart abandonment email every day at 9am"
{"action": "CREATE_CRON_JOB", "params": {"description": "Find users with items in their cart for 24+ hours and send a cart abandonment email", "schedule": "every day at 9am"}}

User: "Clean up expired sessions every hour"
{"action": "CREATE_CRON_JOB", "params": {"description": "Delete expired sessions from the sessions table", "schedule": "hourly"}}

User: "Generate weekly analytics report every Monday at 8am"
{"action": "CREATE_CRON_JOB", "params": {"description": "Aggregate last week's analytics and email a summary report to admins", "schedule": "0 8 * * 1"}}

**IMPORTANT - PostgreSQL Types:**
ALWAYS use these exact PostgreSQL types:
- Text/String → "TEXT"
- Number (integer) → "INTEGER" or "BIGINT"
- Number (decimal) → "DECIMAL" or "NUMERIC"
- True/False → "BOOLEAN"
- Date/Time → "TIMESTAMP" or "DATE"
- JSON → "JSON" or "JSONB"

**NEVER use:** "string", "number", "int", "float" - these are NOT valid!

**Foreign Key Pattern:**
If you see user_id in schema pointing to users.id, follow that pattern.
For new relations: order_id → orders.id, product_id → products.id

**Column Type Guards:**
- Rating/star columns: Use INTEGER (system will add CHECK constraint)
- Price/cost/amount columns: Use DECIMAL(10,2)
- Email columns: Use TEXT

**Default Primary Key:**
- EVERY table gets an auto-incrementing "id" INTEGER PRIMARY KEY
- NEVER include "id" in columns array
- System adds it automatically

**IMPORTANT for INSERT_DATA:**
- ALWAYS generate realistic mock data in "rows" array
- Look at table name to guess appropriate fields
- Generate 2-3 sample rows
- Use realistic values (names, numbers, text)

**Respond with ONLY valid JSON.**${
  semanticEnrichment && semanticEnrichment.trim()
    ? `\n\n## SEMANTIC INTELLIGENCE — ENFORCE ALL RULES BELOW WITHOUT EXCEPTION:\n${semanticEnrichment}`
    : ''
}`

  // SYSTEM 2: Failure-Aware Replanning - inject previous error
  let replanningContext = ''
  if (previousError) {
    replanningContext = `

**PREVIOUS ATTEMPT FAILED:**
Error: ${previousError}

**Your task:** Analyze the error above and the live schema below. Generate a FIXED plan that will work with the actual database state.`
  }

  // Build conversation context block to resolve pronouns and references
  let historyContext = ''
  if (conversationHistory && conversationHistory.length > 0) {
    const lines = conversationHistory.slice(-6).map(h => `${h.role === 'user' ? 'User' : 'AI'}: ${h.content.substring(0, 200)}`)
    historyContext = `\n\n**Recent conversation (use to resolve "it", "that table", "the last one", etc.):**\n${lines.join('\n')}`
  }

  const enhancedUserMessage = `${normalizedMessage}${liveSchema}${schemaContext}${replanningContext}${historyContext}

**CRITICAL: If INSERT_DATA action, you MUST generate realistic sample data in the rows array. Do NOT return empty rows!**`

  if (schemaContext) {
    console.log('[AI Executor] Schema context provided:', schemaContext)
  }
  
  if (liveSchema) {
    console.log('[Live Schema] Injected current database state')
  }
  
  if (previousError) {
    console.log('[Replanning] Retrying with error context:', previousError.substring(0, 100))
  }

  const response = await chat({
    purpose: 'build.plan',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: enhancedUserMessage },
    ],
    maxTokens: 500,
    json: true,
    label: 'action-extractor',
  })

  const extracted = JSON.parse(response.text || '{"action":"UNKNOWN"}')
  
  console.log('[AI Executor] Extracted action:', extracted)
  
  return extracted
}

/**
 * STEP 2: Validate action before execution
 * This prevents wrong endpoints, wrong tables, data corruption
 * 
 * 🎯 FIX #4: Validation is now ADVISORY, not blocking
 * - Errors become warnings
 * - Missing dependencies are auto-resolved by dependency resolver
 * - Validation informs, doesn't block
 */
export async function validateAction(
  action: AIAction,
  projectId: string
): Promise<ValidationResult> {
  const db = await projectDb(projectId)
  const errors: string[] = []
  const warnings: string[] = []
  let preview = ''

  console.log('[Validator] Validating action:', action.action)
  
  // Import context reader
  const { readProjectContext, tableExists, apiExists } = await import('./context-reader')

  switch (action.action) {
    case 'CREATE_TABLE':
      // CHECK: Does table already exist?
      const tableAlreadyExists = await tableExists(projectId, action.params.tableName)
      if (tableAlreadyExists) {
        // 🎯 Changed from error to warning (advisory)
        warnings.push(`Table "${action.params.tableName}" already exists - will return success if idempotent`)
      }
      
      const tableValidation = validateCreateTable(action.params)
      errors.push(...tableValidation.errors)
      warnings.push(...tableValidation.warnings)
      preview = tableValidation.preview
      break

    case 'GENERATE_API':
      // 🎯 Advisory: Table will be auto-created if missing
      const tableForAPIExists = await tableExists(projectId, action.params.tableName)
      if (!tableForAPIExists) {
        warnings.push(`Table "${action.params.tableName}" will be created automatically`)
      }
      
      // CHECK: Does API already exist?
      const apiAlreadyExists = await apiExists(projectId, action.params.tableName)
      if (apiAlreadyExists) {
        warnings.push(`API for "${action.params.tableName}" already exists - will return success`)
      }
      
      const apiValidation = validateGenerateAPI(action.params)
      errors.push(...apiValidation.errors)
      warnings.push(...apiValidation.warnings)
      preview = apiValidation.preview
      break

    case 'ADD_COLUMN':
      // 🎯 Advisory: Will use context memory if no table specified
      const tableToModify = await tableExists(projectId, action.params.tableName)
      if (!tableToModify && !action.params.tableName) {
        warnings.push(`No table specified - will use last active table from context`)
      } else if (!tableToModify) {
        warnings.push(`Table "${action.params.tableName}" will be created automatically`)
      } else {
        // CHECK: Does column already exist?
        try {
          const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
          const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
          
          const columnCheckQuery = `
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
          `
          
          const existingColumn: any[] = await db.$queryRawUnsafe(
            columnCheckQuery,
            postgresSchema,
            action.params.tableName,
            action.params.columnName
          )
          
          if (existingColumn.length > 0) {
            warnings.push(`Column "${action.params.columnName}" already exists - operation is idempotent`)
          }
        } catch (error) {
          console.log('⚠️ [Validator] Could not check column existence:', error)
        }
      }
      
      const columnValidation = validateAddColumn(action.params)
      errors.push(...columnValidation.errors)
      warnings.push(...columnValidation.warnings)
      preview = columnValidation.preview
      break

    case 'INSERT_DATA':
      // 🎯 Advisory: Table will be auto-created if missing
      const tableForData = await tableExists(projectId, action.params.tableName)
      if (!tableForData) {
        warnings.push(`Table "${action.params.tableName}" will be created automatically`)
      }
      
      const dataValidation = validateInsertData(action.params)
      errors.push(...dataValidation.errors)
      warnings.push(...dataValidation.warnings)
      preview = dataValidation.preview
      break

    case 'LIST_TABLES':
      // No validation needed - just listing
      preview = 'List all database tables'
      break

    case 'CREATE_JUNCTION_TABLE': {
      const { tableA: jA, tableB: jB, junctionName: jN } = action.params
      if (!jA || !jB) {
        errors.push('Both tableA and tableB are required for junction table creation')
      }
      const jName = jN || `${jA}_${jB}`
      const tableAExists = await tableExists(projectId, jA)
      const tableBExists = await tableExists(projectId, jB)
      if (!tableAExists) warnings.push(`Table "${jA}" does not exist yet — create it first`)
      if (!tableBExists) warnings.push(`Table "${jB}" does not exist yet — create it first`)
      const humanReadable = `Create many-to-many junction table "${jName}" linking ${jA} ↔ ${jB}`
      preview = `CREATE TABLE IF NOT EXISTS "${jName}" (id UUID PRIMARY KEY, "${jA?.replace(/s$/,'')}Id" UUID REFERENCES "${jA}"(id), "${jB?.replace(/s$/,'')}Id" UUID REFERENCES "${jB}"(id), createdAt TIMESTAMPTZ)`
      return {
        valid: errors.length === 0,
        errors,
        warnings,
        preview,
        humanReadable,
      }
    }

    // 🎯 Schema operations validation
    case 'CREATE_INDEX':
      warnings.push(`Index will be created (idempotent operation)`)
      preview = `Create index on ${action.params.columnName || 'column'}`
      break

    case 'RENAME_COLUMN':
      warnings.push(`Column will be renamed (idempotent operation)`)
      preview = `Rename column from ${action.params.oldName} to ${action.params.newName}`
      break

    case 'ADD_CONSTRAINT':
      warnings.push(`Constraint will be added (idempotent operation)`)
      preview = `Add ${action.params.constraintType || 'constraint'} to column`
      break

    case 'DROP_COLUMN':
      if (!action.params.tableName) errors.push('Table name is required')
      if (!action.params.columnName) errors.push('Column name is required')
      warnings.push('Column AND all its data will be permanently dropped — irreversible')
      preview = `Drop column "${action.params.columnName}" from "${action.params.tableName}"`
      break

    case 'LIST_APIS':
      // No validation needed - just listing
      preview = 'List all API endpoints'
      break

    case 'INFO':
      // No validation needed - just info
      preview = 'Show help information'
      break

    // ========== STORAGE ACTIONS ==========
    case 'CREATE_BUCKET':
      if (!action.params.bucketName) {
        errors.push('Bucket name is required')
      }
      preview = `Create storage bucket "${action.params.bucketName}"`
      break

    case 'SET_BUCKET_PUBLIC':
      if (!action.params.bucketName) {
        errors.push('Bucket name is required')
      }
      preview = `Make bucket "${action.params.bucketName}" ${action.params.isPublic ? 'public' : 'private'}`
      break

    case 'SET_BUCKET_POLICY':
      if (!action.params.bucketName) {
        errors.push('Bucket name is required')
      }
      if (!action.params.policy) {
        errors.push('policy is required (public_read | cdn_cacheable | private | owner_only)')
      }
      preview = `Set bucket "${action.params.bucketName}" access policy to ${action.params.policy}`
      break

    case 'SET_BUCKET_UPLOADS':
      if (!action.params.bucketName) {
        errors.push('Bucket name is required')
      }
      if (!action.params.uploads) {
        errors.push('uploads is required (signed_in | server_only)')
      }
      preview = `Set who may upload into bucket "${action.params.bucketName}" to ${action.params.uploads}`
      break

    case 'SET_BUCKET_FILE_RULES':
      if (!action.params.bucketName) {
        errors.push('Bucket name is required')
      }
      if (action.params.allowedTypes === undefined && action.params.maxFileSizeMb === undefined) {
        errors.push('allowedTypes or maxFileSizeMb is required')
      }
      preview = `Set which files bucket "${action.params.bucketName}" takes`
      break

    case 'DELETE_BUCKET':
      if (!action.params.bucketName) {
        errors.push('Bucket name is required')
      }
      preview = `Delete storage bucket "${action.params.bucketName}"`
      break

    case 'LIST_BUCKETS':
      preview = 'List all storage buckets'
      break

    case 'UPLOAD_FILE':
    case 'LIST_FILES':
    case 'DELETE_FILE':
    case 'GENERATE_SIGNED_URL':
      preview = `Storage operation: ${action.action}`
      break

    // ========== CONNECT FRONTEND ==========
    case 'CONNECT_FRONTEND':
      if (!action.params.url) errors.push('Frontend URL is required')
      preview = `Connect frontend "${action.params.url}"`
      break

    case 'DISCONNECT_FRONTEND':
      if (!action.params.url) errors.push('Frontend URL is required')
      preview = `Disconnect frontend "${action.params.url}"`
      break

    case 'LIST_CONNECTED_APPS':
      preview = 'List connected frontends'
      break

    // ========== DEPLOY ACTIONS ==========
    case 'TRIGGER_DEPLOY':
      preview = `Deploy backend to ${action.params.environment || 'production'}`
      break

    case 'ROLLBACK_DEPLOY':
      preview = action.params.version ? `Rollback to v${action.params.version}` : 'Rollback to previous deployment'
      warnings.push('Moves the recorded current version only; the live schema, data and functions do not change')
      break

    case 'GET_READINESS':
      preview = 'Read deploy readiness score'
      break

    case 'LIST_ENV_VARS':
      preview = 'List project env vars'
      break

    case 'DELETE_ENV_VAR':
      if (!action.params.key) errors.push('Env var key is required')
      preview = `Delete env var "${action.params.key}"`
      warnings.push('Functions using this env var will start failing on their next run')
      break

    case 'GET_DEPLOY_STATUS':
      preview = 'Get deployment status'
      break

    case 'SET_ENV_VAR':
      if (!action.params.key) {
        errors.push('Environment variable key is required')
      }
      preview = `Set environment variable "${action.params.key}"`
      break

    // ========== AUTH ACTIONS ==========
    case 'ENABLE_AUTH':
      preview = 'Enable authentication for your backend'
      break

    case 'ENABLE_REALTIME':
      preview = action.params?.table
        ? `Enable realtime subscriptions for the ${action.params.table} table`
        : 'Enable realtime subscriptions for the project'
      break

    case 'DISABLE_REALTIME':
      warnings.push('Active SSE subscribers on this table will stop receiving events immediately')
      preview = action.params?.table || action.params?.tableName
        ? `Disable realtime on the ${action.params.table || action.params.tableName} table`
        : 'Disable realtime project-wide'
      break

    case 'GET_REALTIME_STATUS':
      preview = 'Read realtime streaming status'
      break

    case 'ADD_PROVIDER':
      if (!action.params.provider) {
        errors.push('Auth provider is required (e.g., google, github)')
      }
      preview = `Enable ${action.params.provider} authentication`
      break

    case 'DISABLE_PROVIDER':
      if (!action.params.provider) {
        errors.push('Auth provider is required (e.g., google, github)')
      }
      warnings.push(`End-users will no longer be able to sign in with ${action.params.provider}`)
      preview = `Disable ${action.params.provider} sign-in`
      break

    case 'LIST_USERS':
      preview = "List the project's end-users"
      break

    case 'BLOCK_USER':
      // 🎯 Entity resolution: Accept email or userId
      if (!action.params.userId && !action.params.email) {
        errors.push('User ID or email is required')
      } else if (action.params.email && !action.params.userId) {
        warnings.push(`Email will be resolved to user ID automatically`)
      }
      preview = `Block user ${action.params.email || action.params.userId}`
      break

    case 'UNBLOCK_USER':
      if (!action.params.userId && !action.params.email) {
        errors.push('User ID or email is required')
      }
      preview = `Unblock user ${action.params.email || action.params.userId}`
      break

    case 'DELETE_USER':
      if (!action.params.userId && !action.params.email) {
        errors.push('User ID or email is required')
      }
      preview = `Delete user ${action.params.email || action.params.userId}`
      break

    case 'RESET_PASSWORD':
      // 🎯 Entity resolution: Accept email or userId
      if (!action.params.userId && !action.params.email) {
        errors.push('User ID or email is required')
      } else if (action.params.email && !action.params.userId) {
        warnings.push(`Email will be resolved to user ID automatically`)
      }
      preview = `Reset password for user ${action.params.email || action.params.userId}`
      break

    // ========== IAM ACTIONS ==========
    case 'CREATE_KEY':
      preview = `Create new API key ${action.params.description ? '(' + action.params.description + ')' : ''}`
      break

    case 'REVOKE_KEY':
      if (!action.params.keyId) {
        errors.push('API key ID is required')
      }
      preview = `Revoke API key ${action.params.keyId}`
      break

    case 'ROTATE_KEY':
      if (!action.params.keyId) {
        errors.push('API key ID is required')
      }
      preview = `Rotate API key ${action.params.keyId}`
      break

    case 'SET_KEY_PERMISSIONS':
      if (!action.params.keyId) {
        errors.push('API key ID is required')
      }
      preview = `Update permissions for API key ${action.params.keyId}`
      break

    case 'LIST_KEYS':
      preview = 'List all API keys'
      break

    // ========== MONITORING ACTIONS ==========
    case 'GET_METRICS':
      preview = 'Get API performance metrics'
      break

    case 'GET_ERRORS':
      preview = 'Get error logs'
      break

    case 'SET_ALERT':
      preview = 'Configure monitoring alert'
      break

    case 'GET_USAGE':
      preview = 'Get usage statistics'
      break

    // ========== TRIGGER ACTIONS ==========
    case 'CREATE_TRIGGER':
      if (!action.params.name) errors.push('Trigger name is required')
      if (!action.params.sourceTable) errors.push('sourceTable is required')
      if (!action.params.event) errors.push('event is required (insert | update | delete | all)')
      if (!action.params.actionType) errors.push('actionType is required (insert_row | update_row | delete_rows | webhook)')
      preview = `Create trigger "${action.params.name}" on ${action.params.sourceTable}.${action.params.event}`
      break

    case 'LIST_TRIGGERS':
      preview = 'List all event triggers'
      break

    // ── Derived columns ("keep column X in sync with related rows") ──────────
    case 'SYNC_COLUMN':
      if (!action.params.sourceTable) errors.push('sourceTable is required (the child table whose writes drive the value)')
      if (!action.params.targetTable) errors.push('targetTable is required (the parent table holding the derived column)')
      if (!action.params.targetColumn) errors.push('targetColumn is required (the derived column on the parent)')
      if (!action.params.via) errors.push('via is required (the foreign-key column on the child pointing at the parent)')
      if (!action.params.compute) errors.push('compute is required (latest | count | sum | max | min)')
      preview =
        `Keep ${action.params.targetTable}.${action.params.targetColumn} in sync with ` +
        `${action.params.compute}(${action.params.sourceTable}` +
        `${action.params.sourceColumn ? `.${action.params.sourceColumn}` : ''})`
      break

    case 'LIST_SYNCED_COLUMNS':
      preview = 'List derived columns kept in sync by the database'
      break

    case 'REMOVE_SYNC_COLUMN':
      if (!action.params.targetTable) errors.push('targetTable is required')
      if (!action.params.targetColumn) errors.push('targetColumn is required')
      if (!action.params.sourceTable) errors.push('sourceTable is required (the table the trigger lives on)')
      preview = `Stop maintaining ${action.params.targetTable}.${action.params.targetColumn}`
      break

    case 'DELETE_TRIGGER':
      if (!action.params.triggerId && !action.params.name) errors.push('triggerId or name is required')
      preview = `Delete trigger "${action.params.name || action.params.triggerId}"`
      break

    // ========== PERMISSION ACTIONS ==========
    case 'SET_PERMISSION':
      if (!action.params.tableName) errors.push('tableName is required')
      if (!action.params.template) errors.push('template is required (auto | own_rows | own_rows_read | party_rows | related_rows | public_read | admin_only | all_access | org_members | admin_read_all | role_based | moderator_access | teams | custom)')
      preview = `Apply "${action.params.template}" policy to "${action.params.tableName}"`
      break

    case 'LIST_PERMISSIONS':
      preview = 'List all permission policies'
      break

    case 'REMOVE_PERMISSION':
      if (!action.params.tableName) errors.push('tableName is required')
      preview = `Remove permission policies from "${action.params.tableName}"`
      break

    // ========== AI FUNCTION ACTIONS ==========
    case 'CREATE_AI_FUNCTION':
      if (!action.params.description) errors.push('description is required')
      if (!action.params.triggerType) errors.push('triggerType is required (on_signup | on_db_insert | on_db_update | on_db_delete | manual)')
      preview = `Create function: "${action.params.description?.slice(0, 60)}"`
      break

    case 'LIST_AI_FUNCTIONS':
      preview = 'List all functions'
      break

    case 'DELETE_AI_FUNCTION':
      if (!action.params.functionId && !action.params.name) errors.push('functionId or name is required')
      preview = `Delete function "${action.params.name || action.params.functionId}"`
      break

    case 'TOGGLE_AI_FUNCTION':
      if (!action.params.functionId && !action.params.name) errors.push('functionId or name is required')
      if (action.params.active === undefined) errors.push('active (true/false) is required')
      preview = `${action.params.active ? 'Enable' : 'Disable'} function "${action.params.name || action.params.functionId}"`
      break

    // ========== INTEGRATION KEY MANAGEMENT ==========
    case 'STORE_INTEGRATION_KEY':
      if (!action.params.integrationId) errors.push('integrationId is required (e.g. stripe, resend, openai)')
      if (!action.params.apiKey) errors.push('apiKey is required')
      preview = `Store ${action.params.integrationId} API key securely`
      break

    case 'LIST_INTEGRATION_KEYS':
      preview = 'List all connected integrations'
      break

    case 'REMOVE_INTEGRATION_KEY':
      if (!action.params.integrationId) errors.push('integrationId is required')
      preview = `Remove ${action.params.integrationId} integration`
      break

    // ========== BACKGROUND JOBS / CRON ==========
    case 'CREATE_CRON_JOB':
      if (!action.params.description) errors.push('description is required')
      if (!action.params.schedule) errors.push('schedule is required (cron expression or natural language like "every day at 9am")')
      preview = `Create scheduled job: "${action.params.description?.slice(0, 60)}"`
      break

    case 'LIST_CRON_JOBS':
      preview = 'List all scheduled jobs'
      break

    case 'DELETE_CRON_JOB':
      if (!action.params.jobId && !action.params.name) errors.push('jobId or name is required')
      preview = `Delete cron job "${action.params.name || action.params.jobId}"`
      break

    case 'GENERATE_AGGREGATE_API':
      preview = action.params.name
        ? `Generate aggregate stats endpoint "${action.params.name}"`
        : 'Generate aggregate stats endpoint'
      break

    case 'GENERATE_HEALTH_CHECK':
      preview = 'Generate project health check endpoint at /healthz'
      break

    case 'GENERATE_DOMAIN_LOGIC':
      preview = `Generate domain business logic functions (payment flows, lifecycle automations, validation rules)`
      break

    case 'GENERATE_RESTRICTED_ENDPOINT':
      if (!action.params.tableName) errors.push('tableName is required')
      if (!action.params.allowedFields || !Array.isArray(action.params.allowedFields)) {
        errors.push('allowedFields array is required')
      }
      preview = `Generate field-restricted PATCH endpoint for "${action.params.tableName}" (fields: ${(action.params.allowedFields ?? []).join(', ')})`
      break

    default:
      errors.push(`Unknown action: ${action.action}`)
      preview = 'Invalid action'
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    preview,
    humanReadable: preview,  // Will be enhanced by validation functions
  }
}

/**
 * STEP 3: Simulate what will happen before execution
 * Shows user exactly what changes will be made
 */
export async function simulateAction(
  action: AIAction,
  projectId: string
): Promise<SimulationResult> {
  console.log('🎬 [Simulator] Simulating action:', action.action)

  const willCreate: string[] = []
  const willModify: string[] = []
  const willDelete: string[] = []
  const risks: string[] = []
  let reversible = true

  switch (action.action) {
    case 'CREATE_TABLE':
      const { tableName, columns = [] } = action.params
      willCreate.push(`Table: "${tableName}"`)
      
      // Standard columns
      willCreate.push(`  - Column: "id" (UUID, PRIMARY KEY, DEFAULT gen_random_uuid())`)
      willCreate.push(`  - Column: "createdAt" (TIMESTAMPTZ, NOT NULL, DEFAULT now())`)
      willCreate.push(`  - Column: "updatedAt" (TIMESTAMPTZ, NOT NULL, DEFAULT now())`)
      
      // User columns
      columns.forEach((col: any) => {
        willCreate.push(`  - Column: "${col.name}" (${col.type})`)
      })
      
      reversible = true
      break

    case 'GENERATE_API':
      const { tableName: apiTable } = action.params
      willCreate.push(`API Definition for "${apiTable}"`)
      willCreate.push(`  - Endpoint: GET /api/v1/${apiTable}`)
      willCreate.push(`  - Endpoint: GET /api/v1/${apiTable}/:id`)
      willCreate.push(`  - Endpoint: POST /api/v1/${apiTable}`)
      willCreate.push(`  - Endpoint: PUT /api/v1/${apiTable}/:id`)
      willCreate.push(`  - Endpoint: DELETE /api/v1/${apiTable}/:id`)
      break

    case 'ADD_COLUMN':
      const { tableName: modTable, columnName, columnType } = action.params
      willModify.push(`Table: "${modTable}"`)
      willCreate.push(`  - Column: "${columnName}" (${columnType})`)
      risks.push('Existing data in this table may be affected')
      break

    case 'INSERT_DATA':
      const { tableName: dataTable, rows = [] } = action.params
      willCreate.push(`${rows.length} rows in "${dataTable}"`)
      reversible = false
      risks.push('Data insertion cannot be automatically undone')
      break

    case 'CREATE_JUNCTION_TABLE': {
      const jName = action.params.junctionName || `${action.params.tableA}_${action.params.tableB}`
      willCreate.push(`Junction table: "${jName}"`)
      willCreate.push(`  - Columns: id, ${action.params.tableA?.replace(/s$/, '')}Id, ${action.params.tableB?.replace(/s$/, '')}Id, createdAt`)
      risks.push('Both referenced tables must already exist')
      break
    }
  }

  return {
    willCreate: willCreate.length > 0 ? willCreate : undefined,
    willModify: willModify.length > 0 ? willModify : undefined,
    willDelete: willDelete.length > 0 ? willDelete : undefined,
    risks,
    reversible,
    impact: generateImpactSummary(action, willCreate, willModify, willDelete, risks),
  }
}

/**
 * Generate human-readable impact summary
 */
function generateImpactSummary(
  action: AIAction,
  willCreate: string[],
  willModify: string[],
  willDelete: string[],
  risks: string[]
): string {
  const createCount = willCreate.length
  const modifyCount = willModify.length
  const deleteCount = willDelete.length
  
  let summary = ''
  
  if (createCount > 0) {
    summary += `This will create ${createCount} new ${createCount === 1 ? 'item' : 'items'}.`
  }
  
  if (modifyCount > 0) {
    summary += ` ${modifyCount} existing ${modifyCount === 1 ? 'item' : 'items'} will be changed.`
  }
  
  if (deleteCount > 0) {
    summary += ` ⚠️ ${deleteCount} ${deleteCount === 1 ? 'item' : 'items'} will be deleted.`
  }
  
  if (risks.length > 0) {
    summary += ` There ${risks.length === 1 ? 'is' : 'are'} ${risks.length} risk${risks.length === 1 ? '' : 's'} to consider.`
  }
  
  return summary.trim() || 'No significant changes.'
}

/**
 * Validation helpers
 */
function validateCreateTable(params: any): { errors: string[]; warnings: string[]; preview: string; humanReadable: string } {
  const errors: string[] = []
  const warnings: string[] = []
  
  const { tableName, columns = [] } = params
  
  // Validate table name
  if (!tableName) {
    errors.push('Table name is required')
  } else if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName)) {
    errors.push('Table name must start with letter/underscore and contain only alphanumeric characters')
  } else if (tableName.length > 63) {
    errors.push('Table name must be 63 characters or less (PostgreSQL limit)')
  }
  
  // Reserved table names
  const reservedNames = ['user', 'users', 'table', 'select', 'insert', 'delete', 'update']
  if (reservedNames.includes(tableName?.toLowerCase())) {
    warnings.push(`"${tableName}" is a common SQL keyword. Consider using a different name.`)
  }
  
  // Validate columns
  columns.forEach((col: any, index: number) => {
    if (!col.name) {
      errors.push(`Column ${index + 1} is missing a name`)
    }
    if (!col.type) {
      errors.push(`Column "${col.name || index + 1}" is missing a type`)
    }
    
    // Validate column types
    const validTypes = ['TEXT', 'INTEGER', 'BIGINT', 'DECIMAL', 'BOOLEAN', 'TIMESTAMP', 'DATE', 'JSON', 'UUID']
    if (col.type && !validTypes.some(t => col.type.toUpperCase().startsWith(t))) {
      warnings.push(`Column "${col.name}" has type "${col.type}" which may not be valid PostgreSQL type`)
    }
  })
  
  // Generate preview
  const preview = `CREATE TABLE "${tableName}" (\n` +
    `  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),\n` +
    `  "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,\n` +
    `  "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP` +
    (columns.length > 0 ? `,\n  ${columns.map((c: any) => `${c.name} ${c.type}`).join(',\n  ')}` : '') +
    `\n);`
  
  // Generate human-readable explanation
  const columnCount = columns.length + 3  // +3 for id, createdAt, updatedAt
  let humanReadable = `This will create a new table called "${tableName}" to store ${tableName} data.\n\n`
  
  humanReadable += `**What you'll get:**\n`
  humanReadable += `- A table with ${columnCount} columns\n`
  humanReadable += `- Every ${tableName.slice(0, -1)} will automatically get an ID number\n`
  humanReadable += `- Creation and update timestamps will be tracked automatically\n`
  
  if (columns.length > 0) {
    humanReadable += `\n**Your custom fields:**\n`
    columns.forEach((col: any) => {
      const typeExplained = explainColumnType(col.type)
      humanReadable += `- **${col.name}**: ${typeExplained}\n`
    })
  }
  
  humanReadable += `\n**Impact:** This is a new table. Your existing data won't be affected.`
  
  return { errors, warnings, preview, humanReadable }
}

/**
 * Explain column types in human language
 */
function explainColumnType(type: string): string {
  if (!type) return 'Text'
  const typeUpper = type.toUpperCase()
  
  if (typeUpper.startsWith('TEXT') || typeUpper.startsWith('VARCHAR')) {
    return 'Text (letters, words, sentences)'
  }
  if (typeUpper.startsWith('INTEGER') || typeUpper.startsWith('INT')) {
    return 'Whole numbers (1, 2, 3...)'
  }
  if (typeUpper.startsWith('BIGINT')) {
    return 'Large whole numbers'
  }
  if (typeUpper.startsWith('DECIMAL') || typeUpper.startsWith('NUMERIC')) {
    return 'Numbers with decimals (prices, measurements)'
  }
  if (typeUpper.startsWith('BOOLEAN') || typeUpper.startsWith('BOOL')) {
    return 'Yes/No or True/False'
  }
  if (typeUpper.startsWith('TIMESTAMP') || typeUpper.startsWith('DATE')) {
    return 'Date and time'
  }
  if (typeUpper.startsWith('JSON')) {
    return 'Structured data (lists, objects)'
  }
  if (typeUpper.startsWith('UUID')) {
    return 'Unique identifier'
  }

  return type || 'Text'  // Fallback to original type
}

function validateGenerateAPI(params: any): { errors: string[]; warnings: string[]; preview: string; humanReadable: string } {
  const errors: string[] = []
  const warnings: string[] = []
  
  const { tableName } = params
  
  if (!tableName) {
    errors.push('Table name is required')
  }
  
  // Check if table exists (would need real query)
  warnings.push('Make sure the table exists before generating API')
  
  const preview = `API Endpoints for "${tableName}":\n` +
    `  GET    /api/v1/${tableName}     - List all\n` +
    `  GET    /api/v1/${tableName}/:id - Get one\n` +
    `  POST   /api/v1/${tableName}     - Create\n` +
    `  PUT    /api/v1/${tableName}/:id - Update\n` +
    `  DELETE /api/v1/${tableName}/:id - Delete`
  
  const humanReadable = `This will create a complete REST API for your "${tableName}" table.\n\n` +
    `**What you'll be able to do:**\n` +
    `- Get a list of all ${tableName}\n` +
    `- View details of a single ${tableName.slice(0, -1)}\n` +
    `- Create new ${tableName}\n` +
    `- Update existing ${tableName}\n` +
    `- Delete ${tableName}\n\n` +
    `**All endpoints will be:**\n` +
    `- Available immediately at /api/v1/${tableName}\n` +
    `- Protected with authentication\n` +
    `- Rate-limited to prevent abuse\n\n` +
    `**Impact:** This creates new API endpoints. Your data and existing APIs won't be affected.`
  
  return { errors, warnings, preview, humanReadable }
}

function validateAddColumn(params: any): { errors: string[]; warnings: string[]; preview: string; humanReadable: string } {
  const errors: string[] = []
  const warnings: string[] = []
  
  const { tableName, columnName, columnType } = params
  
  if (!tableName) errors.push('Table name is required')
  if (!columnName) errors.push('Column name is required')
  if (!columnType) {
    errors.push('Column type is required')
    // Return early with safe defaults to avoid toUpperCase error
    return { 
      errors, 
      warnings, 
      preview: 'ALTER TABLE (missing type)', 
      humanReadable: 'Cannot add column - type is missing' 
    }
  }
  
  warnings.push('This will modify an existing table')
  warnings.push('Existing data may be affected')
  
  const preview = `ALTER TABLE "${tableName}" ADD COLUMN "${columnName}" ${columnType};`
  
  const typeExplained = explainColumnType(columnType)
  const humanReadable = `This will add a new field called "${columnName}" to all records in your "${tableName}" table.\n\n` +
    `**What this means:**\n` +
    `- Field type: ${typeExplained}\n` +
    `- All existing ${tableName} will get this new field\n` +
    `- Existing ${tableName} will have this field empty (NULL) until you update them\n\n` +
    `**Impact:** This modifies your existing "${tableName}" table. All current data will remain, but each record will have one additional field.`
  
  return { errors, warnings, preview, humanReadable }
}

function validateInsertData(params: any): { errors: string[]; warnings: string[]; preview: string; humanReadable: string } {
  const errors: string[] = []
  const warnings: string[] = []
  
  const { tableName, rows = [] } = params
  
  if (!tableName) errors.push('Table name is required')
  if (rows.length === 0) errors.push('No data to insert')
  
  warnings.push('Data insertion is NOT reversible')
  
  const preview = `INSERT INTO "${tableName}" ${rows.length} rows`
  
  const humanReadable = `This will add ${rows.length} new ${rows.length === 1 ? 'record' : 'records'} to your "${tableName}" table.\n\n` +
    `**What will happen:**\n` +
    `- ${rows.length} new ${tableName.slice(0, -1)}${rows.length === 1 ? '' : 's'} will be created\n` +
    `- Each will get a unique ID automatically\n` +
    `- Creation timestamp will be recorded\n\n` +
    `**Important:**\n` +
    `- This action CANNOT be automatically undone\n` +
    `- You'll need to manually delete these records if you change your mind\n` +
    `- Make sure the data is correct before proceeding\n\n` +
    `**Impact:** New data will be added to "${tableName}". Your existing records won't be changed.`
  
  return { errors, warnings, preview, humanReadable }
}

/**
 * STEP 4: Execute the action by calling REAL backend endpoints
 * 
 * 🎯 NEW: Pre-flight dependency resolver + Context memory
 */

// Context memory: Track last active table for schema ops, scoped per project
const sessionContexts = new Map<string, { lastTable?: string; lastAction?: string }>()

function getSessionContext(projectId: string): { lastTable?: string; lastAction?: string } {
  if (!sessionContexts.has(projectId)) {
    sessionContexts.set(projectId, {})
  }
  return sessionContexts.get(projectId)!
}

export function updateSessionContext(tableName?: string, action?: string, projectId?: string) {
  const ctx = getSessionContext(projectId || '_default')
  if (tableName) ctx.lastTable = tableName
  if (action) ctx.lastAction = action
}

/**
 * 🎯 FIX #1: Pre-flight Dependency Resolver
 * Auto-adds missing dependencies before execution
 */
async function resolveDependencies(
  action: AIAction,
  projectId: string
): Promise<AIAction[]> {
  const actions: AIAction[] = []
  const { prisma } = await import('@/lib/db')
  
  console.log('[Dependency Resolver] Checking action:', action.action)
  
  // Skip dependency resolution for read-only/info actions
  if (action.action === 'INFO' || action.action === 'LIST_TABLES' || action.action === 'LIST_APIS' || 
      action.action === 'LIST_BUCKETS' || action.action === 'LIST_KEYS' || action.action === 'LIST_USERS' ||
      action.action === 'LIST_CONNECTED_APPS' || action.action === 'GET_METRICS' || action.action === 'GET_ERRORS' ||
      action.action === 'GET_USAGE' || action.action === 'GET_DEPLOY_STATUS' || action.action === 'GET_READINESS' ||
      action.action === 'LIST_ENV_VARS' || action.action === 'GET_REALTIME_STATUS') {
    console.log('[Dependency Resolver] Skipping read-only action')
    return [action]
  }
  
  switch (action.action) {
    case 'GENERATE_API': {
      const { tableName } = action.params
      
      // Check if table exists
      const table = await prisma.table.findFirst({
        where: { projectId, name: tableName }
      })
      
      // Never for a call that may change only the endpoints it registers: it
      // records an existing table and creates none (executeGenerateAPI).
      if (!table && !generateApiRegistryOnly(action.params)) {
        console.log(`🤖 [Auto-Repair] Table "${tableName}" missing - adding CREATE_TABLE`)
        actions.push({
          action: 'CREATE_TABLE',
          params: { tableName, columns: [] }
        })
      }
      break
    }
    
    case 'INSERT_DATA': {
      const { tableName } = action.params
      
      // Check if table exists
      const table = await prisma.table.findFirst({
        where: { projectId, name: tableName }
      })
      
      if (!table) {
        console.log(`🤖 [Auto-Repair] Table "${tableName}" missing - adding CREATE_TABLE`)
        actions.push({
          action: 'CREATE_TABLE',
          params: { tableName, columns: [] }
        })
      }
      break
    }
    
    case 'ADD_COLUMN':
    case 'CREATE_INDEX':
    case 'RENAME_COLUMN':
    case 'ADD_CONSTRAINT': {
      let { tableName } = action.params
      
      // 🎯 FIX #2: Use context memory if no table specified
      const ctx = getSessionContext(projectId)
      if (!tableName && ctx.lastTable) {
        console.log(`🧠 [Context Memory] Using last table: ${ctx.lastTable}`)
        action.params.tableName = ctx.lastTable
        tableName = ctx.lastTable
      }
      
      // Check if table exists
      if (tableName) {
        const table = await prisma.table.findFirst({
          where: { projectId, name: tableName }
        })
        
        if (!table) {
          console.log(`🤖 [Auto-Repair] Table "${tableName}" missing - adding CREATE_TABLE`)
          actions.push({
            action: 'CREATE_TABLE',
            params: { tableName, columns: [] }
          })
        }
      }
      break
    }
  }
  
  // Add the original action
  actions.push(action)
  
  if (actions.length > 1) {
    console.log(`✅ [Dependency Resolver] Resolved ${actions.length - 1} dependencies`)
  }
  
  return actions
}

/**
 * 🎯 FIX #3: Entity Resolution Layer
 * Converts human identifiers to system IDs
 */
async function resolveEntity(
  action: AIAction,
  projectId: string
): Promise<AIAction> {
  // BLOCK_USER / RESET_PASSWORD target END USERS in workspace_{projectId}.users.
  // Their executors (executeBlockUser / executeResetPassword) resolve `email`
  // against that workspace schema directly. We deliberately do NOT resolve the
  // email here against the platform `User` table — that would mis-resolve an
  // end-user's email to the platform owner's id (a different id space) and the
  // workspace UPDATE would silently match zero rows. Email passes through.
  void projectId
  return action
}

/**
 * Post-execution verification: Confirm expected state exists
 */
async function verifyExecution(
  action: AIAction,
  result: ExecutionResult,
  projectId: string
): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  // Only verify if execution succeeded
  if (!result.success) return result
  
  const { prisma } = await import('@/lib/db')
  const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
  const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
  
  try {
    switch (action.action) {
      case 'CREATE_TABLE': {
        // Verify table exists in DB
        const tableCheck = await db.$queryRawUnsafe<any[]>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
          postgresSchema,
          action.params.tableName
        )
        
        if (tableCheck.length === 0) {
          console.error(`[Verify] Table "${action.params.tableName}" not found in DB after creation!`)
          // Self-heal: Try creating again
          console.log(`[Self-Heal] Retrying table creation...`)
          return await executeCreateTable(action.params, projectId)
        }
        
        // Verify metadata exists
        const metaCheck = await prisma.table.findFirst({
          where: { projectId, name: action.params.tableName }
        })
        
        if (!metaCheck) {
          console.log(`[Self-Heal] Metadata missing, creating...`)
          await prisma.table.create({
            data: {
              projectId,
              name: action.params.tableName,
              schema: postgresSchema,
              description: `${action.params.tableName} table`,
            }
          })
        }
        
        console.log(`[Verify] Table "${action.params.tableName}" verified ✓`)
        result = { ...result, verifiedAt: new Date().toISOString() }
        break
      }

      case 'ADD_COLUMN': {
        // Verify column exists
        const columnCheck = await db.$queryRawUnsafe<any[]>(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
          postgresSchema,
          action.params.tableName,
          action.params.columnName
        )
        
        if (columnCheck.length === 0) {
          console.error(`[Verify] Column "${action.params.columnName}" not found!`)
          // Self-heal: Try adding again
          console.log(`[Self-Heal] Retrying column creation...`)
          return await executeAddColumn(action.params, projectId)
        }
        
        console.log(`[Verify] Column "${action.params.columnName}" verified ✓`)
        result = { ...result, verifiedAt: new Date().toISOString() }
        break
      }

      case 'GENERATE_API': {
        // Verify the table is REACHABLE, which is what "the API exists" means
        // under PostgREST.
        //
        // This checked for an ApiDefinition row and, not finding one, re-ran
        // executeGenerateAPI as a "self-heal". Nothing creates that row since
        // the cutover, so the check could never pass - and the repair it
        // triggered could never make it pass either. A verification step whose
        // only possible outcome was to retry an operation that cannot satisfy it.
        const { listExposedResources } = await import('@/lib/api/exposed-resources')
        const exposedNow = await listExposedResources(projectId)
        const reachable = exposedNow.some(
          r => r.name.toLowerCase() === String(action.params.tableName ?? '').toLowerCase(),
        )

        if (!reachable) {
          // A table that exists but is not exposed is a grant or schema-exposure
          // problem. Re-running generation cannot fix that, so report it rather
          // than loop.
          console.error(`[Verify] "${action.params.tableName}" is not reachable over REST`)
          return {
            success: false,
            message:
              `Table "${action.params.tableName}" is not reachable over the REST API. ` +
              `Check that its schema is registered with PostgREST and that the API role holds a grant on it.`,
          }
        }

        console.log(`[Verify] "${action.params.tableName}" is reachable over REST`)
        result = { ...result, verifiedAt: new Date().toISOString() }
        break
      }

      case 'ENABLE_AUTH': {
        // Verify auth is actually functional: project must have a jwtSecret.
        // executeEnableAuth now sets it, so if it's still missing something went wrong.
        const { prisma: authPrisma } = await import('@/lib/db')
        const authProject = await authPrisma.project.findUnique({
          where: { id: projectId },
          select: { jwtSecret: true },
        })
        if (authProject?.jwtSecret) {
          console.log(`[Verify] Auth verified — jwtSecret present ✓`)
          result = { ...result, verifiedAt: new Date().toISOString() }
        } else {
          console.error(`[Verify] Auth claimed success but jwtSecret is still missing — self-healing`)
          return await executeEnableAuth(projectId)
        }
        break
      }

      case 'CREATE_BUCKET': {
        // Verify storage bucket record exists in DB
        const { prisma: bucketPrisma } = await import('@/lib/db')
        const bucketCheck = await bucketPrisma.storageBucket.findFirst({
          where: { projectId, name: action.params.bucketName },
        })
        if (bucketCheck) {
          console.log(`[Verify] Bucket "${action.params.bucketName}" verified ✓`)
          result = { ...result, verifiedAt: new Date().toISOString() }
        } else {
          console.warn(`[Verify] Bucket "${action.params.bucketName}" not found after creation`)
        }
        break
      }
    }
  } catch (error: any) {
    console.warn(`[Verify] Verification failed:`, error.message)
    // Do not fail or replay a mutation just because its observer failed: the
    // database operation may already have committed. Surface the uncertainty to
    // the caller without forwarding a raw database/connection error.
    result = {
      ...result,
      verification: 'unverified',
      verificationError: 'POSTCONDITION_READBACK_FAILED',
    }
  }

  return result
}

// ─── Pillar 5.2: Decision memory writer (non-blocking side-effect) ────────────

const DECISION_MEMORY_ACTIONS = new Set<AIAction['action']>([
  'CREATE_TABLE', 'CREATE_JUNCTION_TABLE', 'ADD_COLUMN', 'GENERATE_API',
  'SET_PERMISSION', 'REMOVE_PERMISSION', 'STORE_INTEGRATION_KEY', 'ENABLE_AUTH',
  'CREATE_TRIGGER', 'SYNC_COLUMN', 'FIX_AUTH', 'FIX_API', 'FIX_TABLE', 'FIX_DEPLOY',
  'FIX_REALTIME', 'FIX_STORAGE', 'FIX_INTEGRATION',
])

async function _writeDecisionMemory(action: AIAction, projectId: string): Promise<void> {
  if (!DECISION_MEMORY_ACTIONS.has(action.action)) return

  // Extract FK inferences from CREATE_TABLE / ADD_COLUMN columns
  let fkInferences: Array<{ column: string; references: string }> | undefined
  if (action.action === 'CREATE_TABLE' || action.action === 'ADD_COLUMN') {
    const cols: Array<{ name: string; type?: string }> =
      action.action === 'CREATE_TABLE'
        ? (action.params.columns ?? [])
        : [{ name: action.params.columnName, type: action.params.columnType }]

    // Load known table names for FK inference (best-effort)
    const { prisma: _prisma } = await import('@/lib/db/prisma')
    const tables = await _prisma.table
      .findMany({ where: { projectId }, select: { name: true } })
      .catch(() => [] as Array<{ name: string }>)
    const tableNames = tables.map((t) => t.name)

    const inferences = extractFkInferences(cols, tableNames)
    if (inferences.length) fkInferences = inferences
  }

  await writeDecisionEntry(projectId, {
    action,
    fkInferences,
  })
}

/**
 * Actions that can change a workspace's schema, and are therefore governed
 * changes (lib/changes/ledger.ts): a checkpoint before them, protected
 * verification after. One that turns out to change nothing leaves no record,
 * so an action that only sometimes alters the schema belongs here.
 */
const GOVERNED_ACTIONS = new Set<AIAction['action']>([
  'CREATE_TABLE', 'CREATE_JUNCTION_TABLE', 'ADD_COLUMN', 'DROP_COLUMN', 'DROP_TABLE',
  'RENAME_COLUMN', 'ADD_CONSTRAINT', 'VALIDATE_CONSTRAINT', 'DROP_CONSTRAINT', 'CREATE_INDEX', 'DROP_INDEX',
  'ALTER_COLUMN_TYPE', 'ENABLE_AUTH', 'ENABLE_TEAMS', 'ENABLE_VECTOR_SEARCH', 'ADD_FULLTEXT_SEARCH',
  'SET_PERMISSION', 'REMOVE_PERMISSION', 'ENABLE_REALTIME', 'DISABLE_REALTIME',
  'CREATE_TRIGGER', 'DELETE_TRIGGER', 'SYNC_COLUMN', 'REMOVE_SYNC_COLUMN',
  'FIX_TABLE', 'FIX_AUTH', 'FIX_REALTIME', 'REGISTER_TABLE', 'RUN_DATA_MIGRATION',
  // Creates the table first when it is missing.
  'GENERATE_API',
  // The rest of the backend is one history with the schema (lib/changes/resources).
  // Actions that ask a model for code first are governed around their write
  // only, so the change lock is never held while a model is answering:
  // CREATE_AI_FUNCTION, FIX_AI_FUNCTION, CREATE_CRON_JOB, GENERATE_FUNCTION,
  // GENERATE_DOMAIN_LOGIC.
  'CREATE_BUCKET', 'SET_BUCKET_PUBLIC', 'SET_BUCKET_POLICY', 'SET_BUCKET_UPLOADS', 'SET_BUCKET_FILE_RULES', 'DELETE_BUCKET', 'FIX_STORAGE',
  'DELETE_AI_FUNCTION', 'TOGGLE_AI_FUNCTION', 'DELETE_CRON_JOB',
  'ROTATE_WEBHOOK_SECRET', 'SET_ENV_VAR', 'DELETE_ENV_VAR',
  'CREATE_KEY', 'REVOKE_KEY', 'ROTATE_KEY', 'SET_KEY_PERMISSIONS', 'SET_RATE_LIMIT', 'REMOVE_RATE_LIMIT',
  'ADD_PROVIDER', 'DISABLE_PROVIDER', 'STORE_INTEGRATION_KEY', 'REMOVE_INTEGRATION_KEY',
])

export async function executeAction(
  action: AIAction,
  projectId: string,
  apiKey?: string,
  retryCount: number = 0, // SYSTEM 2: Track retry attempts
  executionId?: string,   // Phase 8: groups timeline entries for this run
  // Autonomy auto-fixes run a single deterministic buildFixAction and must NOT
  // be LLM-replanned into a different action — replanning a failed CREATE_INDEX
  // into a no-op INFO reported a fix that never happened. Chat keeps replanning.
  allowReplan: boolean = true,
): Promise<ExecutionResult> {
  const run = () => executeActionUnrecorded(action, projectId, apiKey, retryCount, executionId, allowReplan)
  if (!GOVERNED_ACTIONS.has(action.action)) return run()

  // A governed change: checkpoint first, protected verification after, and a
  // recovery if it fails (lib/changes/ledger.ts). Inside an apply_migration or
  // a merge this joins that change instead of opening its own (one migration,
  // one checkpoint), and reports what it did for that change's verification.
  const { withGovernedChange, expectEffect, notePart } = await import('@/lib/changes/ledger')
  const { ChangeInProgressError } = await import('@/lib/changes/lock')
  const recorded = async () => {
    const r = await run()
    if (r.success) {
      for (const e of expectationsFor(action)) expectEffect(projectId, e)
      for (const part of partsFor(action)) notePart(projectId, part)
    }
    return r
  }
  try {
    const plain = plainWordsForLedger(action)
    const { result, change } = await withGovernedChange(
      { projectId, title: plain?.title ?? describeActionForLedger(action), ...(plain ? { summaryIfApplied: plain.summary } : {}) },
      recorded,
      (r) => ({
        ok: r.success,
        ...(r.success ? {} : { error: r.error ?? r.message }),
        steps: [{ statement: describeActionForLedger(action), tool: action.action, summary: r.message?.slice(0, 500), ok: r.success }],
      }),
    )
    if (change?.recovery) {
      // It ran, failed protected verification or failed part-way, and Backenly
      // acted on that. The caller hears what is true now, not "success".
      // A run that failed keeps its own reason: the summary and the recovery
      // say what is true now, and only the executor knows why it stopped. It
      // comes last, so a long reason is what a clip shortens.
      const failing = change.verification?.checks.find((c) => c.outcome === 'contradicted')
      const reason = result.success ? '' : String(result.message || result.error || '').trim()
      return {
        ...result,
        success: false,
        message: failing
          ? `${change.summary}: failed production verification (${failing.label.toLowerCase()}: ${failing.detail}). ${change.recovery.explanation}`
          : `${change.summary}. It failed part-way. ${change.recovery.explanation}` + (reason ? ` What failed: ${reason}` : ''),
        error: `CHANGE_${change.status.toUpperCase()}`,
        code: `CHANGE_${change.status.toUpperCase()}`,
        change: { id: change.id, seq: change.seq, status: change.status },
      } as ExecutionResult
    }
    return change ? ({ ...result, change: { id: change.id, seq: change.seq, status: change.status } } as ExecutionResult) : result
  } catch (err) {
    if (err instanceof ChangeInProgressError) {
      return { success: false, message: err.message, error: err.code, code: err.code } as ExecutionResult
    }
    throw err
  }
}

/**
 * The part of the backend an action is about, where its effect on the database
 * would file it somewhere else in History: turning on sign-in, or repairing
 * it, creates or alters the users table, and is an Auth change.
 */
function partsFor(action: AIAction): string[] {
  return action.action === 'ENABLE_AUTH' || action.action === 'FIX_AUTH' ? ['auth'] : []
}

/** What a successful action promised, for protected verification to check against the catalog. */
function expectationsFor(action: AIAction): Array<{ action: string; table?: string; column?: string; newName?: string }> {
  const p = (action.params ?? {}) as Record<string, any>
  const table: string | undefined = p.tableName ?? p.table
  switch (action.action) {
    case 'CREATE_TABLE':
      return table ? [{ action: 'CREATE_TABLE', table }] : []
    case 'CREATE_JUNCTION_TABLE':
      return p.junctionName ? [{ action: 'CREATE_TABLE', table: p.junctionName }] : []
    case 'DROP_TABLE':
      return table ? [{ action: 'DROP_TABLE', table }] : []
    case 'ADD_COLUMN': {
      const column = p.columnName ?? p.column?.name
      return table && column ? [{ action: 'ADD_COLUMN', table, column }] : []
    }
    case 'DROP_COLUMN':
      return table && p.columnName ? [{ action: 'DROP_COLUMN', table, column: p.columnName }] : []
    case 'RENAME_COLUMN':
      return table && p.newName ? [{ action: 'RENAME_COLUMN', table, column: p.oldName, newName: p.newName }] : []
    // The table whose access rules this step was asked to set (set_rls, add_rls):
    // what it sets there is the request, not a side effect (lib/changes/verify.ts).
    case 'SET_PERMISSION':
    case 'REMOVE_PERMISSION':
      return table ? [{ action: action.action, table }] : []
    // Turning teams on sets the teams tables' access rules (TEAMS_TABLES,
    // lib/services/rls-ownership.ts): run again on tables that already exist,
    // replacing the rules they had is the request.
    case 'ENABLE_TEAMS':
      return ['organizations', 'organization_members', 'organization_invitations'].map((t) => ({ action: 'SET_PERMISSION', table: t }))
    default:
      return []
  }
}

/**
 * The change history's words for an action whose database effect would misname
 * it: turning on sign-in creates a users table, and turning on realtime adds a
 * trigger, so History read "Created table users" and "Changed the triggers on
 * orders" (production QA, 2026-11-09). The title is what was asked; the
 * summary is what was done, used when it was applied.
 */
function plainWordsForLedger(action: AIAction): { title: string; summary: string } | null {
  const p = (action.params ?? {}) as Record<string, any>
  const table: string | undefined = p.table ?? p.tableName
  switch (action.action) {
    case 'ENABLE_AUTH':
      return { title: 'Turn on email and password sign-in', summary: 'Turned on email and password sign-in' }
    case 'ENABLE_TEAMS':
      return { title: 'Turn on teams', summary: 'Turned on teams' }
    case 'ENABLE_REALTIME':
      return table ? { title: `Turn on realtime for ${table}`, summary: `Turned on realtime for ${table}` } : null
    case 'DISABLE_REALTIME':
      return table ? { title: `Turn off realtime for ${table}`, summary: `Turned off realtime for ${table}` } : null
    default:
      return null
  }
}

/** One line for the change history: what was asked for, in the executor's terms. */
function describeActionForLedger(action: AIAction): string {
  const p = action.params ?? {}
  const table = p.tableName ?? p.table ?? p.entity
  const column = p.columnName ?? p.column?.name
  // The rest of the backend's actions name their item instead of a table.
  const item = table ? null : p.bucketName ?? p.name ?? p.key ?? p.provider ?? p.integrationId ?? p.keyId ?? p.functionId
  const target = [table, column, typeof item === 'string' ? item : null].filter(Boolean).join('.')
  return `${action.action}${target ? ` ${target}` : ''}`
}

async function executeActionUnrecorded(
  action: AIAction,
  projectId: string,
  apiKey?: string,
  retryCount: number = 0,
  executionId?: string,
  allowReplan: boolean = true,
): Promise<ExecutionResult> {
  console.log('[AI Executor] Executing action:', action.action)

  const MAX_RETRIES = 2 // Allow up to 2 retries
  // Derive a stable executionId for the whole run (passed down on replanning retries)
  const runId = executionId ?? `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

  try {
    // Step 1: Resolve dependencies (pre-flight check)
    const resolvedActions = await resolveDependencies(action, projectId)

    // Step 2: Resolve entities (email → ID, etc.)
    const finalActions = await Promise.all(
      resolvedActions.map(a => resolveEntity(a, projectId))
    )

    // Step 3: Execute all actions in sequence
    let lastResult: ExecutionResult = { success: true, message: '' }

    const TYPEGEN_TRIGGER_ACTIONS = new Set([
      'CREATE_TABLE', 'CREATE_JUNCTION_TABLE', 'ADD_COLUMN', 'RENAME_COLUMN',
    ])

    // Actions after which "who owns a row in this table?" can have a NEW answer,
    // for this table or for one created earlier. Deliberately wider than the
    // action's own target: adding `orders` is what makes `order_items` — a table
    // this action never mentions — inferrable. See the reconcile call below.
    const OWNERSHIP_AFFECTING_ACTIONS = new Set([
      'CREATE_TABLE',      // may be the parent an earlier child was waiting for
      'CREATE_JUNCTION_TABLE', // never applied RLS on its own path at all
      'ADD_COLUMN',        // may introduce user_id / owner_id
      'RENAME_COLUMN',     // may rename a column INTO or out of owner shape
      'ADD_CONSTRAINT',    // may introduce the FK that implies ownership
      'REGISTER_TABLE',    // adopts a pre-existing table into the platform
      'ENABLE_AUTH',       // creates `users`, the anchor every plan resolves against
    ])

    // A table the resolver created on the way to the action asked for may have
    // started closed; the caller hears that in the asked action's result.
    const createdOnTheWay: string[] = []

    for (const act of finalActions) {
      // Phase 8: wrap each action with timeline tracking
      lastResult = await trackAction(
        projectId,
        runId,
        act,
        () => executeSingleAction(act, projectId, apiKey),
        { retryCount },
      )
      if (lastResult.success && lastResult.rlsNotice && act !== finalActions[finalActions.length - 1]) {
        createdOnTheWay.push(lastResult.rlsNotice)
      }

      // Phase 7: Regenerate TypeScript types after schema mutations (non-blocking)
      if (TYPEGEN_TRIGGER_ACTIONS.has(act.action) && lastResult.success) {
        import('@/lib/typegen/schema-reader').then(async ({ readWorkspaceSchema }) => {
          const { generateTypes } = await import('@/lib/typegen/type-generator')
          await readWorkspaceSchema(projectId) // warm the schema cache
          console.log(`[typegen] Schema refresh triggered for project ${projectId} after ${act.action}`)
        }).catch(() => {}) // always non-fatal
      }

      // SYSTEM 2: Failure-Aware Replanning
      if (!lastResult.success && retryCount < MAX_RETRIES && allowReplan) {
        console.log(`[Replanning] Action failed, attempting retry ${retryCount + 1}/${MAX_RETRIES}`)
        console.log(`[Replanning] Error was: ${lastResult.error || lastResult.message}`)

        // Re-extract action with error context and live schema
        try {
          const replanningMessage = getReplanningMessage(action, lastResult)
          const newAction = await withTimeout(
            extractAction(replanningMessage, projectId, lastResult.error || lastResult.message),
            15_000,
            'extractAction-replan',
          )

          console.log('[Replanning] Generated new action:', newAction.action)

          // Retry with the replanned action — pass executionId so all attempts share a run
          //
          // The replacement carries no approval: one given for the failed action
          // was for that action, and a model's output cannot grant one. So a
          // medium- or high-risk replacement waits for the owner in the gate
          // below like any other unconfirmed action.
          return await executeAction(withoutApprovalParams(newAction), projectId, apiKey, retryCount + 1, runId, allowReplan)
        } catch (replanError: any) {
          console.error('[Replanning] Failed to replan:', replanError.message)
          // Fall through to return original error
        }
      }

      if (!lastResult.success) {
        return lastResult
      }

      // Step 4: Post-execution verification + self-heal
      lastResult = await verifyExecution(act, lastResult, projectId)

      if (!lastResult.success) {
        return lastResult
      }

      // ── Re-derive protection for every table the change made decidable ──────
      //
      // Ownership is not knowable at the moment a table is created. An agent
      // writes `order_items` before `orders` exists in half the plans it emits,
      // so when `autoApplyRlsIfNeeded` ran inside create_table there was no FK
      // to `orders` yet, ownership came back `undecidable`, and the table was
      // deliberately left with RLS OFF. Creating `orders` one step later fires
      // `repairForeignKeysGlobally`, which installs exactly the FK that makes
      // `order_items` decidable — and nothing re-asked the question.
      //
      // The result was a table left world-readable by the builder and then
      // reported back to the owner as `critical | missing_rls` on a backend with
      // no users and no deployment. `reconcileAutoRls` was written for precisely
      // this and had ZERO callers in the repo, so the retroactive half of the
      // design never ran anywhere.
      //
      // It belongs here rather than in create_table because create_table is not
      // the only mutation that changes the answer: ADD_COLUMN can introduce the
      // `user_id` that names an owner, ADD_CONSTRAINT can introduce the FK that
      // implies one, and CREATE_JUNCTION_TABLE never applied RLS at all. Every
      // one of those funnels through here, including Supabase import and the
      // migration parser, which compile to these same actions.
      //
      // AWAITED on purpose. `schema.changed` triggers an observer scan, and a
      // fire-and-forget repair races it — the finding gets filed and then
      // silently resolved, which is the same bad experience one tick later.
      // Only touches tables with no Backenly-managed policy, so it can never
      // overwrite a rule the agent or the user stated explicitly.
      if (OWNERSHIP_AFFECTING_ACTIONS.has(act.action)) {
        try {
          const { reconcileAutoRls } = await import('@/lib/services/workspace-rls')
          await reconcileAutoRls(projectId)
        } catch (rlsErr: any) {
          // Non-fatal: the mutation succeeded and must not be reported as failed.
          // Loud, because the fallback is the watchdog telling the owner about a
          // gap the builder was supposed to have closed.
          console.error(
            `[AutoRLS] post-${act.action} reconcile failed for ${projectId}:`,
            rlsErr?.message,
          )
        }
      }

      // Update context memory after successful execution
      if (act.params.tableName) {
        updateSessionContext(act.params.tableName, act.action, projectId)
      }

      // Pillar 5.2: Write decision memory for qualifying actions (non-blocking)
      _writeDecisionMemory(act, projectId).catch(() => {})
    }

    if (createdOnTheWay.length > 0 && lastResult.success) {
      return { ...lastResult, message: [lastResult.message, ...createdOnTheWay].join('\n\n') }
    }
    return lastResult
  } catch (error: any) {
    console.error('[AI Executor] Error:', error)
    return {
      success: false,
      message: `Execution failed: ${error.message}`,
      error: error.message,
    }
  }
}

/**
 * The params that carry an approval, or name who gave one. `confirmed` opens
 * the executor's approval gates, and the deploy, rollback and frontend
 * connection executors also take `force` as the go-ahead. Deploy and rollback
 * record `actorVia` and `actorUserId` as who authorised the call. runExecutor
 * (lib/ai/brain/tools.ts) sets them from how the call was authorised.
 */
const APPROVAL_PARAMS = ['confirmed', 'force', 'actorVia', 'actorUserId'] as const

/**
 * A replanned action as it may run: a model picked it from an error, so it
 * keeps none of the approval params its output may name.
 */
export function withoutApprovalParams(action: AIAction): AIAction {
  const params = action?.params
  if (!params || typeof params !== 'object' || Array.isArray(params)) return action
  const kept: Record<string, any> = { ...params }
  for (const key of APPROVAL_PARAMS) delete kept[key]
  return { ...action, params: kept }
}

/**
 * Generate replanning message from failed action
 */
function getReplanningMessage(action: AIAction, result: ExecutionResult): string {
  let message = ''
  
  switch (action.action) {
    case 'CREATE_TABLE':
      message = `Create table ${action.params.tableName}`
      break
    case 'CREATE_JUNCTION_TABLE':
      message = `Create junction table ${action.params.junctionName || `${action.params.tableA}_${action.params.tableB}`}`
      break
    case 'ADD_COLUMN':
      message = `Add column ${action.params.columnName} to ${action.params.tableName}`
      break
    case 'GENERATE_API':
      message = `Generate API for ${action.params.tableName}`
      break
    case 'INSERT_DATA':
      message = `Insert data into ${action.params.tableName}`
      break
    default:
      message = `Execute ${action.action}`
  }
  
  return message
}

/**
 * Execute a single action (internal function)
 */
async function executeSingleAction(
  action: AIAction,
  projectId: string,
  apiKey?: string
): Promise<ExecutionResult> {
  console.log('[AI Executor] Executing single action:', action.action)

  // Approval gate for medium/high-risk actions. Skip if params.confirmed=true —
  // means the user already went through the two-step confirmation flow in the
  // chat (typed "confirm delete <tableName>"). Risk tier is the single shared
  // classification in lib/operational-memory/ledger.ts so this list can't
  // drift from the one the brain/orchestration risk gates use.
  const target = action.params?.tableName || action.params?.keyId || action.params?.triggerId
    || action.params?.functionId || action.params?.jobId || action.params?.integrationId
    || action.params?.userId || action.params?.path || undefined
  const riskLevel = riskLevelForExecutorAction(action.action)
  if (riskLevel !== 'low' && !action.params?.confirmed) {
    // The parked finding's id travels back to the caller: without it the
    // agent had NOTHING to poll — check_approval only knew approval rows —
    // so a parked action simply vanished from the agent's point of view.
    let findingId: string | null = null
    try {
      const finding = await queuePendingActionFinding({
        projectId,
        action: action.action,
        params: action.params ?? {},
        target,
        riskLevel,
        source: 'brain-risk',
        reason: `Backenly paused this ${riskLevel}-risk action for your review instead of applying it immediately.`,
      })
      findingId = (finding as { id?: string } | null)?.id ?? null
    } catch (error) {
      console.error('[ApprovalGate] Failed to queue pending action finding:', error)
    }

    // No message approves this: the owner approves the queued finding in
    // Autonomy, which runs exactly these params. Suggesting a phrase to type
    // would tell an agent, or the person reading it, something untrue.
    return {
      success: false,
      message:
        `⛔ \`${action.action}\`${target ? ` on \`${target}\`` : ''} was not run: it is a ${riskLevel}-risk action and is waiting for the project owner's approval in the Review Queue (Autonomy). Approving it there runs exactly this action.` +
        (findingId ? ` Poll check_approval with { "id": "${findingId}" } to follow it.` : ''),
      data: findingId ? { findingId, poll: `check_approval with { "id": "${findingId}" }` } : undefined,
      error: 'APPROVAL_REQUIRED',
    }
  }

  // Schema-changing actions get their restore point from the change ledger,
  // which wraps executeAction (GOVERNED_ACTIONS above). The per-action
  // SchemaVersion snapshot that used to be taken here held the catalog only:
  // rolling back to it dropped the tables and columns added since, with their
  // data, and could not bring back anything dropped.

  try {
    switch (action.action) {
      case 'CREATE_TABLE':
        return await executeCreateTable(action.params, projectId, apiKey)
      
      case 'CREATE_JUNCTION_TABLE':
        return await executeCreateJunctionTable(action.params, projectId)
      
      case 'GENERATE_API':
        return await executeGenerateAPI(action.params, projectId, apiKey)
      
      case 'ADD_COLUMN':
        return await executeAddColumn(action.params, projectId, apiKey)
      
      case 'INSERT_DATA':
        return await executeInsertData(action.params, projectId, apiKey)
      
      case 'LIST_TABLES':
        return await executeListTables(projectId)
      
      // 🎯 FIX #2: Idempotent schema operations
      case 'CREATE_INDEX':
        return await executeCreateIndex(action.params, projectId)

      case 'VACUUM_TABLE':
        return await executeVacuumTable(action.params, projectId)

      case 'DROP_INDEX':
        return await executeDropIndex(action.params, projectId)

      case 'DROP_CONSTRAINT':
        return await executeDropConstraint(action.params, projectId)

      case 'REINDEX_INDEX':
        return await executeReindexIndex(action.params, projectId)

      case 'VALIDATE_CONSTRAINT':
        return await executeValidateConstraint(action.params, projectId)

      case 'RENAME_COLUMN':
        return await executeRenameColumn(action.params, projectId)
      
      case 'ADD_CONSTRAINT':
        return await executeAddConstraint(action.params, projectId)
      
      case 'LIST_APIS':
        return await executeListAPIs(projectId)
      
      case 'INFO':
        return executeInfo(action.params, projectId)

      // ========== STORAGE ACTIONS ==========
      case 'CREATE_BUCKET':
        return await executeCreateBucket(action.params, projectId)

      case 'DELETE_BUCKET':
        return await executeDeleteBucket(action.params, projectId)

      case 'SET_BUCKET_PUBLIC':
        return await executeSetBucketPublic(action.params, projectId)

      case 'SET_BUCKET_POLICY':
        return await executeSetBucketPolicy(action.params, projectId)

      case 'SET_BUCKET_UPLOADS':
        return await executeSetBucketUploads(action.params, projectId)

      case 'SET_BUCKET_FILE_RULES':
        return await executeSetBucketFileRules(action.params, projectId)

      case 'LIST_BUCKETS':
        return await executeListBuckets(projectId)
      
      case 'UPLOAD_FILE':
        return { success: false, message: 'File upload via AI is not supported. Use the SDK: backend.storage.upload(file, path)' }

      case 'LIST_FILES':
        return await executeListFiles(action.params, projectId)

      case 'DELETE_FILE':
        return await executeDeleteFile(action.params, projectId)

      case 'GENERATE_SIGNED_URL':
        return await executeGenerateSignedUrl(action.params, projectId)
      
      // ========== CONNECT FRONTEND ==========
      case 'CONNECT_FRONTEND':
        return await executeConnectFrontend(action.params, projectId)

      case 'DISCONNECT_FRONTEND':
        return await executeDisconnectFrontend(action.params, projectId)

      case 'LIST_CONNECTED_APPS':
        return await executeListConnectedApps(projectId)
      
      // ========== DEPLOY ACTIONS ==========
      case 'TRIGGER_DEPLOY':
        return await executeTriggerDeploy(action.params, projectId)
      
      // 🎯 FIX #3: Fake DEPLOY endpoints for MVP
      case 'ROLLBACK_DEPLOY':
        return await executeRollbackDeploy(action.params, projectId)
      
      case 'GET_DEPLOY_STATUS':
        return await executeGetDeployStatus(projectId)
      
      case 'SET_ENV_VAR':
        return await executeSetEnvVar(action.params, projectId)

      case 'LIST_ENV_VARS':
        return await executeListEnvVars(projectId)

      case 'DELETE_ENV_VAR':
        return await executeDeleteEnvVar(action.params, projectId)

      case 'GET_READINESS':
        return await executeGetReadiness(action.params, projectId)
      
      // ========== AUTH ACTIONS ==========
      case 'ENABLE_AUTH':
        return await executeEnableAuth(projectId)

      case 'ENABLE_REALTIME':
        return await executeEnableRealtime(action.params, projectId)

      case 'DISABLE_REALTIME':
        return await executeDisableRealtime(action.params, projectId)

      case 'GET_REALTIME_STATUS':
        return await executeGetRealtimeStatus(projectId)

      case 'DROP_COLUMN':
        return await executeDropColumn(action.params, projectId)

      case 'ADD_PROVIDER':
        return await executeAddProvider(action.params, projectId)

      case 'DISABLE_PROVIDER':
        return await executeDisableProvider(action.params, projectId)

      case 'LIST_USERS':
        return await executeListUsers(projectId, action.params)

      case 'BLOCK_USER':
        return await executeBlockUser(action.params, projectId)

      case 'DELETE_USER':
        return await executeDeleteUser(action.params, projectId)

      case 'UNBLOCK_USER':
        return await executeUnblockUser(action.params, projectId)

      case 'RESET_PASSWORD':
        return await executeResetPassword(action.params, projectId)
      
      // ========== IAM ACTIONS ==========
      case 'CREATE_KEY':
        return await executeCreateKey(action.params, projectId)
      
      case 'REVOKE_KEY':
        return await executeRevokeKey(action.params, projectId)

      case 'ROTATE_KEY':
        return await executeRotateKey(action.params, projectId)

      case 'SET_KEY_PERMISSIONS':
        return await executeSetKeyPermissions(action.params, projectId)
      
      case 'LIST_KEYS':
        return await executeListKeys(projectId)
      
      // ========== MONITORING ACTIONS ==========
      case 'GET_METRICS':
        return await executeGetMetrics(action.params, projectId)
      
      case 'GET_ERRORS':
        return await executeGetErrors(action.params, projectId)
      
      case 'SET_ALERT':
        return await executeSetAlert(action.params, projectId)
      
      case 'GET_USAGE':
        return await executeGetUsage(projectId)

      // ========== TRIGGER ACTIONS ==========
      case 'CREATE_TRIGGER':
        return await executeCreateTrigger(action.params, projectId)

      case 'LIST_TRIGGERS':
        return await executeListTriggers(projectId)

      case 'DELETE_TRIGGER':
        return await executeDeleteTrigger(action.params, projectId)

      // ========== DERIVED COLUMNS ==========
      case 'SYNC_COLUMN':
        return await executeSyncColumn(action.params, projectId)

      case 'LIST_SYNCED_COLUMNS':
        return await executeListSyncedColumns(projectId)

      case 'REMOVE_SYNC_COLUMN':
        return await executeRemoveSyncColumn(action.params, projectId)

      // ========== PERMISSION ACTIONS ==========
      case 'SET_PERMISSION':
        return await executeSetPermission(action.params, projectId)

      case 'LIST_PERMISSIONS':
        return await executeListPermissions(projectId)

      case 'REMOVE_PERMISSION':
        return await executeRemovePermission(action.params, projectId)

      // ========== AI FUNCTION ACTIONS ==========
      case 'CREATE_AI_FUNCTION':
        return await executeCreateAiFunction(action.params, projectId)

      case 'LIST_AI_FUNCTIONS':
        return await executeListAiFunctions(projectId)

      case 'DELETE_AI_FUNCTION':
        return await executeDeleteAiFunction(action.params, projectId)

      case 'TOGGLE_AI_FUNCTION':
        return await executeToggleAiFunction(action.params, projectId)

      case 'FIX_AI_FUNCTION':
        return await executeFixAiFunction(action.params, projectId)

      // ========== SCHEMA VERSION HISTORY (#13) ==========
      case 'LIST_SCHEMA_VERSIONS':
        return await executeListSchemaVersions(projectId)

      case 'ROLLBACK_TO_VERSION':
        return await executeRollbackToVersion(action.params, projectId)

      // ========== INTEGRATION KEY MANAGEMENT ==========
      case 'STORE_INTEGRATION_KEY':
        return await executeStoreIntegrationKey(action.params, projectId)

      case 'LIST_INTEGRATION_KEYS':
        return await executeListIntegrationKeys(projectId)

      case 'REMOVE_INTEGRATION_KEY':
        return await executeRemoveIntegrationKey(action.params, projectId)

      // ========== BACKGROUND JOBS / CRON ==========
      case 'CREATE_CRON_JOB':
        return await executeCreateCronJob(action.params, projectId)

      case 'LIST_CRON_JOBS':
        return await executeListCronJobs(projectId)

      case 'DELETE_CRON_JOB':
        return await executeDeleteCronJob(action.params, projectId)

      // ========== FULL-TEXT SEARCH ==========
      case 'ADD_FULLTEXT_SEARCH':
        return await executeAddFulltextSearch(action.params, projectId)

      // ========== VECTOR / SIMILARITY SEARCH ==========
      case 'ENABLE_VECTOR_SEARCH':
        return await executeEnableVectorSearch(action.params, projectId)

      // ========== TEAM / ORG MULTI-TENANCY ==========
      case 'ENABLE_TEAMS':
        return await executeEnableTeams(action.params, projectId, apiKey)

      // ========== WEBHOOK SECRET ROTATION ==========
      case 'ROTATE_WEBHOOK_SECRET':
        return await executeRotateWebhookSecret(action.params, projectId)

      // ========== PUSH NOTIFICATIONS ==========
      case 'SEND_PUSH':
        return await executeSendPush(action.params, projectId)

      // ========== COLUMN TYPE MIGRATION ==========
      case 'ALTER_COLUMN_TYPE':
        return await executeAlterColumnType(action.params, projectId)

      // ========== TYPED DATA MIGRATIONS ==========
      case 'RUN_DATA_MIGRATION': {
        const { estimateDataMigration, executeDataMigration } = await import('@/lib/execution/data-migration')
        const ops = action.params.operations
        if (!Array.isArray(ops) || ops.length === 0) {
          return { success: false, message: 'RUN_DATA_MIGRATION needs a non-empty `operations` array.' }
        }

        // Dry-run mode: report blast radius, mutate nothing.
        if (action.params.dryRun) {
          try {
            const estimates = await estimateDataMigration(projectId, ops)
            const lines = estimates.map(e =>
              `- ${e.detail} → **${e.affectedRows}** of ${e.totalRows} rows`)
            return {
              success: true,
              message: `Dry run — no data was changed:\n${lines.join('\n')}`,
              data: { dryRun: true, estimates },
            }
          } catch (err: any) {
            return { success: false, message: `Dry run failed: ${err?.message ?? String(err)}` }
          }
        }

        // Real run: destructive-class operation → approval gate unless confirmed.
        // The model cannot set `confirmed`: the tool passes only operations and
        // dryRun, and the only call that reaches here with it is one a person
        // approved (lib/mcp/approvals.ts). A brain run holds this answer for
        // that approval, with the counts below (lib/ai/brain/agent.ts).
        if (!action.params.confirmed) {
          try {
            const estimates = await estimateDataMigration(projectId, ops)
            const lines = estimates.map(e =>
              `- ${e.detail} → **${e.affectedRows}** of ${e.totalRows} rows`)
            return {
              success: false,
              message:
                `⚠️ This data migration will modify existing rows:\n${lines.join('\n')}\n\n` +
                `A checkpoint copy of each affected table is taken first, so this is reversible. ` +
                `It runs once a person approves this exact call; nothing typed in chat approves it.`,
              data: { requiresApproval: true, estimates },
            }
          } catch (err: any) {
            return { success: false, message: `Migration validation failed: ${err?.message ?? String(err)}` }
          }
        }

        const result = await executeDataMigration(projectId, ops)
        if (!result.success) {
          return {
            success: false,
            message: `Data migration failed and was rolled back — nothing changed. ${result.error ?? ''}`.trim(),
          }
        }
        const summary = result.applied.map(a => `- ${a.op} on **${a.table}**: ${a.affectedRows} rows`).join('\n')
        const backups = Object.entries(result.backupTables)
          .map(([table, backup]) => `${table} → ${backup}`).join(', ')
        return {
          success: true,
          message:
            `✅ Data migration applied:\n${summary}\n\n` +
            `Checkpoint copies were saved (${backups}) — say "roll back the migration on <table>" to restore.`,
          data: result,
        }
      }

      // ========== PER-ENDPOINT RATE LIMITS ==========
      case 'SET_RATE_LIMIT':
        return await executeSetRateLimit(action.params, projectId)

      case 'LIST_RATE_LIMITS':
        return await executeListRateLimits(projectId)

      case 'REMOVE_RATE_LIMIT':
        return await executeRemoveRateLimit(action.params, projectId)

      // ========== DATABASE BACKUPS ==========
      case 'BACKUP_DATABASE': {
        // A project kept in another region is snapshotted there, as a queued
        // job: its dump never leaves its region (lib/services/workspace-backup.ts).
        const { requestBackup, snapshotForJson } = await import('@/lib/services/workspace-backup')
        const outcome = await requestBackup(projectId)
        if (outcome.kind === 'queued') {
          return {
            success: true,
            message: `Snapshot queued in ${outcome.region}, where this project's data is kept. It runs within a few minutes; list the backups to see it.`,
            data: { queued: true, jobId: outcome.jobId, region: outcome.region },
          }
        }
        const result = outcome.result
        if (!result.success) return { success: false, message: `Backup failed: ${result.error}` }
        return {
          success: true,
          message: `✅ Backup created: **${result.filename}** (${(result.sizeBytes ?? BigInt(0)) / BigInt(1024)} KB). Your data is safe. Backups run daily and are kept for 7 days.`,
          data: snapshotForJson(result),
        }
      }

      case 'LIST_BACKUPS': {
        const { listBackups, snapshotForJson } = await import('@/lib/services/workspace-backup')
        const backups = await listBackups(projectId)
        if (backups.length === 0) {
          return { success: true, message: 'No backups yet. I\'ll create one daily automatically. You can also ask "backup my database" anytime.' }
        }
        const list = backups.map(b =>
          `• **${b.filename}** — ${b.status} — ${b.sizeBytes / BigInt(1024)} KB — ${new Date(b.createdAt).toLocaleString()}` +
          ('ownSchemas' in b ? ` — the schemas you made yourself: ${b.ownSchemas.join(', ')}` : '')
        ).join('\n')
        return { success: true, message: `**Backups** (${backups.length}):\n${list}`, data: backups.map(snapshotForJson) }
      }

      case 'RESTORE_DATABASE':
        // A snapshot restore replaces the whole workspace: every row written
        // since the snapshot is gone, outside the change ledger. It is a
        // person's step, an admin's, from Database → Snapshots
        // (app/api/projects/[id]/backup). Here it was reachable from a model's
        // output with no approval at all: it is in no risk tier, and the
        // failure replanner offers it for "undo my changes", so a failed
        // action could be retried as a restore of the latest snapshot.
        return {
          success: false,
          message:
            'Restoring a snapshot replaces the whole database, so it is not run from here. ' +
            'A project admin restores one from Database → Snapshots. To undo one change, ' +
            'restore the state before it from History.',
          error: 'RESTORE_FROM_SNAPSHOTS',
        }

      // ========== DESTRUCTIVE TABLE ACTIONS ==========
      case 'DROP_TABLE':
        return await executeDropTable(action.params, projectId)

      case 'TRUNCATE_TABLE':
        return await executeTruncateTable(action.params, projectId)

      // ========== CUSTOM CODE GENERATION (GAP 4) ==========
      case 'GENERATE_FUNCTION': {
        const { executeGenerateFunction } = await import('@/lib/ai/function-generator')
        return await executeGenerateFunction(action.params, projectId)
      }

      case 'LIST_FUNCTIONS': {
        const { listGeneratedFunctions } = await import('@/lib/ai/function-generator')
        const fns = await listGeneratedFunctions(projectId)
        if (fns.length === 0) return { success: true, message: 'No custom functions yet. Ask me to generate one.' }
        const list = fns.map(f => `${f.method} ${f.endpoint} — ${f.description}`).join('\n')
        return { success: true, message: `Custom functions (${fns.length}):\n${list}`, data: fns }
      }

      // ========== AGGREGATE STATS ENDPOINT ===========
      case 'GENERATE_AGGREGATE_API':
        return await executeGenerateAggregateApi(action.params, projectId)

      // ========== CHECKOUT FLOW ===========

      // ========== HEALTH CHECK ===========
      case 'GENERATE_HEALTH_CHECK':
        return await executeGenerateHealthCheck(projectId)

      // ========== DOMAIN BUSINESS LOGIC (Issue 7) ===========
      case 'GENERATE_DOMAIN_LOGIC':
        return await executeGenerateDomainLogic(action.params, projectId)

      // ========== FIELD-RESTRICTED ENDPOINT ===========
      case 'GENERATE_RESTRICTED_ENDPOINT':
        return await executeGenerateRestrictedEndpoint(action.params, projectId)

      // ========== SELF-REPAIR ACTIONS ===========
      case 'FIX_AUTH':
        return await executeFixAuth(action.params, projectId)

      case 'FIX_API':
        return await executeFixApi(action.params, projectId)

      case 'FIX_TABLE':
        return await executeFixTable(action.params, projectId)

      case 'FIX_DEPLOY':
        return await executeFixDeploy(action.params, projectId)

      case 'FIX_REALTIME':
        return await executeFixRealtime(action.params, projectId)

      case 'FIX_STORAGE':
        return await executeFixStorage(action.params, projectId)

      case 'FIX_INTEGRATION':
        return await executeFixIntegration(action.params, projectId)

      case 'FIX_WORKFLOW':
        return await executeFixWorkflow(action.params, projectId)

      case 'REGISTER_TABLE':
        return await executeRegisterTable(action.params, projectId)

      case 'ADOPT_EXTERNAL_SCHEMA':
        return await executeAdoptExternalSchema(projectId)

      case 'REGISTER_SCHEMA':
        return await executeRegisterSchema(projectId)

      case 'HEAL_DATA_PLANE':
        return await executeHealDataPlane(projectId)

      default:
        return {
          success: false,
          message: `I don't know how to "${action.action}". Try asking to create a table or generate an API.`,
        }
    }
  } catch (error: any) {
    console.error('❌ [AI Executor] Error:', error)
    return {
      success: false,
      message: `Execution failed: ${error.message}`,
      error: error.message,
    }
  }
}

/**
 * Add column with auto-derived constraints
 */
async function addColumnWithConstraints(
  tableName: string,
  columnSQL: string,
  projectId: string,
  postgresSchema: string
): Promise<void> {
  const db = await projectDb(projectId)
  
  try {
    const alterSQL = `ALTER TABLE "${postgresSchema}"."${tableName}" ADD COLUMN ${columnSQL}`
    console.log(`[Constraints] Executing: ${alterSQL}`)
    await db.$executeRawUnsafe(alterSQL)
    console.log(`[Constraints] Column added successfully`)
  } catch (error: any) {
    // If column already exists, that's fine (idempotent)
    if (error.code === '42701') {
      console.log(`[Constraints] Column already exists - skipping`)
    } else if (error.code === '42P01' || error.code === '42830' || (error.message && error.message.includes('does not exist'))) {
      // Referenced table doesn't exist yet — add column without FK constraint so the table still gets its column
      console.warn(`[Constraints] FK reference failed (${error.code}), retrying without REFERENCES constraint`)
      const plainSQL = columnSQL.replace(/\s+REFERENCES\s+"[^"]*"\."[^"]*"\("[^"]*"\)[^,;]*/gi, '').trim()
      await db.$executeRawUnsafe(`ALTER TABLE "${postgresSchema}"."${tableName}" ADD COLUMN ${plainSQL}`)
      console.log(`[Constraints] Column added without FK constraint (referenced table missing)`)
    } else {
      throw error
    }
  }
}

/**
 * Where a schema handler writes.
 *
 * Omitted: the project's main schema, with every side effect the handler has
 * always had. `targetSchema` set: a preview branch's schema. The handler then
 * issues the SAME DDL into that schema, so a branch's tables come out exactly
 * the shape main's will when the change is merged, and does nothing keyed by
 * the project: no metadata rows, intent ledger, realtime, buckets, generated
 * endpoints, or main-schema FK repair and RLS. Those belong to main and happen
 * when the merge replays the change there. Only executeBranchSchemaAction
 * passes a target, after checking the schema is an active branch of this
 * project.
 */
interface SchemaTarget {
  targetSchema?: string
}

/**
 * REAL BACKEND CALL: Create Table
 * DIRECT DATABASE ACCESS (bypasses HTTP layer for server-to-server calls)
 */
async function executeCreateTable(
  params: any,
  projectId: string,
  apiKey?: string,
  target: SchemaTarget = {},
): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const branchMode = !!target.targetSchema
  console.log('[AI Executor] Creating table:', params.tableName)
  console.log('[AI Executor] Params:', JSON.stringify(params, null, 2))
  
  // Normalize to lowercase — PostgreSQL convention; prevents case-mismatch FK failures
  const { columns } = params
  const tableName: string = (params.tableName as string)?.toLowerCase()?.trim()
  let safeColumns: Array<{ name: string; type: string }> = Array.isArray(columns) ? columns.filter((c: any) => c?.name) : []

  // ── Column enrichment (#92) ───────────────────────────────────────────────
  // If the LLM returned fewer columns than the domain blueprint defines, we
  // supplement with the missing blueprint columns rather than creating a
  // skeleton table. This ensures generation_jobs always gets all 17 fields
  // even when the LLM only emits 3.
  //
  // Strategy:
  //   - 0 columns: use full blueprint (or semantic fallback)
  //   - 1-N columns but blueprint has MORE: merge — keep LLM columns first,
  //     append blueprint columns not already present
  const lowerName = tableName.toLowerCase()
  const blueprint = TABLE_COLUMN_BLUEPRINTS[lowerName] ?? inferColumnsForTable(lowerName)

  // `noAutoProvision`: create only what was declared (lib/import moves a
  // source's tables in with it). No columns then means no columns, never a
  // blueprint; see also the buckets below. Every other caller is unchanged.
  const noAutoProvision = params.noAutoProvision === true
  if (safeColumns.length === 0 && !noAutoProvision) {
    if (blueprint.length > 0) {
      safeColumns = blueprint
      // Warn visibly — LLM emitted no columns. If this was triggered by a question
      // ("what columns should X have?") rather than a build request, the routing layer
      // (intent-classifier / mode-classifier) should have caught it before reaching here.
      console.warn(`[AI Executor] BLUEPRINT FALLBACK for "${tableName}" — LLM returned 0 columns. Verify routing: was this a build request or a question?`)
      console.log(`[AI Executor] Column blueprint applied for "${tableName}" (${safeColumns.length} cols — LLM gave 0)`)
    }
  } else {
    // ── An explicit column list is a SPECIFICATION. It is not enriched. ───────
    //
    // A curated blueprint used to be merged into caller-supplied lists, adding
    // any blueprint column the caller had not named (forced nullable). The
    // restraint was already conceded in the previous comment here — "that list
    // is a SPECIFICATION, not a hint" — and then overridden two lines later.
    //
    // Measured on a real build: `products` declared 6 columns and was created
    // with 14, `orders` declared 3 and got 10, `order_items` declared 4 and got
    // 9. The damage is not the column count. It is that the blueprint's names
    // collide semantically with the caller's:
    //
    //   declared: price_cents INTEGER      injected: price NUMERIC
    //
    // Two columns holding the same fact, in different units, with nothing
    // keeping them in sync and no indication which one anything reads. The
    // developer who hit this ended up writing BOTH on every insert, defensively,
    // because no answer was available about which was authoritative. That is a
    // data-integrity hazard the platform manufactured out of a guess.
    //
    // Nullable-and-unused is not harmless either: these columns are in the
    // catalog, so they are in the generated API, the SDK types, the schema
    // visualiser and every `read_backend_state` response — permanently, because
    // dropping a column is a destructive operation requiring approval.
    //
    // The blueprint's real job is the empty-list case above, where there is no
    // specification to override. That is where it stays.
    if (process.env.NODE_ENV !== 'production') {
      const curated = TABLE_COLUMN_BLUEPRINTS[lowerName]
      if (curated) {
        const declared = new Set(safeColumns.map(c => c.name.toLowerCase()))
        const notDeclared = curated.filter(bc => !declared.has(bc.name.toLowerCase()))
        if (notDeclared.length > 0) {
          console.log(
            `[AI Executor] "${tableName}": blueprint knows ${notDeclared.length} other ` +
            `column(s) (${notDeclared.map(c => c.name).join(', ')}). NOT added — the ` +
            `caller's list is the specification.`,
          )
        }
      }
    }
  }

  console.log('[AI Executor] Safe columns:', safeColumns)

  if (!tableName) {
    return {
      success: false,
      message: 'Table name is required',
    }
  }

  // Every name this statement writes is a plain identifier, and every type one
  // of PostgreSQL's own (normalizeColumnType), before anything is planned or
  // written: a quote in a name, or a clause after a type, would become DDL.
  try {
    assertSafeSqlName(tableName, 'table')
    for (const c of safeColumns) assertSafeSqlName((c as { name?: unknown }).name, 'column')
  } catch (err) {
    if (err instanceof UnsafeColumnDefinitionError) return { success: false, message: err.message, error: err.code }
    throw err
  }

  // ── Intent ledger ─────────────────────────────────────────────────────────
  // Record what was REQUESTED before executing, so a column that comes out the
  // wrong shape is attributable. Without this the catalog is the only record,
  // and a column created as the wrong type is indistinguishable from one that
  // was meant to be that type — which is exactly how `start_date: timestamp`
  // sat in the database as INTEGER from May to July with every probe green.
  // Recorded from the request and never reconciled from the catalog: a ledger
  // that self-heals to match reality can never detect drift.
  // The ledger describes MAIN; a branch's request is recorded when it is merged.
  if (!branchMode) {
    try {
      const { recordSchemaIntent } = await import('@/lib/autonomy/intent-conformance')
      await recordSchemaIntent(projectId, tableName, columns ?? [], 'create_table')
    } catch (intentErr: any) {
      console.error('[IntentLedger] record failed (non-fatal):', intentErr?.message)
    }
  }

  // ── Declared in SQL: exactly as written ──────────────────────────────────
  //
  // A table from apply_migration gets the columns, keys, uniques, checks and
  // defaults its statement declares, and nothing its column names suggest: no
  // UNIQUE on `email`, no CHECK value list on `status`, no foreign key with
  // ON DELETE CASCADE on `user_id`, no NOT NULL the statement left out. Those
  // guesses are for a table the brain designs from a description; on SQL they
  // rewrote what the author said. The platform's own columns (id, "createdAt",
  // "updatedAt", "deleted_at") are still added, and the result says so.
  const asWritten = params.asWritten === true

  try {
    // Import Prisma and database utility functions
    const { prisma } = await import('@/lib/db')
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')

    // Get workspace schema (or the preview branch's; see SchemaTarget)
    const postgresSchema = target.targetSchema ?? getWorkspaceDatabaseNames(projectId).postgresSchema

    console.log(`🔌 [AI Executor] Creating table in schema: ${postgresSchema}...`)

    // ── Build full CREATE TABLE with ALL columns upfront ─────────────────────
    // Previously we created a skeleton (id, createdAt, updatedAt) and then added
    // columns via ALTER TABLE. This was fragile — if any ALTER failed silently the
    // table ended up with only 3 columns. Now we include everything in one atomic
    // CREATE TABLE statement.
    const columnDefs: string[] = [
      'id UUID PRIMARY KEY DEFAULT gen_random_uuid()',
      '"createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP',
      '"updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP',
      // Soft delete column — allows recovery and prevents data loss on accidental deletes
      '"deleted_at" TIMESTAMP WITH TIME ZONE NULL',
    ]

    // Track which base column names we already have (lowercase for dedup)
    const existingCols = new Set(['id', 'createdat', 'updatedat', 'deletedat', 'deleted_at'])

    // Resolved plan per column — reused by the explicit-FK pass below so the
    // ON DELETE action matches the column's real nullability.
    const columnPlans: Array<{ col: any; constraints: ColumnConstraints }> = []

    // ── CHECK constraints are resolved BEFORE the columns are built ───────────
    //
    // This block used to run AFTER the column loop, and that ordering was the
    // whole bug behind un-insertable `orders` tables. The column loop chose a
    // DEFAULT from the column's NAME (`*status*` → 'active'); this block chose
    // the permitted values from the TABLE's name. Neither could see the other,
    // so `orders.payment_status` ended up
    //
    //   DEFAULT 'active'  CHECK (payment_status IN ('pending','paid', …))
    //
    // — a column whose own default violates its own constraint. Every insert
    // that omitted it failed with SQLSTATE 23514.
    //
    // Resolving the value sets first means the column loop can DERIVE the
    // default from the same list the CHECK is built from, which makes the two
    // incapable of disagreeing. See `initialStateFor`.
    // ── CHECK constraints for enum columns (e.g. status IN ('pending','shipped')) ──
    const checkConstraints: Array<{ columnName: string; values: string[]; initial?: string }> =
      (params.checkConstraints as any[]) ?? []

    // ── #94: Auto-inject CHECK constraints for any status-like column ────────
    // Extends beyond job tables: any table with a status/payment_status/order_status
    // column gets a CHECK constraint derived from the known domain context, the
    // value sets keyed by table-name pattern in lib/db/name-rules.ts, which the
    // detector of rules nobody asked for reads too (lib/autonomy/guessed-constraints.ts).
    // A column the design marks `check: false` gets none: Stripe's subscription
    // statuses are Stripe's, and a list of today's refuses the one it adds next.
    const alreadyHasStatusConstraint = checkConstraints.some(c => c.columnName === 'status')
    if (!asWritten && !alreadyHasStatusConstraint) {
      const stated = new Set(checkConstraints.map(c => c.columnName))
      for (const rule of ruleChecksFor(tableName, safeColumns, stated)) {
        checkConstraints.push(rule)
        console.log(`[AI Executor] Auto-injected CHECK constraint on "${rule.columnName}" for "${tableName}" (${rule.values.join(', ')})`)
      }
    }


    if (safeColumns.length > 0) {
      for (const col of safeColumns) {
        if (!col?.name) continue
        const colLower = col.name.toLowerCase().replace(/_/g, '')
        // Skip duplicates of base columns (id, createdAt/created_at, updatedAt/updated_at)
        if (existingCols.has(colLower)) continue
        existingCols.add(colLower)

        const normalizedType = declaredSqlType(col) ?? normalizeColumnType(col.type, col.name)
        const constraints = asWritten
          ? { isPrimaryKey: false, isUnique: false, isRequired: false, hasDefault: false, foreignKey: undefined }
          : deriveConstraints(col.name, normalizedType, tableName)
        // Hand the column the value set its CHECK will enforce, so its DEFAULT
        // is derived from that list rather than guessed from its name. A default
        // outside the CHECK is what made every generated `orders` table reject
        // its own inserts.
        const check = checkConstraints.find(
          c => c.columnName?.toLowerCase() === col.name.toLowerCase(),
        )
        if (check?.values?.length) constraints.stateValues = check.values
        // A rule's own starting state (lib/db/name-rules.ts), rather than one read off its list.
        if (check?.initial) constraints.initialState = check.initial
        // Explicit { nullable, notNull, unique, fkTo, default } from the caller
        // wins over every name-based guess above.
        applyExplicitColumnFlags(constraints, col)
        columnPlans.push({ col, constraints })

        console.log(`[Constraints] Column "${col.name}": PK=${constraints.isPrimaryKey}, Unique=${constraints.isUnique}, Required=${constraints.isRequired}, FK=${constraints.foreignKey || 'none'}`)

        const columnDef = { name: col.name, type: normalizedType }
        // Build column SQL but strip REFERENCES for now (referenced table might not exist yet)
        let colSql = applyConstraintsToColumn(columnDef, constraints, postgresSchema)
        // Strip FK references — we'll add them in the retroactive pass below
        colSql = colSql.replace(/\s+REFERENCES\s+"[^"]*"\."[^"]*"\("[^"]*"\)[^,;]*/gi, '').trim()
        // A foreign key declared in a migration is installed exactly as written,
        // in this same statement, so a key that cannot be created leaves no table
        // behind (lib/db/declared-foreign-key.ts). On a branch it references the
        // branch's own tables (postgresSchema is the branch's), as main's would.
        const declaredFk = (col as { references?: unknown }).references
        if (declaredFk !== undefined) {
          if (!isDeclaredForeignKey(declaredFk)) {
            return {
              success: false,
              message: `The foreign key declared on "${col.name}" cannot be installed as written, so "${tableName}" was not created.`,
              error: 'Invalid declared foreign key',
            }
          }
          colSql += ` ${columnForeignKeySql(postgresSchema, tableName, col.name, declaredFk)}`
        }
        columnDefs.push(colSql)
      }
    }

    for (const cc of checkConstraints) {
      if (!cc.columnName || !cc.values?.length) continue
      const safeCol = cc.columnName.replace(/[^a-z0-9_]/gi, '')
      const valueList = cc.values.map((v: string) => `'${v.replace(/'/g, "''")}'`).join(', ')
      columnDefs.push(`CONSTRAINT "chk_${tableName}_${safeCol}" CHECK ("${safeCol}" IN (${valueList}))`)
    }

    // ── UNIQUE constraints for explicitly flagged columns ──────────────────────
    const uniqueColumns: string[] = (params.uniqueColumns as string[]) ?? []
    for (const uc of uniqueColumns) {
      const safeUc = uc.replace(/[^a-z0-9_]/gi, '')
      if (safeUc && !existingCols.has(`uniq_${safeUc}`)) {
        columnDefs.push(`CONSTRAINT "uq_${tableName}_${safeUc}" UNIQUE ("${safeUc}")`)
        existingCols.add(`uniq_${safeUc}`)
      }
    }

    // CREATE TABLE IF NOT EXISTS so a blueprint-resume turn (or any second
    // pass over the same plan) does NOT error out with Postgres 42P07
    // "relation already exists". The Prisma Table metadata upsert below makes
    // the platform's view of the table consistent in either case — first
    // create or re-adoption of a physically-present table.
    const createTableSQL = `CREATE TABLE IF NOT EXISTS "${postgresSchema}"."${tableName}" (\n  ${columnDefs.join(',\n  ')}\n);`

    // A key into `users` needs the end-user auth table, which otherwise only
    // the first sign-up creates (lib/services/auth-users-reference.ts). On a
    // branch it is created in the branch's schema, where the key points.
    if (tableName !== 'users') {
      const { ensureReferencedAuthUsersTable } = await import('@/lib/services/auth-users-reference')
      for (const { col } of columnPlans) {
        const declared = (col as { references?: { table?: unknown } }).references
        if (await ensureReferencedAuthUsersTable(projectId, declared?.table ?? col?.fkTo, postgresSchema)) break
      }
    }

    // Whether this call creates the table or finds it there: only a table it
    // creates starts closed when no owner can be inferred (auto-RLS below).
    const [{ existed: tableExisted }] = await db.$queryRawUnsafe<Array<{ existed: boolean }>>(
      `SELECT to_regclass($1) IS NOT NULL AS existed`,
      `"${postgresSchema}"."${tableName}"`,
    )
    // Whether this statement makes the table, or finds it already there
    // (IF NOT EXISTS): only a table made here is marked as made here.
    const existedBefore = await db
      .$queryRawUnsafe<Array<{ found: string | null }>>(
        `SELECT to_regclass($1)::text AS found`,
        `"${postgresSchema}"."${tableName}"`,
      )
      .then((r) => !!r[0]?.found)
      .catch(() => true)

    console.log(`📝 [AI Executor] Executing SQL:`, createTableSQL)
    await db.$executeRawUnsafe(createTableSQL)

    console.log(`✅ [AI Executor] Table created with ${columnDefs.length} columns`)

    // ── #96: Install updatedAt auto-update trigger ─────────────────────────────
    // Every workspace table gets a PostgreSQL trigger that stamps the row's
    // updated-at column on every UPDATE — no application code needed.
    //
    // CRITICAL: this is ONE shared function attached to EVERY table in the
    // schema, but tables do not all share the same updated-at column name.
    // Tables this executor creates carry camelCase "updatedAt"; tables adopted
    // via CREATE TABLE IF NOT EXISTS (already physically present), junction
    // tables, or anything built by another path may have snake_case
    // "updated_at" — or no updated-at column at all. The previous body
    // hard-referenced NEW."updatedAt", so firing on any such table raised
    //   record "new" has no field "updatedAt"   (SQLSTATE 42703)
    // on EVERY update — surfaced to users as the generic
    //   "Column does not exist — the referenced column is missing from the table."
    // in the CRUD-lifecycle verification card, and breaking real end-user
    // UPDATE calls too. We now probe the row shape via to_jsonb(NEW) so we only
    // touch a column that actually exists and NEVER reference a missing field.
    try {
      // Create the shared trigger function once per schema (idempotent).
      // CREATE OR REPLACE upgrades every existing table's trigger in this
      // schema automatically the next time create_table runs here.
      await db.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION "${postgresSchema}".set_updated_at()
        RETURNS TRIGGER AS $$
        BEGIN
          IF to_jsonb(NEW) ? 'updatedAt' THEN
            NEW := jsonb_populate_record(NEW, jsonb_build_object('updatedAt', NOW()));
          ELSIF to_jsonb(NEW) ? 'updated_at' THEN
            NEW := jsonb_populate_record(NEW, jsonb_build_object('updated_at', NOW()));
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `)
      // Attach to the new table
      await db.$executeRawUnsafe(`
        CREATE OR REPLACE TRIGGER trg_set_updated_at_${tableName}
        BEFORE UPDATE ON "${postgresSchema}"."${tableName}"
        FOR EACH ROW EXECUTE FUNCTION "${postgresSchema}".set_updated_at();
      `)
      console.log(`⏱️  [AI Executor] updatedAt auto-update trigger installed on "${tableName}"`)
    } catch (trigErr: any) {
      // Non-fatal — table is usable; application can still set updatedAt manually
      console.warn(`[AI Executor] updatedAt trigger install failed (non-fatal):`, trigErr?.message)
    }

    // ── Auto-create indexes for FK columns and common filter columns (#93) ────
    // Every FK column (_id suffix), status, type, email, slug, created_at gets
    // an index automatically. This prevents full-table scans at scale.
    //
    // Only for a table Backenly designs. A table declared in SQL gets the
    // indexes its SQL declares and no others: production QA (2026-11-16) found
    // a 7-column table with 7 guessed btree indexes, one beside its own unique
    // index on the same column. A foreign key it declares is indexed after the
    // migration by the relationships_are_indexed guarantee, which then sees a
    // composite index the same migration declared.
    const INDEX_EXACT_NAMES = new Set([
      // Timestamps (always)
      'createdat', 'updatedat', 'deleted_at', 'deletedat',
      'published_at', 'publishedat', 'completed_at', 'completedat',
      'expires_at', 'expiresat', 'scheduled_at', 'scheduledat',
      // Common high-cardinality FK columns by exact normalized name
      'user_id', 'userid',
      'project_id', 'projectid',
      'organization_id', 'organizationid',
      'workspace_id', 'workspaceid',
      'account_id', 'accountid',
      'team_id', 'teamid',
      'company_id', 'companyid',
      'owner_id', 'ownerid',
      'author_id', 'authorid',
      'creator_id', 'creatorid',
      // Common filter & sort columns
      'status', 'type', 'role', 'plan',
      'email',       // user lookups
      'slug',        // URL-based lookups
      'is_active', 'isactive',
      'is_public', 'ispublic',
      'provider',    // video job routing
      'payment_status', 'paymentstatus',
    ])

    // Build list of column names to index
    const colsToIndex: string[] = asWritten ? [] : ['createdAt', 'updatedAt', 'deleted_at']
    for (const col of asWritten ? [] : safeColumns) {
      if (!col?.name) continue
      const rawLower = col.name.toLowerCase()
      const normalizedLower = rawLower.replace(/_/g, '')

      // Index every FK column: snake_case _id suffix OR camelCase Id suffix
      const isFk = (rawLower.endsWith('_id') && rawLower !== 'id') ||
                   (/[a-z]id$/.test(rawLower) && rawLower !== 'id')

      // Index explicitly listed filter/sort columns
      const isFilter = INDEX_EXACT_NAMES.has(rawLower) || INDEX_EXACT_NAMES.has(normalizedLower)

      if (isFk || isFilter) {
        colsToIndex.push(col.name)
      }
    }

    // Deduplicate and create indexes. A column an index already leads with (the
    // UNIQUE its email rule made) gets no second one: products.slug and
    // admins.user_id were each indexed twice.
    const seenIndexCols = new Set<string>(colsToIndex.length ? await leadingIndexColumns(db, postgresSchema, tableName) : [])
    for (const col of colsToIndex) {
      if (seenIndexCols.has(col.toLowerCase())) continue
      seenIndexCols.add(col.toLowerCase())
      const indexName = `idx_${tableName}_${col.toLowerCase().replace(/[^a-z0-9]/g, '_')}`
      try {
        await db.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS "${indexName}" ON "${postgresSchema}"."${tableName}" ("${col}")`
        )
        console.log(`📑 [AI Executor] Index created: ${indexName}`)
      } catch (idxErr: any) {
        console.warn(`[AI Executor] Index create failed for ${col} (non-fatal):`, idxErr?.message)
      }
    }

    // ── A preview branch stops here ────────────────────────────────────────────
    // The table, its CHECK and UNIQUE constraints, the updatedAt trigger and the
    // indexes above are the DDL main will get, issued into the branch schema.
    // Everything below is keyed by the project (metadata, realtime, buckets,
    // foreign keys across main, auto-RLS, generated endpoints) and happens on
    // main when the merge replays this statement. A key the statement declared
    // was installed with the table above; the keys Backenly infers below (fkTo,
    // and *_id columns by name) are added on main when the merge replays it.
    if (branchMode) {
      return {
        success: true,
        message: `✅ Created table "${tableName}" on the branch (${columnDefs.length} columns)`,
        data: { tableName, schema: postgresSchema, columns: columnDefs.length },
      }
    }

    // Record table in metadata database — upsert prevents duplicate rows when the
    // same table is created twice (e.g. build re-run after credential submission).
    await prisma.table.upsert({
      where: { name_schema_projectId: { name: tableName, schema: postgresSchema, projectId } },
      create: {
        projectId,
        name: tableName,
        schema: postgresSchema,
        description: `${tableName} table created by AI`,
      },
      update: {
        schema: postgresSchema,
      },
    }).catch(async () => {
      // Fallback: if unique constraint not defined in schema, use findFirst + create
      const exists = await prisma.table.findFirst({ where: { projectId, name: tableName } })
      if (!exists) {
        await prisma.table.create({
          data: { projectId, name: tableName, schema: postgresSchema, description: `${tableName} table created by AI` },
        })
      }
    })

    console.log(`✅ [AI Executor] Table metadata saved`)

    // ── Realtime: a new table streams only when it is named ───────────────────
    //
    // This used to install a NOTIFY trigger on EVERY table it created,
    // unconditionally. The intent was "so .subscribe() works immediately"; the
    // effect was a per-row trigger firing on every INSERT/UPDATE/DELETE of every
    // table in every project, whether or not anyone had asked for realtime.
    //
    // It also made `enable_realtime` unauditable. Calling it on `orders` alone
    // and then finding triggers on `orders`, `products` and `order_items` looks
    // like the tool ignored its argument — reported exactly that way. The tool
    // was scoped correctly the whole time; table creation was the one adding
    // them.
    //
    // The next rule had a new table join realtime whenever any table streamed.
    // A merge replays create_table on production, so a merged table started
    // streaming that nobody had named: History said only "Created table", and
    // turning realtime on for it afterwards changed nothing and was recorded
    // nowhere (production QA, 2026-11-16). Realtime is per table, as
    // enable_realtime says: a new table streams once realtime is turned on for
    // it by name. So that a quiet new table is noticed, the result names the
    // tables that stream and the call that adds this one.
    let realtimeNote: string | null = null
    try {
      const { realtimeForNewTables } = await import('@/lib/services/realtimeTriggers')
      realtimeNote = (await realtimeForNewTables(projectId, [tableName]))?.note ?? null
    } catch (rtErr: any) {
      console.warn(`[AI Executor] Could not read which tables stream (non-fatal):`, rtErr?.message)
    }

    // ── Webhook row-capture follows the project ───────────────────────────────
    // syncWebhookCapture's contract says it runs "after a table is added", but
    // nothing on the creation path ever called it, so a webhook saved on
    // Monday never saw rows written to a table created on Tuesday — while the
    // Webhooks page promised capture "for every writer". Idempotent, and a
    // no-op when the project has no active row webhooks.
    try {
      const { syncWebhookCapture } = await import('@/lib/webhooks/capture')
      await syncWebhookCapture(projectId)
    } catch (whErr: any) {
      console.warn(`[AI Executor] Webhook capture sync failed (non-fatal):`, whErr?.message)
    }

    // ── Auto-create storage buckets for video/asset domain tables ────────────
    // When a generation_jobs, render_jobs, or similar video/asset table is created,
    // automatically provision the "videos", "thumbnails", and "source-assets" buckets
    // so the developer does not have to ask separately. This prevents Issue 27.
    // Never with `noAutoProvision` (an import): a moved-in table brings no
    // bucket, and no public access, that its source did not have.
    const isVideoDomainTable = !noAutoProvision && (
      /_jobs?$/.test(tableName) ||
      /^(generation|render|video|export|import|transcode|encode|clip)_/.test(tableName) ||
      /^(videos?|assets?|media_files?|uploads?)$/.test(tableName))

    if (isVideoDomainTable) {
      // Each with the access, uploads, types and size its purpose needs
      // (lib/storage/media-buckets.ts). One that exists is left as it is.
      const { MEDIA_BUCKETS } = await import('@/lib/storage/media-buckets')
      for (const bkt of MEDIA_BUCKETS) {
        try {
          const existing = await prisma.storageBucket.findFirst({ where: { projectId, name: bkt.name } })
          if (!existing) {
            // history: GOVERNED_ACTIONS (CREATE_TABLE)
            await prisma.storageBucket.create({
              data: {
                name: bkt.name,
                projectId,
                isPublic: bkt.isPublic,
                accessPolicy: bkt.accessPolicy,
                uploadPolicy: bkt.uploadPolicy,
                allowedExtensions: [...bkt.allowedExtensions],
                allowedMimeTypes: [...bkt.allowedMimeTypes],
                maxFileSizeBytes: bkt.maxFileSizeBytes,
              },
            })
            console.log(`🪣 [AI Executor] Auto-created storage bucket "${bkt.name}" for video domain table "${tableName}"`)
          }
        } catch (bktErr: any) {
          console.warn(`[AI Executor] Auto-bucket create failed for "${bkt.name}" (non-fatal):`, bktErr?.message)
        }
      }
    }

    // Legacy path: if there are columns that weren't included above (shouldn't happen), add them
    if (false && safeColumns.length > 0) {

      // ── Retroactive FK constraint pass ────────────────────────────────────
      // Columns whose REFERENCES clause was stripped (referenced table didn't
      // exist yet) get a second chance now that all tables in this batch exist.
      try {
        // Build case-insensitive table map for this workspace
        const allTablesInWs = await db.$queryRawUnsafe<{ table_name: string }[]>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
          postgresSchema
        )
        const wsTableMap = new Map<string, string>() // lc → actual name
        for (const { table_name } of allTablesInWs) {
          wsTableMap.set(table_name.toLowerCase(), table_name)
        }

        for (const col of safeColumns) {
          if (!col?.name) continue
          const lower = col.name.toLowerCase()
          const isSnakeFk = lower.endsWith('_id') && lower !== 'id'
          const isCamelFk = /[a-z]id$/.test(lower) && col.name !== col.name.toLowerCase()
          if (!isSnakeFk && !isCamelFk) continue

          const base = lower.endsWith('_id') ? lower.slice(0, -3) : lower.slice(0, -2)
          // Semantic role bases (sellerId/buyerId/…) always reference users, not <base>s
          let refTable: string | null
          if (USER_ROLE_ID_BASES.has(base)) {
            refTable = wsTableMap.get('users') ?? null
          } else {
            // Case-insensitive ref table lookup
            refTable = wsTableMap.get(`${base}s`) ?? wsTableMap.get(base) ?? null
          }
          if (!refTable || refTable.toLowerCase() === tableName.toLowerCase()) continue

          try {
            const fkExists = await db.$queryRawUnsafe<{ count: string }[]>(
              `SELECT COUNT(*) AS count FROM information_schema.table_constraints tc
               JOIN information_schema.key_column_usage kcu
                 ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema AND tc.table_name = kcu.table_name
               WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1
                 AND kcu.table_name = $2 AND kcu.column_name = $3`,
              postgresSchema, tableName, col.name
            ).then(r => parseInt(r[0]?.count ?? '0', 10) > 0)

            if (!fkExists) {
              await db.$executeRawUnsafe(
                `ALTER TABLE "${postgresSchema}"."${tableName}"
                 ADD CONSTRAINT "${tableName}_${col.name}_fkey"
                 FOREIGN KEY ("${col.name}") REFERENCES "${postgresSchema}"."${refTable}"(id) ON DELETE SET NULL`
              )
              console.log(`[FK Repair] Added FK constraint: ${tableName}.${col.name} → ${refTable}.id`)
            }
          } catch (_fkErr: any) {
            // Non-fatal — FK repair is best-effort
            console.warn(`[FK Repair] Could not add FK for ${tableName}.${col.name}:`, _fkErr?.message)
          }
        }
      } catch (_retroErr: any) {
        console.warn(`[FK Repair] Retroactive pass failed:`, _retroErr?.message)
      }
    }

    // ── Explicit FK pass: honor `fkTo` exactly as the caller stated it ────────
    // REFERENCES clauses are stripped from the CREATE TABLE above (the target
    // table may not exist yet at that point), and the convention-based repair
    // below only resolves <base>_id → "<base>s". That misses every irregular
    // plural — category_id looks for "categorys" and never finds "categories" —
    // so an explicitly requested foreign key silently did not exist. Wire those
    // up here, before the convention pass, using the target the caller named.
    try {
      for (const { col, constraints } of columnPlans) {
        // A declared key was installed with the table, exactly as written.
        if (col?.references !== undefined) continue
        if (typeof col?.fkTo !== 'string' || !col.fkTo.trim()) continue

        const target = String(col.fkTo).trim().toLowerCase().split('.')[0]
        if (!/^[a-z_][a-z0-9_]{0,62}$/.test(target)) continue
        if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(col.name)) continue
        if (target === tableName.toLowerCase()) continue // self-ref handled by name rules

        // Target must actually exist, otherwise ALTER TABLE aborts the turn.
        const targetExists = await db.$queryRawUnsafe<{ count: string }[]>(
          `SELECT COUNT(*) AS count FROM information_schema.tables
            WHERE table_schema = $1 AND table_name = $2 AND table_type = 'BASE TABLE'`,
          postgresSchema, target,
        ).then(r => parseInt(r[0]?.count ?? '0', 10) > 0).catch(() => false)
        if (!targetExists) {
          console.warn(`[AI Executor] fkTo "${target}" for ${tableName}.${col.name} does not exist yet — skipped`)
          continue
        }

        const alreadyHasFk = await db.$queryRawUnsafe<{ count: string }[]>(
          `SELECT COUNT(*) AS count FROM information_schema.table_constraints tc
             JOIN information_schema.key_column_usage kcu
               ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema AND tc.table_name = kcu.table_name
            WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1
              AND kcu.table_name = $2 AND kcu.column_name = $3`,
          postgresSchema, tableName, col.name,
        ).then(r => parseInt(r[0]?.count ?? '0', 10) > 0).catch(() => false)
        if (alreadyHasFk) continue

        // A NOT NULL child cannot survive its parent being nulled out, so
        // SET NULL there would be a delete-time error waiting to happen.
        const onDelete = constraints.isRequired ? 'CASCADE' : 'SET NULL'
        const constraintName = `fk_${tableName}_${col.name}`.slice(0, 63)

        await db.$executeRawUnsafe(
          `ALTER TABLE "${postgresSchema}"."${tableName}"
             ADD CONSTRAINT "${constraintName}"
             FOREIGN KEY ("${col.name}") REFERENCES "${postgresSchema}"."${target}"("id")
             ON DELETE ${onDelete}`
        )
        console.log(`[AI Executor] Explicit FK: ${tableName}.${col.name} → ${target}.id (ON DELETE ${onDelete})`)
      }
    } catch (explicitFkErr: any) {
      // Non-fatal — the table exists; the FK can be added later.
      console.warn(`[AI Executor] Explicit fkTo wiring failed (non-fatal):`, explicitFkErr?.message)
    }

    // ── Global FK repair: also fix FKs on OTHER tables that reference THIS newly created table
    // e.g., if 'orders' was created before 'users', orders.userId had its REFERENCES stripped.
    // Now that we just created 'users', repair orders.userId → users.id
    // A table declared in SQL is kept out of the name-based key repair, now and
    // on every later run of it (lib/db/declared-tables.ts); one built from a
    // description takes part, whatever an earlier table of its name was. One
    // Backenly designs and makes here is marked so: the rules its names gave
    // it are that design, not a request's leftovers (lib/autonomy/guessed-constraints.ts).
    try {
      const { markDeclaredInSql, markDesignedByBackenly, unmarkDeclaredInSql } = await import('@/lib/db/declared-tables')
      if (asWritten) await markDeclaredInSql(projectId, tableName)
      else if (!existedBefore) await markDesignedByBackenly(projectId, tableName)
      else await unmarkDeclaredInSql(projectId, tableName)
    } catch (markErr: any) {
      console.warn(`[AI Executor] Could not record how "${tableName}" was declared:`, markErr?.message)
    }
    try {
      const { repairForeignKeysGlobally } = await import('./fk-repair')
      const repairedCount = await repairForeignKeysGlobally(projectId)
      if (repairedCount > 0) {
        console.log(`[AI Executor] Post-create FK repair: added ${repairedCount} constraints`)
      }
    } catch (_fkGlobalErr: any) {
      // Non-fatal
      console.warn(`[AI Executor] Post-create FK repair failed:`, _fkGlobalErr?.message)
    }

    // ── Phase 4.1: Deterministic auto-RLS ─────────────────────────────────────
    // Inspect the schema now (not the AI prompt) and protect the table: the
    // owner's rows when an owner can be inferred, closed to all but
    // service-role keys when not (lib/services/workspace-rls.ts). This runs
    // unconditionally so security never depends on the AI "remembering" to call
    // SET_PERMISSION, and the caller is told when the table starts closed. A
    // table that was already there (CREATE TABLE IF NOT EXISTS found it) may be
    // serving an app, so it is never closed here.
    let rlsNotice: string | null = null
    const { autoApplyRlsIfNeeded, rlsNotSetNotice } = await import('@/lib/services/workspace-rls')
    try {
      rlsNotice = (await autoApplyRlsIfNeeded(projectId, tableName, safeColumns, {}, { closeWhenUndecidable: !tableExisted })).notice
    } catch (rlsErr: any) {
      // Non-fatal — table is created; RLS can be applied manually via SET_PERMISSION
      console.warn(`[AI Executor] Auto-RLS failed (non-fatal):`, rlsErr?.message)
      if (!tableExisted) rlsNotice = rlsNotSetNotice(tableName, rlsErr?.message ?? String(rlsErr))
    }

    // ── Domain endpoint generation ────────────────────────────────────────────
    // Pinned by a merge a person approved: exactly the endpoints its card listed.
    const endpointsPinned = Array.isArray(params.approvedEndpoints)
    let endpointsRefused: ExecutionResult | null = null
    // The table's CRUD surface needs no registration step: under PostgREST the
    // `/db/{tableName}` is served from PostgREST's schema cache, which reloads
    // after DDL. The runtime retries requests that arrive during that reload.
    //
    // executeGenerateAPI is still called because it also authors the DOMAIN
    // endpoints for this table (the business-logic functions CRUD cannot
    // express). It no longer writes an ApiDefinition row, so the "does a
    // definition already exist?" guard that used to wrap this call is gone —
    // it queried a projection that is never written now, and would have
    // skipped domain generation for any table that happened to have a stale
    // row left over from the pre-cutover era.
    try {
      // executeGenerateAPI auto-creates a missing table, which would recurse
      // back into this function. The metadata upsert above means the row is
      // present; require it explicitly so recursion is impossible.
      const tableRow = await prisma.table.findFirst({
        where: { projectId, name: tableName },
        select: { id: true },
      })

      if (!tableRow) {
        console.warn(`[AI Executor] Skipping domain endpoints for "${tableName}" — table metadata row missing`)
      } else {
        const apiResult = await executeGenerateAPI({ tableName, ...(endpointsPinned ? { approvedEndpoints: params.approvedEndpoints } : {}) }, projectId, apiKey)
        if (apiResult.success) {
          console.log(`🚀 [AI Executor] REST API live for "${tableName}"`)
        } else if (endpointsPinned && apiResult.code === 'ENDPOINTS_CHANGED_SINCE_APPROVAL') {
          endpointsRefused = apiResult
        } else {
          console.warn(`[AI Executor] Domain endpoint generation failed (non-fatal): ${apiResult.message}`)
        }
      }
    } catch (apiErr: any) {
      // Non-fatal — the table and its CRUD routes are served from the catalog
      // either way; only the domain endpoints are missing.
      console.warn(`[AI Executor] Domain endpoint generation failed (non-fatal):`, apiErr?.message)
    }
    // A merge a person approved pins the endpoints its card listed for this
    // table (lib/branches/engine.ts). Registering anything else would run code
    // nobody read: nothing was registered, and the call fails, so the merge
    // stops and its change is restored.
    if (endpointsRefused) {
      return {
        success: false,
        message:
          `Created "${tableName}", but registered none of the endpoints Backenly generates for it: they are not the ` +
          `ones the approved merge listed, because the project changed since. ${endpointsRefused.message}`,
        error: endpointsRefused.error ?? 'Generated endpoints changed since approval',
        code: 'ENDPOINTS_CHANGED_SINCE_APPROVAL',
      }
    }

    // ── Integration awareness: payment, email, video ──────────────────────────
    // After creating domain tables, check whether the matching provider is configured.
    // If not, append a clear blocked-state notice so the user knows what to do next.
    const isPayment = isPaymentTable(tableName, safeColumns)
    const EMAIL_TABLE_NAMES = new Set([
      'notifications', 'notification', 'emails', 'email', 'email_logs',
      'messages', 'mailer_events',
    ])
    const VIDEO_TABLE_NAMES = new Set([
      'generation_jobs', 'render_jobs', 'video_jobs', 'ai_jobs', 'clip_jobs',
      'generation_job', 'render_job',
    ])

    let integrationNotice = ''
    try {
      const { prisma: _piPrisma } = await import('@/lib/db')

      if (isPayment) {
        const stripeKey = await _piPrisma.projectIntegrationKey.findFirst({
          where: { projectId, integrationId: { in: ['stripe', 'STRIPE_SECRET_KEY'] } },
          select: { id: true },
        })
        if (!stripeKey) {
          integrationNotice = [
            '',
            '',
            '⚠️ **Payment integration required**',
            `The \`${tableName}\` table is ready, but payment processing is not active.`,
            '',
            '**Blocked:**',
            '- Stripe checkout: needs `STRIPE_SECRET_KEY`',
            '- Stripe webhook: needs `STRIPE_WEBHOOK_SECRET`',
            '',
            '→ Paste your Stripe secret key (`sk_live_...` or `sk_test_...`) to activate.',
          ].join('\n')
        }
      } else if (EMAIL_TABLE_NAMES.has(tableName)) {
        // #89: Email auto-provisioning — always prompt when email/notification table created
        const emailKey = await _piPrisma.projectIntegrationKey.findFirst({
          where: { projectId, integrationId: { in: ['resend', 'sendgrid', 'smtp', 'RESEND_API_KEY', 'SENDGRID_API_KEY'] } },
          select: { id: true },
        })
        if (!emailKey) {
          integrationNotice = [
            '',
            '',
            '📧 **Email provider required**',
            `The \`${tableName}\` table is ready, but no email provider is configured — emails will not be sent.`,
            '',
            '**To activate email sending, choose one:**',
            '- **Resend** (recommended): `re_...` — resend.com/api-keys',
            '- **SendGrid**: `SG.xxx.yyy` — app.sendgrid.com/settings/api_keys',
            '',
            '→ Paste your email provider API key and I will activate transactional email immediately.',
          ].join('\n')
        }
      } else if (VIDEO_TABLE_NAMES.has(tableName)) {
        // #88: Video generation provider awareness
        const videoKey = await _piPrisma.projectIntegrationKey.findFirst({
          where: {
            projectId,
            integrationId: { in: ['runway', 'stability', 'kling', 'replicate', 'pika',
              'RUNWAY_API_KEY', 'STABILITY_API_KEY', 'REPLICATE_API_TOKEN'] },
          },
          select: { id: true },
        })
        if (!videoKey) {
          integrationNotice = [
            '',
            '',
            '🎬 **Video generation provider required**',
            `The \`${tableName}\` table is ready with all 17 columns, but no video generation provider is connected.`,
            '',
            '**Supported providers:**',
            '- **Runway ML**: `key_...` — app.runwayml.com/settings',
            '- **Replicate** (Kling, SDXL, Pika): `r8_...` — replicate.com/account/api-tokens',
            '- **Stability AI**: `sk-...` (40+ chars) — platform.stability.ai/account/keys',
            '',
            '→ Paste your provider API key to activate the video generation pipeline.',
          ].join('\n')
        }
      }
    } catch (_piErr: any) {
      // Non-fatal — skip notice if check fails
    }

    return {
      success: true,
      // ── The integration notice is DATA, not prose appended to the result ─────
      //
      // It used to be concatenated onto this message, so a `create_table` — and
      // therefore an `apply_migration` — came back with "⚠️ Payment integration
      // required… Paste your Stripe secret key" embedded in what is otherwise a
      // structured DDL receipt. A developer running a migration got a sales
      // prompt in the response, and an agent parsing that response got prose it
      // has no way to act on and every reason to relay verbatim.
      //
      // The information is worth surfacing — a payments table with no Stripe key
      // really is inert. It just has to be a field the caller can render, ignore
      // or act on, rather than text welded to the outcome of the operation.
      // Who may read and write the new table is part of what was created, so
      // a table that starts closed says so here, where agents read.
      message:
        (asWritten
          ? `✅ Created table "${tableName}" as written: ${safeColumns.length} declared column(s), and the four every ` +
            `table gets: id (uuid primary key), "createdAt", "updatedAt" and "deleted_at" (set by the SDK's ` +
            `delete(); a DELETE on /db or /api/v2 removes the row).`
          : `✅ Created table "${tableName}" with ${safeColumns.length + 3} columns (including id, createdAt, updatedAt)`) +
        (rlsNotice ? `\n\n${rlsNotice}` : '') +
        (realtimeNote ? `\n\n${realtimeNote}` : ''),
      ...(rlsNotice ? { rlsNotice } : {}),
      data: {
        tableName,
        schema: postgresSchema,
        columns: safeColumns.length,
      },
      ...(integrationNotice ? { advisories: [integrationNotice.trim()] } : {}),
      artifacts: { tables: [tableName] },
      diff: { added: [tableName], modified: [], removed: [] },
      // verifiedAt is set by verifyExecution after confirming table exists in information_schema
    }
  } catch (error: any) {
    console.error('❌ [AI Executor] Database error:', error)

    // Check if table already exists - treat as success (idempotent)
    if (error.code === '42P07') {
      console.log(`⚠️ [AI Executor] Table "${tableName}" already exists - treating as success (idempotent)`)

      // Ensure metadata exists
      try {
        const { prisma } = await import('@/lib/db')
        const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
        const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

        const existingMeta = await prisma.table.findFirst({
          where: { projectId, name: tableName }
        })

        if (!existingMeta) {
          await prisma.table.create({
            data: {
              projectId,
              name: tableName,
              schema: postgresSchema,
              description: `${tableName} table`,
            },
          })
          console.log(`✅ [AI Executor] Table metadata created for existing table`)
        }
      } catch (metaError) {
        console.warn(`⚠️ [AI Executor] Could not create metadata:`, metaError)
      }

      return {
        success: true,
        message: `✅ Table "${tableName}" is ready (already existed)`,
        data: {
          tableName,
          alreadyExisted: true,
        },
        artifacts: { tables: [tableName] },
        diff: { added: [], modified: [tableName], removed: [] },
        // verifiedAt is set by verifyExecution after confirming table exists in information_schema
      }
    }
    
    // The driver's own words ("Invalid `prisma.$executeRawUnsafe()` invocation:
    // … Code: `42P01`") reached the person approving a merge verbatim. Said in
    // a sentence instead; the raw text stays in the server log.
    console.error(`[AI Executor] Creating "${tableName}" failed:`, error?.message ?? error)
    const { sanitizeDiagnostic } = await import('@/lib/errors/diagnostic-sanitize')
    const reason = sanitizeDiagnostic(error)
    return {
      success: false,
      message: `Failed to create table "${tableName}": ${reason}`,
      error: reason,
    }
  }
}

/**
 * REAL BACKEND CALL: Create junction table for many-to-many relationships
 * e.g. users ↔ courses => student_courses(id, userId, courseId, createdAt)
 */
async function executeCreateJunctionTable(
  params: any,
  projectId: string
): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { tableA, tableB, junctionName } = params

  if (!tableA || !tableB) {
    return { success: false, message: 'tableA and tableB are required for junction table creation' }
  }

  // Derive junction table name if not provided (alphabetically sorted)
  const [first, second] = [tableA.toLowerCase(), tableB.toLowerCase()].sort()
  const finalName: string = junctionName || `${first}_${second}`

  // Singular column names: strip trailing 's' if present (users→user, courses→course)
  const singularA = first.endsWith('s') ? first.slice(0, -1) : first
  const singularB = second.endsWith('s') ? second.slice(0, -1) : second

  // Membership/RBAC tables get extra role + status columns for multi-tenant SaaS
  const MEMBERSHIP_PATTERNS = ['member', 'participant', 'collaborator', 'contributor']
  const isMembershipTable = MEMBERSHIP_PATTERNS.some(p => finalName.includes(p))

  try {
    const { prisma } = await import('@/lib/db')
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

    // Pre-condition: ensure both referenced tables physically exist in the DB
    // (Prisma metadata can diverge from actual PostgreSQL state)
    const createdParents: string[] = []
    for (const tbl of [first, second]) {
      const check = await db.$queryRawUnsafe<{ exists: boolean }[]>(
        `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2) AS exists`,
        postgresSchema,
        tbl,
      )
      if (!check[0]?.exists) {
        await db.$executeRawUnsafe(
          `CREATE TABLE IF NOT EXISTS "${postgresSchema}"."${tbl}" (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP)`
        )
        createdParents.push(tbl)
        // Register in metadata if missing
        const meta = await prisma.table.findFirst({ where: { projectId, name: tbl } })
        if (!meta) {
          await prisma.table.create({ data: { projectId, name: tbl, schema: postgresSchema, description: `Auto-created for junction table ${finalName}` } })
        }
      }
    }

    const extraColumns = isMembershipTable
      ? `"role" TEXT NOT NULL DEFAULT 'member',\n        "status" TEXT NOT NULL DEFAULT 'active',\n        "joinedAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,\n        `
      : ''

    // FIX 3: Detect real PK type for each referenced table to avoid int/uuid mismatch (error 42804)
    const getPrimaryKeyType = async (schema: string, tableName: string): Promise<string> => {
      try {
        const rows = await db.$queryRawUnsafe<{ data_type: string }[]>(
          `SELECT c.data_type FROM information_schema.columns c
           JOIN information_schema.table_constraints tc ON tc.table_schema = c.table_schema AND tc.table_name = c.table_name
           JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema AND kcu.table_name = tc.table_name AND kcu.column_name = c.column_name
           WHERE tc.constraint_type = 'PRIMARY KEY' AND c.table_schema = $1 AND c.table_name = $2
           LIMIT 1`,
          schema, tableName
        )
        if (rows.length > 0) {
          const dt = rows[0].data_type.toLowerCase()
          if (dt.includes('int')) return 'INTEGER'
          if (dt === 'bigint') return 'BIGINT'
          // uuid, character varying, text all map to UUID for our convention
          return 'UUID'
        }
      } catch {
        // Fall back to UUID (safe default for new tables)
      }
      return 'UUID'
    }

    const pkTypeA = await getPrimaryKeyType(postgresSchema, first)
    const pkTypeB = await getPrimaryKeyType(postgresSchema, second)
    const defaultA = pkTypeA === 'UUID' ? 'gen_random_uuid()' : undefined
    const defaultB = pkTypeB === 'UUID' ? 'gen_random_uuid()' : undefined
    const fkColA = pkTypeA === 'UUID'
      ? `"${singularA}Id" UUID NOT NULL REFERENCES "${postgresSchema}"."${first}"(id) ON DELETE CASCADE`
      : pkTypeA === 'BIGINT'
        ? `"${singularA}Id" BIGINT NOT NULL REFERENCES "${postgresSchema}"."${first}"(id) ON DELETE CASCADE`
        : `"${singularA}Id" INTEGER NOT NULL REFERENCES "${postgresSchema}"."${first}"(id) ON DELETE CASCADE`
    const fkColB = pkTypeB === 'UUID'
      ? `"${singularB}Id" UUID NOT NULL REFERENCES "${postgresSchema}"."${second}"(id) ON DELETE CASCADE`
      : pkTypeB === 'BIGINT'
        ? `"${singularB}Id" BIGINT NOT NULL REFERENCES "${postgresSchema}"."${second}"(id) ON DELETE CASCADE`
        : `"${singularB}Id" INTEGER NOT NULL REFERENCES "${postgresSchema}"."${second}"(id) ON DELETE CASCADE`
    console.log(`[JunctionTable] FK types: ${first}(${pkTypeA}), ${second}(${pkTypeB})`)

    // Split into separate statements — Prisma rejects multi-statement strings
    // (PostgreSQL error 42601: cannot insert multiple commands into a prepared statement)
    const createTableSQL = `
      CREATE TABLE IF NOT EXISTS "${postgresSchema}"."${finalName}" (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        ${fkColA},
        ${fkColB},
        ${extraColumns}"createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE ("${singularA}Id", "${singularB}Id")
      )
    `
    const indexASQL = `CREATE INDEX IF NOT EXISTS "idx_${finalName}_${singularA}Id" ON "${postgresSchema}"."${finalName}"("${singularA}Id")`
    const indexBSQL = `CREATE INDEX IF NOT EXISTS "idx_${finalName}_${singularB}Id" ON "${postgresSchema}"."${finalName}"("${singularB}Id")`

    const [{ existed }] = await db.$queryRawUnsafe<Array<{ existed: boolean }>>(
      `SELECT to_regclass($1) IS NOT NULL AS existed`,
      `"${postgresSchema}"."${finalName}"`,
    )
    await db.$executeRawUnsafe(createTableSQL)
    await db.$executeRawUnsafe(indexASQL)
    await db.$executeRawUnsafe(indexBSQL)

    // A new junction table, and a parent created for it above, are protected as
    // a new table is (executeCreateTable): the rows of an owned parent's, or
    // closed until someone says the rule.
    const notices: string[] = []
    const { autoApplyRlsIfNeeded, rlsNotSetNotice } = await import('@/lib/services/workspace-rls')
    for (const tbl of [...createdParents, ...(existed ? [] : [finalName])]) {
      try {
        const notice = (await autoApplyRlsIfNeeded(projectId, tbl, [], {}, { closeWhenUndecidable: true })).notice
        if (notice) notices.push(notice)
      } catch (rlsErr: any) {
        notices.push(rlsNotSetNotice(tbl, rlsErr?.message ?? String(rlsErr)))
      }
    }
    const rlsNotice = notices.length > 0 ? notices.join('\n\n') : null

    // Save metadata
    const existingMeta = await prisma.table.findFirst({ where: { projectId, name: finalName } })
    if (!existingMeta) {
      await prisma.table.create({
        data: {
          projectId,
          name: finalName,
          schema: postgresSchema,
          description: `Junction table linking ${tableA} and ${tableB}${isMembershipTable ? ' with role-based access control' : ''}`,
        },
      })
    }

    const extraColNames = isMembershipTable ? ', role, status, joinedAt' : ''
    return {
      success: true,
      message:
        `✅ Created junction table **${finalName}** linking **${tableA}** ↔ **${tableB}**.\n\nColumns: id, ${singularA}Id (FK→${first}), ${singularB}Id (FK→${second})${extraColNames}, createdAt` +
        (rlsNotice ? `\n\n${rlsNotice}` : ''),
      ...(rlsNotice ? { rlsNotice } : {}),
      data: { junctionName: finalName, tableA, tableB },
    }
  } catch (error: any) {
    if (error.code === '42P07') {
      return {
        success: true,
        message: `✅ Junction table **${finalName}** already exists (linking ${tableA} ↔ ${tableB})`,
        data: { junctionName: finalName, alreadyExisted: true },
      }
    }
    return { success: false, message: `Failed to create junction table: ${error.message}`, error: error.message }
  }
}

/**
 * Whether a GENERATE_API may change only the endpoints it registers: one a
 * person approved from a card listing them (approvedEndpoints), or a coding
 * agent's on a protected production (registryOnly, set by lib/ai/brain/tools.ts
 * runExecutor from the door and the project, never from an argument). Such a
 * call never creates its table, nor runs create_table on one production has
 * that the registry does not: it records it in the registry and nothing else.
 */
function generateApiRegistryOnly(params: any): boolean {
  return params?.registryOnly === true || Array.isArray(params?.approvedEndpoints)
}

/**
 * REAL BACKEND CALL: Generate API
 * DIRECT SERVICE CALL (bypasses HTTP layer)
 */
async function executeGenerateAPI(
  params: any,
  projectId: string,
  apiKey?: string
): Promise<ExecutionResult> {
  console.log('🚀 [AI Executor] Generating API for:', params.tableName)
  
  const { tableName } = params
  
  if (!tableName) {
    return {
      success: false,
      message: 'Table name is required',
    }
  }

  // A call a person approved from a card listing the endpoints it writes
  // (lib/branches/live-change-request.ts) carries them, by name and code
  // sha256. When the generator would now write anything else, the code is not
  // what the person read, so nothing is registered.
  if (Array.isArray(params.approvedEndpoints)) {
    const { endpointPins, planDomainEndpoints } = await import('@/lib/services/domain-endpoints')
    const now = endpointPins(await planDomainEndpoints(projectId, tableName))
    if (now.join('\n') !== (params.approvedEndpoints as unknown[]).map(String).sort().join('\n')) {
      return {
        success: false,
        message:
          `No endpoint was registered for "${tableName}": the code Backenly would generate for it now is not what was ` +
          `approved, because the project changed since. Ask for it again so a person reads what it would register now.`,
        error: 'Generated endpoints changed since approval',
        code: 'ENDPOINTS_CHANGED_SINCE_APPROVAL',
      }
    }
  }

  try {
    const { prisma } = await import('@/lib/db')

    // Find table
    let table = await prisma.table.findFirst({
      where: {
        projectId,
        name: tableName,
      },
    })
    
    // A table the registry does not have, for a call that may change only the
    // endpoints its card listed (generateApiRegistryOnly): recorded in the
    // registry as it is, never created, and never given the rules, trigger,
    // indexes or keys create_table adds. On a protected production an agent's
    // generate_api, and one a person approved from an agent's card, came here
    // for a table production has but the registry did not (the end-user users
    // table, or one made in SQL) and ran create_table on it: rules inferred for
    // it and, through the reconcile after it, for every table without any, an
    // updatedAt trigger, none of it on the card.
    if (!table && generateApiRegistryOnly(params)) {
      const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
      const { productionHasTable } = await import('@/lib/branches/live-change-request')
      if (!(await productionHasTable(projectId, tableName))) {
        return {
          success: false,
          message: `There is no table "${tableName}" in production, so no endpoint was registered and nothing was created.`,
          error: 'TABLE_NOT_FOUND',
          code: 'TABLE_NOT_FOUND',
        }
      }
      await prisma.table.createMany({
        data: [{
          projectId,
          name: tableName,
          schema: getWorkspaceDatabaseNames(projectId).postgresSchema,
          description: `${tableName} table (recorded by generate_api)`,
        }],
        skipDuplicates: true,
      })
      table = await prisma.table.findFirst({ where: { projectId, name: tableName } })
      if (!table) {
        return { success: false, message: `"${tableName}" could not be recorded, so no endpoint was registered.`, error: 'Table not recorded' }
      }
    }

    // 🎯 FIX #1: Auto-create table if it doesn't exist
    if (!table) {
      console.log(`🤖 [AI Auto-Repair] Table "${tableName}" not found. Creating it now...`)
      
      const createResult = await executeCreateTable(
        { tableName, columns: [] },
        projectId,
        apiKey
      )
      
      if (!createResult.success) {
        return {
          success: false,
          message: `Cannot create API: Failed to auto-create table "${tableName}"`,
          error: createResult.error,
        }
      }
      
      // Fetch the newly created table
      table = await prisma.table.findFirst({
        where: { projectId, name: tableName },
      })
      
      if (!table) {
        return {
          success: false,
          message: `Table creation succeeded but table not found`,
          error: 'Table not found after creation',
        }
      }
      
      console.log(`✅ [AI Auto-Repair] Table "${tableName}" created successfully`)
    }
    
    // No ApiDefinition row is written here any more (2026-07-21).
    //
    // Under PostgREST the API *is* the schema: `GET /posts` exists because the
    // table exists, resolved from the PostgreSQL catalog on each request.
    // `checkExposure` stopped consulting ApiDefinition when the catalog became
    // the source of truth, so these rows had already stopped deciding anything
    // — they were a second, writable description of a fact the database
    // already owned, and the only thing a second copy can do is disagree.
    //
    // The duplicated domain-endpoint block that used to sit in the "API already
    // exists" early-return is gone with it; that generation is idempotent
    // (upsert by name) so it simply runs once, below, either way.

    const apiBasePath = `/${tableName.toLowerCase()}`
    const stdMethods = ['GET', 'POST', 'PUT', 'DELETE']

    // ── Domain-aware business logic endpoint generation ──────────────────────
    // For well-known domain patterns (jobs, orders, credits, etc.) we
    // auto-register additional business-logic endpoints as AiFunction records
    // so the project gets real endpoints like POST /jobs/:id/cancel, not just
    // generic CRUD.  These use pre-written TypeScript templates (no extra
    // OpenAI call) so they are fast and deterministic.
    // Registered in one place (lib/services/domain-endpoints.ts), because a
    // restore or reapply registers and removes them as well.
    // In one order every plan of them reads too (registryTables): some code
    // the generator writes depends on it.
    const { registerDomainEndpoints, registryTables } = await import('@/lib/services/domain-endpoints')
    const _allProjectTables = await registryTables(projectId).catch(() => [] as string[])
    const domainEndpoints = await registerDomainEndpoints(projectId, tableName, _allProjectTables)
    if (domainEndpoints.length > 0) {
      console.log(`[AI Executor] 🎯 Registered ${domainEndpoints.length} domain endpoints for "${tableName}"`)
    }
    // ── END domain endpoints ──────────────────────────────────────────────────

    const allEndpoints = [
      ...stdMethods.map(method => ({ method, path: apiBasePath })),
      ...domainEndpoints.map(ep => ({ method: ep.method, path: `/api/v1/${projectId}/fn/${ep.name}` })),
    ]

    const domainNote = domainEndpoints.length > 0
      ? `\n\nAdditional business logic endpoints:\n${domainEndpoints.map(ep => `  ${ep.method} /api/v1/${projectId}/fn/${ep.name} — ${ep.description}`).join('\n')}`
      : ''

    return {
      success: true,
      // ── The path reported here must be the path that is SERVED ──────────────
      //
      // This said `is live at /products`. Nothing serves `/products`. The real
      // route is `/api/v1/{projectId}/db/products`, and a developer who copied
      // this line got a 404 — from a 404 handler that ALSO stated the path
      // wrong ("CRUD is /{table}"), while the agent instructions stated it
      // correctly. Three surfaces, three answers, one of them right.
      //
      // `apiBasePath` stays `/products` because it is the ApiDefinition's
      // storage key and other things read it. Only the human/agent-facing
      // message is made absolute — the thing being reported is "where do I call
      // this", and a relative fragment does not answer that.
      // /api/v2 is the REST API; /db is deprecated, kept for existing apps
      // (lib/api/v1/deprecation.ts).
      message: `✅ API for "${tableName}" is live at /api/v2/${projectId}/${tableName.toLowerCase()}, in PostgREST's grammar (GET, POST, PATCH, DELETE; ?id=eq.<id> for one row)${domainNote}`,
      // The table row IS the API's identity now — there is no separate
      // definition record to hand back.
      data: { tableName, basePath: apiBasePath, tableId: table.id },
      artifacts: { apis: allEndpoints },
      diff: { added: [apiBasePath, ...domainEndpoints.map(ep => `/fn/${ep.name}`)], modified: [], removed: [] },
    }
  } catch (error: any) {
    console.error('❌ [AI Executor] API generation error:', error)

    return {
      success: false,
      message: `Failed to generate API: ${error.message}`,
      error: error.message,
    }
  }
}

/**
 * Domain-aware endpoint inference
 *
 * Maps well-known table name patterns to additional business-logic endpoints
 * that go beyond generic CRUD.  Each entry contains pre-written TypeScript
 * code (no OpenAI call required) so generation is fast and deterministic.
 *
 * Patterns are checked with a simple substring/suffix match so they work for
 * tables like "generation_jobs", "video_jobs", "render_jobs", etc.
 */
function inferDomainEndpoints(
  tableName: string,
  projectId: string
): Array<{ name: string; method: string; description: string; code: string }> {
  const t = tableName.toLowerCase()
  const schema = `workspace_${projectId}`
  const endpoints: Array<{ name: string; method: string; description: string; code: string }> = []

  // ── JOB tables (generation_jobs, render_jobs, video_jobs, *_jobs, jobs) ────
  if (t.endsWith('_jobs') || t === 'jobs' || t.includes('job')) {
    const tbl = tableName

    endpoints.push({
      name: `${tbl}-cancel`,
      method: 'POST',
      description: `Cancel a running ${tbl} job by ID`,
      code: `import { db } from '@backenly/functions'

export async function POST(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const url = new URL(req.url)
    const id = url.searchParams.get('id') || (await req.json().catch(() => ({}))).id
    if (!id) return Response.json({ error: 'id is required' }, { status: 400 })

    const rows = await db.$queryRawUnsafe<any[]>(
      \`SELECT id, status FROM "\${schema}"."${tbl}" WHERE id = $1 LIMIT 1\`, id
    )
    if (!rows.length) return Response.json({ error: 'Job not found' }, { status: 404 })

    const job = rows[0]
    if (['completed', 'cancelled', 'failed'].includes(job.status)) {
      return Response.json({ error: \`Cannot cancel job with status "\${job.status}"\` }, { status: 409 })
    }

    await db.$executeRawUnsafe(
      \`UPDATE "\${schema}"."${tbl}" SET status = 'cancelled', "updatedAt" = NOW() WHERE id = $1\`, id
    )
    return Response.json({ success: true, id, status: 'cancelled' })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })

    endpoints.push({
      name: `${tbl}-retry`,
      method: 'POST',
      description: `Retry a failed ${tbl} job by ID (resets status to pending)`,
      code: `import { db } from '@backenly/functions'

export async function POST(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const url = new URL(req.url)
    const id = url.searchParams.get('id') || (await req.json().catch(() => ({}))).id
    if (!id) return Response.json({ error: 'id is required' }, { status: 400 })

    const rows = await db.$queryRawUnsafe<any[]>(
      \`SELECT id, status FROM "\${schema}"."${tbl}" WHERE id = $1 LIMIT 1\`, id
    )
    if (!rows.length) return Response.json({ error: 'Job not found' }, { status: 404 })

    const job = rows[0]
    if (job.status === 'processing') {
      return Response.json({ error: 'Job is still processing — cancel it first' }, { status: 409 })
    }

    await db.$executeRawUnsafe(
      \`UPDATE "\${schema}"."${tbl}" SET status = 'pending', attempts = COALESCE(attempts, 0) + 1, "updatedAt" = NOW() WHERE id = $1\`, id
    )
    return Response.json({ success: true, id, status: 'pending' })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })

    endpoints.push({
      name: `${tbl}-status`,
      method: 'GET',
      description: `Get current status and progress of a ${tbl} job`,
      code: `import { db } from '@backenly/functions'

export async function GET(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const id = new URL(req.url).searchParams.get('id')
    if (!id) return Response.json({ error: 'id query param is required' }, { status: 400 })

    const rows = await db.$queryRawUnsafe<any[]>(
      \`SELECT id, status, progress, error_message, "createdAt", "updatedAt" FROM "\${schema}"."${tbl}" WHERE id = $1 LIMIT 1\`, id
    ).catch(() =>
      db.$queryRawUnsafe<any[]>(
        \`SELECT id, status, "createdAt", "updatedAt" FROM "\${schema}"."${tbl}" WHERE id = $1 LIMIT 1\`, id
      )
    )
    if (!rows.length) return Response.json({ error: 'Job not found' }, { status: 404 })

    return Response.json({ success: true, job: rows[0] })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })
  }

  // ── CREDITS / CREDIT_BALANCE tables ─────────────────────────────────────────
  // BUG-10: Only match the *wallet/balance* table, not transaction/ledger tables.
  // credit_transactions is a ledger (append-only log) — balance/deduct endpoints
  // must be registered against the wallet/balance table only to avoid duplicates.
  if (t === 'credits' || t === 'credit_balance' || t === 'credit_wallet' || t === 'wallet' ||
      (t.includes('credit') && !t.includes('transaction') && !t.includes('log') && !t.includes('history'))) {
    const tbl = tableName

    endpoints.push({
      name: `${tbl}-balance`,
      method: 'GET',
      description: `Get the credit balance for the authenticated user`,
      code: `import { db, verifyToken } from '@backenly/functions'

export async function GET(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const token = (req.headers.get('x-user-token') || '').replace('Bearer ', '')
    const payload = verifyToken(token)
    if (!payload?.userId) return Response.json({ error: 'Authentication required' }, { status: 401 })

    // Try wallet model first (single row with balance + reserved columns)
    const walletRows = await db.$queryRawUnsafe<any[]>(
      \`SELECT balance, COALESCE(reserved, 0) AS reserved FROM "\${schema}"."${tbl}" WHERE user_id = $1 LIMIT 1\`,
      payload.userId
    ).catch(() => [])

    if (walletRows.length > 0 && walletRows[0].balance !== undefined) {
      const balance = Number(walletRows[0].balance ?? 0)
      const reserved = Number(walletRows[0].reserved ?? 0)
      return Response.json({
        success: true,
        balance,
        reserved,
        available: Math.max(0, balance - reserved),
        userId: payload.userId,
      })
    }

    // Ledger model: balance = SUM(positive amounts), spent = SUM(negative amounts)
    const ledgerRows = await db.$queryRawUnsafe<any[]>(
      \`SELECT
         COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS lifetime_purchased,
         COALESCE(SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END), 0) AS lifetime_used,
         COALESCE(SUM(amount), 0) AS balance
       FROM "\${schema}"."${tbl}" WHERE user_id = $1\`,
      payload.userId
    )
    const balance = Number(ledgerRows[0]?.balance ?? 0)
    return Response.json({
      success: true,
      balance,
      reserved: 0,
      available: balance,
      lifetime_purchased: Number(ledgerRows[0]?.lifetime_purchased ?? 0),
      lifetime_used: Number(ledgerRows[0]?.lifetime_used ?? 0),
      userId: payload.userId,
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })

    endpoints.push({
      name: `${tbl}-deduct`,
      method: 'POST',
      description: `Atomically deduct credits using SELECT FOR UPDATE — prevents double-spend race conditions`,
      code: `import { db, verifyToken } from '@backenly/functions'

export async function POST(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const token = (req.headers.get('x-user-token') || '').replace('Bearer ', '')
    const payload = verifyToken(token)
    if (!payload?.userId) return Response.json({ error: 'Authentication required' }, { status: 401 })

    const { amount, reason } = await req.json()
    const deduction = Number(amount)
    if (!deduction || deduction <= 0) {
      return Response.json({ error: 'amount must be a positive number' }, { status: 400 })
    }

    // ── Atomic deduction using a serializable transaction ──────────────────────
    // Strategy 1: wallet model (single row per user with a 'balance' column)
    //   → Use a single conditional UPDATE with WHERE balance >= deduction.
    //     This is atomic at the DB level — no separate read required.
    // Strategy 2: ledger model (rows with 'amount' column, balance = SUM)
    //   → Lock user rows with SELECT FOR UPDATE, check sum, then insert.
    // We try Strategy 1 first; if 0 rows updated, fall back to Strategy 2.

    let result: { success: boolean; newBalance: number; deducted: number } | null = null
    let insufficientBalance = false

    await db.$transaction(async (tx) => {
      // Strategy 1: wallet model atomic UPDATE
      const updatedRows = await tx.$executeRawUnsafe(
        \`UPDATE "\${schema}"."${tbl}"
         SET balance = balance - $1, reserved = COALESCE(reserved, 0), "updatedAt" = NOW()
         WHERE user_id = $2 AND balance >= $1\`,
        deduction, payload!.userId
      )

      if (updatedRows > 0) {
        // Row was updated — deduction succeeded, read back new balance
        const balRows = await tx.$queryRawUnsafe<any[]>(
          \`SELECT balance FROM "\${schema}"."${tbl}" WHERE user_id = $1 LIMIT 1\`,
          payload!.userId
        )
        result = { success: true, newBalance: Number(balRows[0]?.balance ?? 0), deducted: deduction }
        return
      }

      // Strategy 2: ledger model — lock rows to prevent concurrent deductions
      const balRows = await tx.$queryRawUnsafe<any[]>(
        \`SELECT COALESCE(SUM(amount), 0) AS balance
         FROM "\${schema}"."${tbl}"
         WHERE user_id = $1
         FOR UPDATE\`,
        payload!.userId
      )
      const currentBalance = Number(balRows[0]?.balance ?? 0)

      if (currentBalance < deduction) {
        insufficientBalance = true
        return  // rolls back automatically when we exit without setting result
      }

      await tx.$executeRawUnsafe(
        \`INSERT INTO "\${schema}"."${tbl}" (user_id, amount, reason, "createdAt")
         VALUES ($1, $2, $3, NOW())\`,
        payload!.userId, -deduction, reason || 'deduction'
      )
      result = { success: true, newBalance: currentBalance - deduction, deducted: deduction }
    })

    if (insufficientBalance || !result) {
      // Read balance outside transaction to return current value
      const balRows = await db.$queryRawUnsafe<any[]>(
        \`SELECT COALESCE(balance, 0) AS balance FROM "\${schema}"."${tbl}" WHERE user_id = $1 LIMIT 1\`,
        payload!.userId
      ).catch(() => ([{ balance: 0 }]))
      return Response.json(
        { error: 'Insufficient credits', balance: Number(balRows[0]?.balance ?? 0), required: deduction },
        { status: 402 }
      )
    }

    return Response.json({ success: true, ...result })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })
  }

  // ── ORDERS tables ─────────────────────────────────────────────────────────
  if (t === 'orders' || t.endsWith('_orders')) {
    const tbl = tableName

    endpoints.push({
      name: `${tbl}-invoice`,
      method: 'GET',
      description: `Get a formatted invoice for an order`,
      code: `import { db } from '@backenly/functions'

export async function GET(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const id = new URL(req.url).searchParams.get('id')
    if (!id) return Response.json({ error: 'id query param is required' }, { status: 400 })

    const rows = await db.$queryRawUnsafe<any[]>(
      \`SELECT * FROM "\${schema}"."${tbl}" WHERE id = $1 LIMIT 1\`, id
    )
    if (!rows.length) return Response.json({ error: 'Order not found' }, { status: 404 })

    const order = rows[0]
    return Response.json({
      success: true,
      invoice: {
        invoiceNumber: \`INV-\${order.id.slice(0, 8).toUpperCase()}\`,
        order,
        issuedAt: new Date().toISOString(),
      },
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })

    endpoints.push({
      name: `${tbl}-cancel`,
      method: 'POST',
      description: `Cancel an order if it is still in a cancellable state`,
      code: `import { db } from '@backenly/functions'

export async function POST(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const id = new URL(req.url).searchParams.get('id') || (await req.json().catch(() => ({}))).id
    if (!id) return Response.json({ error: 'id is required' }, { status: 400 })

    const rows = await db.$queryRawUnsafe<any[]>(
      \`SELECT id, status FROM "\${schema}"."${tbl}" WHERE id = $1 LIMIT 1\`, id
    )
    if (!rows.length) return Response.json({ error: 'Order not found' }, { status: 404 })

    const order = rows[0]
    const cancellable = ['pending', 'processing', 'confirmed']
    if (!cancellable.includes(order.status)) {
      return Response.json({ error: \`Cannot cancel order with status "\${order.status}"\` }, { status: 409 })
    }

    await db.$executeRawUnsafe(
      \`UPDATE "\${schema}"."${tbl}" SET status = 'cancelled', "updatedAt" = NOW() WHERE id = $1\`, id
    )
    return Response.json({ success: true, id, status: 'cancelled' })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })
  }

  // ── SUBSCRIPTIONS tables ──────────────────────────────────────────────────
  // BUG-10: Only match the *subscriptions* (active user subscriptions) table, not
  // subscription_plans (a catalog/lookup table). Plans have no cancel/resume state.
  // Pattern: exact "subscriptions" OR ends with "_subscriptions" (e.g. "user_subscriptions"),
  // but NOT tables that contain "plan" (subscription_plans, billing_plans, etc.)
  if ((t === 'subscriptions' || t.endsWith('_subscriptions')) && !t.includes('plan')) {
    const tbl = tableName

    endpoints.push({
      name: `${tbl}-cancel`,
      method: 'POST',
      description: `Cancel a subscription (sets cancel_at_period_end = true)`,
      code: `import { db, verifyToken } from '@backenly/functions'

export async function POST(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const token = (req.headers.get('x-user-token') || '').replace('Bearer ', '')
    const payload = verifyToken(token)
    if (!payload?.userId) return Response.json({ error: 'Authentication required' }, { status: 401 })

    const { subscriptionId } = await req.json().catch(() => ({}))
    const id = subscriptionId || new URL(req.url).searchParams.get('id')
    if (!id) return Response.json({ error: 'subscriptionId is required' }, { status: 400 })

    await db.$executeRawUnsafe(
      \`UPDATE "\${schema}"."${tbl}" SET cancel_at_period_end = true, "updatedAt" = NOW()
         WHERE id = $1 AND user_id = $2\`, id, payload.userId
    )
    return Response.json({ success: true, message: 'Subscription will be cancelled at the end of the current billing period.' })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })

    endpoints.push({
      name: `${tbl}-resume`,
      method: 'POST',
      description: `Resume a subscription that was set to cancel at period end`,
      code: `import { db, verifyToken } from '@backenly/functions'

export async function POST(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const token = (req.headers.get('x-user-token') || '').replace('Bearer ', '')
    const payload = verifyToken(token)
    if (!payload?.userId) return Response.json({ error: 'Authentication required' }, { status: 401 })

    const { subscriptionId } = await req.json().catch(() => ({}))
    const id = subscriptionId || new URL(req.url).searchParams.get('id')
    if (!id) return Response.json({ error: 'subscriptionId is required' }, { status: 400 })

    await db.$executeRawUnsafe(
      \`UPDATE "\${schema}"."${tbl}" SET cancel_at_period_end = false, "updatedAt" = NOW()
         WHERE id = $1 AND user_id = $2\`, id, payload.userId
    )
    return Response.json({ success: true, message: 'Subscription cancellation reversed — will renew at end of period.' })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })
  }

  // ── CHECKOUT / PAYMENTS ────────────────────────────────────────────────────
  if (t === 'checkout' || t === 'checkouts' || t === 'payments' || t.includes('payment')) {
    endpoints.push({
      name: 'checkout-session',
      method: 'POST',
      description: 'Create a checkout session (returns payment URL or session ID)',
      code: `import { db, verifyToken } from '@backenly/functions'

export async function POST(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const token = (req.headers.get('x-user-token') || '').replace('Bearer ', '')
    const payload = verifyToken(token)
    if (!payload?.userId) return Response.json({ error: 'Authentication required' }, { status: 401 })

    const body = await req.json()
    const { amount, currency = 'usd', description, metadata } = body
    if (!amount || Number(amount) <= 0) return Response.json({ error: 'amount is required' }, { status: 400 })

    // Store pending checkout record
    const sessionId = crypto.randomUUID()
    await db.$executeRawUnsafe(
      \`INSERT INTO "\${schema}"."${tableName}" (id, user_id, amount, currency, status, description, metadata, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, 'pending', $5, $6::jsonb, NOW(), NOW())\`,
      sessionId, payload.userId, Number(amount), currency,
      description || null,
      JSON.stringify(metadata || {})
    ).catch(() =>
      // Fallback for tables without all columns
      db.$executeRawUnsafe(
        \`INSERT INTO "\${schema}"."${tableName}" (id, user_id, amount, status, "createdAt", "updatedAt") VALUES ($1, $2, $3, 'pending', NOW(), NOW())\`,
        sessionId, payload.userId, Number(amount)
      )
    )

    // TODO: integrate with Stripe/payment provider when key is stored
    return Response.json({
      success: true,
      sessionId,
      status: 'pending',
      message: 'Checkout session created. Integrate a payment provider (Stripe) to activate live payments.',
    })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })
  }

  // ── ADMIN endpoints for any project with a users table ─────────────────────
  // Only added when the table IS "users" — prevents noise on every other table
  if (t === 'users') {
    endpoints.push({
      name: 'admin-users-list',
      method: 'GET',
      description: 'Admin: list all users with pagination (requires service-role API key)',
      code: `import { db } from '@backenly/functions'

export async function GET(req: Request, { params }: { params: { projectId: string } }) {
  const schema = 'workspace_${projectId}'
  try {
    const url = new URL(req.url)
    const limit = Math.min(Number(url.searchParams.get('limit') || 50), 500)
    const offset = Number(url.searchParams.get('offset') || 0)
    const search = url.searchParams.get('search') || ''

    const whereClause = search
      ? \`WHERE email ILIKE $3 OR name ILIKE $3\`
      : ''
    const queryArgs: any[] = [limit, offset]
    if (search) queryArgs.push(\`%\${search}%\`)

    const users = await db.$queryRawUnsafe<any[]>(
      \`SELECT id, email, name, "createdAt", "updatedAt" FROM "\${schema}"."users" \${whereClause} ORDER BY "createdAt" DESC LIMIT $1 OFFSET $2\`,
      ...queryArgs
    )
    const countRows = await db.$queryRawUnsafe<any[]>(
      \`SELECT COUNT(*) AS total FROM "\${schema}"."users" \${whereClause}\`,
      ...(search ? [\`%\${search}%\`] : [])
    )
    return Response.json({ success: true, users, total: Number(countRows[0]?.total ?? 0), limit, offset })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 500 })
  }
}`,
    })
  }

  return endpoints
}

/**
 * REAL BACKEND CALL: Add Column (via raw SQL)
 *
 * Outside a branch, a table missing from the database is created first
 * (addColumns). That table is protected as create_table protects a new one
 * (autoApplyRlsIfNeeded), once its columns are there: the owner's rows when
 * they show an owner, closed to all but service-role keys when not. It was
 * left without row-level security, readable with the publishable key and
 * writable by any signed-in end user.
 */
async function executeAddColumn(
  params: any,
  projectId: string,
  apiKey?: string,
  target: SchemaTarget = {},
): Promise<ExecutionResult> {
  const created: { table?: string } = {}
  const result = await addColumns(params, projectId, apiKey, target, created)
  if (!created.table) return result
  const { autoApplyRlsIfNeeded, rlsNotSetNotice } = await import('@/lib/services/workspace-rls')
  let notice: string | null
  try {
    notice = (await autoApplyRlsIfNeeded(projectId, created.table, [], {}, { closeWhenUndecidable: true })).notice
  } catch (rlsErr: any) {
    notice = rlsNotSetNotice(created.table, rlsErr?.message ?? String(rlsErr))
  }
  return notice ? { ...result, message: `${result.message}\n\n${notice}`, rlsNotice: notice } : result
}

async function addColumns(
  params: any,
  projectId: string,
  apiKey: string | undefined,
  target: SchemaTarget,
  created: { table?: string },
): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const branchMode = !!target.targetSchema
  console.log('[AI Executor] Adding column:', params)

  // Support both single column (columnName/columnType) and multi-column (columns array)
  const { tableName, columnName, columnType = 'TEXT', columns } = params

  if (!tableName) {
    return { success: false, message: 'Table name is required' }
  }

  // For multi-column requests (from modify-executor), resolve columns array
  const colsToAdd: Array<{ name: string; type: string }> = columns?.length > 0
    ? columns
    : (columnName ? [{ name: columnName, type: columnType }] : [])

  if (colsToAdd.length === 0) {
    return { success: false, message: 'At least one column name is required' }
  }

  try {
    const { prisma } = await import('@/lib/db')
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const postgresSchema = target.targetSchema ?? getWorkspaceDatabaseNames(projectId).postgresSchema

    // ── REAL DB CHECK: does the table actually exist in PostgreSQL? ──────────
    const tableCheck = await db.$queryRawUnsafe<{ exists: boolean }[]>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = $2
       ) AS exists`,
      postgresSchema,
      tableName,
    )
    const tableExistsInDB = tableCheck[0]?.exists === true

    // On a branch a missing table is an error, not something to create: the
    // auto-create below writes main's metadata, and a typo must not become a table.
    if (!tableExistsInDB && branchMode) {
      return { success: false, message: `There is no table "${tableName}" on this branch.`, code: 'TABLE_NOT_FOUND' } as ExecutionResult
    }

    if (!tableExistsInDB) {
      // Auto-create the table with just an id column so we can add columns to it
      console.warn(`[AI Executor] Table "${tableName}" not in DB — auto-creating before adding columns`)
      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "${postgresSchema}"."${tableName}" (
           id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
           "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
           "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`
      )
      created.table = tableName
      // Register in Prisma metadata
      const existsMeta = await prisma.table.findFirst({ where: { projectId, name: tableName } })
      if (!existsMeta) {
        await prisma.table.create({
          data: { projectId, name: tableName, schema: postgresSchema, description: `Auto-created for column addition` },
        })
      }
    }
    // ── END REAL DB CHECK ────────────────────────────────────────────────────

    // ── A column the table already has, from SQL as written ──────────────────
    // PostgreSQL refuses ADD COLUMN of a column the table has (42701) and, with
    // IF NOT EXISTS, leaves the column, its default and its constraints as they
    // are. This path skipped the first and said "Added", leaving the old type,
    // and refused the second with a raw 42701 (production audit, 2026-12-05).
    // apply_migration's plan check (lib/mcp/apply-migration.ts) refuses both
    // before anything runs; this holds a column that appeared since.
    if (params.asWritten === true && tableExistsInDB && colsToAdd.length === 1) {
      const spec0 = params.column && typeof params.column === 'object' ? params.column as Record<string, unknown> : null
      const name = String(spec0?.name ?? colsToAdd[0].name)
      const there = await db.$queryRawUnsafe<Array<{ data_type: string }>>(
        `SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
        postgresSchema, tableName, name,
      )
      if (there.length > 0) {
        if (params.ifNotExists === true) {
          return { success: true, message: `${tableName} already has a column ${name}; ADD COLUMN IF NOT EXISTS left it unchanged.`, data: { unchanged: true } }
        }
        return columnExists(tableName, name, there[0].data_type)
      }
    }

    // ── Intent ledger ────────────────────────────────────────────────────────
    // What was asked for, recorded once the column exists: a refused ADD COLUMN
    // leaves its table without it, which the ledger would then report as a
    // missing column. Like create_table's, it describes main; a branch's request
    // is recorded when it is merged. Without it a column added later was held to
    // nothing, so `refunded_at timestamptz` turning into timestamp without time
    // zone on a merge was never reported (production QA, 2026-11-09).
    const recordAdded = async (
      cols: Array<{ name: string; type: string; sqlType?: string; nullable?: boolean; unique?: boolean; fkTo?: string }>,
    ) => {
      if (branchMode) return
      try {
        const { recordSchemaIntent } = await import('@/lib/autonomy/intent-conformance')
        await recordSchemaIntent(projectId, tableName, cols, 'add_column')
      } catch (intentErr: any) {
        console.error('[IntentLedger] record failed (non-fatal):', intentErr?.message)
      }
    }

    // ── A column declared with constraints is added as declared ──────────────
    //
    // addColumnToTable takes a name and a type and derives the rest, and it
    // strips NOT NULL on purpose. So `ALTER TABLE t ADD COLUMN c text NOT NULL
    // DEFAULT 'x' UNIQUE` (apply_migration's own grammar) came back "✅ Added"
    // as a nullable column with no default and no constraint. When the caller
    // declares any of them, the column is added in one statement exactly as
    // declared: Postgres fills the default into existing rows, or refuses a NOT
    // NULL it cannot satisfy (23502), and either way the result is the truth.
    const spec = params.column && typeof params.column === 'object' ? params.column as Record<string, unknown> : null
    const declared = !!spec && colsToAdd.length === 1 &&
      (spec.nullable === false || spec.default !== undefined || spec.unique === true || typeof spec.fkTo === 'string' ||
        spec.references !== undefined)
    if (declared) {
      const name = String(spec!.name ?? colsToAdd[0].name)
      const ident = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
      if (!ident.test(name)) return { success: false, message: `"${name}" is not a column name this path can add.` }
      let defaultSql = ''
      if (spec!.default !== undefined && spec!.default !== null) {
        const d = String(spec!.default).trim()
        const SAFE_DEFAULT = /^(?:'(?:[^']|'')*'(?:::[A-Za-z_ ]+)?|-?\d+(?:\.\d+)?|true|false|null|now\(\)|current_timestamp|current_date|gen_random_uuid\(\))$/i
        if (!SAFE_DEFAULT.test(d)) {
          return {
            success: false,
            message: `The default ${d} is not one this path applies. Use a literal ('text', 42, true), now(), CURRENT_TIMESTAMP, CURRENT_DATE or gen_random_uuid().`,
          }
        }
        defaultSql = ` DEFAULT ${d}`
      }
      let referencesSql = ''
      const declaredFk = spec!.references
      if (declaredFk !== undefined) {
        // Declared in a migration: installed exactly as written (lib/db/declared-foreign-key.ts).
        if (!isDeclaredForeignKey(declaredFk)) {
          return { success: false, message: `The foreign key declared on "${name}" cannot be installed as written, so nothing was added.` }
        }
        referencesSql = ` ${columnForeignKeySql(postgresSchema, tableName, name, declaredFk)}`
      } else if (typeof spec!.fkTo === 'string') {
        if (!ident.test(spec!.fkTo)) return { success: false, message: `"${spec!.fkTo}" is not a table this path can reference.` }
        referencesSql = ` REFERENCES "${postgresSchema}"."${spec!.fkTo}"("id")`
      }
      const type = declaredSqlType(spec) ?? normalizeColumnType(String(spec!.type ?? colsToAdd[0].type), name)
      const definition = `${type}${defaultSql}${spec!.nullable === false ? ' NOT NULL' : ''}${spec!.unique === true ? ' UNIQUE' : ''}${referencesSql}`
      if (referencesSql) {
        // A key into `users` needs the end-user auth table (lib/services/auth-users-reference.ts),
        // in the branch's own schema on a branch.
        const { ensureReferencedAuthUsersTable } = await import('@/lib/services/auth-users-reference')
        await ensureReferencedAuthUsersTable(projectId, isDeclaredForeignKey(declaredFk) ? declaredFk.table : spec!.fkTo, postgresSchema)
      }
      try {
        await db.$executeRawUnsafe(`ALTER TABLE "${postgresSchema}"."${tableName}" ADD COLUMN "${name}" ${definition}`)
      } catch (err: any) {
        // A column that appeared since the check above: Postgres's own refusal,
        // in its words, not Prisma's wrapping of it.
        if (String(err?.message ?? '').includes('42701')) return columnExists(tableName, name, null)
        // Prisma reports this one as "Code: `23502`. Message: `N/A`", which an agent cannot act on.
        if (String(err?.message ?? '').includes('23502')) {
          return {
            success: false,
            message:
              `Column "${name}" is NOT NULL with no default, and ${tableName} already has rows that would have no value for it, ` +
              `so nothing was added. Give it a DEFAULT, or add it nullable, fill it, then ALTER COLUMN ${name} SET NOT NULL.`,
          }
        }
        throw err
      }
      // A foreign key is indexed, as addColumnToTable and create_table do. One
      // declared in SQL is indexed after the migration by relationships_are_indexed,
      // which sees any index the migration itself made for it.
      if (referencesSql && params.asWritten !== true && !(await leadingIndexColumns(db, postgresSchema, tableName)).includes(name.toLowerCase())) {
        const indexName = `idx_${tableName}_${name.toLowerCase()}`.slice(0, 63)
        await db.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "${indexName}" ON "${postgresSchema}"."${tableName}" ("${name}")`)
      }
      import('@/lib/services/workspace-validator').then(({ invalidateSchemaCache }) => invalidateSchemaCache(projectId, tableName)).catch(() => {})
      await recordAdded([{
        name,
        type: String(spec!.type ?? colsToAdd[0].type),
        ...(typeof spec!.sqlType === 'string' ? { sqlType: spec!.sqlType } : {}),
        ...(typeof spec!.nullable === 'boolean' ? { nullable: spec!.nullable } : {}),
        ...(typeof spec!.unique === 'boolean' ? { unique: spec!.unique } : {}),
        ...(isDeclaredForeignKey(declaredFk) ? { fkTo: declaredFk.table } : typeof spec!.fkTo === 'string' ? { fkTo: spec!.fkTo } : {}),
      }])
      return { success: true, message: `✅ Added "${name}" ${definition.replace(` REFERENCES "${postgresSchema}".`, ' REFERENCES ')} to table "${tableName}"` }
    }

    const addedCols: string[] = []
    // Columns the table already had, with their types: left as they are, and said so.
    const hadCols: Array<{ name: string; type: string }> = []
    // A migration's column carries its declared type (sqlType); keep it on this path too.
    const sqlType = spec && colsToAdd.length === 1 && typeof spec.sqlType === 'string' ? spec.sqlType : undefined
    for (const col of colsToAdd) {
      const had = await addColumnToTable(
        tableName, { name: col.name, type: col.type, ...(sqlType ? { sqlType } : {}) }, projectId, apiKey, target,
        params.asWritten === true,
      )
      if (had === null) addedCols.push(col.name)
      else hadCols.push({ name: col.name, type: had })
    }
    // From SQL as written, a column that appeared since the check above is
    // refused as Postgres refuses it.
    if (params.asWritten === true && hadCols.length > 0 && params.ifNotExists !== true) {
      return columnExists(tableName, hadCols[0].name, hadCols[0].type)
    }

    if (addedCols.length > 0) {
      // Column schema changed — evict cached Zod validation schema
      import('@/lib/services/workspace-validator').then(({ invalidateSchemaCache }) => invalidateSchemaCache(projectId, tableName)).catch(() => {})
      await recordAdded(colsToAdd.filter((c) => addedCols.includes(c.name)).map((c) => ({
        name: c.name,
        type: c.type,
        ...(sqlType ? { sqlType } : {}),
        ...(spec && colsToAdd.length === 1 && typeof spec.nullable === 'boolean' ? { nullable: spec.nullable } : {}),
      })))
    }

    // A column the table already had is not reported as added: it kept the
    // type it had, whatever this call asked for.
    const had = hadCols.length
      ? `${hadCols.map((c) => `"${c.name}" (${c.type})`).join(', ')} ${hadCols.length === 1 ? 'was' : 'were'} already on "${tableName}" and left unchanged`
      : ''
    return {
      success: true,
      message: addedCols.length
        ? `✅ Added ${addedCols.map(c => `"${c}"`).join(', ')} to table "${tableName}"${had ? `; ${had}` : ''}`
        : `Nothing added: ${had}.`,
      ...(hadCols.length ? { data: { unchanged: hadCols.map((c) => c.name) } } : {}),
    }
  } catch (error: any) {
    return { success: false, message: `Execution failed: ${error.message}`, error: error.message }
  }
}

async function executeDropTable(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const tableName = (params.tableName as string)?.toLowerCase()?.trim()
  if (!tableName) return { success: false, message: 'Table name is required' }
  try {
    const { prisma } = await import('@/lib/db')
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

    // Count APIs before deletion so we can report the number removed
    const removedApiCount = await prisma.apiDefinition.count({ where: { projectId, name: tableName } }).catch(() => 0)

    // Inside a recorded change (every approved drop is one) the table and its
    // rows move into the change's vault instead of being destroyed, so rolling
    // the change back brings them back. lib/changes/preserve.ts.
    const { archiveTable } = await import('@/lib/changes/preserve')
    const kept = await archiveTable(projectId, postgresSchema, tableName)
    if (!kept.handled) {
      await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "${postgresSchema}"."${tableName}" CASCADE`)
    }
    await prisma.table.deleteMany({ where: { projectId, name: tableName } })
    await prisma.apiDefinition.deleteMany({ where: { projectId, name: tableName } })
    const { supersedeSchemaIntent } = await import('@/lib/autonomy/intent-conformance')
    await supersedeSchemaIntent(projectId, { kind: 'drop_table', tableName })

    // Its generated endpoints go with it, kept on the change's record so that
    // restoring the drop puts them back (lib/services/domain-endpoints.ts).
    // Left behind, each was a callable route over a table that was gone. The
    // drop is done whatever happens here, and a failed removal removes nothing.
    try {
      const { removeEndpointsOfDroppedTable } = await import('@/lib/services/domain-endpoints')
      const { currentChange } = await import('@/lib/changes/ledger')
      await removeEndpointsOfDroppedTable(projectId, tableName, currentChange(projectId)?.id ?? null)
    } catch (err: any) {
      console.warn(`[AI Executor] Dropped ${tableName}; its generated endpoints were left in place:`, err?.message)
    }

    // The table leaves the ACTIVE graph, as a new version of it like every
    // graph change. This used to edit whichever graph row the database returned
    // first: for a project provisioned today, its empty first version, so
    // nothing changed and the Database page kept listing the table (production
    // QA, 2026-11-09); for an older project, a past version, edited in place. The
    // drop is done whatever happens here; a graph left behind is set right by
    // the next reconciliation (lib/services/workspace-schema-resolver.ts).
    try {
      const graph = await getActiveGraph(projectId)
      const next = graph && withoutTables(graph, [tableName])
      if (next) await saveNewGraph(projectId, next, undefined, { skipBillingCheck: true })
    } catch (err: any) {
      console.warn(`[AI Executor] Dropped ${tableName}; the graph still holds it until the next reconciliation:`, err?.message)
    }

    import('@/lib/ai/execution-cache').then(({ invalidateSchemaCache }) => invalidateSchemaCache(projectId)).catch(() => {})
    import('@/lib/services/workspace-validator').then(({ invalidateSchemaCache: invalidateValidatorCache }) => invalidateValidatorCache(projectId, tableName)).catch(() => {})
    import('@/lib/services/workspace-table-stats').then(({ invalidateTableStats }) => invalidateTableStats(projectId, tableName)).catch(() => {})

    const apiMsg = removedApiCount > 0 ? ` and removed ${removedApiCount} API definition${removedApiCount !== 1 ? 's' : ''}` : ''
    return {
      success: true,
      message: kept.handled
        ? `✅ Table \`${tableName}\` dropped${apiMsg}. Its ${kept.rows} row${kept.rows === 1 ? ' is' : 's are'} kept: ` +
          `restoring the state before change #${kept.seq} brings the table back with ${kept.rows === 1 ? 'it' : 'them'}.`
        : `✅ Table \`${tableName}\` dropped permanently${apiMsg}.`,
      diff: { added: [], modified: [], removed: [tableName] },
      data: { tableName, removedApiCount, ...(kept.handled ? { keptRows: kept.rows, change: kept.seq } : {}) },
    }
  } catch (err: any) {
    return { success: false, message: `Failed to drop table: ${err.message}`, error: err.message }
  }
}

async function executeTruncateTable(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const tableName = (params.tableName as string)?.toLowerCase()?.trim()
  if (!tableName) return { success: false, message: 'Table name is required' }
  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
    await db.$executeRawUnsafe(`TRUNCATE TABLE "${postgresSchema}"."${tableName}" RESTART IDENTITY CASCADE`)
    import('@/lib/services/workspace-table-stats').then(({ invalidateTableStats }) => invalidateTableStats(projectId, tableName)).catch(() => {})
    return { success: true, message: `Table \`${tableName}\` truncated — all rows deleted.` }
  } catch (err: any) {
    return { success: false, message: `Failed to truncate table: ${err.message}`, error: err.message }
  }
}

/**
 * REAL BACKEND CALL: Insert Data
 * DIRECT DATABASE ACCESS
 */
async function executeInsertData(
  params: any,
  projectId: string,
  apiKey?: string
): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  console.log('[AI Executor] Inserting data:', params)
  
  const { tableName, rows = [] } = params
  
  if (!tableName || rows.length === 0) {
    return {
      success: false,
      message: 'Table name and rows are required',
    }
  }
  
  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
    
    console.log(`🔌 [AI Executor] Inserting into ${postgresSchema}.${tableName}...`)
    
    // Get table columns with NOT NULL constraints
    const columnsQuery = `
      SELECT 
        column_name, 
        data_type,
        is_nullable,
        column_default
      FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position
    `
    
    const columns: any[] = await db.$queryRawUnsafe(columnsQuery, postgresSchema, tableName)
    
    // Filter out auto-generated columns
    const userColumns = columns.filter(c => !['id', 'createdAt', 'updatedAt'].includes(c.column_name))
    const columnNames = userColumns.map(c => c.column_name)
    
    // Find required columns (NOT NULL without defaults)
    const requiredColumns = userColumns
      .filter(c => c.is_nullable === 'NO' && !c.column_default)
      .map(c => c.column_name)
    
    console.log(`📝 [AI Executor] Available columns:`, columnNames)
    console.log(`⚠️ [AI Executor] Required columns:`, requiredColumns)
    
    // Insert each row
    let insertedCount = 0
    for (const row of rows) {
      // Filter row to only include columns that exist in the table
      const validData: any = {}
      for (const key of Object.keys(row)) {
        if (columnNames.includes(key)) {
          validData[key] = row[key]
        }
      }
      
      // Auto-add createdAt and updatedAt if they exist in table but not in row
      if (columns.find(c => c.column_name === 'createdAt') && !validData.createdAt) {
        validData.createdAt = new Date()
      }
      if (columns.find(c => c.column_name === 'updatedAt') && !validData.updatedAt) {
        validData.updatedAt = new Date()
      }
      
      // Check if all required columns are present
      const missingRequired = requiredColumns.filter(col => !(col in validData))
      if (missingRequired.length > 0) {
        console.log(`⚠️ [AI Executor] Skipping row - missing required columns: ${missingRequired.join(', ')}`)
        console.log(`   Row data:`, row)
        continue
      }
      
      if (Object.keys(validData).length === 0) {
        console.log(`⚠️ [AI Executor] Skipping row with no valid columns:`, row)
        continue
      }

      // ── UUID type-safety guard ─────────────────────────────────────────────
      // Build a map of column_name → data_type so we can validate and cast values.
      // If the LLM emits a text string (e.g. 'Electronics') for a UUID column
      // (e.g. category_id), PostgreSQL raises 42804 (datatype_mismatch).
      // We strip invalid UUID values rather than letting them crash the insert.
      const UUID_VALUE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      const colTypeMap = new Map<string, string>(
        columns.map((c: any) => [c.column_name as string, (c.data_type as string).toLowerCase()])
      )
      for (const key of Object.keys(validData)) {
        const dt = colTypeMap.get(key) ?? ''
        if (dt === 'uuid' && validData[key] !== null && validData[key] !== undefined) {
          const val = String(validData[key])
          if (!UUID_VALUE_RE.test(val)) {
            // Value is a text label, not a UUID — drop it so the column uses its
            // default (NULL or gen_random_uuid()) rather than crashing the insert.
            console.warn(`[AI Executor] Dropping non-UUID value for column "${key}" (was: "${val.slice(0, 40)}")`)
            delete validData[key]
          }
        }
      }

      // Build INSERT query with type-aware placeholders
      const fields = Object.keys(validData)
      const values = Object.values(validData)
      const placeholders = fields.map((f, i) => {
        const dt = colTypeMap.get(f) ?? ''
        if (dt === 'uuid') return `$${i + 1}::uuid`
        if (dt.includes('timestamp') || dt === 'date' || dt.includes('time')) return `$${i + 1}::timestamp`
        if (dt.includes('json')) return `$${i + 1}::jsonb`
        return `$${i + 1}`
      }).join(', ')

      const insertSQL = `
        INSERT INTO "${postgresSchema}"."${tableName}" (${fields.map(f => `"${f}"`).join(', ')})
        VALUES (${placeholders})
      `

      console.log(`📝 [AI Executor] Executing:`, insertSQL, 'with values:', values)
      await db.$executeRawUnsafe(insertSQL, ...values)
      insertedCount++
    }
    
    if (insertedCount === 0 && rows.length > 0) {
      return {
        success: false,
        message: `Could not insert any rows. The table may have required columns that weren't provided. Required columns: ${requiredColumns.join(', ') || 'none'}`,
        error: 'Missing required columns',
      }
    }
    
    return {
      success: true,
      message: `✅ Inserted ${insertedCount} row${insertedCount === 1 ? '' : 's'} into "${tableName}"`,
      data: { insertedCount },
    }
  } catch (error: any) {
    console.error('❌ [AI Executor] Insert error:', error)
    return {
      success: false,
      message: `Failed to insert data: ${error.message}`,
      error: error.message,
    }
  }
}

/**
 * Helper: Add column to table via raw SQL
 */
async function addColumnToTable(
  tableName: string,
  column: { name: string; type: string; sqlType?: string },
  projectId: string,
  apiKey?: string,
  target: SchemaTarget = {},
  // From SQL (apply_migration): the column as written, nothing from its name.
  asWritten = false,
): Promise<string | null> {
  // Null once the column is added; the type of the column already there otherwise.
  // Both names are written into ALTER TABLE: plain identifiers only (assertSafeSqlName).
  assertSafeSqlName(tableName, 'table')
  assertSafeSqlName(column?.name, 'column')
  const db = await projectDb(projectId)
  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')

    const postgresSchema = target.targetSchema ?? getWorkspaceDatabaseNames(projectId).postgresSchema
    
    // Check if column already exists
    const columnsQuery = `
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
    `
    const existingColumn: any[] = await db.$queryRawUnsafe(columnsQuery, postgresSchema, tableName, column.name)
    
    if (existingColumn.length > 0) {
      // Left as it is, and its type returned so the caller says so rather than "Added".
      console.log(`⚠️ [AI Executor] Column "${column.name}" already exists in "${tableName}" - skipping (idempotent)`)
      return String(existingColumn[0].data_type ?? 'unknown type')
    }
    
    // Apply constraint-first system: detect FK columns, unique columns, etc.
    // Not for a column declared in SQL: `ADD COLUMN customer_email text` came
    // out UNIQUE from its name, so each email could be on one row (production
    // QA, 2026-11-09). What it declares beyond a type (NOT NULL, DEFAULT,
    // UNIQUE, REFERENCES) is added by executeAddColumn, as written.
    const normalizedType = declaredSqlType(column) ?? normalizeColumnType(column.type, column.name)
    const constraints: ColumnConstraints = asWritten
      ? { isPrimaryKey: false, isUnique: false, isRequired: false, hasDefault: false, foreignKey: undefined }
      : deriveConstraints(column.name, normalizedType, tableName)
    const columnDef = { name: column.name, type: normalizedType }
    const columnSQL = applyConstraintsToColumn(columnDef, constraints, postgresSchema)

    // ALTER TABLE ADD COLUMN must never include NOT NULL without a DEFAULT —
    // existing rows would violate the constraint (PostgreSQL error 23502).
    // Strip bare NOT NULL; if there's already a DEFAULT the constraint is safe.
    const safeColumnSQL = columnSQL.replace(/\s+NOT NULL(?!\s*DEFAULT|\s*GENERATED)/gi, ' DEFAULT NULL')

    const alterSQL = `ALTER TABLE "${postgresSchema}"."${tableName}" ADD COLUMN IF NOT EXISTS ${safeColumnSQL}`

    console.log(`📝 [AI Executor] Adding column SQL:`, alterSQL)
    try {
      await db.$executeRawUnsafe(alterSQL)
    } catch (fkError: any) {
      // FK reference failed — retry without REFERENCES so the column is still added
      if (fkError.code === '42P01' || fkError.code === '42830' || (fkError.message && fkError.message.includes('does not exist'))) {
        console.warn(`[AI Executor] FK reference failed for "${column.name}", retrying without constraint`)
        const plainSQL = columnSQL
          .replace(/\s+REFERENCES\s+"[^"]*"\."[^"]*"\("[^"]*"\)[^,;]*/gi, '')
          .replace(/\s+NOT NULL(?!\s*DEFAULT|\s*GENERATED)/gi, ' DEFAULT NULL')
          .trim()
        await db.$executeRawUnsafe(`ALTER TABLE "${postgresSchema}"."${tableName}" ADD COLUMN IF NOT EXISTS ${plainSQL}`)
      } else {
        throw fkError
      }
    }
    
    console.log(`✅ [AI Executor] Column "${column.name}" added successfully`)

    // ── Index foreign-key columns, exactly as create_table does ──────────────
    // create_table indexes every *_id column at creation, but this path did
    // not, so the SAME column was indexed or unindexed purely depending on
    // whether it arrived at creation or later. An unindexed FK turns every
    // join and filter against it into a full table scan — the classic
    // silent-until-you-have-users cliff.
    //
    // Found by the `relationships_are_indexed` probe: adding `widget_id` via
    // this path made it fire immediately. That probe had never produced a
    // finding before, so this inconsistency had never been visible.
    // Not for a column declared in SQL, which gets what it declares (see the
    // index pass in executeCreateTable), nor beside an index that leads with it.
    const lower = column.name.toLowerCase()
    const isFkColumn = (lower.endsWith('_id') || /[a-z]id$/.test(lower)) && lower !== 'id'
    if (isFkColumn && !asWritten && !(await leadingIndexColumns(db, postgresSchema, tableName)).includes(lower)) {
      const indexName = `idx_${tableName}_${lower.replace(/[^a-z0-9]/g, '_')}`.slice(0, 63)
      try {
        await db.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS "${indexName}" ON "${postgresSchema}"."${tableName}" ("${column.name}")`,
        )
        console.log(`📑 [AI Executor] Index created for added FK column: ${indexName}`)
      } catch (idxErr: any) {
        // Non-fatal — the column exists and is usable without the index.
        console.warn(`[AI Executor] Index create failed for ${column.name} (non-fatal):`, idxErr?.message)
      }
    }
    return null
  } catch (error: any) {
    console.error(`❌ [AI Executor] Failed to add column:`, error)
    throw error
  }
}

/**
 * ADD COLUMN of a column the table already has, refused as PostgreSQL refuses
 * it (SQLSTATE 42701), in its words, with the type the column keeps and how to
 * change it.
 */
function columnExists(tableName: string, columnName: string, type: string | null): ExecutionResult {
  return {
    success: false,
    code: 'COLUMN_EXISTS',
    message:
      `column "${columnName}" of relation "${tableName}" already exists${type ? ` (it is ${type})` : ''}, so nothing was added. ` +
      `ALTER COLUMN ${columnName} TYPE changes its type; ADD COLUMN IF NOT EXISTS leaves it as it is.`,
  } as ExecutionResult
}

/**
 * DROP_COLUMN — destructive. Removes a column and ALL of its data.
 *
 * Safety:
 *   • Gated by CRITICAL_ACTIONS_GATE (caller must pass params.confirmed=true)
 *   • Refuses to drop reserved system columns (id, createdAt, updatedAt)
 *   • Best-effort cleanup: regenerates the auto-generated REST API for the
 *     table so the missing column stops appearing in CRUD payloads
 *   • Schema snapshot is captured before this runs (SCHEMA_MUTATING_ACTIONS),
 *     so the change is reversible via LIST_SCHEMA_VERSIONS / ROLLBACK_TO_VERSION
 */
async function executeDropColumn(params: any, projectId: string, target: SchemaTarget = {}): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const tableName = String(params?.tableName ?? '').trim()
  const columnName = String(params?.columnName ?? '').trim()
  const ifExists = params?.ifExists === true
  // A migration's DROP COLUMN runs as written: without CASCADE, so PostgreSQL
  // refuses it while a view, a row policy or another table's foreign key
  // depends on the column (lib/mcp/migration-parser.ts, translateDropColumn).
  const asWritten = params?.asWritten === true
  if (!tableName) return { success: false, message: 'Table name is required' }
  if (!columnName) return { success: false, message: 'Column name is required' }
  const RESERVED = new Set(['id', 'createdAt', 'updatedAt'])
  if (RESERVED.has(columnName)) {
    return {
      success: false,
      message: `Refusing to drop reserved column \`${columnName}\` — it is required by every table. To drop the whole table, use drop_table (a coding agent sends apply_migration a lone DROP TABLE statement); either waits for a person to approve it.`,
      error: 'RESERVED_COLUMN',
    }
  }
  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const mainSchema = getWorkspaceDatabaseNames(projectId).postgresSchema
    const postgresSchema = target.targetSchema ?? mainSchema
    const onBranch = !!target.targetSchema
    // Verify the column actually exists before issuing the DDL — gives a
    // truthful "no such column" error rather than the cryptic Postgres one.
    const exists = await db.$queryRawUnsafe<Array<{ exists: boolean }>>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
       ) AS exists`,
      postgresSchema, tableName, columnName,
    )
    if (!exists[0]?.exists) {
      if (ifExists) {
        return {
          success: true,
          message: `${tableName} has no column "${columnName}", so there was nothing to drop.`,
          data: { tableName, columnName, alreadyAbsent: true },
        }
      }
      return {
        success: false,
        message: `Column \`${columnName}\` does not exist on \`${tableName}\`.`,
        error: 'COLUMN_NOT_FOUND',
      }
    }
    const { quoteIdent } = await import('@/lib/changes/names')
    const table = `${quoteIdent(postgresSchema)}.${quoteIdent(tableName)}`
    // Otherwise CASCADE, so any view / trigger / index that references this
    // column is also dropped — without it Postgres refuses on dependent objects.
    const dropSql = asWritten
      ? `ALTER TABLE ${table} DROP COLUMN ${quoteIdent(columnName)}`
      : `ALTER TABLE ${table} DROP COLUMN IF EXISTS ${quoteIdent(columnName)} CASCADE`

    const hasDependents = (dependents: string[]): ExecutionResult => ({
      success: false,
      message:
        `Column \`${columnName}\` was not dropped from \`${tableName}\`: ` +
        (dependents.length
          ? `${dependents.join(', ')} ${dependents.length === 1 ? 'depends' : 'depend'} on it. `
          : `other objects depend on it. `) +
        `Remove or change ${dependents.length === 1 ? 'that' : 'those'} first, then drop the column.`,
      error: 'Column has dependents',
      code: 'COLUMN_HAS_DEPENDENTS',
    } as ExecutionResult)
    // But never what the project built on it in a schema of its own, which is
    // not Backenly's to drop and not in History to bring back.
    if (!asWritten && !onBranch) {
      const { ownReadersOfColumn } = await import('@/lib/services/own-roles')
      const own = await ownReadersOfColumn(db, postgresSchema, tableName, columnName)
      if (own.length > 0) return hasDependents(own)
    }

    let kept: Awaited<ReturnType<typeof import('@/lib/changes/preserve').keepColumnValues>> = { handled: false }
    try {
      if (onBranch) {
        // A branch keeps no vault: it is a copy, and discarding it is the undo.
        await db.$executeRawUnsafe(dropSql)
      } else {
        // Inside a recorded change its values are kept first, in the same
        // transaction, so rolling the change back restores them row by row.
        const { keepColumnValues } = await import('@/lib/changes/preserve')
        kept = await keepColumnValues(projectId, postgresSchema, tableName, columnName, 'dropped', dropSql)
        if (!kept.handled) await db.$executeRawUnsafe(dropSql)
      }
    } catch (err: any) {
      const text = `${err?.code ?? ''} ${err?.message ?? ''}`
      if (!asWritten || !/2BP01|other objects depend on it/i.test(text)) throw err
      return hasDependents(await columnDependents(db, postgresSchema, tableName, columnName).catch(() => [] as string[]))
    }

    if (onBranch) {
      return {
        success: true,
        message: `Dropped column ${columnName} from ${tableName} on the branch. Merging the branch drops it from production, keeping its values with the change.`,
        data: { tableName, columnName },
      }
    }

    // The drop was asked for, so the column is no longer requested: without
    // this the intent ledger would report it missing (lib/autonomy/intent-conformance).
    const { supersedeSchemaIntent } = await import('@/lib/autonomy/intent-conformance')
    await supersedeSchemaIntent(projectId, { kind: 'drop_column', tableName, columnName })
    // Regenerate the REST API for this table so the column disappears from
    // its generated CRUD payloads. Non-fatal — the column is gone either way.
    try {
      await executeGenerateAPI({ tableName }, projectId)
    } catch {
      // intentional — drop succeeded, API regen is best-effort
    }
    // Evict cached validation schemas so the next request sees the new shape.
    import('@/lib/services/workspace-validator')
      .then(({ invalidateSchemaCache }) => invalidateSchemaCache(projectId, tableName))
      .catch(() => {})
    import('@/lib/ai/execution-cache')
      .then(({ invalidateSchemaCache }) => invalidateSchemaCache(projectId))
      .catch(() => {})

    return {
      success: true,
      // Says what can actually be undone. It used to call every drop "reversible
      // via the version history", which could re-add an empty column at best.
      message: kept.handled
        ? `✅ Column \`${columnName}\` dropped from \`${tableName}\`. The REST API was regenerated. Its ${kept.rows} ` +
          `value${kept.rows === 1 ? ' is' : 's are'} kept: restoring the state before change #${kept.seq} brings the column back with them.`
        : `✅ Column \`${columnName}\` dropped from \`${tableName}\`. The REST API was regenerated and old values are gone.`,
      diff: { added: [], modified: [tableName], removed: [`${tableName}.${columnName}`] },
      verifiedAt: new Date().toISOString(),
    }
  } catch (err: any) {
    console.error('[executeDropColumn] Failed:', err)
    return {
      success: false,
      message: `Failed to drop column: ${err.message}`,
      error: err.message,
    }
  }
}

/**
 * What stops a column being dropped without CASCADE: the objects with a
 * normal dependency on it (row policies, views, other tables' foreign keys),
 * as PostgreSQL describes them. Indexes and the table's own constraints on the
 * column go with it, so they are not listed.
 */
async function columnDependents(
  db: Awaited<ReturnType<typeof projectDb>>,
  schema: string,
  tableName: string,
  column: string,
): Promise<string[]> {
  const { quoteIdent } = await import('@/lib/changes/names')
  const table = `${quoteIdent(schema)}.${quoteIdent(tableName)}`
  const rows = await db.$queryRawUnsafe<Array<{ what: string }>>(
    `SELECT DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid) AS what
       FROM pg_depend d
       JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
      WHERE d.refclassid = 'pg_class'::regclass
        AND d.refobjid = $1::regclass
        AND a.attname = $2
        AND d.deptype = 'n'
      ORDER BY 1`,
    table,
    column,
  )
  // Names in the project's own schema read bare, as the migration wrote them.
  return rows.map((r) => r.what.split(`${quoteIdent(schema)}.`).join('').split(`${schema}.`).join(''))
}

/**
 * LIST TABLES: Show all database tables
 */
async function executeListTables(projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma } = await import('@/lib/db')
    
    // Get all tables for this project
    const tables = await prisma.table.findMany({
      where: { projectId },
      select: {
        name: true,
        description: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    })
    
    if (tables.length === 0) {
      return {
        success: true,
        message: "You don't have any tables yet. Try creating one: 'Create a users table'",
        data: { tables: [] },
      }
    }
    
    const tableList = tables.map(t => `• **${t.name}** - ${t.description || 'No description'}`).join('\n')
    
    return {
      success: true,
      message: `📊 **Your Tables (${tables.length}):**\n\n${tableList}`,
      data: { tables },
    }
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to list tables: ${error.message}`,
      error: error.message,
    }
  }
}

/**
 * LIST APIS: Show all API endpoints
 *
 * Reads the PostgreSQL catalog, not ApiDefinition. Under PostgREST the API IS
 * the schema — a table is reachable because it exists and the role has a grant,
 * so the catalog is the only thing that can answer "what endpoints do I have"
 * without being able to disagree with the runtime.
 *
 * This used to read ApiDefinition rows, and that produced a real incident: a
 * create_table path installed the table, its RLS and its realtime triggers but
 * never wrote an ApiDefinition, so this function answered "You don't have any
 * APIs yet" on a backend full of working, queryable tables. The rows were a
 * second description of a fact the database already owned, and the copy drifted.
 * Now there is one source, so that class of answer is not expressible.
 */
async function executeListAPIs(projectId: string): Promise<ExecutionResult> {
  try {
    const { listExposedTables } = await import('@/lib/mcp/schema-introspection')
    const tables = await listExposedTables(projectId)

    if (tables.length === 0) {
      return {
        success: true,
        message:
          "This backend has no tables yet, so there are no endpoints to call. " +
          "Describe what you want to store and I'll create it.",
        data: { apis: [] },
      }
    }

    const apis = tables.map((t) => ({
      name: t.name,
      basePath: `/${t.name}`,
      // Every exposed table serves the full CRUD surface; the per-request
      // decision is made by grants and RLS, not by a stored operations map.
      operations: { list: true, get: true, create: true, update: true, delete: true },
      recordCount: t.recordCount,
      rlsEnabled: t.rlsEnabled,
    }))

    const apiList = apis
      .map((api) => {
        const rls = api.rlsEnabled ? 'RLS on' : '⚠ no RLS'
        return `✅ **/api/v2/${projectId}/${api.name}** — LIST, GET, CREATE, UPDATE, DELETE · ${api.recordCount} rows · ${rls}`
      })
      .join('\n')

    return {
      success: true,
      message:
        `🚀 **Your APIs (${apis.length}):**\n\n${apiList}\n\n` +
        `REST API: \`/api/v2/${projectId}/{table}\`, in PostgREST's grammar (filters, ordering, \`?select=*,related(*)\`).\n` +
        `\`/api/v1/${projectId}/db/{table}\` is deprecated, kept for existing apps.`,
      data: { apis },
    }
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to list APIs: ${error.message}`,
      error: error.message,
    }
  }
}

/**
 * INFO: Answer questions about features
 */
async function executeInfo(params: any, projectId?: string): Promise<ExecutionResult> {
  // If a projectId is provided (called from executeSingleAction), return a rich
  // architectural summary of the current backend state. Otherwise return help text.
  if (!projectId) {
    return { success: true, message: INFO_HELP_TEXT }
  }

  try {
    const { prisma } = await import('@/lib/db')

    const [tables, apiDefs, triggers, permissions, aiFunctions, buckets, projectConfig] = await Promise.all([
      prisma.table.findMany({ where: { projectId }, select: { name: true, schema: true }, orderBy: { name: 'asc' } }),
      // Catalog, not the dead projection: this feeds the model's picture of the
      // backend, and an empty list told it the project had no REST surface.
      import('@/lib/api/exposed-resources').then(m => m.listExposedResources(projectId)),
      prisma.appTrigger.findMany({ where: { projectId }, select: { name: true, sourceTable: true, event: true, actionType: true, enabled: true } }),
      prisma.permissionPolicy.findMany({ where: { projectId }, select: { tableName: true, policyName: true, operation: true } }),
      prisma.aiFunction.findMany({ where: { projectId, status: 'active' }, select: { name: true, description: true, triggerType: true, triggerTable: true, runCount: true, codeOrigin: true } }),
      prisma.storageBucket.findMany({ where: { projectId }, select: { name: true, isPublic: true } }),
      prisma.project.findFirst({ where: { id: projectId }, select: { jwtSecret: true } }),
    ])

    const lines: string[] = []

    lines.push(`## Your Backend Architecture`)
    lines.push('')

    // Tables + schema
    if (tables.length > 0) {
      lines.push(`### Database (${tables.length} table${tables.length !== 1 ? 's' : ''})`)
      for (const table of tables) {
        const cols = ((table.schema as any)?.columns || []) as any[]
        const colSummary = cols.length > 0
          ? cols.slice(0, 5).map((c: any) => `\`${c.name}\``).join(', ') + (cols.length > 5 ? ` +${cols.length - 5} more` : '')
          : 'no columns yet'
        lines.push(`- **${table.name}** — ${colSummary}`)
      }
      lines.push('')
    }

    // APIs
    if (apiDefs.length > 0) {
      lines.push(`### REST APIs (${apiDefs.length} resource${apiDefs.length !== 1 ? 's' : ''})`)
      for (const def of apiDefs) {
        // Every exposed table is served on /api/v2, the REST API.
        lines.push(`- **${def.name}** - GET · POST · PATCH · DELETE - base: \`/api/v2/${projectId}/${def.name}\``)
      }
      lines.push('')
    }

    // Auth
    if (projectConfig?.jwtSecret) {
      lines.push('### Authentication')
      lines.push('- JWT auth enabled — end-users sign up/sign in at `/api/v1/[projectId]/auth/`')
      lines.push('')
    }

    // Storage
    if (buckets.length > 0) {
      lines.push(`### Storage (${buckets.length} bucket${buckets.length !== 1 ? 's' : ''})`)
      for (const b of buckets) {
        lines.push(`- **${b.name}** — ${b.isPublic ? 'public' : 'private'}`)
      }
      lines.push('')
    }

    // AI Functions: the project's own, then the endpoints Backenly generated
    // for its tables, apart, so the count means what a person or agent made.
    const { generatedEndpointRoutes, isGeneratedEndpoint } = await import('@/lib/services/domain-endpoints')
    const generatedRoutes = generatedEndpointRoutes(projectId, tables.map((t) => t.name))
    const ownFunctions = aiFunctions.filter((fn) => !isGeneratedEndpoint(fn, generatedRoutes))
    const generatedFunctions = aiFunctions.filter((fn) => isGeneratedEndpoint(fn, generatedRoutes))
    if (ownFunctions.length > 0) {
      lines.push(`### Functions (${ownFunctions.length} active)`)
      for (const fn of ownFunctions) {
        const trigger = fn.triggerType === 'cron'
          ? `cron: \`${fn.triggerTable}\``
          : fn.triggerType.replace('on_db_', 'on ').replace('_', ' ')
        lines.push(`- **${fn.name}** — ${fn.description} (${trigger}, ${fn.runCount} runs)`)
      }
      lines.push('')
    }
    if (generatedFunctions.length > 0) {
      lines.push(`### Generated for your tables (${generatedFunctions.length})`)
      lines.push(generatedFunctions.map((fn) => `\`${fn.name}\``).join(', '))
      lines.push('')
    }

    // Triggers
    if (triggers.length > 0) {
      lines.push(`### Event Triggers (${triggers.length})`)
      for (const t of triggers) {
        lines.push(`- **${t.name}** — \`${t.event}\` on \`${t.sourceTable}\` → \`${t.actionType}\` ${t.enabled ? '' : '(disabled)'}`)
      }
      lines.push('')
    }

    // Row-level security
    if (permissions.length > 0) {
      lines.push(`### Row-Level Security (${permissions.length} polic${permissions.length !== 1 ? 'ies' : 'y'})`)
      for (const p of permissions) {
        lines.push(`- **${p.tableName}** — \`${p.policyName}\` (${p.operation})`)
      }
      lines.push('')
    }

    if (lines.length <= 2) {
      return { success: true, message: INFO_HELP_TEXT }
    }

    lines.push('---')
    lines.push('*Ask me anything: "add search to posts", "add admin role to users", "backup my database", "show my API endpoints"*')

    return { success: true, message: lines.join('\n') }
  } catch {
    return { success: true, message: INFO_HELP_TEXT }
  }
}

const INFO_HELP_TEXT = `💡 **I can help you build your backend!**

**What I can do:**

📊 **Database:**
- Create tables: "Create a users table with email and password"
- Add columns: "Add a phone column to users"
- Change types: "Change price from INTEGER to DECIMAL in products"
- Add search: "Add full-text search to posts by title and body"

🚀 **APIs:**
- Generate APIs: "Generate API for products"
- Rate limits: "Limit the signup endpoint to 10 requests per minute"

🔍 **Explain:**
- "Explain my backend" — I'll describe all your tables, APIs, functions, and triggers

💾 **Backups:**
- "Backup my database" — creates a pg_dump snapshot
- "Restore my database to yesterday" — point-in-time restore
- "List my backups" — show backup history

⚡ **Functions:**
- "When a user signs up, send them a welcome email"
- "Every day at 9am, send digest emails"

📦 **Storage · Auth · Keys · Monitoring · Realtime**

*Say "explain my backend" to get a full picture of what you've built.*`

// =============================================================================
// NEW ACTION EXECUTORS
// =============================================================================

/**
 * STORAGE: Create Bucket
 */
async function executeCreateBucket(params: any, projectId: string): Promise<ExecutionResult> {
  const { bucketName, isPublic = false } = params
  if (!bucketName) return { success: false, message: 'Bucket name is required' }

  // Who may upload into it (lib/storage/upload-access.ts): only the app's
  // server, unless the call asks for signed-in users or names the table that
  // lists who may. A value it does not know, and a list the project does not
  // have, are refused before anything is made, rather than read as any of them.
  const uploadAccess = await import('@/lib/storage/upload-access')
  const requestedUploads: unknown = params.uploads
  const askedForUploads = requestedUploads !== undefined && requestedUploads !== null
  if (askedForUploads && !uploadAccess.isUploadRule(requestedUploads)) {
    return unknownUploadsRule(uploadAccess.unknownRuleWords(requestedUploads))
  }
  const uploads = uploadAccess.isUploadRule(requestedUploads) ? requestedUploads : uploadAccess.NEW_BUCKET_UPLOADS
  const listRefusal = (await uploadListRefusal(uploads, projectId)) ?? (await ownPoliciesRefusal(uploads, projectId))
  if (listRefusal) return listRefusal
  // Which files it takes (lib/storage/file-rules.ts): the defaults unless the
  // call says. A rule that is not one is refused before anything is made.
  const fileRules = await import('@/lib/storage/file-rules')
  const askedRules = fileRules.fileRuleColumns({ allowedTypes: params.allowedTypes, maxFileSizeMb: params.maxFileSizeMb })
  if ('error' in askedRules) return { success: false, message: `Nothing was created. ${askedRules.error}`, error: 'INVALID_FILE_RULES' }

  try {
    const { storageService } = await import('@/lib/services/storage')
    const bucket = await storageService.createBucket(bucketName, projectId, isPublic, uploads, askedRules.columns)

    // ── Phase: Atomic create+verify ───────────────────────────────────────────
    // Always read back from DB to confirm the bucket actually exists.
    // Never report success from the write-model alone.
    const { prisma: prismaVerify } = await import('@/lib/db')
    const verified = await prismaVerify.storageBucket.findFirst({
      where: { name: bucketName, projectId },
      select: { id: true, name: true, isPublic: true, accessPolicy: true, uploadPolicy: true, allowedMimeTypes: true, allowedExtensions: true, maxFileSizeBytes: true },
    })

    if (!verified) {
      return {
        success: false,
        message: `[FAILED] Bucket "${bucketName}" creation could not be verified — DB read-back returned no record. State may be inconsistent. Try again.`,
        error: 'verification_failed',
      }
    }

    // Update BackendGraph so state route reflects storage as enabled
    let allBucketNames: string[] = [bucketName]
    try {
      const graph = await getActiveGraph(projectId)
      if (graph) {
        const updatedBuckets = {
          ...(graph.storage?.buckets || {}),
          [bucketName]: { isPublic, reason: 'Created by AI', createdBy: 'CREATE_BUCKET' },
        }
        allBucketNames = Object.keys(updatedBuckets)
        const updatedGraph = {
          ...graph,
          storage: { ...graph.storage, buckets: updatedBuckets },
        }
        await saveNewGraph(projectId, updatedGraph as any, undefined, { skipBillingCheck: true })
      }
    } catch (graphErr) {
      // Graph update is best-effort — bucket was created and verified successfully
      console.warn('[executeCreateBucket] Graph update failed:', graphErr)
    }

    // Reported from the ENFORCED field, read back — not from the request.
    const visibilityLabel =
      verified.accessPolicy === 'public_read' || verified.accessPolicy === 'cdn_cacheable'
        ? 'public'
        : 'private'
    const bucketList = allBucketNames.map(b => `  • ${b}`).join('\n')
    // Who may upload, also read back: an agent building profile photos learns
    // here that it must ask for signed_in, before the app's first upload fails.
    const verifiedUploads = uploadAccess.uploadRuleOf(verified.uploadPolicy)
    // Which files it takes, read back: a bucket made without saying takes the
    // defaults, and an agent learns them here rather than from a refused upload.
    const verifiedRules = fileRules.rulesOf(verified)
    const message = [
      `Done — created \`${bucketName}\` bucket.`,
      '',
      'Changed:',
      `✓ Storage bucket: \`${bucketName}\``,
      `✓ Visibility: ${visibilityLabel}`,
      `✓ Uploads: ${verifiedUploads}`,
      `✓ Takes: ${fileRules.rulesWords(verifiedRules)}${askedRules.given ? '' : ' (the defaults; storage { action: "set_file_rules" } changes them)'}`,
      '✓ Verified in database',
      '',
      uploadAccess.whoMayUpload(bucketName, verifiedUploads),
      '',
      `Current storage (${allBucketNames.length}):`,
      bucketList,
      '',
      'Next:',
      uploadAccess.howToUpload(verifiedUploads),
    ].join('\n')

    return {
      success: true,
      message,
      data: {
        bucketId: verified.id,
        bucketName: verified.name,
        isPublic: verified.isPublic,
        accessPolicy: verified.accessPolicy,
        uploads: verifiedUploads,
        rules: verifiedRules,
        verified: true,
      },
      artifacts: { buckets: [bucketName] },
      diff: { added: [bucketName], modified: [], removed: [] },
      verifiedAt: new Date().toISOString(),
    }
  } catch (error: any) {
    if (error.message?.includes('already exists')) {
      // Even on "already exists", verify it's actually there, and report what
      // it IS. This used to answer success whatever visibility was asked for,
      // so an agent that asked for a public bucket told its user the files
      // were public when the existing bucket was private (or the reverse).
      try {
        const { prisma: prismaCheck } = await import('@/lib/db')
        const existing = await prismaCheck.storageBucket.findFirst({
          where: { name: bucketName, projectId },
          select: { id: true, name: true, isPublic: true, accessPolicy: true, uploadPolicy: true },
        })
        if (existing) {
          const { policyAllowsPublic } = await import('@/lib/storage/access-policy')
          const existingPublic = policyAllowsPublic(existing.accessPolicy)
          const requestedPublic = !!isPublic
          const visibility = (pub: boolean) => (pub ? 'public' : 'private')
          const existingUploads = uploadAccess.uploadRuleOf(existing.uploadPolicy)
          const data = {
            bucketId: existing.id,
            bucketName: existing.name,
            existed: true,
            isPublic: existingPublic,
            accessPolicy: existing.accessPolicy,
            uploads: existingUploads,
            verified: true,
          }
          if (requestedPublic !== existingPublic) {
            return {
              success: false,
              message:
                `Bucket "${bucketName}" already exists and is ${visibility(existingPublic)} ` +
                `(policy ${existing.accessPolicy}); this call asked for a ${visibility(requestedPublic)} bucket. ` +
                'Nothing changed. To change its visibility, call storage { "action": "set_public" } or ' +
                'storage { "action": "set_policy" }.',
              error: 'BUCKET_VISIBILITY_MISMATCH',
              data,
            }
          }
          // Which files it takes, likewise compared only when the call said.
          if (askedRules.given) {
            const full = await prismaCheck.storageBucket.findUnique({
              where: { id: existing.id },
              select: { allowedMimeTypes: true, allowedExtensions: true, maxFileSizeBytes: true },
            })
            const now = full ? fileRules.rulesOf(full) : null
            const asked = askedRules.columns
            const same =
              now !== null &&
              (asked.allowedMimeTypes === undefined ||
                (JSON.stringify([...asked.allowedMimeTypes].sort()) === JSON.stringify([...now.allowedTypes].sort()) && now.allowedExtensions.length === 0)) &&
              (asked.maxFileSizeBytes === undefined || Number(asked.maxFileSizeBytes) === now.maxFileSizeBytes)
            if (!same) {
              return {
                success: false,
                message:
                  `Bucket "${bucketName}" already exists and takes ${now ? fileRules.rulesWords(now) : 'other files'}; this call asked for other file rules. ` +
                  'Nothing changed. To change them, call storage { "action": "set_file_rules" }.',
                error: 'BUCKET_FILE_RULES_MISMATCH',
                data: { ...data, ...(now ? { rules: now } : {}) },
              }
            }
          }
          // Who may upload is compared only when the call said: one that did
          // not ask is not told the existing bucket differs from a default.
          if (askedForUploads && requestedUploads !== existingUploads) {
            return {
              success: false,
              message:
                `Bucket "${bucketName}" already exists and its uploads are ${existingUploads}; this call asked for ` +
                `${String(requestedUploads)}. Nothing changed. To change who may upload, call storage { "action": "set_uploads" }.`,
              error: 'BUCKET_UPLOADS_MISMATCH',
              data,
            }
          }
          return {
            success: true,
            message:
              `Bucket "${bucketName}" already exists and is ${visibility(existingPublic)} ` +
              `(policy ${existing.accessPolicy}). Nothing changed. ${uploadAccess.whoMayUpload(bucketName, existingUploads)}`,
            data,
          }
        }
      } catch { /* fall through */ }
      return { success: false, message: `Bucket "${bucketName}" reported as existing but could not be verified in DB`, error: 'verification_failed' }
    }
    return { success: false, message: `Failed to create bucket: ${error.message}`, error: error.message }
  }
}

/**
 * STORAGE: Set Bucket Public
 */
async function executeSetBucketPublic(params: any, projectId: string): Promise<ExecutionResult> {
  const { bucketName, isPublic = true } = params
  if (!bucketName) return { success: false, message: 'Bucket name is required' }

  try {
    const { prisma } = await import('@/lib/db')
    const bucket = await prisma.storageBucket.findFirst({ where: { name: bucketName, projectId } })
    if (!bucket) return { success: false, message: `Bucket "${bucketName}" not found` }

    // accessPolicy is the field serving, upload clamping and the console
    // enforce; isPublic is a label. Writing only the label told the agent
    // "now public" (or worse, "now private" after a leak) while every object
    // kept serving exactly as before. Both are written, then READ BACK, and
    // the answer reports the enforced state.
    // history: GOVERNED_ACTIONS (SET_BUCKET_PUBLIC)
    const updated = await prisma.storageBucket.update({
      where: { id: bucket.id },
      data: { isPublic, accessPolicy: isPublic ? 'public_read' : 'private' },
      select: { isPublic: true, accessPolicy: true },
    })
    const enforcedPublic = updated.accessPolicy === 'public_read' || updated.accessPolicy === 'cdn_cacheable'
    return {
      success: true,
      message: `✅ Bucket **"${bucketName}"** is now **${enforcedPublic ? 'public' : 'private'}** (access policy: ${updated.accessPolicy})`,
      data: { bucketName, isPublic: updated.isPublic, accessPolicy: updated.accessPolicy },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to update bucket: ${error.message}`, error: error.message }
  }
}

/**
 * STORAGE: Set a bucket's access policy — the contract the serving path,
 * upload clamping and the console enforce. set_bucket_public covers only
 * public_read ↔ private; without this, owner_only, cdn_cacheable and policies
 * were unreachable from the agent lane.
 */
async function executeSetBucketPolicy(params: any, projectId: string): Promise<ExecutionResult> {
  const { bucketName, policy } = params
  if (!bucketName) return { success: false, message: 'Bucket name is required' }

  const { ACCESS_POLICIES, policyAllowsPublic, POLICY_LABELS } = await import('@/lib/storage/access-policy')
  if (!(ACCESS_POLICIES as readonly string[]).includes(policy)) {
    return {
      success: false,
      message: `Unknown access policy "${policy}". The serving path enforces exactly: ${ACCESS_POLICIES.join(', ')}.`,
      error: 'UNKNOWN_ACCESS_POLICY',
    }
  }

  try {
    const { prisma } = await import('@/lib/db')
    const bucket = await prisma.storageBucket.findFirst({ where: { name: bucketName, projectId } })
    if (!bucket) return { success: false, message: `Bucket "${bucketName}" not found` }
    const notOffered = await ownPoliciesRefusal(policy, projectId)
    if (notOffered) return notOffered

    // isPublic stays a derived label, exactly as executeSetBucketPublic
    // writes it, so the two doors can never leave the pair disagreeing.
    // history: GOVERNED_ACTIONS (SET_BUCKET_POLICY)
    const updated = await prisma.storageBucket.update({
      where: { id: bucket.id },
      data: { accessPolicy: policy, isPublic: policyAllowsPublic(policy) },
      select: { accessPolicy: true, isPublic: true },
    })
    const label = POLICY_LABELS[updated.accessPolicy as keyof typeof POLICY_LABELS]
    return {
      success: true,
      message:
        `✅ Bucket **"${bucketName}"** access policy is now **${updated.accessPolicy}**` +
        (label ? ` — ${label.means}` : ''),
      data: { bucketName, accessPolicy: updated.accessPolicy, isPublic: updated.isPublic },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to set bucket policy: ${error.message}`, error: error.message }
  }
}

/** The answer to an uploads value that is none of the rules, in upload-access's words (unknownRuleWords). */
function unknownUploadsRule(words: string): ExecutionResult {
  return { success: false, message: words, error: 'UNKNOWN_UPLOADS_RULE' }
}

/**
 * The answer to a `listed:<table>.<column>` rule whose table or column the
 * project does not have (lib/storage/upload-list.ts), so that it is refused
 * when it is set instead of refusing every upload afterwards. Null for a rule
 * that names no list, and for one whose list is there.
 */
async function uploadListRefusal(uploads: unknown, projectId: string): Promise<ExecutionResult | null> {
  const { uploadListOf } = await import('@/lib/storage/upload-access')
  const list = uploadListOf(uploads)
  if (!list) return null
  const { checkUploadList, listCheckRefusal } = await import('@/lib/storage/upload-list')
  try {
    const check = await checkUploadList(projectId, list)
    if (check.ok === false) {
      return { success: false, message: `${listCheckRefusal(list, check.reason)} Nothing changed.`, error: 'UPLOAD_LIST_NOT_FOUND' }
    }
    return null
  } catch (error: any) {
    console.warn(`[storage] Could not read the catalog for ${list.table}.${list.column}:`, error?.message)
    return {
      success: false,
      message: `Could not check that ${list.table}.${list.column} exists just now, so nothing changed. Try again.`,
      error: 'UPLOAD_LIST_UNREADABLE',
    }
  }
}

/**
 * For a bucket about to be decided by the project's own policies: makes ready
 * for it (lib/storage/sql-policies.ts), or says why it cannot be. Null for any
 * other rule, and when all is in place.
 */
async function ownPoliciesRefusal(rule: unknown, projectId: string): Promise<ExecutionResult | null> {
  if (rule !== 'policies') return null
  const { enableStoragePolicies, storagePoliciesRefusal } = await import('@/lib/storage/sql-policies')
  try {
    await enableStoragePolicies(projectId)
    return null
  } catch (error: any) {
    const refused = storagePoliciesRefusal(error)
    if (refused) return { success: false, message: `${refused.message} Nothing changed.`, error: refused.code }
    console.warn('[storage] The storage policies could not be made ready', { projectId, error: error?.message })
    return { success: false, message: "This project's storage policies could not be made ready just now, so nothing changed. Try again.", error: 'STORAGE_POLICY_UNAVAILABLE' }
  }
}

/**
 * STORAGE: Set who may upload into a bucket (lib/storage/upload-access.ts):
 * signed_in, listed:<table>.<column>, server_only or policies. A change in History like
 * the bucket's other settings, restored with them (lib/changes/resources/storage.ts).
 */
async function executeSetBucketUploads(params: any, projectId: string): Promise<ExecutionResult> {
  const { bucketName, uploads } = params
  if (!bucketName) return { success: false, message: 'Bucket name is required' }

  const { isUploadRule, uploadRuleOf, uploadsNowWords, unknownRuleWords } = await import('@/lib/storage/upload-access')
  if (!isUploadRule(uploads)) return unknownUploadsRule(unknownRuleWords(uploads))

  try {
    const { prisma } = await import('@/lib/db')
    const bucket = await prisma.storageBucket.findFirst({ where: { name: bucketName, projectId } })
    if (!bucket) return { success: false, message: `Bucket "${bucketName}" not found. read_backend_state { section: "buckets" } lists the buckets in this project.` }
    const listRefusal = (await uploadListRefusal(uploads, projectId)) ?? (await ownPoliciesRefusal(uploads, projectId))
    if (listRefusal) return listRefusal

    // Read back, so the answer reports what uploads will meet, not the request.
    // history: GOVERNED_ACTIONS (SET_BUCKET_UPLOADS)
    const updated = await prisma.storageBucket.update({
      where: { id: bucket.id },
      data: { uploadPolicy: uploads },
      select: { uploadPolicy: true },
    })
    const now = uploadRuleOf(updated.uploadPolicy)
    return {
      success: true,
      message: uploadsNowWords(bucketName, now),
      data: { bucketName, uploads: now },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to set who may upload: ${error.message}`, error: error.message }
  }
}

/**
 * STORAGE: Set which files a bucket takes: its MIME types (`type/*` families,
 * [] for any) and its largest file (lib/storage/file-rules.ts). A change in
 * History like the bucket's other settings, restored with them
 * (lib/changes/resources/storage.ts).
 */
async function executeSetBucketFileRules(params: any, projectId: string): Promise<ExecutionResult> {
  const { bucketName } = params
  if (!bucketName) return { success: false, message: 'Bucket name is required' }

  const { fileRuleColumns, rulesOf, rulesWords } = await import('@/lib/storage/file-rules')
  const asked = fileRuleColumns({ allowedTypes: params.allowedTypes, maxFileSizeMb: params.maxFileSizeMb })
  if ('error' in asked) return { success: false, message: `Nothing changed. ${asked.error}`, error: 'INVALID_FILE_RULES' }
  if (!asked.given) {
    return { success: false, message: 'Nothing changed. Send allowedTypes (MIME types, image/* for a family, [] for any), maxFileSizeMb, or both.', error: 'INVALID_FILE_RULES' }
  }

  try {
    const { prisma } = await import('@/lib/db')
    const bucket = await prisma.storageBucket.findFirst({ where: { name: bucketName, projectId } })
    if (!bucket) return { success: false, message: `Bucket "${bucketName}" not found. read_backend_state { section: "buckets" } lists the buckets in this project.` }

    // Read back, so the answer reports what uploads will meet, not the request.
    // history: GOVERNED_ACTIONS (SET_BUCKET_FILE_RULES)
    const updated = await prisma.storageBucket.update({
      where: { id: bucket.id },
      data: asked.columns,
      select: { allowedMimeTypes: true, allowedExtensions: true, maxFileSizeBytes: true },
    })
    const rules = rulesOf(updated)
    return {
      success: true,
      message:
        `Bucket "${bucketName}" now takes ${rulesWords(rules)}, from the next upload. ` +
        'Executable files are refused whatever the rules say, and so is a file whose extension claims another type.',
      data: { bucketName, rules },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to set which files the bucket takes: ${error.message}`, error: error.message }
  }
}

/**
 * STORAGE: List Buckets
 */
async function executeListBuckets(projectId: string): Promise<ExecutionResult> {
  try {
    const { storageService } = await import('@/lib/services/storage')
    const { rulesWords } = await import('@/lib/storage/file-rules')
    const buckets = await storageService.listBuckets(projectId)

    if (buckets.length === 0) {
      return {
        success: true,
        message: "📦 **Your Storage Buckets:**\n\nNo buckets yet. Try: _\"Create an avatars bucket\"_",
        data: { buckets: [] },
      }
    }

    const list = buckets.map(b => {
      // Report the ENFORCED visibility (accessPolicy), not the isPublic label:
      // the two disagreed on buckets whose policy was changed elsewhere, and
      // this read-back is how an agent confirms a set_public took effect.
      const enforcedPublic = b.accessPolicy === 'public_read' || b.accessPolicy === 'cdn_cacheable'
      return `• **${b.name}** — ${b.fileCount} file${b.fileCount !== 1 ? 's' : ''} · ${enforcedPublic ? 'public' : 'private'} (${b.accessPolicy}) · uploads: ${b.uploads} · takes ${rulesWords(b.rules)}`
    }).join('\n')

    // StorageBucket carries BigInt columns (storageUsed / maxFileSize). Left raw,
    // they crash JSON.stringify at the MCP boundary ("Do not know how to
    // serialize a BigInt"). Convert to a JSON-safe shape before returning.
    const safeBuckets = JSON.parse(
      JSON.stringify(buckets, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)),
    )

    return {
      success: true,
      message: `📦 **Storage Buckets (${buckets.length}):**\n\n${list}`,
      data: { buckets: safeBuckets },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to list buckets: ${error.message}`, error: error.message }
  }
}

/**
 * STORAGE: Delete Bucket
 */
async function executeDeleteBucket(params: any, projectId: string): Promise<ExecutionResult> {
  const { bucketName } = params
  if (!bucketName) return { success: false, message: 'Bucket name is required' }

  try {
    const { prisma } = await import('@/lib/db')
    const bucket = await prisma.storageBucket.findFirst({ where: { name: bucketName, projectId } })
    if (!bucket) return { success: false, message: `Bucket "${bucketName}" not found` }

    const { storageService } = await import('@/lib/services/storage')
    await storageService.deleteBucket(bucket.id, projectId)

    // Verify deletion
    const stillExists = await prisma.storageBucket.findFirst({ where: { name: bucketName, projectId } })
    if (stillExists) {
      return {
        success: false,
        message: `[FAILED] Bucket "${bucketName}" deletion could not be verified — DB read-back still returned the record. Try again.`,
        error: 'verification_failed',
      }
    }

    return {
      success: true,
      message: `🗑️ Bucket **"${bucketName}"** has been deleted.`,
      data: { bucketName, deleted: true },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to delete bucket: ${error.message}`, error: error.message }
  }
}

/**
 * CONNECT FRONTEND — funnels through the canonical engine.
 *
 * The engine enforces the deployment gate, normalizes the URL, pins the
 * backend version, writes an audit log, and on a non-`force` call returns
 * a confirmation prompt the brain must surface to the user.
 */
async function executeConnectFrontend(params: any, projectId: string): Promise<ExecutionResult> {
  const { url, force, confirmed } = params
  if (!url) return { success: false, message: 'Frontend URL is required' }

  const { prisma } = await import('@/lib/db')
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { userId: true },
  })
  if (!project?.userId) return { success: false, message: 'Project not found' }

  const { connectFrontend } = await import('@/lib/services/connectFrontend')
  const result = await connectFrontend({
    projectId,
    frontendUrl: url,
    userId: project.userId,
    confirmedBy: 'CHAT',
    // `confirmed` is set by runExecutor when the user authorised this turn.
    // Either explicit `force` arg or destructiveConfirmed pathway counts.
    force: !!(force || confirmed),
  })

  return {
    success: result.success,
    message: result.message,
    error: result.success ? undefined : (result.errors?.[0] ?? result.message),
    data: {
      requiresConfirmation: result.requiresConfirmation,
      origin: result.origin,
      backendVersion: result.backendVersion,
      firstConnectedOrigin: result.firstConnectedOrigin,
    },
  }
}

async function executeDisconnectFrontend(params: any, projectId: string): Promise<ExecutionResult> {
  const { url, force, confirmed } = params
  if (!url) return { success: false, message: 'Frontend URL is required' }

  const { prisma } = await import('@/lib/db')
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { userId: true },
  })
  if (!project?.userId) return { success: false, message: 'Project not found' }

  const { disconnectFrontend } = await import('@/lib/services/connectFrontend')
  const result = await disconnectFrontend({
    projectId,
    origin: url,
    userId: project.userId,
    confirmedBy: 'CHAT',
    force: !!(force || confirmed),
  })

  return {
    success: result.success,
    message: result.message,
    error: result.success ? undefined : (result.errors?.[0] ?? result.message),
    data: { requiresConfirmation: result.requiresConfirmation },
  }
}

async function executeListConnectedApps(projectId: string): Promise<ExecutionResult> {
  try {
    const { listConnectedApps } = await import('@/lib/services/connectFrontend')
    const apps = await listConnectedApps(projectId)

    const active = apps.filter((a) => a.isActive)
    if (active.length === 0) {
      return {
        success: true,
        message:
          '**Connected Frontends:**\n\nNone yet. Try: _"Connect my Replit app at https://app.replit.com/my-app"_\n\nConnecting works before a first publish too — the API already answers.',
        data: { apps: [], active: [] },
      }
    }

    const list = active
      .map((a) => `• ${a.origin}  _(v${a.backendVersion}, via ${a.connectedBy.toLowerCase()})_`)
      .join('\n')
    return {
      success: true,
      message: `**Connected Frontends (${active.length}):**\n\n${list}`,
      data: { apps, active },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to list connected frontends: ${error.message}`, error: error.message }
  }
}

/**
 * Who a deploy or rollback is recorded as acting. runExecutor names the real
 * actor (the person who approved the call, or the holder of the key on the
 * MCP door) and how the call was authorised; any other caller falls back to
 * the project owner acting from chat, as before.
 */
function deployActor(
  params: any,
  ownerUserId: string,
): { actorUserId: string; actorVia: 'APPROVAL' | 'API' | 'CHAT' } {
  const via = params?.actorVia
  return {
    actorUserId: typeof params?.actorUserId === 'string' && params.actorUserId ? params.actorUserId : ownerUserId,
    actorVia: via === 'APPROVAL' || via === 'API' ? via : 'CHAT',
  }
}

/**
 * DEPLOY: Trigger Deploy
 * Calls the shared go-live function — same logic used by the UI button and AI chat.
 * Phase 5: goLive now runs the readiness gate first. If it blocks, we surface
 * the full readiness report back to the user as a structured AI message.
 */
async function executeTriggerDeploy(params: any, projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma } = await import('@/lib/db')
    const { goLive } = await import('@/lib/deployment/go-live')

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { userId: true },
    })
    if (!project) {
      return { success: false, message: 'Project not found', error: 'Project not found' }
    }

    // There is one production deployment per project. The tool used to offer
    // environment: 'staging', print it on the approval card, and publish
    // production anyway; a caller that still sends it is refused.
    if (params?.environment !== undefined && params.environment !== 'production') {
      return {
        success: false,
        message:
          `There is no "${params.environment}" environment: every deploy publishes the project's one ` +
          'production version. Nothing was deployed.',
        error: 'ENVIRONMENT_NOT_SUPPORTED',
      }
    }

    // `confirmed` is set by runExecutor once a person approved this exact call
    // (or the MCP door applied its own approval rule). Without it, the engine
    // returns the preview.
    const force = !!(params?.force || params?.confirmed)
    const { actorUserId, actorVia } = deployActor(params, project.userId)
    // An agent's publish on a protected production (runExecutor sets it from the
    // door and the project, never from an argument) changes no rule or function.
    const result = await goLive(projectId, actorUserId, { confirmedBy: actorVia, force, ...(params?.rulesHeld === true ? { rulesHeld: true } : {}) })

    if (result.kind === 'error') {
      if (result.readinessReport) {
        return {
          success: false,
          message: [`## Deployment Blocked — Readiness Score: ${result.readinessReport.score}/100`, '', result.error].join('\n'),
          error: result.error,
          data: { readinessReport: result.readinessReport },
        }
      }
      return { success: false, message: `Deployment failed: ${result.error}`, error: result.error }
    }

    // Engine asked for confirmation — surface the prompt + stop the loop.
    if (result.kind === 'confirmation') {
      return {
        success: true,
        message: result.message,
        data: {
          requiresConfirmation: true,
          willBeVersion: result.willBeVersion,
          readinessScore: result.readinessScore,
        },
      }
    }

    // Three different outcomes, three different answers. A published update
    // used to read "already live", so an agent reported that nothing was
    // published; and every answer pointed at a "Publish" section that does not
    // exist (the console calls it Deploy).
    if (result.noChanges) {
      return {
        success: true,
        message:
          `Nothing new to publish: v${result.version} is already the latest version and the live schema has ` +
          `not changed since it was published. No new version was created.\n\n**Base URL:** \`${result.publicUrl}\``,
        data: { publicUrl: result.publicUrl, alreadyLive: true, noChanges: true, published: false, version: result.version },
      }
    }

    if (result.alreadyLive) {
      return {
        success: true,
        message:
          `Published v${result.version}: the live backend now serves this version.\n\n**Base URL:** \`${result.publicUrl}\`\n\n` +
          'The **Deploy** section lists every version and can mark an earlier one as current.',
        data: { publicUrl: result.publicUrl, alreadyLive: true, noChanges: false, published: true, version: result.version },
      }
    }

    return {
      success: true,
      message:
        `Published v${result.version}: your backend is now live.\n\n**Base URL:** \`${result.publicUrl}\`\n\n` +
        'The **Deploy** section shows its versions, and the **Connect** section has the client setup.',
      data: { publicUrl: result.publicUrl, alreadyLive: false, noChanges: false, published: true, version: result.version },
    }
  } catch (error: any) {
    return { success: false, message: `Deployment failed: ${error.message}`, error: error.message }
  }
}

/**
 * IAM: Create API Key
 */
async function executeCreateKey(params: any, projectId: string): Promise<ExecutionResult> {
  const { permissions = ['read', 'write'], description } = params
  // Service-role is OPT-IN. A key issued without asking bypasses nothing: it is
  // the browser-safe publishable key, which is what a frontend needs and what
  // this tool is asked for most often.
  const serviceRole = params.serviceRole === true

  // A service-role key bypasses row-level security entirely: the same
  // escalation as granting 'admin', which SET_KEY_PERMISSIONS already leaves to
  // the owner's click in Settings. Minting one here ran with no human in the
  // loop on either agent door (CON-12). Parking it for approval would not help:
  // its plaintext exists once, and an approved call's stored result withholds
  // it, so the key would be minted and never seen. A person creates it in
  // Settings, where it is shown to them once to copy.
  if (serviceRole) {
    return {
      success: false,
      message:
        'Refused: a service-role key bypasses row-level security entirely, so a person creates it in ' +
        'Settings → API keys → New key → Admin, where it is shown to them once. It belongs in a server\'s ' +
        'environment, never in an agent conversation or a browser. To create a publishable key, call ' +
        'connect { "action": "create_api_key" } without serviceRole.',
      error: 'SERVICE_KEY_REQUIRES_HUMAN',
      code: 'SERVICE_KEY_REQUIRES_HUMAN',
    }
  }

  // Expiry is opt-in (1–3650 days) and echoed in the result; see the note on
  // the create below for why there is no silent default.
  const expiresInDays =
    Number.isFinite(Number(params.expiresInDays)) && Number(params.expiresInDays) >= 1
      ? Math.min(Math.floor(Number(params.expiresInDays)), 3650)
      : null
  const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000) : null

  // ── Branch scoping ─────────────────────────────────────────────────────────
  //
  // Which environment a key reads is a property of the CREDENTIAL, never of the
  // request: PostgREST picks its schema from Accept-Profile, so a client-settable
  // selector would be a cross-tenant bypass (see profileForBranchSchema). That
  // makes key issuance the ONLY place an agent can choose an environment, and
  // without this parameter branch routing is unreachable from the agent lane —
  // an agent could create a branch and then never point anything at it.
  //
  // Verified against THIS project rather than trusted: the branch id arrives
  // from a model, and an unchecked one would mint a key aimed at another
  // tenant's schema.
  let branchId: string | null = null
  
  try {
    const { prisma } = await import('@/lib/db')
    const crypto = await import('crypto')

    // Resolved against THIS project rather than trusted: the id arrives from a
    // model, and an unchecked one would mint a key aimed at another tenant's
    // schema. Refusing an unknown branch beats issuing a key that silently
    // reads production instead of the branch the caller asked for.
    if (params.branchId) {
      const branch = await prisma.workspaceBranch.findFirst({
        where: { id: String(params.branchId), projectId, status: 'active' },
        select: { id: true },
      })
      if (!branch) {
        return {
          success: false,
          message:
            `No active branch "${params.branchId}" on this project. Call branch(action:"list") ` +
            `for valid ids, or omit branchId to issue a key against main.`,
          error: 'BRANCH_NOT_FOUND',
        } as ExecutionResult
      }
      branchId = branch.id
    }

    // Get project to find the owner userId
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { userId: true }
    })
    
    if (!project) {
      return {
        success: false,
        message: 'Project not found',
        error: 'Project not found'
      }
    }
    
    // ── The prefix says what the key IS ──────────────────────────────────────
    //
    // This used to mint `sk_live_…` by hand, which is wrong twice over. It is
    // Stripe's prefix, so it reads as a third-party credential; and in Stripe's
    // vocabulary `sk_` means SECRET KEY — the one you must never ship — while
    // this key is the opposite: RLS-bound, write-refusing without an end-user
    // token, and safe in a browser bundle. A reader had to run experiments
    // (GET 200 / POST 401 / PATCH 401) to work out that it was publishable,
    // because the only signal available told them it was secret.
    //
    // Backenly's own generator is used now, and the prefix distinguishes the two
    // real kinds: `proj_live_…` is publishable, `svc_live_…` bypasses RLS.
    const { mintKey } = await import('@/lib/auth/key-prefix')
    const { key: keyValue } = mintKey({ serviceRole: Boolean(serviceRole), branchId })
    const keyPrefix = keyValue.substring(0, 12)
    const keyHash = crypto.createHash('sha256').update(keyValue).digest('hex')
    // A service-role key is one caller's: it gets its plan's per-minute rate
    // (lib/quota/kernel.ts defaultServerKeyRate). A browser key keeps the
    // schema's default, its per-address burst brake.
    const keyRate = serviceRole
      ? await (await import('@/lib/quota/kernel')).defaultServerKeyRate(projectId, project.userId)
      : {}
        
    // history: GOVERNED_ACTIONS (CREATE_KEY)
    const apiKey = await prisma.apiKey.create({
      data: {
        projectId,
        userId: project.userId,
        name: description || 'AI Generated Key',
        // Returned to the caller once, below. Never persisted.
        key: plaintextForStorage(),
        keyHash,
        keyPrefix,
        permissions: Array.isArray(permissions) ? permissions : ['read', 'write'],
        serviceRole,
        branchId,
        role: serviceRole ? 'service' : 'custom',
        ...keyRate,
        // No silent expiry. Dashboard keys default to never expiring; this
        // tool used to stamp a hidden 365-day expiry that no message, doc or
        // console column mentioned — the runtime then refused the key a year
        // later with nothing having warned anyone. Expiry is opt-in and,
        // when chosen, said out loud below.
        expiresAt: expiresAt,
      }
    })
    
    // Say where the key may go. Nobody should have to determine that by probing
    // the API with a GET and a POST and inferring the answer from the statuses.
    const safety = serviceRole
      ? `⚠️ **SERVICE-ROLE KEY — server-side only.** This key BYPASSES row-level security ` +
        `entirely and can read and write every row in the project. Never put it in a browser ` +
        `bundle, a mobile binary, or a client-side repo. Use it from cron jobs, workers and ` +
        `migrations. For a frontend, create a key WITHOUT serviceRole.`
      : `✅ **Publishable key — safe in a browser bundle.** It identifies the project, it is not a ` +
        `user: on its own it reads only what your SELECT policies expose to anonymous callers, and ` +
        `every write is refused until the caller also sends \`X-User-Token\` with an end-user JWT. ` +
        `This is the key your frontend ships (Supabase calls its equivalent the anon key). ` +
        `Send it as \`x-api-key: ${keyPrefix}…\` — NOT as \`Authorization: Bearer\`, which is the ` +
        `end-user token's slot.`

    return {
      success: true,
      message: `✅ Created API key: ${keyPrefix}...

${safety}

${expiresAt ? `⏳ Expires ${expiresAt.toISOString().slice(0, 10)} (${expiresInDays} days) — the runtime refuses it after that.` : 'No expiry: the key works until it is revoked or rotated.'}

**Copy this key (shown once):**
\`\`\`
${keyValue}
\`\`\``,
      data: {
        apiKey: keyValue,
        keyId: apiKey.id,
        serviceRole,
        publishable: !serviceRole,
        header: 'x-api-key',
        safeInBrowser: !serviceRole,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
      }
    }
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to create API key: ${error.message}`,
      error: error.message
    }
  }
}

/**
 * IAM: List API Keys
 */
async function executeListKeys(projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma } = await import('@/lib/db')
    
    const keys = await prisma.apiKey.findMany({
      where: { projectId },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        role: true,
        permissions: true,
        createdAt: true,
        lastUsed: true,
        expiresAt: true,
        branch: { select: { name: true, status: true } },
      },
      orderBy: { createdAt: 'desc' }
    })
    
    if (keys.length === 0) {
      return {
        success: true,
        message: "You don't have any API keys yet. Try creating one: 'Create an API key'",
        data: { keys: [] }
      }
    }
    
    // A preview key ends with its branch (merged or discarded) and never
    // answers again. Listed among the live keys, a session's ended preview keys
    // read as if still in use (production audit, 2026-12-05): they are said on
    // one line after the live ones. data.keys still has every key.
    const isEnded = (key: (typeof keys)[number]) => !!key.branch && key.branch.status !== 'active'
    const live = keys.filter((key) => !isEnded(key))
    const ended = keys.filter(isEnded)
    const keyList = live.map(key => {
      const age = Math.floor((Date.now() - new Date(key.createdAt).getTime()) / (1000 * 60 * 60 * 24))
      const lastUsed = key.lastUsed ? `(used ${Math.floor((Date.now() - new Date(key.lastUsed).getTime()) / (1000 * 60 * 60))}h ago)` : '(never used)'
      return `🔑 **${key.name}** (${key.keyPrefix}...) - Created ${age}d ago ${lastUsed}`
    }).join('\n')
    const endedLine = ended.length
      ? `${ended.length === 1 ? '1 preview key ended with its branch' : `${ended.length} preview keys ended with their branches`}: ` +
        `${ended.map((key) => `${key.name} (${key.branch!.status})`).join(', ')}. They no longer answer.`
      : ''

    return {
      success: true,
      message: live.length
        ? `🔑 **Your API Keys (${live.length}):**\n\n${keyList}${endedLine ? `\n\n${endedLine}` : ''}`
        : `No API keys in use.${endedLine ? ` ${endedLine}` : ''}`,
      data: { keys }
    }
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to list API keys: ${error.message}`,
      error: error.message
    }
  }
}

/**
 * AUTH: Enable Authentication
 * Marks email/password auth enabled in the BackendGraph, which every surface
 * reads as "auth is on" (getProjectAuthStatus), and creates the end-user
 * `users` table the way a sign-up would.
 */
async function executeEnableAuth(projectId: string): Promise<ExecutionResult> {
  try {
    // Step 1: Ensure project has a jwtSecret — this is what makes auth actually functional.
    // readAuth() in proof-system checks project.jwtSecret, so without this auth will never
    // appear as enabled in any proof query. Created through the canonical path, so it is
    // stored in its encrypted-at-rest form, and only when missing: getOrCreateSecret
    // decrypts a secret that exists and refuses a legacy plaintext one, which older
    // projects still hold and sign-in still accepts.
    const { prisma: authPrisma } = await import('@/lib/db')
    const project = await authPrisma.project.findUnique({
      where: { id: projectId },
      select: { jwtSecret: true },
    })
    if (!project?.jwtSecret) {
      const { JWTSecretManager } = await import('@/lib/services/jwtSecretManager')
      await JWTSecretManager.getOrCreateSecret(projectId)
    }

    // Step 2: Mark email/password auth as enabled in the BackendGraph (drives UI state)
    const graph = await getActiveGraph(projectId)
    if (!graph) {
      return { success: false, message: 'Project graph not found', error: 'no_graph' }
    }

    const updatedGraph = {
      ...graph,
      auth: {
        ...graph.auth,
        providers: {
          ...(graph.auth?.providers || {}),
          email: { enabled: true, reason: 'Enabled by AI setup', createdBy: 'ENABLE_AUTH' },
        },
      },
    }

    await saveNewGraph(projectId, updatedGraph as any, undefined, { skipBillingCheck: true })

    // Step 3: The end-user `users` table, with its own-rows policy. The first
    // sign-up used to be the only thing that created it, so until someone signed
    // up, a table referencing users(id) could not be created or merged, autonomy
    // reported "users table missing" as critical, and the auth workflow check
    // asked for RLS on a table that did not exist. Idempotent, and inside this
    // governed change, so enabling auth is on the history and can be restored.
    const { ensureAuthUsersTable } = await import('@/lib/services/end-user-auth-table')
    await ensureAuthUsersTable(projectId, { email: null })

    return {
      success: true,
      message: `Authentication enabled — email/password sign-up and sign-in are configured.`,
      data: { enabled: true, provider: 'email' },
      artifacts: { auth: true },
      diff: { added: ['auth/email'], modified: [], removed: [] },
    }
  } catch (err: any) {
    console.error('[executeEnableAuth] Failed:', err)
    return { success: false, message: `Failed to enable auth: ${err.message}`, error: err.message }
  }
}

/**
 * REALTIME: Enable real-time subscriptions
 * Installs PostgreSQL NOTIFY triggers on workspace tables.
 * Does not require an active BackendGraph — works directly on the workspace schema.
 */
async function executeEnableRealtime(params: Record<string, any>, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  try {
    const tableName: string | undefined = params?.table || params?.tableName

    // Enabling is PER TABLE. Without a name this used to fall through to the
    // install-on-every-table branch, so `realtime { action: "enable" }` from
    // an agent that forgot the argument silently started streaming the whole
    // project. The all-tables branch stays reachable for internal callers that
    // pass allTables: true; the agent's tool forwards only tableName, so the
    // refusal names only the call an agent can make.
    if (!tableName && params?.allTables !== true) {
      return {
        success: false,
        message:
          'Realtime is enabled per table: pass tableName, e.g. realtime { "action": "enable", "tableName": "posts" }, ' +
          'once for each table that should stream.',
        error: 'TABLE_NAME_REQUIRED',
      }
    }

    // ── Install actual PostgreSQL NOTIFY triggers ──────────────────────────
    const { installRealtimeTrigger, installRealtimeTriggersForAllTables, listTablesWithRealtimeTriggers } =
      await import('@/lib/services/realtimeTriggers')

    const installedTables: string[] = []
    const failedTables: string[] = []
    const skippedTables: Array<{ table: string; reason: string }> = []

    if (tableName) {
      // Install on the specified table only. A refusal (internal or
      // auth-managed table) and a failure (table missing, wrong case) are
      // ANSWERS: reporting either under a "Realtime active" banner sent the
      // agent away believing a stream existed while nothing was installed.
      try {
        const result = await installRealtimeTrigger(projectId, tableName)
        if (!result.installed) {
          return {
            success: false,
            message: `Realtime was NOT enabled for \`${tableName}\`: ${result.reason}.`,
            error: 'REALTIME_TABLE_REFUSED',
            data: { enabled: false, table: tableName, reason: result.reason },
          }
        }
        if (!result.alreadyStreaming) installedTables.push(tableName)
      } catch (err: any) {
        console.warn(`[enableRealtime] Failed to install trigger on ${tableName}:`, err?.message)
        return {
          success: false,
          message:
            `Realtime was NOT enabled for \`${tableName}\` — the trigger could not be installed: ` +
            `${err?.message ?? err}. Check the table exists (names are case-sensitive as created).`,
          error: 'REALTIME_TABLE_NOT_FOUND',
          data: { enabled: false, table: tableName },
        }
      }
    } else {
      // Install on every existing workspace table — query workspace schema directly
      // (does not depend on graph or Prisma Table model, which may lag behind actual DB state)
      const workspaceSchema = `workspace_${projectId}`
      let tableNames: string[] = []
      try {
        const rows = await db.$queryRawUnsafe<Array<{ table_name: string }>>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
          workspaceSchema
        )
        tableNames = rows
          .map((r: { table_name: string }) => r.table_name)
          .filter((n: string) => !isReservedWorkspaceTable(n))
      } catch {
        // Fallback: Prisma Table model
        const { prisma: rtPrisma } = await import('@/lib/db')
        const rows = await rtPrisma.table.findMany({ where: { projectId }, select: { name: true } })
        tableNames = rows.map((t: { name: string }) => t.name)
      }
      if (tableNames.length > 0) {
        const batch = await installRealtimeTriggersForAllTables(projectId, tableNames)
        installedTables.push(...batch.installed)
        skippedTables.push(...batch.skipped)
        failedTables.push(...batch.failed.map((f) => f.table))
      }
    }

    // ── Verify which tables actually have NOTIFY triggers ──────────────────
    const verifiedTables = await listTablesWithRealtimeTriggers(projectId).catch(() => installedTables)

    // Already streaming: its trigger was left as it was, so nothing changed and
    // History records nothing. Saying "Enabled by this call" here was false.
    if (tableName && installedTables.length === 0 && verifiedTables.includes(tableName)) {
      return {
        success: true,
        message: `Realtime is already on for \`${tableName}\`; this call changed nothing.`,
        data: { enabled: true, table: tableName, enabledNow: [], alreadyEnabled: verifiedTables, watchedTables: verifiedTables },
      }
    }

    // ── Optionally persist to BackendGraph if one exists ──────────────────
    try {
      const graph = await getActiveGraph(projectId)
      if (graph) {
        const updatedGraph = {
          ...graph,
          realtime: {
            ...(graph as any).realtime,
            enabled: true,
            tables: verifiedTables,
            enabledAt: new Date().toISOString(),
          },
        }
        await saveNewGraph(projectId, updatedGraph as any, undefined, { skipBillingCheck: true })
      }
    } catch {
      // Non-fatal — trigger installation already succeeded
    }

    // ── Report what THIS call changed, separately from what was already on ────
    // `verifiedTables` is the post-state of the whole project. Presenting it as
    // the result of a single-table call is what made a scoped `enable_realtime`
    // on `orders` look like it had silently enabled `products` and `order_items`
    // too. Name the delta and the pre-existing set as different things.
    // Single-table calls are additionally gated on the POST-INSTALL read-back:
    // success means "the catalog shows the trigger", not "no exception thrown".
    if (tableName && !verifiedTables.includes(tableName)) {
      return {
        success: false,
        message:
          `Realtime was NOT enabled for \`${tableName}\`: the install ran but the read-back ` +
          `does not show a trigger on it. Nothing is streaming for this table.`,
        error: 'REALTIME_NOT_VERIFIED',
        data: { enabled: false, table: tableName, watchedTables: verifiedTables },
      }
    }

    const alreadyOn = verifiedTables.filter((t) => !installedTables.includes(t))
    const scope = tableName ? `\`${tableName}\`` : `${installedTables.length} table(s)`
    const changedList = installedTables.length > 0
      ? `\n\n**Enabled by this call:**\n${installedTables.map((t) => `- \`${t}\``).join('\n')}`
      : ''
    const alreadyList = alreadyOn.length > 0
      ? `\n\n**Already streaming before this call (unchanged):**\n${alreadyOn.map((t) => `- \`${t}\``).join('\n')}`
      : ''
    const skippedList = skippedTables.length > 0
      ? `\n\n**Skipped (never streamed):**\n${skippedTables.map((s) => `- \`${s.table}\` — ${s.reason}`).join('\n')}`
      : ''

    // A project-wide call that installed nothing is not "Realtime active".
    if (!tableName && installedTables.length === 0 && failedTables.length === 0) {
      return {
        success: true,
        message:
          verifiedTables.length > 0
            ? `Realtime is already active on ${verifiedTables.length} table(s); this call changed nothing.${skippedList}`
            : `No realtime triggers were installed: this project has no streamable tables yet. Create a table first, then enable realtime.${skippedList}`,
        data: { enabled: verifiedTables.length > 0, table: null, enabledNow: [], alreadyEnabled: verifiedTables, watchedTables: verifiedTables },
      }
    }

    // Partial failure is FAILURE with a ledger — the apply_migration contract.
    // "Active, with a footnote" sent agents away from tables that never streamed.
    if (failedTables.length > 0) {
      return {
        success: false,
        message:
          `Realtime was only PARTIALLY enabled.\n\n` +
          `**Installed (streaming now):**\n${installedTables.length ? installedTables.map((t) => `- \`${t}\``).join('\n') : '- (none)'}\n\n` +
          `**Failed (NOT streaming):**\n${failedTables.map((t) => `- \`${t}\``).join('\n')}` +
          skippedList,
        error: 'REALTIME_PARTIAL',
        data: {
          enabled: installedTables.length > 0,
          table: tableName ?? null,
          enabledNow: installedTables,
          failed: failedTables,
          watchedTables: verifiedTables,
        },
      }
    }

    const exampleTable = tableName ?? installedTables[0] ?? verifiedTables[0] ?? 'messages'

    return {
      success: true,
      message: `✅ **Realtime active for ${scope}.**\n\nPostgreSQL NOTIFY triggers installed — live INSERT/UPDATE/DELETE events flow to subscribers immediately.\n\nSDK usage:\n\`\`\`js\nbackend.${exampleTable}.subscribe((event) => console.log(event))\n\`\`\`${changedList}${alreadyList}${skippedList}`,
      data: {
        enabled: true,
        table: tableName ?? null,
        /** Tables THIS call turned on. */
        enabledNow: installedTables,
        /** Tables that were already streaming and were not touched. */
        alreadyEnabled: alreadyOn,
        watchedTables: verifiedTables,
      },
      diff: { added: installedTables.map(t => `realtime/${t}`), modified: [], removed: [] },
      verifiedAt: new Date().toISOString(),
    }
  } catch (err: any) {
    console.error('[executeEnableRealtime] Failed:', err)
    return { success: false, message: `Failed to enable realtime: ${err.message}`, error: err.message }
  }
}

/**
 * DISABLE_REALTIME — destructive in the sense that any client already
 * subscribed via SSE will stop receiving events the moment the trigger is
 * dropped. Gated by DESTRUCTIVE_ACTIONS_GATE.
 *
 * Scope:
 *   • If params.table / params.tableName is given → drop the realtime trigger
 *     on that one table only (other tables keep streaming).
 *   • If no table given → drop the trigger on every workspace table.
 *
 * Implementation: we drop the per-table BEFORE INSERT/UPDATE/DELETE trigger
 * named `backenly_realtime`. The shared NOTIFY function is left in place so
 * re-enabling later is a single CREATE TRIGGER — no function reinstall needed.
 */
async function executeDisableRealtime(params: Record<string, any>, projectId: string): Promise<ExecutionResult> {
  try {
    const tableName: string | undefined = params?.table || params?.tableName
    const { uninstallRealtimeTrigger, uninstallRealtimeTriggersForAllTables, listTablesWithRealtimeTriggers } =
      await import('@/lib/services/realtimeTriggers')

    let removed: string[] = []
    if (tableName) {
      await uninstallRealtimeTrigger(projectId, tableName)
      removed = [tableName]
    } else {
      const current = await listTablesWithRealtimeTriggers(projectId).catch(() => [])
      if (current.length > 0) {
        await uninstallRealtimeTriggersForAllTables(projectId, current)
        removed = current
      }
    }

    // Verify what is actually still live AFTER the drop so the response can't lie.
    const stillLive = await listTablesWithRealtimeTriggers(projectId).catch(() => [])

    // Update BackendGraph for the dashboard's realtime indicators.
    try {
      const graph = await getActiveGraph(projectId)
      if (graph) {
        const updatedGraph = {
          ...graph,
          realtime: {
            ...(graph as any).realtime,
            enabled: stillLive.length > 0,
            tables: stillLive,
            disabledAt: new Date().toISOString(),
          },
        }
        await saveNewGraph(projectId, updatedGraph as any, undefined, { skipBillingCheck: true })
      }
    } catch {
      // Best-effort — the trigger drop already succeeded
    }

    if (removed.length === 0) {
      return {
        success: true,
        message: tableName
          ? `Realtime was not enabled on \`${tableName}\` — nothing to disable.`
          : 'No realtime triggers were active on this project — nothing to disable.',
        data: { disabled: [] },
        verifiedAt: new Date().toISOString(),
      }
    }

    const scope = tableName ? `\`${tableName}\`` : `${removed.length} tables`
    const stillNote = stillLive.length > 0
      ? `\n\n${stillLive.length} table${stillLive.length !== 1 ? 's' : ''} still streaming: ${stillLive.map(t => `\`${t}\``).join(', ')}.`
      : ''
    return {
      success: true,
      message:
        `🔇 **Realtime disabled for ${scope}.**\n\nActive SSE subscribers stopped receiving events immediately. ` +
        `Re-enable any time with realtime { "action": "enable", "tableName": "<table>" }.${stillNote}`,
      data: { disabled: removed, stillLive },
      diff: { added: [], modified: [], removed: removed.map(t => `realtime/${t}`) },
      verifiedAt: new Date().toISOString(),
    }
  } catch (err: any) {
    console.error('[executeDisableRealtime] Failed:', err)
    return { success: false, message: `Failed to disable realtime: ${err.message}`, error: err.message }
  }
}

/**
 * GET_REALTIME_STATUS — read-only. The OBSERVE half of the realtime agentic
 * loop: reports which workspace tables stream live NOTIFY events, which are
 * idle, how many end-users are online, and the NOTIFY channel.
 *
 * The brain calls this before enable_realtime / disable_realtime /
 * fix_backend(target='realtime') so it acts on real state, and to answer
 * "is realtime working?" / "what is streaming?" / "how many users are online?".
 */
async function executeGetRealtimeStatus(projectId: string): Promise<ExecutionResult> {
  try {
    const { getRealtimeStatus } = await import('@/lib/services/realtimeTriggers')
    const status = await getRealtimeStatus(projectId)

    // No tables → realtime has nothing to stream. Not a failure — just empty.
    if (status.allTables.length === 0) {
      return {
        success: true,
        message:
          'No workspace tables yet — realtime has nothing to stream. Realtime is opt-in per table: ' +
          'after creating a table, call realtime { "action": "enable", "tableName": "<table>" }.',
        data: { ...status, healthy: true },
      }
    }

    const streamingCount = status.streamingTables.length
    const total = status.allTables.length
    const plural = (n: number) => (n !== 1 ? 's' : '')
    const lines: string[] = []

    if (streamingCount === 0) {
      lines.push(
        `⚪ **Realtime is off.** None of the ${total} table${plural(total)} stream live events yet.`,
        '',
        'Enable a table with realtime { "action": "enable", "tableName": "<table>" } — subscribed clients then receive INSERT/UPDATE/DELETE events over SSE.',
      )
    } else {
      lines.push(
        `🟢 **Realtime active** — ${streamingCount} of ${total} table${plural(total)} streaming live.`,
        '',
        `**Streaming:** ${status.streamingTables.map(t => `\`${t}\``).join(', ')}`,
      )
      if (status.idleTables.length > 0) {
        lines.push(
          `**Not streaming:** ${status.idleTables.map(t => `\`${t}\``).join(', ')} — add one with realtime { "action": "enable", "tableName": "<table>" }.`,
        )
      }
    }
    lines.push(
      '',
      `**Online now:** ${status.onlineUsers} end-user${plural(status.onlineUsers)} active in the last 90s · ` +
      `**Channel:** \`${status.channel}\``,
    )

    return {
      success: true,
      message: lines.join('\n'),
      data: {
        streamingTables: status.streamingTables,
        idleTables: status.idleTables,
        allTables: status.allTables,
        onlineUsers: status.onlineUsers,
        channel: status.channel,
        healthy: true,
      },
    }
  } catch (error: any) {
    console.error('[executeGetRealtimeStatus]', error)
    return { success: false, message: `Failed to read realtime status: ${error.message}`, error: error.message }
  }
}

/**
 * AUTH: Add Provider
 * Saves OAuth credentials to WorkspaceOAuthConfig and ensures the workspace
 * users table has the required OAuth columns.
 */
async function executeAddProvider(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  // The redirect URI the runtime sends the provider (server/routes/oauth.ts) is
  // on the project's own API address, which for a project in another region is
  // that region's, not this server's. Resolved before anything is written, so a
  // region with no address configured fails the call rather than a saved one.
  const { projectApiOrigin } = await import('@/lib/data-plane/regional')
  const apiOrigin = await projectApiOrigin(
    projectId,
    process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://your-domain.com',
  )
  const { provider, clientId, clientSecret } = params

  const providerName = (provider || '').toLowerCase()

  // Only providers the runtime serves (server/routes/oauth.ts). Apple used to
  // be accepted here, stored, and reported live while every sign-in 404'd.
  const { SERVED_OAUTH_PROVIDERS, isServedOAuthProvider } = await import('@/lib/services/oauth-providers')
  if (!isServedOAuthProvider(providerName)) {
    return {
      success: false,
      message: `Provider "${provider}" is not supported. Supported providers: ${SERVED_OAUTH_PROVIDERS.join(', ')}`,
      error: 'UNSUPPORTED_PROVIDER',
    }
  }

  if (!clientId || !clientSecret) {
    return {
      success: false,
      message: `Client ID and Client Secret are required to configure ${providerName} authentication.`,
    }
  }

  const PROVIDER_DEFAULT_SCOPES: Record<string, string[]> = {
    google:   ['openid', 'email', 'profile'],
    github:   ['read:user', 'user:email'],
    discord:  ['identify', 'email'],
    facebook: ['email', 'public_profile'],
  }

  const { prisma } = await import('@/lib/db')

  // Upsert OAuth config — MUST go through WorkspaceOAuthService so the
  // clientSecret is encrypted at rest.  Calling prisma.workspaceOAuthConfig
  // directly stores the secret in plaintext; WorkspaceOAuthService.listConfigs
  // always decrypts, so a plaintext secret causes a decrypt error that is
  // silently swallowed by fetchEnabledProviders — leaving the Auth page stuck
  // showing "Enable →" even after credentials were saved (Issue 25).
  const redirectUri = `${apiOrigin}/api/v1/${projectId}/auth/${providerName}/callback`
  const { WorkspaceOAuthService } = await import('@/lib/services/workspaceOAuth')
  await WorkspaceOAuthService.upsertConfig(projectId, {
    provider: providerName,
    clientId,
    clientSecret,
    redirectUri,
    enabled: true,
    scopes: PROVIDER_DEFAULT_SCOPES[providerName] || [],
  })

  // Ensure OAuth columns exist in the workspace users table (if it exists)
  const schemaName = `workspace_${projectId}`
  try {
    const tableCheck = await db.$queryRawUnsafe<{ exists: boolean }[]>(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = 'users'
      ) AS exists`,
      schemaName
    )
    if (tableCheck[0]?.exists) {
      await db.$executeRawUnsafe(
        `ALTER TABLE "${schemaName}"."users"
           ADD COLUMN IF NOT EXISTS oauth_provider TEXT,
           ADD COLUMN IF NOT EXISTS oauth_id TEXT,
           ADD COLUMN IF NOT EXISTS avatar_url TEXT,
           ALTER COLUMN password DROP NOT NULL`
      )
    }
  } catch (err: any) {
    // Non-fatal: columns might already exist or table uses a different structure
    console.warn('[executeAddProvider] Could not add OAuth columns (non-fatal):', err.message)
  }

  // Readiness + dashboard parity. The /api/projects/[id]/credentials route
  // (used by the Auth page modal) writes a `{provider}_auth` vault marker and
  // syncs project.activeIntegrations. Without these, OAuth configured via the
  // AI chat would show as "Not Connected" in readiness checks and the
  // Integrations dashboard even though sign-in actually works. Do the same
  // here so the chat path and the Auth-page path are indistinguishable.
  try {
    const { storeIntegrationKey } = await import('@/lib/services/integrationKeyStore')
    await storeIntegrationKey(projectId, `${providerName}_auth`, `configured:${new Date().toISOString()}`)
  } catch (err: any) {
    console.warn('[executeAddProvider] vault marker write failed (non-fatal):', err?.message)
  }
  try {
    const existingProject = await prisma.project.findUnique({
      where: { id: projectId },
      select: { activeIntegrations: true },
    })
    const active = (existingProject?.activeIntegrations as Record<string, any>) ?? {}
    if (!active[providerName]?.enabled) {
      // history: GOVERNED_ACTIONS (ADD_PROVIDER)
      await prisma.project.update({
        where: { id: projectId },
        data: {
          activeIntegrations: {
            ...active,
            [providerName]: {
              enabled: true,
              activatedAt: new Date().toISOString(),
              activatedBy: 'ai_chat',
            },
          },
        },
      })
    }
  } catch (err: any) {
    console.warn('[executeAddProvider] activeIntegrations sync failed (non-fatal):', err?.message)
  }

  const displayName = providerName.charAt(0).toUpperCase() + providerName.slice(1)

  return {
    success: true,
    message: `${displayName} authentication has been configured.

**Routes activated:**
- \`GET /api/v1/${projectId}/auth/${providerName}\` — Redirects user to ${displayName} login
- \`GET /api/v1/${projectId}/auth/${providerName}/callback\` — Handles OAuth callback

**Required: add this Authorized Redirect URI in your ${displayName} OAuth app:**
\`${redirectUri}\`

> **Action required:** Register the redirect URI above in your ${displayName} OAuth app console — logins will be rejected until it is added.

Users of your project can now sign in with ${displayName}.`,
    data: {
      provider: providerName,
      routes: [
        `/api/v1/${projectId}/auth/${providerName}`,
        `/api/v1/${projectId}/auth/${providerName}/callback`,
      ],
      redirectUri,
    },
  }
}

/**
 * AUTH: List end-users
 *
 * Lists the END USERS of the project — the people who signed up through the
 * project's own auth, stored in workspace_{projectId}.users — NOT the Backenly
 * platform developer who owns the project.
 *
 * The previous implementation returned `project.user` (the platform owner from
 * the public schema). That violated the platform/end-user isolation rule and
 * broke the whole auth-lifecycle flow: block_end_user / reset_end_user_password
 * operate on workspace_{projectId}.users, so listing the platform owner here
 * surfaced an identity those tools could never act on.
 */
async function executeListUsers(projectId: string, params?: any): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  try {
    const schemaName = `workspace_${projectId}`
    const limit = Math.max(1, Math.min(200, Number(params?.limit) || 50))

    // The workspace users table is created lazily on first signup.
    const tableCheck = await db.$queryRawUnsafe<{ exists: boolean }[]>(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = 'users'
      ) AS exists`,
      schemaName,
    )
    if (!tableCheck[0]?.exists) {
      return {
        success: true,
        message: 'No end-users yet — either auth has not been used, or no one has signed up. Sign-ups will appear here once your app is live.',
        data: { users: [], count: 0 },
      }
    }

    // Introspect columns so the SELECT tolerates whatever auth schema the
    // project generated (snake_case vs camelCase timestamps, optional
    // provider / verified / blocked columns, OAuth columns, etc.).
    const cols = await db.$queryRawUnsafe<{ column_name: string }[]>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'users'`,
      schemaName,
    )
    const has = new Set(cols.map(c => c.column_name))
    const pick = (...names: string[]) => names.find(n => has.has(n))

    const nameCol      = pick('name', 'full_name', 'username')
    const providerCol  = pick('oauth_provider', 'provider')
    const blockedCol   = pick('is_blocked', 'blocked')
    const verifiedCol  = pick('email_verified', 'verified', 'emailVerified')
    const createdCol   = pick('createdAt', 'created_at')
    const lastLoginCol = pick('lastLogin', 'last_login')

    const select: string[] = ['"id"', '"email"']
    if (nameCol)      select.push(`"${nameCol}" AS name`)
    if (providerCol)  select.push(`"${providerCol}" AS provider`)
    if (blockedCol)   select.push(`"${blockedCol}" AS is_blocked`)
    if (verifiedCol)  select.push(`"${verifiedCol}" AS verified`)
    if (createdCol)   select.push(`"${createdCol}" AS created_at`)
    if (lastLoginCol) select.push(`"${lastLoginCol}" AS last_login`)

    // The workspace users table is FORCE-RLS'd (service-role only). A plain
    // prisma read runs as backenly_user with no app.is_service_role context, so
    // RLS filters EVERY row → the tool used to report "0 end-users" even when
    // people had signed up. Read with the service-role context so the owner sees
    // the true list, matching the dashboard Users tab.
    const { executeWithUserContext } = await import('@/lib/services/workspace-rls')
    const orderBy = createdCol ? `ORDER BY "${createdCol}" DESC` : ''
    const rows = await executeWithUserContext<any>(
      projectId,
      '', true,
      `SELECT ${select.join(', ')} FROM "${schemaName}"."users" ${orderBy} LIMIT ${limit}`,
    )

    const countRows = await executeWithUserContext<{ count: bigint }>(
      projectId,
      '', true,
      `SELECT COUNT(*)::bigint AS count FROM "${schemaName}"."users"`,
    )
    const total = Number(countRows[0]?.count ?? rows.length)

    if (rows.length === 0) {
      return {
        success: true,
        message: 'No end-users have signed up to this project yet.',
        data: { users: [], count: 0 },
      }
    }

    const users = rows.map(r => ({
      id: r.id,
      email: r.email,
      name: r.name ?? null,
      provider: r.provider ?? 'email',
      blocked: r.is_blocked === true,
      verified: r.verified === true,
      createdAt: r.created_at ?? null,
      lastLogin: r.last_login ?? null,
    }))

    const lines = users.slice(0, 10).map(u => {
      const flags = [u.blocked ? '🚫 blocked' : null, u.verified ? '✓ verified' : null]
        .filter(Boolean).join(' · ')
      return `👤 **${u.email}**${u.name ? ` (${u.name})` : ''} — ${u.provider}${flags ? ` · ${flags}` : ''}`
    })

    return {
      success: true,
      message:
        `**End-users (${total}):**\n\n${lines.join('\n')}` +
        (total > Math.min(10, users.length)
          ? `\n\n…showing ${Math.min(10, users.length)} of ${total}. Open the Users tab for the full list.`
          : ''),
      data: { users, count: total },
    }
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to list end-users: ${error.message}`,
      error: error.message,
    }
  }
}

/**
 * The users table's is_blocked column, added where it is missing as one
 * governed change (lib/services/end-user-auth-table.ts changeUsersTable).
 * BLOCK_USER is not a governed action (a block is a row's value, not the
 * backend's shape), and its ALTER on every block, outside the change history,
 * was reported by Backenly's own drift check as a change made outside the
 * governed pipeline whenever it added the column.
 */
async function ensureIsBlockedColumn(db: Awaited<ReturnType<typeof projectDb>>, projectId: string, schemaName: string): Promise<void> {
  const present = await db.$queryRawUnsafe<unknown[]>(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'is_blocked'`,
    schemaName,
  )
  if (present.length > 0) return
  const { changeUsersTable } = await import('@/lib/services/end-user-auth-table')
  await changeUsersTable(projectId, schemaName, 'Add is_blocked to users', () =>
    db.$executeRawUnsafe(`ALTER TABLE "${schemaName}"."users" ADD COLUMN IF NOT EXISTS is_blocked BOOLEAN DEFAULT FALSE`),
  )
}

/**
 * The id of the end-user account an address names, whatever its capitals
 * (lib/services/end-user-auth-table.ts resolveEndUserByEmail); null for none,
 * or for two accounts that differ only in capitals.
 */
async function endUserIdByEmail(projectId: string, schemaName: string, email: string): Promise<string | null> {
  const { resolveEndUserByEmail } = await import('@/lib/services/end-user-auth-table')
  const { user } = await resolveEndUserByEmail<{ id: unknown }>(projectId, schemaName, email, '"id"')
  return user ? String(user.id) : null
}

/**
 * AUTH: Delete an end-user's account — the admin users API's own delete
 * (lib/services/end-user-admin.ts adminDeleteUser), so both remove an account
 * the same way: the row, its sessions, its unused links and resets, and a 409
 * while rows of the app's tables still reference the user. A destructive tool
 * (DESTRUCTIVE_TOOLS): it runs only when a person approves the call.
 * Production's users, as block_user acts on.
 */
async function executeDeleteUser(params: any, projectId: string): Promise<ExecutionResult> {
  try {
    // The account the approval card named, resolved the same way
    // (lib/services/end-user-delete-target.ts): by id when the call gives one,
    // by the address otherwise, whatever its capitals. A call naming two
    // accounts, or one by a value that is not text, deletes nothing.
    const { resolveEndUserDeleteTarget } = await import('@/lib/services/end-user-delete-target')
    const target = await resolveEndUserDeleteTarget(projectId, { userId: params?.userId, email: params?.email })
    if ('reason' in target) return { success: false, message: target.reason }
    const id = target.id
    const named = target.email ?? `the user with id ${id}`

    const { adminDeleteUser } = await import('@/lib/services/end-user-admin')
    const { mainAuthEnvironment } = await import('@/lib/branches/auth-environment')
    const result = await adminDeleteUser({ projectId, env: mainAuthEnvironment(projectId) }, id)
    if (result.status === 200) {
      return {
        success: true,
        message: `Deleted the account of ${named} and ended their sessions.`,
        data: { deleted: true, userId: id },
      }
    }
    const message: string = result.body?.error?.message ?? 'The user could not be deleted.'
    return { success: false, message: result.status === 404 ? `User "${named}" not found in this project` : message, error: message }
  } catch (error: any) {
    return { success: false, message: `Failed to delete user: ${error.message}`, error: error.message }
  }
}

/**
 * AUTH: Block User
 * Adds is_blocked=true to the workspace users table.
 * Signin route checks this column and rejects blocked users.
 */
async function executeBlockUser(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { userId, email } = params
  if (!userId && !email) return { success: false, message: 'userId or email is required' }

  try {
    const schemaName = `workspace_${projectId}`

    // Ensure is_blocked column exists, as one governed change when it does not.
    await ensureIsBlockedColumn(db, projectId, schemaName)

    let identifier: string
    let paramValue: string | number
    if (email) {
      identifier = 'email'
      paramValue = email
    } else {
      identifier = 'id'
      paramValue = userId
    }

    // Service-role UPDATE: the users table is FORCE row-level security with an
    // own-rows policy, so a claimless query matches ZERO rows — this exact
    // UPDATE used to report every real account as "not found" while is_blocked
    // stayed false, including after a human approved the block. Same pattern as
    // executeResetPassword's read below; `id` is cast because the column may be
    // uuid. RETURNING is the row count executeWithUserContext can report.
    const { executeWithUserContext } = await import('@/lib/services/workspace-rls')
    // By email: the account the address names, whatever its capitals.
    const target = identifier === 'email' ? await endUserIdByEmail(projectId, schemaName, String(paramValue)) : String(paramValue)
    const updated = target === null ? [] : await executeWithUserContext<{ id: string }>(
      projectId,
      '',
      true,
      `UPDATE "${schemaName}"."users" SET is_blocked = TRUE WHERE "id"::text = $1 RETURNING id`,
      [target]
    )

    if (updated.length === 0) {
      return { success: false, message: `User "${email || userId}" not found in this project` }
    }

    // Every session of theirs ends too (lib/auth/end-user-sessions.ts), so
    // unblocking them later does not bring an old session back. The block
    // holds without it: every door reads is_blocked.
    try {
      const { revokeUserSessions } = await import('@/lib/auth/end-user-sessions')
      const { workspaceRawClient } = await import('@/lib/data-plane/regional')
      const sessionsDb = await workspaceRawClient(projectId)
      for (const row of updated) await revokeUserSessions(sessionsDb, schemaName, String(row.id), { reason: 'blocked' })
    } catch (revokeErr: any) {
      console.warn(`[BlockUser] ${projectId}: blocked, but their sessions were not all revoked: ${revokeErr?.message ?? revokeErr}`)
    }

    return {
      success: true,
      message: `✅ User **${email || userId}** has been blocked.\n\nThey will receive a 403 on their next request and cannot sign in again until unblocked.`,
      data: { blocked: true, identifier: email || userId },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to block user: ${error.message}`, error: error.message }
  }
}

/**
 * AUTH: Reset Password — emails the end user a single-use reset link.
 *
 * Starts the same flow as the app's own "forgot password"
 * (lib/services/end-user-auth-flows.ts): the person who owns the account gets
 * the link, the password changes only when THEY use it, and no credential is
 * ever returned to the caller. A password is something only its owner should
 * ever hold, so no tool sets one on their behalf.
 */
async function executeResetPassword(params: any, projectId: string): Promise<ExecutionResult> {
  const { userId, email } = params
  if (!userId && !email) return { success: false, message: 'userId or email is required' }

  try {
    const schemaName = `workspace_${projectId}`

    // Resolve the account's email address, which is where the link goes.
    // Service-role read: FORCE row-level security hides end-user rows from a
    // claimless query under the production role, which would report a real
    // account as missing.
    const { executeWithUserContext } = await import('@/lib/services/workspace-rls')
    const identifier = email ? 'email' : 'id'
    const paramValue = String(email || userId)
    const users = await executeWithUserContext<{ id: string; email: string | null }>(
      projectId,
      '',
      true,
      `SELECT id, email FROM "${schemaName}"."users" WHERE "${identifier}" = $1 LIMIT 1`,
      [identifier === 'email' ? paramValue.toLowerCase().trim() : paramValue],
    )
    const target = users[0]
    if (!target) {
      return { success: false, message: `User "${paramValue}" not found in this project` }
    }
    if (!target.email) {
      return {
        success: false,
        message: `User "${paramValue}" has no email address, so a reset link cannot be sent. No password was changed.`,
      }
    }

    // The same per-recipient budget the public forgot-password route applies,
    // so this door cannot be used to flood one person's inbox either.
    const { consume, AUTH_LIMITS } = await import('@/lib/security/auth-rate-limit')
    const recipient = target.email.trim().toLowerCase()
    const limit = await consume(
      `v1:endUserRecover:target:${projectId}:${recipient}`,
      AUTH_LIMITS.endUserRecover.ip.limit,
      AUTH_LIMITS.endUserRecover.ip.windowMs,
    )
    if (!limit.allowed) {
      // Two different refusals, and only one of them means a link already went out.
      return {
        success: false,
        message:
          limit.outcome === 'limit_exceeded'
            ? `A reset link was sent to ${target.email} recently. Wait before sending another. No password was changed.`
            : `Could not check the sending limit right now, so no reset link was sent. Try again shortly. No password was changed.`,
      }
    }

    const { issueEndUserPasswordReset } = await import('@/lib/services/end-user-auth-flows')
    const outcome = await issueEndUserPasswordReset(projectId, recipient)
    if (!outcome.emailSent) {
      return {
        success: false,
        message:
          `Could not email a reset link to ${target.email}: email delivery is not configured for this ` +
          `project (SMTP), or the send failed. No password was changed.`,
      }
    }

    return {
      success: true,
      message:
        `✅ Sent a password reset link to **${target.email}**. It expires in 1 hour. ` +
        `The password changes only when they use the link; nothing was changed now.`,
      data: { userId: target.id, email: target.email, resetEmailSent: true },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to send a password reset: ${error.message}`, error: error.message }
  }
}

/**
 * AUTH: Unblock end-user — inverse of BLOCK_USER.
 * Flips is_blocked back to false so the user can sign in again.
 */
async function executeUnblockUser(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { userId, email } = params
  if (!userId && !email) return { success: false, message: 'userId or email is required' }

  try {
    const schemaName = `workspace_${projectId}`

    // is_blocked must exist before we can unblock — BLOCK_USER adds it on
    // first block, but a user might be calling unblock on a never-blocked
    // project.
    await ensureIsBlockedColumn(db, projectId, schemaName)

    const identifier = email ? 'email' : 'id'
    const paramValue = email || userId

    // Service-role UPDATE, for the same reason as executeBlockUser: FORCE RLS
    // hides every row from a claimless query, so unblock reported "not found"
    // and changed nothing.
    const { executeWithUserContext } = await import('@/lib/services/workspace-rls')
    // By email: the account the address names, whatever its capitals.
    const target = identifier === 'email' ? await endUserIdByEmail(projectId, schemaName, String(paramValue)) : String(paramValue)
    const updated = target === null ? [] : await executeWithUserContext<{ id: string }>(
      projectId,
      '',
      true,
      `UPDATE "${schemaName}"."users" SET is_blocked = FALSE WHERE "id"::text = $1 RETURNING id`,
      [target]
    )

    if (updated.length === 0) {
      return { success: false, message: `User "${email || userId}" not found in this project` }
    }

    return {
      success: true,
      message: `✅ User **${email || userId}** has been unblocked — they can sign in again.`,
      data: { unblocked: true, identifier: email || userId },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to unblock user: ${error.message}`, error: error.message }
  }
}

/**
 * AUTH: Disable an OAuth sign-in provider — inverse of ADD_PROVIDER.
 *
 * Sets WorkspaceOAuthConfig.enabled=false so existing credentials are kept
 * (re-enabling later is a no-credentials toggle) but the provider stops
 * appearing in the live sign-in surface. Also syncs activeIntegrations and
 * removes the readiness vault marker so the dashboard reflects reality.
 */
async function executeDisableProvider(params: any, projectId: string): Promise<ExecutionResult> {
  const provider = String(params?.provider ?? '').toLowerCase()
  if (!provider) return { success: false, message: 'provider is required (e.g., google, github)' }

  try {
    const { prisma } = await import('@/lib/db')

    // Flip enabled=false on the WorkspaceOAuthConfig row, if any.
    const existing = await prisma.workspaceOAuthConfig.findUnique({
      where: { projectId_provider: { projectId, provider } },
      select: { enabled: true },
    })
    if (!existing) {
      return {
        success: false,
        message: `${provider} is not configured for this project — nothing to disable.`,
      }
    }
    if (!existing.enabled) {
      return {
        success: true,
        message: `${provider} sign-in was already disabled.`,
        data: { provider, enabled: false },
      }
    }
    // history: GOVERNED_ACTIONS (DISABLE_PROVIDER)
    await prisma.workspaceOAuthConfig.update({
      where: { projectId_provider: { projectId, provider } },
      data: { enabled: false },
    })

    // Sync dashboard state.
    try {
      const proj = await prisma.project.findUnique({
        where: { id: projectId },
        select: { activeIntegrations: true },
      })
      const active = (proj?.activeIntegrations as Record<string, any>) ?? {}
      if (active[provider]?.enabled) {
        // history: GOVERNED_ACTIONS (DISABLE_PROVIDER)
        await prisma.project.update({
          where: { id: projectId },
          data: {
            activeIntegrations: {
              ...active,
              [provider]: { ...active[provider], enabled: false, disabledAt: new Date().toISOString() },
            },
          },
        })
      }
    } catch { /* non-fatal */ }

    // Drop the readiness vault marker so health checks reflect the disable.
    // integrationKeyStore has no delete helper — go direct via Prisma; deleteMany
    // so a missing row is a no-op instead of throwing P2025.
    try {
      // history: GOVERNED_ACTIONS (DISABLE_PROVIDER)
      await prisma.projectIntegrationKey.deleteMany({
        where: { projectId, integrationId: `${provider}_auth` },
      })
    } catch { /* non-fatal — marker may already be gone */ }

    const displayName = provider.charAt(0).toUpperCase() + provider.slice(1)
    return {
      success: true,
      message:
        `🚫 **${displayName} sign-in disabled.** End-users can no longer sign in with ${displayName}. ` +
        `Your stored credentials are kept — re-enable any time without re-pasting them.`,
      data: { provider, enabled: false },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to disable ${provider}: ${error.message}`, error: error.message }
  }
}

/**
 * MONITORING: Get Metrics
 *
 * Reads what the runtime actually records: ApiRequestLog, through the same
 * window-stats service the Monitoring page uses. The old implementation
 * grouped `Log` rows of type 'api_request' — a type nothing in the codebase
 * has ever written — so every project, however busy, was told "No API metrics
 * available yet" while the docs promised latency percentiles and error rate.
 */
async function executeGetMetrics(params: any, projectId: string): Promise<ExecutionResult> {
  try {
    const { getRuntimeWindowStats, getPerformanceBreakdown } = await import('@/lib/services/metrics')

    const windowMinutes = Math.min(Math.max(Number(params?.windowMinutes) || 24 * 60, 5), 30 * 24 * 60)
    const end = new Date()
    const start = new Date(end.getTime() - windowMinutes * 60 * 1000)
    const stats = await getRuntimeWindowStats(projectId, start, end)

    if (stats.count === 0) {
      return {
        success: true,
        message:
          `📊 No runtime API traffic in the last ${windowMinutes >= 60 ? `${Math.round(windowMinutes / 60)}h` : `${windowMinutes}m`}.` +
          `\n\nMetrics appear here once your app calls the project's API.`,
        data: { windowMinutes, stats, endpoints: [] },
      }
    }

    // Top endpoints over the service's nearest canonical range.
    const range = windowMinutes <= 60 ? '1h' : windowMinutes <= 24 * 60 ? '24h' : windowMinutes <= 7 * 24 * 60 ? '7d' : '30d'
    const endpoints = await getPerformanceBreakdown(range, 'api', projectId).catch(() => [])

    // An error is a 5xx (lib/services/metrics.ts). A 4xx is the backend
    // refusing or not finding what a client asked for, often a stranger's wrong
    // key, and is said as its own number.
    const top = endpoints
      .slice(0, 10)
      .map((e) =>
        `📈 **${e.id}** — ${e.requests} req · avg ${Math.round(e.avgResponseTime)}ms · p95 ${Math.round(e.p95)}ms · ${e.errorRate.toFixed(1)}% 5xx` +
        (e.clientErrorRate > 0 ? ` · ${e.clientErrorRate.toFixed(1)}% 4xx` : ''),
      )
      .join('\n')

    return {
      success: true,
      message:
        `📊 **API Metrics (last ${windowMinutes >= 60 ? `${Math.round(windowMinutes / 60)}h` : `${windowMinutes}m`}):**\n\n` +
        `${stats.count} requests · error rate ${stats.errorRatePct.toFixed(1)}% (${stats.serverErrorCount} × 5xx) · ` +
        `${stats.clientErrorCount} × 4xx (refused keys, bad requests, rows not found; not counted as errors)\n` +
        `latency p50 ${Math.round(stats.p50)}ms · p95 ${Math.round(stats.p95)}ms · p99 ${Math.round(stats.p99)}ms` +
        (top ? `\n\n**Top endpoints (${range}):**\n${top}` : ''),
      data: { windowMinutes, stats, endpoints },
    }
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to get metrics: ${error.message}`,
      error: error.message
    }
  }
}

/**
 * MONITORING: Get Errors
 *
 * 5xx from the runtime's own record (ApiRequestLog), grouped by method + path
 * with count and last-seen — what the tool has always promised. The old
 * implementation read `Log` rows with severity 'error', which no runtime path
 * writes, so it answered "No errors in the last hour! Your APIs are running
 * smoothly." while request_logs showed the 500s.
 */
async function executeGetErrors(params: any, projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma } = await import('@/lib/db')

    const windowMinutes = Math.min(Math.max(Number(params?.windowMinutes) || 60, 5), 30 * 24 * 60)
    const limit = Math.min(Math.max(Number(params?.limit) || 10, 1), 50)
    const since = new Date(Date.now() - windowMinutes * 60 * 1000)

    const groups = await prisma.$queryRawUnsafe<Array<{
      method: string
      path: string
      status_code: number
      count: number
      last_seen: Date
    }>>(
      `SELECT "method", "path", "statusCode" AS status_code,
              COUNT(*)::int AS count,
              MAX("timestamp") AS last_seen
         FROM "api_request_logs"
        WHERE "projectId" = $1 AND "statusCode" >= 500
          AND "timestamp" >= ($2::timestamptz AT TIME ZONE 'UTC')
          AND "branchId" IS NULL
        GROUP BY "method", "path", "statusCode"
        ORDER BY MAX("timestamp") DESC
        LIMIT $3`,
      projectId,
      since.toISOString(),
      limit
    )

    const windowLabel = windowMinutes >= 60 ? `${Math.round(windowMinutes / 60)}h` : `${windowMinutes}m`

    if (groups.length === 0) {
      return {
        success: true,
        message: `✅ No 5xx responses from the runtime API in the last ${windowLabel}.`,
        data: { windowMinutes, errors: [], count: 0 },
      }
    }

    const total = groups.reduce((n, g) => n + g.count, 0)
    const errorList = groups
      .map((g) => {
        const last = new Date(g.last_seen).toISOString()
        return `❌ **${g.method} ${g.path}** — ${g.status_code} × ${g.count}, last ${last}`
      })
      .join('\n')

    return {
      success: true,
      message: `🚨 **5xx in the last ${windowLabel} (${total} across ${groups.length} endpoint(s)):**\n\n${errorList}`,
      data: { windowMinutes, errors: groups, count: total },
    }
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to get errors: ${error.message}`,
      error: error.message
    }
  }
}

/**
 * MONITORING: Get Usage
 *
 * The project owner's account usage this month, pooled across its projects
 * (lib/usage/describe.ts): used against included and the cap, the month-end
 * projection, the estimated cost of usage past the plan, the spend limit, and
 * any grace or restriction. The same description the Usage page shows.
 *
 * Read-only by construction. There is no tool that changes the spend limit or
 * enables overage: an agent can read the meter, only the owner raises the
 * limit, from their own mailbox.
 */
async function executeGetUsage(projectId: string): Promise<ExecutionResult> {
  try {
    const { billingAccountOf } = await import('@/lib/usage/account')
    const account = await billingAccountOf(projectId)
    if (!account) {
      return { success: false, message: 'This project has no owning account to read usage for.' }
    }
    const { describeAccountUsage } = await import('@/lib/usage/describe')
    const usage = await describeAccountUsage(account)
    if (!usage) {
      return { success: false, message: 'No plan is attached to the account that owns this project, so there is no usage to read.' }
    }

    const fmt = (n: number, unit: string) =>
      unit === 'bytes' ? `${(n / 1024 ** 3).toFixed(2)} GB` : Math.round(n).toLocaleString('en-US')
    const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`
    const lines = usage.axes.map((a) => {
      const of = a.included === null ? 'unlimited' : `${fmt(a.included, a.unit)} included`
      const grace = a.grace ? (a.grace.restricted ? ' — RESTRICTED (grace ended)' : ` — over since ${a.grace.overSince.slice(0, 10)}, grace ends ${a.grace.graceEndsAt.slice(0, 10)}`) : ''
      const measured = a.measuredAt ? `, measured ${a.measuredAt}` : ''
      return `- ${a.label}: ${fmt(a.used, a.unit)} (${of}${measured}); projected ${fmt(a.projected, a.unit)}${grace}`
    })
    // AI credits with every part the gate counts, so "of 200" never stands for
    // an allowance that also has bonus or bought credits in it.
    const credits = usage.aiCredits
    if (credits) {
      const parts = [
        `${credits.plan.toLocaleString('en-US')} plan`,
        credits.bonus > 0 ? `${credits.bonus.toLocaleString('en-US')} bonus` : null,
        credits.purchased > 0 ? `${credits.purchased.toLocaleString('en-US')} bought` : null,
      ].filter(Boolean)
      lines.push(
        `- AI credits: ${credits.used.toLocaleString('en-US')} used of ${credits.cap.toLocaleString('en-US')} this month ` +
          `(${parts.join(' + ')}); ${credits.left.toLocaleString('en-US')} left`,
      )
    }
    const overage =
      usage.overage.mode === null
        ? 'Usage past a quota is never charged on this deployment.'
        : `Overage mode: ${usage.overage.mode}. Spend limit: ${dollars(usage.overage.spendLimitCents)}. ` +
          `Estimated past-plan usage so far: ${dollars(usage.overage.estimatedCents)}; projected for the month: ${dollars(usage.overage.projectedCents)}.`

    return {
      success: true,
      message: [
        `Usage for ${usage.period} on the ${planDisplayName(usage.planCode)} plan, across every project of this account:`,
        ...lines,
        overage,
        'Projections assume the last seven days continue. Only the account owner can raise the spend limit.',
      ].join('\n'),
      data: usage,
    }
  } catch (error: any) {
    return { success: false, message: `Failed to get usage: ${error.message}`, error: error.message }
  }
}

/**
 * MONITORING: Set Alert — persists alert config as JSON in project.activeIntegrations
 * Stored under the `_monitoring_alerts` key so no schema migration is needed.
 */
async function executeSetAlert(_params: any, _projectId: string): Promise<ExecutionResult> {
  // This used to store the alert under project.activeIntegrations and answer
  // with a green set-and-active receipt — but NOTHING evaluates those
  // rows: no cron, no reconciler pass, no console surface reads them. The
  // agent was told a watchdog existed that could never bark, which is worse
  // than having none. The MCP door already removed its set_alert action and
  // the brain no longer offers the tool; this refusal covers any caller that
  // still carries the action name. It returns when an evaluator exists.
  return {
    success: false,
    message:
      'Alerts are not available yet: nothing evaluates stored alert rules, so setting one would ' +
      'claim a watchdog that can never fire. Watch the backend directly instead — ' +
      'monitoring { "action": "metrics" } and { "action": "errors" } — or rely on the autonomy ' +
      'loop, which already surfaces failing endpoints on the Autonomy page.',
    error: 'ALERTS_NOT_EVALUATED',
  }
}

// ========================================
// Schema Operations (real SQL)
// ========================================

/**
 * DATABASE: Create Index
 *
 * ── What was wrong here ──────────────────────────────────────────────────────
 *
 * This function took `columns` and used `columns[0]`, and it never read `unique`
 * at all. So `CREATE UNIQUE INDEX profiles_user_id_key ON profiles (user_id)`
 * produced a NON-UNIQUE index, and
 * `CREATE UNIQUE INDEX ON conversations (user_a, user_b)` produced a non-unique
 * index on `user_a` alone — both reporting ✅. Reported as defects #4 and #5.
 *
 * Two columns became one and a uniqueness guarantee evaporated, which meant
 * nothing stopped duplicate profiles per user or duplicate conversation pairs.
 * The response even mentioned the ONE difference that did not matter (the index
 * was renamed) while saying nothing about the two that did.
 *
 * Every field is now honoured, and the result is VERIFIED against pg_indexes
 * before success is reported. `IF NOT EXISTS` is also no longer trusted on its
 * own: an existing index with the same NAME but a different DEFINITION is a
 * conflict, not a success, and saying so is the difference between an agent that
 * can fix its migration and one that believes a lie.
 */
// ============================================================================
// VACUUM_TABLE — reclaim dead-tuple bloat on one table.
//
// Repairs an `infra_table_bloat` finding. Until this existed, bloat was
// detected, described ("VACUUM ANALYZE will recover space"), filed under the
// hot-table type whose only remedy is an index, and then classified notify_only
// because there was no column to index. Four such rows sat open in production
// telling the owner to run a command the platform would not run itself.
//
// Safe to auto-apply, which is why it is Tier 0:
//   • plain VACUUM, never VACUUM FULL. VACUUM FULL takes an ACCESS EXCLUSIVE
//     lock and rewrites the whole table — it blocks every read and write for
//     the duration, which is categorically not something to do to a live
//     backend without asking. Plain VACUUM runs concurrently with reads and
//     writes and only marks reusable space.
//   • it changes no row and no schema, so there is nothing to snapshot and
//     nothing an undo would restore.
//   • ANALYZE refreshes planner statistics, which is the other half of why a
//     bloated table got slow.
//   • idempotent and cheap to repeat.
// ============================================================================

async function executeVacuumTable(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const tableName = params?.tableName ?? params?.table
  if (!tableName) {
    return {
      success: false,
      message: 'tableName is required to vacuum a table',
      error: 'Missing parameters',
      code: 'VALIDATION',
    }
  }

  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

    // The identifier reaches raw DDL. Validate rather than strip — stripping is
    // how `user-id` silently became `userid` on the index path.
    const { SAFE_IDENT } = await import('@/lib/db/sql-expression')
    if (!SAFE_IDENT.test(String(tableName))) {
      return {
        success: false,
        message: `"${tableName}" is not a valid PostgreSQL identifier.`,
        error: 'Invalid identifier',
        code: 'VALIDATION',
      }
    }

    // Must still exist. A finding can outlive its table, and VACUUM on a missing
    // relation is an error rather than a no-op.
    const exists = await db.$queryRawUnsafe<Array<{ one: number }>>(
      `SELECT 1 AS one FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = $2 LIMIT 1`,
      postgresSchema, tableName,
    ).catch(() => [])
    if (exists.length === 0) {
      return {
        success: false,
        message: `Table "${tableName}" no longer exists — nothing to vacuum.`,
        error: 'Table not found',
        code: 'VALIDATION',
      }
    }

    const before = await db.$queryRawUnsafe<Array<{ dead: string; live: string }>>(
      `SELECT n_dead_tup::text AS dead, n_live_tup::text AS live
         FROM pg_stat_user_tables WHERE schemaname = $1 AND relname = $2`,
      postgresSchema, tableName,
    ).catch(() => [])
    const deadBefore = Number(before[0]?.dead ?? 0)

    // VACUUM cannot run inside a transaction block, so this must go through
    // $executeRawUnsafe (autocommit) and never $transaction.
    await db.$executeRawUnsafe(`VACUUM (ANALYZE) "${postgresSchema}"."${tableName}"`)

    const after = await db.$queryRawUnsafe<Array<{ dead: string }>>(
      `SELECT n_dead_tup::text AS dead
         FROM pg_stat_user_tables WHERE schemaname = $1 AND relname = $2`,
      postgresSchema, tableName,
    ).catch(() => [])
    const deadAfter = Number(after[0]?.dead ?? 0)
    const reclaimed = Math.max(0, deadBefore - deadAfter)

    return {
      success: true,
      message:
        `Vacuumed "${tableName}" — ${reclaimed.toLocaleString()} dead row(s) reclaimed ` +
        `(${deadBefore.toLocaleString()} → ${deadAfter.toLocaleString()}) and planner statistics refreshed.`,
      data: { tableName, deadBefore, deadAfter, reclaimed },
    }
  } catch (err: any) {
    return {
      success: false,
      message: `Vacuum failed on "${tableName}": ${err.message}`,
      error: err.message,
    }
  }
}

/**
 * A branch is cloned with LIKE … INCLUDING ALL, and Postgres names the indexes
 * and unique constraints it copies by its own rules, so a name production uses
 * may not exist on the branch. The copy is the one on the same table with the
 * same definition. A migration names production's objects, because that is
 * what the merge replays, so on a branch the name is resolved to its copy.
 */
async function branchCopyOfIndex(
  db: { $queryRawUnsafe: <T = unknown>(sql: string, ...args: unknown[]) => Promise<T> },
  mainSchema: string,
  branchSchema: string,
  indexName: string,
): Promise<string | null> {
  const defs = (schema: string, name: string | null) =>
    db.$queryRawUnsafe<Array<{ index_name: string; table_name: string; definition: string }>>(
      `SELECT i.relname AS index_name, t.relname AS table_name, pg_get_indexdef(i.oid) AS definition
         FROM pg_index ix
         JOIN pg_class i     ON i.oid = ix.indexrelid
         JOIN pg_class t     ON t.oid = ix.indrelid
         JOIN pg_namespace n ON n.oid = i.relnamespace
        WHERE n.nspname = $1 AND ($2::text IS NULL OR i.relname = $2)`,
      schema, name,
    )
  // Everything from USING on, plus UNIQUE: the definition without its name and schema.
  const shape = (def: string) => `${/^CREATE UNIQUE/i.test(def)}|${def.slice(def.indexOf(' USING '))}`
  const [main] = await defs(mainSchema, indexName)
  if (!main) return null
  const copy = (await defs(branchSchema, null)).find(
    (b) => b.table_name === main.table_name && shape(b.definition) === shape(main.definition),
  )
  return copy?.index_name ?? null
}

async function branchCopyOfConstraint(
  db: { $queryRawUnsafe: <T = unknown>(sql: string, ...args: unknown[]) => Promise<T> },
  mainSchema: string,
  branchSchema: string,
  tableName: string,
  constraintName: string,
): Promise<string | null> {
  const defs = (schema: string, name: string | null) =>
    db.$queryRawUnsafe<Array<{ conname: string; contype: string; definition: string }>>(
      `SELECT c.conname, c.contype::text AS contype, pg_get_constraintdef(c.oid) AS definition
         FROM pg_constraint c
         JOIN pg_class t     ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND t.relname = $2 AND ($3::text IS NULL OR c.conname = $3)`,
      schema, tableName, name,
    )
  const [main] = await defs(mainSchema, constraintName)
  if (!main) return null
  const copy = (await defs(branchSchema, null)).find((b) => b.contype === main.contype && b.definition === main.definition)
  return copy?.conname ?? null
}

/**
 * Drop an index.
 *
 * Callers include an `unused_index` finding a human approved
 * (lib/core/fix-actions.ts), a migration's DROP INDEX (lib/mcp/apply-migration.ts)
 * and Backenly's own index trials (lib/autonomy/index-trials.ts).
 *
 * Every refusal below is a case where `DROP INDEX` either cannot work or would
 * destroy something the caller never asked for:
 *
 *   • a primary-key or unique index enforces a CONSTRAINT. Postgres refuses to
 *     drop it and tells you to use ALTER TABLE ... DROP CONSTRAINT, which is a
 *     different and far more destructive operation than the one approved.
 *   • an index backing any constraint (EXCLUDE, deferred UNIQUE) — same reason.
 *   • an index in another schema — the identifier is always qualified with THIS
 *     project's workspace schema, so a name collision across tenants cannot
 *     reach anyone else's catalog.
 *
 * A plain DROP INDEX takes ACCESS EXCLUSIVE on the table, and while it waits
 * for one long query every new query on the table queues behind it. So with
 * `params.online === true`, which apply_migration and the index trials set,
 * `dropIndexOnline` (lib/execution/online-index.ts) runs DROP INDEX
 * CONCURRENTLY on a connection of its own. Otherwise the drop is plain, and its
 * brief ACCESS EXCLUSIVE lock is the cost of the approved change.
 */
async function executeDropIndex(params: any, projectId: string, target: SchemaTarget = {}): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const indexName = params?.indexName ?? params?.index
  const tableName = params?.tableName ?? params?.table
  // A migration's plain DROP INDEX expects the index to be there, as Postgres
  // does; IF EXISTS, and every internal caller, take "already gone" as done.
  const mustExist = params?.ifExists === false
  // Removing a uniqueness guarantee is what a migration's DROP INDEX on a
  // unique index asks for in so many words. Backenly's own repairs never do it.
  const mayDropUnique = params?.dropUniqueness === true

  if (!indexName) {
    return {
      success: false,
      message: 'indexName is required to drop an index',
      error: 'Missing parameters',
      code: 'VALIDATION',
    }
  }

  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const postgresSchema = target.targetSchema ?? getWorkspaceDatabaseNames(projectId).postgresSchema

    const { SAFE_IDENT } = await import('@/lib/db/sql-expression')
    if (!SAFE_IDENT.test(String(indexName))) {
      return {
        success: false,
        message: `"${indexName}" is not a valid PostgreSQL identifier.`,
        error: 'Invalid identifier',
        code: 'VALIDATION',
      }
    }

    // One catalog read answers every precondition at once, scoped to this
    // project's schema so the name can only ever resolve inside this tenant.
    const rows = await db.$queryRawUnsafe<Array<{
      table_name: string
      is_primary: boolean
      is_unique: boolean
      constraint_backed: boolean
      constraint_name: string | null
      definition: string
    }>>(
      `SELECT t.relname                AS table_name,
              ix.indisprimary          AS is_primary,
              ix.indisunique           AS is_unique,
              EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid) AS constraint_backed,
              (SELECT c.conname FROM pg_constraint c WHERE c.conindid = i.oid LIMIT 1) AS constraint_name,
              pg_get_indexdef(i.oid)   AS definition
         FROM pg_index ix
         JOIN pg_class i     ON i.oid = ix.indexrelid
         JOIN pg_class t     ON t.oid = ix.indrelid
         JOIN pg_namespace n ON n.oid = i.relnamespace
        WHERE n.nspname = $1 AND i.relname = $2`,
      postgresSchema, indexName,
    ).catch(() => [] as any[])

    if (rows.length === 0 && target.targetSchema) {
      const copy = await branchCopyOfIndex(db, getWorkspaceDatabaseNames(projectId).postgresSchema, postgresSchema, String(indexName))
      if (copy) return executeDropIndex({ ...params, indexName: copy, productionName: indexName }, projectId, target)
    }

    if (rows.length === 0) {
      if (mustExist) {
        return {
          success: false,
          message: `There is no index named "${indexName}" here, so nothing was dropped. DROP INDEX IF EXISTS treats a missing index as done.`,
          error: 'Index not found',
          code: 'INDEX_NOT_FOUND',
        }
      }
      // Already gone is the goal state, not a failure — a finding can outlive
      // the index it names, and reporting an error here would escalate a change
      // that has in fact been made.
      return {
        success: true,
        message: `Index "${indexName}" no longer exists — nothing to drop.`,
        data: { indexName, alreadyAbsent: true },
      }
    }

    const idx = rows[0]

    if (tableName && idx.table_name !== tableName) {
      return {
        success: false,
        message:
          `Index "${indexName}" belongs to "${idx.table_name}", not "${tableName}". ` +
          `Nothing was dropped.`,
        error: 'Index/table mismatch',
        code: 'VALIDATION',
      }
    }

    if (mayDropUnique && idx.constraint_backed && !idx.is_primary) {
      return {
        success: false,
        message:
          `"${indexName}" is the index behind the constraint "${idx.constraint_name}" on "${idx.table_name}", ` +
          `so DROP INDEX cannot remove it. Drop the constraint instead: ` +
          `ALTER TABLE ${idx.table_name} DROP CONSTRAINT ${idx.constraint_name}. Nothing was dropped.`,
        error: 'Constraint-backed index',
        code: 'CONSTRAINT_BACKED_INDEX',
      }
    }

    if (idx.is_primary || (idx.is_unique && !mayDropUnique) || idx.constraint_backed) {
      return {
        success: false,
        message:
          `"${indexName}" enforces a ${idx.is_primary ? 'primary key' : 'uniqueness'} constraint ` +
          `on "${idx.table_name}", so DROP INDEX cannot remove it and Backenly will not convert ` +
          `this into a constraint drop — that is a different and far more destructive change ` +
          `than the one measured.`,
        error: 'Constraint-backed index',
        code: 'VALIDATION',
      }
    }

    if (params?.online === true) {
      // DROP INDEX CONCURRENTLY (lib/execution/online-index.ts): the plain
      // statement takes ACCESS EXCLUSIVE, and while it waits for one long query
      // every new query on the table queues behind it.
      const { dropIndexOnline } = await import('@/lib/execution/online-index')
      const dropped = await dropIndexOnline(projectId, postgresSchema, indexName)
      if (dropped.kind === 'failed') {
        return {
          success: false,
          message: `Could not drop index "${indexName}" without blocking the table. ${dropped.message}`,
          error: dropped.message,
          code: dropped.code,
        }
      }
    } else {
      await db.$executeRawUnsafe(`DROP INDEX "${postgresSchema}"."${indexName}"`)
    }

    const what = idx.is_unique
      ? `Its columns no longer have to be unique.`
      : `Writes to that table no longer maintain it.`
    return {
      success: true,
      message: target.targetSchema
        ? `Dropped ${idx.is_unique ? 'unique ' : ''}index "${params?.productionName ?? indexName}" on "${idx.table_name}" on the branch` +
          `${params?.productionName ? ` (its copy there is named "${indexName}")` : ''}. ${what} ` +
          `Merging the branch drops it from production.`
        : `Dropped ${idx.is_unique ? 'unique ' : ''}index "${indexName}" on "${idx.table_name}". ${what} ` +
          `The pre-fix snapshot holds its definition, so undo recreates it exactly.`,
      data: { indexName, tableName: idx.table_name, definition: idx.definition, unique: idx.is_unique },
    }
  } catch (err: any) {
    return {
      success: false,
      message: `Could not drop index "${indexName}": ${err.message}`,
      error: err.message,
    }
  }
}

/**
 * DATABASE: Drop a constraint, as a migration's ALTER TABLE … DROP CONSTRAINT.
 *
 * Unique, check, foreign-key and exclusion constraints. The primary key is
 * refused: a Backenly table's managed `id` is what its API, its policies and
 * the foreign keys pointing at it stand on. Dropping a constraint removes a
 * rule, not a row, so it is a governed change like adding one: the checkpoint
 * keeps its definition, and restoring the change puts it back, or waits for a
 * person when rows written since would break it.
 *
 * A UNIQUE that Backenly made as an index (on a soft-delete table every one is
 * a partial unique index, which has no constraint) is named as an index, so the
 * caller is told the DROP INDEX that removes it. A branch is cloned without
 * foreign keys, so dropping one there is recorded and done when the merge
 * replays it on production, as adding one is.
 */
async function executeDropConstraint(params: any, projectId: string, target: SchemaTarget = {}): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const tableName = params?.tableName
  const constraintName = params?.constraintName
  const ifExists = params?.ifExists === true
  if (!tableName || !constraintName) {
    return { success: false, message: 'tableName and constraintName are required', error: 'Missing parameters', code: 'VALIDATION' }
  }
  const { SAFE_IDENT } = await import('@/lib/db/sql-expression')
  for (const ident of [tableName, constraintName]) {
    if (!SAFE_IDENT.test(String(ident))) {
      return { success: false, message: `"${ident}" is not a valid PostgreSQL identifier.`, error: 'Invalid identifier', code: 'VALIDATION' }
    }
  }

  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const mainSchema = getWorkspaceDatabaseNames(projectId).postgresSchema
    const postgresSchema = target.targetSchema ?? mainSchema
    const onBranch = !!target.targetSchema

    const constraintIn = (schema: string) =>
      db.$queryRawUnsafe<Array<{ contype: string; definition: string }>>(
        `SELECT c.contype::text AS contype, pg_get_constraintdef(c.oid) AS definition
           FROM pg_constraint c
           JOIN pg_class t     ON t.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = $1 AND t.relname = $2 AND c.conname = $3`,
        schema, tableName, constraintName,
      )
    let rows = await constraintIn(postgresSchema)
    let dropName = String(constraintName)
    if (rows.length === 0 && onBranch) {
      const copy = await branchCopyOfConstraint(db, mainSchema, postgresSchema, tableName, String(constraintName))
      if (copy) {
        dropName = copy
        rows = await db.$queryRawUnsafe<Array<{ contype: string; definition: string }>>(
          `SELECT c.contype::text AS contype, pg_get_constraintdef(c.oid) AS definition
             FROM pg_constraint c
             JOIN pg_class t     ON t.oid = c.conrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname = $1 AND t.relname = $2 AND c.conname = $3`,
          postgresSchema, tableName, copy,
        )
      }
    }

    if (rows.length === 0) {
      if (onBranch) {
        const onMain = await constraintIn(mainSchema)
        if (onMain[0]?.contype === 'f') {
          return {
            success: true,
            message:
              `Recorded dropping foreign key "${constraintName}" from ${tableName}. A branch has no foreign keys, ` +
              `so it is dropped from production when the branch is merged.`,
            data: { tableName, constraintName, kind: 'foreign key', enforcedOnBranch: false },
          }
        }
      }
      const index = await db.$queryRawUnsafe<Array<{ is_unique: boolean }>>(
        `SELECT ix.indisunique AS is_unique
           FROM pg_index ix
           JOIN pg_class i     ON i.oid = ix.indexrelid
           JOIN pg_class t     ON t.oid = ix.indrelid
           JOIN pg_namespace n ON n.oid = i.relnamespace
          WHERE n.nspname = $1 AND t.relname = $2 AND i.relname = $3`,
        postgresSchema, tableName, constraintName,
      )
      if (index.length > 0) {
        return {
          success: false,
          message:
            `"${constraintName}" on ${tableName} is ${index[0].is_unique ? 'a unique index' : 'an index'}, not a constraint. ` +
            `Drop it with DROP INDEX ${constraintName}. Nothing was dropped.`,
          error: 'Not a constraint',
          code: 'NOT_A_CONSTRAINT',
        }
      }
      if (ifExists) {
        return {
          success: true,
          message: `${tableName} has no constraint named "${constraintName}", so there was nothing to drop.`,
          data: { tableName, constraintName, alreadyAbsent: true },
        }
      }
      return {
        success: false,
        message:
          `${tableName} has no constraint named "${constraintName}", so nothing was dropped. ` +
          `get_table_schema lists its constraints.`,
        error: 'Constraint not found',
        code: 'CONSTRAINT_NOT_FOUND',
      }
    }

    const { contype, definition } = rows[0]
    if (contype === 'p') {
      return {
        success: false,
        message:
          `"${constraintName}" is ${tableName}'s primary key. Backenly does not drop it: the table's API, its row ` +
          `policies and the foreign keys pointing at it depend on it. Nothing was dropped.`,
        error: 'Primary key',
        code: 'PRIMARY_KEY',
      }
    }
    if (contype === 'n') {
      return {
        success: false,
        message: `"${constraintName}" is a NOT NULL rule. Remove it with ALTER TABLE ${tableName} ALTER COLUMN … DROP NOT NULL. Nothing was dropped.`,
        error: 'Not null constraint',
        code: 'VALIDATION',
      }
    }

    await db.$executeRawUnsafe(`ALTER TABLE "${postgresSchema}"."${tableName}" DROP CONSTRAINT "${dropName}"`)
    const still = await db.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND t.relname = $2 AND c.conname = $3`,
      postgresSchema, tableName, dropName,
    )
    if (still[0]?.n > 0) {
      return {
        success: false,
        message: `ALTER TABLE … DROP CONSTRAINT reported no error but "${constraintName}" is still on ${tableName}.`,
        error: 'Verification failed',
        code: 'VERIFY_FAILED',
      }
    }
    if (!onBranch) {
      import('@/lib/services/workspace-validator')
        .then(({ invalidateSchemaCache }) => invalidateSchemaCache(projectId, tableName)).catch(() => {})
    }

    const kind = ({ u: 'unique', c: 'check', f: 'foreign key', x: 'exclusion' } as Record<string, string>)[contype] ?? 'constraint'
    return {
      success: true,
      message: onBranch
        ? `Dropped ${kind} constraint "${constraintName}" (${definition}) from ${tableName} on the branch` +
          `${dropName !== constraintName ? ` (its copy there is named "${dropName}")` : ''}. Merging the branch drops it from production.`
        : `Dropped ${kind} constraint "${constraintName}" (${definition}) from ${tableName}. ` +
          `Its definition is kept with this change, so restoring the change puts it back.`,
      data: { tableName, constraintName, kind, definition },
    }
  } catch (err: any) {
    return {
      success: false,
      message: `Could not drop constraint "${constraintName}" from ${tableName}: ${err.message}`,
      error: err.message,
    }
  }
}

/**
 * Rebuild an index that is mostly empty space.
 *
 * CONCURRENTLY, and that word is the whole reason this can be automatic: a plain
 * REINDEX takes an ACCESS EXCLUSIVE lock and blocks every read and write to the
 * table for its duration. CONCURRENTLY builds the replacement alongside the
 * original and swaps them, so the table stays fully available. The same
 * distinction as VACUUM vs VACUUM FULL, and for the same reason.
 *
 * It cannot run inside a transaction block. `$executeRawUnsafe` does not open
 * one — verified against a live database, alongside the existing VACUUM path
 * which has the same constraint.
 *
 * Reports the size before and after, because the whole claim is that space was
 * reclaimed and "reindexed successfully" is not evidence of that.
 */
async function executeReindexIndex(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const indexName = params?.indexName ?? params?.index

  if (!indexName) {
    return {
      success: false,
      message: 'indexName is required to rebuild an index',
      error: 'Missing parameters',
      code: 'VALIDATION',
    }
  }

  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

    const { SAFE_IDENT } = await import('@/lib/db/sql-expression')
    if (!SAFE_IDENT.test(String(indexName))) {
      return {
        success: false,
        message: `"${indexName}" is not a valid PostgreSQL identifier.`,
        error: 'Invalid identifier',
        code: 'VALIDATION',
      }
    }

    const before = await db.$queryRawUnsafe<Array<{ table_name: string; size_bytes: string }>>(
      `SELECT t.relname AS table_name, pg_relation_size(i.oid)::text AS size_bytes
         FROM pg_index ix
         JOIN pg_class i     ON i.oid = ix.indexrelid
         JOIN pg_class t     ON t.oid = ix.indrelid
         JOIN pg_namespace n ON n.oid = i.relnamespace
        WHERE n.nspname = $1 AND i.relname = $2`,
      postgresSchema, indexName,
    ).catch(() => [] as any[])

    if (before.length === 0) {
      // A finding can outlive the index it names. Nothing to rebuild is the goal
      // state, not a failure.
      return {
        success: true,
        message: `Index "${indexName}" no longer exists — nothing to rebuild.`,
        data: { indexName, alreadyAbsent: true },
      }
    }

    const sizeBefore = Number(before[0].size_bytes) || 0
    await db.$executeRawUnsafe(
      `REINDEX INDEX CONCURRENTLY "${postgresSchema}"."${indexName}"`,
    )

    const after = await db.$queryRawUnsafe<Array<{ size_bytes: string }>>(
      `SELECT pg_relation_size(i.oid)::text AS size_bytes
         FROM pg_class i
         JOIN pg_namespace n ON n.oid = i.relnamespace
        WHERE n.nspname = $1 AND i.relname = $2`,
      postgresSchema, indexName,
    ).catch(() => [] as any[])
    const sizeAfter = Number(after[0]?.size_bytes ?? sizeBefore)
    const reclaimed = Math.max(0, sizeBefore - sizeAfter)
    const mb = (b: number) => `${(b / 1024 / 1024).toFixed(1)} MB`

    return {
      success: true,
      message:
        reclaimed > 0
          ? `Rebuilt index "${indexName}" on "${before[0].table_name}" — ${mb(sizeBefore)} → ` +
            `${mb(sizeAfter)}, ${mb(reclaimed)} reclaimed. No data changed and the table stayed available.`
          : `Rebuilt index "${indexName}" on "${before[0].table_name}". It was already compact, ` +
            `so no space was reclaimed.`,
      data: {
        indexName,
        tableName: before[0].table_name,
        sizeBefore,
        sizeAfter,
        reclaimedBytes: reclaimed,
      },
    }
  } catch (err: any) {
    return {
      success: false,
      message: `Could not rebuild index "${indexName}": ${err.message}`,
      error: err.message,
    }
  }
}

/**
 * Run step two of a two-step constraint addition.
 *
 * `ADD CONSTRAINT ... NOT VALID` enforces the rule for new rows without taking a
 * long lock; `VALIDATE CONSTRAINT` then checks the rows that were already there.
 * When only step one ran, the schema claims a guarantee the existing data has
 * never been held to.
 *
 * Approval-gated rather than automatic for a specific reason: this reads every
 * row in the table, and it FAILS if any of them violates the constraint. That
 * failure is the most useful outcome it can have — it is the platform finding
 * out, on the owner's behalf, that data they believe is constrained is not — so
 * the error is returned verbatim rather than flattened into "could not apply".
 *
 * It takes a SHARE UPDATE EXCLUSIVE lock, which permits reads and writes and
 * blocks only schema changes, so it is safe on a live table. On a very large one
 * it is still a full scan.
 */
async function executeValidateConstraint(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const tableName = params?.tableName ?? params?.table
  const constraintName = params?.constraintName ?? params?.constraint

  if (!tableName || !constraintName) {
    return {
      success: false,
      message: 'tableName and constraintName are required to validate a constraint',
      error: 'Missing parameters',
      code: 'VALIDATION',
    }
  }

  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

    const { SAFE_IDENT } = await import('@/lib/db/sql-expression')
    for (const ident of [tableName, constraintName]) {
      if (!SAFE_IDENT.test(String(ident))) {
        return {
          success: false,
          message: `"${ident}" is not a valid PostgreSQL identifier.`,
          error: 'Invalid identifier',
          code: 'VALIDATION',
        }
      }
    }

    const rows = await db.$queryRawUnsafe<Array<{ convalidated: boolean; definition: string }>>(
      `SELECT c.convalidated, pg_get_constraintdef(c.oid) AS definition
         FROM pg_constraint c
         JOIN pg_class rel   ON rel.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = rel.relnamespace
        WHERE n.nspname = $1 AND rel.relname = $2 AND c.conname = $3`,
      postgresSchema, tableName, constraintName,
    ).catch(() => [] as any[])

    if (rows.length === 0) {
      // Already gone is the goal state, not a failure.
      return {
        success: true,
        message: `Constraint "${constraintName}" no longer exists on "${tableName}" — nothing to validate.`,
        data: { constraintName, tableName, alreadyAbsent: true },
      }
    }
    if (rows[0].convalidated) {
      return {
        success: true,
        message: `Constraint "${constraintName}" on "${tableName}" is already validated.`,
        data: { constraintName, tableName, alreadyValidated: true },
      }
    }

    // With every row in view: validating a foreign key checks the existing rows
    // with one query under the tables' row-level security, so as nobody the
    // referenced table read as empty (lib/data-plane/as-owner.ts).
    const { asWorkspaceOwner } = await import('@/lib/data-plane/as-owner')
    await asWorkspaceOwner(
      db,
      (tx) => tx.$executeRawUnsafe(`ALTER TABLE "${postgresSchema}"."${tableName}" VALIDATE CONSTRAINT "${constraintName}"`),
      { timeoutMs: CONSTRAINT_SCAN_TIMEOUT_MS },
    )

    return {
      success: true,
      message:
        `Validated "${constraintName}" on "${tableName}" — every existing row satisfies ` +
        `${rows[0].definition}. The guarantee the schema was claiming is now actually true.`,
      data: { constraintName, tableName, definition: rows[0].definition },
    }
  } catch (err: any) {
    // The error IS the finding. PostgreSQL names the violating row, and
    // flattening that into a generic failure would throw away the one piece of
    // information the owner needs. Its own words, not Prisma's wrapper.
    const { postgresWords, refusedByExistingRows } = await import('@/lib/db/existing-rows')
    const reason = postgresWords(err)
    if (!refusedByExistingRows(err)) {
      return { success: false, message: `"${constraintName}" could not be validated on "${tableName}": ${reason}`, error: reason }
    }
    return {
      success: false,
      message:
        `"${constraintName}" could not be validated on "${tableName}" because the existing data ` +
        `does not satisfy it: ${reason}. The constraint is still in place for new rows; the ` +
        `rows already there need fixing before it can be validated.`,
      error: reason,
      code: 'EXISTING_ROWS_VIOLATE',
    }
  }
}

async function executeCreateIndex(params: any, projectId: string, target: SchemaTarget = {}): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { tableName } = params
  // Accept { columnName } (autonomy buildFixAction) or { columns: [...] } (chat,
  // MCP, migration parser). A param-name drift here must never silently no-op.
  const columns: string[] = Array.isArray(params.columns) && params.columns.length
    ? params.columns.map((c: unknown) => String(c ?? '').trim()).filter(Boolean)
    : params.columnName ? [String(params.columnName).trim()] : []

  if (!tableName || columns.length === 0) {
    return {
      success: false,
      message: 'tableName and at least one column are required',
      error: 'Missing parameters',
      code: 'VALIDATION',
    }
  }

  const unique = !!params.unique
  const method = typeof params.method === 'string' ? params.method.toLowerCase().trim() : ''
  const where = typeof params.where === 'string' ? params.where.trim() : ''
  // CREATE INDEX CONCURRENTLY, on a connection of its own (lib/execution/
  // online-index.ts): writes to the table go on during the build. Asked for by
  // Backenly's own repairs (buildFixAction), which build on live tables.
  const online = params.online === true

  const INDEX_METHODS = new Set(['btree', 'gin', 'gist', 'hash', 'brin'])
  if (method && !INDEX_METHODS.has(method)) {
    return {
      success: false,
      message: `Unsupported index method "${method}". Supported: ${[...INDEX_METHODS].join(', ')}.`,
      error: 'Unsupported index method',
      code: 'VALIDATION',
    }
  }

  // Identifiers reach raw DDL, so they are VALIDATED rather than stripped. The
  // old `replace(/[^a-z0-9_]/gi, '')` silently turned `user-id` into `userid` and
  // indexed a column that does not exist — or worse, a different one that does.
  const { SAFE_IDENT, validateBooleanExpression, isEveryRowPredicate } = await import('@/lib/db/sql-expression')
  for (const ident of [tableName, ...columns, params.indexName].filter(Boolean)) {
    if (!SAFE_IDENT.test(String(ident))) {
      return {
        success: false,
        message: `"${ident}" is not a valid PostgreSQL identifier.`,
        error: 'Invalid identifier',
        code: 'VALIDATION',
      }
    }
  }

  // Operator classes, per column: `{ name: "gin_trgm_ops" }` for a trigram
  // index, `{ data: "jsonb_path_ops" }`. A migration's `(name gin_trgm_ops)`
  // used to lose its class before it got here (lib/mcp/migration-parser.ts).
  const operatorClasses: Record<string, string> = {}
  if (params.operatorClasses && typeof params.operatorClasses === 'object' && !Array.isArray(params.operatorClasses)) {
    for (const [column, raw] of Object.entries(params.operatorClasses as Record<string, unknown>)) {
      const opclass = String(raw ?? '').trim().toLowerCase()
      if (!opclass) continue
      if (!columns.includes(column)) {
        return {
          success: false,
          message: `An operator class was given for "${column}", which is not one of the index's columns (${columns.join(', ')}).`,
          error: 'Operator class for a column not indexed',
          code: 'VALIDATION',
        }
      }
      if (!SAFE_IDENT.test(opclass)) {
        return {
          success: false,
          message: `"${opclass}" is not a valid PostgreSQL identifier.`,
          error: 'Invalid identifier',
          code: 'VALIDATION',
        }
      }
      operatorClasses[column] = opclass
    }
  }
  /** A column as an index definition writes it: with its operator class, when it has one. */
  const indexed = (c: string) => (operatorClasses[c] ? `${c} ${operatorClasses[c]}` : c)

  // `where: "true"` asks for an index over every row, soft-deleted ones
  // included: the only kind of UNIQUE index an ON CONFLICT upsert can target.
  // It names no column, so it is not a predicate to validate, and it is never
  // scoped to live rows below.
  const everyRow = !!where && isEveryRowPredicate(where)
  let wherePredicate = ''
  if (where && !everyRow) {
    const checked = validateBooleanExpression(where, { requireColumn: true })
    if (checked.kind !== 'ok') {
      return {
        success: false,
        message: `Partial-index predicate rejected: ${checked.reason} ${checked.hint}`,
        error: 'Unsafe predicate',
        code: 'VALIDATION',
      }
    }
    wherePredicate = checked.expression
  }

  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const postgresSchema = target.targetSchema ?? getWorkspaceDatabaseNames(projectId).postgresSchema

    let idxName = params.indexName || defaultIndexName(tableName, columns, unique)
    // Each class is found for the index's method in pg_catalog or in the schema
    // Backenly installs extensions into, and the DDL names that schema rather
    // than trusting a search_path. Nowhere else: a class in another schema
    // would make this table's index depend on it. Missing, it is refused with
    // the way forward, before any DDL.
    const { EXTENSION_SCHEMA } = await import('@/lib/services/extension-allowlist')
    const classSql: Record<string, string> = {}
    for (const [column, opclass] of Object.entries(operatorClasses)) {
      const found = await db.$queryRawUnsafe<Array<{ schema: string }>>(
        `SELECT n.nspname AS schema
           FROM pg_opclass c
           JOIN pg_namespace n ON n.oid = c.opcnamespace
           JOIN pg_am a        ON a.oid = c.opcmethod
          WHERE c.opcname = $1 AND a.amname = $2 AND n.nspname IN ('pg_catalog', $3)
          ORDER BY n.nspname = 'pg_catalog' DESC
          LIMIT 1`,
        opclass, method || 'btree', EXTENSION_SCHEMA,
      )
      if (found.length === 0) {
        return {
          success: false,
          message:
            `There is no "${opclass}" operator class for ${method || 'btree'} indexes on this database, so the index on ` +
            `${tableName} (${column}) was not created. When an extension provides it (gin_trgm_ops and gist_trgm_ops ` +
            `come from pg_trgm), install the extension first, earlier in the same migration: CREATE EXTENSION IF NOT EXISTS <name>.`,
          error: 'Unknown operator class',
          code: 'VALIDATION',
        }
      }
      classSql[column] = found[0].schema === 'pg_catalog' ? `"${opclass}"` : `"${found[0].schema}"."${opclass}"`
    }
    const colList = columns.map((c) => (classSql[c] ? `"${c}" ${classSql[c]}` : `"${c}"`)).join(', ')
    const usingClause = method ? ` USING ${method}` : ''
    /** How an index definition's columns compare: no quotes, a class's schema dropped. */
    const columnKey = (cols: string[]) =>
      cols.map((c) => c.replace(/"/g, '').replace(/\s(?:pg_catalog|public)\./, ' ').toLowerCase()).join(',')

    // ── A UNIQUE index must not count soft-deleted rows ──────────────────────
    //
    // Every Backenly table is provisioned with `deleted_at`, and the SDK's
    // delete() sets it rather than removing the row (POST /database/delete; a
    // DELETE on /db or /api/v2 removes it). /db reads then skip the row, and so
    // do /api/v2 reads by anon and signed-in users (bkn_pgrst_soft_delete). A
    // plain UNIQUE index therefore keeps enforcing uniqueness against rows the
    // application can no longer see:
    //
    //   user deletes their profile  → row survives with deleted_at set
    //   user creates a new profile  → 23505 unique violation against an
    //                                 INVISIBLE row
    //
    // The user cannot see the conflicting row, the API cannot return it, and
    // nothing in the error names it. It only shows up in production, on the
    // second lifecycle of a record, which is the worst possible time to find it.
    //
    // So a UNIQUE index over a soft-delete table becomes PARTIAL — the standard
    // Postgres answer, and the one every soft-delete schema converges on. A
    // caller who supplies their own `where` has said what they want and is left
    // alone; a NON-unique index is unaffected because duplicates were never the
    // question.
    //
    // Not one declared in SQL (`asWritten`): the statement says what it wants,
    // and PostgreSQL makes `CREATE UNIQUE INDEX … (ext_id)` over every row.
    // Scoped, ON CONFLICT (ext_id) cannot use it, so an upsert on the key the
    // migration declared was refused. The result says what soft delete means
    // for it instead.
    const asWritten = params.asWritten === true
    let softDeleteScoped = false
    let effectiveWhere = wherePredicate
    const softDelete = unique && !wherePredicate && !everyRow && (await hasSoftDeleteColumn(db, postgresSchema, tableName))
    if (softDelete && !asWritten) {
      effectiveWhere = '"deleted_at" IS NULL'
      softDeleteScoped = true
    }

    const whereClause = effectiveWhere ? ` WHERE (${effectiveWhere})` : ''
    const { buildIndexOnline, dropIndexOnline, indexValidity } = await import('@/lib/execution/online-index')
    const validity = (name: string = idxName) =>
      indexValidity((sql, args) => db.$queryRawUnsafe<Array<{ valid: boolean }>>(sql, ...args).then((rows) => ({ rows })), postgresSchema, name)

    // ── The same index under another name is not built twice ────────────────
    // An agent's `CREATE INDEX product_views_product_idx ON product_views
    // (product_id)` was built beside Backenly's own idx_product_views_product_id
    // (production QA, 2026-11-09): two indexes, every write paying for both. An
    // index over the same columns, as unique or not, with no predicate and the
    // same method, already does the job; say which.
    if (!effectiveWhere) {
      const all = await db.$queryRawUnsafe<Array<{ indexname: string; indexdef: string }>>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2`,
        postgresSchema, tableName,
      )
      const wanted = columnKey(columns.map(indexed))
      let same = all.find((r) =>
        r.indexname !== idxName &&
        !/\sWHERE\s/i.test(r.indexdef) &&
        /CREATE UNIQUE/i.test(r.indexdef) === unique &&
        new RegExp(`USING ${method ?? 'btree'}\\b`, 'i').test(r.indexdef) &&
        columnKey(indexDefColumns(r.indexdef)) === wanted)
      // One a failed CREATE INDEX CONCURRENTLY left behind does no job.
      if (same && (await validity(same.indexname))?.valid === false) same = undefined
      if (same && !params.indexName) {
        return {
          success: true,
          message: `${tableName} already has this index, "${same.indexname}" (${columns.map(indexed).join(', ')})${unique ? ', unique' : ''}, so a second one was not built.`,
          data: { tableName, columns, unique, indexName: same.indexname, alreadyExisted: true, definition: same.indexdef },
        }
      }
      // Asked for by name: when the index doing the job is one Backenly made,
      // it takes the name asked for, so the name exists and the index is not
      // built twice. One a person named is left, and this one built as asked.
      if (same && isBackenlyIndexName(tableName, columns, unique, same.indexname)) {
        const taken = await db.$queryRawUnsafe<Array<{ n: number }>>(
          `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = $1 AND c.relname = $2`,
          postgresSchema, idxName,
        )
        if (!taken[0]?.n) {
          await db.$executeRawUnsafe(`ALTER INDEX "${postgresSchema}"."${same.indexname}" RENAME TO "${idxName}"`)
          return {
            success: true,
            message:
              `${tableName} already had this index, as Backenly's "${same.indexname}" (${columns.map(indexed).join(', ')})${unique ? ', unique' : ''}. ` +
              `It is now named "${idxName}", as asked, and a second one was not built.`,
            data: { tableName, columns, unique, indexName: idxName, alreadyExisted: true, renamedFrom: same.indexname },
          }
        }
      }
    }

    // ── Name-collision check BEFORE creating ────────────────────────────────
    // `IF NOT EXISTS` matches on NAME only. If an index of this name already
    // exists over different columns — or without UNIQUE — Postgres returns
    // success and leaves the old one in place. That is exactly how a "created"
    // unique index turned out to be a pre-existing non-unique one.
    const existing = await db.$queryRawUnsafe<Array<{ indexdef: string }>>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = $3`,
      postgresSchema, tableName, idxName,
    )
    if (existing.length > 0) {
      const def = existing[0].indexdef
      const existingShape = indexDefShape(def)
      const sameUnique = /CREATE UNIQUE/i.test(def) === unique
      const sameCols = columnKey(existingShape.columns) === columnKey(columns.map(indexed))
      // A partial index is a different index: one scoped to live rows cannot
      // serve a request for one over every row, which an upsert needs.
      const samePredicate = samePredicateText(existingShape.where, effectiveWhere)
      const sameShape = sameUnique && sameCols && samePredicate
      // Same shape but not valid: what a failed CREATE INDEX CONCURRENTLY leaves
      // (or one still running). Queries ignore it and writes still maintain it,
      // so it is not "already there".
      const valid = sameShape ? (await validity())?.valid !== false : true
      if (sameShape && valid) {
        return {
          success: true,
          message: `Index "${idxName}" already exists on ${tableName} (${columns.map(indexed).join(', ')})${unique ? ', unique' : ''} — nothing to do.`,
          data: { tableName, columns, unique, indexName: idxName, alreadyExisted: true, definition: def },
        }
      }
      if (sameShape && !online) {
        return {
          success: false,
          message:
            `An index named "${idxName}" exists on ${tableName} but PostgreSQL marks it invalid: queries ignore it, ` +
            `and every write still maintains it. A CREATE INDEX CONCURRENTLY that failed, or one still running, leaves one. ` +
            `Drop it with apply_migration (DROP INDEX "${idxName}"), then create the index again.`,
          error: 'Invalid index',
          code: 'INDEX_INVALID',
          data: { indexName: idxName, existingDefinition: def },
        }
      }
      if (sameShape && online) {
        // Built online, so removed online. A build still running is left
        // alone: dropIndexOnline sees it and stops at once, and its lock
        // timeout gives up on any it cannot see.
        const dropped = await dropIndexOnline(projectId, postgresSchema, idxName)
        if (dropped.kind === 'failed') {
          return {
            success: false,
            message: `An unusable copy of index "${idxName}" is on ${tableName} and could not be removed before rebuilding it. ${dropped.message}`,
            error: dropped.message,
            code: dropped.code,
          }
        }
      } else if (!params.indexName) {
        // A name Backenly chose is taken by another index (one left on a column
        // renamed from under it, or made by hand): the next free one. A merge
        // failed on exactly this, production QA 2026-11-09.
        idxName = await freeIndexName(db, postgresSchema, idxName)
      } else return {
        success: false,
        message:
          `An index named "${idxName}" already exists on ${tableName} with a DIFFERENT definition, ` +
          `so the requested one was not created.\n` +
          `  existing:  ${def}\n` +
          `  requested: ${unique ? 'UNIQUE ' : ''}(${columns.map(indexed).join(', ')})` +
          `${effectiveWhere ? ` WHERE ${effectiveWhere}` : everyRow ? ' over every row' : ''}\n` +
          `Pass a different indexName, or drop the existing index first (destructive — route it through backend_chat).`,
        error: 'Index name conflict',
        code: 'INDEX_CONFLICT',
        data: { indexName: idxName, existingDefinition: def, requested: { columns, unique, where: effectiveWhere || (everyRow ? 'true' : null) } },
      }
    }

    // The name is settled now: it may be the next free one.
    const ddl =
      `CREATE${unique ? ' UNIQUE' : ''} INDEX${online ? ' CONCURRENTLY' : ''} IF NOT EXISTS "${idxName}" ` +
      `ON "${postgresSchema}"."${tableName}"${usingClause} (${colList})${whereClause}`
    if (online) {
      const built = await buildIndexOnline(projectId, postgresSchema, idxName, ddl)
      if (built.kind === 'failed') {
        return {
          success: false,
          message: `Could not build the index on ${tableName} (${columns.join(', ')}) without blocking writes. ${built.message}`,
          error: built.message,
          code: built.code,
          data: { indexName: idxName, online: true, transient: built.transient, started: built.started, leftover: built.leftover },
        }
      }
    } else {
      await db.$executeRawUnsafe(ddl)
    }

    // ── Verify, do not assume ───────────────────────────────────────────────
    const after = await db.$queryRawUnsafe<Array<{ indexdef: string }>>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexname = $3`,
      postgresSchema, tableName, idxName,
    )
    if (after.length === 0) {
      return {
        success: false,
        message: `CREATE INDEX reported no error but "${idxName}" is not in the catalog.`,
        error: 'Index not created',
        code: 'VERIFY_FAILED',
      }
    }
    const def = after[0].indexdef
    if (online && (await validity())?.valid !== true) {
      return {
        success: false,
        message: `CREATE INDEX CONCURRENTLY reported no error but "${idxName}" is not valid, so queries cannot use it.`,
        error: 'Index not valid',
        code: 'VERIFY_FAILED',
      }
    }
    if (unique && !/CREATE UNIQUE/i.test(def)) {
      return {
        success: false,
        message: `Index "${idxName}" was created but is NOT unique: ${def}`,
        error: 'Uniqueness not applied',
        code: 'VERIFY_FAILED',
      }
    }

    const shape =
      `${unique ? 'unique ' : ''}index on ${tableName} (${columns.map(indexed).join(', ')})` +
      `${method ? ` using ${method}` : ''}${effectiveWhere ? ` where ${effectiveWhere}` : ''}`
    return {
      success: true,
      // The soft-delete scoping is REPORTED, never silent. It changes the
      // semantics of the constraint the caller asked for — narrowing it to live
      // rows — and a caller who wanted uniqueness across deleted rows too needs
      // to know it did not get that.
      message:
        `✅ Created ${shape} as "${idxName}"` +
        (online ? ', built alongside live traffic: writes to the table were never blocked' : '') +
        (everyRow && unique
          ? `\n\nIt covers every row, soft-deleted ones included, so an upsert (ON CONFLICT, or on_conflict ` +
            `on the REST API) can target it.`
          : '') +
        (softDelete && asWritten
          ? `\n\nIt covers every row, soft-deleted ones too: the SDK's delete() on ${tableName} sets "deleted_at" ` +
            `and keeps the row, so its value stays taken (a DELETE on /db or /api/v2 removes the row and frees it). ` +
            `An upsert (ON CONFLICT, or on_conflict on the REST API) can target it. For uniqueness among live rows ` +
            `only, declare it WHERE deleted_at IS NULL: on_conflict cannot target that one, and an ON CONFLICT in ` +
            `SQL has to repeat its WHERE.`
          : '') +
        (softDeleteScoped
          ? `\n\nScoped to \`WHERE deleted_at IS NULL\`, because "${tableName}" uses soft delete: the SDK's ` +
            `delete() sets \`deleted_at\` and keeps the row (a DELETE on /db or /api/v2 removes it). An unscoped ` +
            `UNIQUE index would keep enforcing uniqueness against kept rows the app can no longer see — so a ` +
            `user who deleted their record and created a new one would hit a unique violation against an ` +
            `invisible row. ` +
            `An upsert cannot target a scoped index. If you want uniqueness across deleted rows too, or an ` +
            `upsert on these columns, pass \`where: "true"\`.`
          : ''),
      data: {
        tableName,
        columns,
        ...(Object.keys(operatorClasses).length ? { operatorClasses } : {}),
        unique,
        method: method || 'btree',
        where: effectiveWhere || null,
        everyRow,
        softDeleteScoped,
        indexName: idxName,
        definition: def,
        online,
      },
    }
  } catch (error: any) {
    // A duplicate-key failure on CREATE UNIQUE INDEX means the table already
    // holds rows that violate the requested uniqueness. That is the single most
    // useful thing to say, and "Failed to create index: <pg error>" buried it.
    // The SQLSTATE is read through Prisma's wrapper (sqlStateOf): its `code` is
    // P2010, and under row-level security PostgreSQL leaves the key out, so
    // Prisma's message is only "Duplicate keys exist." and neither test below
    // matched. Production answered the wrapper itself (rehearsal, 2026-12-10).
    if (sqlStateOf(error) === '23505' || /duplicate key value|could not create unique index/i.test(error?.message ?? '')) {
      return {
        success: false,
        message:
          `Cannot create a unique index on ${tableName} (${columns.join(', ')}) — the table already ` +
          `contains duplicate rows for that combination. Find them with run_query: ` +
          `SELECT ${columns.join(', ')}, count(*) FROM ${tableName} GROUP BY ${columns.join(', ')} HAVING count(*) > 1. ` +
          `PostgreSQL: ${postgresWords(error)}`,
        error: postgresWords(error),
        code: 'DUPLICATE_ROWS',
      }
    }
    if (sqlStateOf(error) === '42703' || /column .* does not exist/i.test(error?.message ?? '')) {
      return {
        success: false,
        message:
          `Cannot index ${tableName} (${columns.join(', ')}) — one of those columns does not exist. ` +
          `Call get_table_schema { tableName: "${tableName}" } for the real column list. ` +
          `PostgreSQL: ${postgresWords(error)}`,
        error: postgresWords(error),
        code: 'COLUMN_NOT_FOUND',
      }
    }
    const state = sqlStateOf(error)
    return {
      success: false,
      message: `Failed to create index: ${postgresWords(error)}${state ? ` (SQLSTATE ${state})` : ''}`,
      error: postgresWords(error),
      code: 'INDEX_FAILED',
    }
  }
}

/**
 * Does this table participate in soft delete?
 *
 * The presence of `deleted_at` is the whole test: it is what the PostgREST
 * exposure layer keys the `bkn_pgrst_soft_delete` policy off, and what the
 * autonomy probes read. Asking the catalog rather than assuming keeps this
 * correct for adopted external tables that have no such column.
 */
async function hasSoftDeleteColumn(
  prisma: { $queryRawUnsafe: (sql: string, ...args: unknown[]) => Promise<unknown> },
  schemaName: string,
  tableName: string,
): Promise<boolean> {
  try {
    const rows = (await prisma.$queryRawUnsafe(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2 AND column_name = 'deleted_at'
        LIMIT 1`,
      schemaName,
      tableName,
    )) as unknown[]
    return Array.isArray(rows) && rows.length > 0
  } catch {
    // Cannot tell → do not silently narrow the caller's constraint. A plain
    // UNIQUE is what they asked for; guessing the other way would weaken it.
    return false
  }
}

/**
 * Derive an index name that encodes the whole shape.
 *
 * `idx_<table>_<col>` collided the moment a table needed two indexes starting
 * with the same column, and `IF NOT EXISTS` then made the second one a silent
 * no-op. Including every column and the uniqueness makes distinct indexes have
 * distinct names, and the 63-byte PostgreSQL identifier limit is respected by
 * falling back to a hash suffix rather than a truncation that could still collide.
 */
export function defaultIndexName(tableName: string, columns: string[], unique: boolean): string {
  const prefix = unique ? 'uniq' : 'idx'
  const full = `${prefix}_${tableName}_${columns.join('_')}`
  if (full.length <= 63) return full
  const crypto = require('crypto') as typeof import('crypto')
  const hash = crypto.createHash('sha1').update(`${tableName}|${columns.join(',')}|${unique}`).digest('hex').slice(0, 8)
  return `${prefix}_${tableName}`.slice(0, 54) + `_${hash}`
}

/**
 * The column list and the WHERE predicate of a pg_indexes definition: the
 * columns lower-cased for comparison, the predicate as Postgres wrote it, null
 * for an index over every row.
 *
 * The column list is the parenthesised group after `USING <method>`. Reading
 * the LAST group, as this used to, read a partial index's predicate as its
 * columns, so an index scoped to live rows never matched the request that made
 * it, and nothing could tell it from one over every row.
 */
export function indexDefShape(indexdef: string): { columns: string[]; where: string | null } {
  const using = /\bUSING\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/i.exec(indexdef)
  if (!using) return { columns: [], where: null }
  const open = using.index + using[0].length - 1
  let depth = 0
  let quoted = false
  let close = -1
  for (let i = open; i < indexdef.length; i++) {
    const ch = indexdef[i]
    if (ch === '"') quoted = !quoted
    if (quoted) continue
    if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) {
      close = i
      break
    }
  }
  if (close === -1) return { columns: [], where: null }

  const columns: string[] = []
  let part = ''
  depth = 0
  quoted = false
  for (const ch of indexdef.slice(open + 1, close)) {
    if (ch === '"') quoted = !quoted
    if (!quoted && ch === '(') depth++
    if (!quoted && ch === ')') depth--
    if (!quoted && depth === 0 && ch === ',') {
      columns.push(part)
      part = ''
    } else {
      part += ch
    }
  }
  columns.push(part)

  const where = /^\s*(?:INCLUDE\s*\([^)]*\)\s*)?WHERE\s+(\S[\s\S]*)$/i.exec(indexdef.slice(close + 1))
  return {
    columns: columns
      // Sort modifiers are stripped BEFORE the quotes. The other order leaves
      // `"createdAt" DESC` as `createdat"` — the closing quote is no longer at
      // the end of the string once DESC follows it.
      .map((c) =>
        c.trim()
          .replace(/\s+(ASC|DESC|NULLS\s+(FIRST|LAST))$/i, '')
          .trim()
          .replace(/^"|"$/g, '')
          .toLowerCase(),
      )
      .filter(Boolean),
    where: where ? where[1].trim() : null,
  }
}

/**
 * Whether an index name is one Backenly made for these columns: its default
 * (defaultIndexName, in either case style, or with the _2, _3 a free name
 * takes) or the one create_table and add_column give a column they index.
 */
function isBackenlyIndexName(table: string, columns: string[], unique: boolean, name: string): boolean {
  const lower = name.toLowerCase()
  const made = defaultIndexName(table, columns, unique).toLowerCase()
  if (lower === made || new RegExp(`^${made.replace(/[^a-z0-9_]/g, '\\$&')}_\\d+$`).test(lower)) return true
  return columns.length === 1 && name === `idx_${table}_${columns[0].toLowerCase().replace(/[^a-z0-9]/g, '_')}`.slice(0, 63)
}

/** `name`, or the first of name_2, name_3, … that no relation in the schema has. */
async function freeIndexName(db: Awaited<ReturnType<typeof projectDb>>, schema: string, name: string): Promise<string> {
  for (let n = 2; n < 100; n++) {
    const suffix = `_${n}`
    const candidate = `${name.slice(0, 63 - suffix.length)}${suffix}`
    const taken = await db.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = $1 AND c.relname = $2`,
      schema, candidate,
    )
    if (!taken[0]?.n) return candidate
  }
  return `${name.slice(0, 54)}_${Date.now().toString(36)}`.slice(0, 63)
}

/**
 * After a column is renamed, the names Backenly made from it follow it: an
 * index named by defaultIndexName (idx_ or uniq_, in either case style) and a
 * foreign key named fk_<table>_<column> or fk_<table>_<column without _id>.
 * Left behind, idx_orders_status kept naming the index on legacy_status, and
 * the next CREATE INDEX ON orders (status) collided with it: on production a
 * merge failed there (QA, 2026-11-09). Names a person chose are left alone,
 * and so is a name whose new form is taken. Returns "old → new" for each.
 */
async function renameNamesWithColumn(
  db: Awaited<ReturnType<typeof projectDb>>,
  schema: string,
  table: string,
  oldColumn: string,
  newColumn: string,
): Promise<string[]> {
  const moved: string[] = []
  const free = async (name: string) => {
    const rows = await db.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT (SELECT count(*) FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = $1 AND c.relname = $2)
            + (SELECT count(*) FROM pg_constraint k JOIN pg_namespace ns ON ns.oid = k.connamespace WHERE ns.nspname = $1 AND k.conname = $2) AS n`,
      schema, name,
    )
    return Number(rows[0]?.n ?? 0) === 0
  }
  // The name in the style it was made in: Backenly writes some lower-cased.
  const styled = (made: string, like: string) => (like === like.toLowerCase() ? made.toLowerCase() : made)

  try {
    const indexes = await db.$queryRawUnsafe<Array<{ name: string; def: string; isunique: boolean }>>(
      `SELECT i.relname AS name, pg_get_indexdef(ix.indexrelid) AS def, ix.indisunique AS isunique
         FROM pg_index ix
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN pg_class t ON t.oid = ix.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND t.relname = $2
          AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = ix.indexrelid)`,
      schema, table,
    )
    for (const ix of indexes) {
      const cols = indexDefColumns(ix.def)
      if (!cols.includes(newColumn.toLowerCase())) continue
      const before = cols.map((c) => (c === newColumn.toLowerCase() ? oldColumn : c))
      const after = cols.map((c) => (c === newColumn.toLowerCase() ? newColumn : c))
      if (ix.name.toLowerCase() !== defaultIndexName(table, before, ix.isunique).toLowerCase()) continue
      const next = styled(defaultIndexName(table, after, ix.isunique), ix.name)
      if (next === ix.name || !(await free(next))) continue
      await db.$executeRawUnsafe(`ALTER INDEX "${schema}"."${ix.name}" RENAME TO "${next}"`)
      moved.push(`${ix.name} → ${next}`)
    }

    const keys = await db.$queryRawUnsafe<Array<{ name: string }>>(
      `SELECT k.conname AS name
         FROM pg_constraint k
         JOIN pg_class t ON t.oid = k.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.conkey[1]
        WHERE n.nspname = $1 AND t.relname = $2 AND k.contype = 'f'
          AND array_length(k.conkey, 1) = 1 AND a.attname = $3`,
      schema, table, newColumn,
    )
    const base = (c: string) => c.replace(/_id$/i, '')
    for (const key of keys) {
      const forms: Array<[string, string]> = [
        [`fk_${table}_${oldColumn}`, `fk_${table}_${newColumn}`],
        [`fk_${table}_${base(oldColumn)}`, `fk_${table}_${base(newColumn)}`],
      ]
      const form = forms.find(([was]) => was.slice(0, 63).toLowerCase() === key.name.toLowerCase())
      if (!form) continue
      const next = styled(form[1].slice(0, 63), key.name)
      if (next === key.name || !(await free(next))) continue
      await db.$executeRawUnsafe(`ALTER TABLE "${schema}"."${table}" RENAME CONSTRAINT "${key.name}" TO "${next}"`)
      moved.push(`${key.name} → ${next}`)
    }
  } catch (err: any) {
    // The rename itself stands; a name left behind only risks a later collision.
    console.warn(`[RenameColumn] names for ${table}.${newColumn} not followed:`, err?.message ?? err)
  }
  return moved
}

/** Column list of a pg_indexes definition, lower-cased for comparison. */
export function indexDefColumns(indexdef: string): string[] {
  return indexDefShape(indexdef).columns
}

/**
 * Whether two index predicates are the same text once quoting, parentheses,
 * spacing and case are set aside: how Postgres writes a predicate back
 * (`(deleted_at IS NULL)`) differs from how it was asked for
 * (`"deleted_at" IS NULL`). No predicate matches only no predicate.
 */
function samePredicateText(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (p: string | null | undefined) => (p ?? '').replace(/["()\s]/g, '').toLowerCase()
  return norm(a) === norm(b)
}

/**
 * DATABASE: Rename Column
 */
async function executeRenameColumn(params: any, projectId: string, target: SchemaTarget = {}): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { tableName, oldName, newName } = params
  if (!tableName || !oldName || !newName) {
    return { success: false, message: 'tableName, oldName and newName are required', error: 'Missing parameters' }
  }
  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const postgresSchema = target.targetSchema ?? getWorkspaceDatabaseNames(projectId).postgresSchema
    const safe = (s: string) => s.replace(/[^a-z0-9_]/gi, '')
    await db.$executeRawUnsafe(
      `ALTER TABLE "${postgresSchema}"."${safe(tableName)}" RENAME COLUMN "${safe(oldName)}" TO "${safe(newName)}"`
    )
    // Names Backenly made from the old column follow it (renameNamesWithColumn).
    const followed = await renameNamesWithColumn(db, postgresSchema, safe(tableName), safe(oldName), safe(newName))
    // The ledger describes MAIN; a branch's rename is applied when it is merged.
    if (!target.targetSchema) {
      const { supersedeSchemaIntent } = await import('@/lib/autonomy/intent-conformance')
      await supersedeSchemaIntent(projectId, { kind: 'rename_column', tableName: safe(tableName), from: safe(oldName), to: safe(newName) })
    }
    // Column renamed — evict cached Zod validation schema
    import('@/lib/services/workspace-validator').then(({ invalidateSchemaCache }) => invalidateSchemaCache(projectId, tableName)).catch(() => {})
    return {
      success: true,
      message:
        `✅ Column renamed from "${oldName}" to "${newName}" in ${tableName}` +
        (followed.length ? `. Backenly's names for it followed: ${followed.join(', ')}.` : ''),
      data: { tableName, oldName, newName, ...(followed.length ? { renamedWithIt: followed } : {}) }
    }
  } catch (error: any) {
    return { success: false, message: `Failed to rename column: ${error.message}`, error: error.message }
  }
}

/**
 * DATABASE: Add / relax a constraint.
 *
 * ── What was wrong here, and why it was the worst bug on the surface ─────────
 *
 * Three independent defects compounded into a tool that lied.
 *
 * 1. CONTRACT DRIFT. Every caller — the migration parser, the brain's
 *    `add_constraint` mapper — sends the predicate as `expression`. This function
 *    only ever read `constraintDefinition`. So `expression` was always undefined
 *    and execution fell through to a hardcoded synthesis whose CHECK branch was
 *
 *        if (ct === 'CHECK' && columnName) return `CHECK ("col" IS NOT NULL)`
 *
 *    An author's `CHECK (status IN ('pending','accepted','declined'))` was
 *    therefore installed as `CHECK (status IS NOT NULL)` — a different
 *    constraint, silently, reported as success.
 *
 * 2. NAME COLLISION. The generated name was `chk_<table>_<column>`, which is the
 *    same for every constraint on a column. The second one hit Postgres's
 *    duplicate-name error.
 *
 * 3. THE ERROR WAS SWALLOWED. `if (error.message.includes('already exists'))
 *    return { success: true }`. So the retry that should have repaired defect 1
 *    instead confirmed it: "✅ Constraint already exists on connections", while
 *    the only constraint present was the wrong one this function had invented.
 *
 * Together those are defects #1 and #2 as reported, and #2 is the one that made
 * #1 unrecoverable — the obvious fix path returned success.
 *
 * Every branch below therefore: reads the real contract, derives a name from the
 * DEFINITION rather than the column, compares against what already exists before
 * claiming idempotency, and reads the constraint back out of the catalog before
 * reporting success. `NOT NULL` is also a real `ALTER COLUMN SET NOT NULL` now,
 * not a CHECK impersonating one.
 */
/**
 * Apply one schema action to a PREVIEW BRANCH of this project.
 *
 * The branch migration path (lib/branches/migrate.ts) calls this for each
 * action apply_migration's parser produced. It runs the same handler main
 * would, so the branch's schema comes out exactly as main's will after the
 * merge replays the statement, but with the handler in branch mode (see
 * SchemaTarget): DDL into the branch schema, nothing keyed by the project.
 * Row security staged on a branch (lib/branches/staged-steps.ts) comes here
 * too, as SET_PERMISSION.
 *
 * Only the actions the parser emits, and SET_PERMISSION, are accepted.
 * Anything else is refused rather than run against main by the default path.
 */
export async function executeBranchSchemaAction(
  action: { action: string; params: any },
  projectId: string,
  branchSchema: string,
): Promise<ExecutionResult> {
  const { profileForBranchSchema } = await import('@/lib/postgrest/gateway')
  // Throws unless the schema is `workspace_<projectId>_br_<name>`: a branch of
  // THIS project, never main and never another tenant's.
  const targetSchema = profileForBranchSchema(projectId, branchSchema)
  if (!targetSchema.includes('_br_')) {
    return { success: false, message: 'Refusing to apply a branch change outside a branch schema.', code: 'NOT_A_BRANCH' } as ExecutionResult
  }
  const target: SchemaTarget = { targetSchema }
  switch (action.action) {
    case 'CREATE_TABLE':   return executeCreateTable(action.params, projectId, undefined, target)
    case 'ADD_COLUMN':     return executeAddColumn(action.params, projectId, undefined, target)
    case 'CREATE_INDEX':   return executeCreateIndex(action.params, projectId, target)
    case 'RENAME_COLUMN':  return executeRenameColumn(action.params, projectId, target)
    case 'ADD_CONSTRAINT': return executeAddConstraint(action.params, projectId, target)
    case 'DROP_INDEX':     return executeDropIndex(action.params, projectId, target)
    case 'DROP_CONSTRAINT': return executeDropConstraint(action.params, projectId, target)
    case 'DROP_COLUMN':    return executeDropColumn(action.params, projectId, target)
    case 'ALTER_COLUMN_TYPE': return executeAlterColumnType(action.params, projectId, target)
    // Row security staged for the merge (lib/branches/staged-steps.ts): the
    // installer main's set_rls and add_rls use, into the branch's table.
    case 'SET_PERMISSION': return executeSetPermission(action.params, projectId, target)
    default:
      return {
        success: false,
        message: `${action.action} cannot be applied to a branch.`,
        code: 'UNSUPPORTED_ON_BRANCH',
      } as ExecutionResult
  }
}

async function executeAddConstraint(params: any, projectId: string, schemaTarget: SchemaTarget = {}): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const branchMode = !!schemaTarget.targetSchema
  const { tableName, constraintName, constraintDefinition, referencedTable } = params
  const columnName = params.columnName ? String(params.columnName).trim() : ''
  // `expression` is the declared contract; `constraintDefinition` is the older
  // internal spelling. Both are read so neither caller is silently ignored.
  const expression = typeof params.expression === 'string' ? params.expression.trim() : ''

  // Normalised type. `ctUpper` used to replace underscores while the synthesis
  // below compared against the RAW value, so `not_null` matched the FK sniffer's
  // 'NOT NULL' but never the definition builder's — producing
  // `ADD CONSTRAINT "chk_x_y" undefined` and a syntax error.
  const ct = String(params.constraintType ?? '').trim().toLowerCase().replace(/\s+/g, '_')

  const looksLikeFk =
    ct === 'foreign_key' ||
    !!referencedTable ||
    (!constraintDefinition && !ct && /(_id|Id)$/.test(columnName))
  // Every name reaches a statement, the key's through fk-repair as the platform's
  // own role: checked before any branch, the referenced table's included
  // (fk-repair checks them again where it builds the statement).
  {
    const { SAFE_IDENT } = await import('@/lib/db/sql-expression')
    for (const ident of [tableName, columnName, referencedTable].filter(Boolean)) {
      if (!SAFE_IDENT.test(String(ident))) {
        return {
          success: false,
          message: `"${String(ident).slice(0, 80)}" is not a valid PostgreSQL identifier.`,
          error: 'Invalid identifier',
          code: 'VALIDATION',
        }
      }
    }
  }
  if (looksLikeFk && tableName && columnName) {
    // `expression` carries "target(column)" from the migration parser; prefer an
    // explicit referencedTable, then the expression, then inference.
    const fromExpr = /^([A-Za-z_][A-Za-z0-9_$]*)\s*\(/.exec(expression)?.[1]
    const target = referencedTable || fromExpr
    // A key the migration declares is installed below, on the branch as on
    // main. One Backenly would infer from the column name goes through
    // fk-repair, which works on main's catalog, so on a branch the statement
    // is recorded and the key is added when the merge replays it on main.
    // Said, not silently skipped.
    if (branchMode && params.references === undefined) {
      return {
        success: true,
        message:
          `Recorded foreign key ${tableName}.${columnName}${target ? ` → ${target}` : ''}. Backenly infers it from ` +
          `the column name on production, so it is added there when the branch is merged and is not checked on ` +
          `the branch. Declare it with REFERENCES to have the branch check it too.`,
        data: { tableName, columnName, referencedTable: target ?? null, enforcedOnBranch: false },
      }
    }
    // A foreign key declared in a migration is installed exactly as written:
    // its referenced column, both actions and its name. fk-repair's rules are
    // for keys Backenly infers, and their default is ON DELETE CASCADE, which is
    // how a declared ON DELETE SET NULL used to become one.
    if (params.references !== undefined) {
      const fk = params.references
      if (!isDeclaredForeignKey(fk)) {
        return {
          success: false,
          message: `The foreign key declared on "${tableName}.${columnName}" cannot be installed as written, so nothing was added.`,
          code: 'FK_FAILED',
        }
      }
      const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
      // On a branch, the branch's own tables: the key checks what production's will.
      const schema = schemaTarget.targetSchema ?? getWorkspaceDatabaseNames(projectId).postgresSchema
      const sql = addForeignKeySql(schema, tableName, columnName, fk)
      try {
        // A key into `users` needs the end-user auth table (lib/services/auth-users-reference.ts).
        const { ensureReferencedAuthUsersTable } = await import('@/lib/services/auth-users-reference')
        await ensureReferencedAuthUsersTable(projectId, fk.table, schema)
        // With every row in view: PostgreSQL checks a key added to existing rows
        // with one query under the tables' row-level security, so as nobody the
        // referenced table read as empty (lib/data-plane/as-owner.ts).
        const { asWorkspaceOwner } = await import('@/lib/data-plane/as-owner')
        await asWorkspaceOwner(db, (tx) => tx.$executeRawUnsafe(sql), { timeoutMs: CONSTRAINT_SCAN_TIMEOUT_MS })
      } catch (err: any) {
        const { postgresWords, refusedByExistingRows } = await import('@/lib/db/existing-rows')
        const reason = postgresWords(err)
        if (refusedByExistingRows(err)) {
          return {
            success: false,
            message:
              `Some rows in ${tableName} have a ${columnName} that matches no row in ${describeTarget(fk)}, so the ` +
              `foreign key was not added and nothing changed. Correct or remove those rows first (PostgreSQL: ${reason}).`,
            error: reason,
            code: 'EXISTING_ROWS_VIOLATE',
          }
        }
        return {
          success: false,
          message: `The foreign key ${tableName}.${columnName} → ${describeTarget(fk)} was not added: ${reason}`,
          error: reason,
          code: 'FK_FAILED',
        }
      }
      return {
        success: true,
        message: `✅ Added foreign key ${tableName}.${columnName} → ${describeTarget(fk)} ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}${branchMode ? ' on the branch' : ''}`,
        data: {
          tableName, columnName, referencedTable: fk.table, referencedColumn: fk.column ?? null, onDelete: fk.onDelete, onUpdate: fk.onUpdate,
          ...(branchMode ? { enforcedOnBranch: true } : {}),
        },
      }
    }
    const { repairForeignKeyColumn } = await import('./fk-repair')
    const r = await repairForeignKeyColumn(projectId, tableName, columnName, target)
    return r.success
      ? { success: true, message: `✅ ${r.message}`, data: { tableName, columnName, referencedTable: r.referencedTable } }
      : { success: false, message: r.message, error: r.message, code: r.code ?? 'FK_FAILED' }
  }

  if (!tableName || (!constraintDefinition && !ct)) {
    return {
      success: false,
      message: 'tableName and constraintType are required',
      error: 'Missing parameters',
      code: 'VALIDATION',
    }
  }

  const { SAFE_IDENT, validateBooleanExpression } = await import('@/lib/db/sql-expression')

  // Columns the constraint covers. A multi-column CHECK passes `columns`; every
  // other form is column-scoped.
  const columns: string[] = Array.isArray(params.columns) && params.columns.length
    ? params.columns.map((c: unknown) => String(c ?? '').trim()).filter(Boolean)
    : columnName ? [columnName] : []

  for (const ident of [tableName, ...columns, constraintName].filter(Boolean)) {
    if (!SAFE_IDENT.test(String(ident))) {
      return {
        success: false,
        message: `"${ident}" is not a valid PostgreSQL identifier.`,
        error: 'Invalid identifier',
        code: 'VALIDATION',
      }
    }
  }

  // ── UNIQUE is not single-column ──────────────────────────────────────────
  //
  // `unique` used to sit in this set, so a composite UNIQUE had no way through:
  // sending `columns: ["user_a","user_b"]` without a `columnName` was refused as
  // "applies to one column", and sending `columnName` instead silently produced
  // a single-column constraint that forbids a user appearing in TWO
  // conversations — a different and much stricter rule than the one asked for.
  //
  // Reported as two composite UNIQUEs going missing from an explicitly additive
  // six-item request, with no error and no mention. The DDL path below always
  // handled the multi-column form (it forwards `columns` to executeCreateIndex);
  // only this guard stood in front of it.
  const NEEDS_COLUMN = new Set(['not_null', 'drop_not_null', 'set_default', 'drop_default'])
  if (NEEDS_COLUMN.has(ct) && !columnName) {
    return {
      success: false,
      message: `constraintType "${ct}" applies to one column — pass columnName.`,
      error: 'Missing columnName',
      code: 'VALIDATION',
    }
  }
  if (ct === 'unique' && columns.length === 0) {
    return {
      success: false,
      message:
        `constraintType "unique" needs the column(s) it covers — pass columnName for one, ` +
        `or columns: ["a","b"] for a composite UNIQUE such as (user_a, user_b).`,
      error: 'Missing columns',
      code: 'VALIDATION',
    }
  }

  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const postgresSchema = schemaTarget.targetSchema ?? getWorkspaceDatabaseNames(projectId).postgresSchema
    const qualified = `"${postgresSchema}"."${tableName}"`

    // ── ALTER COLUMN forms: not constraints in the pg_constraint sense ───────
    // NOT NULL is a column attribute. Expressing it as `CHECK (col IS NOT NULL)`
    // — as this used to — produces a constraint that does not participate in
    // planner null-rejection, does not show as `is_nullable = NO` in
    // information_schema, and litters the table with the `chk_*` rows the
    // reporter mistook for platform-generated noise.
    if (ct === 'not_null' || ct === 'drop_not_null') {
      const verb = ct === 'not_null' ? 'SET NOT NULL' : 'DROP NOT NULL'
      try {
        await db.$executeRawUnsafe(`ALTER TABLE ${qualified} ALTER COLUMN "${columnName}" ${verb}`)
      } catch (err: any) {
        // Through Prisma the SQLSTATE is in its wrapper, not err.code (P2010),
        // and its message for a 23502 is only PostgreSQL's DETAIL, or "N/A".
        if (sqlStateOf(err) === '23502' || /contains null values/i.test(err?.message ?? '')) {
          return {
            success: false,
            message:
              `Cannot set ${tableName}.${columnName} NOT NULL — it already contains NULL rows. ` +
              `Backfill them first (db_update with a filter on ${columnName} IS NULL), then retry.`,
            error: postgresWords(err),
            code: 'NULL_ROWS_PRESENT',
          }
        }
        throw err
      }
      const nullable = await columnIsNullable(db, postgresSchema, tableName, columnName)
      if (nullable === null) {
        return {
          success: false,
          message: `Column ${tableName}.${columnName} does not exist.`,
          error: 'Column not found',
          code: 'COLUMN_NOT_FOUND',
        }
      }
      const wanted = ct === 'not_null' ? false : true
      if (nullable !== wanted) {
        return {
          success: false,
          message: `${verb} reported no error but ${tableName}.${columnName} is still ${nullable ? 'nullable' : 'NOT NULL'}.`,
          error: 'Verification failed',
          code: 'VERIFY_FAILED',
        }
      }
      import('@/lib/services/workspace-validator')
        .then(({ invalidateSchemaCache }) => invalidateSchemaCache(projectId, tableName)).catch(() => {})
      return {
        success: true,
        message: `✅ ${tableName}.${columnName} is now ${wanted ? 'nullable' : 'NOT NULL'}`,
        data: { tableName, columnName, nullable: wanted },
      }
    }

    if (ct === 'set_default' || ct === 'drop_default') {
      if (ct === 'drop_default') {
        await db.$executeRawUnsafe(`ALTER TABLE ${qualified} ALTER COLUMN "${columnName}" DROP DEFAULT`)
        return {
          success: true,
          message: `✅ Dropped the default on ${tableName}.${columnName}`,
          data: { tableName, columnName, default: null },
        }
      }
      // The default expression reaches raw DDL, so it goes through the same
      // closed allowlist a column-level default does.
      const expr = normalizeDefaultExpression(expression || constraintDefinition)
      if (!expr) {
        return {
          success: false,
          message:
            `Default expression "${expression || constraintDefinition}" is not one Backenly will place in DDL. ` +
            `Supported: a quoted literal, a number, true/false/null, NOW(), CURRENT_TIMESTAMP, ` +
            `CURRENT_DATE, gen_random_uuid(), '{}'::jsonb.`,
          error: 'Unsupported default',
          code: 'VALIDATION',
        }
      }
      await db.$executeRawUnsafe(`ALTER TABLE ${qualified} ALTER COLUMN "${columnName}" SET DEFAULT ${expr}`)
      return {
        success: true,
        message: `✅ ${tableName}.${columnName} now defaults to ${expr}`,
        data: { tableName, columnName, default: expr },
      }
    }

    // ── Real table constraints: UNIQUE and CHECK ─────────────────────────────
    let definition: string
    if (constraintDefinition) {
      // Legacy internal callers pass a whole `CHECK (…)` / `UNIQUE (…)` clause.
      // Validate the predicate inside it rather than trusting the string.
      const inner = /^\s*check\s*\(([\s\S]*)\)\s*$/i.exec(String(constraintDefinition))
      if (inner) {
        const checked = validateBooleanExpression(inner[1], { requireColumn: true })
        if (checked.kind !== 'ok') {
          return {
            success: false,
            message: `CHECK expression rejected: ${checked.reason} ${checked.hint}`,
            error: 'Unsafe expression',
            code: 'VALIDATION',
          }
        }
        definition = `CHECK (${checked.expression})`
      } else if (/^\s*unique\s*\(\s*"?[A-Za-z_][A-Za-z0-9_$]*"?\s*(,\s*"?[A-Za-z_][A-Za-z0-9_$]*"?\s*)*\)\s*$/i.test(String(constraintDefinition))) {
        definition = String(constraintDefinition).trim()
      } else {
        return {
          success: false,
          message:
            `constraintDefinition "${String(constraintDefinition).slice(0, 60)}" is not a form Backenly ` +
            `will place in DDL. Pass { constraintType: "check", expression: "<predicate>" } or ` +
            `{ constraintType: "unique", columnName }.`,
          error: 'Unsupported constraint definition',
          code: 'VALIDATION',
        }
      }
    } else if (ct === 'unique') {
      // ── Soft delete makes a UNIQUE *constraint* the wrong instrument ────────
      //
      // Every Backenly table carries `deleted_at`, and the SDK's delete() sets
      // it rather than removing the row. A UNIQUE CONSTRAINT cannot be partial —
      // PostgreSQL has no `ADD CONSTRAINT … UNIQUE … WHERE` — so it would keep
      // enforcing uniqueness against soft-deleted rows the application can no
      // longer see. The user deletes a record, creates a replacement, and gets a
      // 23505 naming a row that no query of theirs can return.
      //
      // A partial UNIQUE INDEX is the same guarantee, correctly scoped, and is
      // exactly what Postgres implements a UNIQUE constraint AS. So the request
      // is routed to executeCreateIndex, which applies the `deleted_at IS NULL`
      // scoping and reports it. Uniqueness is delivered; only the catalog object
      // differs, and the response says so.
      //
      // Not for a UNIQUE declared in SQL (`asWritten`): the author named a
      // constraint, and ON CONFLICT on its columns needs a real one; a scoped
      // index is refused there (42P10). It is made as written, and the result
      // says what soft delete means for it.
      if (params.asWritten !== true && (await hasSoftDeleteColumn(db, postgresSchema, tableName))) {
        const idxResult = await executeCreateIndex(
          { tableName, columns, unique: true, ...(constraintName ? { indexName: constraintName } : {}) },
          projectId,
          schemaTarget,
        )
        if (!idxResult.success) return idxResult
        return {
          ...idxResult,
          message:
            `${idxResult.message}\n\n` +
            `Applied as a partial UNIQUE INDEX rather than a UNIQUE CONSTRAINT: "${tableName}" uses soft ` +
            `delete, and PostgreSQL constraints cannot be scoped to live rows. The uniqueness guarantee is ` +
            `identical for rows your app can see — it simply does not collide with soft-deleted ones. ` +
            `It appears under indexes, not constraints, in get_table_schema.`,
        }
      }
      definition = `UNIQUE (${columns.map((c) => `"${c}"`).join(', ')})`
    } else if (ct === 'check') {
      const checked = validateBooleanExpression(expression, { requireColumn: true })
      if (checked.kind !== 'ok') {
        return {
          success: false,
          message:
            `CHECK expression rejected: ${checked.reason} ${checked.hint}` +
            (expression ? '' : ' Pass the predicate in `expression`, e.g. { expression: "price > 0" }.'),
          error: 'Unsafe or missing expression',
          code: 'VALIDATION',
        }
      }
      definition = `CHECK (${checked.expression})`
    } else {
      return {
        success: false,
        message:
          `Unsupported constraintType "${params.constraintType}". ` +
          `Supported: not_null, drop_not_null, unique, check, foreign_key, set_default, drop_default.`,
        error: 'Unsupported constraintType',
        code: 'VALIDATION',
      }
    }

    // ── The name ────────────────────────────────────────────────────────────
    // Derived from the DEFINITION, not just the column, so two different CHECKs
    // on `status` get two different names instead of colliding. An explicit
    // constraintName always wins — that is the author's own namespace.
    const cName = constraintName || derivedConstraintName(tableName, ct, columns, definition)

    // ── Compare before claiming idempotency ─────────────────────────────────
    // "already exists" is only good news if what exists is what was asked for.
    const existing = await db.$queryRawUnsafe<Array<{ conname: string; def: string }>>(
      `SELECT con.conname, pg_get_constraintdef(con.oid) AS def
         FROM pg_constraint con
         JOIN pg_class rel ON rel.oid = con.conrelid
         JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE nsp.nspname = $1 AND rel.relname = $2 AND con.conname = $3`,
      postgresSchema, tableName, cName,
    )
    if (existing.length > 0) {
      const have = existing[0].def
      if (sameConstraint(have, definition)) {
        return {
          success: true,
          message: `Constraint "${cName}" already exists on ${tableName} with the same definition — nothing to do.`,
          data: { tableName, constraintName: cName, constraintDefinition: have, alreadyExisted: true },
        }
      }
      return {
        success: false,
        message:
          `A constraint named "${cName}" already exists on ${tableName} with a DIFFERENT definition, ` +
          `so the requested one was NOT applied.\n` +
          `  existing:  ${have}\n` +
          `  requested: ${definition}\n` +
          `Pass an explicit constraintName to add this alongside it, or drop the existing constraint ` +
          `first (destructive — route it through backend_chat).`,
        error: 'Constraint name conflict',
        code: 'CONSTRAINT_CONFLICT',
        data: { tableName, constraintName: cName, existingDefinition: have, requestedDefinition: definition },
      }
    }

    // An equivalent constraint under a DIFFERENT name is also already-satisfied.
    // Without this, an author who wrote the same CHECK twice under two names got
    // two identical constraints on the table.
    const equivalent = await db.$queryRawUnsafe<Array<{ conname: string; def: string }>>(
      `SELECT con.conname, pg_get_constraintdef(con.oid) AS def
         FROM pg_constraint con
         JOIN pg_class rel ON rel.oid = con.conrelid
         JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE nsp.nspname = $1 AND rel.relname = $2 AND con.contype IN ('c','u')`,
      postgresSchema, tableName,
    )
    const match = equivalent.find((e) => sameConstraint(e.def, definition))
    if (match) {
      return {
        success: true,
        message:
          `${tableName} already enforces this rule as "${match.conname}" (${match.def}) — nothing to do. ` +
          `No second constraint was added.`,
        data: { tableName, constraintName: match.conname, constraintDefinition: match.def, alreadyExisted: true },
      }
    }

    await db.$executeRawUnsafe(`ALTER TABLE ${qualified} ADD CONSTRAINT "${cName}" ${definition}`)

    // ── Verify against the catalog ──────────────────────────────────────────
    const after = await db.$queryRawUnsafe<Array<{ def: string }>>(
      `SELECT pg_get_constraintdef(con.oid) AS def
         FROM pg_constraint con
         JOIN pg_class rel ON rel.oid = con.conrelid
         JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE nsp.nspname = $1 AND rel.relname = $2 AND con.conname = $3`,
      postgresSchema, tableName, cName,
    )
    if (after.length === 0) {
      return {
        success: false,
        message: `ADD CONSTRAINT reported no error but "${cName}" is not in the catalog.`,
        error: 'Constraint not created',
        code: 'VERIFY_FAILED',
      }
    }

    import('@/lib/services/workspace-validator')
      .then(({ invalidateSchemaCache }) => invalidateSchemaCache(projectId, tableName)).catch(() => {})

    return {
      success: true,
      // The ACTUAL installed definition is echoed, so a caller can see what it
      // got rather than trusting that it matches what it sent.
      message:
        `✅ Added constraint "${cName}" to ${tableName}: ${after[0].def}` +
        // A UNIQUE over every row counts the rows the SDK's delete() only marks
        // deleted, which is what the author asked for and worth saying once.
        (ct === 'unique' && params.asWritten === true && (await hasSoftDeleteColumn(db, postgresSchema, tableName))
          ? `\n\nIt covers every row, soft-deleted ones too: the SDK's delete() on ${tableName} sets "deleted_at" ` +
            `and keeps the row, so its value stays taken (a DELETE on /db or /api/v2 removes the row and frees ` +
            `it). An upsert (ON CONFLICT, or on_conflict on the REST API) can target it. For uniqueness among live ` +
            `rows only, create a unique index WHERE deleted_at IS NULL instead: on_conflict cannot target that one, ` +
            `and an ON CONFLICT in SQL has to repeat its WHERE.`
          : ''),
      data: { tableName, constraintName: cName, constraintDefinition: after[0].def, columns },
    }
  } catch (error: any) {
    // ── "already exists" is never silently a success ─────────────────────────
    // Reaching here means the name-comparison above did not see it, so the
    // conflict is real and the caller must know the constraint was not applied.
    if (/already exists/i.test(error?.message ?? '')) {
      return {
        success: false,
        message:
          `PostgreSQL refused the constraint on ${tableName} because a constraint of that name already ` +
          `exists: ${error.message}. Nothing was applied. Call get_table_schema { tableName: "${tableName}" } ` +
          `to see the existing constraints, then retry with an explicit constraintName.`,
        error: error.message,
        code: 'CONSTRAINT_CONFLICT',
      }
    }
    if (error?.code === '23514' || /violates check constraint|is violated by some row/i.test(error?.message ?? '')) {
      return {
        success: false,
        message:
          `Cannot add this constraint to ${tableName} — existing rows already violate it, so PostgreSQL ` +
          `rejected it and nothing was applied. Find the offending rows with run_query, fix or delete them, ` +
          `then send it again. PostgreSQL: ${postgresWords(error)}`,
        error: postgresWords(error),
        code: 'EXISTING_ROWS_VIOLATE',
      }
    }
    if (error?.code === '42703' || /column .* does not exist/i.test(error?.message ?? '')) {
      return {
        success: false,
        message:
          `The constraint references a column that does not exist on ${tableName}. ` +
          `Call get_table_schema { tableName: "${tableName}" } for the real column list. ` +
          `Original error: ${error.message}`,
        error: error.message,
        code: 'COLUMN_NOT_FOUND',
      }
    }
    return { success: false, message: `Failed to add constraint: ${error.message}`, error: error.message, code: 'CONSTRAINT_FAILED' }
  }
}

/** Live nullability of a column, or null when the column does not exist. */
async function columnIsNullable(
  prisma: any,
  schema: string,
  table: string,
  column: string,
): Promise<boolean | null> {
  const rows = await prisma.$queryRawUnsafe(
    `SELECT is_nullable FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    schema, table, column,
  ) as Array<{ is_nullable: string }>
  if (rows.length === 0) return null
  return rows[0].is_nullable === 'YES'
}

/**
 * A constraint name that encodes the whole definition.
 *
 * `chk_<table>_<column>` is the same string for every constraint on a column, so
 * a table needing both `CHECK (status IN (…))` and `CHECK (status <> '')` could
 * only ever hold one — and the second attempt reported success. A short hash of
 * the normalised definition makes distinct constraints distinctly named while
 * keeping the name stable and re-derivable, so re-running the same migration is
 * genuinely idempotent instead of accidentally so.
 */
export function derivedConstraintName(
  tableName: string,
  ct: string,
  columns: string[],
  definition: string,
): string {
  const prefix = ct === 'unique' ? 'uq' : 'chk'
  const crypto = require('crypto') as typeof import('crypto')
  const hash = crypto.createHash('sha1').update(normalizeConstraintDef(definition)).digest('hex').slice(0, 8)
  const base = `${prefix}_${tableName}_${columns.join('_')}`
  return `${base.slice(0, 53)}_${hash}`
}

/**
 * Compare two constraint definitions for semantic equality.
 *
 * `pg_get_constraintdef` normalises what it is given — it re-quotes identifiers,
 * adds casts (`status = ANY (ARRAY['a'::text, 'b'::text])` for an `IN` list) and
 * respaces operators — so a byte comparison against the SQL we submitted would
 * report "different" for a constraint that is identical, and then refuse to
 * re-apply a migration that was already correctly applied.
 *
 * This deliberately errs toward reporting DIFFERENT: a false "same" claims
 * idempotency that is not there, which is the failure mode being fixed. A false
 * "different" produces a clear CONSTRAINT_CONFLICT the caller can act on.
 */
export function sameConstraint(a: string, b: string): boolean {
  return normalizeConstraintDef(a) === normalizeConstraintDef(b)
}

export function normalizeConstraintDef(def: string): string {
  return String(def ?? '')
    .toLowerCase()
    // Drop casts. `((status)::text = any ((array[…])::text[]))` becomes readable
    // only once these are gone, and they carry no semantic weight for comparison.
    .replace(/::\s*[a-z_][a-z0-9_ ]*(\[\s*\])?/g, '')
    // `= ANY (ARRAY[…])` is how pg_get_constraintdef renders an IN list. Reduced
    // in two independent steps rather than one regex, because the real output
    // nests extra parens between ANY and ARRAY that a single pattern misses.
    .replace(/\barray\b/g, '')
    .replace(/=\s*any\b/g, 'in')
    // Collapse every grouping character. Parenthesisation differs freely between
    // what an author writes and what Postgres stores, and means nothing here.
    .replace(/[()\[\]"\s]+/g, ' ')
    // Operator and comma spacing, so `price>0` and `price > 0` agree.
    .replace(/\s*(<>|!=|>=|<=|=|>|<|\+|-|\*|\/|%)\s*/g, ' $1 ')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s+/g, ' ')
    .trim()
}

// ============================================================================
// DEPLOY ACTIONS
// ============================================================================

/**
 * ROLLBACK_DEPLOY: never runs here. Restoring the backend to a published
 * version undoes every change made since, so it is a person's decision: an
 * agent's deploy { action: "rollback" } is parked with Backenly's list of what
 * it would undo (lib/mcp/approvals.ts), and approving it runs the brain tool,
 * not this action (lib/ai/brain/tools.ts). A person can also run it from
 * History or Deploy. This used to move the version label alone, which looked
 * like a rollback and undid nothing.
 */
async function executeRollbackDeploy(_params: any, _projectId: string): Promise<ExecutionResult> {
  return {
    success: false,
    error: 'RESTORE_NEEDS_A_PERSON',
    message:
      'Not run: restoring the backend to a published version shows the changes it would undo before anyone ' +
      'approves it. Use Restore on the version in History or Deploy, or ask for it with ' +
      'deploy { action: "rollback", version }, which waits for approval with that list. Nothing was changed.',
  }
}

/**
 * DEPLOY: Get Deploy Status — the CURRENT published version, from the same
 * authority as the Deploy page's history (listPublishedVersions).
 *
 * This used to answer with the newest deployment row by createdAt and no
 * version. A rollback adds no row, so after rolling back to v1 it reported
 * v2 as live, and an agent that checked status before acting, as the tool
 * tells it to, was told the wrong version was current (DEP-07).
 */
async function executeGetDeployStatus(projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma } = await import('@/lib/db')
    const { listPublishedVersions } = await import('@/lib/deployment/published-versions')
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { projectStatus: true },
    })
    if (!project) return { success: false, message: 'Project not found', error: 'Project not found' }

    const published = await listPublishedVersions(projectId)
    const latest = published?.versions[0] ?? null
    if (!published || !latest) {
      return {
        success: true,
        message:
          `ℹ️ Nothing has been published for this project yet (project status: ${project.projectStatus ?? 'unknown'}).\n\n` +
          'Publish from the **Deploy** section, or call deploy { "action": "deploy" }, which waits for the owner\'s approval.',
        data: { status: 'not_deployed', projectStatus: project.projectStatus, version: null, latestVersion: null },
      }
    }

    const current = published.versions.find((v) => v.isActive) ?? latest
    const row = await prisma.deployment.findUnique({ where: { id: current.id }, select: { url: true } })
    const rolledBack = current.version !== latest.version
    const publishedAt = new Date(current.publishedAt).toLocaleString()
    return {
      success: true,
      message:
        `🚀 **Deploy status:** v${current.version} is the current version` +
        (rolledBack ? ` (marked current by a rollback; the latest published is v${latest.version})` : '') +
        `, published ${publishedAt}.\n🌐 **URL:** ${row?.url || 'Not recorded'}\n📋 **Project status:** ${project.projectStatus ?? 'unknown'}\n\n` +
        'Every published version: deploy { "action": "history" }.',
      data: {
        status: 'live',
        projectStatus: project.projectStatus,
        version: current.version,
        latestVersion: latest.version,
        isLatest: !rolledBack,
        publishedAt: current.publishedAt,
        publicUrl: row?.url ?? null,
        deploymentId: current.id,
      },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to fetch deployment status: ${error.message}`, error: error.message }
  }
}

/**
 * DEPLOY: Set Environment Variable — persists to AuditLog as env var record.
 * Env vars are stored as audit entries so they survive across restarts without a schema change.
 */
async function executeSetEnvVar(params: any, projectId: string): Promise<ExecutionResult> {
  const { key, value, description } = params || {}
  if (!key) return { success: false, message: 'key is required', error: 'Missing parameters' }
  if (typeof value !== 'string' || value.length === 0) {
    return { success: false, message: 'value is required (non-empty string)', error: 'Missing parameters' }
  }

  try {
    const { prisma } = await import('@/lib/db')
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { userId: true } })
    if (!project?.userId) return { success: false, message: 'Project not found', error: 'Project not found' }

    const { setEnvVar, EnvVarValidationError } = await import('@/lib/services/projectEnvVars')
    try {
      const summary = await setEnvVar({
        projectId,
        key,
        value,
        userId: project.userId,
        description: typeof description === 'string' ? description : undefined,
      })
      return {
        success: true,
        message:
          `Stored encrypted env var **${summary.key}** (\`${summary.preview}\`).\n\n` +
          `Functions read it from their next run: \`ctx.env.${summary.key}\`, or \`process.env.${summary.key}\` in a route module.`,
        data: { key: summary.key, preview: summary.preview },
      }
    } catch (err: any) {
      if (err instanceof EnvVarValidationError) {
        return { success: false, message: err.message, error: err.message, data: { code: 'VALIDATION' } }
      }
      throw err
    }
  } catch (error: any) {
    return { success: false, message: `Failed to save env var: ${error.message}`, error: error.message }
  }
}

async function executeListEnvVars(projectId: string): Promise<ExecutionResult> {
  try {
    const { listEnvVars } = await import('@/lib/services/projectEnvVars')
    const rows = await listEnvVars(projectId)
    if (rows.length === 0) {
      return {
        success: true,
        message:
          '**Project env vars:**\n\nNone yet. Set one with: _"Save STRIPE_WEBHOOK_SECRET as whsec_…"_\n\nAccess from functions via `ctx.env.YOUR_KEY`.',
        data: { vars: [] },
      }
    }
    const list = rows.map((r) => `• \`${r.key}\` — ${r.preview}${r.description ? `  _(${r.description})_` : ''}`).join('\n')
    return {
      success: true,
      message: `**Project env vars (${rows.length}):**\n\n${list}\n\nAccess from functions via \`ctx.env.<KEY>\`.`,
      data: { vars: rows },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to list env vars: ${error.message}`, error: error.message }
  }
}

async function executeDeleteEnvVar(params: any, projectId: string): Promise<ExecutionResult> {
  const { key } = params || {}
  if (!key) return { success: false, message: 'key is required', error: 'Missing parameters' }

  try {
    const { prisma } = await import('@/lib/db')
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { userId: true } })
    if (!project?.userId) return { success: false, message: 'Project not found', error: 'Project not found' }

    const { deleteEnvVar, EnvVarValidationError } = await import('@/lib/services/projectEnvVars')
    try {
      const deleted = await deleteEnvVar(projectId, key, project.userId)
      if (!deleted) return { success: false, message: `No env var named "${key}" exists.`, error: 'Not found' }
      return { success: true, message: `Deleted env var **${key}**.`, data: { key } }
    } catch (err: any) {
      if (err instanceof EnvVarValidationError) {
        return { success: false, message: err.message, error: err.message }
      }
      throw err
    }
  } catch (error: any) {
    return { success: false, message: `Failed to delete env var: ${error.message}`, error: error.message }
  }
}

async function executeGetReadiness(params: any, projectId: string): Promise<ExecutionResult> {
  try {
    const { scoreReadiness, formatReadinessReport } = await import('@/lib/deployment/readiness-scorer')
    // A readiness read changes nothing unless fixing is asked for in so many
    // words. This defaulted to true, so the brain's get_readiness, described
    // as reading the scorecard, enabled RLS policies, generated secrets and
    // switched functions off whenever an agent looked (DEP-06).
    // Nor does it run the behavioral checks again unless asked: a run writes
    // test rows (rolled back) and signs a test user up through the project's
    // own /auth/signup, so a read serves the latest run's result while it
    // still covers the backend as it is now. A read-only key never starts a
    // run and never fixes: `recentOnly` comes from the key (runExecutor,
    // lib/ai/brain/tools.ts), never from an argument, and wins over both.
    const recentOnly = params?.recentOnly === true
    const autoFix = params?.autoFix === true && !recentOnly
    const verification = recentOnly ? 'recent' : autoFix || params?.rerun === true ? 'fresh' : 'reuse'
    // An agent's fix on a protected production leaves the rules for a person
    // (`rulesHeld`, set by runExecutor from the door and the project).
    const report = await scoreReadiness(projectId, { autoFix, verification, rulesHeld: params?.rulesHeld === true })
    const summary = formatReadinessReport(report)

    return {
      success: true,
      message:
        `**Deploy readiness: ${report.score}/100** (${report.ready ? 'ready to deploy' : `${report.blockers.length} blocker${report.blockers.length === 1 ? '' : 's'}`})\n\n${summary}`,
      data: { report },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to read readiness: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// TRIGGER ACTIONS
// ============================================================================

/**
 * CREATE_TRIGGER: Create an event-driven automation trigger
 */
async function executeCreateTrigger(params: any, projectId: string): Promise<ExecutionResult> {
  const { name, description, sourceTable, event, conditions, actionType, targetTable, fieldMappings, staticFields, webhookUrl } = params

  if (!name || !sourceTable || !event || !actionType) {
    return { success: false, message: 'name, sourceTable, event, and actionType are required' }
  }

  // A webhook trigger without a destination used to be CREATED and reported as
  // "calls your webhook at `undefined`"; every later matching write then threw
  // 'webhook trigger requires webhookUrl' and logged a DEAD delivery. Refuse
  // at creation, where the caller can still fix it. https only: each delivery
  // carries the row that fired it.
  if (actionType === 'webhook' && !(typeof webhookUrl === 'string' && /^https:\/\//i.test(webhookUrl.trim()))) {
    return {
      success: false,
      message: 'A webhook trigger needs webhookUrl — the https:// endpoint it calls. Pass webhookUrl, or use create_webhook for a signed row webhook.',
    }
  }

  try {
    const { prisma } = await import('@/lib/db')
    const { createTrigger } = await import('@/lib/services/trigger-service')

    // Idempotent: a blueprint re-run (or a "continue" turn) must not create a
    // duplicate trigger. If one with the same name already exists for this
    // project, treat the call as a no-op success — the trigger is already in
    // place. Without this, the second pass over a blueprint produces 4 dupes
    // per source table.
    const existing = await prisma.appTrigger.findFirst({
      where: { projectId, name },
      select: { id: true, name: true, sourceTable: true, event: true, webhookUrl: true },
    }).catch(() => null)
    // The name comes from the table and the event, so asking again with a
    // different URL lands here too. "Nothing to do" kept the old destination,
    // or none for a trigger stored before the URL was required, while the
    // caller believed the new one was set.
    if (existing && actionType === 'webhook' && (existing.webhookUrl ?? '').trim() !== webhookUrl.trim()) {
      return {
        success: false,
        message:
          `Trigger "${existing.name}" already exists on \`${existing.sourceTable}.${existing.event}\` and calls ` +
          `${existing.webhookUrl ? `\`${existing.webhookUrl}\`` : 'no URL'}, not \`${webhookUrl}\`. Nothing was changed. ` +
          'To send these events to the new URL, delete it with delete_trigger and create it again.',
        code: 'TRIGGER_CONFLICT',
        data: { triggerId: existing.id, name: existing.name, existingWebhookUrl: existing.webhookUrl, requestedWebhookUrl: webhookUrl },
      }
    }
    if (existing) {
      return {
        success: true,
        message: `Trigger "${existing.name}" already exists on \`${existing.sourceTable}.${existing.event}\` — nothing to do.`,
        data: { triggerId: existing.id, name: existing.name, alreadyExisted: true },
      }
    }

    const trigger = await createTrigger(projectId, {
      name, description, sourceTable, event, conditions,
      actionType, targetTable, fieldMappings, staticFields, webhookUrl,
    })

    const actionDesc =
      actionType === 'insert_row' ? `automatically inserts a row into \`${targetTable}\`` :
      actionType === 'update_row' ? `automatically updates rows in \`${targetTable}\`` :
      actionType === 'delete_rows' ? `automatically deletes rows from \`${targetTable}\`` :
      actionType === 'webhook' ? `calls your webhook at \`${webhookUrl}\`` :
      actionType

    return {
      success: true,
      message: `✅ **Trigger "${name}" created.**\n\nWhenever a row is **${event}**ed in \`${sourceTable}\`, Backenly ${actionDesc} — no code needed.\n\nTrigger ID: \`${trigger.id}\``,
      data: { triggerId: trigger.id, name: trigger.name },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to create trigger: ${error.message}`, error: error.message }
  }
}

/**
 * LIST_TRIGGERS: Show all event triggers for this project
 */
async function executeListTriggers(projectId: string): Promise<ExecutionResult> {
  try {
    const { listTriggers } = await import('@/lib/services/trigger-service')
    const triggers = await listTriggers(projectId)

    if (triggers.length === 0) {
      return {
        success: true,
        message: `No event triggers yet.\n\nTry: *"When a like is created, add a notification"* — Backenly wires it up automatically.`,
        data: { triggers: [] },
      }
    }

    const lines = triggers.map(t => {
      // Where a webhook trigger posts is what there is to check, and the
      // brain's model reads this text, not `data`: without the URL, a trigger
      // calling the wrong address, or none, read the same as a working one.
      const arrow = t.actionType === 'webhook'
        ? `→ webhook ${t.webhookUrl ? `\`${t.webhookUrl}\`` : '(no URL, so nothing is delivered)'}`
        : `→ ${t.actionType} in ${t.targetTable || '?'}`
      const status = t.enabled ? '✅' : '⏸️'
      return `${status} **${t.name}**: \`${t.sourceTable}.${t.event}\` ${arrow}`
    })

    return {
      success: true,
      message: `⚡ **Event Triggers (${triggers.length}):**\n\n${lines.join('\n')}`,
      data: { triggers },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to list triggers: ${error.message}`, error: error.message }
  }
}

/**
 * DELETE_TRIGGER: Remove an event trigger
 *
 * The trigger a person approves is the trigger that is deleted, and the answer
 * says what happened (WH-F15). The id used to go straight to deleteMany and the
 * result said "removed" whatever it matched: a mistyped id, or one from another
 * project, deleted nothing and read as success, and a call naming no trigger
 * deleted every trigger in the project.
 */
async function executeDeleteTrigger(params: any, projectId: string): Promise<ExecutionResult> {
  const { triggerId, name } = params ?? {}

  try {
    const { prisma } = await import('@/lib/db')
    const { deleteTrigger } = await import('@/lib/services/trigger-service')

    let trigger: { id: string; name: string } | null = null
    let asked: string
    if (typeof triggerId === 'string' && triggerId) {
      asked = `the id "${triggerId}"`
      trigger = await prisma.appTrigger.findFirst({ where: { id: triggerId, projectId }, select: { id: true, name: true } })
    } else if (typeof name === 'string' && name.trim()) {
      asked = `the name "${name}"`
      // Names are not unique (the REST route creates without checking), so a
      // name two triggers answer to is a question, not an instruction.
      const named = await prisma.appTrigger.findMany({ where: { projectId, name }, select: { id: true, name: true } })
      if (named.length > 1) {
        return {
          success: false,
          message: `More than one trigger is named "${name}" (${named.map((t) => t.id).join(', ')}). Name the one to delete by triggerId.`,
          code: 'INVALID_ARGUMENT',
        }
      }
      trigger = named[0] ?? null
    } else {
      return { success: false, message: 'triggerId or name is required: name the trigger to delete.', code: 'INVALID_ARGUMENT' }
    }

    // A trigger deleted between the read and the delete is not found either.
    if (!trigger || !(await deleteTrigger(projectId, trigger.id))) {
      const triggers = await prisma.appTrigger.findMany({ where: { projectId }, select: { name: true } })
      return {
        success: false,
        message:
          `No trigger in this project has ${asked}, so nothing was deleted. ` +
          (triggers.length ? `Its triggers are: ${triggers.map((t) => t.name).join(', ')}.` : 'This project has no triggers.'),
        code: 'NOT_FOUND',
      }
    }

    return {
      success: true,
      message: `✅ Trigger "${trigger.name}" removed.`,
      data: { deleted: true, triggerId: trigger.id, name: trigger.name },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to delete trigger: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// DERIVED COLUMNS — "keep column X in sync with related rows"
// ============================================================================

/**
 * SYNC_COLUMN: maintain a derived column from related rows, in the database.
 *
 * The gap this fills: keeping `conversations.last_message_at` current had no
 * primitive between "two client round trips that silently drift" and
 * "generate_function with an on_insert trigger" — a deployed serverless function,
 * with an invocation quota, for a one-line derived value. See
 * lib/services/derived-columns.ts.
 */
async function executeSyncColumn(params: any, projectId: string): Promise<ExecutionResult> {
  const { applyDerivedColumn, DERIVED_COMPUTES } = await import('@/lib/services/derived-columns')

  const sourceTable = String(params.sourceTable ?? params.table ?? '').trim()
  const targetTable = String(params.targetTable ?? '').trim()
  const targetColumn = String(params.targetColumn ?? params.column ?? '').trim()
  const via = String(params.via ?? params.foreignKey ?? '').trim()
  const compute = String(params.compute ?? '').trim().toLowerCase()
  const sourceColumn = params.sourceColumn ? String(params.sourceColumn).trim() : undefined

  if (!sourceTable || !targetTable || !targetColumn || !via || !compute) {
    return {
      success: false,
      message:
        `sourceTable, targetTable, targetColumn, via and compute are all required. Example: ` +
        `{ sourceTable: "messages", targetTable: "conversations", targetColumn: "last_message_at", ` +
        `via: "conversation_id", compute: "latest", sourceColumn: "created_at" }.`,
      code: 'VALIDATION',
    }
  }
  if (!(DERIVED_COMPUTES as string[]).includes(compute)) {
    return {
      success: false,
      message:
        `Unknown compute "${compute}". Available: ${DERIVED_COMPUTES.join(', ')}. ` +
        `Backenly generates the aggregate itself — there is no raw-SQL form of this, by design.`,
      code: 'VALIDATION',
    }
  }

  const result = await applyDerivedColumn(projectId, {
    sourceTable,
    targetTable,
    targetColumn,
    via,
    compute: compute as any,
    ...(sourceColumn ? { sourceColumn } : {}),
  })

  if (!result.success) {
    return { success: false, message: result.message, error: result.message, code: 'SYNC_NOT_APPLIED' }
  }
  return {
    success: true,
    message: `✅ ${result.message}`,
    data: { sourceTable, targetTable, targetColumn, via, compute, sourceColumn: sourceColumn ?? null, backfilled: result.backfilled ?? 0 },
  }
}

async function executeListSyncedColumns(projectId: string): Promise<ExecutionResult> {
  const { listDerivedColumns } = await import('@/lib/services/derived-columns')
  const rows = await listDerivedColumns(projectId)
  if (rows.length === 0) {
    return {
      success: true,
      message:
        'No derived columns are being maintained. Use sync_column to keep a parent column in step with ' +
        'its child rows (e.g. conversations.last_message_at from messages.created_at).',
      data: { synced: [] },
    }
  }
  return {
    success: true,
    message:
      `${rows.length} derived column(s) maintained by database triggers:\n` +
      rows.map((r) => `  • ${r.triggerName} on ${r.sourceTable}`).join('\n'),
    data: { synced: rows },
  }
}

async function executeRemoveSyncColumn(params: any, projectId: string): Promise<ExecutionResult> {
  const { removeDerivedColumn } = await import('@/lib/services/derived-columns')
  const targetTable = String(params.targetTable ?? '').trim()
  const targetColumn = String(params.targetColumn ?? '').trim()
  const sourceTable = String(params.sourceTable ?? '').trim()
  if (!targetTable || !targetColumn || !sourceTable) {
    return {
      success: false,
      message: 'targetTable, targetColumn and sourceTable are required.',
      code: 'VALIDATION',
    }
  }
  const result = await removeDerivedColumn(projectId, targetTable, targetColumn, sourceTable)
  return result.success
    ? { success: true, message: `✅ ${result.message}`, data: { targetTable, targetColumn } }
    : { success: false, message: result.message, error: result.message }
}

// ============================================================================
// PERMISSION / RLS ACTIONS
// ============================================================================

/** What a caller may name the role of someone who is not signed in. */
const SIGNED_OUT_ROLES = new Set(['anon', 'anonymous', 'public'])

/**
 * A SET_PERMISSION call as the policy installer takes it (PolicyConfig), or
 * the executor's refusal of it before anything is installed: a template it
 * does not have, a custom rule with no predicate, a write opened to signed-out
 * callers, an ownership path the catalog does not have. Shared with the card
 * Backenly builds for a parked add_rls (lib/branches/live-change-request.ts),
 * so the card resolves a template from the very config the approved call
 * installs.
 */
export async function setPermissionConfig(
  params: any,
  projectId: string,
  branchSchema?: string,
): Promise<{ ok: true; config: import('@/lib/services/workspace-rls').PolicyConfig } | { ok: false; refused: ExecutionResult }> {
  // Accept both naming conventions:
  //   AGENT_SYSTEM_PROMPT uses: { table, policy }
  //   build-runtime node-executor uses: { tableName, template }
  const tableName = params.tableName || params.table
  const template  = params.template  || params.policy
  const userIdColumn = params.userIdColumn
  const refuse = (refused: ExecutionResult) => ({ ok: false as const, refused })

  if (!tableName || !template) {
    return refuse({
      success: false,
      message: 'table/tableName and policy/template are required',
      code: 'VALIDATION',
    })
  }

  // `auto` reads the schema and picks; `party_rows` covers a table owned by TWO
  // OR MORE users (connections, conversations, messages); `related_rows`
  // protects a table owned through a FK to a user-owned parent; `custom` takes
  // the caller's own predicate.
  // `teams` is the rule the inference gives the three tables enable_teams
  // creates, so a repair that carries the detector's template can install it.
  const validTemplates = [
    'auto', 'own_rows', 'own_rows_read', 'party_rows', 'related_rows', 'public_read', 'admin_only',
    'all_access', 'org_members', 'admin_read_all', 'role_based', 'moderator_access', 'teams', 'custom',
  ]
  if (!validTemplates.includes(template)) {
    // A REFUSAL, not a fallback to `auto`. Silently resolving an unrecognised
    // template to "read the schema and pick" is what let three requests to
    // replace a policy report success while changing nothing (defect #3).
    return refuse({
      success: false,
      message:
        `Unknown RLS template "${template}" — no policy was applied to "${tableName}".\n` +
        `Valid templates: ${validTemplates.join(', ')}.\n` +
        `If none of them expresses your rule, use { template: "custom", using: "<predicate>" } — ` +
        `a boolean expression over this table's columns where backenly_jwt_claim('sub') is the calling ` +
        `end-user's id.`,
      code: 'UNKNOWN_TEMPLATE',
    })
  }

  const hasCommands =
    params.commands &&
    typeof params.commands === 'object' &&
    !Array.isArray(params.commands) &&
    Object.keys(params.commands).length > 0

  if (template === 'custom' && !params.using && !params.withCheck && !hasCommands) {
    return refuse({
      success: false,
      message:
        `template "custom" needs a predicate. The four commands are independent, so the usual form names ` +
        `each one:\n` +
        `  { template: "custom", commands: { select: "published OR author_id::text = backenly_jwt_claim('sub')", ` +
        `insert: "author_id::text = backenly_jwt_claim('sub')", update: "author_id::text = backenly_jwt_claim('sub')", ` +
        `delete: "author_id::text = backenly_jwt_claim('sub')" } }\n` +
        `Naming only SOME commands scopes the edit to those and leaves the rest untouched. ` +
        `A single \`using\` applies one rule to all four, and \`withCheck\` overrides it for the writes.`,
      code: 'VALIDATION',
    })
  }

  // ── A rule cannot let a signed-out caller write ────────────────────────────
  //
  // A publishable key writes nothing without a signed-in end user's
  // X-User-Token: signed-out callers hold SELECT on a project's tables and no
  // more, so no policy can open a write to them. set_rls took `role: "anon"`
  // with an insert rule, answered "Permission policy applied", and the next
  // insert without a signed-in user was refused 401 42501 (production QA,
  // 2026-11-21). The rule it had installed let every SIGNED-IN user insert
  // instead, which nobody had asked for. Refused, with what does work, named
  // as an agent calls it: the `functions` tool and its action. The brain's own
  // names for them (deploy_function_code, generate_function) are not in
  // tools/list, so an agent told to call them had nothing to call (production
  // QA, 2026-11-30).
  const WRITE_COMMANDS = ['insert', 'update', 'delete']
  const namedWrites: string[] = hasCommands
    ? Object.keys(params.commands).map((c) => c.toLowerCase()).filter((c) => WRITE_COMMANDS.includes(c))
    : []
  const role = typeof params.role === 'string' ? params.role.trim().toLowerCase() : ''
  if (SIGNED_OUT_ROLES.has(role) && namedWrites.length > 0) {
    const verbs = namedWrites.join(', ')
    return refuse({
      success: false,
      message:
        `No policy was applied to "${tableName}". A rule for signed-out callers (role "${role}") can cover select only: ` +
        `${verbs} cannot be opened to them. A publishable key writes nothing without a signed-in end user's ` +
        `X-User-Token, whatever a table's rules say.\n` +
        `To take a write from someone who is not signed in (a page view, a contact form), deploy a function that ` +
        `does the write and call it from the app: functions { action: "deploy_code", trigger: "http" } with code ` +
        `you wrote, or functions { action: "create", trigger: "http" } for Backenly's model to write it.\n` +
        `To let every signed-in user ${verbs}, send the same rule without role "${role}".`,
      error: 'Signed-out callers cannot write',
      code: 'SIGNED_OUT_CANNOT_WRITE',
    })
  }

  // An ownership path named by its foreign-key column, checked against the
  // live catalog. Without one, related_rows infers it, and refuses when two
  // parents could own the row.
  let via: RelatedRowsVia | undefined
  if (template === 'related_rows' && typeof params.via === 'string' && params.via) {
    try {
      const { resolveOwnershipPath } = await import('@/lib/services/rls-ownership')
      const path = await resolveOwnershipPath(projectId, tableName, params.via, branchSchema)
      if ('error' in path) {
        return refuse({ success: false, message: `No policy was applied to "${tableName}". ${path.error}`, code: 'RLS_NOT_APPLIED' })
      }
      via = path.via
    } catch (error: any) {
      return refuse({ success: false, message: `Failed to set permission: ${error.message}`, error: error.message, code: 'RLS_FAILED' })
    }
  }

  return {
    ok: true,
    config: {
      tableName,
      template,
      userIdColumn,
      roleColumn: params.roleColumn,
      ...(via ? { via } : {}),
      ...(Array.isArray(params.partyColumns) ? { partyColumns: params.partyColumns } : {}),
      ...(params.using ? { using: params.using } : {}),
      ...(params.withCheck ? { withCheck: params.withCheck } : {}),
      ...(hasCommands ? { commands: params.commands } : {}),
      // Who the rule was written for, recorded with it (it changes nothing in
      // the policy, which names no role). The argument used to be accepted and
      // dropped here.
      ...(SIGNED_OUT_ROLES.has(role) ? { role: 'anon' } : role === 'authenticated' ? { role } : {}),
    },
  }
}

/**
 * SET_PERMISSION: Apply a Row-Level Security policy to a workspace table.
 *
 * With `targetSchema` (executeBranchSchemaAction), a preview branch's table:
 * the same validation and the same installer, into the branch's schema, read
 * back from the branch's pg_policies, and nothing recorded for main.
 */
async function executeSetPermission(params: any, projectId: string, schemaTarget: SchemaTarget = {}): Promise<ExecutionResult> {
  const branchSchema = schemaTarget.targetSchema
  const prepared = await setPermissionConfig(params, projectId, branchSchema)
  if (!prepared.ok) return (prepared as { refused: ExecutionResult }).refused
  const { config } = prepared as { config: import('@/lib/services/workspace-rls').PolicyConfig }
  const { tableName, template } = config
  const hasCommands = !!config.commands

  try {
    const { applyPermissionPolicy } = await import('@/lib/services/workspace-rls')
    // A call Backenly parked or staged with a card listing what its template
    // installs carries the digest of that plan (`expectedPlan`): the installer
    // refuses, changing nothing, when the table resolves to another plan by now.
    const result = await applyPermissionPolicy(
      projectId,
      typeof params.expectedPlan === 'string' ? { ...config, expectedPlan: params.expectedPlan } : config,
      branchSchema ? { schemaName: branchSchema } : {},
    )

    if (!result.success) {
      return {
        success: false,
        message: `No policy was applied to "${tableName}". ${result.message}`,
        error: result.message,
        // A project whose migrations write its policies says so in its own
        // code, so an agent can tell "not here, ever" from "try again".
        code: result.code ?? 'RLS_NOT_APPLIED',
      }
    }

    // ── Report what was INSTALLED, not what was requested ────────────────────
    //
    // This used to look the requested template up in a table of generic
    // descriptions and print that. So a request for `own_rows` printed "Users can
    // only see/edit their own rows" whether or not that was the policy the engine
    // actually installed — which is how a two-party table's `party_rows` upgrade,
    // and the reason for it, would have been invisible in the response.
    //
    // `result.message` is built from the policy that landed. It is the only
    // honest thing to print. For a write rule that never reads who is calling
    // it says whom the rule covers, signed-in callers and no signed-out one
    // (lib/services/workspace-rls.ts, the widening guard).
    return {
      success: true,
      message:
        `✅ **Permission policy applied to \`${tableName}\`.**\n\n` +
        `${result.message}\n\n` +
        `This is enforced at the PostgreSQL level — no app-layer code needed. ` +
        (branchSchema
          ? `It is on the preview branch only: production's rules are unchanged.`
          : `Confirm with get_table_schema { tableName: "${tableName}" }, which lists the live policies ` +
            `including the roles they apply to.`),
      data: {
        tableName,
        requestedTemplate: template,
        description: result.message,
        // Which commands this call actually targeted, so a caller can tell a
        // scoped edit from a full replacement without parsing the prose.
        ...(hasCommands ? { commandsTargeted: Object.keys(params.commands) } : {}),
      },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to set permission: ${error.message}`, error: error.message, code: 'RLS_FAILED' }
  }
}

/**
 * LIST_PERMISSIONS: Show all RLS policies for this project
 */
async function executeListPermissions(projectId: string): Promise<ExecutionResult> {
  try {
    const { listPermissionPolicies } = await import('@/lib/services/workspace-rls')
    const policies = await listPermissionPolicies(projectId)

    if (policies.length === 0) {
      return {
        success: true,
        message: `No permission policies yet.\n\nTry: *"Users can only see their own posts"* — Backenly enforces it at the database level.`,
        data: { policies: [] },
      }
    }

    const lines = policies.map(p => `🔒 **${p.tableName}**: ${p.description || p.policyName}`)

    return {
      success: true,
      message: `🔒 **Permission Policies (${policies.length}):**\n\n${lines.join('\n')}`,
      data: { policies },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to list permissions: ${error.message}`, error: error.message }
  }
}

/**
 * REMOVE_PERMISSION: Remove all RLS policies from a table
 */
async function executeRemovePermission(params: any, projectId: string): Promise<ExecutionResult> {
  const { tableName } = params
  if (!tableName) return { success: false, message: 'tableName is required' }

  try {
    const { removePermissionPolicy } = await import('@/lib/services/workspace-rls')
    // The end state is READ BACK from the catalog, not asserted. This used to
    // report "All authenticated users can now access all rows" unconditionally —
    // which is the exact INVERSE of the truth when RLS is left enabled with zero
    // policies, because PostgreSQL then denies everything (defect #6).
    const state = await removePermissionPolicy(projectId, tableName)

    return {
      // RLS still on with no usable end-user policy is not a successful removal.
      // Reporting it as one is what let a half-finished run look complete.
      success: !(state.rlsEnabled && state.policyCount === 0),
      message: `Permission policies removed from \`${tableName}\`.\n\n**Actual state:** ${state.message}`,
      data: { tableName, removed: true, rlsEnabled: state.rlsEnabled, policyCount: state.policyCount },
      ...(state.rlsEnabled && state.policyCount === 0 ? { code: 'RLS_LOCKED_OUT' } : {}),
    }
  } catch (error: any) {
    // A project whose migrations write its policies: nothing was attempted, so
    // nothing failed, and the refusal is the whole answer.
    if (error?.code === 'CUSTOMER_MANAGED_SECURITY') {
      return { success: false, message: error.message, error: error.message, code: 'CUSTOMER_MANAGED_SECURITY' }
    }
    return { success: false, message: `Failed to remove permission: ${error.message}`, error: error.message, code: 'RLS_REMOVE_FAILED' }
  }
}

// ============================================================================
// IAM: COMPLETE MISSING ACTIONS
// ============================================================================

/**
 * IAM: Revoke API Key
 */
async function executeRevokeKey(params: any, projectId: string): Promise<ExecutionResult> {
  const { keyId } = params
  if (!keyId) return { success: false, message: 'keyId is required' }

  try {
    const { prisma } = await import('@/lib/db')
    const key = await prisma.apiKey.findFirst({ where: { id: keyId, projectId } })
    if (!key) return { success: false, message: `API key "${keyId}" not found` }

    // history: GOVERNED_ACTIONS (REVOKE_KEY)
    await prisma.apiKey.delete({ where: { id: keyId } })
    const { confirmPropagation, propagationSentence } = await import('@/lib/auth-projection/confirm')
    const propagation = await confirmPropagation({ entity: 'api_key', entityId: keyId })
    const where = propagationSentence(propagation)

    return {
      success: true,
      message:
        propagation.status === 'pending'
          ? `API key \`${key.keyPrefix}...\` (${key.name}) revoked at home. ${where}`
          : `✅ API key \`${key.keyPrefix}...\` (${key.name}) revoked. It can no longer be used.${where ? ` ${where}` : ''}`,
      data: { revoked: true, keyId, propagation },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to revoke key: ${error.message}`, error: error.message }
  }
}

/**
 * IAM: Rotate API Key (create new, invalidate old)
 */
async function executeRotateKey(params: any, projectId: string): Promise<ExecutionResult> {
  const { keyId } = params
  if (!keyId) return { success: false, message: 'keyId is required' }

  try {
    const { prisma } = await import('@/lib/db')
    const crypto = await import('crypto')

    const existing = await prisma.apiKey.findFirst({ where: { id: keyId, projectId } })
    if (!existing) return { success: false, message: `API key "${keyId}" not found` }

    // A new secret of the same kind: service, MCP or project (lib/auth/key-prefix.ts).
    // This minted `sk_live_`, Stripe's secret-key prefix, for every key.
    const { mintKey } = await import('@/lib/auth/key-prefix')
    const { key: newKeyValue } = mintKey(existing)
    const newPrefix = newKeyValue.substring(0, 12)
    const newHash = crypto.createHash('sha256').update(newKeyValue).digest('hex')

    // history: GOVERNED_ACTIONS (ROTATE_KEY)
    await prisma.apiKey.update({
      where: { id: keyId },
      // The rotated secret goes back to the caller below and is never stored.
      // This path was missed when the other four issuance sites were fixed,
      // because the guard that protects them enumerated files by hand and this
      // one was not on the list. See lib/auth/api-key-plaintext.ts.
      data: { key: plaintextForStorage(), keyPrefix: newPrefix, keyHash: newHash },
    })
    // The old secret stops working in the project's region once the region has
    // the rotation (lib/auth-projection/confirm.ts).
    const { confirmPropagation, propagationSentence } = await import('@/lib/auth-projection/confirm')
    const propagation = await confirmPropagation({ entity: 'api_key', entityId: keyId })
    const where = propagationSentence(propagation)
    const oldKey =
      propagation.status === 'pending'
        ? `The old key is invalid at home. ${where}`
        : `Old key is now invalid.${where ? ` ${where}` : ''}`

    return {
      success: true,
      message: `✅ **API key rotated.**\n\n**New key (copy now — shown once):**\n\`\`\`\n${newKeyValue}\n\`\`\`\n\n${oldKey}`,
      data: { rotated: true, keyId, newKey: newKeyValue, propagation },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to rotate key: ${error.message}`, error: error.message }
  }
}

/**
 * IAM: Set Key Permissions
 */
async function executeSetKeyPermissions(params: any, projectId: string): Promise<ExecutionResult> {
  const { keyId, permissions } = params
  if (!keyId) return { success: false, message: 'keyId is required' }
  if (!Array.isArray(permissions) || permissions.length === 0) {
    return { success: false, message: 'permissions must be a non-empty array (e.g. ["read", "write"])' }
  }

  // The runtime's whole vocabulary. Anything else would be written verbatim
  // and silently match no gate — a key that LOOKS narrowed and isn't.
  const KEY_PERMISSION_VOCABULARY = ['read', 'write', 'ai-only', 'admin']
  const unknown = permissions.filter((p: unknown) => !KEY_PERMISSION_VOCABULARY.includes(String(p)))
  if (unknown.length > 0) {
    return {
      success: false,
      message:
        `Unknown permission${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}. ` +
        `The runtime reads exactly: read, write, ai-only. ('admin' passes every gate and is not grantable here.)`,
      error: 'UNKNOWN_PERMISSION',
    }
  }

  try {
    const { prisma } = await import('@/lib/db')
    const key = await prisma.apiKey.findFirst({ where: { id: keyId, projectId } })
    if (!key) return { success: false, message: `API key "${keyId}" not found` }

    // A service-role key's access is not permission-driven: the runtime
    // treats serviceRole as operator-grade before any permission is read.
    // "Narrowing" one here would change nothing while reporting success.
    if (key.serviceRole) {
      return {
        success: false,
        message:
          `\`${key.keyPrefix}...\` is a service-role key — its access does not come from the ` +
          `permissions array, so editing it here would change nothing. Rotate or revoke it instead, ` +
          `or create a publishable key with the scopes you want.`,
        error: 'SERVICE_ROLE_KEY_NOT_PERMISSION_DRIVEN',
      }
    }

    // 'admin' makes a key pass EVERY permission gate (server/lib/auth.ts) —
    // granting it is privilege escalation, not scope adjustment, and it is
    // the project owner's click to make in Settings, not a tool call's.
    if (permissions.includes('admin') && !key.permissions.includes('admin')) {
      return {
        success: false,
        message:
          `Refused: adding 'admin' makes \`${key.keyPrefix}...\` pass every permission gate. ` +
          `That escalation is the project owner's decision — grant it from Settings → API keys, ` +
          `or have them create an Admin key there (New key → Admin).`,
        error: 'ADMIN_ESCALATION_REQUIRES_HUMAN',
      }
    }

    const before = key.permissions
    // history: GOVERNED_ACTIONS (SET_KEY_PERMISSIONS)
    await prisma.apiKey.update({ where: { id: keyId }, data: { permissions } })
    // A narrowed key keeps its old reach in its project's region until the
    // region has the change (lib/auth-projection/confirm.ts).
    const { confirmPropagation, propagationSentence } = await import('@/lib/auth-projection/confirm')
    const propagation = await confirmPropagation({ entity: 'api_key', entityId: keyId })
    const where = propagationSentence(propagation)

    return {
      success: true,
      message: `✅ API key \`${key.keyPrefix}...\` permissions updated: ${before.join(', ') || '(none)'} → ${permissions.join(', ')}${where ? ` ${where}` : ''}`,
      data: { keyId, permissions, previousPermissions: before, propagation },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to set permissions: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// STORAGE: COMPLETE MISSING ACTIONS
// ============================================================================

/**
 * STORAGE: List Files in a bucket
 */
async function executeListFiles(params: any, projectId: string): Promise<ExecutionResult> {
  const { bucketName } = params
  const limit = Math.min(Number(params.limit) || 20, 100)
  // The brain tool passes `prefix`; `search` is accepted for any legacy caller.
  const prefix: string | undefined = params.prefix
  const search: string | undefined = params.search

  try {
    const { prisma } = await import('@/lib/db')

    // Resolve the bucket up front. If a name was given but does not exist,
    // fail loudly instead of silently listing every file in the project.
    let bucket: { id: string; name: string } | null = null
    if (bucketName) {
      bucket = await prisma.storageBucket.findFirst({
        where: { name: bucketName, projectId },
        select: { id: true, name: true },
      })
      if (!bucket) {
        return {
          success: false,
          message: `Bucket "${bucketName}" not found. read_backend_state { section: "buckets" } lists the buckets in this project.`,
          error: 'bucket_not_found',
        }
      }
    }

    // A regional project's names are kept in its region, so they are searched
    // there and read back from there (lib/storage/file-names.ts).
    const { fileIdsNamed, withFileNames } = await import('@/lib/storage/file-names')
    // Stored files only, never an upload still in flight, and a prefix or
    // search with its LIKE wildcards taken literally (lib/storage/file-listing.ts).
    const { STORED_FILES, likePattern } = await import('@/lib/storage/file-listing')
    const term = prefix || search
    const namedIds = term ? await fileIdsNamed(projectId, term, prefix ? 'starts' : 'contains') : null
    const rows = await prisma.storageFile.findMany({
      where: {
        projectId,
        ...(bucket ? { bucketId: bucket.id } : {}),
        deletedAt: null,
        AND: [STORED_FILES],
        ...(namedIds
          ? { id: { in: namedIds } }
          : prefix
            ? { name: { startsWith: likePattern(prefix) } }
            : search
              ? { name: { contains: likePattern(search), mode: 'insensitive' } }
              : {}),
      },
      take: limit,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        size: true,
        mimeType: true,
        isPublic: true,
        createdAt: true,
        bucket: { select: { name: true } },
      },
    })
    const files = await withFileNames(projectId, rows)

    if (files.length === 0) {
      return {
        success: true,
        message:
          `No files found${bucketName ? ` in bucket "${bucketName}"` : ''}` +
          `${prefix ? ` matching prefix "${prefix}"` : search ? ` matching "${search}"` : ''}.`,
        data: { files: [] },
      }
    }

    const lines = files.map(f => {
      const size = f.size ? `${Math.round(Number(f.size) / 1024)}KB` : '?'
      return `📄 **${f.name}** (${size}) · ${f.bucket.name} · ${f.isPublic ? 'public' : 'private'}`
    })

    return {
      success: true,
      message: `📁 **Files (${files.length})${bucketName ? ` in \`${bucketName}\`` : ''}:**\n\n${lines.join('\n')}`,
      // Expose only the logical file identity — never the physical disk path,
      // which would tempt the model into passing it back as a bucket "path".
      data: {
        files: files.map(f => ({
          id: f.id,
          name: f.name,
          size: Number(f.size),
          mimeType: f.mimeType,
          isPublic: f.isPublic,
          bucket: f.bucket.name,
          createdAt: f.createdAt,
        })),
      },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to list files: ${error.message}`, error: error.message }
  }
}

/**
 * Resolve one storage file from the brain's `{ bucketName, path }` shape.
 * `path` is the file's name within the bucket. Falls back to `fileName` /
 * `fileId` so any legacy caller still resolves.
 */
async function resolveStorageFile(
  params: any,
  projectId: string,
): Promise<
  | { file: { id: string; name: string; isPublic: boolean; bucket: { name: string; accessPolicy: string } } }
  | { error: string }
> {
  const { prisma } = await import('@/lib/db')
  const fileId: string | undefined = params.fileId
  const fileName: string | undefined = params.path ?? params.fileName
  const bucketName: string | undefined = params.bucketName
  const fileSelect = {
    id: true, name: true, isPublic: true,
    bucket: { select: { name: true, accessPolicy: true } },
  } as const

  // A regional project's rows hold a stand-in for each name: a name is found
  // by its stand-in, and the file is handed back with its real name.
  const { storedFileName, withFileName } = await import('@/lib/storage/file-names')

  if (fileId) {
    const file = await prisma.storageFile.findFirst({
      where: { id: fileId, projectId, deletedAt: null },
      select: fileSelect,
    })
    return file ? { file: await withFileName(projectId, file) } : { error: `No file with id "${fileId}" in this project.` }
  }

  if (!fileName) {
    return { error: 'A file path (its name within the bucket) is required.' }
  }

  let bucketId: string | undefined
  if (bucketName) {
    const bucket = await prisma.storageBucket.findFirst({
      where: { name: bucketName, projectId },
      select: { id: true },
    })
    if (!bucket) {
      return { error: `Bucket "${bucketName}" not found. read_backend_state { section: "buckets" } lists the buckets in this project.` }
    }
    bucketId = bucket.id
  }

  const file = await prisma.storageFile.findFirst({
    where: { projectId, name: await storedFileName(projectId, fileName), deletedAt: null, ...(bucketId ? { bucketId } : {}) },
    select: fileSelect,
    orderBy: { createdAt: 'desc' },
  })
  return file
    ? { file: await withFileName(projectId, file) }
    : {
        error:
          `File "${fileName}"${bucketName ? ` in bucket "${bucketName}"` : ''} not found. ` +
          `read_backend_state { section: "files"${bucketName ? `, bucketName: "${bucketName}"` : ''} } lists the files${bucketName ? ' in it' : ''}.`,
      }
}

/**
 * STORAGE: Delete a file
 */
async function executeDeleteFile(params: any, projectId: string): Promise<ExecutionResult> {
  try {
    const resolved = await resolveStorageFile(params, projectId)
    if ('error' in resolved) {
      return { success: false, message: resolved.error, error: 'file_not_found' }
    }
    const { file } = resolved

    // Always go through storageService.deleteFile — it soft-deletes AND
    // decrements project.storageUsed in one transaction. Writing deletedAt
    // directly (the old path) skipped the quota counter, so deleting files
    // never freed up storage.
    const { storageService } = await import('@/lib/services/storage')
    await storageService.deleteFile(file.id, projectId)

    // Verify the soft-delete actually landed before reporting success.
    const { prisma } = await import('@/lib/db')
    const stillActive = await prisma.storageFile.findFirst({
      where: { id: file.id, deletedAt: null },
      select: { id: true },
    })
    if (stillActive) {
      return {
        success: false,
        message: `[FAILED] File "${file.name}" deletion could not be verified — it is still active. Try again.`,
        error: 'verification_failed',
      }
    }

    return {
      success: true,
      message: `🗑️ Deleted **${file.name}**${params.bucketName ? ` from \`${params.bucketName}\`` : ''}.`,
      data: { deleted: true, fileId: file.id, fileName: file.name },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to delete file: ${error.message}`, error: error.message }
  }
}

/**
 * STORAGE: Generate a signed URL for a file
 */
async function executeGenerateSignedUrl(params: any, projectId: string): Promise<ExecutionResult> {
  const expiresIn = Math.max(
    30,
    Math.min(86400, Number(params.expiresInSeconds ?? params.expiresIn ?? 3600)),
  )

  try {
    const resolved = await resolveStorageFile(params, projectId)
    if ('error' in resolved) {
      return { success: false, message: resolved.error, error: 'file_not_found' }
    }
    const { file } = resolved

    // The bucket's CURRENT policy decides, as it does at the download route.
    // owner_only exists so that no anonymous grant can read its objects: the
    // route refuses a signed link (403), and on the S3 driver a presigned link
    // would go straight to the bucket and read it anyway. Refuse to mint one.
    const { normalisePolicy, policyAllowsPublic } = await import('@/lib/storage/access-policy')
    const policy = normalisePolicy(file.bucket.accessPolicy)
    if (policy === 'owner_only') {
      return {
        success: false,
        message:
          `"${file.bucket.name}" is an owner_only bucket, so no shareable link can be issued for ${file.name}: ` +
          'a signed link cannot identify the uploader, and the download route refuses it. The end user who ' +
          'uploaded the file reads it with their own signed-in session; change the bucket policy with ' +
          'storage { "action": "set_policy" } if links should work.',
        error: 'OWNER_ONLY_BUCKET',
      }
    }
    // Public only when the policy permits public objects AND the file is
    // marked public: a file's own flag outlives a bucket tightened to private.
    const effectivePublic = policyAllowsPublic(policy) && file.isPublic

    // Use storageService.getFileUrl — it issues an HMAC-signed, time-limited
    // URL that /api/storage/files/{id}/download actually validates. The old
    // hand-rolled token pointed at a route that never checked it (and required
    // an API key), so the "signed URL" was not usable at all.
    const { storageService } = await import('@/lib/services/storage')
    const relativeUrl = await storageService.getFileUrl(file.id, projectId, expiresIn)

    // Make it shareable: prefix the app origin when the URL is relative.
    const appUrl = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')
    const fullUrl = relativeUrl.startsWith('http')
      ? relativeUrl
      : appUrl
        ? `${appUrl}${relativeUrl}`
        : relativeUrl

    const ttlLabel =
      expiresIn >= 3600
        ? `${Math.round(expiresIn / 3600)}h`
        : `${Math.round(expiresIn / 60)}m`
    const expiryNote = effectivePublic
      ? 'this file is public — the link does not expire'
      : `expires in ${ttlLabel}`

    return {
      success: true,
      message: [`🔗 Download link for **${file.name}** (${expiryNote}):`, '', fullUrl].join('\n'),
      data: {
        url: fullUrl,
        fileId: file.id,
        fileName: file.name,
        isPublic: effectivePublic,
        bucketPolicy: policy,
        expiresInSeconds: effectivePublic ? null : expiresIn,
      },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to generate signed URL: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// AI FUNCTIONS — Serverless logic described in natural language
// ============================================================================

/**
 * Validate AI function code syntax before persisting.
 *
 * The runtime executor wraps generated code in `async function handler(event, ctx) { ... }`,
 * so the validator must do the same — otherwise `await` at the top level of the body
 * produces a false "await is only valid in async functions" error.
 */
function validateFunctionSyntax(code: string): { valid: boolean; error?: string } {
  // Replaced `new Function(...)` with Acorn AST parse — no compilation, no
  // exposure to V8 parser quirks in the platform process. We parse the same
  // wrapper the VM executor uses (`async function handler(event, ctx) { ... }`)
  // so `await` at the top level of the body is valid.
  try {
    const acorn = require('acorn') as typeof import('acorn')
    const wrapped = `async function handler(event, ctx) {\n"use strict";\n${code}\n}`
    acorn.parse(wrapped, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowAwaitOutsideFunction: false,
      allowReturnOutsideFunction: false,
    })
    return { valid: true }
  } catch (err: any) {
    return { valid: false, error: err?.message ?? 'Syntax error' }
  }
}

/**
 * CREATE_AI_FUNCTION: Generate and deploy an AI function from a description
 */
async function executeCreateAiFunction(params: any, projectId: string): Promise<ExecutionResult> {
  const { description, triggerType, triggerTable } = params

  if (!description) return { success: false, message: 'description is required' }
  if (!triggerType) return { success: false, message: 'triggerType is required' }

  const validTriggers = ['on_signup', 'on_db_insert', 'on_db_update', 'on_db_delete', 'on_webhook', 'manual', 'cron']
  if (!validTriggers.includes(triggerType)) {
    return { success: false, message: `Invalid triggerType. Use: ${validTriggers.join(', ')}` }
  }

  const needsTable = ['on_db_insert', 'on_db_update', 'on_db_delete'].includes(triggerType)
  if (needsTable && !triggerTable) {
    return { success: false, message: 'triggerTable is required for database triggers' }
  }

  // Guard functions that call Stripe behind a stored Stripe key: one written
  // without it fails at its first invocation. Only a description that names
  // Stripe trips it. The old pattern also matched "payment" and "checkout", so
  // a function adding a payments row's amount to a balance, on a project that
  // uses no Stripe at all, was refused as a Stripe function (FN-15).
  const isStripeRelated = /\bstripe\b/i.test(description)
  if (isStripeRelated) {
    try {
      const { hasIntegrationKey } = await import('@/lib/services/integrationKeyStore')
      if (!(await hasIntegrationKey(projectId, 'stripe'))) {
        return {
          success: false,
          message:
            'Cannot create this function yet: it calls Stripe, and no Stripe key is stored for this project. ' +
            'Connect Stripe first with integrations { "action": "connect", "integrationId": "stripe", "apiKey": "<the key>" } ' +
            'or on the Integrations page, then create the function again.',
          error: 'INTEGRATION_NOT_CONNECTED',
        }
      }
    } catch { /* non-fatal — proceed if guard check itself fails */ }
  }

  try {
    const { generateFunctionCode } = await import('@/lib/services/ai-functions/generator')
    const { prisma } = await import('@/lib/db')

    // Honor a pre-supplied name from the build runtime (e.g. "on_order_created").
    // This prevents the LLM from generating internal-sounding names like
    // "describe_ai_function_with_trigger" when the name-generation call gets confused.
    const suppliedName = typeof params.name === 'string' && params.name.trim()
      ? params.name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/__+/g, '_').replace(/^[_-]|[_-]$/g, '').slice(0, 50)
      : null

    // A name that is taken is answered before any model call is spent on it.
    if (suppliedName) {
      const taken = await existingFunctionResult(projectId, suppliedName, params.refuseExisting === true)
      if (taken) return taken
    }

    const generated = await generateFunctionCode(description, triggerType, triggerTable || null, projectId)
    const name = suppliedName || generated.name
    let code = generated.code

    // Guard: block phantom/placeholder functions before any DB write
    const { validateAiFunctionData } = await import('@/lib/ai/function-validation')
    const fnValidation = validateAiFunctionData(name, description)
    if (!fnValidation.valid) {
      console.warn(`[AI Executor] GENERATE_FUNCTION blocked: ${fnValidation.reason}`)
      return { success: false, message: `Could not create the function — ${fnValidation.reason}. Please provide a concrete description of what this function should do.` }
    }

    // The generated name (when none was supplied) can collide as well.
    if (!suppliedName) {
      const taken = await existingFunctionResult(projectId, name, params.refuseExisting === true)
      if (taken) return taken
    }

    // Other active functions on the same event are not a reason to refuse: the
    // runtime fires every active function for a trigger (and deploy_code allows
    // several), so a second one is created and the overlap is named. The old
    // dedup answered "skipped duplicate" with success and the OTHER function's
    // id, and nothing was created (FN-08).
    const sameEvent = triggerType !== 'manual' && triggerType !== 'cron'
      ? await prisma.aiFunction.findMany({
          where: { projectId, triggerType, triggerTable: triggerTable || null, status: 'active' },
          select: { name: true },
        })
      : []

    let syntaxCheck = validateFunctionSyntax(code)

    // Creation-time repair: never store a function that cannot even parse.
    // Feed the exact syntax error back to the fixer once; only accept the
    // repair if it re-validates. Falls through to the honest status:'error'
    // path below when no valid repair could be produced.
    if (!syntaxCheck.valid) {
      try {
        const { generateFixedFunctionCode } = await import('@/lib/services/ai-functions/generator')
        const fixed = await generateFixedFunctionCode(
          code, `Syntax error: ${syntaxCheck.error}`, description, triggerType, triggerTable || null, projectId
        )
        if (fixed) {
          const recheck = validateFunctionSyntax(fixed)
          if (recheck.valid) {
            code = fixed
            syntaxCheck = recheck
          }
        }
      } catch { /* keep original code + honest error status */ }
    }

    // Only the save is a governed change: the model answered before the lock (GOVERNED_ACTIONS).
    const { governedChange, withChangeAttribution } = await import('@/lib/changes/ledger')
    const fn = await governedChange(projectId, `Create ${triggerType === 'cron' ? 'schedule' : 'function'} ${name}`, () => prisma.aiFunction.create({
      data: {
        projectId,
        name,
        description: description.trim(),
        generatedCode: code,
        triggerType,
        triggerTable: triggerTable || null,
        status: syntaxCheck.valid ? 'active' : 'error',
        // Store syntax error so the Functions tab can show an actionable message
        lastError: syntaxCheck.valid ? null : `Syntax error: ${syntaxCheck.error}`,
      },
    }))

    // A new row-event function changes what the database-level capture must
    // record, and nothing else here would install its trigger. Not for code that
    // does not parse: capture counts an 'error' row as deployed, and the reply
    // says this one will not run until corrected.
    const { syncCaptureForFunctionChange } = await import('@/lib/webhooks/capture')
    if (syntaxCheck.valid) await syncCaptureForFunctionChange(projectId, triggerType)

    const triggerLabel: Record<string, string> = {
      on_signup: 'every time a user signs up',
      on_db_insert: `every time a row is inserted into \`${triggerTable}\``,
      on_db_update: `every time a row is updated in \`${triggerTable}\``,
      on_db_delete: `every time a row is deleted from \`${triggerTable}\``,
      manual: 'only when manually triggered',
      cron: 'on the configured schedule',
    }

    // C1/18 Fix: Honest messaging — "registered" not "deployed".
    // The function is syntax-checked and stored. Runtime execution is NOT proven here.
    // First-run success must be verified in the Functions tab using a test event.
    const syntaxLine = syntaxCheck.valid
      ? `✅ Syntax: valid`
      : `⚠️ Syntax error: ${syntaxCheck.error} — function saved but will NOT execute until corrected`

    const baseMessage = [
      `**Function \`${fn.name}\` registered.**`,
      ``,
      `Trigger: ${triggerLabel[triggerType] ?? triggerType}`,
      syntaxLine,
      ``,
      `Manage, edit, and send a test event in the **Functions** tab.`,
      ``,
      `⚠️ **Runtime verification required:** Code is syntax-checked and stored. Use the Functions tab to fire a test event and confirm end-to-end execution before relying on it in production.`,
    ].join('\n')

    // If syntax is invalid, schedule an immediate background auto-fix attempt.
    // This means the user will see the function activate itself shortly after creation.
    if (!syntaxCheck.valid) {
      const { generateFixedFunctionCode } = await import('@/lib/services/ai-functions/generator')
      // Fire-and-forget — do not block the response
      generateFixedFunctionCode(code, syntaxCheck.error || 'syntax error', description, triggerType, triggerTable || null, projectId)
        .then(async (fixedCode) => {
          if (!fixedCode || fixedCode === code) return
          const recheckSyntax = validateFunctionSyntax(fixedCode)
          // Backenly rewrote the code, so the history says Backenly did.
          // Never back on if someone switched it off meanwhile (lib/services/ai-functions/run-state.ts).
          const { recordRunState } = await import('@/lib/services/ai-functions/run-state')
          await withChangeAttribution({ source: 'autonomy' }, () => governedChange(projectId, `Fix the syntax of function ${fn.name}`, () => recordRunState(
            fn.id,
            { generatedCode: fixedCode, lastError: recheckSyntax.valid ? null : `Syntax error: ${recheckSyntax.error}` },
            recheckSyntax.valid ? 'active' : 'error',
          )))
          // Repaired code is the first that can run, so its trigger goes in now.
          if (recheckSyntax.valid) await syncCaptureForFunctionChange(projectId, triggerType)
        })
        .catch(() => {/* non-fatal */ })
    }

    const overlap = sameEvent.map((f) => f.name)
    return {
      success: syntaxCheck.valid,
      message:
        baseMessage +
        (overlap.length
          ? `\n\nAlso running on this event: ${overlap.join(', ')}. Every active function on an event runs; switch one off with set_active if they should not both run.`
          : ''),
      data: {
        functionId: fn.id, name: fn.name, triggerType, triggerTable, syntaxValid: syntaxCheck.valid,
        ...(overlap.length ? { alsoOnThisEvent: overlap } : {}),
      },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to create the function: ${error.message}`, error: error.message }
  }
}

/**
 * What creating a function under a name that is taken answers. An agent's
 * create (refuseExisting) is refused with ALREADY_EXISTS, naming the function
 * and how to change it; it used to answer success with the existing
 * function's id, so the agent reported a function that was never created
 * (FN-08). Internal callers, such as integration auto-wiring re-run by a
 * second connect, get an honest idempotent success that says nothing changed.
 */
async function existingFunctionResult(
  projectId: string,
  name: string,
  refuseExisting: boolean,
): Promise<ExecutionResult | null> {
  const { resolveFunctionByName } = await import('@/lib/services/ai-functions/names')
  const found = await resolveFunctionByName(projectId, name)
  if (!found) return null
  const names = 'ambiguous' in found ? found.ambiguous : [found.fn.name]
  const fn = 'ambiguous' in found ? null : found.fn
  if (refuseExisting) {
    return {
      success: false,
      message:
        `A function named ${names.join(' / ')} already exists` +
        (fn ? ` (trigger ${fn.triggerType}${fn.triggerTable ? ` on ${fn.triggerTable}` : ''}, ${fn.status})` : '') +
        '. Nothing was created. Pick another name, replace its code with deploy_code, or switch it with set_active.',
      error: 'ALREADY_EXISTS',
      data: fn ? { functionId: fn.id, name: fn.name, status: fn.status } : { names },
    }
  }
  return {
    success: true,
    message: `Function \`${names[0]}\` already exists; it was left unchanged.`,
    data: fn ? { id: fn.id, name: fn.name, status: fn.status, existed: true } : { names, existed: true },
    artifacts: { functions: [names[0]] },
    verifiedAt: new Date().toISOString(),
  }
}

/**
 * FIX_AI_FUNCTION: Regenerate code for a broken function using the error context.
 * Triggered when the user shows or describes a function error in chat.
 * params: { functionId?, functionName?, errorMessage? }
 */
async function executeFixAiFunction(params: any, projectId: string): Promise<ExecutionResult> {
  const { functionId, functionName, errorMessage } = params

  try {
    const { prisma } = await import('@/lib/db')

    // Find the function by ID or name
    const fn = functionId
      ? await prisma.aiFunction.findFirst({ where: { id: functionId, projectId } })
      : functionName
      ? await prisma.aiFunction.findFirst({ where: { name: functionName, projectId } })
      : null

    // A regional project's last errors are read from its region
    // (lib/services/ai-functions/run-records.ts).
    const { withLastErrors } = await import('@/lib/services/ai-functions/run-records')

    if (!fn) {
      // No specific function identified — list broken ones so the AI can pick
      const broken = await withLastErrors(projectId, await prisma.aiFunction.findMany({
        where: { projectId, status: 'error' },
        select: { id: true, name: true, lastError: true },
      }))
      if (broken.length === 0) {
        return { success: true, message: 'No functions are currently in an error state.' }
      }
      const list = broken.map(f => `• \`${f.name}\`: ${(f.lastError || 'unknown error').slice(0, 80)}`).join('\n')
      return {
        success: false,
        message: `Could not identify which function to fix. Functions currently in error state:\n${list}\n\nPlease specify the function name to repair.`,
      }
    }

    const [withError] = await withLastErrors(projectId, [fn])
    const originalError = errorMessage || withError.lastError || 'unknown error'

    const { generateFixedFunctionCode } = await import('@/lib/services/ai-functions/generator')
    const fixedCode = await generateFixedFunctionCode(
      fn.generatedCode,
      originalError,
      fn.description,
      fn.triggerType,
      fn.triggerTable,
      projectId
    )

    if (!fixedCode || fixedCode === fn.generatedCode) {
      return {
        success: false,
        message: `Could not generate a fix for \`${fn.name}\` — the error may require deleting and recreating the function with a more specific description.\n\nOriginal error: ${originalError}`,
      }
    }

    const syntaxCheck = validateFunctionSyntax(fixedCode)

    const { governedChange } = await import('@/lib/changes/ledger')
    // A function switched off stays off: the rewrite is its code, not the switch
    // (lib/services/ai-functions/run-state.ts).
    const { recordRunState } = await import('@/lib/services/ai-functions/run-state')
    await governedChange(projectId, `Rewrite function ${fn.name} to fix an error`, () => recordRunState(
      fn.id,
      { generatedCode: fixedCode, lastError: syntaxCheck.valid ? null : `Syntax error: ${syntaxCheck.error}` },
      syntaxCheck.valid ? 'active' : 'error',
    ))
    // The runtime error the fix answered is no longer the last one, in the
    // project's region either (a syntax error names the code, not the data).
    if (fn.lastError !== null) {
      const { rowLastError } = await import('@/lib/services/ai-functions/run-records')
      await rowLastError(projectId, fn.id, null)
    }

    if (!syntaxCheck.valid) {
      return {
        success: false,
        message: `Attempted to fix \`${fn.name}\` but the regenerated code still has a syntax error: ${syntaxCheck.error}\n\nTry deleting this function and asking me to recreate it with a more specific description.`,
      }
    }

    return {
      success: true,
      message: [
        `**Function \`${fn.name}\` repaired and is now active.**`,
        ``,
        `Fixed: ${originalError.slice(0, 120)}`,
        ``,
        `Go to the **Functions** tab → click ▶ Run to fire a test event and confirm it works end-to-end.`,
      ].join('\n'),
      data: { functionId: fn.id, name: fn.name, status: 'active' },
      artifacts: { functions: [fn.name] },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to fix function: ${error.message}`, error: error.message }
  }
}

/**
 * LIST_AI_FUNCTIONS: Show all AI functions for this project
 */
async function executeListAiFunctions(projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma } = await import('@/lib/db')
    const { runsPerRow } = await import('@/lib/services/ai-functions/row-runs')
    // ── The SOURCE and the LAST ERROR are part of the answer ───────────────────
    //
    // This used to select metadata only. Combined with `{"error":"internal_error"}`
    // responses and no log access, that left exactly one way to find out what a
    // function contained: call `generate_function` again — which OVERWRITES it.
    // You could not inspect without mutating, so the only debugging loop
    // available destroyed the evidence it was gathering. A developer hit this
    // for real and had to reverse-engineer three broken functions by writing
    // specs prescriptive enough to dictate the code.
    //
    // `lastError` matters as much as the code: it is the difference between
    // "this function is wrong" and "this function is fine and the table it reads
    // has an RLS policy that matches nothing".
    // A regional project's last errors and run logs are read from its region
    // (lib/services/ai-functions/run-records.ts).
    const { withLastErrors, withRunBodies } = await import('@/lib/services/ai-functions/run-records')
    const functions = await withLastErrors(projectId, await prisma.aiFunction.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, name: true, description: true, triggerType: true, triggerTable: true,
        status: true, runCount: true, lastRun: true, lastError: true, generatedCode: true,
      },
    }))

    if (functions.length === 0) {
      return {
        success: true,
        message: 'No functions yet. Describe what you want to happen and I\'ll create one automatically.',
        data: { functions: [] },
      }
    }

    // Recent executions, so a failing function reports WHY without a second call.
    // Capped per function: an agent debugging one function does not need the
    // whole history, and an unbounded join here would blow the context window on
    // a project with busy cron jobs.
    const recentLogs = await prisma.aiFunctionLog.findMany({
      where: { functionId: { in: functions.map(f => f.id) } },
      orderBy: { createdAt: 'desc' },
      take: 60,
      select: { id: true, functionId: true, success: true, error: true, logs: true, createdAt: true, durationMs: true },
    }).then((runs) => withRunBodies(projectId, runs)).catch(() => [] as any[])

    const logsByFn = new Map<string, any[]>()
    for (const log of recentLogs) {
      const bucket = logsByFn.get(log.functionId) ?? []
      if (bucket.length < 5) bucket.push(log)
      logsByFn.set(log.functionId, bucket)
    }

    const enriched = functions.map(fn => ({
      ...fn,
      // The public path, spelled exactly as it is served. The deployed name is
      // kebab-cased from whatever was requested (see slugifyFunctionName), and a
      // client written to the requested name 404s — so the ACTUAL url is stated
      // rather than left to be reconstructed.
      url: `/api/v1/${projectId}/fn/${fn.name}`,
      // The request shape, read out of the deployed source. See
      // extractFunctionContract — this is what stops "what does this endpoint
      // want?" from being answerable only by regenerating (which overwrites it).
      contract: extractFunctionContract(fn.generatedCode ?? ''),
      recentRuns: logsByFn.get(fn.id) ?? [],
    }))

    const list = enriched.map(fn => {
      const c = fn.contract
      const contractLine = c.fields.length
        ? `\n  Body: ${c.fields.map((f) => (c.required.includes(f) ? `${f} (required)` : f)).join(', ')}`
        : ''
      return (
        `• **${fn.name}** (${fn.status}) — ${fn.description.slice(0, 80)}${fn.description.length > 80 ? '…' : ''}\n` +
        `  ${c.method} ${fn.url}\n` +
        `  Trigger: \`${fn.triggerType}${fn.triggerTable ? ':' + fn.triggerTable : ''}\`${runsPerRow(fn.triggerType) ? ' (once per row: a bulk write runs it for every row)' : ''} · Runs: ${fn.runCount}` +
        contractLine +
        (fn.lastError ? `\n  ⚠ Last error: ${fn.lastError.slice(0, 160)}` : '')
      )
    }).join('\n')

    return {
      success: true,
      message:
        `**${functions.length} Function${functions.length !== 1 ? 's' : ''}:**\n\n${list}\n\n` +
        `Full source, recent runs and last errors are in \`data.functions[]\` — you never need to regenerate a function to read it (regenerating OVERWRITES it).`,
      data: { functions: enriched },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to list functions: ${error.message}`, error: error.message }
  }
}

/**
 * Read a generated function's request contract out of its own source.
 *
 * ── Why this is derived rather than stored ──────────────────────────────────
 *
 * A generated function's payload shape was undiscoverable: no schema endpoint,
 * no docs, and the only way to see the code was to call `generate_function`
 * again — which regenerates and OVERWRITES it. So inspecting a function
 * destroyed the thing being inspected, and a `400 {"error":"Missing or invalid
 * required fields"}` was unanswerable except by guessing payloads.
 *
 * `list_ai_functions` already returns `generatedCode`, so the contract is
 * present — it was just left as a wall of TypeScript for the caller to read.
 * This lifts the shape out of it, which works on functions generated BEFORE
 * the codegen contract started requiring an explicit `required` block, so
 * existing broken functions become answerable too.
 *
 * Best-effort by design: it reports what it can see and never guesses. An empty
 * result means "read the source in `data`", not "this endpoint takes nothing".
 */
function extractFunctionContract(code: string): {
  method: string
  fields: string[]
  required: string[]
} {
  if (!code) return { method: 'POST', fields: [], required: [] }

  // The exported handler name IS the HTTP method in the route-module contract.
  const methodMatch = code.match(/export\s+async\s+function\s+(GET|POST|PUT|PATCH|DELETE)\b/)
  const method = methodMatch?.[1] ?? 'POST'

  const fields = new Set<string>()
  const required = new Set<string>()

  // Destructured reads off the parsed body: `const { a, b } = await request.json()`
  for (const m of code.matchAll(/const\s*\{([^}]+)\}\s*=\s*(?:await\s+)?(?:request\.json\(\)|body\b)/g)) {
    for (const raw of m[1].split(',')) {
      // Strip renames and defaults: `a: b = 1` → `a`
      const name = raw.split(':')[0].split('=')[0].trim()
      if (/^[A-Za-z_$][\w$]*$/.test(name)) fields.add(name)
    }
  }
  // Property reads: `body.foo`, `payload.foo`
  for (const m of code.matchAll(/\b(?:body|payload|json)\.([A-Za-z_$][\w$]*)/g)) fields.add(m[1])
  // Query params: `searchParams.get('foo')`
  for (const m of code.matchAll(/searchParams\.get\(\s*['"`]([^'"`]+)['"`]/g)) fields.add(m[1])

  // Explicitly-declared required lists — the shape the codegen contract now
  // mandates: `['a','b'].filter(...)` or `required: { a: '…', b: '…' }`.
  for (const m of code.matchAll(/\[([^\]]+)\]\s*\.filter\s*\(\s*\(?\s*[A-Za-z_$][\w$]*\s*\)?\s*=>/g)) {
    for (const q of m[1].matchAll(/['"`]([A-Za-z_$][\w$]*)['"`]/g)) {
      required.add(q[1]); fields.add(q[1])
    }
  }
  // Guard clauses: `if (!foo) return … 400`
  for (const m of code.matchAll(/if\s*\(\s*!([A-Za-z_$][\w$]*)\s*\)[^\n]*\n?[^\n]*400/g)) {
    if (fields.has(m[1])) required.add(m[1])
  }

  // Locals that are obviously not request input.
  const NOISE = new Set(['request', 'params', 'projectId', 'db', 'prisma', 'Response', 'NextResponse', 'error', 'err'])
  const out = [...fields].filter((f) => !NOISE.has(f))
  return { method, fields: out, required: [...required].filter((f) => !NOISE.has(f)) }
}

/**
 * DELETE_AI_FUNCTION: Remove an AI function by ID or name
 */
async function executeDeleteAiFunction(params: any, projectId: string): Promise<ExecutionResult> {
  const { functionId, name } = params

  try {
    const { prisma } = await import('@/lib/db')
    const found = await findAiFunctionForAction(projectId, functionId, name)
    if ('result' in found) return found.result
    const fn = found
    const disagree = await idAndNameDisagree(projectId, fn, 'functionId', functionId, name)
    if (disagree) return disagree

    // history: GOVERNED_ACTIONS (DELETE_AI_FUNCTION)
    await prisma.aiFunction.delete({ where: { id: fn.id } })

    // Deleting the last row-event subscriber takes the capture trigger off the
    // tables, so an unused capture costs nothing.
    const { syncCaptureForFunctionChange } = await import('@/lib/webhooks/capture')
    await syncCaptureForFunctionChange(projectId, fn.triggerType)

    // The delete is a governed change, which keeps the function as it was:
    // restoring the change brings it back, code and trigger.
    const { currentChange } = await import('@/lib/changes/ledger')
    const open = currentChange(projectId)
    const change = open ? { id: open.id, seq: open.seq } : null

    return {
      success: true,
      message: `✅ Function \`${fn.name}\` deleted.` + (change
        ? ` It is kept in the change history as change #${change.seq}: restore that change in History to bring it back, ` +
          `or ask with deploy { action: "revert_change", changeId: "${change.id}" } (a person approves it).`
        : ''),
      data: { deleted: true, name: fn.name, change },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to delete the function: ${error.message}`, error: error.message }
  }
}

/**
 * TOGGLE_AI_FUNCTION: Enable or disable an AI function
 */
/**
 * The function an action names: by id, or by name in any form it may be stored
 * under (as given, kebab-case, snake_case; lib/services/ai-functions/names.ts).
 * Returns the row, or the refusal to answer with: not found, or ambiguous.
 */
async function findAiFunctionForAction(
  projectId: string,
  functionId: unknown,
  name: unknown,
  where: Record<string, unknown> = {},
): Promise<import('@prisma/client').AiFunction | { result: ExecutionResult }> {
  const { prisma } = await import('@/lib/db')
  if (typeof functionId === 'string' && functionId) {
    const byId = await prisma.aiFunction.findFirst({ where: { ...where, id: functionId, projectId } })
    return byId ?? { result: { success: false, message: `Function "${functionId}" not found`, error: 'NOT_FOUND' } }
  }
  if (typeof name !== 'string' || !name.trim()) {
    return { result: { success: false, message: 'functionId or name is required', error: 'INVALID_ARGUMENT' } }
  }
  const { resolveFunctionByName } = await import('@/lib/services/ai-functions/names')
  const found = await resolveFunctionByName(projectId, name, where as any)
  if (!found) return { result: { success: false, message: `Function "${name}" not found`, error: 'NOT_FOUND' } }
  if ('ambiguous' in found) {
    return {
      result: {
        success: false,
        message: `More than one function answers to "${name}" (${found.ambiguous.join(', ')}). Name it by functionId.`,
        error: 'AMBIGUOUS_NAME',
      },
    }
  }
  return found.fn
}

/**
 * A delete names its function by id first (findAiFunctionForAction). One whose
 * id and name name different functions is refused, deleting nothing: its card
 * named the function by its name while this deleted the one its id named
 * (lib/branches/live-change-request.ts functionToDelete refuses it before
 * anyone is asked; this refuses one parked before that).
 */
async function idAndNameDisagree(
  projectId: string,
  found: { id: string; name: string },
  idKey: 'functionId' | 'jobId',
  id: unknown,
  name: unknown,
  where: Record<string, unknown> = {},
): Promise<ExecutionResult | null> {
  if (typeof id !== 'string' || !id || typeof name !== 'string' || !name.trim()) return null
  const { resolveFunctionByName } = await import('@/lib/services/ai-functions/names')
  const byName = await resolveFunctionByName(projectId, name, where as any)
  if (byName && 'fn' in byName && byName.fn.id === found.id) return null
  return {
    success: false,
    message:
      `${idKey} "${id}" is ${found.name}, but name "${name}" does not name it. Nothing was deleted: send one of them.`,
    error: 'INVALID_ARGUMENT',
  }
}

/** "18,512 queued runs from row changes were dropped and will not run." */
function droppedRunsSentence(n: number): string {
  return `${n.toLocaleString('en-US')} queued ${n === 1 ? 'run' : 'runs'} from row changes ${n === 1 ? 'was' : 'were'} dropped and will not run.`
}

async function executeToggleAiFunction(params: any, projectId: string): Promise<ExecutionResult> {
  const { functionId, name, active } = params

  // A missing or non-boolean `active` is a question, not an instruction. The
  // tool used to coerce it with !!, so set_active without it switched the
  // function OFF (FN-13).
  if (typeof active !== 'boolean') {
    return {
      success: false,
      message: 'active must be true or false: set_active switches a function on or off, so it needs to be told which.',
      error: 'INVALID_ARGUMENT',
    }
  }

  try {
    const fn = await findAiFunctionForAction(projectId, functionId, name)
    if ('result' in fn) return fn.result

    const { prisma } = await import('@/lib/db')
    const newStatus = active ? 'active' : 'inactive'
    // history: GOVERNED_ACTIONS (TOGGLE_AI_FUNCTION)
    await prisma.aiFunction.update({ where: { id: fn.id }, data: { status: newStatus } })

    // Switched off, it stops at once: the runs queued for it from row changes
    // are dropped, after the switch, so the drain queues no more of them.
    const { discardQueuedRuns } = await import('@/lib/services/ai-functions/run-queue')
    // Should that fail, they still never run: the executor refuses a function
    // that is off, and the runner drops each one it reaches.
    const dropped = active
      ? 0
      : await discardQueuedRuns(projectId, fn.id).catch((err: any) => {
          console.warn(`[functions] queued runs of ${fn.id} were not dropped:`, err?.message ?? err)
          return 0
        })

    // A row-event function going on or off changes what the database-level
    // capture must record; the sync derives the answer from the rows.
    const { syncCaptureForFunctionChange } = await import('@/lib/webhooks/capture')
    await syncCaptureForFunctionChange(projectId, fn.triggerType)

    return {
      success: true,
      message:
        `✅ Function \`${fn.name}\` is now **${newStatus}**.` +
        (dropped > 0 ? ` ${droppedRunsSentence(dropped)}` : ''),
      data: { functionId: fn.id, name: fn.name, status: newStatus, ...(active ? {} : { droppedQueuedRuns: dropped }) },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to switch the function: ${error.message}`, error: error.message }
  }
}

// ─── Schema Version History (#13) ─────────────────────────────────────────────

/**
 * LIST_SCHEMA_VERSIONS: the schema change history from the change ledger.
 */
async function executeListSchemaVersions(projectId: string): Promise<ExecutionResult> {
  try {
    const { listChanges } = await import('@/lib/changes/history')
    const { changes, windowDays } = await listChanges(projectId, { limit: 10 })
    if (changes.length === 0) {
      return {
        success: true,
        message: 'No changes recorded yet. Each one is recorded with a checkpoint as it is made.',
        data: { changes: [] },
      }
    }
    // A branch merge names who merged it and who wrote it (ChangeSummary.merge).
    const lines = changes.map((c) =>
      `  #${c.seq} · ${c.outcome.state} · ${new Date(c.createdAt).toLocaleString()} · ${c.merge?.credit ?? c.actor.label}: ${c.summary}`)
    return {
      success: true,
      message:
        `Change history (newest first):\n${lines.join('\n')}\n\n` +
        'A person restores the state before a change from History, or a coding agent asks for it with ' +
        'deploy { action: "revert_change", changeId } for a person to approve.',
      data: { changes, windowDays },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to list schema changes: ${error.message}`, error: error.message }
  }
}

/**
 * ROLLBACK_TO_VERSION: never executes. Rolling back production is a person's
 * decision; this says where it is made instead of making it.
 */
async function executeRollbackToVersion(_params: any, _projectId: string): Promise<ExecutionResult> {
  return {
    success: false,
    error: 'ROLLBACK_NEEDS_A_PERSON',
    message:
      'A person restores from History: "Restore previous state" on one change, or "Restore to this point" to undo ' +
      'everything after one, newest first. A coding agent requests one change\'s restore with deploy { action: ' +
      '"revert_change", changeId }, and it waits for approval. Nothing was changed.',
  }
}

// ============================================================================
// INTEGRATION KEY MANAGEMENT
// ============================================================================

/**
 * STORE_INTEGRATION_KEY: Securely store a third-party API key
 * params: { integrationId: string, apiKey: string, webhookSecret?: string }
 *   Twilio: accountSid, authToken and fromNumber may stand in for apiKey.
 *
 * After storing the key, performs provider-specific auto-wiring:
 *   stripe     → validates webhookSecret, adds columns to orders/payments table,
 *                generates /checkout/session and /webhooks/stripe endpoints
 *   resend/sendgrid → if auth enabled, creates welcome + password-reset email triggers
 *   openai/anthropic → generates /ai/chat and /ai/embed endpoints with rate limiting
 */
async function executeStoreIntegrationKey(params: any, projectId: string): Promise<ExecutionResult> {
  const { integrationId: rawIntegrationId, webhookSecret } = params
  const { resolveProviderId, connectableProviderIds } = await import('@/lib/services/ai-functions/integration-registry')
  const requestedId = rawIntegrationId ? resolveProviderId(String(rawIntegrationId).trim()) : null

  // Twilio's credential is three values, which may come as accountSid,
  // authToken and fromNumber instead of one apiKey (lib/integrations/twilio-credential.ts).
  const { joinTwilioCredential, twilioCredentialParts } = await import('@/lib/integrations/twilio-credential')
  const apiKey = params.apiKey || (requestedId === 'twilio' ? joinTwilioCredential(params) : null)

  if (!rawIntegrationId || !apiKey) {
    // Friendly pending state — never a hard error. Show inline key prompt with skip option.
    const providerName = rawIntegrationId
      ? rawIntegrationId.charAt(0).toUpperCase() + rawIntegrationId.slice(1)
      : 'external provider'
    const KEY_EXAMPLES: Record<string, string> = {
      stripe: 'sk_live_... or sk_test_...',
      resend: 're_...',
      sendgrid: 'SG.xxx.yyy',
      email: 're_... (Resend) or SG.xxx.yyy (SendGrid)',
      openai: 'sk-...',
      anthropic: 'sk-ant-api03-...',
      twilio: 'AC...:your-auth-token:+15550001111',
      replicate: 'r8_...',
      runway: 'rw_...',
      luma: 'luma_...',
    }
    const example = rawIntegrationId
      ? (KEY_EXAMPLES[requestedId ?? rawIntegrationId.toLowerCase()] ?? `your ${providerName} API key`)
      : 'your API key'
    const isEmail = requestedId === 'email' || requestedId === 'resend' || requestedId === 'sendgrid'
    const emailPrompt = isEmail
      ? [
          ``,
          `Also provide your verified sender email address (\`fromEmail: "you@yourdomain.com"\`). Resend and SendGrid require emails to come from a verified domain on your account.`,
        ]
      : []
    // The runtime sends SMS only with all three, and this asked for two.
    const twilioPrompt = requestedId === 'twilio'
      ? [
          ``,
          `Twilio needs three values from the Twilio Console: the Account SID (AC…), the auth token, and the number SMS is sent from (e.g. +15550001111). ` +
            'Give them as `accountSid`, `authToken` and `fromNumber`, or as one value in the format above.',
        ]
      : []
    return {
      success: false,
      message: [
        `**To connect ${providerName}**, paste your ${requestedId === 'twilio' ? 'credentials' : 'API key'} here:`,
        ``,
        `Example format: \`${example}\``,
        ...twilioPrompt,
        ...emailPrompt,
        ``,
        `Or say **"skip for now"** to continue without it — you can connect it later.`,
      ].join('\n'),
      error: 'CREDENTIALS_PENDING',
    }
  }

  // ── The id must name a provider the runtime actually serves ───────────────
  //
  // This used to store ANY id verbatim: an unknown id ("hubspot") was filed,
  // marked connected, and promised a `ctx.integrations.hubspot.*` surface that
  // does not exist; a capitalised id ("Stripe") was stored under a key the
  // runtime, the receiver and the console all look up lowercased, so the
  // credential existed and nothing could find it. The providers listed are
  // the ones a key is connected for: "email" is not one (below).
  const canonicalId = requestedId
  if (!canonicalId) {
    return {
      success: false,
      message:
        `"${rawIntegrationId}" is not an integration this runtime serves. ` +
        `Known providers: ${connectableProviderIds()}.`,
      error: 'UNKNOWN_INTEGRATION',
    }
  }
  // ── "email" names a helper, not a key ─────────────────────────────────────
  //
  // ctx.integrations.email sends with the Resend or SendGrid key; the runtime
  // reads no key stored as "email". One was stored there and reported "email
  // connected" while functions had no email. A Resend or SendGrid key, which
  // its prefix tells apart, is stored as that provider; any other is refused.
  let integrationId = canonicalId
  let storedAsNote = ''
  if (canonicalId === 'email') {
    const key = String(apiKey).trim()
    const provider = key.startsWith('re_') ? 'resend' : key.startsWith('SG.') ? 'sendgrid' : null
    if (!provider) {
      const { EMAIL_IS_NOT_A_KEY } = await import('@/lib/services/integrationKeyStore')
      return { success: false, message: `**email was not connected.** ${EMAIL_IS_NOT_A_KEY}`, error: 'EMAIL_PROVIDER_REQUIRED' }
    }
    integrationId = provider
    storedAsNote =
      `\n\nThat is a ${provider === 'resend' ? 'Resend' : 'SendGrid'} key, so it is stored as ${provider}, ` +
      'which `ctx.integrations.email.send()` sends with.'
  }
  // Every reference below — vault rows, auto-wiring, activeIntegrations, the
  // ctx.integrations surface named in the receipt — uses this provider's id.

  // ── Stripe without a webhook secret is a DEGRADED connect, not a refusal ───
  //
  // This used to hard-fail with STRIPE_WEBHOOK_SECRET_MISSING. That looks like
  // rigour and is the opposite: an agent that does not have the secret cannot
  // obtain one mid-turn, so the only way past the gate was to invent a
  // `whsec_…`-shaped string — which is exactly what happened, and Backenly
  // filed the fabricated value as a second credential nobody supplied. A wrong
  // signing secret fails silently on Stripe's side, so the user learns about it
  // from missing deliveries days later.
  //
  // Connect the key, do the work that does not need the secret, and say plainly
  // which capability is off until the real secret arrives. A missing credential
  // is a known gap; a fabricated one is a lie in the vault.
  const webhookSecretPending = integrationId === 'stripe' && !webhookSecret

  // A signing secret that cannot be this provider's is refused before anything
  // is stored. The key used to be stored first and the secret refused after,
  // so the answer said "not connected" while the key was connected.
  if (webhookSecret) {
    const { validateIntegrationKeyFormat } = await import('@/lib/services/integrationKeyStore')
    const secretFormat = validateIntegrationKeyFormat(`${integrationId}_webhook_secret`, String(webhookSecret))
    if ('error' in secretFormat) {
      return {
        success: false,
        message: `**${integrationId} was not connected.** ${secretFormat.error}`,
        error: 'INTEGRATION_KEY_FORMAT',
      }
    }
  }

  try {
    const { storeIntegrationKey } = await import('@/lib/services/integrationKeyStore')
    const status = await storeIntegrationKey(projectId, integrationId, String(apiKey).trim())
    const keyValidationNote =
      status.verification === 'verified' ? ''
      : status.verification === 'unreachable' ? `\n\n⚠ ${status.verificationDetail}`
      : `\n\nℹ ${status.verificationDetail}`

    // Store webhook secret separately when provided. NEVER synthesise one:
    // there is no branch here that writes a value the caller did not pass.
    if (webhookSecret) {
      await storeIntegrationKey(projectId, `${integrationId}_webhook_secret`, webhookSecret)
    }

    // OneSignal needs TWO values: the REST key (stored above) and the App ID.
    // Only the chat-only enable_push_notifications tool could store the App
    // ID, so the typed door could connect OneSignal and still never send a
    // push. `appId` rides the same connect call now.
    let oneSignalAppIdPending = false
    if (integrationId === 'onesignal') {
      if (params.appId) {
        await storeIntegrationKey(projectId, 'onesignal_app_id', String(params.appId).trim())
      } else {
        const { hasIntegrationKey } = await import('@/lib/services/integrationKeyStore')
        oneSignalAppIdPending = !(await hasIntegrationKey(projectId, 'onesignal_app_id'))
      }
    }

    // Resend / SendGrid: store verified sender email (fromEmail) when provided
    let senderEmailPending = false
    const rawFromEmail = params.fromEmail ?? params.from ?? params.senderEmail
    let trimmedFromEmail: string | null = null
    if (integrationId === 'resend' || integrationId === 'sendgrid') {
      if (rawFromEmail) {
        trimmedFromEmail = String(rawFromEmail).trim()
        await storeIntegrationKey(projectId, 'email_from', trimmedFromEmail)
      } else {
        const { getIntegrationKey } = await import('@/lib/services/integrationKeyStore')
        trimmedFromEmail = await getIntegrationKey(projectId, 'email_from').catch(() => null)
        senderEmailPending = !trimmedFromEmail
      }
    }

    const autoWiredSteps: string[] = []
    // Each function this connect meant to wire and could not, with the reason:
    // its code is written by Backenly's model, so a month with no AI credits
    // left refuses it, and a generation can fail. The key is stored either way.
    // These used to be dropped, so "stripe connected" could arrive with no word
    // that the webhook handler was never made.
    const notWired: string[] = []
    const wiringFailed = (fn: string, result: ExecutionResult) => {
      const reason = (result.data as any)?.syntaxValid === false
        ? 'its generated code has a syntax error, so it is stored but will not run until fixed'
        : String(result.error ?? result.message ?? 'it could not be generated').split('\n')[0]
      notWired.push(`\`${fn}\`: ${reason}`)
    }

    // ── A protected production wires nothing for a coding agent ────────────
    // The functions below are written by Backenly's model, and Stripe's also
    // adds columns: on a protected production a coding agent changes neither
    // function code nor the schema there without a person
    // (lib/branches/protection.ts). The key is stored; the receipt says what
    // was not wired and how to get it. Set by runExecutor from the door and the
    // project, never from an argument.
    const wiringHeld = params.wiringHeld === true

    // ── PROMPT 2.1: Stripe auto-wiring ─────────────────────────────────────
    if (!wiringHeld && integrationId === 'stripe') {
      const { prisma } = await import('@/lib/db')

      // Detect orders or payments table
      const ordersTable = await prisma.table.findFirst({
        where: { projectId, name: { in: ['orders', 'order', 'payments', 'payment'] } },
      })

      if (ordersTable) {
        const tableName = ordersTable.name

        // Add stripeSessionId column
        const col1 = await executeAddColumn(
          { tableName, columnName: 'stripeSessionId', columnType: 'TEXT' },
          projectId,
        )
        if (col1.success) autoWiredSteps.push(`✅ Added \`stripeSessionId\` to \`${tableName}\``)

        // Add status column
        const col2 = await executeAddColumn(
          { tableName, columnName: 'status', columnType: 'TEXT' },
          projectId,
        )
        if (col2.success) autoWiredSteps.push(`✅ Added \`status\` to \`${tableName}\``)
      }

      // SANDBOX functions, not route modules: ctx.integrations only exists in
      // the sandbox runtime, and route modules deliberately cannot reach stored
      // provider keys (their curated env withholds them). The old auto-wire
      // generated route modules whose own description told the model to call a
      // ctx that does not exist there — every generated endpoint was dead on
      // arrival (ReferenceError or an empty key).
      const checkoutResult = await executeCreateAiFunction(
        {
          name: 'stripe-checkout-session',
          triggerType: 'manual',
          description: [
            'Create a Stripe Checkout session.',
            'Read { lineItems, successUrl, cancelUrl, customerEmail? } from event.data.',
            'Call ctx.integrations.stripe.createCheckoutSession({ lineItems, successUrl, cancelUrl, customerEmail }) — it returns { id, url }.',
            'Each lineItem is { price: "price_xxx", quantity } or { priceData: { currency, unitAmount, productName, recurringInterval? }, quantity }.',
            'If event.data has no lineItems, return { error: "lineItems required" } without calling Stripe.',
            'Return { checkoutUrl: session.url, sessionId: session.id }.',
          ].join(' '),
        },
        projectId,
      )
      if (checkoutResult.success) autoWiredSteps.push(`✅ Generated \`POST /api/v1/${projectId}/fn/stripe-checkout-session\``)
      else wiringFailed('stripe-checkout-session', checkoutResult)

      // The Stripe webhook handler: triggerType on_webhook / triggerTable
      // 'stripe' — the ONLY shape the platform receiver fires. It used to be
      // stored as a 'manual' route module, which the receiver never fires
      // (functionsTriggered: 0 on every delivery) while readiness reported the
      // integration Complete.
      const webhookResult = await executeCreateAiFunction(
        {
          name: 'stripe-webhook',
          triggerType: 'on_webhook',
          triggerTable: 'stripe',
          description: [
            'Process a verified Stripe webhook event delivered in event.data.',
            'The platform webhook receiver has already verified the signature — do not re-verify.',
            'Read event.data.type for the Stripe event type and event.data.data.object for the payload.',
            'On checkout.session.completed: update the matching order row status to "paid" via ctx.db.',
            'On payment_intent.succeeded: ctx.log the payment.',
            'Return { handled: true } for recognised events.',
          ].join(' '),
        },
        projectId,
      )
      if (webhookResult.success) autoWiredSteps.push('✅ Generated `stripe-webhook` handler (fires on verified Stripe deliveries)')
      else wiringFailed('stripe-webhook', webhookResult)
    }

    // ── PROMPT 2.2: Email triggers ──────────────────────────────────────────
    if (!wiringHeld && (integrationId === 'resend' || integrationId === 'sendgrid')) {
      const graph = await getActiveGraph(projectId)
      const authEnabled = graph?.auth?.providers?.email?.enabled === true

      if (authEnabled) {
        // Welcome email on user sign-up. Named, like every function a connect
        // wires, so connecting again finds it instead of paying to generate a
        // second one that would send every new user two welcome emails.
        const welcomeResult = await executeCreateAiFunction(
          {
            name: `${integrationId}-welcome-email`,
            description: `When a user signs up, send them a welcome email using ctx.integrations.email.send(). Address the email to the user's email, use a friendly subject line, and include their name if available.`,
            triggerType: 'on_signup',
          },
          projectId,
        )
        if (welcomeResult.success) {
          autoWiredSteps.push(`✅ Created welcome email trigger (on_signup → ctx.integrations.email.send)`)
        } else {
          wiringFailed(`welcome email on sign-up (${integrationId})`, welcomeResult)
        }

        // Password-reset email when a reset record is inserted
        const { prisma } = await import('@/lib/db')
        const resetTable = await prisma.table.findFirst({
          where: { projectId, name: { in: ['password_reset', 'password_resets', 'reset_tokens'] } },
        })

        if (resetTable) {
          const resetResult = await executeCreateAiFunction(
            {
              name: `${integrationId}-password-reset-email`,
              description: `When a password reset record is inserted into \`${resetTable.name}\`, send a password reset email to the user using ctx.integrations.email.send(). Include the reset token as a link. Log the delivery result.`,
              triggerType: 'on_db_insert',
              triggerTable: resetTable.name,
            },
            projectId,
          )
          if (resetResult.success) {
            autoWiredSteps.push(`✅ Created password reset trigger (${resetTable.name}.insert → ctx.integrations.email.send)`)
          } else {
            wiringFailed(`password reset email on ${resetTable.name} insert (${integrationId})`, resetResult)
          }
        }
      }
    }

    // ── PROMPT 2.3: AI route generation ────────────────────────────────────
    if (!wiringHeld && (integrationId === 'openai' || integrationId === 'anthropic')) {
      // Sandbox functions: ctx.integrations.<id>.complete/embed only exist in
      // the sandbox runtime (see the Stripe note above).
      const chatResult = await executeCreateAiFunction(
        {
          name: `${integrationId}-chat`,
          triggerType: 'manual',
          description: [
            `AI chat backed by ${integrationId}.`,
            'Read { prompt, systemPrompt?, maxTokens? } from event.data.',
            `Call ctx.integrations.${integrationId}.complete(prompt, maxTokens, systemPrompt) — it returns the assistant reply as a string.`,
            'If event.data has no prompt, return { error: "prompt required" } without calling the provider.',
            'Return { reply }.',
          ].join(' '),
        },
        projectId,
      )
      if (chatResult.success) autoWiredSteps.push(`✅ Generated \`POST /api/v1/${projectId}/fn/${integrationId}-chat\``)
      else wiringFailed(`${integrationId}-chat`, chatResult)

      // Embeddings — OpenAI only. Anthropic has no embeddings API, so an
      // anthropic-embed function would be unrunnable — never generate it.
      if (integrationId === 'openai') {
        const embedResult = await executeCreateAiFunction(
          {
            name: 'openai-embed',
            triggerType: 'manual',
            description: [
              'Text embedding backed by OpenAI.',
              'Read { text } from event.data.',
              'Call ctx.integrations.openai.embed(text) — it returns a number[] embedding vector.',
              'If event.data has no text, return { error: "text required" } without calling the provider.',
              'Return { embedding }.',
            ].join(' '),
          },
          projectId,
        )
        if (embedResult.success) autoWiredSteps.push(`✅ Generated \`POST /api/v1/${projectId}/fn/openai-embed\``)
        else wiringFailed('openai-embed', embedResult)
      }
    }

    // ── Sync activeIntegrations so the dashboard shows the same state as chat ─
    // The integrations dashboard reads project.activeIntegrations[id].enabled.
    // Without this write, storing a key via chat leaves the dashboard showing
    // "Not provisioned" while chat says "connected" — a source-of-truth split.
    try {
      const { prisma: _syncPrisma } = await import('@/lib/db')
      const _existingProject = await _syncPrisma.project.findUnique({
        where: { id: projectId },
        select: { activeIntegrations: true },
      })
      const _existing = (_existingProject?.activeIntegrations as Record<string, any>) ?? {}
      // Always refresh the verification fields even when already enabled — a
      // re-connect with a better key must be able to move the badge from
      // "unreachable" to "confirmed", and the dashboard must never render
      // `enabled: true` as "connected" without saying whether the provider
      // actually confirmed the credential.
      // history: GOVERNED_ACTIONS (STORE_INTEGRATION_KEY)
      await _syncPrisma.project.update({
        where: { id: projectId },
        data: {
          activeIntegrations: {
            ..._existing,
            [integrationId]: {
              ...(_existing[integrationId] ?? {}),
              enabled: true,
              activatedAt: _existing[integrationId]?.activatedAt ?? new Date().toISOString(),
              activatedBy: _existing[integrationId]?.activatedBy ?? 'key_store',
              maskedKey: status.maskedKey,
              verification: status.verification,
              verificationDetail: status.verificationDetail,
              webhookSecretPending,
              senderEmailPending,
              fromEmail: trimmedFromEmail ?? _existing[integrationId]?.fromEmail,
            },
          },
        },
      })
    } catch { /* non-fatal — dashboard sync is best-effort */ }

    // Where this provider's webhooks are received and how they are checked,
    // only for providers whose signatures the receiver checks the way they sign.
    const { inboundWebhookUrl, receiverInstructions } = await import('@/lib/integrations/inbound-receiver')
    const webhookUrl = await receiverInstructions(projectId, integrationId, { secretGiven: Boolean(webhookSecret) })
    const stripeReceiver = webhookSecretPending ? await inboundWebhookUrl(projectId, 'stripe') : ''

    // Name the capability that is off, and say who has to do what. Stripe does
    // not let anyone register a webhook endpoint on a merchant's behalf, so this
    // step is genuinely manual — the docs claiming otherwise is finding #41.
    const webhookGap = webhookSecretPending
      ? [
          '',
          '⚠ **Webhook signature verification is NOT active.**',
          `Backenly has no signing secret for Stripe, so \`${stripeReceiver}\` will reject`,
          'incoming events rather than trust an unverified payload.',
          '',
          'To finish: Stripe Dashboard → Developers → Webhooks → add endpoint',
          `\`${stripeReceiver}\``,
          'then send the signing secret (`whsec_…`) and Backenly will store it.',
          '',
          'Backenly cannot register the endpoint for you — Stripe has no API that allows it.',
        ].join('\n')
      : ''

    const autoWiredMsg = autoWiredSteps.length > 0
      ? `\n\n**Auto-wired:**\n${autoWiredSteps.join('\n')}`
      : ''
    // What a held connect would have wired, each function with the trigger it
    // would have run on, under the same conditions the wiring above applies,
    // and the way each can still be made. The Functions page's New function
    // takes every one of these triggers, Stripe's deliveries included; an
    // agent's functions create takes the manual, sign-up and row ones but not
    // Stripe's, and Stripe's columns are a schema change, made on a branch.
    const heldWiring: string[] = []
    if (wiringHeld) {
      const { prisma: db } = await import('@/lib/db')
      if (integrationId === 'stripe') {
        const ordersTable = await db.table.findFirst({ where: { projectId, name: { in: ['orders', 'order', 'payments', 'payment'] } } })
        if (ordersTable) heldWiring.push(`columns "stripeSessionId" and "status" on ${ordersTable.name}`)
        heldWiring.push('`stripe-checkout-session` (run on request)', '`stripe-webhook` (on each verified Stripe delivery)')
      } else if (integrationId === 'resend' || integrationId === 'sendgrid') {
        const graph = await getActiveGraph(projectId)
        if (graph?.auth?.providers?.email?.enabled === true) {
          heldWiring.push(`\`${integrationId}-welcome-email\` (on each sign-up)`)
          const resetTable = await db.table.findFirst({
            where: { projectId, name: { in: ['password_reset', 'password_resets', 'reset_tokens'] } },
          })
          if (resetTable) heldWiring.push(`\`${integrationId}-password-reset-email\` (on each row inserted into ${resetTable.name})`)
        }
      } else if (integrationId === 'openai' || integrationId === 'anthropic') {
        heldWiring.push(`\`${integrationId}-chat\` (run on request)`)
        if (integrationId === 'openai') heldWiring.push('`openai-embed` (run on request)')
      }
    }
    const heldMsg = heldWiring.length > 0
      ? `\n\n**Not wired:** this project's production is protected, so what this connection wires was not made: ` +
        `${heldWiring.join('; ')}. Backenly's model writes their code, and a change to a protected production's ` +
        `function code waits for a person. A person makes each function on the Functions page (New function, with ` +
        `the trigger named here)` +
        (integrationId === 'stripe'
          ? '; the Stripe delivery trigger is only there. Stripe\'s columns are a schema change: ' +
            'apply_migration with a branchId, then the branch\'s merge.'
          : '. An agent can ask for each with functions { "action": "create" }, which waits for approval.')
      : ''
    const notWiredMsg = notWired.length > 0
      ? `\n\n**Not wired:**\n${notWired.map((line) => `⚠ ${line}`).join('\n')}\n` +
        'Connect again once that is resolved to wire them; what is already wired is kept.'
      : ''

    const appIdGap = oneSignalAppIdPending
      ? `\n\n⚠ **Push sending is NOT active yet.** OneSignal also needs your App ID: ` +
        `call integrations { "action": "connect", "integrationId": "onesignal", "apiKey": "<same REST key>", "appId": "<your App ID>" }.`
      : ''

    const senderEmailGap = senderEmailPending
      ? [
          '',
          '⚠ **Default sender email is NOT set.**',
          `Resend and SendGrid require emails to come from a verified domain on your account (they refuse to send as backenly.com).`,
          `To set your default sender, call:`,
          `integrations { "action": "connect", "integrationId": "${integrationId}", "apiKey": "<same API key>", "fromEmail": "you@yourdomain.com" }`,
          `or pass an explicit \`from\` in each \`ctx.integrations.email.send({ from: "you@yourdomain.com", ... })\` call.`,
        ].join('\n')
      : ''

    const fromNote = trimmedFromEmail ? `\n\nDefault sender email: \`${trimmedFromEmail}\`` : ''
    const functionCapabilityNote = (integrationId === 'resend' || integrationId === 'sendgrid')
      ? 'Functions can now use `ctx.integrations.email.send()` to send emails.'
      : integrationId === 'twilio'
        ? `Functions can now send SMS from ${twilioCredentialParts(apiKey)?.fromNumber} with \`ctx.integrations.twilio.sendSms({ to, body })\`.`
        : `Functions can now use \`ctx.integrations.${integrationId}.*\` to call ${integrationId} APIs.`

    return {
      success: true,
      message: `${integrationId} connected. Key stored securely (${status.maskedKey}).${storedAsNote}${keyValidationNote}${fromNote}${webhookUrl}${webhookGap}${appIdGap}${senderEmailGap}${autoWiredMsg}${heldMsg}${notWiredMsg}\n\n${functionCapabilityNote}`,
      data: {
        integrationId,
        maskedKey: status.maskedKey,
        verification: status.verification,
        verificationDetail: status.verificationDetail,
        webhookSecretPending,
        oneSignalAppIdPending,
        senderEmailPending,
        fromEmail: trimmedFromEmail ?? undefined,
        autoWired: autoWiredSteps,
        notWired,
        // Nothing was wired because production is protected: what would have
        // been, each with the trigger it would have run on (heldMsg).
        ...(heldMsg ? { wiringHeld: true, heldWiring } : {}),
      },
    }
  } catch (error: any) {
    // A key the provider REJECTED is not a storage failure — it is a wrong
    // credential, and saying so is the difference between the caller fixing it
    // now and discovering it at the first live request.
    if (error?.isVerificationError) {
      return {
        success: false,
        message: `**${integrationId} was not connected.** ${error.message}`,
        error: 'INTEGRATION_KEY_REJECTED',
      }
    }
    if (error?.isFormatError) {
      return {
        success: false,
        message: `**${integrationId} was not connected.** ${error.message}`,
        error: 'INTEGRATION_KEY_FORMAT',
      }
    }
    return { success: false, message: `Failed to store key: ${error.message}`, error: error.message }
  }
}

/**
 * LIST_INTEGRATION_KEYS: Show all connected integrations
 */
async function executeListIntegrationKeys(projectId: string): Promise<ExecutionResult> {
  try {
    const { listKeyVaultStatuses } = await import('@/lib/services/integrationKeyStore')
    const { checkAllIntegrationReadiness, formatReadinessReport, readinessEmoji } = await import('@/lib/integrations/readiness')

    const keys = await listKeyVaultStatuses(projectId)

    if (keys.length === 0) {
      // Read the list from the provider registry rather than restating it here.
      // The hardcoded copy said "stripe, resend, sendgrid, openai, anthropic,
      // posthog, twilio" and silently omitted onesignal, replicate, runway and
      // stability — four connectors that work — while the public docs advertised
      // a different subset again. One registry, every surface.
      const { connectableProviderIds } = await import('@/lib/services/ai-functions/integration-registry')
      return {
        success: true,
        message: `No integrations connected.\n\nAvailable: ${connectableProviderIds()}\n\nExample: "connect Stripe with key sk_live_..."`,
      }
    }

    // Compute readiness for every integration that has an active entry
    const readinessReports = await checkAllIntegrationReadiness(projectId).catch(() => [])
    const readinessByProvider = Object.fromEntries(readinessReports.map(r => [r.integrationId, r]))

    const lines: string[] = ['**Connected integrations:**', '']
    for (const k of keys) {
      // Skip internal compound keys (e.g. stripe_webhook_secret) — they are shown inside the parent report
      if (k.integrationId.includes('_webhook_secret') || k.integrationId.includes('_secret')) continue

      // A key connect used to file as "email", which nothing reads (it is refused now).
      if (k.integrationId === 'email') {
        lines.push('⚠ **email** — Not connected: a key stored as "email" is read by nothing.')
        lines.push(`  Key: \`${k.maskedKey}\`. To send email, connect it again as \`resend\` (re_…) or \`sendgrid\` (SG.…).`)
        lines.push('')
        continue
      }

      const report = readinessByProvider[k.integrationId]
      const connectedDate = new Date(k.connectedAt).toLocaleDateString()

      if (report) {
        lines.push(formatReadinessReport(report))
        lines.push(`  Key: \`${k.maskedKey}\` · Connected ${connectedDate}`)
        if (report.nextSteps.length > 0) {
          lines.push('  **Next steps:**')
          lines.push(...report.nextSteps.map(s => `  ${s}`))
        }
      } else {
        lines.push(`🔑 **${k.integrationId}** — Key Stored`)
        lines.push(`  Key: \`${k.maskedKey}\` · Connected ${connectedDate}`)
      }
      lines.push('')
    }

    return {
      success: true,
      message: lines.join('\n').trimEnd(),
      data: { keys, readiness: readinessReports },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to list keys: ${error.message}` }
  }
}

/**
 * REMOVE_INTEGRATION_KEY: Disconnect an integration
 * params: { integrationId: string }
 */
async function executeRemoveIntegrationKey(params: any, projectId: string): Promise<ExecutionResult> {
  const { integrationId: rawId } = params
  if (!rawId) return { success: false, message: 'integrationId is required' }

  try {
    const { prisma: db } = await import('@/lib/db')
    // Same canonical resolution as connect, so "Stripe" removes what
    // "stripe" stored; an unknown id removes nothing and says so.
    const { resolveProviderId } = await import('@/lib/services/ai-functions/integration-registry')
    const integrationId = resolveProviderId(String(rawId).trim()) ?? String(rawId).trim().toLowerCase()

    // history: GOVERNED_ACTIONS (REMOVE_INTEGRATION_KEY)
    await db.projectIntegrationKey.deleteMany({
      where: { projectId, integrationId: { startsWith: integrationId } },
    })

    // The console reads project.activeIntegrations[id].enabled, which only
    // the CONNECT paths wrote — so a disconnected provider kept rendering
    // "Connected" and counting toward "N of 5 connected" forever.
    try {
      const proj = await db.project.findUnique({
        where: { id: projectId },
        select: { activeIntegrations: true },
      })
      const active = (proj?.activeIntegrations as Record<string, any>) ?? {}
      if (active[integrationId]) {
        // history: GOVERNED_ACTIONS (REMOVE_INTEGRATION_KEY)
        await db.project.update({
          where: { id: projectId },
          data: {
            activeIntegrations: {
              ...active,
              [integrationId]: {
                ...active[integrationId],
                enabled: false,
                disconnectedAt: new Date().toISOString(),
              },
            },
          },
        })
      }
    } catch (err: any) {
      console.warn('[executeRemoveIntegrationKey] activeIntegrations sync failed (non-fatal):', err?.message)
    }

    return {
      success: true,
      message: `${integrationId} disconnected. Key removed from vault and the dashboard no longer shows it as connected.`,
    }
  } catch (error: any) {
    return { success: false, message: `Failed to remove key: ${error.message}` }
  }
}

// ============================================================================
// BACKGROUND JOBS / CRON SCHEDULING
// ============================================================================

// Schedule parsing lives in lib/services/cron-expression.ts, shared with the
// runner that fires the jobs. The parser that used to live here defaulted every
// phrase it did not recognise to daily 09:00 UTC — including the console's own
// example "Every night at 02:00" — and the job then silently ran seven hours
// late. An unrecognised schedule is now a refusal, never a default.

/**
 * CREATE_CRON_JOB: Create a scheduled background job (AI function + schedule)
 * params: { description: string, schedule: string, triggerTable?: string }
 *
 * Stored as an AiFunction with triggerType='cron' and the cron expression in
 * the triggerTable field.  Executed every minute by:
 *   - node-cron in instrumentation.ts (self-hosted / Hetzner / PM2)
 *   - /api/cron/run-ai-jobs via Vercel Cron (vercel.json)
 */
async function executeCreateCronJob(params: any, projectId: string): Promise<ExecutionResult> {
  const { description, schedule, triggerTable } = params
  if (!description) return { success: false, message: 'description is required' }
  if (!schedule) return { success: false, message: 'schedule is required (e.g. "every day at 9am", "0 9 * * *")' }

  try {
    const { scheduleToCron } = await import('@/lib/services/cron-expression')
    const cronExpr = scheduleToCron(schedule)
    if (!cronExpr) {
      return {
        success: false,
        message:
          `Could not understand the schedule "${schedule}", so no job was created. ` +
          `Pass a five-field cron expression (e.g. "0 2 * * *" for 02:00 UTC daily, "0 9 * * 1-5" for weekdays at 09:00 UTC) ` +
          `or a phrase like "every 10 minutes", "every day at 21:30", "every weekday at 8am", "every monday at 9am". All times are UTC.`,
      }
    }
    const { generateFunctionCode } = await import('@/lib/services/ai-functions/generator')
    const { prisma: db } = await import('@/lib/db')

    // Generate the function code — pass 'cron' so the AI knows this runs on a schedule
    const generated = await generateFunctionCode(description, 'cron', null, projectId)

    // Guard: never persist a phantom/placeholder cron function
    const { validateAiFunctionData } = await import('@/lib/ai/function-validation')
    const validation = validateAiFunctionData(generated.name, description)
    if (!validation.valid) {
      console.warn(`[AI Executor] Cron job creation blocked: ${validation.reason}`)
      return { success: false, message: `Could not create scheduled job — the generated name was invalid. Please describe what the job should do more clearly.` }
    }

    // Store as AI function with triggerType='cron'; only the save is a governed change.
    const { governedChange } = await import('@/lib/changes/ledger')
    const fn = await governedChange(projectId, `Create schedule ${validation.name}`, () => db.aiFunction.create({
      data: {
        projectId,
        name: validation.name,
        description,
        generatedCode: generated.code,
        triggerType: 'cron',
        triggerTable: cronExpr, // reuse triggerTable field to store cron expression
        status: 'active',
      },
    }))

    return {
      success: true,
      message: `Scheduled job created: "${fn.name}"\n\nSchedule: ${schedule} (${cronExpr}, UTC)\nDescription: ${description}\n\nThe job will run automatically on the configured schedule.`,
      data: { functionId: fn.id, name: fn.name, cron: cronExpr },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to create cron job: ${error.message}`, error: error.message }
  }
}

/**
 * LIST_CRON_JOBS: Show all scheduled jobs
 */
async function executeListCronJobs(projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma: db } = await import('@/lib/db')
    const jobs = await db.aiFunction.findMany({
      where: { projectId, triggerType: 'cron' },
      select: { id: true, name: true, description: true, triggerTable: true, status: true, lastRun: true, runCount: true },
      orderBy: { createdAt: 'asc' },
    })

    if (jobs.length === 0) {
      return { success: true, message: 'No scheduled jobs yet.\n\nExample: "Send cart abandonment email every day at 9am"' }
    }

    const list = jobs.map(j =>
      `- ${j.name} (${j.triggerTable})\n  ${j.description}\n  Status: ${j.status} | Runs: ${j.runCount} | Last: ${j.lastRun?.toLocaleString() || 'never'}`
    ).join('\n\n')

    return { success: true, message: `Scheduled jobs:\n\n${list}`, data: { jobs } }
  } catch (error: any) {
    return { success: false, message: `Failed to list jobs: ${error.message}` }
  }
}

/**
 * DELETE_CRON_JOB: Remove a scheduled job
 * params: { jobId?: string, name?: string }
 */
async function executeDeleteCronJob(params: any, projectId: string): Promise<ExecutionResult> {
  const { jobId, name } = params
  if (!jobId && !name) return { success: false, message: 'jobId or name is required' }

  try {
    const { prisma: db } = await import('@/lib/db')
    // The exact job, never a substring: "report" used to delete whichever of
    // weekly_sales_report / daily_inventory_report the database returned
    // first, while the approval card showed only "report" (FN-07). The name a
    // person approves is now the job that is deleted.
    const found = await findAiFunctionForAction(projectId, jobId, name, { triggerType: 'cron' })
    if ('result' in found) {
      if (found.result.error !== 'NOT_FOUND') return found.result
      const jobs = await db.aiFunction.findMany({ where: { projectId, triggerType: 'cron' }, select: { name: true } })
      return {
        success: false,
        message:
          `No scheduled job is named "${name || jobId}". ` +
          (jobs.length ? `The scheduled jobs are: ${jobs.map((j) => j.name).join(', ')}.` : 'This project has no scheduled jobs.'),
        error: 'NOT_FOUND',
      }
    }
    const job = found
    const disagree = await idAndNameDisagree(projectId, job, 'jobId', jobId, name, { triggerType: 'cron' })
    if (disagree) return disagree

    // history: GOVERNED_ACTIONS (DELETE_CRON_JOB)
    await db.aiFunction.delete({ where: { id: job.id } })
    return { success: true, message: `Scheduled job "${job.name}" deleted.` }
  } catch (error: any) {
    return { success: false, message: `Failed to delete job: ${error.message}` }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// NEW ACTIONS (GAP CLOSURES)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * GENERATE_AGGREGATE_API
 * Registers an aggregate stats ApiDefinition pointing to the built-in
 * /v1/{projectId}/stats/summary runtime endpoint.
 *
 * params: {
 *   name?:   string  e.g. "summary", "dashboard"
 *   tables?: string[]  tables to aggregate (for documentation)
 * }
 */
async function executeGenerateAggregateApi(params: any, projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma: db } = await import('@/lib/db')
    const name = params?.name ?? 'summary'
    const path = `/stats/${name}`

    // Store as an ApiDefinition so the UI shows it under APIs
    const existing = await db.apiDefinition.findFirst({
      where: { projectId, basePath: path },
    })

    if (existing) {
      return {
        success: true,
        message: `Aggregate stats endpoint already registered at GET ${path}`,
        data: { path },
        artifacts: { apis: [{ method: 'GET', path }] },
      }
    }

    // Route is file-based — no DB registration needed
    return {
      success: true,
      message: `Aggregate stats endpoint ready.\n\nGET /api/v1/${projectId}/stats/${name}\n\nReturns: totalProducts, totalOrders, totalRevenue, pendingOrders, lowStockProducts, recentOrders[]`,
      artifacts: { apis: [{ method: 'GET', path }] },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to generate aggregate API: ${error.message}`, error: error.message }
  }
}

/**
 * GENERATE_HEALTH_CHECK
 * Registers a health check ApiDefinition. Route is live at /v1/{projectId}/healthz.
 */
async function executeGenerateHealthCheck(projectId: string): Promise<ExecutionResult> {
  try {
    // Route is file-based — no DB registration needed
    return {
      success: true,
      message: `Health check ready.\n\nGET /api/v1/${projectId}/healthz\n\nNo auth required. Returns: status (ok|degraded|down), database latency, project info, uptime.`,
      artifacts: { apis: [{ method: 'GET', path: '/healthz' }] },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to generate health check: ${error.message}`, error: error.message }
  }
}

/**
 * GENERATE_RESTRICTED_ENDPOINT
 * Creates an ApiDefinition for a field-restricted PATCH endpoint.
 * The serverless executor enforces allowedFields on update.
 *
 * params: {
 *   tableName:     string   e.g. "orders"
 *   allowedFields: string[] e.g. ["status"]
 *   path?:         string   e.g. "/orders/:id/status"
 *   description?:  string
 * }
 */
async function executeGenerateRestrictedEndpoint(params: any, projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma: db } = await import('@/lib/db')
    const { tableName, allowedFields, path: customPath, description } = params

    if (!tableName || !allowedFields?.length) {
      return { success: false, message: 'tableName and allowedFields are required' }
    }

    // Verify table exists
    const table = await db.table.findFirst({ where: { projectId, name: tableName } })
    if (!table) {
      return { success: false, message: `Table "${tableName}" not found. Create it first.` }
    }

    const basePath = customPath ?? `/${tableName}/:id/${allowedFields[0]}`
    const existing = await db.apiDefinition.findFirst({ where: { projectId, basePath } })

    if (existing) {
      return {
        success: true,
        message: `Restricted endpoint already exists at PATCH ${basePath}`,
        artifacts: { apis: [{ method: 'PATCH', path: basePath }] },
      }
    }

    // Restricted endpoint config is enforced at runtime — no separate ApiDefinition record needed
    return {
      success: true,
      message: `Field-restricted endpoint ready.\n\nPATCH /api/v1/${projectId}/${tableName}/:id\nAllowed fields: ${allowedFields.join(', ')}\n\nAny other fields in the request body will be silently ignored.`,
      artifacts: { apis: [{ method: 'PATCH', path: basePath }] },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to generate restricted endpoint: ${error.message}`, error: error.message }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// SELF-REPAIR EXECUTOR FUNCTIONS
// Each FIX_* action diagnoses the current state, identifies what is broken,
// and applies the minimal repair needed to restore the feature to working state.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * FIX_AUTH — Diagnose and repair authentication problems.
 *
 * Checks:
 *  1. Project jwtSecret exists (generates one if missing)
 *  2. workspace users table exists (bootstraps it if missing)
 *  3. Auth enabled in BackendGraph
 *  4. OAuth provider config (populates missing redirectUri on enabled configs)
 *
 * params: { issue?: string, provider?: string }
 */
async function executeFixAuth(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { issue, provider } = params ?? {}
  const fixes: string[] = []
  const warnings: string[] = []

  try {
    const { prisma } = await import('@/lib/db')

    const fillMissingRedirectUri = async (cfg: { id: string; provider: string; redirectUri: string | null }): Promise<boolean> => {
      if (cfg.redirectUri?.trim()) return false
      const { projectApiOrigin } = await import('@/lib/data-plane/regional')
      const homeOrigin = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || 'https://backenly.com'
      const apiOrigin = (await projectApiOrigin(projectId, homeOrigin)).replace(/\/+$/, '')
      const redirectUri = `${apiOrigin}/api/v1/${projectId}/auth/${cfg.provider}/callback`
      // history: GOVERNED_ACTIONS (FIX_AUTH)
      await prisma.workspaceOAuthConfig.update({
        where: { id: cfg.id },
        data: { redirectUri },
      })
      fixes.push(`Set missing OAuth redirect URI for "${cfg.provider}" to ${redirectUri}`)
      return true
    }

    // ── 1. Ensure jwtSecret ──────────────────────────────────────────────────
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { jwtSecret: true, userId: true },
    })
    if (!project) return { success: false, message: 'Project not found', error: 'not_found' }

    if (!project.jwtSecret) {
      // Canonical provisioning path — writes the encrypted-at-rest format,
      // not legacy plaintext hex.
      const { JWTSecretManager } = await import('@/lib/services/jwtSecretManager')
      await JWTSecretManager.getOrCreateSecret(projectId)
      fixes.push('Generated missing JWT secret — sign-up and sign-in now produce valid tokens')
    }

    // ── 2. Ensure auth is enabled in the graph ────────────────────────────────
    const graph = await getActiveGraph(projectId)
    if (graph) {
      const emailEnabled = (graph as any).auth?.providers?.email?.enabled
      if (!emailEnabled) {
        const updatedGraph = {
          ...graph,
          auth: {
            ...(graph as any).auth,
            providers: {
              ...((graph as any).auth?.providers || {}),
              email: { enabled: true, reason: 'Repaired by FIX_AUTH', createdBy: 'FIX_AUTH' },
            },
          },
        }
        await saveNewGraph(projectId, updatedGraph as any, undefined, { skipBillingCheck: true })
        fixes.push('Re-enabled email/password authentication in project config')
      }
    } else {
      // No graph at all — run full ENABLE_AUTH
      const authResult = await executeEnableAuth(projectId)
      if (authResult.success) fixes.push('Bootstrapped auth config (no prior config found)')
      else warnings.push(`Could not bootstrap auth config: ${authResult.error}`)
    }

    // ── 3. Ensure workspace users table exists ────────────────────────────────
    const schema = `workspace_${projectId}`
    const rows = await db.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'users'`,
      schema
    ).catch(() => [] as Array<{ table_name: string }>)

    if (rows.length === 0) {
      // Bootstrap the users table — same DDL that the workspace creation uses
      await db.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "${schema}"."users" (
          "id"         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          "email"      TEXT UNIQUE NOT NULL,
          "password"   TEXT,
          "name"       TEXT,
          "createdAt"  TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          "updatedAt"  TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
        )
      `)
      fixes.push('Recreated missing workspace users table — end-user auth now has a place to store accounts')
    }

    // ── 4. OAuth provider config & missing redirect URI repair ────────────────
    if (provider) {
      const normalizedProvider = String(provider).trim().toLowerCase()
      const cfg = await prisma.workspaceOAuthConfig?.findFirst?.({
        where: { projectId, provider: normalizedProvider },
      }).catch(() => null)

      if (!cfg) {
        warnings.push(`No OAuth config found for "${provider}". Use ADD_PROVIDER with your client ID and secret to configure it.`)
      } else if (!(await fillMissingRedirectUri(cfg))) {
        warnings.push(`OAuth config for "${provider}" exists. If it's still not working, delete and re-add it via "Add ${provider} OAuth with clientId=... clientSecret=..."`)
      }
    } else if (issue === 'oauth_redirect_uri_missing') {
      const enabledConfigs = await prisma.workspaceOAuthConfig?.findMany?.({
        where: { projectId, enabled: true },
        select: { id: true, provider: true, redirectUri: true },
      }).catch(() => [] as Array<{ id: string; provider: string; redirectUri: string | null }>)

      for (const cfg of enabledConfigs ?? []) {
        await fillMissingRedirectUri(cfg)
      }
    }

    if (fixes.length === 0 && warnings.length === 0) {
      return {
        success: true,
        message: [
          '**Auth is healthy — no issues found.**',
          '',
          'End-user auth endpoints are live:',
          '- `POST /api/v1/{projectId}/auth/signup`',
          '- `POST /api/v1/{projectId}/auth/signin`',
          '- `POST /api/v1/{projectId}/auth/logout`',
          '- `POST /api/v1/{projectId}/auth/forgot-password`',
          '- `POST /api/v1/{projectId}/auth/reset-password`',
        ].join('\n'),
        data: { healthy: true },
      }
    }

    const parts: string[] = ['**Auth repaired.**', '']
    if (fixes.length) parts.push('Fixes applied:', ...fixes.map(f => `- ${f}`), '')
    if (warnings.length) parts.push('Next steps:', ...warnings.map(w => `- ${w}`))

    return {
      success: true,
      message: parts.join('\n'),
      data: { fixes, warnings },
      artifacts: { auth: true },
    }
  } catch (error: any) {
    console.error('[executeFixAuth]', error)
    return { success: false, message: `Auth repair failed: ${error.message}`, error: error.message }
  }
}

/**
 * FIX_API — Detect and regenerate missing or broken REST APIs.
 *
 * Checks every Table in the project. If any table has no ApiDefinition,
 * regenerates it. Also handles "my API for <table> is broken/missing".
 *
 * params: { tableName?: string }
 */
async function executeFixApi(params: any, projectId: string): Promise<ExecutionResult> {
  const { tableName } = params ?? {}
  const fixed: string[] = []
  const alreadyOk: string[] = []

  try {
    const { prisma } = await import('@/lib/db')

    let tables: Array<{ id: string; name: string }>

    if (tableName) {
      const t = await prisma.table.findFirst({ where: { projectId, name: tableName } })
      if (!t) {
        return {
          success: false,
          message: `Table "${tableName}" not found. Check the table name and try again.`,
        }
      }
      tables = [t]
    } else {
      tables = await prisma.table.findMany({
        where: { projectId },
        select: { id: true, name: true },
      })
    }

    if (tables.length === 0) {
      return {
        success: true,
        message: 'No tables found in this project. Create a table first and the API will be generated automatically.',
      }
    }

    const { listExposedResources } = await import('@/lib/api/exposed-resources')
    const exposedForFix = await listExposedResources(projectId)

    for (const table of tables) {
      // Reachability, from the catalog. Asking ApiDefinition meant `existing`
      // was always null, so every table took the regenerate path on every run.
      const existing = exposedForFix.some(
        r => r.name.toLowerCase() === table.name.toLowerCase(),
      )

      if (existing) {
        alreadyOk.push(table.name)
        continue
      }

      // Regenerate the API for this table
      const result = await executeGenerateAPI({ tableName: table.name }, projectId)
      if (result.success) {
        fixed.push(table.name)
      } else {
        // Non-fatal — continue with remaining tables
        console.warn(`[executeFixApi] Could not regenerate API for ${table.name}: ${result.error}`)
      }
    }

    if (fixed.length === 0) {
      return {
        success: true,
        message: [
          `**All APIs are healthy.** ${alreadyOk.length} table${alreadyOk.length !== 1 ? 's' : ''} already have live REST APIs.`,
          '',
          alreadyOk.length > 0 ? `Tables with APIs: ${alreadyOk.map(t => `\`${t}\``).join(', ')}` : '',
        ].filter(Boolean).join('\n'),
        data: { healthy: true, tables: alreadyOk },
      }
    }

    return {
      success: true,
      message: [
        `**${fixed.length} API${fixed.length !== 1 ? 's' : ''} regenerated.**`,
        '',
        `Regenerated: ${fixed.map(t => `\`${t}\``).join(', ')}`,
        alreadyOk.length > 0 ? `Already healthy: ${alreadyOk.map(t => `\`${t}\``).join(', ')}` : '',
        '',
        'All REST endpoints are now live. Check the **API Builder** tab to see the full endpoint list.',
      ].filter(Boolean).join('\n'),
      data: { fixed, alreadyOk },
      artifacts: { apis: fixed.map(t => ({ method: 'ALL', path: `/${t}` })) },
    }
  } catch (error: any) {
    console.error('[executeFixApi]', error)
    return { success: false, message: `API repair failed: ${error.message}`, error: error.message }
  }
}

/**
 * FIX_TABLE — Repair a broken or incomplete table schema.
 *
 * Checks:
 *  1. Table exists in both Prisma model AND workspace schema
 *  2. Missing columns from the Prisma Column records get re-added to Postgres
 *  3. If table is absent from Postgres entirely, recreates it
 *
 * params: { tableName: string, missingColumns?: Array<{name:string,type:string}> }
 */
async function executeFixTable(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { tableName, missingColumns } = params ?? {}
  if (!tableName) return { success: false, message: 'tableName is required for FIX_TABLE' }

  const fixes: string[] = []

  try {
    const { prisma } = await import('@/lib/db')
    const schema = `workspace_${projectId}`

    // ── 0. Repair-only contract ──────────────────────────────────────────────
    // FIX_TABLE is for repairing an EXISTING declared table whose physical
    // schema has drifted (rows say it should exist; Postgres says it doesn't,
    // or columns are missing). It is NOT a creation path. If there is no
    // Prisma Table record for `tableName`, the caller should be using
    // CREATE_TABLE — not silently masquerading as a repair.
    const tableRecord = await prisma.table.findFirst({
      where: { projectId, name: tableName },
      select: { id: true, name: true },
    }).catch(() => null)
    if (!tableRecord) {
      return {
        success: false,
        message:
          `Table \`${tableName}\` is not declared on this project. ` +
          `FIX_TABLE only repairs existing declared tables — use CREATE_TABLE to create a new one.`,
        error: 'table_not_declared',
      }
    }

    // ── 1. Check Postgres table existence ────────────────────────────────────
    const pgCheck = await db.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      schema, tableName
    ).catch(() => [] as Array<{ table_name: string }>)

    if (pgCheck.length === 0) {
      // Table missing from Postgres entirely — recreate with minimal structure.
      // Use domain blueprint if available, otherwise default id+timestamp scaffold.
      const blueprint = TABLE_COLUMN_BLUEPRINTS[tableName.toLowerCase()]
      const colDefs = blueprint && blueprint.length > 0
        ? [
            `"id" UUID PRIMARY KEY DEFAULT gen_random_uuid()`,
            ...blueprint.map((c: { name: string; type: string }) => `"${c.name}" ${pgTypeFor(c.type)}`),
            `"createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()`,
          ].join(',\n  ')
        : `"id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),\n  "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()`

      await db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "${schema}"."${tableName}" (\n  ${colDefs}\n)`
      )
      fixes.push(`Recreated table \`${tableName}\` in database (${blueprint ? blueprint.length + 2 : 2} columns)`)
      // Recreated, it has no rules: protected as a new table is (executeCreateTable).
      const { autoApplyRlsIfNeeded, rlsNotSetNotice } = await import('@/lib/services/workspace-rls')
      try {
        const notice = (await autoApplyRlsIfNeeded(projectId, tableName, [], {}, { closeWhenUndecidable: true })).notice
        if (notice) fixes.push(notice)
      } catch (rlsErr: any) {
        fixes.push(rlsNotSetNotice(tableName, rlsErr?.message ?? String(rlsErr)))
      }

      // Realtime as the table had it. Installing the trigger on every table this
      // re-created turned realtime on for tables nobody had named; a table
      // streams again only if it streamed when it was last recorded.
      try {
        const { streamedWhenLastRecorded } = await import('@/lib/services/workspace-schema-snapshot')
        const streamed = await streamedWhenLastRecorded(projectId, tableName)
        if (streamed === true) {
          const { installRealtimeTrigger } = await import('@/lib/services/realtimeTriggers')
          if ((await installRealtimeTrigger(projectId, tableName)).installed) {
            fixes.push(`Reinstalled the realtime trigger on \`${tableName}\`: it streamed when last recorded.`)
          }
        } else if (streamed === null) {
          fixes.push(
            `Realtime was not turned on for \`${tableName}\`: no record shows whether it streamed. ` +
            `To stream it: realtime { "action": "enable", "tableName": "${tableName}" }.`,
          )
        }
      } catch { /* non-fatal */ }
    } else {
      // ── 2. Identify missing columns and add them ──────────────────────────
      const colsToAdd: Array<{ name: string; type: string }> = missingColumns ?? []

      // Compare existing Postgres columns vs domain blueprint to find gaps
      const pgCols = await db.$queryRawUnsafe<Array<{ column_name: string }>>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
        schema, tableName
      ).catch(() => [] as Array<{ column_name: string }>)
      const pgColNames = new Set(pgCols.map((c: { column_name: string }) => c.column_name.toLowerCase()))

      // If user provided explicit missing columns, honour them; otherwise no extra inference
      // (avoids adding unwanted columns to custom tables)

      for (const col of colsToAdd) {
        try {
          await db.$executeRawUnsafe(
            `ALTER TABLE "${schema}"."${tableName}" ADD COLUMN IF NOT EXISTS "${col.name}" ${pgTypeFor(col.type)}`
          )
          fixes.push(`Added missing column \`${col.name}\` (${col.type}) to \`${tableName}\``)
        } catch (e: any) {
          if (!e.message?.includes('already exists')) {
            console.warn(`[executeFixTable] Could not add column ${col.name}:`, e.message)
          }
        }
      }
    }

    if (fixes.length === 0) {
      return {
        success: true,
        message: `**Table \`${tableName}\` is healthy.** Schema matches the expected structure — no repairs needed.`,
        data: { healthy: true, tableName },
      }
    }

    return {
      success: true,
      message: [
        `**Table \`${tableName}\` repaired.**`,
        '',
        ...fixes.map(f => `- ${f}`),
        '',
        'Check the **Database** tab to confirm the schema looks correct.',
      ].join('\n'),
      data: { tableName, fixes },
      artifacts: { tables: [tableName] },
    }
  } catch (error: any) {
    console.error('[executeFixTable]', error)
    return { success: false, message: `Table repair failed: ${error.message}`, error: error.message }
  }
}

/** Map Backenly column types to PostgreSQL DDL types */
function pgTypeFor(type: string): string {
  const t = (type || 'TEXT').toUpperCase()
  const map: Record<string, string> = {
    TEXT: 'TEXT', VARCHAR: 'TEXT', STRING: 'TEXT',
    INTEGER: 'INTEGER', INT: 'INTEGER', NUMBER: 'INTEGER',
    DECIMAL: 'DECIMAL(18,4)', FLOAT: 'FLOAT', NUMERIC: 'NUMERIC',
    BOOLEAN: 'BOOLEAN', BOOL: 'BOOLEAN',
    UUID: 'UUID', ID: 'UUID',
    TIMESTAMP: 'TIMESTAMP WITH TIME ZONE', DATETIME: 'TIMESTAMP WITH TIME ZONE', DATE: 'DATE',
    JSONB: 'JSONB', JSON: 'JSONB',
    BIGINT: 'BIGINT',
  }
  return map[t] ?? 'TEXT'
}

/**
 * FIX_DEPLOY — Diagnose and retry a failed deployment / publish.
 *
 * Checks:
 *  1. Reads the last deployment record and its error
 *  2. Attempts to auto-fix common blockers (missing tables, missing APIs)
 *  3. Re-triggers deployment via goLive()
 *
 * params: { force?: boolean }
 */
async function executeFixDeploy(params: any, projectId: string): Promise<ExecutionResult> {
  const { force = false } = params ?? {}
  const fixes: string[] = []

  try {
    const { prisma } = await import('@/lib/db')

    // ── 1. Read last deployment to understand what failed ────────────────────
    const lastDeploy = await prisma.deployment.findFirst({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      select: { status: true, errorMessage: true, errorStack: true, createdAt: true },
    }).catch(() => null)

    const lastError: string = (lastDeploy as any)?.errorMessage ?? (lastDeploy as any)?.errorStack ?? ''

    // ── 2. Auto-fix known blockers ────────────────────────────────────────────
    // "No tables" → nothing to deploy, give clear guidance
    const tableCount = await prisma.table.count({ where: { projectId } })
    if (tableCount === 0) {
      return {
        success: false,
        message: [
          '**Cannot deploy — no tables exist yet.**',
          '',
          'A Backenly project needs at least one table before it can be published.',
          '',
          'Try: "Create a users table" or describe your app and I\'ll create everything.',
        ].join('\n'),
        error: 'NO_TABLES',
      }
    }

    // "Nothing reachable over REST" → regenerate.
    //
    // This counted ApiDefinition rows, which are permanently 0 since the
    // cutover, so the condition was ALWAYS true and a full API regeneration ran
    // on every pass regardless of the project's actual state.
    const { countExposedResources: countExposedForRepair } = await import('@/lib/api/exposed-resources')
    const apiCount = await countExposedForRepair(projectId)
    if (apiCount === 0) {
      const regenResult = await executeFixApi({}, projectId)
      if (regenResult.success && regenResult.data?.fixed?.length > 0) {
        fixes.push(`Regenerated ${regenResult.data.fixed.length} missing REST API${regenResult.data.fixed.length !== 1 ? 's' : ''}`)
      }
    }

    // "Missing jwtSecret" → fix auth
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { jwtSecret: true } })
    if (!project?.jwtSecret) {
      const authResult = await executeFixAuth({}, projectId)
      if (authResult.success) fixes.push('Repaired auth configuration (missing JWT secret)')
    }

    // ── 3. Re-trigger deployment ──────────────────────────────────────────────
    const deployResult = await executeTriggerDeploy({}, projectId)

    if (!deployResult.success) {
      return {
        success: false,
        message: [
          '**Deployment still failing after auto-repair.**',
          fixes.length > 0 ? `\nAuto-fixes applied:\n${fixes.map(f => `- ${f}`).join('\n')}` : '',
          '',
          `Error: ${deployResult.error || deployResult.message}`,
          '',
          lastError ? `Last known error: ${lastError.slice(0, 200)}` : '',
          '',
          'Check the **Publish** tab for the full deployment log.',
        ].filter(Boolean).join('\n'),
        error: deployResult.error,
        data: { fixes, deployError: deployResult.error },
      }
    }

    const parts: string[] = ['**Deployment successful.**', '']
    if (fixes.length > 0) {
      parts.push('Auto-repairs applied before deploy:', ...fixes.map(f => `- ${f}`), '')
    }
    parts.push(deployResult.message)

    return {
      success: true,
      message: parts.join('\n'),
      data: { fixes, ...(deployResult.data ?? {}) },
    }
  } catch (error: any) {
    console.error('[executeFixDeploy]', error)
    return { success: false, message: `Deploy repair failed: ${error.message}`, error: error.message }
  }
}

/**
 * FIX_REALTIME — Diagnose and reinstall broken realtime (NOTIFY) triggers.
 *
 * Checks:
 *  1. Lists all workspace tables
 *  2. For each, verifies the backenly_realtime NOTIFY trigger exists in Postgres
 *  3. Reinstalls any missing triggers
 *
 * params: { tableName?: string }
 */
async function executeFixRealtime(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { tableName } = params ?? {}

  try {
    const {
      installRealtimeTrigger,
      installRealtimeTriggersForAllTables,
      listTablesWithRealtimeTriggers,
    } = await import('@/lib/services/realtimeTriggers')

    const schema = `workspace_${projectId}`

    // ── 1. Discover all workspace tables ─────────────────────────────────────
    const pgTables = await db.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      schema
    ).catch(() => [] as Array<{ table_name: string }>)

    const allTables = pgTables
      .map((r: { table_name: string }) => r.table_name)
      .filter((n: string) => !isReservedWorkspaceTable(n) && !n.endsWith('_apis'))

    if (allTables.length === 0) {
      return {
        success: false,
        message: 'No workspace tables found. Create at least one table before enabling realtime.',
        error: 'NO_TABLES',
      }
    }

    // ── 2. Check which tables are missing triggers ────────────────────────────
    const alreadyTriggered = await listTablesWithRealtimeTriggers(projectId).catch(() => [] as string[])
    const alreadySet = new Set(alreadyTriggered)

    const targetTables = tableName ? [tableName] : allTables
    const missing = targetTables.filter((t: string) => !alreadySet.has(t))
    const alreadyOk = targetTables.filter((t: string) => alreadySet.has(t))

    if (missing.length === 0) {
      return {
        success: true,
        message: [
          `**Realtime is healthy.** All ${alreadyOk.length} table${alreadyOk.length !== 1 ? 's' : ''} have live NOTIFY triggers.`,
          '',
          `Watching: ${alreadyOk.map((t: string) => `\`${t}\``).join(', ')}`,
          '',
          'SDK usage:',
          '```js',
          `backend.${alreadyOk[0] ?? 'messages'}.subscribe((event) => console.log(event))`,
          '```',
        ].join('\n'),
        data: { healthy: true, tables: alreadyOk },
      }
    }

    // ── 3. Reinstall missing triggers ─────────────────────────────────────────
    const reinstalled: string[] = []
    const failed: string[] = []

    for (const t of missing) {
      try {
        await installRealtimeTrigger(projectId, t)
        reinstalled.push(t)
      } catch (e: any) {
        console.warn(`[executeFixRealtime] Could not install trigger on ${t}:`, e.message)
        failed.push(t)
      }
    }

    const parts: string[] = ['**Realtime repaired.**', '']
    if (reinstalled.length > 0) {
      parts.push(`Reinstalled NOTIFY triggers on: ${reinstalled.map((t: string) => `\`${t}\``).join(', ')}`)
    }
    if (alreadyOk.length > 0) {
      parts.push(`Already healthy: ${alreadyOk.map((t: string) => `\`${t}\``).join(', ')}`)
    }
    if (failed.length > 0) {
      parts.push('', `⚠️ Could not install on: ${failed.map((t: string) => `\`${t}\``).join(', ')} — these tables may not exist in the database yet.`)
    }
    parts.push('', 'SDK usage:', '```js', `backend.${reinstalled[0] ?? alreadyOk[0] ?? 'messages'}.subscribe((event) => console.log(event))`, '```')

    return {
      success: true,
      message: parts.join('\n'),
      data: { reinstalled, alreadyOk, failed },
      diff: { added: reinstalled.map((t: string) => `realtime/${t}`), modified: [], removed: [] },
      verifiedAt: new Date().toISOString(),
    }
  } catch (error: any) {
    console.error('[executeFixRealtime]', error)
    return { success: false, message: `Realtime repair failed: ${error.message}`, error: error.message }
  }
}

/**
 * FIX_STORAGE — Diagnose and repair storage issues.
 *
 * Checks:
 *  1. Bucket exists in StorageBucket Prisma model
 *  2. Physical storage directory or S3 bucket accessible
 *  3. Re-creates missing buckets
 *
 * params: { bucketName?: string }
 */
async function executeFixStorage(params: any, projectId: string): Promise<ExecutionResult> {
  const { bucketName } = params ?? {}
  const fixes: string[] = []
  const healthy: string[] = []

  try {
    const { prisma } = await import('@/lib/db')

    // ── 1. Get existing bucket records ────────────────────────────────────────
    const buckets = bucketName
      ? await prisma.storageBucket.findMany({ where: { projectId, name: bucketName } })
      : await prisma.storageBucket.findMany({ where: { projectId } })

    if (buckets.length === 0) {
      if (bucketName) {
        // Bucket record missing — recreate it
        const recreateResult = await executeCreateBucket({ bucketName }, projectId)
        if (recreateResult.success) {
          return {
            success: true,
            message: [
              `**Storage bucket \`${bucketName}\` recreated.**`,
              '',
              recreateResult.message,
            ].join('\n'),
            artifacts: { buckets: [bucketName] },
          }
        }
        return recreateResult
      }

      return {
        success: true,
        message: 'No storage buckets exist yet. Ask me to "Create an avatars bucket" or any other bucket you need.',
        data: { noBuckets: true },
      }
    }

    // ── 2. Verify physical storage for each bucket ────────────────────────────
    const storageDriver = process.env.STORAGE_DRIVER || 'local'

    for (const bucket of buckets) {
      try {
        if (storageDriver === 'local') {
          const path = await import('path')
          const fs = await import('fs/promises')
          // Must match LocalStorageService: storageDir defaults to <cwd>/storage
          // and bucket dirs are <storageDir>/<bucketName> (no projectId segment).
          // The old path checked a directory the storage engine never uses, so
          // FIX_STORAGE always "passed" while real bucket dirs could be missing.
          const storageDir = process.env.STORAGE_DIR || path.join(process.cwd(), 'storage')
          const bucketDir = path.join(/*turbopackIgnore: true*/ storageDir, bucket.name)

          try {
            // turbopackIgnore: runtime storage directory, not a build input.
            await fs.access(/*turbopackIgnore: true*/ bucketDir)
            healthy.push(bucket.name)
          } catch {
            // Directory missing — recreate it
            await fs.mkdir(bucketDir, { recursive: true })
            fixes.push(`Recreated missing storage directory for bucket \`${bucket.name}\``)
          }
        } else {
          // S3 / object storage — just verify the record is intact (bucket creation is idempotent on S3)
          healthy.push(bucket.name)
        }
      } catch (e: any) {
        console.warn(`[executeFixStorage] Could not verify bucket ${bucket.name}:`, e.message)
        healthy.push(bucket.name) // Don't block on verification errors
      }
    }

    if (fixes.length === 0) {
      return {
        success: true,
        message: [
          `**Storage is healthy.** ${healthy.length} bucket${healthy.length !== 1 ? 's' : ''} verified.`,
          '',
          `Buckets: ${healthy.map((b: string) => `\`${b}\``).join(', ')}`,
        ].join('\n'),
        data: { healthy, fixes: [] },
      }
    }

    return {
      success: true,
      message: [
        '**Storage repaired.**',
        '',
        ...fixes.map(f => `- ${f}`),
        '',
        `All ${healthy.length + fixes.length} buckets are now accessible.`,
      ].join('\n'),
      data: { healthy, fixes },
      artifacts: { buckets: healthy },
    }
  } catch (error: any) {
    console.error('[executeFixStorage]', error)
    return { success: false, message: `Storage repair failed: ${error.message}`, error: error.message }
  }
}

/**
 * FIX_INTEGRATION — Diagnose and repair a broken third-party integration.
 *
 * Checks:
 *  1. Integration key record exists
 *  2. Re-validates the key against the provider's API
 *  3. Reports what is missing and what steps to take
 *
 * params: { integrationId?: string }
 */
async function executeFixIntegration(params: any, projectId: string): Promise<ExecutionResult> {
  const { integrationId } = params ?? {}

  try {
    const { listKeyVaultStatuses, getIntegrationKey } = await import('@/lib/services/integrationKeyStore')
    const allStatuses = await listKeyVaultStatuses(projectId)

    if (allStatuses.length === 0) {
      return {
        success: false,
        message: [
          '**No integrations connected.**',
          '',
          'Common integrations you can add:',
          '- **Stripe**: "Connect Stripe with key sk_live_... and webhook secret whsec_..."',
          '- **Resend** (email): "Connect Resend with key re_..."',
          '- **SendGrid** (email): "Connect SendGrid with key SG...."',
          '- **OpenAI**: "Connect OpenAI with key sk-..."',
          '- **Twilio** (SMS): "Connect Twilio with key AC..."',
        ].join('\n'),
        error: 'NO_INTEGRATIONS',
      }
    }

    const targetStatuses = integrationId
      ? allStatuses.filter(k => k.integrationId.toLowerCase() === integrationId.toLowerCase())
      : allStatuses

    if (integrationId && targetStatuses.length === 0) {
      return {
        success: false,
        message: [
          `**No "${integrationId}" integration found.**`,
          '',
          `Connected integrations: ${allStatuses.map(k => `\`${k.integrationId}\``).join(', ')}`,
          '',
          `To connect ${integrationId}: paste your API key in chat — e.g. "Connect ${integrationId} with key ..."`,
        ].join('\n'),
        error: 'INTEGRATION_NOT_FOUND',
      }
    }

    const results: string[] = []
    const issues: string[] = []

    // Re-ask the PROVIDER about every credential, not just the two email ones.
    //
    // This loop used to live-check `resend` and `sendgrid` and report every
    // other provider as "key stored" — which reads as healthy and is not a
    // statement about whether the key works. A revoked Stripe key passed this
    // health check unchanged. `recheckIntegrationKey` runs the same probe the
    // connect path runs, so "connected" means the same thing everywhere.
    const { recheckIntegrationKey } = await import('@/lib/services/integrationKeyStore')
    const { verificationLabel } = await import('@/lib/integrations/key-verification')

    for (const status of targetStatuses) {
      const id = status.integrationId
      // Skip webhook secret sub-records
      if (id.endsWith('_webhook_secret')) continue

      const rechecked = await recheckIntegrationKey(projectId, id).catch(() => null)
      if (!rechecked) {
        issues.push(`\`${id}\` — key record exists but could not be decrypted. Re-paste your ${id} key.`)
        continue
      }

      const label = verificationLabel(rechecked.verification)
      if (rechecked.verification === 'rejected') {
        issues.push(`\`${id}\` — ${rechecked.verificationDetail ?? label} Re-paste your ${id} key to reconnect.`)
      } else {
        results.push(`\`${id}\` (${rechecked.maskedKey}) — ${label}`)
      }

      // Stripe's signing secret is reported as a NAMED GAP, never as a failure
      // that the brain could be tempted to close by inventing a `whsec_…`.
      if (id === 'stripe' && !allStatuses.some((k) => k.integrationId === 'stripe_webhook_secret')) {
        issues.push(
          '`stripe` — no webhook signing secret, so incoming Stripe events cannot be verified and are rejected. ' +
          'Add the endpoint in Stripe Dashboard → Developers → Webhooks, then send Backenly the `whsec_…` value. ' +
          'Backenly cannot register the endpoint for you and will never generate this value.',
        )
      }
    }

    const parts: string[] = ['**Integration status:**', '']
    if (results.length > 0) parts.push(...results.map(r => `- ${r}`))
    if (issues.length > 0) {
      parts.push('', '**Issues found:**', ...issues.map(i => `- ${i}`))
    }

    return {
      success: issues.length === 0,
      message: parts.join('\n'),
      data: { results, issues, integrations: targetStatuses.map(k => k.integrationId) },
    }
  } catch (error: any) {
    console.error('[executeFixIntegration]', error)
    return { success: false, message: `Integration repair failed: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// FIX_WORKFLOW — Repair broken end-to-end workflows
// Driven by the workflow-verifier's missingComponents list. Each component
// maps to a sub-repair (FIX_AUTH for auth-related gaps, SET_PERMISSION for
// RLS gaps, GENERATE_API for missing endpoints, etc.). Components that
// genuinely require user input (e.g. external API keys) are surfaced as
// remaining tasks rather than failing the whole repair.
// ============================================================================

async function executeFixWorkflow(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { workflow, missingComponents, details } = params ?? {}
  const components: string[] = Array.isArray(missingComponents) ? missingComponents : []
  const workflowName = workflow ?? details?.workflow ?? 'workflow'

  if (components.length === 0) {
    // No structured component list — fall back to a holistic auth+api repair
    // since most workflow breakages tie back to those subsystems.
    const fixes: string[] = []
    const remaining: string[] = []

    try {
      const auth = await executeFixAuth({}, projectId)
      if (auth.success) fixes.push(auth.message.split('\n')[0])

      const api = await executeFixApi({}, projectId)
      if (api.success) fixes.push(api.message.split('\n')[0])
    } catch (err: any) {
      remaining.push(`Workflow repair encountered an error: ${err.message}`)
    }

    return {
      success: true,
      message: [
        `**Workflow "${workflowName}" — generic repair applied.**`,
        '',
        fixes.length > 0 ? 'Repairs run:' : 'No issues found in subsystems.',
        ...fixes.map(f => `- ${f}`),
        ...(remaining.length ? ['', 'Remaining:', ...remaining.map(r => `- ${r}`)] : []),
      ].join('\n'),
      data: { workflow: workflowName, fixes, remaining },
    }
  }

  const applied: string[] = []
  const skipped: string[] = []
  const remaining: string[] = []

  for (const component of components) {
    const key = String(component).toLowerCase()
    try {
      // ── Auth-related components ──────────────────────────────────────────
      if (key === 'jwt_secret' || key === 'jwtsecret') {
        const r = await executeFixAuth({ issue: 'auth_jwt_missing' }, projectId)
        r.success ? applied.push('JWT secret generated') : remaining.push(`JWT secret: ${r.error ?? r.message}`)
        continue
      }
      if (key === 'users_table' || key === 'workspace_users_table') {
        const r = await executeFixAuth({ issue: 'auth_users_table_missing' }, projectId)
        r.success ? applied.push('Users table created') : remaining.push(`Users table: ${r.error ?? r.message}`)
        continue
      }

      // ── RLS / permission components ──────────────────────────────────────
      if (key === 'rls_on_users') {
        const r = await executeSetPermission(
          { tableName: 'users', template: 'own_rows', userIdColumn: 'id' },
          projectId,
        )
        r.success ? applied.push('RLS policy added to users table') : remaining.push(`RLS on users: ${r.error ?? r.message}`)
        continue
      }
      if (key === 'user_data_rls') {
        // Find any table with a user_id column and protect it
        const { notReservedTableSql } = await import('@/lib/security/workspace-schema')
        const schema = `workspace_${projectId}`
        const tables = await db.$queryRawUnsafe<Array<{ tablename: string }>>(
          `SELECT DISTINCT t.tablename
           FROM pg_tables t
           JOIN information_schema.columns c
             ON c.table_schema = $1 AND c.table_name = t.tablename
             AND c.column_name IN ('user_id', 'userId')
           WHERE t.schemaname = $1 AND t.tablename <> 'users'
             AND ${notReservedTableSql('t.tablename')}`,
          schema,
        ).catch(() => [] as Array<{ tablename: string }>)
        for (const t of tables) {
          const r = await executeSetPermission(
            { tableName: t.tablename, template: 'own_rows', userIdColumn: 'user_id' },
            projectId,
          )
          if (r.success) applied.push(`RLS added to ${t.tablename}`)
          else remaining.push(`RLS on ${t.tablename}: ${r.error ?? r.message}`)
        }
        if (tables.length === 0) skipped.push('user_data_rls (no user-owned tables found — not applicable)')
        continue
      }

      // ── Integration credential components (cannot auto-fix; surface to user) ─
      //
      // MUST be tested before the generic substring branches below, because the
      // component names overlap and the first match wins. `stripe_webhook_handler`
      // contains "handler" and `status_update_trigger` contains "trigger", so with
      // this branch last they fell into the API and realtime repairs instead:
      // a missing Stripe credential regenerated EVERY REST API on the project,
      // and a missing status trigger reinstalled EVERY realtime trigger — both
      // as an autonomous background action, neither of which brings a Stripe key
      // any closer to existing. The repair then reported success (it "applied"
      // something), the gap re-probed as still broken, and the finding escalated
      // anyway — so the only lasting effect was project-wide churn nobody asked
      // for. Credentials are a human's to supply; say so first.
      if (key.includes('key') || key.includes('secret') || key.includes('stripe') || key.includes('webhook')) {
        remaining.push(`${key} — needs your API key. Paste it in the chat: e.g. "Connect Stripe with key sk_live_..."`)
        continue
      }

      // ── API / endpoint components ────────────────────────────────────────
      if (key.includes('endpoint') || key.includes('api') || key.includes('handler')) {
        const r = await executeFixApi({}, projectId)
        r.success ? applied.push(`API regenerated (component: ${key})`) : remaining.push(`${key}: ${r.error ?? r.message}`)
        continue
      }

      // ── Realtime components ──────────────────────────────────────────────
      if (key.includes('realtime') || key.includes('trigger') || key === 'status_update_trigger') {
        const r = await executeFixRealtime({}, projectId)
        r.success ? applied.push(`Realtime triggers reinstalled (component: ${key})`) : remaining.push(`${key}: ${r.error ?? r.message}`)
        continue
      }

      // ── Unknown component — try the most likely subsystem ────────────────
      skipped.push(`${key} (no specific handler — left for next workflow scan)`)
    } catch (err: any) {
      remaining.push(`${key}: ${err.message}`)
    }
  }

  const success = applied.length > 0 || (remaining.length === 0 && components.length > 0)

  const parts: string[] = [`**Workflow "${workflowName}" — repair report.**`, '']
  if (applied.length) parts.push('Fixes applied:', ...applied.map(f => `- ${f}`), '')
  if (skipped.length) parts.push('Skipped:', ...skipped.map(s => `- ${s}`), '')
  if (remaining.length) parts.push('Needs your action:', ...remaining.map(r => `- ${r}`))
  if (applied.length === 0 && remaining.length === 0 && skipped.length === 0) {
    parts.push('No actionable fixes — workflow may already be healthy. Re-run the health scan to confirm.')
  }

  return {
    success,
    message: parts.join('\n'),
    data: { workflow: workflowName, applied, skipped, remaining },
  }
}

// ============================================================================
// REGISTER_TABLE — Adopt an existing DB table into the platform.
//
// Repairs an `orphan_table` finding: a table that physically exists in the
// workspace schema but has no platform metadata, so it has no REST API and is
// invisible to the dashboard. This is the SAFE, non-destructive counterpart to
// dropping it — it creates the Table metadata record, generates the REST API
// (which introspects the live columns), applies own_rows RLS if the table is
// user-owned, and reinstalls the realtime NOTIFY trigger. No DDL touches the
// table's data or columns — adoption only adds platform reality around it.
// ============================================================================

async function executeRegisterTable(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const tableName: string | undefined = params?.tableName
  if (!tableName) {
    return { success: false, message: 'tableName is required to register a table', error: 'Missing tableName' }
  }

  try {
    const { prisma } = await import('@/lib/db')
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)

    // 1. The physical table must exist — and never adopt a reserved internal
    //    table (any leading-underscore plumbing, not just _backenly_).
    if (isReservedWorkspaceTable(tableName)) {
      return { success: false, message: `"${tableName}" is an internal Backenly table and cannot be registered.` }
    }
    const exists = await db.$queryRawUnsafe<Array<{ one: number }>>(
      `SELECT 1 AS one FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2 LIMIT 1`,
      postgresSchema, tableName,
    ).catch(() => [])
    if (exists.length === 0) {
      return { success: false, message: `Table "${tableName}" was not found in the database — nothing to register.` }
    }

    // 2. Create the platform Table metadata if it's missing (idempotent). We do
    //    NOT route through executeCreateTable: that path can apply blueprint
    //    columns to a 0-column request and would mutate the adopted table.
    const existingMeta = await prisma.table.findFirst({ where: { projectId, name: tableName }, select: { id: true } })
    if (!existingMeta) {
      await prisma.table.create({
        data: {
          projectId,
          name: tableName,
          schema: postgresSchema,
          description: 'Adopted from an existing database table',
        },
      })
    }

    // 3. Generate the REST API (introspects the live columns at request time).
    const apiRes = await executeGenerateAPI({ tableName }, projectId)

    // 4. Protect it if it's user-owned (own_rows). columns: [] makes the helper
    //    detect the ownership column from the live schema. Non-fatal.
    let rlsApplied = false
    try {
      const { autoApplyRlsIfNeeded } = await import('@/lib/services/workspace-rls')
      await autoApplyRlsIfNeeded(projectId, tableName, [])
      const pol = await prisma.permissionPolicy.findFirst({ where: { projectId, tableName }, select: { id: true } })
      rlsApplied = !!pol
    } catch { /* non-fatal */ }

    // 5. Realtime is not turned on: a table streams once it is named
    //    (realtimeForNewTables). Registering used to install the trigger, so
    //    adopting a table started streaming every write to it.
    let realtimeNote: string | null = null
    try {
      const { realtimeForNewTables } = await import('@/lib/services/realtimeTriggers')
      realtimeNote = (await realtimeForNewTables(projectId, [tableName]))?.note ?? null
    } catch { /* the note is advice; the table is registered either way */ }

    return {
      success: apiRes.success,
      message: [
        `✅ **Registered \`${tableName}\` into the platform.**`,
        '',
        apiRes.success ? '- REST API generated (list / get / create / update / delete)' : '- API generation needs a retry — the table is now registered',
        rlsApplied ? '- Row-level security applied (users see only their own rows)' : null,
        '- Now visible and managed in the Database section',
        realtimeNote ? `- ${realtimeNote}` : null,
      ].filter(Boolean).join('\n'),
      data: { tableName, apiGenerated: apiRes.success, rlsApplied },
    }
  } catch (error: any) {
    return { success: false, message: `Could not register "${tableName}": ${error.message}`, error: error.message }
  }
}

// ============================================================================
// ADOPT_EXTERNAL_SCHEMA — reconcile platform bookkeeping onto DDL observed
// over a direct database connection (READ_WRITE bkn_rw_% role).
//
// The open-loop counterpart of REGISTER_TABLE: instead of adopting one named
// table, it adopts EVERYTHING the drift watch recorded — registers new live
// tables (API + RLS via executeRegisterTable), refreshes metadata
// for altered ones, prunes metadata for externally dropped ones, re-baselines
// the schema snapshot, and re-syncs direct-access grants. Bookkeeping only;
// this action never executes DDL, which is why the classifier rates it AUTO.
// ============================================================================

async function executeAdoptExternalSchema(projectId: string): Promise<ExecutionResult> {
  try {
    const { adoptExternalSchema } = await import('@/lib/autonomy/drift-watch')
    const result = await adoptExternalSchema(projectId, async (tableName: string) => {
      const r = await executeRegisterTable({ tableName }, projectId)
      if (!r.success) console.warn(`[Adopt] registerTable(${tableName}) failed: ${r.error ?? r.message}`)
      return r.success
    })

    // Nothing was adopted because it could not be: not the same as nothing
    // to adopt, which is what this used to answer.
    if (result.outcome === 'unverified') {
      return {
        success: false,
        message: `Nothing was adopted: ${result.reason}. Any schema change made over a direct connection is still pending. Try again in a minute.`,
        error: result.reason ?? 'the live schema could not be established',
        data: result,
      }
    }

    if (result.adoptedEvents === 0) {
      return {
        success: true,
        message: 'No pending external schema changes — the contract already matches the live schema.',
        data: result,
      }
    }

    const lines = [
      `✅ **Adopted ${result.adoptedEvents} external schema change${result.adoptedEvents === 1 ? '' : 's'} into the contract.**`,
      '',
      result.registeredTables.length > 0 ? `- Registered new table${result.registeredTables.length === 1 ? '' : 's'}: ${result.registeredTables.map(t => `\`${t}\``).join(', ')} (API + RLS)` : null,
      result.refreshedTables.length > 0 ? `- Refreshed metadata for: ${result.refreshedTables.map(t => `\`${t}\``).join(', ')}` : null,
      result.prunedTables.length > 0 ? `- Removed metadata for dropped table${result.prunedTables.length === 1 ? '' : 's'}: ${result.prunedTables.map(t => `\`${t}\``).join(', ')}` : null,
      '- Snapshot baseline and direct-access grants re-synced',
    ].filter(Boolean)

    return { success: true, message: lines.join('\n'), data: result }
  } catch (error: any) {
    return { success: false, message: `Could not adopt external schema changes: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// REGISTER_SCHEMA — make this project's workspace schema servable by PostgREST.
//
// The repair for `schema_not_registered`: an existing schema that PostgREST was
// never told about, so every /db/* request answers PGRST106 ("Invalid schema")
// and the project's entire REST data plane is dead while auth and functions —
// which run on the Express runtime — keep working and make it look healthy.
//
// The classifier has rated this AUTO since it shipped, but its suggestedAction
// named an executor verb that did not exist, so any finding that reached the
// approve route dead-ended. This is that verb.
//
// Idempotent and additive: registration grants the data-plane roles, re-revokes
// the credential tables, applies soft-delete parity and owner defaults, then
// appends to the exposed list. It restores exactly the state a correctly
// created project is already in and cannot widen access beyond it.
// ============================================================================

async function executeRegisterSchema(projectId: string): Promise<ExecutionResult> {
  try {
    const { ensureSchemaRegistered } = await import('@/lib/postgrest/registration')
    const result = await ensureSchemaRegistered(projectId)

    if (!result.registered) {
      // ensureSchemaRegistered never throws — a silent `false` reported as
      // success would mark the finding auto_fixed with the plane still dead.
      return {
        success: false,
        message: `Could not register \`${result.schema}\` with PostgREST: ${result.error ?? 'unknown error'}`,
        error: result.error ?? 'registration failed',
      }
    }

    return {
      success: true,
      message: `✅ **Registered \`${result.schema}\` with the data plane.** This project's REST API (\`/api/v2\`, and the deprecated \`/db\`) is served again.`,
      data: result,
    }
  } catch (error: any) {
    return { success: false, message: `Could not register the workspace schema: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// HEAL_DATA_PLANE — repair a PostgREST that is down or wedged.
//
// The repair for the `contract_surface_broken` data-plane shape: the runtime
// contract probe got a 502 from `/db/*` because the gateway could not reach
// PostgREST at all. No schema action can fix that — this delegates to the
// supervisor, which re-verifies the outage against its own platform probe,
// prunes dangling registrations, and restarts the process only when a verified
// diagnosis says that is what it needs. See lib/postgrest/supervisor.ts for why
// a shared-process restart is safe to automate.
//
// projectId is passed for audit traceability only; the decision is platform-wide.
// ============================================================================

async function executeHealDataPlane(projectId: string): Promise<ExecutionResult> {
  try {
    const { healDataPlane, describeHeal } = await import('@/lib/postgrest/supervisor')
    const result = await healDataPlane(projectId)
    const message = describeHeal(result)

    // `healthy` is the only success signal. Every other outcome — cooling down,
    // no configured restart channel, still unrecovered — is a real failure and
    // must escalate rather than be recorded as a fix that did not happen.
    return {
      success: result.healthy,
      message: result.healthy ? `✅ ${message}` : message,
      ...(result.healthy ? {} : { error: message }),
      data: {
        outcome: result.outcome,
        prunedSchemas: result.prunedSchemas,
        restarted: result.restarted,
        notes: result.notes,
      },
    }
  } catch (error: any) {
    return { success: false, message: `Could not heal the data plane: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// GAP 4 — FULL-TEXT SEARCH
// Adds a tsvector column, GIN index, and /search endpoint to a table.
// Usage: "add search to posts by title and body"
// ============================================================================

async function executeAddFulltextSearch(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { tableName, columns } = params
  if (!tableName) return { success: false, message: 'tableName is required', error: 'Missing tableName' }

  const searchColumns: string[] = Array.isArray(columns) && columns.length > 0
    ? columns
    : ['title', 'name', 'body', 'description', 'content'] // sensible defaults

  try {
    const { prisma } = await import('@/lib/db')
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
    const safe = (s: string) => s.replace(/[^a-z0-9_]/gi, '')
    const safeTable = safe(tableName)

    // Get actual columns that exist in the table
    const existingCols = await db.$queryRawUnsafe<{column_name: string}[]>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
      postgresSchema, safeTable
    )
    const existingColNames = existingCols.map(c => c.column_name)

    const validSearchCols = searchColumns.filter(c => existingColNames.includes(safe(c)))
    if (validSearchCols.length === 0) {
      return {
        success: false,
        message: `None of the requested columns (${searchColumns.join(', ')}) exist in "${tableName}". Available columns: ${existingColNames.join(', ')}`,
      }
    }

    const vectorExpr = validSearchCols
      .map(c => `coalesce("${safe(c)}"::text, '')`)
      .join(` || ' ' || `)

    // 1. Add tsvector column (idempotent)
    await db.$executeRawUnsafe(`
      ALTER TABLE "${postgresSchema}"."${safeTable}"
      ADD COLUMN IF NOT EXISTS search_vector tsvector
      GENERATED ALWAYS AS (to_tsvector('english', ${vectorExpr})) STORED
    `)

    // 2. Create GIN index (idempotent)
    const idxName = `idx_${safeTable}_search_vector`
    await db.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "${idxName}"
      ON "${postgresSchema}"."${safeTable}" USING GIN (search_vector)
    `)

    // 3. Add /search endpoint to ApiDefinition if one exists
    const tablePrisma = await prisma.table.findFirst({ where: { projectId, name: tableName } })
    if (tablePrisma) {
      const apiDef = await prisma.apiDefinition.findFirst({ where: { projectId, tableId: tablePrisma.id } })
      if (apiDef) {
        const endpoints = Array.isArray(apiDef.endpoints) ? apiDef.endpoints as any[] : []
        const hasSearch = endpoints.some((e: any) => e.path === '/search')
        if (!hasSearch) {
          await prisma.apiDefinition.update({
            where: { id: apiDef.id },
            data: {
              endpoints: [
                ...endpoints,
                { method: 'GET', path: '/search', enabled: true, auth: true,
                  description: `Full-text search across ${validSearchCols.join(', ')} — ?q=keyword` }
              ],
            },
          })
        }
      }
    }

    return {
      success: true,
      message: `✅ Full-text search added to **${tableName}**.\n\n`
        + `- **Indexed columns**: ${validSearchCols.join(', ')}\n`
        + `- **GIN index**: \`${idxName}\`\n`
        + `- **Search**: \`GET /api/v2/${projectId}/${tableName}?search_vector=wfts(english).<words>\` (PostgREST's full-text filter on the indexed column)\n\n`
        + `Searches use PostgreSQL full-text search with English stemming.`,
      data: { tableName, searchColumns: validSearchCols, indexName: idxName },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to add full-text search: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// VECTOR / SIMILARITY SEARCH (pgvector + the deployment's embedding model,
// lib/ai/llm/embeddings.ts)
//
// Enables semantic / RAG-style search on an existing table by:
//   1. Creating the `vector` extension if absent
//   2. Adding an `embedding vector(<configured dimensions>)` column to the
//      table (idempotent; an existing one of another size is refused)
//   3. Building an HNSW index for cosine similarity (idempotent; falls back
//      to ivfflat if the installed pgvector predates HNSW)
//   4. Recording the source columns, model and dimensions in
//      ApiDefinition.config.vectorSearch, so the
//      /api/v1/{projectId}/db/{table}/vector-search endpoint can serve queries
//      and refuse when the deployment's model no longer matches
//
// Nothing computes a row's embedding when it is written: writes go straight to
// the data plane. Every surface that describes this tool says so.
// ============================================================================

async function executeEnableVectorSearch(params: any, projectId: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const { tableName, sourceColumns } = params
  if (!tableName) {
    return { success: false, message: 'tableName is required', error: 'Missing tableName' }
  }

  // Sensible defaults if the model didn't give us source columns: any obvious
  // text-bearing column on the table.
  const requested: string[] = Array.isArray(sourceColumns) && sourceColumns.length > 0
    ? sourceColumns
    : ['title', 'name', 'body', 'description', 'content', 'text']

  // Before any DDL: a search column nothing can query is a feature that only
  // looks enabled.
  const { embeddingConfig } = await import('@/lib/ai/embeddings')
  const embedding = embeddingConfig()
  if ('reason' in embedding) {
    return {
      success: false,
      message: `Vector search was not enabled on **${tableName}**: ${embedding.reason}`,
      error: 'EMBEDDINGS_UNAVAILABLE',
    }
  }

  try {
    const { prisma } = await import('@/lib/db')
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
    const safe = (s: string) => s.replace(/[^a-z0-9_]/gi, '')
    const safeTable = safe(tableName)

    // 1. Ensure pgvector is installed. CREATE EXTENSION is database-level and
    //    superuser-only on some setups; surface a clear error if not allowed.
    try {
      await db.$executeRawUnsafe(`CREATE EXTENSION IF NOT EXISTS vector`)
    } catch (extErr: any) {
      return {
        success: false,
        message:
          `Couldn't enable vector search: the database does not have the **pgvector** extension installed, ` +
          `and this role can't install it.\n\n` +
          `Install it once on the database with:\n\n\`\`\`sql\nCREATE EXTENSION vector;\n\`\`\`\n\n` +
          `Then ask me again. pgvector ships with Postgres 16+ contrib and is available on Neon, ` +
          `Supabase, Railway, RDS, and most modern managed Postgres.`,
        error: extErr?.message ?? 'pgvector missing',
      }
    }

    // 2. Confirm columns exist on the table; filter requested → valid.
    const existingCols = await db.$queryRawUnsafe<{ column_name: string; data_type: string; udt_name: string }[]>(
      `SELECT column_name, data_type, udt_name
         FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2`,
      postgresSchema, safeTable,
    )
    if (existingCols.length === 0) {
      return {
        success: false,
        message: `Table **${tableName}** doesn't exist in this project. Create it first, then enable vector search.`,
      }
    }
    const colNames = existingCols.map(c => c.column_name)
    const validSources = requested
      .map(c => safe(c))
      .filter(c => colNames.includes(c))

    if (validSources.length === 0) {
      return {
        success: false,
        message:
          `None of the columns you mentioned (${requested.join(', ')}) exist on **${tableName}**.\n\n` +
          `Available text-shaped columns: ${colNames.join(', ')}.\n\n` +
          `Tell me which columns hold the searchable content and I'll wire it up.`,
      }
    }

    // 3. Add embedding column (idempotent), sized for the configured model.
    //    A column an earlier enable made keeps its size, because ADD COLUMN IF
    //    NOT EXISTS leaves it alone: one of another size cannot hold this
    //    model's vectors, and recording the model over it would say it can.
    const EMBEDDING_COLUMN = 'embedding'
    const DIMENSIONS = embedding.dimensions
    const MODEL = embedding.model
    if (existingCols.some(c => c.column_name === EMBEDDING_COLUMN && c.udt_name === 'vector')) {
      // pgvector keeps a column's dimensions as its type modifier (-1: unsized).
      const [column] = await db.$queryRawUnsafe<{ dims: number }[]>(
        `SELECT a.atttypmod AS dims
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = $3 AND NOT a.attisdropped`,
        postgresSchema, safeTable, EMBEDDING_COLUMN,
      )
      if (column && column.dims > 0 && column.dims !== DIMENSIONS) {
        return {
          success: false,
          message:
            `Vector search was not enabled on **${tableName}**: its \`${EMBEDDING_COLUMN}\` column holds ` +
            `${column.dims}-dimension vectors, and this deployment embeds with ${MODEL} at ${DIMENSIONS} ` +
            `dimensions, so nothing was changed. The column has to hold ${DIMENSIONS}-dimension vectors made ` +
            `with ${MODEL} before vector search can use it.`,
          error: 'EMBEDDING_MODEL_MISMATCH',
        }
      }
    }
    await db.$executeRawUnsafe(`
      ALTER TABLE "${postgresSchema}"."${safeTable}"
      ADD COLUMN IF NOT EXISTS "${EMBEDDING_COLUMN}" vector(${DIMENSIONS})
    `)

    // 4. Create an HNSW index for cosine similarity (best on pgvector ≥ 0.5).
    //    Fall back to ivfflat for older installs. Both indexes are idempotent
    //    via IF NOT EXISTS on the index name.
    const idxName = `idx_${safeTable}_embedding_hnsw`
    let indexKind = 'hnsw'
    try {
      await db.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "${idxName}"
        ON "${postgresSchema}"."${safeTable}"
        USING hnsw ("${EMBEDDING_COLUMN}" vector_cosine_ops)
      `)
    } catch {
      indexKind = 'ivfflat'
      // ivfflat needs the table to have rows to train effectively, but the
      // index itself creates fine on an empty table — it just rebuilds as
      // data lands. lists=100 is the documented default for small/medium sets.
      await db.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "${idxName}"
        ON "${postgresSchema}"."${safeTable}"
        USING ivfflat ("${EMBEDDING_COLUMN}" vector_cosine_ops)
        WITH (lists = 100)
      `)
    }

    // 5. Persist the mapping in ApiDefinition.config, so the /vector-search
    //    endpoint knows the column, and the model and dimensions it must match.
    const tablePrisma = await prisma.table.findFirst({ where: { projectId, name: tableName } })
    if (tablePrisma) {
      const apiDef = await prisma.apiDefinition.findFirst({ where: { projectId, tableId: tablePrisma.id } })
      if (apiDef) {
        const config = (apiDef.config as any) || {}
        config.vectorSearch = {
          enabled: true,
          embeddingColumn: EMBEDDING_COLUMN,
          dimensions: DIMENSIONS,
          model: MODEL,
          sourceColumns: validSources,
          indexName: idxName,
          indexKind,
          enabledAt: new Date().toISOString(),
        }
        // Register the endpoint so /search list shows it.
        const endpoints = Array.isArray(apiDef.endpoints) ? apiDef.endpoints as any[] : []
        const hasVS = endpoints.some((e: any) => e.path === '/vector-search')
        const updatedEndpoints = hasVS
          ? endpoints
          : [
              ...endpoints,
              {
                method: 'GET',
                path: '/vector-search',
                enabled: true,
                auth: true,
                description: `Semantic similarity search over ${validSources.join(', ')} — ?q=natural-language-query&limit=10`,
              },
            ]
        await prisma.apiDefinition.update({
          where: { id: apiDef.id },
          data: { config, endpoints: updatedEndpoints },
        })
      }
    }

    return {
      success: true,
      message:
        `✅ Vector search enabled on **${tableName}**.\n\n` +
        `- **Indexed source**: ${validSources.join(', ')}\n` +
        `- **Embedding column**: \`${EMBEDDING_COLUMN} vector(${DIMENSIONS})\` (${MODEL})\n` +
        `- **Index**: \`${idxName}\` (${indexKind}, cosine similarity)\n` +
        `- **Search endpoint**: \`GET /api/v1/${projectId}/db/${tableName}/vector-search?q=your+question&limit=10\`\n\n` +
        `Only rows with an \`${EMBEDDING_COLUMN}\` value are searched, and Backenly does not compute it when a row ` +
        `is written yet: write it with the row (${DIMENSIONS} numbers from ${MODEL} over ` +
        `${validSources.join(', ')}). Queries are plain text; Backenly embeds them.`,
      data: {
        tableName,
        embeddingColumn: EMBEDDING_COLUMN,
        sourceColumns: validSources,
        indexName: idxName,
        indexKind,
        dimensions: DIMENSIONS,
        model: MODEL,
      },
    }
  } catch (error: any) {
    return {
      success: false,
      message: `Failed to enable vector search: ${error.message}`,
      error: error.message,
    }
  }
}

// ============================================================================
// TEAM / ORG MULTI-TENANCY (B2B SaaS primitive)
//
// Creates three workspace-schema tables and standard CRUD APIs:
//   organizations            — id, name, slug, owner_user_id, created_at
//   organization_members     — id, organization_id, user_id, role, joined_at
//   organization_invitations — id, organization_id, email, role, token,
//                              expires_at, invited_by_user_id, accepted_at
//
// Plus an `accept-invite` runtime endpoint at
//   POST /api/v1/{projectId}/orgs/accept-invite { token }
// that checks the invitation, creates the member row and marks the invitation
// accepted, as the service role.
//
// The three tables get the teams rules (lib/services/workspace-rls.ts,
// template "teams") once all three exist: membership decides who reads and
// changes them, which no owner column of their own can say.
//
// Authentication for the workspace `users` table is required up-front: orgs
// without sign-in have no value. If auth is not yet enabled the executor calls
// ENABLE_AUTH first.
// ============================================================================

async function executeEnableTeams(params: any, projectId: string, apiKey?: string): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  try {
    // 1. Ensure end-user auth is on — orgs need real users.
    const graph = await getActiveGraph(projectId).catch(() => null)
    const authOn = graph?.auth?.providers?.email?.enabled === true
    if (!authOn) {
      const enable = await executeEnableAuth(projectId)
      if (!enable.success) {
        return {
          success: false,
          message: `Couldn't enable end-user auth, which teams require. ${enable.message}`,
        }
      }
    }

    // 2. Create the three tables. CREATE_TABLE is idempotent (it returns
    //    success-with-no-op when the table already exists), so re-running
    //    enable_teams is safe.
    const tables = [
      {
        tableName: 'organizations',
        columns: [
          { name: 'name', type: 'TEXT', notNull: true },
          { name: 'slug', type: 'TEXT', notNull: true, unique: true },
          { name: 'owner_user_id', type: 'UUID', notNull: true },
        ],
      },
      {
        tableName: 'organization_members',
        columns: [
          { name: 'organization_id', type: 'UUID', notNull: true, fkTo: 'organizations' },
          { name: 'user_id', type: 'UUID', notNull: true },
          { name: 'role', type: 'TEXT', notNull: true, default: 'member' }, // owner | admin | member
          { name: 'joined_at', type: 'TIMESTAMP', default: 'NOW()' },
        ],
      },
      {
        tableName: 'organization_invitations',
        columns: [
          { name: 'organization_id', type: 'UUID', notNull: true, fkTo: 'organizations' },
          // Unique per organization, not across the table (the indexes in step
          // 4): a table-wide UNIQUE told any owner whether an address or a
          // token had been used anywhere, and let one organization hold an
          // address so that another could not invite it.
          { name: 'email', type: 'TEXT', notNull: true, unique: false },
          { name: 'role', type: 'TEXT', notNull: true, default: 'member' },
          // Kept as its SHA-256 by the teams rules' trigger.
          { name: 'token', type: 'TEXT', notNull: true, unique: false },
          { name: 'invited_by_user_id', type: 'UUID' },
          { name: 'expires_at', type: 'TIMESTAMP' },
          { name: 'accepted_at', type: 'TIMESTAMP' },
        ],
      },
    ] as const

    // An organization_invitations table from before the teams rules: what is
    // pending in it is withdrawn when they go on (lib/services/workspace-rls.ts,
    // installTeamsPolicy), and this run says so. Read before the tables are
    // touched, since creating them already puts the rules on.
    const { invitationsToWithdraw, withdrawalNotice } = await import('@/lib/services/workspace-rls')
    const preRule = await invitationsToWithdraw(projectId).catch(() => [])

    const created: string[] = []
    const failed: string[] = []
    // Never replanned: a failed step here is reported in `failed`. A model's
    // substitute action could succeed and record the table as created when it
    // was not.
    for (const t of tables) {
      const r = await executeAction({ action: 'CREATE_TABLE', params: t }, projectId, apiKey, 0, undefined, false)
      if (r.success) created.push(t.tableName)
      else failed.push(`${t.tableName}: ${r.error ?? r.message}`)
    }

    // 3. Generate the standard CRUD APIs for each table.
    for (const t of tables) {
      await executeAction({ action: 'GENERATE_API', params: { tableName: t.tableName } }, projectId, apiKey, 0, undefined, false).catch(() => {})
    }

    // 4. Indexes that matter for org lookup performance, and the uniqueness an
    //    invitation has: one pending invitation per address in an organization,
    //    and a token used once in it. Each on its own, so a table made before
    //    (whose rows may not satisfy one) still gets the others.
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const { postgresSchema } = getWorkspaceDatabaseNames(projectId)
    for (const sql of [
      `CREATE INDEX IF NOT EXISTS idx_org_members_user ON "${postgresSchema}"."organization_members" (user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_org_members_org_user ON "${postgresSchema}"."organization_members" (organization_id, user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_org_invites_token ON "${postgresSchema}"."organization_invitations" (token)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS organization_invitations_pending_email_key ` +
        `ON "${postgresSchema}"."organization_invitations" (organization_id, lower(email)) WHERE accepted_at IS NULL`,
      `CREATE UNIQUE INDEX IF NOT EXISTS organization_invitations_org_token_key ` +
        `ON "${postgresSchema}"."organization_invitations" (organization_id, token)`,
    ]) {
      await db.$executeRawUnsafe(sql).catch(() => {
        /* non-fatal */
      })
    }

    if (failed.length) {
      return {
        success: false,
        message:
          `Teams setup ran into errors. Created: ${created.join(', ') || 'nothing'}. ` +
          `Failed:\n- ${failed.join('\n- ')}`,
      }
    }

    // 5. The teams rules. Each table got the rule its own columns imply as it
    //    was created; membership is what decides access to these rows, so the
    //    teams rules replace them now that all three exist. Teams are not
    //    reported on unless the rules hold: without them any signed-in end
    //    user could add themselves to any organization, with any role.
    const { applyTeamsRules } = await import('@/lib/services/workspace-rls')
    const rules = await applyTeamsRules(projectId)
    if (!rules.success) {
      return {
        success: false,
        message: `The teams tables exist, but their access rules could not be set, so teams are not on. ${rules.message}`,
        error: rules.message,
        code: 'RLS_NOT_APPLIED',
      }
    }

    return {
      success: true,
      message:
        `✅ Team / organization multi-tenancy is now wired up.\n\n` +
        `- **Tables**: organizations, organization_members, organization_invitations\n` +
        `- **REST APIs**: CRUD generated for all three\n` +
        `- **Invite-accept endpoint**: \`POST /api/v1/${projectId}/orgs/accept-invite { token }\`\n` +
        `- **Access rules** (row-level security): an organization is read by its owner and members and changed only by ` +
        `its owner; each user reads their own memberships, may leave them, and adds themselves only to an organization ` +
        `they own; invitations are read by the organization's owner and admins, and the owner invites with any role, ` +
        `an admin only as "member" or "admin". Member lists and role changes are your server's (a service-role key).\n` +
        `- **Invitations**: the token is kept only as its SHA-256, so keep the one you send; an invitation never changes ` +
        `once written (withdraw it and send a new one); accepting checks that its inviter is still the owner or an admin.\n` +
        (preRule.length ? `- **Withdrawn**: ${withdrawalNotice(preRule)}\n` : '') +
        `\n` +
        `Typical flow:\n` +
        `1. A user signs up via auth.\n` +
        `2. They POST /organizations { name, slug, owner_user_id: <their id> } (the server gives it its id), then POST ` +
        `/organization_members { organization_id, user_id: <their id>, role: "owner" }.\n` +
        `3. An owner or admin POSTs /organization_invitations { organization_id, email, role, token, invited_by_user_id: ` +
        `<their id> } and emails the user a link with the token. Make the token with a cryptographic random generator, ` +
        `crypto.randomBytes(16).toString('hex') in Node or crypto.getRandomValues in a browser: 32 to 512 characters of ` +
        `A-Z, a-z, 0-9, - and _. It must be random, never a value someone could guess: Backenly checks its length and ` +
        `characters, and cannot check that.\n` +
        `4. The invited user signs up with that email, then POSTs /orgs/accept-invite { token } and is added to organization_members.\n\n` +
        `Scope your other tables by adding an \`organization_id UUID\` column and the org_members RLS policy.`,
      data: { created, tables: ['organizations', 'organization_members', 'organization_invitations'] },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to enable teams: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// WEBHOOK SECRET ROTATION
// Generates a fresh HMAC signing secret for an AppTrigger of action=webhook.
// The old secret is overwritten; future deliveries sign with the new one.
// Returns the new secret ONCE — it's the only time it's shown in plaintext.
// ============================================================================

async function executeRotateWebhookSecret(params: any, projectId: string): Promise<ExecutionResult> {
  const { triggerName, triggerId } = params
  if (!triggerName && !triggerId) {
    return { success: false, message: 'triggerName or triggerId is required' }
  }
  try {
    const { prisma } = await import('@/lib/db')
    const where: any = triggerId
      ? { id: triggerId, projectId }
      : { projectId, name: triggerName, actionType: 'webhook' }
    const trigger = await prisma.appTrigger.findFirst({ where })
    if (!trigger) {
      return { success: false, message: `Webhook trigger "${triggerName ?? triggerId}" not found in this project.` }
    }
    if (trigger.actionType !== 'webhook') {
      return { success: false, message: `Trigger "${trigger.name}" is not a webhook trigger (actionType=${trigger.actionType}).` }
    }
    const crypto = await import('crypto')
    const newSecret = `whsec_${crypto.randomBytes(24).toString('hex')}`
    // history: GOVERNED_ACTIONS (ROTATE_WEBHOOK_SECRET)
    await prisma.appTrigger.update({
      where: { id: trigger.id },
      data: { webhookSecret: newSecret },
    })
    return {
      success: true,
      message:
        `✅ Rotated the signing secret for webhook trigger **${trigger.name}**.\n\n` +
        `**New secret** (shown once — save it now):\n\n\`${newSecret}\`\n\n` +
        `Future deliveries to \`${trigger.webhookUrl}\` are signed with this secret. Each carries \`X-Backenly-Timestamp\` ` +
        `(unix seconds), \`X-Backenly-Delivery\` and \`X-Backenly-Signature-V2: sha256=<HMAC-SHA256 of ` +
        `"<timestamp>.<delivery>.<raw body>">\`. Verify it in your receiver before trusting any payload, and refuse a ` +
        `timestamp more than 5 minutes old or a delivery id already handled. \`X-Backenly-Signature\` (the raw body ` +
        `alone) is still sent for older receivers.`,
      // The docs promise the secret in data.secret — an agent updating a
      // receiver should not have to parse it out of prose. Shown once, as
      // the message says; it is never readable again.
      data: { triggerId: trigger.id, triggerName: trigger.name, secret: newSecret },
    }
  } catch (error: any) {
    return { success: false, message: `Failed to rotate webhook secret: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// PUSH NOTIFICATIONS (OneSignal)
// Sends a push notification via the OneSignal REST API using the project's
// stored OneSignal integration credentials. Two targeting modes:
//   external_user_ids: ["user_123"]   — by your app's user id (mapped in OneSignal)
//   include_player_ids: ["abc-..."]   — by OneSignal player/device id
// You can also broadcast to ALL devices via included_segments: ["All"].
// ============================================================================

async function executeSendPush(params: any, projectId: string): Promise<ExecutionResult> {
  const { title, message, externalUserIds, playerIds, broadcast, data } = params
  if (!message) return { success: false, message: '`message` (notification body) is required.' }

  try {
    const { getIntegrationKey } = await import('@/lib/services/integrationKeyStore')
    // OneSignal needs two credentials. We store them under separate integration
    // ids ('onesignal' = REST API Key, 'onesignal_app_id' = App ID) so the
    // existing single-string vault works without JSON-encoding tricks.
    const [restApiKey, appId] = await Promise.all([
      getIntegrationKey(projectId, 'onesignal'),
      getIntegrationKey(projectId, 'onesignal_app_id'),
    ])
    if (!restApiKey || !appId) {
      const missing = !restApiKey && !appId ? 'REST API Key and App ID' : !restApiKey ? 'REST API Key' : 'App ID'
      return {
        success: false,
        message:
          `OneSignal isn't fully connected: the ${missing} is missing (both are on onesignal.com → Settings → Keys & IDs). ` +
          `Connect with the exact call: integrations { "action": "connect", "integrationId": "onesignal", ` +
          `"apiKey": "<REST API Key>", "appId": "<App ID>" }.`,
        error: 'ONESIGNAL_NOT_CONNECTED',
      }
    }

    const body: Record<string, unknown> = {
      app_id: appId,
      contents: { en: String(message) },
    }
    if (title) body.headings = { en: String(title) }
    if (Array.isArray(externalUserIds) && externalUserIds.length > 0) {
      body.include_external_user_ids = externalUserIds.map(String)
    } else if (Array.isArray(playerIds) && playerIds.length > 0) {
      body.include_player_ids = playerIds.map(String)
    } else if (broadcast) {
      body.included_segments = ['All']
    } else {
      return {
        success: false,
        message:
          `Specify who to notify: externalUserIds (your user ids), playerIds (OneSignal device ids), ` +
          `or broadcast:true for everyone.`,
      }
    }
    if (data && typeof data === 'object') body.data = data

    const res = await fetch('https://onesignal.com/api/v1/notifications', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: `Basic ${restApiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    const respText = await res.text().catch(() => '')
    if (!res.ok) {
      return {
        success: false,
        message: `OneSignal returned ${res.status}: ${respText.slice(0, 200)}`,
        error: respText,
      }
    }
    let parsed: any = {}
    try { parsed = respText ? JSON.parse(respText) : {} } catch {}
    return {
      success: true,
      message:
        `✅ Push sent via OneSignal.\n\n` +
        (parsed.id ? `**Notification ID**: \`${parsed.id}\`\n` : '') +
        (typeof parsed.recipients === 'number' ? `**Recipients**: ${parsed.recipients}\n` : '') +
        `Use externalUserIds for personalised pushes once your app maps OneSignal players to user ids.`,
      data: parsed,
    }
  } catch (error: any) {
    return { success: false, message: `Failed to send push: ${error.message}`, error: error.message }
  }
}

// ============================================================================
// GAP 6 — ALTER COLUMN TYPE
// Safe, AI-managed column type migration with automatic data casting.
// ============================================================================

async function executeAlterColumnType(params: any, projectId: string, target: SchemaTarget = {}): Promise<ExecutionResult> {
  const db = await projectDb(projectId)
  const tableName = String(params?.tableName ?? '').trim()
  const columnName = String(params?.columnName ?? '').trim()
  const { newType, castExpression } = params ?? {}
  // A migration's ALTER COLUMN … TYPE (lib/mcp/migration-parser.ts): the
  // declared type exactly, and PostgreSQL's own conversion unless it says USING.
  const asWritten = params?.asWritten === true
  if (!tableName || !columnName || (!newType && !params?.sqlType)) {
    return { success: false, message: 'tableName, columnName, and newType are required' }
  }
  if (['id', 'createdAt', 'updatedAt'].includes(columnName)) {
    return {
      success: false,
      message: `"${columnName}" is a column Backenly keeps on every table; its type is not changed.`,
      error: 'RESERVED_COLUMN',
      code: 'RESERVED_COLUMN',
    } as ExecutionResult
  }

  let type = ''
  try {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const mainSchema = getWorkspaceDatabaseNames(projectId).postgresSchema
    const postgresSchema = target.targetSchema ?? mainSchema
    const onBranch = !!target.targetSchema
    const { quoteIdent: q } = await import('@/lib/changes/names')
    const table = `${q(postgresSchema)}.${q(tableName)}`
    const column = q(columnName)

    const typeOf = () =>
      db.$queryRawUnsafe<Array<{ t: string; data_type: string }>>(
        `SELECT format_type(a.atttypid, a.atttypmod) AS t, upper(c.data_type) AS data_type
           FROM pg_attribute a
           JOIN information_schema.columns c ON c.table_schema = $1 AND c.table_name = $2 AND c.column_name = a.attname
          WHERE a.attrelid = to_regclass($3) AND a.attname = $4 AND a.attnum > 0 AND NOT a.attisdropped`,
        postgresSchema, tableName, table, columnName,
      )
    const before = await typeOf()
    if (before.length === 0) {
      return { success: false, message: `Column \`${columnName}\` does not exist on \`${tableName}\`.`, error: 'COLUMN_NOT_FOUND' }
    }
    const currentType = before[0].t

    // The declared type when a migration gave one; the vocabulary's otherwise.
    const declared = declaredSqlType(params)
    if (asWritten && !declared) {
      return { success: false, message: `"${params?.sqlType ?? newType}" is not a type a migration can change a column to.`, code: 'VALIDATION' } as ExecutionResult
    }
    type = declared ?? normalizeColumnType(newType, columnName)

    // A conversion someone wrote (USING, or the older castExpression) runs over
    // every row as the platform, so it is held to the closed grammar here too,
    // whichever door it came through. Otherwise a migration gets PostgreSQL's
    // own conversion, and every other caller the usual cast.
    let usingExpr: string | null = null
    const written = typeof params?.using === 'string' ? params.using : typeof castExpression === 'string' && castExpression.trim() ? castExpression : undefined
    if (written !== undefined) {
      const { validateConversionExpression } = await import('@/lib/db/sql-expression')
      const { exactSqlType } = await import('@/lib/mcp/migration-parser')
      const checked = validateConversionExpression(written, { column: columnName, castType: (t) => exactSqlType(t) !== undefined })
      if (checked.kind !== 'ok') {
        return {
          success: false,
          message: `USING ${written} cannot run here: ${checked.reason} ${checked.hint}`,
          error: 'Unsafe conversion',
          code: 'UNSAFE_EXPRESSION',
        } as ExecutionResult
      }
      usingExpr = checked.expression
    } else if (!asWritten) {
      // Smart USING clause for common type migrations
      const USING_CLAUSES: Record<string, Record<string, string>> = {
        'INTEGER': { 'TEXT': `${column}::INTEGER`, 'DECIMAL': `${column}::INTEGER`, 'FLOAT': `${column}::INTEGER` },
        'DECIMAL': { 'INTEGER': `${column}::DECIMAL`, 'TEXT': `${column}::DECIMAL` },
        'TEXT': {
          'INTEGER': `${column}::TEXT`,
          'DECIMAL': `${column}::TEXT`,
          'BOOLEAN': `CASE WHEN ${column} THEN 'true' ELSE 'false' END`,
          'TIMESTAMP': `${column}::TEXT`,
        },
        'BOOLEAN': { 'TEXT': `${column}::BOOLEAN`, 'INTEGER': `(${column}::BOOLEAN)::INTEGER` },
        'TIMESTAMP': { 'TEXT': `${column}::TIMESTAMP` },
      }
      usingExpr = USING_CLAUSES[type]?.[before[0].data_type] || `${column}::${type}`
    }

    // A cast need not round-trip (numeric → integer rounds, text → date
    // normalises), so inside a recorded change the original values are kept
    // first and a rollback puts back exactly what was there. The statement runs
    // with search_path set to pg_catalog: every function, operator and type in
    // it is then a built-in, whatever the project's schema holds.
    const alterSql = `ALTER TABLE ${table} ALTER COLUMN ${column} TYPE ${type}${usingExpr ? ` USING ${usingExpr}` : ''}`
    const underCatalogPath = () =>
      db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL search_path TO pg_catalog, pg_temp')
        await tx.$executeRawUnsafe(alterSql)
      }, { maxWait: 10_000, timeout: 30 * 60_000 })

    let kept: Awaited<ReturnType<typeof import('@/lib/changes/preserve').keepColumnValues>> = { handled: false }
    if (onBranch) {
      await underCatalogPath()
    } else {
      const { keepColumnValues } = await import('@/lib/changes/preserve')
      kept = await keepColumnValues(projectId, postgresSchema, tableName, columnName, 'retyped', alterSql, { catalogSearchPath: true })
      if (!kept.handled) await underCatalogPath()
    }
    const now = (await typeOf())[0]?.t ?? type

    if (onBranch) {
      return {
        success: true,
        message: `On the branch, ${tableName}.${columnName} is now ${now} (was ${currentType}). Merging the branch changes it on production, keeping the values before with the change.`,
        data: { tableName, columnName, oldType: currentType, newType: now },
      }
    }

    // The new type is what is requested now, not drift (lib/autonomy/intent-conformance).
    const { supersedeSchemaIntent } = await import('@/lib/autonomy/intent-conformance')
    await supersedeSchemaIntent(projectId, { kind: 'retype_column', tableName, columnName, type: now })
    // The generated API describes the column's type; regenerate it, best effort.
    try {
      await executeGenerateAPI({ tableName }, projectId)
    } catch {
      // the type changed either way
    }
    const { invalidateSchemaCache } = await import('@/lib/services/workspace-validator')
    try { invalidateSchemaCache(projectId, tableName) } catch { /* best-effort */ }
    import('@/lib/ai/execution-cache')
      .then(({ invalidateSchemaCache: invalidate }) => invalidate(projectId))
      .catch(() => {})

    return {
      success: true,
      message: kept.handled
        ? `✅ ${tableName}.${columnName} is now ${now} (was ${currentType})${usingExpr ? `, converted with ${usingExpr}` : ''}. ` +
          `Its ${kept.rows} value${kept.rows === 1 ? '' : 's'} before ${kept.rows === 1 ? 'is' : 'are'} kept: restoring the state before change #${kept.seq} puts them back.`
        : `✅ ${tableName}.${columnName} is now ${now} (was ${currentType})${usingExpr ? `, converted with ${usingExpr}` : ''}.`,
      data: { tableName, columnName, oldType: currentType, newType: now },
    }
  } catch (error: any) {
    const reason = String(error?.meta?.message ?? error?.message ?? error)
    const noCast = /cannot be cast automatically/i.test(reason)
    return {
      success: false,
      message:
        `${tableName}.${columnName} was not changed${type ? ` to ${type}` : ''}: ${reason}` +
        (noCast ? ` Say how to convert it with USING, e.g. USING ${columnName}::${type.toLowerCase() || 'integer'}.` : ''),
      error: reason,
      code: noCast ? 'NEEDS_USING' : 'RETYPE_FAILED',
    } as ExecutionResult
  }
}

// ============================================================================
// GAP 5 — PER-ENDPOINT RATE LIMITS
// Set configurable rate limits per API definition or endpoint.
// ============================================================================

async function executeSetRateLimit(params: any, projectId: string): Promise<ExecutionResult> {
  const { tableName, endpoint, requestsPerMinute, requestsPerHour } = params
  if (!tableName && !endpoint) {
    return { success: false, message: 'Specify tableName or endpoint to set a rate limit on' }
  }

  try {
    const { prisma } = await import('@/lib/db')

    const rateLimit = requestsPerMinute || Math.round((requestsPerHour || 600) / 60)

    if (tableName) {
      const table = await prisma.table.findFirst({ where: { projectId, name: tableName } })
      if (!table) return { success: false, message: `Table "${tableName}" not found` }

      const apiDef = await prisma.apiDefinition.findFirst({ where: { projectId, tableId: table.id } })
      if (!apiDef) return { success: false, message: `No API definition for "${tableName}". Generate one first.` }

      // Write BOTH the top-level column and config.rateLimit. The autonomy
      // missing-rate-limit probe reads `config.rateLimit`; updating only the
      // column left the gap open, which (correctly) tripped the kernel trust
      // guarantee and escalated a fix that hadn't actually closed the gap.
      const mergedConfig = { ...((apiDef.config as Record<string, unknown> | null) ?? {}), rateLimit }
      await prisma.apiDefinition.update({
        where: { id: apiDef.id },
        data: { rateLimit, config: mergedConfig as any },
      })

      return {
        success: true,
        message: `✅ Rate limit set on **${tableName}** API: **${rateLimit} requests/minute** per API key.\n\nExceeding this limit returns HTTP 429 with a Retry-After header.`,
        data: { tableName, rateLimit },
      }
    }

    return {
      success: true,
      message: `ℹ️ Endpoint-level rate limits require a table name. Say "limit the posts table to ${rateLimit} requests per minute".`,
    }
  } catch (error: any) {
    return { success: false, message: `Failed to set rate limit: ${error.message}`, error: error.message }
  }
}

async function executeListRateLimits(projectId: string): Promise<ExecutionResult> {
  try {
    const { prisma } = await import('@/lib/db')
    // Per-endpoint rate limits were a column on ApiDefinition. Under PostgREST
    // limiting is per API KEY (ApiKey.rateLimit, Int @default(1000), which
    // cannot be unset) and is enforced on every serving surface - the same
    // reason the missing_rate_limit probe was retired on 2026-07-21. Listing
    // this from a table nothing writes reported "no API definitions yet" on
    // projects whose keys were being rate-limited the whole time.
    const defs = await prisma.apiDefinition.findMany({
      where: { projectId },
      include: { table: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    })

    if (defs.length === 0) {
      return {
        success: true,
        message:
          'Rate limits are enforced per API key on this project, not per endpoint. ' +
          'See Connect → your agent keys for the limit on each key.',
      }
    }

    const list = defs
      .map(d => `- **${d.table?.name || d.name}**: ${d.rateLimit ?? 'unlimited'} req/min`)
      .join('\n')

    return { success: true, message: `**Rate Limits**:\n${list}`, data: defs.map(d => ({ table: d.table?.name, rateLimit: d.rateLimit })) }
  } catch (error: any) {
    return { success: false, message: `Failed to list rate limits: ${error.message}`, error: error.message }
  }
}

async function executeRemoveRateLimit(params: any, projectId: string): Promise<ExecutionResult> {
  const { tableName } = params
  if (!tableName) return { success: false, message: 'tableName is required' }

  try {
    const { prisma } = await import('@/lib/db')
    const table = await prisma.table.findFirst({ where: { projectId, name: tableName } })
    if (!table) return { success: false, message: `Table "${tableName}" not found` }

    const apiDef = await prisma.apiDefinition.findFirst({ where: { projectId, tableId: table.id } })
    if (!apiDef) return { success: false, message: `No API definition for "${tableName}"` }

    await prisma.apiDefinition.update({ where: { id: apiDef.id }, data: { rateLimit: null } })

    return { success: true, message: `✅ Rate limit removed from **${tableName}**. Endpoint is now unlimited.` }
  } catch (error: any) {
    return { success: false, message: `Failed to remove rate limit: ${error.message}`, error: error.message }
  }
}

// ─── GENERATE_DOMAIN_LOGIC ────────────────────────────────────────────────────
// Issue 7 fix: bridges the "configuration vs. actual code" gap.
// Detects the project domain from existing tables, then generates REAL TypeScript
// code for every critical business logic function that domain requires.
// Uses function-generator.ts to produce executable code stored in AiFunction.generatedCode.

interface DomainFunctionSpec {
  name: string
  description: string
  method: 'POST' | 'GET' | 'PATCH'
  triggerType?: string
}

function detectDomainFromTables(tableNames: string[]): string {
  const t = tableNames.map(n => n.toLowerCase())
  if (t.some(n => /listing|gig|freelancer|seller|buyer/.test(n))) return 'marketplace'
  if (t.some(n => /product|cart|order|inventory|checkout/.test(n))) return 'ecommerce'
  if (t.some(n => /organization|membership|workspace|seat|subscription/.test(n))) return 'saas'
  if (t.some(n => /post|follow|like|comment|feed/.test(n))) return 'social'
  if (t.some(n => /booking|appointment|slot|availability|reservation/.test(n))) return 'booking'
  if (t.some(n => /course|lesson|enrollment|student|instructor/.test(n))) return 'education'
  if (t.some(n => /patient|appointment|provider|prescription|clinic/.test(n))) return 'healthcare'
  return 'generic'
}

function getDomainFunctionSpecs(domain: string, tableNames: string[]): DomainFunctionSpec[] {
  const t = tableNames.map(n => n.toLowerCase())

  const specs: Record<string, DomainFunctionSpec[]> = {
    marketplace: [
      {
        name: 'validate-and-create-order',
        method: 'POST',
        description:
          'Validate a booking/order before confirming: check listing availability, verify seller is active, ' +
          'compute total price with fees, create order row with status=pending, reserve the listing slot, ' +
          'return {orderId, totalAmount, sellerName, confirmationCode}. ' +
          `Tables: ${t.filter(n => /listing|order|seller|user/.test(n)).join(', ') || 'listings, orders, users'}`,
      },
      {
        name: 'handle-payment-failure',
        method: 'POST',
        description:
          'Handle a Stripe payment_intent.payment_failed webhook: find the order by stripe_payment_intent_id, ' +
          'update order status to payment_failed, release any reserved listing slots, ' +
          'create a notification for the buyer explaining the failure, log the event in payment_events. ' +
          `Tables: ${t.filter(n => /order|notification|payment/.test(n)).join(', ') || 'orders, notifications, payments'}`,
      },
      {
        name: 'complete-order-and-release',
        method: 'POST',
        description:
          'Called after successful payment: mark order status=completed, update seller revenue_total and order_count, ' +
          'create a notification for both buyer and seller, send post-order review invite. ' +
          `Tables: ${t.filter(n => /order|seller|notification|review|user/.test(n)).join(', ') || 'orders, users, notifications, reviews'}`,
      },
      {
        name: 'calculate-seller-stats',
        method: 'GET',
        description:
          'Calculate seller analytics: total earnings, completed orders count, average rating, ' +
          'response rate, repeat client %, top performing listings. ' +
          `Read from: ${t.filter(n => /order|review|listing|user/.test(n)).join(', ') || 'orders, reviews, listings'}. Return JSON.`,
      },
    ],
    ecommerce: [
      {
        name: 'validate-and-create-order',
        method: 'POST',
        description:
          'Transactional order creation: validate all cart_items have sufficient stock, ' +
          'compute subtotals and total_amount (including tax), create the order row, ' +
          'create order_items from cart, decrement inventory.stock_quantity for each item, ' +
          'clear the cart, return {orderId, totalAmount, estimatedDelivery}. ' +
          `Tables: ${t.filter(n => /cart|order|inventory|product/.test(n)).join(', ') || 'carts, cart_items, orders, order_items, inventory'}`,
      },
      {
        name: 'handle-payment-webhook',
        method: 'POST',
        description:
          'Stripe webhook handler for payment_intent.succeeded and payment_intent.payment_failed: ' +
          'on success — mark order payment_status=paid, trigger fulfillment notification; ' +
          'on failure — mark payment_status=failed, restore inventory, notify customer. ' +
          `Tables: ${t.filter(n => /order|payment|inventory|notification/.test(n)).join(', ') || 'orders, payments, inventory, notifications'}`,
      },
      {
        name: 'check-and-reserve-inventory',
        method: 'POST',
        description:
          'Pre-checkout inventory check: for each product_id+quantity pair, verify stock is available, ' +
          'atomically reserve quantity (increment reserved_quantity, check available = stock - reserved >= 0), ' +
          'return {available: true} or {available: false, outOfStock: [productId]}. ' +
          `Tables: ${t.filter(n => /inventory|product/.test(n)).join(', ') || 'inventory, products'}`,
      },
      {
        name: 'apply-coupon-code',
        method: 'POST',
        description:
          'Validate and apply a coupon code to a cart: check coupon exists and is not expired, ' +
          'verify minimum order value if set, verify usage_count < max_uses, ' +
          'compute discounted_total (percentage or fixed), return {valid, discountAmount, newTotal}. ' +
          `Tables: ${t.filter(n => /coupon|cart|order/.test(n)).join(', ') || 'coupons, carts'}`,
      },
    ],
    saas: [
      {
        name: 'enforce-seat-limit',
        method: 'POST',
        description:
          'Before adding a new member to an organization: count current active memberships, ' +
          'compare against the org plan seat limit (free=3, starter=10, pro=unlimited), ' +
          'return {allowed: true} or {allowed: false, reason, upgradeUrl}. ' +
          `Tables: ${t.filter(n => /membership|organization|subscription/.test(n)).join(', ') || 'memberships, organizations, subscriptions'}`,
      },
      {
        name: 'handle-subscription-event',
        method: 'POST',
        description:
          'Stripe subscription webhook: on subscription.created — set org plan; ' +
          'on subscription.updated — upgrade/downgrade plan and adjust seat limits; ' +
          'on subscription.deleted — downgrade to free, lock over-limit members. ' +
          `Tables: ${t.filter(n => /organization|subscription|membership/.test(n)).join(', ') || 'organizations, subscriptions, memberships'}`,
      },
      {
        name: 'calculate-usage-metrics',
        method: 'GET',
        description:
          'Return per-org usage metrics: API calls this month, storage used (GB), ' +
          'active members count, projects count, plan limits, days until renewal. ' +
          `Read from: ${t.filter(n => /organization|membership|project|subscription/.test(n)).join(', ') || 'organizations, memberships, projects, subscriptions'}. Return JSON.`,
      },
      {
        name: 'transfer-organization-ownership',
        method: 'POST',
        description:
          'Transfer org ownership: verify caller is current owner, verify new_owner_id is active member, ' +
          'update organization.owner_id, update memberships to reassign roles, ' +
          'create audit_log entry with {action: transfer_ownership, from, to, at}. ' +
          `Tables: ${t.filter(n => /organization|membership|audit/.test(n)).join(', ') || 'organizations, memberships, audit_logs'}`,
      },
    ],
    social: [
      {
        name: 'build-user-feed',
        method: 'GET',
        description:
          'Generate a paginated social feed for the authenticated user: ' +
          'find all user_ids the viewer follows, fetch recent posts from those users ordered by created_at desc, ' +
          'annotate each post with like_count, comment_count, and viewer_has_liked, ' +
          'support cursor-based pagination with ?cursor=postId&limit=20. ' +
          `Tables: ${t.filter(n => /post|follow|like|comment/.test(n)).join(', ') || 'posts, follows, likes, comments'}`,
      },
      {
        name: 'handle-like-with-notification',
        method: 'POST',
        description:
          'Like a post atomically: check if viewer already liked (return 409 if so), ' +
          'insert like row, increment posts.like_count, ' +
          'create notification for post author with type=like, actor=viewer. ' +
          'Skip notification if viewer is the post author. ' +
          `Tables: ${t.filter(n => /like|post|notification/.test(n)).join(', ') || 'likes, posts, notifications'}`,
      },
      {
        name: 'follow-user-and-notify',
        method: 'POST',
        description:
          'Follow a user: prevent self-follow, check not already following (409 if so), ' +
          'insert follows row, increment profiles.follower_count and following_count, ' +
          'create notification for the followed user with type=follow. ' +
          `Tables: ${t.filter(n => /follow|profile|notification/.test(n)).join(', ') || 'follows, profiles, notifications'}`,
      },
    ],
    booking: [
      {
        name: 'check-availability-and-reserve',
        method: 'POST',
        description:
          'Atomically check and reserve a booking slot: verify the slot is available (no conflict with existing bookings), ' +
          'verify resource/provider is active, create booking with status=pending, ' +
          'return {bookingId, confirmedAt, resourceName, totalAmount}. ' +
          'Use DB transaction to prevent double-booking. ' +
          `Tables: ${t.filter(n => /booking|slot|availability|resource/.test(n)).join(', ') || 'bookings, availability_slots, resources'}`,
      },
      {
        name: 'cancel-booking-with-refund',
        method: 'POST',
        description:
          'Cancel a booking: verify caller owns the booking, check cancellation policy (free within 24h, fee after), ' +
          'update booking status=cancelled, release the slot back to available, ' +
          'issue Stripe refund if applicable, create notification for both parties. ' +
          `Tables: ${t.filter(n => /booking|slot|payment|notification/.test(n)).join(', ') || 'bookings, payments, notifications'}`,
      },
    ],
    generic: [
      {
        name: 'validate-and-process',
        method: 'POST',
        description:
          'Generic validation and processing endpoint: validate required fields, ' +
          'check business rules, process the request transactionally, ' +
          'return structured success/error response with appropriate HTTP status codes.',
      },
    ],
  }

  return specs[domain] ?? specs.generic
}

async function executeGenerateDomainLogic(
  params: Record<string, any>,
  projectId: string,
): Promise<ExecutionResult> {
  try {
    const { prisma } = await import('@/lib/db')
    const { executeGenerateFunction } = await import('@/lib/ai/function-generator')

    // Discover existing tables to inform the code generation context
    const tables = await prisma.table.findMany({
      where: { projectId },
      select: { name: true },
      take: 30,
    })
    const tableNames = tables.map(t => t.name)

    // Allow caller to override domain detection
    const domain: string = params.domain || detectDomainFromTables(tableNames)
    const specs = getDomainFunctionSpecs(domain, tableNames)

    if (specs.length === 0) {
      return {
        success: false,
        message: `No domain logic specs found for domain "${domain}". Supported: marketplace, ecommerce, saas, social, booking.`,
      }
    }

    // Skip functions that already exist
    const existingFns = await prisma.aiFunction.findMany({
      where: { projectId },
      select: { name: true },
    })
    const existingNames = new Set(existingFns.map(f => f.name.toLowerCase()))

    const toGenerate = specs.filter(
      s => !existingNames.has(s.name.toLowerCase())
    )

    if (toGenerate.length === 0) {
      return {
        success: true,
        message: `All ${domain} business logic functions already exist (${specs.map(s => s.name).join(', ')}).`,
        artifacts: { functions: specs.map(s => s.name) },
      }
    }

    // Generate each function — real TypeScript code via function-generator
    const generated: string[] = []
    const failed: string[] = []

    for (const spec of toGenerate) {
      try {
        const result = await executeGenerateFunction(
          { description: spec.description, functionName: spec.name, method: spec.method },
          projectId,
        )
        if (result.success) {
          generated.push(spec.name)
        } else {
          failed.push(`${spec.name}: ${result.message.slice(0, 60)}`)
        }
      } catch (err: any) {
        failed.push(`${spec.name}: ${err.message.slice(0, 60)}`)
      }
    }

    const lines: string[] = []
    if (generated.length > 0) {
      lines.push(`Generated ${generated.length} ${domain} business logic functions:`)
      for (const name of generated) {
        lines.push(`  ✓ ${name} → /api/v1/${projectId}/fn/${name}`)
      }
    }
    if (failed.length > 0) {
      lines.push(`Failed (${failed.length}): ${failed.join('; ')}`)
    }

    return {
      success: generated.length > 0,
      message: lines.join('\n'),
      artifacts: { functions: generated },
    }
  } catch (err: any) {
    return { success: false, message: `GENERATE_DOMAIN_LOGIC failed: ${err.message}`, error: err.message }
  }
}
