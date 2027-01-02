/**
 * BRAIN TOOLS
 * ===========
 * The typed tool surface the new brain calls. Replaces lib/ai/agent/agent-tools.ts.
 *
 * Design rules:
 *   - Every mutation tool is a thin wrapper over the existing `executeAction`
 *     (the 80-action executor in lib/ai/minimal-executor.ts). We REUSE it.
 *   - New control tools (propose_plan, ask_user, answer_question, run_test)
 *     live here and orchestrate brain-level concerns.
 *   - Tools return a compact JSON-safe summary the model can reason over.
 *   - Destructive tools are flagged so the agent loop can gate them.
 */

import { executeAction } from '../minimal-executor'
import type { AIAction } from '../minimal-executor'
import { conversationFor } from './model'
import type { ConversationTurn } from './memory'
import { collectProof, formatProof } from '../proof-system'
import { restTablesInWords } from '@/lib/api/api-surface'
import { AiError, generate } from '../llm'
import { kickReconciler, shouldKickFor } from '@/lib/autonomy/event-trigger'
import { WEBHOOK_EVENT_TYPES } from '@/lib/webhooks/events'
import { publicOrigin } from '@/lib/branches/preview'
import type { BuildBranch } from '@/lib/branches/build-branch'
import { SERVED_OAUTH_PROVIDERS, isServedOAuthProvider } from '@/lib/services/oauth-providers'
import { currentDiagnosis } from '@/lib/autonomy/finding-fingerprint'

/** Executor actions whose audit rows record who acted (see runExecutor). */
const ACTOR_AUDITED_ACTIONS = new Set<string>(['TRIGGER_DEPLOY', 'ROLLBACK_DEPLOY'])

/** Brain tools served by lib/email/agent-actions.ts. */
const AUTH_EMAIL_TOOLS = new Set<string>([
  'get_auth_email_settings', 'set_auth_smtp', 'test_auth_smtp', 'remove_auth_smtp',
  'set_auth_email_template', 'reset_auth_email_template', 'set_auth_email_policy',
])

/** Brain tools served by lib/webhooks/agent-actions.ts. */
const WEBHOOK_ENDPOINT_TOOLS = new Set<string>([
  'list_webhooks', 'create_webhook', 'update_webhook', 'delete_webhook',
  'test_webhook', 'list_webhook_logs', 'rotate_webhook_endpoint_secret', 'replay_webhook_log',
])

export type ToolName =
  // Read (live state)
  | 'read_backend_state'
  | 'get_instructions'
  | 'get_backend_metadata'
  | 'get_project_overview'
  | 'get_table_schema'
  | 'run_query'
  | 'list_tables'
  | 'list_apis'
  | 'list_buckets'
  | 'list_files'
  | 'generate_signed_url'
  | 'list_api_keys'
  | 'list_end_users'
  | 'list_permissions'
  | 'list_triggers'
  | 'list_ai_functions'
  | 'list_cron_jobs'
  | 'list_branches'
  | 'diff_branch'
  | 'create_branch'
  | 'connect_branch'
  | 'merge_branch'
  | 'discard_branch'
  | 'list_integration_keys'
  | 'list_connected_apps'
  | 'get_deploy_status'
  | 'get_readiness'
  | 'list_env_vars'
  | 'get_metrics'
  | 'get_errors'
  | 'get_usage'
  | 'get_autonomy_status'
  | 'get_maintenance_ladder'
  | 'get_evolution_proposals'
  | 'get_realtime_status'
  // Build
  | 'create_table'
  | 'add_column'
  | 'create_index'
  | 'rename_column'
  | 'add_constraint'
  | 'generate_api'
  | 'enable_auth'
  | 'add_oauth_provider'
  | 'disable_oauth_provider'
  | 'create_bucket'
  | 'set_bucket_public'
  | 'set_bucket_policy'
  | 'set_bucket_uploads'
  | 'set_bucket_file_rules'
  | 'add_rls'
  | 'set_rls'
  | 'create_trigger'
  | 'sync_column'
  | 'list_synced_columns'
  | 'remove_sync_column'
  | 'enable_realtime'
  | 'generate_function'
  | 'enable_vector_search'
  | 'create_cron_job'
  | 'set_rate_limit'
  | 'generate_aggregate_api'
  | 'run_data_migration'
  | 'enable_teams'
  | 'enable_push_notifications'
  | 'send_push'
  | 'rotate_webhook_secret'
  | 'list_webhook_deliveries'
  | 'replay_webhook_delivery'
  // Outbound webhook endpoints (the Webhooks page, lib/webhooks)
  | 'list_webhooks'
  | 'create_webhook'
  | 'update_webhook'
  | 'delete_webhook'
  | 'test_webhook'
  | 'list_webhook_logs'
  | 'rotate_webhook_endpoint_secret'
  | 'replay_webhook_log'
  // Functions: inspect, run, logs
  | 'get_ai_function'
  | 'invoke_ai_function'
  | 'list_ai_function_logs'
  | 'deploy_function_code'
  // Monitoring
  | 'list_request_logs'
  // Deploy history
  | 'list_deploy_versions'
  | 'list_schema_changes'
  | 'revert_schema_change'
  // Integrations: what each can do, and whether its key still works
  | 'list_integration_capabilities'
  | 'verify_integration_key'
  // Which project and credential this caller is acting as
  | 'get_connection_identity'
  // End-user auth email: sender, templates and policy (the Auth page)
  | 'get_auth_email_settings'
  | 'set_auth_smtp'
  | 'test_auth_smtp'
  | 'remove_auth_smtp'
  | 'set_auth_email_template'
  | 'reset_auth_email_template'
  | 'set_auth_email_policy'
  // Connect Frontend
  | 'connect_frontend'
  | 'disconnect_frontend'
  // Publish / Deploy
  | 'trigger_deploy'
  | 'rollback_deploy'
  | 'set_env_var'
  | 'delete_env_var'
  // Auth lifecycle
  | 'reset_end_user_password'
  | 'block_end_user'
  | 'delete_end_user'
  | 'unblock_end_user'
  | 'remove_permission'
  // IAM (platform API keys)
  | 'create_api_key'
  | 'revoke_api_key'
  | 'rotate_api_key'
  | 'set_key_permissions'
  // Integrations
  | 'store_integration_key'
  | 'remove_integration_key'
  | 'delete_trigger'
  // Functions lifecycle
  | 'toggle_ai_function'
  | 'delete_ai_function'
  | 'delete_cron_job'
  // Autonomy
  | 'set_autonomy_level'
  // Agent-native operator surface (open loop / 24-7 brain)
  | 'get_pending_incidents'
  | 'get_database_credentials'
  | 'adopt_external_schema'
  // Repair / proposal
  | 'fix_backend'
  | 'apply_proposal'
  | 'list_findings'
  | 'resolve_finding'
  // apply_migration's DROP INDEX, ALTER TABLE … DROP CONSTRAINT, ALTER COLUMN
  // … TYPE and CREATE EXTENSION. Not offered to a model: only the migration
  // parser plans them (lib/mcp/migration-parser.ts), and the brain runs only
  // what it offered.
  | 'drop_index'
  | 'drop_constraint'
  | 'alter_column_type'
  | 'install_extension'
  // Destructive
  | 'drop_table'
  | 'truncate_table'
  | 'drop_column'
  | 'disable_realtime'
  | 'delete_bucket'
  | 'delete_file'
  // Control / brain
  | 'propose_plan'
  | 'ask_user'
  | 'answer_question'
  | 'run_test'
  | 'finish'

/**
 * Tools whose effect is data loss, breaks live consumers, or reverts production.
 * The agent loop never runs these itself: its gate (`needsApproval`, which also
 * covers executors rated high-risk) stops the call and the caller queues it,
 * exactly as issued, for a human to approve. No message can authorise one.
 * The executor also has its own approval-gate as defence-in-depth.
 */
export const DESTRUCTIVE_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  // Data loss
  'drop_table',
  'truncate_table',
  'drop_column',
  'delete_bucket',
  'delete_file',
  // NOTE: run_data_migration is NOT here — dry-runs must flow freely, and the
  // executor's RUN_DATA_MIGRATION handler has its own gate that counts the
  // rows a real run would change. The brain holds the call that gate stops
  // for a person with those counts (lib/ai/brain/agent.ts), and approving it
  // forwards destructiveConfirmed as params.confirmed, which applies it.
  // Breaks live SSE subscribers
  'disable_realtime',
  // Ships to / reverts production (engine also has its own "Type DEPLOY /
  // ROLLBACK" prompt — brain DESTRUCTIVE gate is the first-line check).
  'trigger_deploy',
  'rollback_deploy',
  // Restores production to the state before a change. Nothing is destroyed
  // (what the change added is kept in a vault) but every client of those
  // tables sees the old shape, so a person decides. lib/changes/recovery.ts.
  'revert_schema_change',
  // Breaks live API consumers
  'revoke_api_key',
  'rotate_api_key',
  // Breaks AI functions that consume the secret
  'delete_env_var',
  // Breaks integrations / scheduled work
  'delete_trigger',
  'delete_ai_function',
  'delete_cron_job',
  'remove_integration_key',
  // Drops the endpoint and its delivery history; not undoable from the dashboard
  'delete_webhook',
  // discard_branch is NOT here: it drops a preview branch's own schema and
  // keys, never anything of production's, so an agent cleans up its own
  // experiments without a person (production QA, 2026-11-09).
  // Replays the branch's migrations onto PRODUCTION. Reviewing a change before
  // it reaches production is what a branch is for, so a human approves it.
  'merge_branch',
  // Affects end-users / data exposure
  'block_end_user',
  // Deletes an end-user's account and ends their sessions; nothing keeps it
  'delete_end_user',
  'remove_permission',
  // Breaks live sign-in flow for end-users using this provider
  'disable_oauth_provider',
  // Password-reset and verification mail stops, or falls back to the deployment
  'remove_auth_smtp',
])

/**
 * Tools that do NOT mutate state. Used by the agent loop to decide whether the
 * turn needs a post-mutation verification pass. Everything not in this set OR
 * the control-tool list is treated as a mutation, unless a call's arguments
 * decide (READ_ONLY_WHEN below).
 */
export const READ_ONLY_TOOLS = new Set<ToolName>([
  'read_backend_state',
  'run_query',
  'get_instructions',
  'get_backend_metadata',
  'get_project_overview',
  'get_table_schema',
  'list_tables',
  'list_apis',
  'list_buckets',
  'list_files',
  'generate_signed_url',
  'list_api_keys',
  'list_end_users',
  'list_permissions',
  'list_triggers',
  'list_synced_columns',
  'list_ai_functions',
  'list_cron_jobs',
  'list_branches',
  'diff_branch',
  'list_integration_keys',
  'list_connected_apps',
  'list_webhook_deliveries',
  'get_deploy_status',
  'get_readiness',
  'list_env_vars',
  'get_metrics',
  'get_errors',
  'get_usage',
  'get_autonomy_status',
  'get_maintenance_ladder',
  'get_evolution_proposals',
  'get_realtime_status',
  'list_findings',
  'get_pending_incidents',
  'list_webhooks',
  'list_webhook_logs',
  'get_ai_function',
  'list_ai_function_logs',
  'list_request_logs',
  'list_deploy_versions',
  'list_schema_changes',
  'list_integration_capabilities',
  'get_connection_identity',
  'get_auth_email_settings',
])

export function isDestructiveTool(name: string): boolean {
  return DESTRUCTIVE_TOOLS.has(name as ToolName)
}

export function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOLS.has(name as ToolName)
}

/**
 * Tools whose arguments decide whether a call changes anything. A rule answers
 * for its tool in place of READ_ONLY_TOOLS, and it reads the params the tool's
 * mapper (TOOL_TO_ACTION) sends the executor, so how the agent loop counts a
 * call and what the call does cannot disagree.
 */
const READ_ONLY_WHEN: Partial<Record<ToolName, (args: Record<string, unknown>) => boolean>> = {
  // A dry run reports the rows it would touch and changes nothing.
  run_data_migration: (a) => TOOL_TO_ACTION.run_data_migration(a).params.dryRun === true,
  // Readiness changes nothing unless fixing is asked for, and then it can
  // install RLS policies, generate the JWT secret and switch functions off.
  // A re-run of its checks is still a read: what it writes is rolled back and
  // its test user removed, and it leaves no change for the turn to verify. A
  // read-only key cannot ask for one (app/api/mcp/tool/route.ts).
  get_readiness: (a) => TOOL_TO_ACTION.get_readiness(a).params.autoFix !== true,
}

/** Whether one call changes nothing: by its tool's rule above, else by READ_ONLY_TOOLS. */
export function isReadOnlyCall(name: string, args: Record<string, unknown>): boolean {
  const rule = READ_ONLY_WHEN[name as ToolName]
  return rule ? rule(args) : isReadOnlyTool(name)
}

export interface ToolDispatchContext {
  projectId: string
  /** Owner of the project — required for autonomy + audit-log writes. */
  userId?: string
  /** The MCP key or OAuth connection making the call: the MCP tool route's, and the brain loop's on backend_chat. */
  apiKeyId?: string
  /**
   * Whose tool names this call's answer may send its reader to. 'brain' only
   * for Backenly's own model (the brain loop, lib/ai/brain/agent.ts), whose
   * tools are the ones in this file. Anyone else (a coding agent's typed call,
   * apply_migration, a call a person approved and the agent reads back) has
   * only the public MCP surface (lib/mcp/catalog.ts) and is told its calls:
   * production QA (2026-12-02) found set_rls telling agents to "create it first
   * with create_table", a tool no agent is offered.
   */
  vocabulary?: 'brain'
  /** Whether that caller is read-only, as the MCP guard decided it. */
  keyReadOnly?: boolean
  sessionToken?: string
  /** The user's most recent message — needed for answer_question. */
  userMessage?: string
  /**
   * The conversation before this turn: the turns the classifier is given.
   * answer_question sends the last of them with the question, so a follow-up
   * ("why the first one?") reaches the model with what it follows.
   */
  recentHistory?: ConversationTurn[]
  /** Pre-formatted project understanding block (from memory.formatUnderstanding). */
  understandingBlock?: string
  /**
   * True only on the replay of a call a person approved (runApprovedCall in
   * lib/mcp/approvals.ts); no message sets it. Forwarded to the executor as
   * `params.confirmed=true` so its own gate does not stop the approved call.
   */
  destructiveConfirmed?: boolean
  /**
   * True for the direct /api/mcp/tool surface, where an owner-held MCP key is
   * operating the backend programmatically and destructive tools are already
   * refused upstream (isDestructiveTool → 403). Forwards `confirmed:true` for the
   * remaining NON-destructive medium-risk build actions (set_env_var,
   * connect_frontend, …) so they execute instead of dead-ending on an opaque
   * APPROVAL_REQUIRED with no path forward. Does NOT apply to backend_chat, which
   * keeps parking destructive ops in the human Review Queue.
   */
  mcpOwnerConfirmed?: boolean
  /**
   * True when a coding agent is the caller: the MCP tool route, apply_migration
   * on main, and brain runs on the MCP surface (backend_chat). The
   * protected-production gate keys on it (lib/branches/protection.ts). A merge
   * replay and any call a human approved run without it.
   */
  agentSurface?: boolean
  /**
   * True only for the steps of a project's first build, once a person has let
   * it go to production without a merge (lib/branches/first-build.ts). It
   * answers the branch requirement below and nothing else: every other gate
   * still reads `agentSurface`.
   */
  firstBuild?: boolean
  /**
   * Whether a failed executor action may be replaced by one a model picks from
   * the error (minimal-executor's replanning). Off unless a caller opts in: a
   * typed call is a declared action, so a failure is reported to the caller,
   * never swapped for a different action it did not ask for. The MCP tool
   * route and approved calls used to inherit replanning, so a failed typed
   * call could run a model-chosen action and spend uncharged model budget.
   * No dispatcher caller opts in: the brain's loop reports a failure to its
   * agent the same way.
   */
  allowReplan?: boolean
  /**
   * In-turn ledger of tables this turn has CREATED. Used to block the LLM
   * from calling fix_backend(target='table', tableName=X) immediately after
   * create_table(X) succeeded — that was the "Repairing table" loop where
   * the model misread a 42501 RLS test failure as a real schema break and
   * tried to "repair" tables it had just built.
   */
  createdThisTurn?: Set<string>
  /**
   * backend_chat's turn on a project whose production is protected: its schema
   * calls are built on this preview branch instead of being refused, and a step
   * on a table only the branch has is saved for after the merge
   * (lib/branches/build-branch.ts). The MCP tool route sets none, so an agent's
   * own typed call there is still refused with the branch to use.
   */
  buildBranch?: BuildBranch
  onToolEvent?: (e: {
    phase: 'start' | 'done' | 'fail'
    tool: ToolName
    title: string
    detail?: string
  }) => void
}

export interface ToolResult {
  ok: boolean
  summary: string
  data?: unknown
  /** Stops the loop when true (finish, ask_user, propose_plan). */
  terminal?: boolean
  /** When set, the brain signals needsUser at termination. */
  needsUser?: boolean
  /**
   * Machine-readable failure code for MCP agents to branch on (agent-native
   * ergonomics — an agent shouldn't have to regex the summary). Stable slugs,
   * e.g. WRITE_ACCESS_NOT_ARMED. Only meaningful when ok=false.
   */
  code?: string
}

/**
 * Tools an agent calls over MCP that the brain's own model is not offered.
 * deploy_function_code stores source its caller already wrote; the brain writes
 * code through generate_function, which repairs what it writes, and two doors
 * to one behaviour is what the catalog was cut down to avoid.
 *
 * rotate_api_key is withheld from the model for the reason the connect domain
 * already refuses to route it (lib/mcp/domains.ts): its result IS a new
 * credential, and the chat door parks destructive calls for approval, whose
 * stored outcome every project member can read. A rotation the model requested
 * therefore either leaked the new key into the approval row or, with the
 * stored summary now withheld, rotated into a key nobody was ever shown.
 * Humans rotate from the dashboard, where the key is handed over once.
 */
export const AGENT_ONLY_TOOLS = new Set<string>(['deploy_function_code', 'rotate_api_key'])

// ── Tool schema ───────────────────────────────────────────────────────────────

/**
 * One tool of the catalog: its name, what it is for, and a JSON Schema for its
 * arguments. The MCP surface reads this catalog too, so it keeps one
 * provider-neutral shape; lib/ai/brain/model.ts translates it for the brain's
 * own model.
 */
export interface BrainToolSchema {
  type: 'function'
  function: {
    name: string
    description?: string
    parameters: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
  }
}

export const BRAIN_TOOLS: BrainToolSchema[] = [
  fn('read_backend_state',
    'Read the live backend state: tables, REST APIs, auth status, storage buckets, RLS policies, integrations. Call this FIRST to ground every decision in reality. Side-effect free.',
    {}),
  fn('get_instructions',
    'Read this FIRST when you connect. Returns the recommended workflow for operating this Backenly backend as an agent: the order to call tools in, how RLS + the X-User-Token contract work, how to seed/read data, how destructive operations are gated behind human approval, and the runtime API shape for the app you build. Grounds you so you stop guessing. Side-effect free.',
    {}),
  fn('get_backend_metadata',
    'Structured, one-call map of the ENTIRE backend: every table with its exact record count, column count, whether RLS is enabled, and policy count; every foreign-key relationship (from → to); plus auth, storage, realtime, and function state. Call this FIRST on any non-trivial task so you can reason about schemas and relationships without guessing. Record counts let you spot one-to-many joins (avoid COUNT(*) row multiplication). Side-effect free.',
    {}),
  fn('get_project_overview',
    'Alias of get_backend_metadata — a complete structured overview of the project backend (tables + counts + relationships + auth/storage/realtime/functions). Use to confirm the connection and ground your plan. Side-effect free.',
    {}),
  fn('get_table_schema',
    'ONE table from the live catalog: columns (type, nullable, default, key, max length), primary and foreign keys (with ON DELETE), indexes, CHECK constraints with their ACTUAL allowed values, triggers, RLS / FORCE RLS, the policies (command, ROLES, permissive or restrictive, USING and WITH CHECK) and the exact row count. A `USING (true)` policy granted only to an internal role is not open access: read `roles` before calling a table exposed. To edit a policy with set_rls, send back its `editableUsing` / `editableCheck`, never the raw `using` / `withCheck`, which are refused. Call it before writing a query, insert or migration against a table, and ALWAYS before changing one command of a policy. Side-effect free.',
    {
      tableName: { type: 'string', description: 'The table to describe (snake_case).' },
      branchId: { type: 'string', description: 'A preview branch id (branch action "list"): describe the table on that branch instead of production.' },
    },
    ['tableName']),
  fn('create_table',
    'Create a new database table with columns. Columns: {name, type (text|int|bigint|boolean|timestamp|uuid|jsonb|numeric, or an array of any of them such as text[]), nullable?, unique?, fkTo? (other table name), default?}. `id`, `createdAt` and `updatedAt` are provisioned automatically — do not declare them. CHECK constraints are not part of this contract: create the table, then add them with add_constraint (or send the whole thing as SQL to apply_migration, which does both). RLS is applied automatically from the schema and the chosen policy is reported in the result — read it, because a two-party table gets `participants` rather than owner-only access.',
    {
      tableName: { type: 'string' },
      columns: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            type: { type: 'string' },
            nullable: { type: 'boolean' },
            unique: { type: 'boolean' },
            fkTo: { type: 'string' },
          },
          required: ['name', 'type'],
        },
      },
      asWritten: {
        type: 'boolean',
        description:
          'true: create exactly these columns with exactly the flags given, inferring nothing from their names ' +
          '(no UNIQUE on email, no CHECK on status, no foreign key on *_id). apply_migration sets it for CREATE TABLE.',
      },
    },
    ['tableName', 'columns']),
  fn('add_column',
    'Add a column to an existing table.',
    {
      tableName: { type: 'string' },
      column: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          type: { type: 'string' },
          nullable: { type: 'boolean' },
          default: { type: 'string' },
        },
        required: ['name', 'type'],
      },
      asWritten: {
        type: 'boolean',
        description:
          'true: add exactly this column with exactly the flags given, inferring nothing from its name ' +
          '(no UNIQUE on email, no foreign key on *_id). apply_migration sets it for ADD COLUMN.',
      },
      ifNotExists: {
        type: 'boolean',
        description:
          'true: when the table already has a column of this name, leave it, its type and its constraints as they ' +
          'are and say nothing changed. apply_migration sets it for ADD COLUMN IF NOT EXISTS.',
      },
    },
    ['tableName', 'column']),
  fn('create_index',
    'Create an index on one or more columns for query performance, or a UNIQUE index to enforce ' +
    'uniqueness across a combination of columns (which is how PostgreSQL implements a composite ' +
    'UNIQUE constraint). Every field below is honoured exactly as given — a multi-column `columns` ' +
    'array creates one composite index, not several single-column ones, and `unique: true` is ' +
    'never downgraded.',
    {
      tableName: { type: 'string' },
      columns: {
        type: 'array',
        items: { type: 'string' },
        description: 'Ordered column list. Several columns create ONE composite index over that exact tuple.',
      },
      unique: {
        type: 'boolean',
        description:
          'Enforce uniqueness over the whole column tuple. On a table with soft delete (`deleted_at`) it counts ' +
          'live rows only (the index is scoped WHERE deleted_at IS NULL) unless `where` or `asWritten` says otherwise.',
      },
      indexName: { type: 'string', description: 'Optional explicit index name. Omit and one is derived from the table and columns.' },
      method: {
        type: 'string',
        enum: ['btree', 'gin', 'gist', 'hash', 'brin'],
        description: 'Index method. Defaults to btree; use gin for array or jsonb containment queries.',
      },
      operatorClasses: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description:
          'Optional operator class per column, e.g. { "name": "gin_trgm_ops" } with method gin for fast ILIKE and ' +
          'similarity search (needs the pg_trgm extension), or { "data": "jsonb_path_ops" }.',
      },
      where: {
        type: 'string',
        description:
          'Optional predicate for a PARTIAL index: only rows matching it are indexed. "true" indexes every row, ' +
          'soft-deleted ones included; an upsert (ON CONFLICT, or on_conflict on the REST API) can only target a ' +
          'unique index like that.',
      },
      asWritten: {
        type: 'boolean',
        description:
          'true: create the index exactly as given, so a unique one covers every row, soft-deleted ones included, ' +
          'with no WHERE added. apply_migration sets it for CREATE INDEX.',
      },
    },
    ['tableName', 'columns']),
  fn('generate_api',
    'Generate (or regenerate) the REST CRUD API for an existing table.',
    { tableName: { type: 'string' } },
    ['tableName']),
  fn('enable_auth',
    'Enable end-user authentication (JWT, email + password) for this project.',
    {}),
  fn('add_oauth_provider',
    'Add an OAuth sign-in provider (Google, GitHub, etc.) for the project\'s end-users. ' +
    'Requires the project owner\'s OAuth Client ID and Client Secret for that provider. ' +
    'If you do NOT have them, call this tool with only `provider` — it stops the turn and asks the user to paste their credentials. ' +
    'Once the user provides them, call again with `clientId` + `clientSecret` and it configures the provider.',
    {
      provider: { type: 'string', enum: [...SERVED_OAUTH_PROVIDERS] },
      clientId: { type: 'string', description: 'OAuth Client ID from the provider\'s developer console.' },
      clientSecret: { type: 'string', description: 'OAuth Client Secret from the provider\'s developer console.' },
    },
    ['provider']),
  fn('disable_oauth_provider',
    'DESTRUCTIVE. Turn off an OAuth sign-in provider — end-users using it lose the ability to sign in. The stored Client ID and Secret are kept so re-enabling later is a one-step toggle without re-pasting credentials. Requires confirmation.',
    { provider: { type: 'string', enum: [...SERVED_OAUTH_PROVIDERS] } },
    ['provider']),
  fn('create_bucket',
    'Create a storage bucket for file uploads. Only the app\'s server (a service-role key) can upload into it unless ' +
    'uploads is signed_in: pass that for files the app\'s users upload, such as profile photos or attachments. ' +
    'When only some users upload from the app, such as admins adding product photos, pass listed:<table>.<column> ' +
    'naming the table that lists them, such as listed:admins.user_id.',
    {
      bucketName: { type: 'string' },
      isPublic: { type: 'boolean' },
      uploads: {
        type: 'string',
        description:
          'Who may upload. signed_in: any signed-in user of the app (each changes only their own files). ' +
          'listed:<table>.<column>: only signed-in users with a row in that table of this project, their id in that ' +
          'column, such as listed:admins.user_id; the table and column must exist. ' +
          'server_only: only your server, with a service-role key. Default server_only.',
      },
      allowedTypes: { type: 'array', items: { type: 'string' }, description: 'MIME types it takes; image/* for a family, [] for any. Default: jpg, png, gif, webp, pdf, txt, csv.' },
      maxFileSizeMb: { type: 'number', description: 'Largest file in MB, up to 2048. Default 10.' },
    },
    ['bucketName']),
  fn('add_rls',
    'Add a row-level-security policy to a table. Templates:\n' +
    '  • auto — RECOMMENDED DEFAULT. Reads the table\'s columns and foreign keys and installs the policy the schema implies: one owner column → owner_read_write, TWO OR MORE user columns → participants, ownership through a parent (order_items → orders → users) → owned_via_parent, reference data → public_read, rows that grant access (user_roles, team_members, admins, invitations) → owner_read_only. Refuses with an explanation rather than guessing when ownership is genuinely ambiguous.\n' +
    '  • owner_read_write — each user can read/write only rows they own (table has ONE user column)\n' +
    '  • owner_read_only — each user reads the rows they own; only service-role keys write. For rows that GRANT access (roles, memberships, permissions, invitations): with owner_read_write a user could insert the row that makes them an admin or a member of someone else\'s team. Your server writes these (an invite accepted, a role assigned).\n' +
    '  • participants — the row belongs to SEVERAL users and each of them can read and modify it. Use for every two-party table: connections(requester_id, addressee_id), conversations(user_a, user_b), messages(sender_id, recipient_id), follows, matches. owner_read_write is WRONG on these — it grants access to one side and locks the other out of their own row. Pass `partyColumns` to be explicit, or omit it and the foreign keys are read.\n' +
    '  • owned_via_parent — the row belongs to whoever owns its PARENT row. Use for tables with no user column of their own but a foreign key to a user-owned table: line items, shipping addresses, saved cards, messages in a conversation. Works when the parent is itself two-party, so a message is visible to both participants. Without this such tables are readable by any API key.\n' +
    '  • public_read — anyone can read, only the owner can write (blogs, marketplaces)\n' +
    '  • org_members — multi-tenant B2B: users can access rows where organization_id matches an org they belong to. REQUIRES the table to have an organization_id column AND the project to have enable_teams already run.\n' +
    '  • admin_only — only service-role API keys (server-side jobs) can access\n' +
    '  • all_access — every authenticated user can read/write everything (rare; use with care)\n' +
    '  • custom — THE ESCAPE HATCH. Your own predicate when no template fits. Write it over this table\'s columns with backenly_jwt_claim(\'sub\') as the calling end-user\'s id. Subqueries are refused — if the rule has to read another table, use owned_via_parent, which builds that lookup for you.\n' +
    '\n' +
    'CUSTOM: SELECT / INSERT / UPDATE / DELETE ARE INDEPENDENT RULES.\n' +
    '  • `commands` gives each command its own rule and is the form to reach for: ' +
    '{ policy: "custom", commands: { select: "is_public OR owner_id::text = backenly_jwt_claim(\'sub\')", ' +
    'insert: "owner_id::text = backenly_jwt_claim(\'sub\')", update: "owner_id::text = backenly_jwt_claim(\'sub\')", ' +
    'delete: "owner_id::text = backenly_jwt_claim(\'sub\')" } }. Per command you may pass a string, or ' +
    '{ using, check } — `using` is which rows the command may TARGET, `check` is which rows it may WRITE.\n' +
    '  • NAMING ONLY SOME COMMANDS SCOPES THE EDIT: { commands: { update: "…", delete: "…" } } replaces the ' +
    'UPDATE and DELETE policies and LEAVES SELECT AND INSERT EXACTLY AS THEY ARE. This is how you change one ' +
    'command without disturbing the rest — no need to restate rules you are happy with.\n' +
    '  • `using` alone means "one rule for all four commands", and is refused when that rule can be satisfied ' +
    'without the caller proving who they are (e.g. "is_public OR owner = me"): copying such a rule onto DELETE ' +
    'would let any signed-in caller delete rows they do not own. Pass `withCheck` for the write rule, or use ' +
    '`commands`. An owner-only rule ("owner_id::text = backenly_jwt_claim(\'sub\')") broadcasts freely.\n' +
    '  • `withCheck` governs INSERT/UPDATE/DELETE — including which rows UPDATE and DELETE may TARGET, not just ' +
    'what they may write. USING alone would let a caller aim at somebody else\'s row and rewrite the owner column ' +
    'to themselves.\n' +
    'The result reports the LIVE per-command policy set read back from PostgreSQL, including which commands were ' +
    'left unchanged and any command that ended up open. This tool NEVER substitutes a different policy for the one ' +
    'you asked for: an unrecognised template is refused with the list of real ones, and applying `participants` ' +
    'where you asked for `owner_read_write` is reported in the result.',
    {
      tableName: { type: 'string' },
      policy: {
        type: 'string',
        enum: [
          'auto', 'owner_read_write', 'owner_read_only', 'participants', 'owned_via_parent', 'public_read',
          'org_members', 'admin_only', 'all_access', 'admin_read_all', 'role_based',
          'moderator_access', 'custom',
        ],
      },
      partyColumns: {
        type: 'array',
        items: { type: 'string' },
        description: 'For `participants`: the columns naming each user party to a row, e.g. ["requester_id","addressee_id"].',
      },
      via: {
        type: 'string',
        description:
          'For `owned_via_parent`: the foreign-key column whose parent row decides access, e.g. "order_id". ' +
          'Omit and it is inferred, which is refused when the row could belong to more than one parent ' +
          '(order_items points at both orders and sellers).',
      },
      using: {
        type: 'string',
        description:
          'For `custom`: ONE predicate for all four commands. Use backenly_jwt_claim(\'sub\') for the caller\'s ' +
          'user id. Refused when the predicate does not reference the caller (use `commands` or `withCheck` ' +
          'to say what the write rule is).',
      },
      withCheck: {
        type: 'string',
        description:
          'For `custom`: the write rule. Governs INSERT, and which rows UPDATE and DELETE may target as well ' +
          'as write. Defaults to `using`.',
      },
      commands: {
        type: 'object',
        description:
          'For `custom`: a rule PER COMMAND. Naming only some commands scopes the edit to those — the ' +
          'policies for the others are left exactly as they are. Each value is a predicate string, or ' +
          '{ using, check }.',
        properties: {
          select: { type: 'string', description: 'Which rows may be read.' },
          insert: { type: 'string', description: 'Which rows may be created.' },
          update: { type: 'string', description: 'Which rows may be modified (targeted and written).' },
          delete: { type: 'string', description: 'Which rows may be deleted.' },
        },
      },
    },
    ['tableName']),
  fn('set_rls',
    'Write row-level security as EXACT SQL, one rule per command: your predicates are installed verbatim ' +
    'and read back from pg_policies before this reports success. No model is involved. USE THIS, not ' +
    'backend_chat, whenever you can write the predicate; `add_rls` only for the named templates ' +
    '(owner_read_write, participants, …).\n' +
    'THE FOUR COMMANDS ARE INDEPENDENT: name only those to change, and the rest stay byte-identical. ' +
    'Naming a subset while a FOR ALL policy exists is refused rather than silently widened.\n' +
    'PREDICATE GRAMMAR: this table\'s columns, `backenly_jwt_claim(\'sub\')` for the end-user\'s id, ' +
    'comparisons, AND/OR/NOT, IN, BETWEEN, IS NULL, casts and pure functions; a PARENT row through ' +
    '`EXISTS (SELECT 1 FROM parent p WHERE p.id = this_table.parent_id AND …)`, checked against the live ' +
    'schema; its WHERE may hold another EXISTS of the same form, three deep, which may read the rows of ' +
    'the ones around it. Nothing else may read another table.\n' +
    'USING = rows the command may TARGET (select/update/delete); CHECK = rows it may PRODUCE (insert/update). ' +
    'Without `check`, an insert or update may produce anything the caller may target: state it whenever ' +
    'writing is narrower than reading.\n' +
    'With `branchId` the rules are installed on that preview branch only and staged for its merge, which ' +
    'replays them on production after the branch\'s schema once a person approves it. On a project whose ' +
    'production is protected, set_rls without a branchId never changes production directly: backend_chat ' +
    'stages it on its turn\'s preview branch, and a coding agent\'s own call waits for a person.',
    {
      tableName: { type: 'string', description: 'The table whose row-level security rules to set.' },
      select: {
        type: 'object',
        description: 'SELECT rule. { using: "<predicate>" } — which rows are readable.',
        properties: { using: { type: 'string' } },
      },
      insert: {
        type: 'object',
        description: 'INSERT rule. { check: "<predicate>" } — which rows may be created.',
        properties: { check: { type: 'string' } },
      },
      update: {
        type: 'object',
        description:
          'UPDATE rule. { using: "<which rows may be edited>", check: "<what they may become>" }. ' +
          'Give BOTH when they differ — `using` alone lets a caller target a row and rewrite its owner ' +
          'column to themselves.',
        properties: { using: { type: 'string' }, check: { type: 'string' } },
      },
      delete: {
        type: 'object',
        description: 'DELETE rule. { using: "<predicate>" } — which rows may be removed.',
        properties: { using: { type: 'string' } },
      },
      role: {
        type: 'string',
        description:
          'Who the rule is written for, recorded with it: `authenticated` (default) or `anon`. With `anon` only ' +
          '`select` is accepted: a signed-out caller never writes, so use a function for that.',
      },
      branchId: {
        type: 'string',
        description:
          'A preview branch id: install the rules on that branch only and stage them for its merge. Production ' +
          'is unchanged until a person approves the merge.',
      },
    },
    ['tableName']),
  fn('create_trigger',
    'Create an event trigger on a table (insert|update|delete) — webhook or NOTIFY. ' +
    'kind "webhook" REQUIRES webhookUrl (the endpoint to call); without it the trigger is refused, never created dead.',
    {
      tableName: { type: 'string' },
      on: { type: 'string', enum: ['insert', 'update', 'delete'] },
      kind: { type: 'string', enum: ['webhook', 'notify'] },
      webhookUrl: { type: 'string', description: 'For kind "webhook" only — the https:// endpoint the trigger calls. Required for webhooks.' },
    },
    ['tableName', 'on', 'kind']),
  fn('sync_column',
    'Keep a column on a PARENT table in step with its CHILD rows, maintained by the database itself. ' +
    'Use this for every denormalised value that must not drift: conversations.last_message_at, ' +
    'posts.comment_count, orders.total, users.last_seen_at.\n' +
    'This is the LIGHTWEIGHT option and should be your default for a derived value. Reach for ' +
    'generate_function { trigger: "on_insert" } only when the reaction needs real code (calling Stripe, ' +
    'sending an email) — a whole serverless function for a one-line aggregate costs an invocation on every ' +
    'write and can fail independently of the write it follows.\n' +
    'Never tell the user to maintain such a column from their client: that is two round trips, and the ' +
    'value drifts permanently the first time the second one fails.\n' +
    'compute:\n' +
    '  • latest — the newest value of sourceColumn among the child rows (last_message_at from messages.created_at)\n' +
    '  • count  — how many child rows exist (comment_count). Takes NO sourceColumn.\n' +
    '  • sum / max / min — aggregate sourceColumn across the child rows (order total from line_items.price)\n' +
    'The value is recomputed (not incremented) on every insert, update and delete, so it stays correct even ' +
    'when a child row moves between parents. Existing rows are back-filled and the count is reported. ' +
    'The target column must already exist and, except for `count`, must be nullable.',
    {
      sourceTable:  { type: 'string', description: 'The CHILD table whose writes drive the value, e.g. "messages".' },
      targetTable:  { type: 'string', description: 'The PARENT table holding the derived column, e.g. "conversations".' },
      targetColumn: { type: 'string', description: 'The derived column on the parent, e.g. "last_message_at".' },
      via:          { type: 'string', description: 'Foreign-key column on the child pointing at the parent id, e.g. "conversation_id".' },
      compute:      { type: 'string', enum: ['latest', 'count', 'sum', 'max', 'min'] },
      sourceColumn: { type: 'string', description: 'Child column to aggregate. Required for latest/sum/max/min; omit for count.' },
    },
    ['sourceTable', 'targetTable', 'targetColumn', 'via', 'compute']),
  fn('list_synced_columns',
    'List every derived column the database is currently keeping in sync (see sync_column).',
    {},
    []),
  fn('remove_sync_column',
    'Stop maintaining a derived column. The column and its current values stay; they simply stop updating.',
    {
      sourceTable:  { type: 'string' },
      targetTable:  { type: 'string' },
      targetColumn: { type: 'string' },
    },
    ['sourceTable', 'targetTable', 'targetColumn']),
  fn('enable_realtime',
    'Enable realtime change events for a table.',
    { tableName: { type: 'string' } },
    ['tableName']),
  fn('generate_function',
    'Create a backend function. Backenly functions are EVENT-DRIVEN or HTTP — pick the `trigger` that matches what the user described:\n' +
    '  • on_signup — runs automatically every time an end-user signs up (welcome emails, default rows, tier assignment, analytics identify).\n' +
    '  • on_insert / on_update / on_delete — runs automatically every time a row is inserted / updated / deleted in `table` ' +
    '(denormalised counters, audit rows, notifications — "when an order is created…", "when a post is published…"). REQUIRES `table`. ' +
    'Row events are captured inside PostgreSQL, so every writer fires them — REST, SDK, MCP, SQL in another function — within about a minute of the write. Auth-managed tables (users) are not captured; use on_signup.\n' +
    '  • http — a callable REST endpoint at /api/v1/{projectId}/fn/{name} that a frontend or another service hits directly ' +
    '("an endpoint to export orders as CSV", "a /checkout/session endpoint").\n' +
    '  • manual — only runs when fired from the Functions dashboard (occasional maintenance / recompute tasks).\n' +
    'Whenever the user describes something that should happen AUTOMATICALLY in response to an event, use on_signup / on_insert / ' +
    'on_update / on_delete — NOT http. An http function never auto-fires. For recurring time-based jobs use create_cron_job instead.',
    {
      name: { type: 'string', description: 'Short snake_case or kebab-case function name, e.g. "send_welcome_email".' },
      description: { type: 'string', description: 'Precise plain-English spec of what the function does — name the tables it reads/writes and any integrations (Stripe, email, etc.) it calls.' },
      trigger: {
        type: 'string',
        enum: ['on_signup', 'on_insert', 'on_update', 'on_delete', 'http', 'manual'],
        description: 'What fires the function. Use an event type for automatic behaviour; http for a directly-callable endpoint.',
      },
      table: { type: 'string', description: 'Required for on_insert / on_update / on_delete — the table whose row events fire the function.' },
      method: {
        type: 'string',
        enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
        description: 'For trigger=http only — the HTTP verb of the endpoint. Defaults to POST.',
      },
    },
    ['name', 'description', 'trigger']),
  fn('enable_vector_search',
    'Enable semantic / similarity search (pgvector + the configured embedding model) on a table. Adds an embedding column, builds a cosine-similarity index and registers the /vector-search endpoint, which embeds the query text. Rows are searched only once their embedding column is filled, which Backenly does not do when a row is written: the app writes it. Refused where no embedding model is configured. Use this whenever the user wants RAG, similarity recommendations, semantic search, "find similar X", or any AI-app feature that needs embeddings. sourceColumns are the human-readable text columns the embedding is built from (defaults to title/name/body/description/content/text if omitted).',
    {
      tableName: { type: 'string' },
      sourceColumns: { type: 'array', items: { type: 'string' } },
    },
    ['tableName']),
  fn('create_cron_job',
    'Schedule a recurring background job. Describe WHAT the job should do in plain English, and WHEN it should run (e.g. "every day at 9am", "every 15 minutes", or a standard 5-field cron like "0 * * * *"). The platform generates the function code and wires it to the schedule.',
    {
      description: { type: 'string', description: 'Natural-language description of what the job does, e.g. "send each subscriber a daily summary email of their unread notifications".' },
      schedule: { type: 'string', description: 'When to run: "daily at 9am" / "every 15 minutes" / "0 9 * * *". Both natural language and 5-field cron accepted.' },
    },
    ['description', 'schedule']),
  fn('set_rate_limit',
    'Set a per-API rate limit (requests per minute) for a specific table\'s endpoints. Use to protect expensive endpoints or hostile-traffic surfaces. The limit is enforced per-API-key (or per-user / per-IP for unauthenticated endpoints).',
    {
      tableName: { type: 'string' },
      requestsPerMinute: { type: 'integer', minimum: 1, maximum: 10000 },
    },
    ['tableName', 'requestsPerMinute']),
  fn('generate_aggregate_api',
    'Generate a dashboard-style aggregate / stats endpoint named "/stats/{name}". Returns totals, counts, and recent rows summarised across the project (e.g. "summary" → totals for products, orders, revenue, pending orders, low stock, recent orders). Use this for dashboards, KPIs, and at-a-glance reporting.',
    {
      name: { type: 'string', description: 'Short slug for the endpoint, e.g. "summary" or "metrics". Final path is /api/v1/{projectId}/stats/{name}.' },
    },
    ['name']),
  fn('run_data_migration',
    'Transform EXISTING data safely — the schema-evolution tool for "change the data, not just the columns". A checkpoint copy of each affected table is taken automatically and the whole migration is one atomic transaction. Operations (combine up to 20):\n' +
    '  • backfill — fill NULLs (or all rows) of a column with a constant or another column\'s value: {op:"backfill", table, column, value?|fromColumn?, onlyNull?}\n' +
    '  • split_column — split "First Last" style text into new columns: {op:"split_column", table, source, separator, targets:["first_name","last_name"]} (source column is kept)\n' +
    '  • merge_columns — concatenate columns into one: {op:"merge_columns", table, sources:[…], target, separator}\n' +
    '  • cast_column — change a column\'s type converting live data: {op:"cast_column", table, column, toType:"integer|bigint|numeric|boolean|timestamptz|date|text|uuid|jsonb", onError:"fail"|"null"}\n' +
    '  • normalize_values — rewrite values via a mapping (unify "Active"/"ACTIVE"→"active"): {op:"normalize_values", table, column, mapping:{from:to}}\n' +
    'ALWAYS call with dryRun:true first and show the user the affected-row counts. A real run waits for a person: the call is queued, with its affected-row counts, for the project owner to approve in the dashboard, and the approved call runs exactly these operations. Nothing typed in chat approves it.',
    {
      operations: {
        type: 'array',
        description: 'The typed operations to apply, in order.',
        items: { type: 'object' },
      },
      dryRun: { type: 'boolean', description: 'true = report affected-row counts without changing anything. Always do this first.' },
    },
    ['operations']),
  fn('enable_teams',
    'Wire up first-class team / organization multi-tenancy. Creates organizations, organization_members, and organization_invitations tables with standard CRUD APIs, plus an /orgs/accept-invite endpoint. Use this whenever the user wants B2B SaaS, "users belong to a company / team / workspace", invitable seats, or anything multi-tenant where rows must be scoped to an org.',
    {
      branchId: { type: 'string', description: 'Build the teams tables and their rules on this preview branch instead of production; the branch\'s merge brings them.' },
    },
    []),
  fn('enable_push_notifications',
    'Connect OneSignal so the project can send mobile / web push notifications. Creates device_tokens + push_notifications tables and a register-device function. If the user has NOT pasted credentials yet (appId + restApiKey), call this with empty args — the tool returns a needsCredentials prompt that the brain should relay via ask_user.',
    {
      appId: { type: 'string', description: 'OneSignal App ID (UUID). Omit to start the credential-collection flow.' },
      restApiKey: { type: 'string', description: 'OneSignal REST API Key. Omit to start the credential-collection flow.' },
    },
    []),
  fn('send_push',
    'Send a push notification via OneSignal. Specify exactly ONE of: externalUserIds (your own user ids — your mobile app must have mapped these in OneSignal), playerIds (raw OneSignal player ids from device_tokens), or broadcast:true to notify everyone. data is optional structured payload delivered to the device.',
    {
      title: { type: 'string' },
      message: { type: 'string' },
      externalUserIds: { type: 'array', items: { type: 'string' } },
      playerIds: { type: 'array', items: { type: 'string' } },
      broadcast: { type: 'boolean' },
      data: { type: 'object' },
    },
    ['message']),
  fn('rotate_webhook_secret',
    'Rotate the HMAC signing secret for a webhook trigger. Returns the new secret in plaintext exactly once — relay it to the user so they can update their receiver. Use after suspected leakage, on a regular cadence, or when a trigger has none configured yet.',
    {
      triggerName: { type: 'string', description: 'The trigger\'s name. Either triggerName or triggerId is required.' },
      triggerId: { type: 'string', description: 'The trigger\'s id. Use when there are multiple triggers with overlapping names.' },
    },
    []),
  fn('list_webhook_deliveries',
    'Read-only view of recent TRIGGER webhook deliveries (a table trigger whose action calls a URL; the Webhooks page\'s endpoints use list_webhook_logs): each attempt, status (SUCCESS / FAILED / DEAD), HTTP code, last error, attempt count. Use when the user asks "is my webhook working?" / "show recent deliveries" / "why did the X integration miss events?". Optional status filter narrows to failures or dead-letter rows.',
    {
      status: { type: 'string', enum: ['SUCCESS', 'FAILED', 'DEAD'] },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
    []),
  fn('replay_webhook_delivery',
    'Resend a previously-failed (DEAD) webhook delivery, signed with the trigger\'s current secret. Use when the user says "retry that delivery" / "replay the failed webhook" / "send that event again". The id comes from list_webhook_deliveries.',
    { id: { type: 'string', description: 'Delivery log id from list_webhook_deliveries.' } },
    ['id']),
  // ── Outbound webhook endpoints: the project's Webhooks page ───────────────
  // Distinct from the three trigger tools above, which serve a table trigger
  // whose action is a webhook call. These manage the endpoints on the Webhooks
  // page (lib/webhooks), signed as X-Webhook-Signature.
  fn('list_webhooks',
    'List the project\'s outbound webhook endpoints (the Webhooks page): event, target URL, on/off, delivery count, and whether row-event capture is healthy. Never returns signing secrets.',
    {},
    []),
  fn('create_webhook',
    'Create an outbound webhook endpoint that receives signed POSTs when rows change or an end user signs up. Returns the signing secret ONCE in data.secret; it belongs in the receiver\'s environment, never in code.',
    {
      eventType: { type: 'string', enum: [...WEBHOOK_EVENT_TYPES], description: 'The event that fires it.' },
      targetUrl: { type: 'string', description: 'The https URL that receives the events.' },
      tables: { type: 'array', items: { type: 'string' }, description: 'Row events only: the tables it receives events for. Leave out for every table.' },
    },
    ['eventType', 'targetUrl']),
  fn('update_webhook',
    'Change an outbound webhook endpoint: its target URL, its event, the tables it receives row events for, or switch it on or off.',
    {
      webhookId: { type: 'string', description: 'From list_webhooks.' },
      targetUrl: { type: 'string', description: 'A new https URL.' },
      eventType: { type: 'string', enum: [...WEBHOOK_EVENT_TYPES], description: 'A new event.' },
      tables: { type: 'array', items: { type: 'string' }, description: 'Row events only: the tables it receives events for; [] for every table.' },
      active: { type: 'boolean', description: 'false stops deliveries without deleting the endpoint.' },
    },
    ['webhookId']),
  fn('delete_webhook',
    'Delete an outbound webhook endpoint and its delivery history. To stop deliveries reversibly, set active false with update_webhook instead.',
    { webhookId: { type: 'string', description: 'From list_webhooks.' } },
    ['webhookId']),
  fn('test_webhook',
    'Send one real, signed test delivery to an outbound webhook endpoint now and report what its receiver answered. Carries no project data.',
    { webhookId: { type: 'string', description: 'From list_webhooks.' } },
    ['webhookId']),
  fn('list_webhook_logs',
    'Delivery history of one outbound webhook endpoint, newest first: status, HTTP code, attempts, error and the receiver\'s response. The payload sent is not returned: it is the project\'s row data.',
    {
      webhookId: { type: 'string', description: 'From list_webhooks.' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    },
    ['webhookId']),
  fn('rotate_webhook_endpoint_secret',
    'Issue a new signing secret for an outbound webhook endpoint. Returns it ONCE in data.secret; the receiver rejects deliveries until it has the new one.',
    { webhookId: { type: 'string', description: 'From list_webhooks.' } },
    ['webhookId']),
  fn('replay_webhook_log',
    'Send a FAILED or DEAD_LETTER delivery of an outbound webhook endpoint again: its original payload, signed with the current secret, as one new logged attempt. Delivered, in-flight and paused-project deliveries are refused.',
    { deliveryId: { type: 'string', description: 'A delivery id from list_webhook_logs.' } },
    ['deliveryId']),
  // ── Functions: inspect, run, logs ─────────────────────────────────────────
  fn('get_ai_function',
    'One function in full: its code, trigger, HTTP endpoint, on/off state, run count and last error. Side-effect free.',
    {
      functionId: { type: 'string', description: 'From list_ai_functions. Either functionId or name.' },
      name: { type: 'string', description: 'The function\'s name, as requested or as deployed (lowercase kebab-case).' },
    },
    []),
  fn('invoke_ai_function',
    'Run a function once now, as the project owner\'s test run, and return what its handler answered, its return value and its log lines. A failure is reported, not auto-repaired: the code is left exactly as it was. Counts as one invocation against the plan. A function that is switched off is refused, not switched on.',
    {
      functionId: { type: 'string', description: 'From list_ai_functions. Either functionId or name.' },
      name: { type: 'string', description: 'The function\'s name.' },
      event: { type: 'object', description: 'The JSON the function receives as its body (and query for GET).' },
    },
    []),
  fn('list_ai_function_logs',
    'Recent function runs, newest first, from every trigger: success or failure, error, captured ctx.log lines, duration. Optionally for one function. Kept 30 days.',
    {
      functionId: { type: 'string', description: 'Only this function.' },
      name: { type: 'string', description: 'Only this function, by name.' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
    []),
  fn('deploy_function_code',
    'Deploy function source you wrote, exactly as written: no model reads or rewrites it. trigger "http" takes a route module ' +
    '(`import { db, verifyToken } from \'@backenly/functions\'`, `export async function POST(request) { … return Response.json(body) }`) served at /api/v1/{projectId}/fn/{name}. ' +
    'Every other trigger takes a sandbox body: statements using ctx.db, ctx.http, ctx.log, ctx.integrations.<provider>, ctx.env.KEY and ctx.auth.createSession(userId), ' +
    'receiving `event`, optionally returning a value. The code is checked by the runtime that will run it and refused with the reason if it cannot run; ' +
    'keys written into it are refused. Deploying a name that exists replaces its code (History keeps the code it replaced). ' +
    `Source is limited to 64 KB. Test it with invoke_ai_function and read runs with list_ai_function_logs. ` +
    'With `branchId` the code is checked the same way and staged on that preview branch, not deployed: functions do ' +
    'not run on a branch, and the branch\'s merge deploys it to production once a person approves it. On a project ' +
    'whose production is protected, a coding agent\'s deploy without a branchId waits for a person.',
    {
      name: { type: 'string', description: 'The function\'s name, as requested or as deployed (lowercase kebab-case).' },
      code: { type: 'string', description: 'The complete source: a route module for trigger "http", a sandbox body for every other trigger.' },
      trigger: {
        type: 'string',
        enum: ['on_signup', 'on_insert', 'on_update', 'on_delete', 'http', 'manual'],
        description: 'What fires the function. Use an event type for automatic behaviour; http for a directly-callable endpoint.',
      },
      table: { type: 'string', description: 'Required for on_insert / on_update / on_delete — the table whose row events fire the function.' },
      columns: {
        type: 'array',
        items: { type: 'string' },
        description:
          'on_update only: run only when an update changes one of these columns, e.g. ["status"]; other updates do not run it. Left out, every update does.',
      },
      method: {
        type: 'string',
        enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
        description: 'For trigger=http only — the HTTP verb of the endpoint. Defaults to the one the module exports.',
      },
      functionId: { type: 'string', description: 'To replace a specific existing function; its name must match.' },
      description: { type: 'string', description: 'What the function does, as the Functions page shows it. Left out, a replaced function keeps its own.' },
      branchId: {
        type: 'string',
        description:
          'A preview branch id: check the code and stage it for that branch\'s merge instead of deploying it. A row ' +
          'trigger\'s table may be one only the branch has.',
      },
    },
    ['name', 'code', 'trigger']),
  // ── Monitoring: request log ───────────────────────────────────────────────
  fn('list_request_logs',
    'The requests this project\'s runtime API served, newest first: method, path (no query string), status, latency, time. Filter to failures with minStatus 400, or to one route with pathPrefix. Production traffic only, unless branchId names a preview branch, which returns that branch\'s traffic instead.',
    {
      method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      minStatus: { type: 'integer', minimum: 100, maximum: 599, description: 'e.g. 400 for failures, 500 for server errors.' },
      pathPrefix: { type: 'string', description: 'e.g. "/orders" (a table over /api/v2), "/db/orders" (the deprecated /db) or "/fn/".' },
      sinceMinutes: { type: 'integer', minimum: 1, maximum: 43200 },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      branchId: { type: 'string', description: 'A preview branch id from branch(action:"list"): read the requests made with that branch\'s keys.' },
    },
    []),
  // ── Deploy: version history ───────────────────────────────────────────────
  fn('list_deploy_versions',
    'Every published version, newest first: id, version number, change summary, when it was published, and which one is serving. rollback_deploy asks to restore the backend to one of them (by version or id).',
    {},
    []),
  fn('list_schema_changes',
    'The change history: every governed change to the production backend, newest first, with its changeId and number, who made it (a coding agent, a person, Backenly autonomy; for a branch merge, the person who merged it, and in `merge` the branch and who wrote what it brought), what it did, and how its lifecycle ended: applied and verified; recovered automatically after it stopped part-way or failed verification, with the reason; restored by a person; waiting for a person to approve its recovery; or needing attention. Also whether restoring the state before it is available. Every apply_migration, typed schema tool, approved drop and branch merge is recorded here, with the checkpoint taken before it. Side-effect free.',
    { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many changes, newest first (default 15).' } },
    []),
  fn('revert_schema_change',
    'DESTRUCTIVE: waits for a person to approve. Ask for the backend to be restored to its state before one governed change. Backenly checks first: a restore that is impossible (a later change touched the same tables, its restore point expired) is answered at once; one that would set aside data written since the change says exactly what, and the person approves exactly that. The restore keeps everything it removes, runs in one transaction, and is verified against the restore point. You cannot run or approve it yourself. Take changeId from list_schema_changes or from the `change` an apply_migration response carries.',
    {
      changeId: { type: 'string', description: 'The change whose previous state to restore (its id, from list_schema_changes).' },
    },
    ['changeId']),
  // ── Integrations: capabilities and a key re-check ─────────────────────────
  fn('list_integration_capabilities',
    'What a function can call on each integration (the exact ctx.integrations.<id> method signatures), whether it is connected, and what its provider said about the key. For Stripe also the receiver URL and whether the signing secret is stored. Never returns a key.',
    { integrationId: { type: 'string', description: 'One provider, e.g. "stripe", "resend", "openai", "anthropic", "posthog". Omit for all.' } },
    []),
  fn('verify_integration_key',
    'Ask the provider again whether the stored key works, and record the answer: verified, rejected, unverifiable (the provider offers no check) or unreachable. A key revoked in the provider dashboard is only caught this way.',
    { integrationId: { type: 'string', description: 'e.g. "stripe".' } },
    ['integrationId']),
  // ── Connection identity ───────────────────────────────────────────────────
  fn('get_connection_identity',
    'Which project this connection is bound to (id, name, published, paused) and which key or OAuth connection is calling (name, prefix, read-only or not, preview-branch binding). Check it before changing anything when more than one project is in play.',
    {},
    []),
  // ── End-user auth email: sender and templates ─────────────────────────────
  fn('get_auth_email_settings',
    'How this project sends its end users\' verification, password-reset and magic-link emails: the SMTP sender in use (never its password), whether the last test send worked, and each template with the variables it may use.',
    {},
    []),
  fn('set_auth_smtp',
    'Save the SMTP server this project sends auth emails through. Omitting password on an edit keeps the stored one. Settings are unproven until test_auth_smtp succeeds.',
    {
      host: { type: 'string', description: 'e.g. "smtp.resend.com".' },
      port: { type: 'integer', minimum: 1, maximum: 65535, description: '587 for STARTTLS; 465 is normalised to 587.' },
      username: { type: 'string' },
      password: { type: 'string', description: 'Stored encrypted and never returned.' },
      fromAddress: { type: 'string', description: 'The sender address, verified with the provider.' },
      fromName: { type: 'string' },
      enabled: { type: 'boolean', description: 'false keeps the settings but stops using them.' },
    },
    ['host', 'port', 'username', 'fromAddress']),
  fn('test_auth_smtp',
    'Send one real test email to an address through the settings a send would use now, and record whether it worked.',
    { to: { type: 'string', description: 'An address where the test can be checked.' } },
    ['to']),
  fn('remove_auth_smtp',
    'Remove this project\'s SMTP settings. Auth emails then fall back to the deployment\'s sender if one exists, and otherwise stop.',
    {},
    []),
  fn('set_auth_email_template',
    'Replace the default verification, password_reset, magic_link or email_code email with the app\'s own subject and HTML. A link email must include {{ctaUrl}}; the email_code email must include {{code}} and may include {{ctaUrl}}. Each may use {{appName}}, {{email}} and {{expiry}}.',
    {
      kind: { type: 'string', enum: ['verification', 'password_reset', 'magic_link', 'email_code'] },
      subject: { type: 'string' },
      bodyHtml: { type: 'string' },
    },
    ['kind', 'subject', 'bodyHtml']),
  fn('reset_auth_email_template',
    'Go back to Backenly\'s default template for one auth email.',
    { kind: { type: 'string', enum: ['verification', 'password_reset', 'magic_link', 'email_code'] } },
    ['kind']),
  fn('set_auth_email_policy',
    'Set what this project\'s auth emails say and when they are required. Pass only the fields to change. ' +
    'Turning requireEmailVerification on needs a working sender first (set_auth_smtp, then test_auth_smtp): ' +
    'sign-in refuses an unverified address while it is on, so without a sender every new user would be stranded. ' +
    'Users who already exist are recorded as verified when it is turned on, so they are not locked out.',
    {
      appName: { type: 'string', description: 'The name auth emails are branded with; empty falls back to the project name.' },
      appUrl: { type: 'string', description: 'The app\'s base URL; password reset links land on it. Empty falls back to the published URL.' },
      requireEmailVerification: { type: 'boolean', description: 'Until the address is verified: a sign-up gets no session, and sign-in and token refresh are refused.' },
      magicLinksEnabled: { type: 'boolean', description: 'Offer passwordless sign-in by emailed link. Off until turned on, and turning it on needs appUrl: the link signs the user in by sending them to the app there.' },
      allowSignUps: { type: 'boolean', description: 'Whether anyone may create an account. Off, sign-up is refused and only the app\'s server creates accounts, with a service-role key on /auth/admin/users. On by default.' },
      // The range is in the words and checked by the save, not in the schema: an
      // MCP tool copies the schema, and every byte of it is in each tools/list.
      sessionLifetimeDays: {
        type: 'integer',
        description: 'Days a session lasts however often it is refreshed, 1 to 365; 0 takes the limit away. Applies to sessions started from then on. With none set a session has no limit, or 30 days on a project whose migrations manage its security.',
      },
      emailCodesEnabled: { type: 'boolean', description: 'Offer sign-in with a six-digit code emailed to the user and typed into the app (POST /auth/otp, then /auth/otp/verify). Off until turned on, and turning it on needs a working sender.' },
      emailCodeMinutes: { type: 'integer', description: 'Minutes an emailed code lasts, 5 to 15. Default 10.' },
    },
    []),
  fn('fix_backend',
    'Repair a broken subsystem. target: auth | api | table | deploy | realtime | storage | integration | workflow. Use when read_backend_state shows something is broken.',
    {
      target: {
        type: 'string',
        enum: ['auth', 'api', 'table', 'deploy', 'realtime', 'storage', 'integration', 'workflow'],
      },
      tableName: { type: 'string' },
    },
    ['target']),
  fn('apply_proposal',
    "Apply the project's active Proposal (recommendation list the agent emitted earlier). scope: executable_only | all. Use when the user says 'apply' / 'implement all those'.",
    { scope: { type: 'string', enum: ['executable_only', 'all'] } }),
  fn('list_findings',
    'List open / pending health findings (issues the platform detected) for this project — id, type, severity, target table/column, reason, and `sql` on advice Backenly leaves to the owner (run it with apply_migration). Use to map a problem (e.g. a pasted error screenshot or "fix this") to a concrete issue before resolve_finding. Side-effect free.',
    {}),
  fn('resolve_finding',
    'Resolve a detected health finding through the governed fix engine. Pass findingId (from list_findings or the diagnostic context). If you only know the kind of problem, pass findingType and/or tableName/columnName and the closest match is resolved. Safe/additive fixes (FK, RLS, index, API) apply immediately and are verified. Auth/destructive/irreversible fixes are not applied here: the result says the fix needs a person\'s approval in the Review Queue (Autonomy page). Relay that, and do not call again for the same finding: no message can approve it.',
    {
      findingId: { type: 'string', description: 'Exact finding id (preferred — from list_findings or the diagnostic context).' },
      findingType: { type: 'string', description: 'e.g. missing_fk, missing_rls, integration_smtp_unreachable — used to match a finding when no id is known.' },
      tableName: { type: 'string' },
      columnName: { type: 'string' },
    }),
  fn('get_pending_incidents',
    "The backend briefing: everything Backenly's autonomous operator detected, fixed, or queued while nobody was watching. Returns open findings with evidence, changes awaiting human approval in the Review Queue, fixes auto-applied in the last 24h, pending external schema drift, and the latest restore point. Call this FIRST when starting a session on an existing backend, or when the user asks \"what happened?\" / \"any issues?\". Side-effect free.",
    {}),
  fn('get_database_credentials',
    "Get a real PostgreSQL connection string (host, port, database, role, password) for this project's data — for psql, ORMs, BI tools, or running your own migrations. mode=READ_ONLY (default) provisions instantly and is SELECT-only. mode=READ_WRITE is returned only after the project owner enables write access in the dashboard (Connect → Postgres); DDL you run over it is observed by the drift watch and adopted into the governed contract — afterwards, reconcile it by sending `adopt_external_schema` to backend_chat (it is dispatchable but not on the advertised tool list, so ask for it by name). A project with a database of its own is reached through Backenly's connection pooler: data.connectionString is port 5432 (session pooling: migrations, psql, pg_dump) and data.transactionConnectionString port 6543 (transaction pooling: application traffic, serverless), both sslmode=verify-full; for Prisma put 6543 in url and 5432 in directUrl. The read-write login's password there is shown only when the login is made or rotated (data.passwordShown is 'once' and the strings carry [YOUR-PASSWORD]): ask the person for it, or ask them to rotate it. Where nothing outside Backenly can reach the project's database, the answer says why and what works instead. EVERY response carries `data.readWriteArmed` and `data.armReadWriteUrl`, so you can check whether write access exists WITHOUT requesting it, and hand the human a direct link when it does not. Treat the returned connection string as a secret: use it, do not print it into files or logs.",
    {
      mode: { type: 'string', enum: ['READ_ONLY', 'READ_WRITE'], description: 'Access level. Default READ_ONLY.' },
    }),
  fn('adopt_external_schema',
    "Adopt schema changes made over a direct database connection (psql / migration tool) into Backenly's governed contract: registers new tables (REST API + RLS), refreshes altered ones, prunes dropped ones, re-baselines the schema snapshot, re-syncs access grants. Bookkeeping only — never executes DDL. Call after running your own migrations via the READ_WRITE connection string so the platform and your schema agree.",
    {}),
  // ── Read tools (live state of every section) ──────────────────────────────
  fn('run_query',
    "Read-only SQL on this project's tables, THE way to read data: full SELECT with joins, GROUP BY, aggregates, window functions, CTEs, subqueries, and EXPLAIN (without ANALYZE). Write `SELECT * FROM posts`, not `workspace_x.posts`. It runs as a SELECT-only role in a READ ONLY transaction, so it cannot write or read another project's DATA (Postgres grants refuse it). The system catalogs (`pg_*`, `information_schema`) are shared by every project, so they are refused: use read_backend_state or get_table_schema. One statement per call; at most 1000 rows (default 200), and `truncated` says whether there are more. Password, token and API-key columns read '[redacted]'. SCHEMA changes: apply_migration; ROW changes: db_insert / db_update / db_delete.",
    {
      sql: { type: 'string', description: 'A single read-only SQL statement, e.g. "SELECT status, count(*) FROM orders GROUP BY status".' },
      limit: { type: 'number', description: 'Row cap. Default 200, max 1000.' },
    },
    ['sql']),
  fn('list_tables',
    'List every table in this project with its column count and row count. Use to answer "what tables do I have?" or before suggesting changes to existing tables.',
    {}),
  fn('list_apis',
    'List every REST endpoint generated for this project (method + path). Use to answer "what APIs do I have?" or to verify an endpoint exists before recommending it.',
    {}),
  fn('list_buckets',
    'List storage buckets in this project (name, public/private, file count).',
    {}),
  fn('list_files',
    'List files in a storage bucket. Use to answer "what files are in X?" before delete_file or generate_signed_url.',
    { bucketName: { type: 'string' }, prefix: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 } },
    ['bucketName']),
  fn('generate_signed_url',
    'Generate a short-lived signed URL for a private file in a bucket. Use when the user asks for a shareable download link.',
    {
      bucketName: { type: 'string' },
      path: { type: 'string', description: 'Path of the file within the bucket.' },
      expiresInSeconds: { type: 'integer', minimum: 30, maximum: 86400 },
    },
    ['bucketName', 'path']),
  fn('list_api_keys',
    'List platform API keys for this project (id, label, permissions, created at). Never returns secret material.',
    {}),
  fn('list_end_users',
    'List authenticated end-users of the project (id, email, created at, blocked flag). Use before block_end_user / reset_end_user_password to resolve identity.',
    { limit: { type: 'integer', minimum: 1, maximum: 200 } }),
  fn('list_permissions',
    'List every live row-level-security rule in this project: its table, command, roles and what it lets through, read from the database. Use to answer "what is locked down?" before recommending add_rls / remove_permission.',
    {}),
  fn('list_triggers',
    'List event triggers (insert/update/delete + webhook/notify). Use before create_trigger / delete_trigger / rotate_webhook_secret.',
    {}),
  fn('list_ai_functions',
    'List AI / serverless functions in this project (name, trigger type, active flag).',
    {}),
  fn('list_cron_jobs',
    'List scheduled background jobs (name, schedule, last run, next run).',
    {}),
  // ── Preview branches ────────────────────────────────────────────────────────
  // A branch is one CREATE SCHEMA plus per-table LIKE-clones, so it costs
  // essentially nothing on this architecture. These were reachable only from the
  // dashboard, which meant an agent doing schema work had no staging environment
  // and every migration landed on live customer data — reported as the single
  // riskiest gap in the surface. lib/branches/engine.ts is the implementation.
  fn('create_branch',
    'Create a preview branch: a copy of this project\'s schema in an isolated PostgreSQL schema, carrying ' +
    'its own row-security policies and its own sequences. Max 5 active branches. Names are like git branch names, e.g. feature/add-payments.\n' +
    'The branch starts EMPTY: production rows are not copied unless you ask for them, so a test cannot damage ' +
    'real data.\n' +
    'Returns the branch\'s PREVIEW ENDPOINT, ready to test: the base URL (the same as production), a client key ' +
    'bound to the branch (shown once), the X-Backenly-Environment value every data response will carry, an OpenAPI ' +
    'URL, and instructions to hand to a test. That key reads and writes the branch through the REST API (/api/v2, ' +
    'and /db for existing apps) and runs end-user auth on the branch (signup, signin, refresh-token, logout — branch users only). ' +
    'Functions, storage, realtime and the emailed auth flows REFUSE it rather than serve from production. ' +
    'connect_branch issues more keys.\n' +
    'Schema changes target the branch when apply_migration is called WITH its branchId; without one — and from ' +
    'create_table or any other build tool — they still apply to main.',
    {
      name: { type: 'string', description: 'Branch name, as a git branch is named: "feature/add-payments". 2 to 100 characters of letters, numbers, -, _, . and /; lowercased.' },
      includeData: {
        type: 'boolean',
        description:
          'Default false (schema only). True copies every production row into the branch — useful for reproducing a ' +
          'data-shaped bug, a liability otherwise.',
      },
    },
    ['name']),
  fn('connect_branch',
    'Issue another key for an active preview branch, with its preview endpoint: base URL (the same as production), ' +
    'the key (shown once), the X-Backenly-Environment value to assert, an OpenAPI URL and test instructions. A client ' +
    'key by default, safe in a browser and bound by row-level security; serviceRole:true issues a server-side key ' +
    'that bypasses RLS on the branch only. Either key reaches the data API and end-user sign-up, sign-in, refresh and ' +
    'logout on the branch, and is refused by every endpoint that is not branch-scoped.',
    {
      branchId: { type: 'string', description: 'The branch id from list_branches.' },
      serviceRole: { type: 'boolean', description: 'Default false. True issues a server-side key for the branch only.' },
    },
    ['branchId']),
  fn('list_branches',
    'List this project\'s preview branches with their status, schema name and creation time. Side-effect free.',
    {}),
  fn('diff_branch',
    'What a preview branch would bring to production: the migrations applied on it, in order (exactly what a merge replays), the tables and columns they changed, and any table main has changed since the branch was cut (a conflict blocks the merge). Side-effect free.',
    { branchId: { type: 'string', description: 'The branch id from list_branches.' } },
    ['branchId']),
  fn('merge_branch',
    'Merge a preview branch into PRODUCTION: its migrations are replayed onto main, in order, through the same governed path a direct apply_migration takes. Requires a human\'s approval, because it changes production. Refused while main has changed a table the migrations touch. On success the branch is closed and its schema dropped; its keys stop working. Call diff_branch first.',
    { branchId: { type: 'string', description: 'The branch id from list_branches.' } },
    ['branchId']),
  fn('discard_branch',
    'Drop a preview branch, its rows and its keys. Runs at once, with no approval and no undo; production is untouched.',
    { branchId: { type: 'string', description: 'The branch id from list_branches.' } },
    ['branchId']),
  fn('list_integration_keys',
    'List which third-party integrations have credentials configured (stripe, resend, openai, anthropic, …). Never returns the secret itself.',
    {}),
  fn('list_connected_apps',
    'List frontends connected to this backend (active + previously disconnected). The canonical Connect-Frontend surface. Use before connect_frontend / disconnect_frontend.',
    {}),
  fn('get_deploy_status',
    'Read current deployment state: last deploy time, status (BUILDING / LIVE / FAILED), commit, environment. Use before trigger_deploy / rollback_deploy.',
    {}),
  fn('get_metrics',
    'Read live performance metrics (request rate, p50/p95 latency, error rate, top endpoints) over a window. Use for "is the API healthy?" / "what is slow?".',
    {
      windowMinutes: { type: 'integer', minimum: 5, maximum: 1440, description: 'Lookback window in minutes. Default 1440 (the last 24 hours).' },
    }),
  fn('get_errors',
    'Read recent error log entries (5xx + uncaught exceptions) — endpoint, status, message, count, last seen.',
    { limit: { type: 'integer', minimum: 1, maximum: 100 } }),
  fn('get_usage',
    'Read the usage of this account this month, pooled across all of its projects: MAU, function runs, egress, database and file storage, each against what the plan includes and the most it may reach, the month-end projection, the estimated cost of usage past the plan, the spend limit, and any grace or restriction in force. Read-only: nothing can change the spend limit from here; only the account owner raises it. Use for "how close am I to my plan limit?" and "will this month cost extra?".',
    {}),
  fn('get_autonomy_status',
    'Read the autonomy dial + Trust Report for this project: current level (OFF/CONSERVATIVE/BALANCED/AGGRESSIVE), recent self-applied actions, pending approvals, and the autonomy circuit-breaker state. Use before set_autonomy_level.',
    { windowDays: { type: 'integer', minimum: 1, maximum: 90 } }),
  fn('get_maintenance_ladder',
    'Read the structural maintenance ladder awaiting a decision on this project: the diagnosis that produced it, every rung with its tier and whether it can be undone, and whether anybody has consented yet. A ladder rewrites schema, so consent belongs to a person and this tool is READ-ONLY: report what is waiting and why, then point the user at the Autonomy page to approve it. Consent binds to one exact planVersion, so a version read earlier may already be stale.',
    {}),
  fn('get_evolution_proposals',
    'Read Backenly\'s architecture evolution for this project, concisely: recent architecture changes in plain sentences (what changed, whether it worked and helped, whether it can be undone), how many changes wait for the owner\'s approval, recommendations not proposed to run, and tables deliberately left alone with the reason. Pass detail: true for a fresh analysis with every concern\'s evidence and the exact plans (optionally narrowed by `table`), or `decision` for one change\'s full history. READ-ONLY: approving, pausing, resuming or undoing a change belongs to a person on the Autonomy page; report what is waiting and why, and point the user there.',
    { detail: { type: 'boolean' }, table: { type: 'string' }, decision: { type: 'string' } }),
  fn('get_realtime_status',
    'Read realtime streaming state from the live database: which tables push live INSERT/UPDATE/DELETE events to subscribed clients over SSE, which tables are idle (realtime not enabled), how many end-users are online right now, and the Postgres NOTIFY channel. Side-effect free. Call this to answer "is realtime working?" / "what is streaming?" / "how many users are online?", and ALWAYS before enable_realtime / disable_realtime / fix_backend(target="realtime") so you act on real state instead of guessing.',
    {}),

  // ── Schema edit (beyond create) ───────────────────────────────────────────
  fn('rename_column',
    'Rename an existing column on a table. Generated APIs are regenerated automatically; existing API consumers that hard-code the old name will break — warn the user.',
    {
      tableName: { type: 'string' },
      oldName: { type: 'string' },
      newName: { type: 'string' },
    },
    ['tableName', 'oldName', 'newName']),
  fn('add_constraint',
    'Add or relax a constraint on an existing table: NOT NULL, UNIQUE (single- OR multi-column), ' +
    'CHECK (single- OR multi-column), FOREIGN KEY, and column DEFAULTs. Use to tighten data integrity ' +
    'after a table has been in use.\n' +
    'ANYTHING SPANNING SEVERAL COLUMNS USES `columns`, NOT `columnName`:\n' +
    '  • composite UNIQUE — `{ constraintType: "unique", columns: ["user_a","user_b"] }` forbids the same ' +
    'PAIR twice. Passing columnName: "user_a" instead is a DIFFERENT and much stricter rule (that user may ' +
    'then appear in only one row at all), so use `columns` whenever the uniqueness is over a combination.\n' +
    '  • multi-column CHECK — `start_date < end_date`, `requester_id <> addressee_id`: pass every column ' +
    'the expression references.',
    {
      tableName: { type: 'string' },
      columnName: {
        type: 'string',
        description: 'The single column the constraint applies to. Use `columns` instead for anything spanning several.',
      },
      columns: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Every column the constraint covers. Required for a composite UNIQUE (["user_a","user_b"]) and ' +
          'for a CHECK spanning several columns. Order matters for UNIQUE — it is the index column order.',
      },
      asWritten: {
        type: 'boolean',
        description:
          'For UNIQUE: true makes a real UNIQUE constraint over every row, soft-deleted rows included, which ' +
          'ON CONFLICT (…) can target. Without it, on a table with soft delete, uniqueness is enforced by an ' +
          'index over live rows only. apply_migration sets it for UNIQUE written in SQL.',
      },
      constraintType: {
        type: 'string',
        enum: ['not_null', 'drop_not_null', 'unique', 'check', 'foreign_key', 'set_default', 'drop_default'],
      },
      expression: {
        type: 'string',
        description:
          'For CHECK: the boolean expression. For FOREIGN KEY: "otherTable(column)". ' +
          'For set_default: the default expression.',
      },
      constraintName: {
        type: 'string',
        description:
          'Optional explicit constraint name. Give one when a table needs two constraints on the same ' +
          'column — without it a name is derived from the table, columns AND the expression, so distinct ' +
          'constraints never collide.',
      },
      referencedTable: { type: 'string', description: 'For FOREIGN KEY: the table being referenced.' },
      references: {
        type: 'object',
        description:
          'For FOREIGN KEY: the key exactly as declared, { table, column?, onDelete, onUpdate, name? }, each action one of ' +
          'NO ACTION, RESTRICT, CASCADE, SET NULL, SET DEFAULT, and no column meaning the table\'s primary key. Given, ' +
          'the key is installed exactly so; without it Backenly picks the referenced column (id) and the actions. ' +
          'apply_migration sends it for every FOREIGN KEY.',
        properties: {
          table: { type: 'string' },
          column: { type: 'string' },
          onDelete: { type: 'string', enum: ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'] },
          onUpdate: { type: 'string', enum: ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'] },
          name: { type: 'string' },
        },
        required: ['table', 'onDelete', 'onUpdate'],
      },
    },
    ['tableName', 'constraintType']),

  // ── Storage edit / delete ─────────────────────────────────────────────────
  fn('set_bucket_public',
    'Flip a bucket public ↔ private (shorthand for the public_read / private access policies). Public buckets serve files at a stable URL; private buckets require a signed URL. Changes apply immediately to all files. For owner_only or cdn_cacheable, use set_bucket_policy.',
    { bucketName: { type: 'string' }, isPublic: { type: 'boolean' } },
    ['bucketName', 'isPublic']),
  fn('set_bucket_policy',
    "Set a bucket's access policy — the field serving, upload clamping and the console all enforce. " +
    'public_read: anyone with the URL reads objects marked public. cdn_cacheable: public_read plus aggressive caching. ' +
    'private: signed URLs only. owner_only: each object is readable only by the end user who uploaded it (and operators). ' +
    'policies: your SELECT policies on storage_objects decide (only where security is managed by your migrations). ' +
    'The answer reports the enforced state read back from the bucket.',
    {
      bucketName: { type: 'string' },
      policy: { type: 'string', enum: ['public_read', 'cdn_cacheable', 'private', 'owner_only', 'policies'] },
    },
    ['bucketName', 'policy']),
  fn('set_bucket_uploads',
    'Set who may upload into a bucket. signed_in: any signed-in user of the app may upload, and each changes only ' +
    'their own files (profile photos, attachments). listed:<table>.<column>: only the signed-in users with a row in ' +
    'that table of this project, their id in that column, such as listed:admins.user_id (admins adding product ' +
    'photos from the app); the table and column must exist, and the user is looked up at every upload. ' +
    'server_only: only your server, with a service-role key; the ' +
    'project\'s team can still upload from the console (product photos, downloads). policies: your INSERT and DELETE ' +
    'policies on storage_objects decide (only where security is managed by your migrations). Applies from the next upload. ' +
    'Who may READ the files is the access policy (set_bucket_policy).',
    {
      bucketName: { type: 'string' },
      uploads: { type: 'string', description: 'signed_in, listed:<table>.<column> (such as listed:admins.user_id), server_only or policies.' },
    },
    ['bucketName', 'uploads']),
  fn('set_bucket_file_rules',
    'Set which files a bucket takes, from the next upload: allowedTypes (MIME types; image/* for a family, [] for any) ' +
    'and maxFileSizeMb (up to 2048). Executables stay refused.',
    {
      bucketName: { type: 'string' },
      allowedTypes: { type: 'array', items: { type: 'string' } },
      maxFileSizeMb: { type: 'number' },
    },
    ['bucketName']),
  fn('delete_bucket',
    'DESTRUCTIVE. Delete a storage bucket AND every file inside it. Requires explicit user confirmation in the same turn.',
    { bucketName: { type: 'string' } },
    ['bucketName']),
  fn('delete_file',
    'DESTRUCTIVE. Delete a single file from a bucket. Requires explicit user confirmation in the same turn.',
    { bucketName: { type: 'string' }, path: { type: 'string' } },
    ['bucketName', 'path']),

  // ── Connect Frontend ──────────────────────────────────────────────────────
  fn('connect_frontend',
    'Connect a frontend to this backend. Pass the frontend URL the user gave you ("app.acme.com", "https://app.replit.com/x", "localhost:3000"). The engine normalizes it to an exact origin. In backend_chat it returns a confirmation prompt (unless force=true) and the user must type CONNECT; the typed MCP door, acting on an owner-held key, binds at once. Connected origins become the project\'s CORS allowlist: once one is connected, browser calls from other origins are refused on the SDK routes the web app answers, so connect every frontend that calls this backend. No publish is needed first: the API already answers, and the connection records the published version when there is one. Use whenever the user says "hook up my app at <url>", "connect my Replit / Lovable / Vercel frontend", "let app.x.com call my APIs".',
    {
      url: { type: 'string', description: 'The frontend URL the user named. Will be normalized to a CORS origin.' },
      force: { type: 'boolean', description: 'backend_chat only: set true ONLY when the user has already typed CONNECT in this turn, which skips the confirmation prompt. The typed MCP door binds without a prompt.' },
    },
    ['url']),
  fn('disconnect_frontend',
    'DESTRUCTIVE-ish. Disconnect a previously-connected frontend. Its browser requests will start failing CORS preflight immediately — warn the user. Unless force=true, returns a confirmation prompt requiring the user to type DISCONNECT.',
    {
      url: { type: 'string', description: 'The origin to disconnect. Will be normalized.' },
      force: { type: 'boolean', description: 'Set true ONLY when the user has typed DISCONNECT in this turn.' },
    },
    ['url']),

  // ── Publish / Deploy ──────────────────────────────────────────────────────
  fn('trigger_deploy',
    'DESTRUCTIVE-grade. Publish the current backend (tables, APIs, auth, storage, triggers, RLS become publicly callable) as the next production version. There is one production deployment per project; deploy has no staging target. It waits for a person: the call is queued for the project owner to approve in the dashboard, and the approved call runs the readiness gate and publishes. Nothing typed in chat approves it. Use when the user says "ship it" / "publish" / "go live".',
    {}),
  fn('rollback_deploy',
    'DESTRUCTIVE: waits for a person to approve. Ask for the backend to be restored to a published version: every change made since that version was published is undone, newest first, each checked before it runs, and the version is then recorded as current. Backenly measures it first and queues the list of changes it would undo for a project admin to approve in the dashboard; a version that does not exist, or that nothing has changed since, is answered at once. Approving runs exactly that list, or nothing if the history changed since. A step that would set aside data written since stops it there, for the person to review. Data your users wrote is never rewound, and keys or secrets never come back. You cannot run or approve it yourself. Call list_deploy_versions first.',
    {
      version: { type: 'integer', description: 'Target published version number (e.g. 2). Either version OR deploymentId is required.' },
      deploymentId: { type: 'string', description: 'Specific deployment id to roll back to.' },
    }),
  fn('get_readiness',
    'Read the production-readiness scorecard for this project (0-100). Returns blockers, warnings, and auto-fixable items. Call before trigger_deploy so you can tell the user exactly what is missing.',
    {
      autoFix: { type: 'boolean', description: 'Apply the safe fixes (owner RLS where an owner is clear, the project JWT secret, the auth flag, switching off placeholder functions with live triggers). Default false: a readiness read changes nothing.' },
      rerun: { type: 'boolean', description: 'Run the behavioral checks now, not report their latest run.' },
    }),
  fn('set_env_var',
    'Save an encrypted env var for this project. Available to functions on their next run: process.env.<KEY> in an HTTP function (a route module), ctx.env.<KEY> in any other. Keys must be UPPER_SNAKE_CASE. Values are encrypted at rest (AES-256-GCM). Use for third-party secrets the user has (STRIPE_WEBHOOK_SECRET, RESEND_API_KEY, etc). Do NOT use for first-party platform secrets (JWT_SECRET, DATABASE_URL).',
    {
      key: { type: 'string', description: 'UPPER_SNAKE_CASE identifier, e.g. STRIPE_WEBHOOK_SECRET.' },
      value: { type: 'string', description: 'The secret value. Will be encrypted before storage.' },
      description: { type: 'string', description: 'Optional human-readable note about what this secret is for.' },
    },
    ['key', 'value']),
  fn('list_env_vars',
    'List the env vars saved for this project. Returns keys + 4-character previews — never the full plaintext. Call before set_env_var (to confirm whether a key already exists) or before delete_env_var.',
    {}),
  fn('delete_env_var',
    'DESTRUCTIVE. Permanently delete a project env var. Functions that read it (process.env.<KEY> in an HTTP function, ctx.env.<KEY> in any other) get undefined from their next run. Confirmation required.',
    { key: { type: 'string' } },
    ['key']),

  // ── Auth lifecycle ────────────────────────────────────────────────────────
  fn('reset_end_user_password',
    'Send an end-user a single-use password reset link by email (expires in 1 hour). Their password changes only when they use the link; no password is ever returned. Fails truthfully when the project has no email delivery configured. Accepts either userId or email.',
    { userId: { type: 'string' }, email: { type: 'string' } }),
  fn('block_end_user',
    'DESTRUCTIVE. Block an end-user — their existing JWT tokens stop working immediately and they cannot sign in. Reversible via unblock_end_user. Requires confirmation.',
    { userId: { type: 'string' }, email: { type: 'string' } }),
  fn('delete_end_user',
    'DESTRUCTIVE. Delete an end-user\'s account and end their sessions; the account cannot be put back. Refused while rows of the app\'s tables still reference the user (delete those first, or block the user instead). Accepts either userId or email. Requires approval.',
    { userId: { type: 'string' }, email: { type: 'string' } }),
  fn('unblock_end_user',
    'Lift a block previously set by block_end_user — the user can sign in again. Accepts either userId or email.',
    { userId: { type: 'string' }, email: { type: 'string' } }),
  fn('remove_permission',
    'DESTRUCTIVE. Remove ALL row-level-security policies from a table. After this call the table is unprotected unless you add a new policy. Requires confirmation.',
    { tableName: { type: 'string' } },
    ['tableName']),

  // ── IAM (platform API keys) ───────────────────────────────────────────────
  fn('create_api_key',
    'Issue a new API key for this project. Returns the secret in plaintext ONCE — relay it to the user. ' +
    'Keys look like `proj_live_…` (NOT `sk_live_…`, which is Stripe\'s prefix).\n' +
    'This is the key an APP uses. Your own MCP key (`mcp_live_…`) is refused by the runtime API from ' +
    'anywhere, so never put it in app code; create one of these instead.\n' +
    'WHICH KIND YOU GET, AND WHERE IT MAY GO:\n' +
    '  • Default (`serviceRole` omitted or false) — a PUBLISHABLE key. It is safe in a browser bundle, a ' +
    'mobile app, or a public repo: it names the project but is not a user, so it reads only what your ' +
    'SELECT policies expose to anonymous callers and CANNOT write anything until the caller also sends ' +
    '`X-User-Token` with an end-user JWT. This is the key a frontend uses. It is the equivalent of ' +
    'Supabase\'s anon key.\n' +
    '  • A service-role key, which BYPASSES ROW-LEVEL SECURITY ENTIRELY, is never issued here: ' +
    '`serviceRole: true` is refused with SERVICE_KEY_REQUIRES_HUMAN. A person creates one in Settings → API ' +
    'keys → New key → Admin, where it is shown to them once, for a server\'s environment only. Ask them when ' +
    'server code needs one; never ask them to paste it into this conversation.\n' +
    'The response says which kind was issued and where it may be used — read it before handing the key on.\n' +
    'WHICH ENVIRONMENT IT READS: omit `branchId` for main (production). Pass a branchId from ' +
    'branch(action:"list") to bind the key to that preview branch — every request it makes then reads and ' +
    'writes the branch, never main. This is the ONLY way to point a client at a branch: the environment is ' +
    'a property of the key, not of the request, so there is no header or parameter that switches it later.',
    {
      description: { type: 'string', description: 'Human label, e.g. "web frontend" or "cron worker".' },
      permissions: {
        type: 'array',
        items: { type: 'string', enum: ['read', 'write', 'ai-only'] },
        description:
          'The runtime reads exactly these values — there is no per-table scoping. Default ["read","write"].',
      },
      expiresInDays: {
        type: 'integer',
        minimum: 1,
        maximum: 3650,
        description:
          'Optional. Omitted, the key never expires; set, it is refused after this many days (the answer gives the date).',
      },
      serviceRole: {
        type: 'boolean',
        description:
          'Omit, or false: the browser-safe publishable key. True is refused (SERVICE_KEY_REQUIRES_HUMAN): ' +
          'an RLS-bypassing key is created by a person in Settings → API keys → New key → Admin.',
      },
      branchId: {
        type: 'string',
        description:
          'Optional. Bind the key to a preview branch (branch action:"list") instead of production. A key whose ' +
          'branch is merged or discarded is refused, never pointed back at production.',
      },
    }),
  fn('revoke_api_key',
    'DESTRUCTIVE. Permanently revoke an API key — every client using it stops working immediately. Requires confirmation.',
    { keyId: { type: 'string' } },
    ['keyId']),
  fn('rotate_api_key',
    'DESTRUCTIVE. Issue a new secret for an existing key — the OLD secret stops working immediately. Returns the new secret once; tell the user to update their clients. Requires confirmation.',
    { keyId: { type: 'string' } },
    ['keyId']),
  fn('set_key_permissions',
    "Replace a publishable key's permission set. Vocabulary: read, write, ai-only — the whole set the runtime reads; there is no per-table scoping. 'admin' is not grantable here (it passes every gate; that escalation belongs to the project owner in Settings), and service-role keys are refused because their access is not permission-driven.",
    {
      keyId: { type: 'string' },
      permissions: { type: 'array', items: { type: 'string', enum: ['read', 'write', 'ai-only'] } },
    },
    ['keyId', 'permissions']),

  // ── Integrations ──────────────────────────────────────────────────────────
  fn('store_integration_key',
    'Store a third-party integration credential (stripe, resend, sendgrid, openai, anthropic, twilio, posthog, replicate, runway, stability, onesignal, …). The secret is encrypted at rest and never echoed back. ' +
    'Use whenever the user says "here\'s my Stripe key" / "connect Resend for me". ' +
    'If you do NOT have the key yet, call this with ONLY `integrationId` (omit apiKey) — it returns an inline "paste your key here" prompt to relay in chat. Collect the key IN THE CHAT; never redirect the user to the dashboard / Controls hamburger / Integrations panel. When they paste it, call again with `apiKey`. ' +
    'After it is stored, do not stop at "connected" — wire it into their app (generate_function + create_trigger) so it actually runs on a real event.',
    {
      integrationId: { type: 'string', description: 'Provider id, e.g. "stripe", "resend", "openai", "replicate".' },
      apiKey: { type: 'string', description: 'The secret to store (encrypted). Omit to trigger the inline "paste your key" prompt.' },
      accountSid: { type: 'string', description: 'Twilio: Account SID (AC…).' },
      authToken: { type: 'string', description: 'Twilio: auth token.' },
      fromNumber: { type: 'string', description: 'Twilio: number SMS is sent from, e.g. +15550001111.' },
      label: { type: 'string', description: 'Optional human label, e.g. "Stripe live key".' },
      webhookSecret: { type: 'string', description: 'Stripe or Resend: the endpoint signing secret (whsec_…). Until it is stored, that provider\'s receiver refuses every event. Twilio needs none: its requests are checked with the auth token.' },
      appId: { type: 'string', description: 'OneSignal only: the App ID, sent with the REST API key. Push stays off until both are stored.' },
      fromEmail: { type: 'string', description: 'Resend / SendGrid only: verified sender email address (e.g. "noreply@yourdomain.com"). Defaults "from" for ctx.integrations.email.send().' },
    },
    ['integrationId']),
  fn('remove_integration_key',
    'DESTRUCTIVE. Disconnect a third-party integration — any feature that relied on it (email sending, payments, AI) stops working immediately. Requires confirmation.',
    { integrationId: { type: 'string' } },
    ['integrationId']),
  fn('delete_trigger',
    'DESTRUCTIVE. Permanently delete an event trigger. Active webhooks and NOTIFY listeners on it stop firing immediately. Requires confirmation.',
    { triggerId: { type: 'string' }, name: { type: 'string' } }),

  // ── Functions lifecycle ───────────────────────────────────────────────────
  fn('toggle_ai_function',
    'Enable or disable an AI / serverless function. Disabled functions stop firing on their trigger but are preserved.',
    {
      functionId: { type: 'string' },
      name: { type: 'string' },
      active: { type: 'boolean' },
    },
    ['active']),
  fn('delete_ai_function',
    'Delete a function. Runs at once when it is switched off or has not run in 7 days; one that ran in that time waits for a person\'s approval. The change history keeps the function, so restoring the change brings it back.',
    { functionId: { type: 'string' }, name: { type: 'string' } }),
  fn('delete_cron_job',
    'DESTRUCTIVE. Permanently delete a scheduled job — it stops running immediately. Requires confirmation.',
    { jobId: { type: 'string' }, name: { type: 'string' } }),

  // ── Monitoring ────────────────────────────────────────────────────────────
  // No set_alert: it stored config under project.activeIntegrations that
  // nothing ever evaluates, so the agent was told an alert was "active" that
  // could never fire — and its mapper sent `type` where the executor read
  // `metric`, so even the storage path always failed. The MCP door already
  // removed it (see lib/mcp/domains.ts); the brain follows. It returns when
  // an evaluator exists.

  // ── Autonomy ──────────────────────────────────────────────────────────────
  fn('set_autonomy_level',
    'Change the project\'s autonomy dial. OFF = observe-only, CONSERVATIVE = auto Tier-0, BALANCED = auto Tier-0+1, AGGRESSIVE = auto Tier-0+1 with higher per-window ceiling. Tier-2+ (auth, external, destructive) is NEVER auto-applied at any level. The dial is clamped to the project\'s plan ceiling.',
    { level: { type: 'string', enum: ['OFF', 'CONSERVATIVE', 'BALANCED', 'AGGRESSIVE'] } },
    ['level']),

  fn('drop_table',
    'DESTRUCTIVE. Permanently drop a table and all its data. Requires explicit user confirmation in the same turn.',
    { tableName: { type: 'string' } },
    ['tableName']),
  fn('truncate_table',
    'DESTRUCTIVE. Delete every row in a table but keep the table and schema. Requires explicit user confirmation in the same turn.',
    { tableName: { type: 'string' } },
    ['tableName']),
  fn('drop_column',
    'DESTRUCTIVE. Permanently drop a column and ALL of its data from a table. Reserved columns (id, createdAt, updatedAt) cannot be dropped — to remove the whole table use drop_table. Regenerates the table\'s REST API so the column disappears from CRUD payloads. Requires explicit user confirmation in the same turn.',
    {
      tableName: { type: 'string' },
      columnName: { type: 'string' },
      ifExists: { type: 'boolean', description: 'Succeed without a change when the table has no such column.' },
      asWritten: {
        type: 'boolean',
        description:
          'Drop only this column, as SQL without CASCADE does: refused while a view, a row policy or another table\'s foreign key depends on it, naming what does. apply_migration sets it.',
      },
    },
    ['tableName', 'columnName']),
  fn('disable_realtime',
    'DESTRUCTIVE (for live subscribers). Stop streaming realtime change events. Pass a tableName to disable a single table, or omit to disable realtime project-wide. Any client currently subscribed via SSE stops receiving events the moment the trigger is dropped. The shared NOTIFY function is preserved so re-enabling later is instant. Requires explicit user confirmation in the same turn.',
    { tableName: { type: 'string', description: 'Optional. If omitted, disables realtime on every workspace table.' } }),
  fn('propose_plan',
    "Emit a structured build plan and STOP the loop awaiting user confirmation. Use when the request will create 2+ resources OR includes destructive ops OR touches >1 subsystem. The next user message ('yes' / 'go ahead') resumes execution.",
    {
      title: { type: 'string' },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string' },
            tool: { type: 'string' },
            destructive: { type: 'boolean' },
          },
          required: ['label', 'tool'],
        },
      },
      blastRadius: { type: 'string', enum: ['small', 'medium', 'large'] },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    ['title', 'steps']),
  fn('ask_user',
    'Ask the user a single focused clarifying question and STOP the loop. Use when the request is unclear or a required input is missing. Provide 2-3 short option strings if there are obvious choices.',
    {
      question: { type: 'string' },
      options: { type: 'array', items: { type: 'string' } },
    },
    ['question']),
  fn('answer_question',
    'Answer a capability / concept / comparison question WITHOUT building anything. Use for "what is Backenly?", "are you agentic?", "what are competitors?", "explain RLS", etc. Returns prose the user sees; ends the turn.',
    { question: { type: 'string' } },
    ['question']),
  fn('run_test',
    "Verify a generated REST endpoint actually works by calling it and asserting the response. Use after generate_api on tables where freshness matters. Returns ok:false with status code + body on failure. create inserts a real row as a throwaway signed-in user and removes it again, and on failure names the database's reason. get lists one row and fetches it by id, so it needs a row to exist; on an empty table use list.",
    {
      tableName: { type: 'string' },
      operation: { type: 'string', enum: ['list', 'create', 'get'] },
    },
    ['tableName', 'operation']),
  fn('finish',
    "End the turn. Call this when the user's request is fully satisfied OR when you need the user to answer a question / provide a credential before continuing. Provide a concise, product-voice summary.",
    {
      summary: { type: 'string' },
      needsUser: { type: 'boolean' },
    },
    ['summary']),
]

/** BRAIN_TOOLS as the brain's own model is offered them: without AGENT_ONLY_TOOLS. */
export const BRAIN_MODEL_TOOLS = BRAIN_TOOLS.filter((t) => !AGENT_ONLY_TOOLS.has(t.function.name))

function fn(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required?: string[],
): BrainToolSchema {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties,
        ...(required && required.length ? { required } : {}),
      },
    },
  }
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

/**
 * Brain tool → executor action.
 *
 * Exported so `tests/unit/tool-arg-forwarding.spec.ts` can assert that every
 * DECLARED property of a tool's schema survives the hop. A mapper that quietly
 * drops one is the most expensive bug this file can carry, and it carried two:
 * `create_index` declared `unique` and did not forward it, and forwarded only
 * `columns[0]`'s worth of information downstream — so a UNIQUE composite index
 * arrived as a plain single-column one and reported success (defects #4 and #5).
 * Neither showed up in any test, because both sides type-checked fine.
 */
export const TOOL_TO_ACTION: Record<string, (args: any) => AIAction> = {
  adopt_external_schema: () => ({ action: 'ADOPT_EXTERNAL_SCHEMA', params: {} }),
  create_table: (a) => ({
    action: 'CREATE_TABLE',
    // `asWritten`: from SQL (lib/mcp/migration-parser.ts), so nothing is inferred.
    params: {
      tableName: a.tableName,
      columns: a.columns,
      ...(a.asWritten === true ? { asWritten: true } : {}),
      // Backenly's pin on a merge a person approved (lib/branches/engine.ts):
      // the endpoints, by name and code sha256, its card listed for this table.
      // Never an agent's: the MCP door refuses it as an argument create_table
      // does not take, and it can only make the call refuse.
      ...(Array.isArray(a.approvedEndpoints) ? { approvedEndpoints: (a.approvedEndpoints as unknown[]).map(String) } : {}),
    },
  }),
  add_column: (a) => ({
    action: 'ADD_COLUMN',
    params: {
      tableName: a.tableName,
      // The MCP/brain arg shape is { column: { name, type, nullable, default } }.
      // executeAddColumn reads columnName/columnType — map explicitly so the
      // column is actually created (spreading ...a.column produced name/type and
      // left columnName undefined → a real column literally named "undefined").
      columnName: a.column?.name ?? a.columnName,
      columnType: a.column?.type ?? a.columnType ?? 'TEXT',
      nullable: a.column?.nullable,
      default: a.column?.default,
      column: a.column,
      // From SQL (lib/mcp/migration-parser.ts): nothing is inferred from the name.
      ...(a.asWritten === true ? { asWritten: true } : {}),
      // ADD COLUMN IF NOT EXISTS: a column already there is left as it is.
      ...(a.ifNotExists === true ? { ifNotExists: true } : {}),
    },
  }),
  // Every declared field is forwarded. A mapper that quietly drops one is the
  // most expensive bug this table can carry: `unique` and the tail of `columns`
  // were both absent here, so a UNIQUE composite index arrived at the executor
  // as a plain single-column one and reported success (defects #4 and #5).
  create_index: (a) => ({
    action: 'CREATE_INDEX',
    params: {
      tableName: a.tableName,
      columns: a.columns,
      unique: !!a.unique,
      indexName: a.indexName,
      method: a.method,
      operatorClasses: a.operatorClasses,
      where: a.where,
      // From SQL: the index is created as the statement declares it.
      ...(a.asWritten === true ? { asWritten: true } : {}),
    },
  }),
  rename_column: (a) => ({ action: 'RENAME_COLUMN', params: { tableName: a.tableName, oldName: a.oldName, newName: a.newName } }),
  add_constraint: (a) => ({
    action: 'ADD_CONSTRAINT',
    params: {
      tableName: a.tableName,
      columnName: a.columnName,
      columns: a.columns,
      constraintType: a.constraintType,
      expression: a.expression,
      constraintName: a.constraintName,
      referencedTable: a.referencedTable,
      // A foreign key exactly as declared (lib/db/declared-foreign-key.ts).
      references: a.references,
      // From SQL: a UNIQUE is a real constraint, as written.
      ...(a.asWritten === true ? { asWritten: true } : {}),
    },
  }),
  generate_api: (a) => ({
    action: 'GENERATE_API',
    params: {
      tableName: a.tableName,
      // Backenly's pin on a call it parked for a person on a protected
      // production (lib/branches/live-change-request.ts): the endpoints, by name
      // and code sha256, the card listed. Never an agent's: the MCP door refuses
      // it as an argument generate_api does not take.
      ...(Array.isArray(a.approvedEndpoints) ? { approvedEndpoints: (a.approvedEndpoints as unknown[]).map(String) } : {}),
    },
  }),
  enable_auth: () => ({ action: 'ENABLE_AUTH', params: {} }),
  // add_oauth_provider is NOT here — it has a dedicated dispatch branch in
  // dispatchTool() that handles the "no credentials yet → ask the user" flow.
  create_bucket: (a) => ({
    action: 'CREATE_BUCKET',
    params: {
      bucketName: a.bucketName,
      isPublic: !!a.isPublic,
      ...(a.uploads !== undefined ? { uploads: a.uploads } : {}),
      ...(a.allowedTypes !== undefined ? { allowedTypes: a.allowedTypes } : {}),
      ...(a.maxFileSizeMb !== undefined ? { maxFileSizeMb: a.maxFileSizeMb } : {}),
    },
  }),
  set_bucket_public: (a) => ({ action: 'SET_BUCKET_PUBLIC', params: { bucketName: a.bucketName, isPublic: !!a.isPublic } }),
  set_bucket_policy: (a) => ({ action: 'SET_BUCKET_POLICY', params: { bucketName: a.bucketName, policy: a.policy } }),
  set_bucket_uploads: (a) => ({ action: 'SET_BUCKET_UPLOADS', params: { bucketName: a.bucketName, uploads: a.uploads } }),
  set_bucket_file_rules: (a) => ({
    action: 'SET_BUCKET_FILE_RULES',
    params: {
      bucketName: a.bucketName,
      ...(a.allowedTypes !== undefined ? { allowedTypes: a.allowedTypes } : {}),
      ...(a.maxFileSizeMb !== undefined ? { maxFileSizeMb: a.maxFileSizeMb } : {}),
    },
  }),
  // ── set_rls: the four commands arrive as top-level arguments ───────────────
  //
  // Flat `select`/`insert`/`update`/`delete` rather than a nested `commands`
  // object, because a nested object is one more place a model can put the right
  // predicate under the wrong key and have it silently vanish. Everything below
  // is a rename onto the executor's existing `commands` contract — no defaults,
  // no inference. A command the caller did not name does not appear here at all,
  // which is what makes the edit SCOPED rather than a full rewrite.
  set_rls: (a) => {
    const commands: Record<string, unknown> = {}
    for (const c of ['select', 'insert', 'update', 'delete'] as const) {
      const v = a[c]
      if (v === undefined || v === null) continue
      // A bare string is accepted as shorthand for whichever clause the command
      // has, so a model that writes `delete: "owner_id = …"` is not punished for
      // skipping the wrapper object.
      commands[c] = typeof v === 'string' ? v : v
    }
    return {
      action: 'SET_PERMISSION',
      params: {
        tableName: a.tableName,
        template: 'custom',
        commands,
        ...(a.role ? { role: a.role } : {}),
      },
    }
  },
  add_rls: (a) => ({
    action: 'SET_PERMISSION',
    params: {
      tableName: a.tableName,
      // Brain-side policy names map onto the executor's validated template names.
      // The brain names are friendlier; the executor names predate this work.
      //
      // ── An OMITTED policy resolves to 'auto'. An UNRECOGNISED one does not ──
      //
      // Both used to collapse to 'auto', and that difference is defect #3. When a
      // model asked for a policy this table has no name for, the request was
      // silently replaced by "read the schema and pick" — so the engine installed
      // its own inferred owner-only policy and reported "Applied 2 change(s) ·
      // auto RLS". Three requests to replace a policy on three tables all came
      // back successful with all three policies unchanged.
      //
      // Omission genuinely means "you decide" and still maps to 'auto'. A NAME
      // this table does not know is passed through unchanged so the executor
      // refuses it and lists what exists — one recoverable error instead of a
      // silent substitution. `custom` carries the caller's predicate.
      template: a.policy === undefined || a.policy === null || a.policy === ''
        ? 'auto'
        : ({
            auto: 'auto',
            owner_read_write: 'own_rows',
            own_rows: 'own_rows',
            owner_read_only: 'own_rows_read',
            own_rows_read: 'own_rows_read',
            participants: 'party_rows',
            party_rows: 'party_rows',
            owned_via_parent: 'related_rows',
            related_rows: 'related_rows',
            public_read: 'public_read',
            org_members: 'org_members',
            admin_only: 'admin_only',
            all_access: 'all_access',
            admin_read_all: 'admin_read_all',
            role_based: 'role_based',
            moderator_access: 'moderator_access',
            custom: 'custom',
          } as Record<string, string>)[String(a.policy)] ?? String(a.policy),
      ...(Array.isArray(a.partyColumns) ? { partyColumns: a.partyColumns } : {}),
      ...(typeof a.via === 'string' && a.via ? { via: a.via } : {}),
      ...(a.using ? { using: a.using } : {}),
      ...(a.withCheck ? { withCheck: a.withCheck } : {}),
      // Per-command rules. Forwarded as-is: the executor validates every
      // predicate and the resolver decides what a partial set means (a SCOPED
      // edit). Dropping this here is precisely the class of bug that made a
      // four-command request collapse to one predicate.
      ...(a.commands && typeof a.commands === 'object' && !Array.isArray(a.commands)
        ? { commands: a.commands }
        : {}),
      // Backenly's pin on a call it parked or staged with a card listing what a
      // named template installs (lib/branches/live-change-request.ts,
      // lib/branches/staged-steps.ts): the installer refuses, changing nothing,
      // when the table resolves to another plan by the time it runs. Never an
      // agent's: the MCP door refuses it as an argument add_rls does not take.
      ...(typeof a.approvedPolicyPlan === 'string' ? { expectedPlan: a.approvedPolicyPlan } : {}),
    },
  }),
  sync_column: (a) => ({
    action: 'SYNC_COLUMN',
    params: {
      sourceTable: a.sourceTable,
      targetTable: a.targetTable,
      targetColumn: a.targetColumn,
      via: a.via,
      compute: a.compute,
      ...(a.sourceColumn ? { sourceColumn: a.sourceColumn } : {}),
    },
  }),
  list_synced_columns: () => ({ action: 'LIST_SYNCED_COLUMNS', params: {} }),
  remove_sync_column: (a) => ({
    action: 'REMOVE_SYNC_COLUMN',
    params: { sourceTable: a.sourceTable, targetTable: a.targetTable, targetColumn: a.targetColumn },
  }),
  create_trigger: (a) => {
    // The brain emits a high-level (tableName, on, kind) tuple — translate it
    // to the AppTrigger schema the executor actually understands: { name,
    // sourceTable, event, actionType, targetTable, webhookUrl, ... }.
    //
    // kind='notify' is shorthand for "fan out into the project's notifications
    // table" — the canonical pattern for social/feed apps where every
    // follow/like/comment/message should produce an in-app notification row.
    // We auto-wire field mappings so the trigger is callable without the model
    // having to spell out every column relationship. Tables that do not match
    // a known social-shape (e.g. follows, likes, comments, messages, mentions)
    // fall through to a permissive default: copy the source row's actor column
    // into the notification's from_user_id, and let the notifications row's
    // remaining columns rely on their defaults.
    //
    // kind='webhook' requires webhookUrl from the caller — pass it through.
    const sourceTable = String(a.tableName ?? '')
    const event = String(a.on ?? 'insert')
    const kind = String(a.kind ?? 'notify')
    const name = `${kind}_on_${event}_${sourceTable}`

    if (kind === 'webhook') {
      return {
        action: 'CREATE_TRIGGER',
        params: {
          name,
          description: `Fire webhook when ${sourceTable}.${event}`,
          sourceTable,
          event,
          actionType: 'webhook',
          webhookUrl: a.webhookUrl,
        },
      }
    }

    // kind='notify' → insert a notification row in the project's notifications
    // table. The exact column mapping depends on what the source table looks
    // like — these are the conventions the social-media / chat blueprints emit.
    const NOTIFY_FIELD_MAPPINGS: Record<string, Record<string, string>> = {
      // social: actor=user_id, target=followed_user_id (the followee receives it)
      follows:  { user_id: 'followed_user_id', from_user_id: 'user_id' },
      // social: actor=user_id, target=post owner (need post lookup, but as a
      // first-pass we still store the actor + post_id as target context)
      likes:    { from_user_id: 'user_id', target_id: 'post_id' },
      comments: { from_user_id: 'user_id', target_id: 'post_id' },
      // chat: actor=sender_id, target=conversation
      messages: { from_user_id: 'sender_id', target_id: 'conversation_id' },
      // mentions: actor=mentioned_by, target=mentioned user
      mentions: { user_id: 'mentioned_user_id', from_user_id: 'mentioned_by' },
    }

    const fieldMappings = NOTIFY_FIELD_MAPPINGS[sourceTable] ?? { from_user_id: 'user_id' }
    const staticFields: Record<string, string> = {
      type: sourceTable.replace(/s$/, ''), // "follows" → "follow", "likes" → "like"
      target_type: sourceTable === 'messages' ? 'message' : sourceTable === 'comments' ? 'comment' : 'post',
    }

    return {
      action: 'CREATE_TRIGGER',
      params: {
        name,
        description: `Create a notification when ${sourceTable}.${event}`,
        sourceTable,
        event,
        actionType: 'insert_row',
        targetTable: 'notifications',
        fieldMappings,
        staticFields,
      },
    }
  },
  enable_realtime: (a) => ({ action: 'ENABLE_REALTIME', params: { tableName: a.tableName } }),
  get_realtime_status: () => ({ action: 'GET_REALTIME_STATUS', params: {} }),
  generate_function: (a) => {
    const trigger = String(a.trigger || 'http').toLowerCase()
    // http → a Next.js route-handler module. Runs via the route-module runner
    // and is callable at /api/v1/{projectId}/fn/{name}.
    if (trigger === 'http') {
      return {
        action: 'GENERATE_FUNCTION',
        params: {
          functionName: a.name,
          name: a.name,
          description: a.description,
          method: String(a.method || 'POST').toUpperCase(),
          // An agent's create never overwrites a function that exists (FN-10).
          refuseExisting: true,
        },
      }
    }
    // on_* / manual → a ctx-sandbox function. Runs in the Worker sandbox and is
    // auto-fired by the signup / insert / update / delete runtime hooks.
    const EVENT_TRIGGER: Record<string, string> = {
      on_signup: 'on_signup',
      on_insert: 'on_db_insert',
      on_update: 'on_db_update',
      on_delete: 'on_db_delete',
      manual: 'manual',
    }
    const triggerType = EVENT_TRIGGER[trigger] || 'manual'
    // triggerTable is only meaningful for db-row events — it names the table.
    const isDbEvent = triggerType === 'on_db_insert' || triggerType === 'on_db_update' || triggerType === 'on_db_delete'
    return {
      action: 'CREATE_AI_FUNCTION',
      params: {
        name: a.name,
        description: a.description,
        triggerType,
        triggerTable: isDbEvent ? (a.table || null) : null,
        // An agent's create of a name that exists is refused, not a silent no-op (FN-08).
        refuseExisting: true,
      },
    }
  },
  enable_vector_search: (a) => ({ action: 'ENABLE_VECTOR_SEARCH', params: { tableName: a.tableName, sourceColumns: a.sourceColumns } }),
  create_cron_job: (a) => ({ action: 'CREATE_CRON_JOB', params: { description: a.description, schedule: a.schedule } }),
  set_rate_limit: (a) => ({ action: 'SET_RATE_LIMIT', params: { tableName: a.tableName, requestsPerMinute: a.requestsPerMinute } }),
  generate_aggregate_api: (a) => ({ action: 'GENERATE_AGGREGATE_API', params: { name: a.name } }),
  run_data_migration: (a) => ({
    action: 'RUN_DATA_MIGRATION',
    params: { operations: a.operations, dryRun: !!a.dryRun },
  }),
  enable_teams: () => ({ action: 'ENABLE_TEAMS', params: {} }),
  send_push: (a) => ({ action: 'SEND_PUSH', params: a }),
  rotate_webhook_secret: (a) => ({ action: 'ROTATE_WEBHOOK_SECRET', params: { triggerName: a.triggerName, triggerId: a.triggerId } }),
  drop_table: (a) => ({ action: 'DROP_TABLE', params: { tableName: a.tableName } }),
  truncate_table: (a) => ({ action: 'TRUNCATE_TABLE', params: { tableName: a.tableName } }),
  drop_column: (a) => ({
    action: 'DROP_COLUMN',
    params: { tableName: a.tableName, columnName: a.columnName, ifExists: a.ifExists === true, asWritten: a.asWritten === true },
  }),
  alter_column_type: (a) => ({
    action: 'ALTER_COLUMN_TYPE',
    params: {
      tableName: a.tableName,
      columnName: a.columnName,
      newType: a.newType,
      sqlType: a.sqlType,
      using: a.using,
      asWritten: a.asWritten === true,
    },
  }),
  drop_index: (a) => ({
    action: 'DROP_INDEX',
    params: { indexName: a.indexName, ifExists: a.ifExists === true, dropUniqueness: a.dropUniqueness === true, online: a.online === true },
  }),
  drop_constraint: (a) => ({
    action: 'DROP_CONSTRAINT',
    params: { tableName: a.tableName, constraintName: a.constraintName, ifExists: a.ifExists === true },
  }),
  disable_realtime: (a) => ({ action: 'DISABLE_REALTIME', params: { tableName: a.tableName } }),

  // Reads — pure executor passthrough (no special handling)
  list_tables: () => ({ action: 'LIST_TABLES', params: {} }),
  list_apis: () => ({ action: 'LIST_APIS', params: {} }),
  list_buckets: () => ({ action: 'LIST_BUCKETS', params: {} }),
  list_files: (a) => ({ action: 'LIST_FILES', params: { bucketName: a.bucketName, prefix: a.prefix, limit: a.limit } }),
  generate_signed_url: (a) => ({ action: 'GENERATE_SIGNED_URL', params: { bucketName: a.bucketName, path: a.path, expiresInSeconds: a.expiresInSeconds } }),
  list_api_keys: () => ({ action: 'LIST_KEYS', params: {} }),
  list_end_users: (a) => ({ action: 'LIST_USERS', params: { limit: a.limit } }),
  list_permissions: () => ({ action: 'LIST_PERMISSIONS', params: {} }),
  list_triggers: () => ({ action: 'LIST_TRIGGERS', params: {} }),
  list_ai_functions: () => ({ action: 'LIST_AI_FUNCTIONS', params: {} }),
  list_cron_jobs: () => ({ action: 'LIST_CRON_JOBS', params: {} }),
  list_integration_keys: () => ({ action: 'LIST_INTEGRATION_KEYS', params: {} }),
  list_connected_apps: () => ({ action: 'LIST_CONNECTED_APPS', params: {} }),
  get_deploy_status: () => ({ action: 'GET_DEPLOY_STATUS', params: {} }),
  get_metrics: (a) => ({ action: 'GET_METRICS', params: { windowMinutes: a.windowMinutes } }),
  get_errors: (a) => ({ action: 'GET_ERRORS', params: { limit: a.limit } }),
  get_usage: () => ({ action: 'GET_USAGE', params: {} }),

  // Storage delete (gated by executor)
  delete_bucket: (a) => ({ action: 'DELETE_BUCKET', params: { bucketName: a.bucketName } }),
  delete_file: (a) => ({ action: 'DELETE_FILE', params: { bucketName: a.bucketName, path: a.path } }),

  // Connect Frontend
  connect_frontend: (a) => ({ action: 'CONNECT_FRONTEND', params: { url: a.url, force: !!a.force } }),
  disconnect_frontend: (a) => ({ action: 'DISCONNECT_FRONTEND', params: { url: a.url, force: !!a.force } }),

  // Publish / Deploy
  trigger_deploy: () => ({ action: 'TRIGGER_DEPLOY', params: {} }),
  rollback_deploy: (a) => ({ action: 'ROLLBACK_DEPLOY', params: { version: a.version, deploymentId: a.deploymentId } }),
  get_readiness: (a) => ({
    action: 'GET_READINESS',
    params: { autoFix: a.autoFix === true, rerun: a.rerun === true },
  }),
  set_env_var: (a) => ({ action: 'SET_ENV_VAR', params: { key: a.key, value: a.value, description: a.description } }),
  list_env_vars: () => ({ action: 'LIST_ENV_VARS', params: {} }),
  delete_env_var: (a) => ({ action: 'DELETE_ENV_VAR', params: { key: a.key } }),

  // Auth lifecycle
  reset_end_user_password: (a) => ({ action: 'RESET_PASSWORD', params: { userId: a.userId, email: a.email } }),
  block_end_user: (a) => ({ action: 'BLOCK_USER', params: { userId: a.userId, email: a.email } }),
  unblock_end_user: (a) => ({ action: 'UNBLOCK_USER', params: { userId: a.userId, email: a.email } }),
  delete_end_user: (a) => ({ action: 'DELETE_USER', params: { userId: a.userId, email: a.email } }),
  disable_oauth_provider: (a) => ({ action: 'DISABLE_PROVIDER', params: { provider: a.provider } }),
  remove_permission: (a) => ({ action: 'REMOVE_PERMISSION', params: { tableName: a.tableName } }),

  // IAM (platform API keys)
  // branchId is threaded through because key issuance is the ONLY place an
  // environment can be chosen — the data plane reads its schema from the
  // credential, never from the request. Dropping it here is what made branch
  // routing unreachable from the agent lane.
  create_api_key: (a) => ({ action: 'CREATE_KEY', params: { description: a.description, permissions: a.permissions, serviceRole: a.serviceRole === true, branchId: a.branchId, expiresInDays: a.expiresInDays } }),
  revoke_api_key: (a) => ({ action: 'REVOKE_KEY', params: { keyId: a.keyId } }),
  rotate_api_key: (a) => ({ action: 'ROTATE_KEY', params: { keyId: a.keyId } }),
  set_key_permissions: (a) => ({ action: 'SET_KEY_PERMISSIONS', params: { keyId: a.keyId, permissions: a.permissions } }),

  // Integrations
  store_integration_key: (a) => ({
    action: 'STORE_INTEGRATION_KEY',
    params: {
      integrationId: a.integrationId,
      apiKey: a.apiKey,
      label: a.label,
      webhookSecret: a.webhookSecret,
      appId: a.appId,
      fromEmail: a.fromEmail,
      accountSid: a.accountSid,
      authToken: a.authToken,
      fromNumber: a.fromNumber,
    },
  }),
  remove_integration_key: (a) => ({ action: 'REMOVE_INTEGRATION_KEY', params: { integrationId: a.integrationId } }),
  delete_trigger: (a) => ({ action: 'DELETE_TRIGGER', params: { triggerId: a.triggerId, name: a.name } }),

  // Functions lifecycle
  // Only a real boolean (or the exact strings a lax host sends) says which way;
  // anything else reaches the executor as undefined and is refused (FN-13).
  toggle_ai_function: (a) => ({
    action: 'TOGGLE_AI_FUNCTION',
    params: {
      functionId: a.functionId,
      name: a.name,
      active: a.active === true || a.active === 'true' ? true : a.active === false || a.active === 'false' ? false : undefined,
    },
  }),
  delete_ai_function: (a) => ({ action: 'DELETE_AI_FUNCTION', params: { functionId: a.functionId, name: a.name } }),
  delete_cron_job: (a) => ({ action: 'DELETE_CRON_JOB', params: { jobId: a.jobId, name: a.name } }),

}

const FIX_TARGET_TO_ACTION: Record<string, AIAction['action']> = {
  auth: 'FIX_AUTH',
  api: 'FIX_API',
  table: 'FIX_TABLE',
  deploy: 'FIX_DEPLOY',
  realtime: 'FIX_REALTIME',
  storage: 'FIX_STORAGE',
  integration: 'FIX_INTEGRATION',
  workflow: 'FIX_WORKFLOW',
}

/**
 * Pre-flight argument validation. Runs BEFORE the user-visible tool_start
 * event, so a malformed model call (e.g. fix_backend without a tableName) is
 * caught privately — the model receives a corrective tool response and the
 * user never sees a misleading "Repairing X — tableName is required" line in
 * their chat. This is the standard funded-platform pattern: the model gets to
 * iterate against the validator in private; users only see real work.
 */
/**
 * Calls that act on a table that must already exist. Given a missing one, the
 * executor's dependency resolver creates it first (resolveDependencies in
 * minimal-executor.ts), with columns it guesses from the name. So a typo made a
 * stray table, and generate_api, which the protected-production gate does not
 * stop because it changes no schema of its own, created tables on a protected
 * production: a blueprint's create_table steps were refused there and its
 * generate_api steps built each table anyway, on main, unapproved.
 */
const NEEDS_EXISTING_TABLE: ReadonlySet<string> = new Set([
  'add_column', 'generate_api', 'create_index', 'rename_column', 'add_constraint',
])

/**
 * A tool an answer sends its reader to, as that reader calls it: the brain's
 * own name for Backenly's model (ctx.vocabulary 'brain'), and otherwise the
 * call a coding agent makes on the public MCP surface.
 */
function toolFor(ctx: Pick<ToolDispatchContext, 'vocabulary'>, brain: string, agent: string): string {
  return ctx.vocabulary === 'brain' ? brain : agent
}

/** How many rows a branch's data copy brought over, and from how many tables: "13 rows from 5 tables". */
function copiedRowsLine(rowsCopied: Record<string, number> | null | undefined): string {
  const counts = Object.values(rowsCopied ?? {})
  const rows = counts.reduce((sum, n) => sum + n, 0)
  return `${rows} row${rows === 1 ? '' : 's'} from ${counts.length} table${counts.length === 1 ? '' : 's'}`
}

/**
 * How the reader of a refusal creates a table that does not exist yet.
 * `takesBranch`: the refused call takes a branchId (set_rls), so it can follow
 * the table onto the branch it was made on.
 */
function createTableFirst(ctx: Pick<ToolDispatchContext, 'vocabulary'>, takesBranch = false): string {
  return toolFor(
    ctx,
    ' If it is a new table, create it first with create_table.',
    ' If it is a new table, create it first with apply_migration { sql: "CREATE TABLE …" } (with a branchId where ' +
      `production is protected), then send this call again${takesBranch ? ', with that branchId if you used one' : ''}.`,
  )
}

/**
 * Refuse a create_table of a table that exists, or a NEEDS_EXISTING_TABLE call
 * on one that does not, with the wording apply_migration uses. Reads the
 * catalog through the same helper apply_migration does, on the database in the
 * project's region, so the doors cannot disagree.
 */
async function tableExistencePreflight(
  name: string,
  args: Record<string, unknown>,
  ctx: Pick<ToolDispatchContext, 'projectId' | 'vocabulary'>,
): Promise<ToolResult | null> {
  const { projectId } = ctx
  const raw = String(args.tableName ?? '').trim()
  // No name: the executor's own "table name is required" answers that.
  if (!raw) return null
  // create_table lowercases the name it creates; add_column uses it as given.
  const table = name === 'create_table' ? raw.toLowerCase() : raw
  const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
  const { existingTables } = await import('@/lib/mcp/apply-migration')
  const schema = getWorkspaceDatabaseNames(projectId).postgresSchema
  const exists = (await existingTables(projectId, schema, [table])).has(table)

  if (name === 'create_table' && exists) {
    return {
      ok: false,
      code: 'TABLE_EXISTS',
      summary:
        `Table ${table} already exists, so create_table would change nothing. Nothing was created. ` +
        `To add columns use ${toolFor(ctx, 'add_column', 'apply_migration { sql: "ALTER TABLE … ADD COLUMN …" }')}; ` +
        `get_table_schema shows what ${table} has now.`,
    }
  }
  if (NEEDS_EXISTING_TABLE.has(name) && !exists) {
    const suggestion = await closestTableName(projectId, schema, table)
    return {
      ok: false,
      code: 'TABLE_NOT_FOUND',
      summary:
        `There is no table ${table} in this project, so ${name} cannot run. Nothing was changed.` +
        (suggestion ? ` Did you mean ${suggestion}?` : '') +
        createTableFirst(ctx),
    }
  }
  return null
}

/**
 * The calls that set a security rule. Without a branchId both install it on
 * production's tables; with one, set_rls stages it on that branch instead
 * (stageOnBranchInstead), and this preflight never sees it.
 */
const RULE_TOOLS: ReadonlySet<string> = new Set(['set_rls', 'add_rls'])

/**
 * Refuse a rule whose table, or a table its EXISTS reads, production does not
 * have: naming the open branch that has it, and how the rule gets on
 * (lib/branches/unmerged-tables.ts), or, where no branch has the table either,
 * as a table that does not exist, as the other schema calls say it. Null when
 * every table is on production, or when the catalog could not be read: then
 * the executor decides as it always has.
 */
async function ruleTablesPreflight(
  name: string,
  args: Record<string, unknown>,
  ctx: Pick<ToolDispatchContext, 'projectId' | 'vocabulary'>,
): Promise<ToolResult | null> {
  const { projectId } = ctx
  const table = typeof args.tableName === 'string' ? args.tableName.trim() : ''
  // No name: the executor's own "table/tableName is required" answers that.
  if (!table) return null
  const { whereTablesAre, tablesReadByExists, rulePredicates, mergeFirstRefusal } = await import('@/lib/branches/unmerged-tables')
  const read = tablesReadByExists(rulePredicates(args))
  const places = await whereTablesAre(projectId, [table, ...read])
  if (!places) return null

  if (places.onBranch.size > 0) {
    return { ok: false, code: 'TABLE_ON_UNMERGED_BRANCH', summary: mergeFirstRefusal(name, table, places.onBranch) }
  }
  if (places.nowhere.includes(table)) {
    const { getWorkspaceDatabaseNames } = await import('@/lib/services/databaseProvisioning')
    const suggestion = await closestTableName(projectId, getWorkspaceDatabaseNames(projectId).postgresSchema, table).catch(() => null)
    return {
      ok: false,
      code: 'TABLE_NOT_FOUND',
      summary:
        `There is no table ${table} in this project, so ${name} cannot run. Nothing was changed.` +
        (suggestion ? ` Did you mean ${suggestion}?` : '') +
        createTableFirst(ctx, true),
    }
  }
  return null
}

/**
 * The existing table whose name is closest to `wanted` (edit distance ≤ 2, or a
 * case-only difference), read in the project's region like existingTables: the
 * home database holds no regional project's tables, so it would never suggest one.
 */
async function closestTableName(projectId: string, schema: string, wanted: string): Promise<string | null> {
  const { workspaceRawClient } = await import('@/lib/data-plane/regional')
  const db = await workspaceRawClient(projectId)
  const rows = await db.$queryRawUnsafe<Array<{ table_name: string }>>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
    schema,
  )
  const target = wanted.toLowerCase()
  let best: { name: string; distance: number } | null = null
  for (const { table_name } of rows) {
    const d = editDistance(target, table_name.toLowerCase())
    if (d <= 2 && (!best || d < best.distance)) best = { name: table_name, distance: d }
  }
  return best?.name ?? null
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = up
    }
  }
  return prev[b.length]
}

function preflightValidate(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolDispatchContext,
): ToolResult | null {
  switch (name) {
    case 'fix_backend': {
      const target = typeof args.target === 'string' ? args.target : ''
      if (!target) {
        return { ok: false, summary: 'fix_backend requires `target` (auth|api|table|deploy|realtime|storage|integration|workflow).' }
      }
      // Targets that act on a SPECIFIC resource must name that resource.
      // 'auth' / 'deploy' / 'storage' are project-scoped and need no tableName.
      const needsTable = new Set(['table', 'api', 'realtime', 'workflow'])
      if (needsTable.has(target) && !args.tableName) {
        return {
          ok: false,
          summary:
            `fix_backend(target="${target}") needs a tableName. ` +
            `Either pass tableName, or — if no table is broken — use create_table / generate_api / enable_realtime to BUILD instead of fix_backend.`,
        }
      }
      // ── In-turn gate ──────────────────────────────────────────────────
      // If this same turn just created the table, fix_backend on it is the
      // "repair what I just built" anti-pattern: the model saw run_test fail
      // (usually a 42501 RLS-denied, which is correct behaviour) and concluded
      // the table is broken. It is not.
      const tn = typeof args.tableName === 'string' ? args.tableName : ''
      if (tn && ctx.createdThisTurn?.has(tn)) {
        return {
          ok: false,
          summary:
            `fix_backend rejected: \`${tn}\` was created in this same turn. ` +
            `If run_test's list or get returned 401/403/permission_denied (Postgres code 42501), that is RLS doing its job — the table is healthy and the API is wired. ` +
            `If run_test's create failed, its summary names the cause: report it in a truthful finish summary rather than rebuilding the table.`,
        }
      }
      return null
    }
    case 'create_table': {
      // `users` is platform-managed: enable_auth creates and owns it (email,
      // password hash, sessions). A hand-rolled users table shadows it, gets
      // RLS/realtime applied to the auth surface, and splits identity across
      // two tables. The blueprint validator already renames users → profiles;
      // this guard closes the same hole on the agent-loop path.
      const tn = String(args.tableName ?? '').trim().toLowerCase()
      if (tn === 'users') {
        return {
          ok: false,
          summary:
            toolFor(
              ctx,
              'create_table rejected: `users` is platform-managed — enable_auth creates and owns it. ',
              'A `users` table cannot be created: it is platform-managed — auth { action: "enable" } creates and owns it. ',
            ) +
            'Create a `profiles` table for extra identity fields (name, role, avatar_url, …) with a unique user_id uuid column instead, ' +
            'and tell the user their users table maps to auth + profiles.',
        }
      }
      return null
    }
    case 'generate_function': {
      // An agent reaches this through functions { action: "create" }.
      const create = toolFor(ctx, 'generate_function', 'functions { action: "create" }')
      const validTriggers = ['on_signup', 'on_insert', 'on_update', 'on_delete', 'http', 'manual'] as const
      const rawTrigger = args.trigger === undefined || args.trigger === null ? '' : String(args.trigger).trim()
      const trigger = (rawTrigger || 'http').toLowerCase()
      if (!validTriggers.includes(trigger as (typeof validTriggers)[number])) {
        const soundsTimeBased = /cron|schedul|timer|interval|periodic|hourly|daily|weekly|monthly|every|time/i.test(rawTrigger)
        return {
          ok: false,
          code: 'INVALID_ARGUMENT',
          summary:
            `${create} rejected: unknown \`trigger\` "${rawTrigger}". ` +
            `Valid triggers are: ${validTriggers.join(' | ')}.` +
            (soundsTimeBased
              ? ` For recurring or time-based work, use \`${toolFor(ctx, 'create_cron_job', 'functions { action: "schedule" }')}\` instead.`
              : ''),
        }
      }
      const dbEvents = new Set(['on_insert', 'on_update', 'on_delete'])
      if (dbEvents.has(trigger) && !(typeof args.table === 'string' && args.table.trim())) {
        return {
          ok: false,
          summary:
            `${create} with trigger "${trigger}" needs a \`table\` — the table whose row ` +
            `${trigger.replace('on_', '')} events fire the function. Pass the table name, or use ` +
            `trigger="http" for a callable endpoint / trigger="on_signup" for a signup hook.`,
        }
      }
      const desc = typeof args.description === 'string' ? args.description.trim() : ''
      if (desc.length < 12) {
        return {
          ok: false,
          summary: `${create} needs a concrete \`description\` (≥12 chars) of what the function should do — name the tables and integrations it touches.`,
        }
      }
      return null
    }
    case 'create_trigger': {
      // A webhook trigger posts every matching row to webhookUrl. The schema's
      // `required` cannot say "required when kind is webhook", so it is checked
      // here, before anything is stored or shown as started: without it the
      // trigger was created calling `undefined` and every later write logged a
      // dead delivery. https only, because the body is the row itself. Whether
      // the address may be contacted at all is the outbound guard's decision,
      // made when the trigger is stored and again on every delivery.
      if (args.kind !== 'webhook') return null
      const url = typeof args.webhookUrl === 'string' ? args.webhookUrl.trim() : ''
      if (/^https:\/\//i.test(url)) return null
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        summary: url
          ? `create_trigger(kind="webhook") needs an https:// \`webhookUrl\`, and "${url.slice(0, 200)}" is not one. Nothing was created.`
          : 'create_trigger(kind="webhook") needs a `webhookUrl` — the https:// endpoint each matching row is posted to. ' +
            `Nothing was created. Pass it, or use ${toolFor(ctx, 'create_webhook', 'webhooks { action: "create" }')} for a signed row webhook.`,
      }
    }
    default:
      return null
  }
}

/**
 * A typed schema call on the turn's preview branch: written as SQL and applied
 * as a branch migration, which logs it for the merge. Its events name the
 * branch, so nothing reads it as a change to production.
 */
async function buildOnBranch(name: string, args: Record<string, unknown>, ctx: ToolDispatchContext, title: string): Promise<ToolResult> {
  const branch = ctx.buildBranch!
  ctx.onToolEvent?.({ phase: 'start', tool: name as ToolName, title: `${title} on a preview branch` })
  // Logged with this call's agent key, as a staged rule is (stageOnBranchInstead).
  const r = await branch.apply(name, args, { apiKeyId: ctx.apiKeyId ?? null })
  const where = branch.current ? ` on preview branch "${branch.current.name}"` : ''
  ctx.onToolEvent?.({ phase: r.ok ? 'done' : 'fail', tool: name as ToolName, title: `${title}${where}`, detail: r.summary })
  if (r.ok && name === 'create_table' && typeof args.tableName === 'string') ctx.createdThisTurn?.add(args.tableName)
  return { ok: r.ok, summary: r.summary, ...(r.code ? { code: r.code } : {}), ...(r.data ? { data: r.data } : {}) }
}

/**
 * A call staged on a preview branch instead of applied to production, or null
 * when this call is not one: set_rls or deploy_code with a branchId (or
 * add_rls, which backend_chat's plans send), and, on a protected production,
 * backend_chat's set_rls and add_rls, which stage on its turn's branch so they
 * ride the one merge a person approves (lib/branches/build-branch.ts). Its
 * events name the branch, so nothing reads it as a change to production.
 */
async function stageOnBranchInstead(name: string, args: Record<string, unknown>, ctx: ToolDispatchContext, title: string): Promise<ToolResult | null> {
  const { stepKindOf, branchIdOf, stageOnBranch } = await import('@/lib/branches/staged-steps')
  const kind = stepKindOf(name)
  if (!kind) return null
  const branchId = branchIdOf(args)
  let stage: (() => Promise<ToolResult>) | null = null
  let where = 'a preview branch'
  if (branchId) {
    const { currentAttribution } = await import('@/lib/changes/attribution')
    const who = { userId: ctx.userId ?? '', apiKeyId: ctx.apiKeyId ?? currentAttribution()?.apiKeyId ?? null }
    stage = () => stageOnBranch(ctx.projectId, branchId, name, args, who)
  } else if (ctx.agentSurface && ctx.buildBranch && kind === 'rls') {
    const { isProductionProtected } = await import('@/lib/branches/protection')
    if (!(await isProductionProtected(ctx.projectId))) return null
    const branch = ctx.buildBranch
    stage = () => branch.stage(name, args, { apiKeyId: ctx.apiKeyId ?? null })
    if (branch.current) where = `preview branch "${branch.current.name}"`
  }
  if (!stage) return null
  ctx.onToolEvent?.({ phase: 'start', tool: name as ToolName, title: `${title} on ${where}` })
  const r = await stage()
  const on = (r.data as { branch?: { name?: string } } | undefined)?.branch?.name
  ctx.onToolEvent?.({ phase: r.ok ? 'done' : 'fail', tool: name as ToolName, title: `${title}${on ? ` on preview branch "${on}"` : ''}`, detail: r.summary })
  return { ok: r.ok, summary: r.summary, ...(r.code ? { code: r.code } : {}), ...(r.data ? { data: r.data } : {}) }
}

/**
 * An agent's change to a protected production's access rules or function code,
 * parked for a person with its exact arguments (lib/branches/live-change-request.ts).
 * Nothing on production changes; the answer names the request and the branch
 * that would carry the change instead.
 */
async function parkLiveChangeCall(name: string, args: Record<string, unknown>, ctx: ToolDispatchContext, title: string): Promise<ToolResult> {
  const { parkLiveChange } = await import('@/lib/branches/live-change-request')
  const { currentAttribution } = await import('@/lib/changes/attribution')
  const r = await parkLiveChange(
    { projectId: ctx.projectId, userId: ctx.userId, apiKeyId: ctx.apiKeyId ?? currentAttribution()?.apiKeyId ?? null },
    name,
    { ...args },
  )
  ctx.onToolEvent?.({ phase: r.ok ? 'done' : 'fail', tool: name as ToolName, title: `${title}: waits for a person`, detail: r.summary })
  return {
    ok: r.ok,
    summary: r.summary,
    ...(r.code ? { code: r.code } : {}),
    ...(r.needsUser ? { needsUser: true } : {}),
    ...(r.data ? { data: r.data } : {}),
  }
}

export async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolDispatchContext,
): Promise<ToolResult> {
  const title = humanTitle(name, args)

  // ── Pre-flight: catch malformed tool calls before they leak to the user ──
  // The LLM occasionally fires fix_backend(target='table') without a tableName.
  // Emitting "Repairing table" to the user before the executor rejects the
  // call is misleading — the user sees a "repair" attempt that never had a
  // chance of running. Validate first, return silently, let the model retry.
  const preflight = preflightValidate(name, args, ctx)
  if (preflight) return preflight

  // ── Staged on a preview branch instead of applied ──────────────────────────
  // set_rls and deploy_code with a branchId, from any door, and backend_chat's
  // row security on a protected production: made on the branch and logged for
  // its merge, which replays them on production after a person approves it
  // (lib/branches/staged-steps.ts). Production is untouched.
  const staged = await stageOnBranchInstead(name, args, ctx, title)
  if (staged) return staged

  // ── enable_teams with a branchId: built on that preview branch ─────────────
  // Its tables as the branch's migration and its rules staged for the merge,
  // from any door (lib/branches/teams-branch.ts). Production is untouched.
  if (name === 'enable_teams' && typeof args.branchId === 'string' && args.branchId.trim()) {
    const { stageTeamsOnBranch } = await import('@/lib/branches/teams-branch')
    const { currentAttribution } = await import('@/lib/changes/attribution')
    ctx.onToolEvent?.({ phase: 'start', tool: name as ToolName, title: `${title} on a preview branch` })
    const r = await stageTeamsOnBranch(ctx.projectId, args.branchId.trim(), {
      userId: ctx.userId ?? '',
      apiKeyId: ctx.apiKeyId ?? currentAttribution()?.apiKeyId ?? null,
    })
    ctx.onToolEvent?.({ phase: r.ok ? 'done' : 'fail', tool: name as ToolName, title, detail: r.summary })
    return { ok: r.ok, summary: r.summary, ...(r.code ? { code: r.code } : {}), ...(r.data ? { data: r.data } : {}) }
  }

  // ── A rule without a branch goes on production's tables ───────────────────
  // set_rls and add_rls sent without a branchId install on production. Asked
  // for a table only an open branch has (or an EXISTS reading one), the rule
  // was refused "not a table in this project. Tables available: ." (production
  // QA, 2026-11-30). Refused here instead, before any change opens and before
  // a protected production puts it to a person, naming the branch, and the
  // set_rls with its branchId that stages the rule there for the merge.
  if (RULE_TOOLS.has(name)) {
    const refusal = await ruleTablesPreflight(name, args, ctx)
    if (refusal) return refusal
  }

  // ── Protected production: an agent changes the schema on a branch ─────────
  if (ctx.agentSurface) {
    const { GATED_SCHEMA_TOOLS, isProductionProtected, branchRequired, liveChangeWaits } = await import('@/lib/branches/protection')
    if (GATED_SCHEMA_TOOLS.has(name) && !ctx.firstBuild && (await isProductionProtected(ctx.projectId))) {
      // backend_chat builds it on its turn's preview branch, for one merge a
      // person approves (lib/branches/build-branch.ts).
      if (ctx.buildBranch) return await buildOnBranch(name, args, ctx, title)
      const refusal = branchRequired(`${name}${args.tableName ? ` on "${String(args.tableName)}"` : ''}`)
      // Teams are not SQL an agent writes: they have a branch form of their own.
      const hint = name === 'enable_teams'
        ? 'Create one with branch { "action": "create", "name": "teams" }, then send auth { "action": "enable_teams", ' +
          '"branchId": "<id>" }: the teams tables and their rules are built there, test them through the branch\'s ' +
          'preview endpoint, then branch { "action": "merge", "branchId": "<id>" } to request the merge.'
        : refusal.hint
      return { ok: false, summary: `${refusal.error} ${hint}`, code: refusal.code }
    }
    // Its access rules and function code wait for a person: the exact call is
    // parked, and a person's approval runs it verbatim, without this flag.
    if (await liveChangeWaits(name, args, ctx)) return await parkLiveChangeCall(name, args, ctx, title)
    // A repair that rewrites a protected production's schema, row security or
    // function code (fix_backend table recreates a table and its rules, auth the
    // users table, workflow applies rules, api writes generated endpoints, and
    // deploy may run api and auth, then publishes through readiness's fixes,
    // which install rules before the publish asks to confirm) is not an agent's
    // to run there either (HELD_REPAIRS). What Backenly found is fixed through
    // resolve_finding, which puts the fix where a person approves it, or built
    // on a preview branch and merged.
    const { HELD_REPAIRS } = await import('@/lib/branches/protection')
    if (name === 'fix_backend' && HELD_REPAIRS.has(String(args.target ?? '')) && (await isProductionProtected(ctx.projectId))) {
      return {
        ok: false,
        code: 'APPROVAL_REQUIRED',
        summary:
          `fix_backend { target: "${String(args.target)}" } was not run: it rewrites production's schema, row ` +
          `security or function code, and this project's production is protected, so a repair a coding agent asks ` +
          `for waits for a person. resolve_finding puts the fix for a problem Backenly found in the Review Queue on ` +
          `the Autonomy page, where a person approves it; a schema change is built on a preview branch and merged` +
          `${String(args.target) === 'deploy' ? ', and deploy { action: "deploy" } asks a person to publish' : ''}.`,
      }
    }
    // A step on a table only the turn's branch has cannot run on production
    // before the merge brings the table there: it is saved to run after it.
    // Row security is not among them (AFTER_MERGE_TOOLS): it was staged on the
    // turn's branch above, where a table its EXISTS reads is as well, and it
    // rides the merge itself.
    if (ctx.buildBranch && typeof args.tableName === 'string' && args.tableName) {
      const { AFTER_MERGE_TOOLS } = await import('@/lib/branches/build-branch')
      if (
        AFTER_MERGE_TOOLS.has(name) &&
        (await isProductionProtected(ctx.projectId)) &&
        (await ctx.buildBranch.onlyOnBranch(args.tableName))
      ) {
        return ctx.buildBranch.defer({ label: title, tool: name, args })
      }
    }
  }

  // ── The table a schema call names must be in the state it assumes ─────────
  // apply_migration's rule (checkPlan), on the typed doors too: create_table of
  // an existing table changed nothing and answered "Created", and add_column on
  // a missing table CREATED it, so a typo made a stray one-column table while
  // the agent believed it had changed the real one (DB-06). generate_api,
  // create_index, rename_column and add_constraint made the same stray table,
  // and generate_api made it past the protected-production gate
  // (NEEDS_EXISTING_TABLE). Internal callers of the executor (auto-wiring)
  // keep their idempotent create.
  if (name === 'create_table' || NEEDS_EXISTING_TABLE.has(name)) {
    const refusal = await tableExistencePreflight(name, args, ctx)
    if (refusal) return refusal
  }

  ctx.onToolEvent?.({ phase: 'start', tool: name as ToolName, title })

  const finalize = (r: ToolResult): ToolResult => {
    ctx.onToolEvent?.({
      phase: r.ok ? 'done' : 'fail',
      tool: name as ToolName,
      title,
      detail: r.summary,
    })
    return r
  }

  try {
    // ── Read ──────────────────────────────────────────────────────────────
    if (name === 'read_backend_state') {
      const proof = await collectProof(ctx.projectId)
      return finalize({
        ok: true,
        summary: clip(formatProof(proof)),
        data: {
          tables: proof.tables,
          apis: proof.apis?.map(a => `${a.method} ${a.path}`),
          authEnabled: proof.authEnabled,
          authProviders: proof.authProviders,
          buckets: proof.buckets,
          rlsPolicies: proof.rlsPolicies,
          integrations: proof.integrations,
          realtimeTables: proof.realtimeTables,
          nothingBuilt: proof.nothingBuilt,
        },
      })
    }

    // ── Read: agent workflow primer ───────────────────────────────────────
    if (name === 'get_instructions') {
      const pid = ctx.projectId
      // The project's own API address: its region's, for a project outside the home region.
      const { projectApiOrigin } = await import('@/lib/data-plane/regional')
      const apiOrigin = await projectApiOrigin(pid, publicOrigin())
      const base = `${apiOrigin}/api/v1/${pid}`
      // The REST API: tables in PostgREST's grammar. /db under the base is
      // deprecated, kept for existing apps (lib/api/v1/deprecation.ts).
      const rest = `${apiOrigin}/api/v2/${pid}`
      // ── Every tool named below MUST be one the manifest advertises ───────────
      //
      // This guide used to instruct agents to call `get_backend_metadata`,
      // `get_table_schema`, `list_tables`, `create_table`, `add_column`,
      // `create_index`, `add_rls`, `create_trigger`, `db_query`, `get_metrics`,
      // `get_errors`, `get_readiness`, `get_deploy_status`, `create_cron_job`,
      // `enable_teams` and `connect_frontend`. It was written before the 26→1
      // read-tool collapse and never updated.
      //
      // Those names still DISPATCH, which is why the drift went unnoticed
      // internally — but an MCP host can only call what the manifest advertises,
      // so from the agent's side they simply do not exist. It read a "Golden
      // rule: get_backend_metadata → get_table_schema before you write" that was
      // impossible to follow, in a document whose whole purpose is to stop it
      // guessing. Reported from a real session on 2026-07-22.
      //
      // MCP_SURFACE in lib/mcp/catalog.ts is the source of truth for this list,
      // and mcp-instructions-conformance.test.ts fails the build if this guide
      // names anything outside it.
      const guide = [
        '# Working with this Backenly backend (for coding agents)',
        '',
        'Backenly is an autonomous backend. You describe intent; it manages the backend safely. Follow this workflow so you never guess.',
        '',
        '## 1. Ground yourself (always, before acting)',
        '- `read_backend_state` with NO arguments — the grounding overview: tables, APIs, auth, storage, RLS.',
        '- `read_backend_state { section: "schema" }` — every table with record counts + all foreign-key relationships. Record counts reveal one-to-many joins (use COUNT(DISTINCT …), never a naive COUNT(*) over a join).',
        '- `get_table_schema { tableName }` — BEFORE any query/insert/migration on a table. Columns (type/nullable/default/PK), foreign keys, indexes, CHECK constraints WITH THEIR EXACT ALLOWED VALUES, triggers, and the live RLS policies. Reading this is what stops a write failing on a constraint you could have seen.',
        '- Other sections: `tables`, `apis`, `functions`, `rls`, `triggers`, `keys`, `users`, `buckets`, `files`, `cron`, `env`, `integrations`, `apps`, `webhooks`, `deliveries`, `metrics`, `errors`, `usage`, `deploy`, `readiness`, `findings`, `incidents`, `autonomy`, `maintenance`, `realtime`.',
        '',
        '## 2. Build',
        '- **Building an app?** Design its whole data model before writing any of it: every table its features need, with foreign keys, CHECKs and indexes. Send it as ONE `apply_migration`, parents first; it lands as one governed, verified, reversible change, with REST and row-level security on every table. Then `storage { action: "create_bucket" }` for each kind of upload, with `uploads: "signed_in"` where the app\'s users upload (profile photos, attachments), `auth { action: "enable" }`, and realtime on the tables that update live. A table at a time, or the app described to `backend_chat`, takes many more calls to reach the same backend.',
        '- On a project whose production is protected, `apply_migration` without a `branchId` is refused with BRANCH_REQUIRED: build the schema on a branch (below) and merge it. The exception is the first build of an empty project, when its owner has let it go live: then send the whole data model as one `apply_migration` without a `branchId`, and the new tables\' rules with `set_rls`. `set_rls` and `functions { action: "deploy_code" }` take a `branchId` too, and ride the same merge; without one, they, `functions { action: "create" }` and `functions { action: "schedule" }` wait for a person (`status: "awaiting_approval"`) instead of changing production. `backend_chat` builds on a branch of its own.',
        '- `apply_migration { sql }` for schema. Ordinary PostgreSQL DDL: CREATE TABLE, ALTER TABLE ADD COLUMN / RENAME COLUMN / ADD CONSTRAINT, CREATE INDEX, and CREATE EXTENSION for an extension on Backenly\'s allowlist, such as pg_trgm for fast ILIKE and similarity search or citext (`read_backend_state { section: "schema" }` lists them). An extension is installed for the whole database, so every project on it can use it, and it is never removed. Multiple statements, semicolon-separated. Your DDL is applied AS WRITTEN — declared NOT NULL, DEFAULT and nullability are honoured exactly. Every table also gets `id`, `"createdAt"`, `"updatedAt"` (camelCase) and `"deleted_at"`; a declared `id`, `created_at` or `updated_at` is skipped in their favour and reported, so order by `"createdAt"`.',
        '- One tool per dashboard section, each with an `action`: `auth`, `storage`, `functions`, `realtime`, `integrations`, `monitoring`, `autonomy`, `webhooks`, `deploy`, `connect`. Each tool\'s description lists its actions and the arguments they need, e.g. `auth { action: "enable" }`, `storage { action: "create_bucket", bucketName }`, `integrations { action: "connect", integrationId, apiKey }`.',
        '- `set_rls` for row-level security as exact SQL; `generate_types` for TypeScript types after a schema change.',
        '- `backend_chat { message }` for anything you would rather describe than specify ("add likes and comments to posts"), or that no tool above covers. The brain plans, executes and verifies, and draws AI credits. A call answers within about 45 s; a request that takes longer keeps running and answers `status: "running"` with a run id, and `backend_chat { message: "status" }` waits for it and returns its result. Whenever an answer carries `next`, the request is not finished: make that call.',
        '- **Unsure about a migration? Stage it.** `branch { action: "create", name: "add-payments" }` clones this project\'s schema into an isolated PostgreSQL schema; it starts EMPTY unless you pass `includeData: true`. Build against it with `apply_migration { sql, branchId }`, `set_rls { …, branchId }` and `functions { action: "deploy_code", …, branchId }`, `branch { action: "diff", branchId }` to see exactly what would land, then `branch { action: "merge", branchId }`, which a person approves: it replays the statements, then the row security, then the functions, as one governed change. `branch { action: "list" }` for ids. Up to 5 active. `branch { action: "discard", branchId }` drops a branch at once; production is untouched.',
        '- A table is served over REST as soon as it exists — exposure is derived from the live catalog, so there is no separate "generate the API" step, and no tool for one. If you are looking for something to call after creating a table: there is nothing to call.',
        '',
        '## 3. Data',
        '- `run_query { sql }` — read-only SQL over this project\'s schema: joins, GROUP BY, aggregates, window functions, CTEs, EXPLAIN. Tables are already in scope (`SELECT * FROM posts`, not `workspace_x.posts`). One statement per call; results capped (default 200, max 1000) with `truncated` telling you if more exist; password/token/key columns come back as `[redacted]`. It cannot write and cannot read another project\'s data. System catalogs (`pg_*`, `information_schema`) are refused — they are instance-wide, not per-project; use `get_table_schema` instead.',
        '- `db_insert { table, row }`, `db_update { table, filter, patch }`, `db_delete { table, filter }` — operate as the project owner and bypass end-user RLS, for seeding and maintenance. Filters are column→value maps; operators: $gt,$gte,$lt,$lte,$ne,$in,$contains,$ilike. update/delete REQUIRE a non-empty filter.',
        '- Respect foreign keys: insert parent rows first (`get_table_schema` shows the FK targets).',
        '',
        '## 4. The runtime API (the app you build)',
        `- Base URL: \`${base}\` (auth, functions, storage, realtime). Tables over REST: \`${rest}/<table>\`.`,
        '- Header `x-api-key: <project key>` on every call. Get one with `connect { action: "create_api_key", description: "web app" }`. A Backenly project key starts `proj_live_` (publishable, RLS-bound, the default) or `svc_live_` (service role, server-side only, which a person creates in Settings → API keys). `sk_live_` is Stripe\'s secret-key prefix; only keys Backenly issued before it adopted these prefixes start with it, and they keep working.',
        '- **Never use your own MCP key (`mcp_live_…`) here.** It drives these tools only. The runtime API refuses it from anywhere, browser or server, with `MCP_KEY_IN_APP`, so an app built on it does not work and ships a credential that can change the backend.',
        '- **The project key is SAFE IN A BROWSER BUNDLE.** It identifies the project, it is not a user. On its own it can only read what your SELECT policies make public, and every write is refused until you also send `X-User-Token`. It is the equivalent of a publishable/anon key — ship it in your frontend. The key you must NEVER ship is a SERVICE-ROLE key, which bypasses RLS entirely; one sent from a browser is refused with `SERVICE_ROLE_IN_BROWSER`. An app with no end-user sign-in that must write does it in a Backenly function or its own server, never by shipping a service-role key.',
        '- End-user auth: `POST /auth/signup` and `POST /auth/signin` → `{ token }`. Send that token as header **`X-User-Token: <token>`** on data calls — RLS then scopes rows to that user. (An API key alone is NOT a user; owner writes without a user token are correctly denied on own-rows tables.)',
        '- **Tables: the REST API is `/api/v2/<projectId>/<table>`, in PostgREST\'s grammar**, or `@backenly/sdk` from JavaScript. `GET ?select=*,author(*)&price=gte.100&order=createdAt.desc&limit=20`, `POST` a row or an array of rows, `PATCH ?id=eq.<id>`, `DELETE ?id=eq.<id>`; `/api/v2/<projectId>/<table>/<id>` addresses one row. Same key, same `X-User-Token`, same RLS. A DELETE there removes the row; the SDK\'s `delete()` sets `"deleted_at"` and keeps it.',
        '- `/db/<table>` under the base URL is deprecated: it is kept for existing apps, and every response says so (a `Deprecation` header and a `Link` to the same table on `/api/v2`). Do not build new code on it.',
        '- Functions: `GET/POST /fn/<name>`. Function names are normalised to lowercase kebab-case (`list_products` deploys as `list-products`); `read_backend_state { section: "functions" }` gives each one\'s exact `url`.',
        // Spelled out because the bucket-scoped shape (/storage/{bucket}/upload)
        // is what several other platforms use, and guessing it produced four
        // straight 404s that read as "storage has no runtime". A bucket is a
        // PARAMETER here, never a path segment.
        '- **Storage — buckets are a parameter, not a path segment.** There is no `/storage/<bucket>/…` route. The real endpoints: `POST /storage/upload` (multipart: `file`, `bucket`, `path`, `isPublic`) · `POST /storage/signed-upload` `{ filename, contentType, contentLength, bucket?, path? }` for direct-to-S3 (`bucket` defaults to `videos` here, not `default`) · `POST /storage/confirm-upload` `{ fileId }` after a signed upload · `POST /storage/upload-multipart` for large files · `GET /storage/files?bucket=&prefix=` · `GET|DELETE /storage/files/<fileId>`. Works on an unpublished project. A signed-in user uploads only into a bucket whose uploads are signed_in, or listed:<table>.<column> when that table has a row for them (otherwise UPLOADS_SERVER_ONLY or UPLOADS_LISTED_ONLY); a service-role key uploads into any bucket. Create each bucket before the app uploads into it: an upload creates only the default bucket, or, from your server, the bucket it names.',
        '- Any /api/v1 path with no handler answers with JSON `{ error, code: "ROUTE_NOT_FOUND", availableRoutes }` — if you get one, the response names the routes that do exist. Never retry the same shape.',
        '',
        '## 5. Operations that need a human (and how to get them done)',
        '- These never execute directly. Ask for them with their domain tool and the exact call is parked for a human on the project\'s Autonomy page: `deploy { action: "deploy" }`, `deploy { action: "rollback" }`, `functions { action: "delete" }`, `storage { action: "delete_bucket" }`, `connect { action: "revoke_api_key" }` and the others each tool\'s description marks. The response carries an `approval` id; poll `check_approval { id }` until it reports executed or rejected. Once approved, the call you sent runs verbatim.',
        '- To drop a table, send `apply_migration` a lone `DROP TABLE <name>`; to drop a column, `ALTER TABLE <name> DROP COLUMN <column>` (on a protected production, on a branch you then merge). Either waits for a person before it reaches production, and uses no AI credits. `branch { action: "discard", branchId }` drops a branch at once. Truncating a table has no tool of its own: describe it to `backend_chat`, which parks it the same way.',
        '- The operation DOES happen — a human just confirms it first. You can request it; you cannot approve it.',
        '- **Every change is governed**, whoever made it: Backenly takes a checkpoint first, applies it, then runs protected verification you cannot skip or change. A change that fails verification is recovered automatically when that is provably lossless, and otherwise waits for a person. The `change` in an apply_migration response says which (its status is healthy, recovered, awaiting approval or needing a person), with the reason.',
        '- `deploy { action: "changes" }` lists changes and how each ended. To ask for the state before one, `deploy { action: "revert_change", changeId }`: a person approves it, and sees exactly what it would set aside first. You cannot run or approve a restore yourself.',
        '- A migration stops at the first statement that fails. On production, Backenly then restores the state before it when that loses nothing: `rolledBack` lists what was undone, so fix the failing statement and send the whole migration again. Otherwise what ran stays in effect (`applied`) and a person decides: do not replay it. On a branch nothing is undone: fix the failing statement and send only `remaining`.',
        '',
        '## 6. Ship',
        '- `read_backend_state { section: "readiness" }` first — the behavioural + security scorecard, with the exact blockers. Publishing runs this gate anyway and refuses on blockers, so reading it first saves a round trip.',
        '- To publish: `deploy { action: "deploy" }` → approval id → `check_approval`.',
        '- `read_backend_state { section: "deploy" }` for current state.',
        '- Your backend is fully usable BEFORE publishing — `/api/v2`, `/auth/*`, `/fn/*`, `/storage/*` and `/realtime/*` all work against an unpublished project with a valid API key. Publishing is about versioning and going public, not about switching the API on.',
        '',
        '## 7. Debugging a function',
        '- `read_backend_state { section: "functions" }` returns each function\'s SOURCE, its `lastError`, its exact public `url` and its recent runs. You never need to regenerate a function to find out what it contains.',
        '- Functions answer with their real HTTP status. A 4xx/5xx from `/fn/<name>` is the handler\'s own status, not a transport error.',
        '',
        'Golden rule: read before you write — `read_backend_state`, then `get_table_schema` for each table you are about to touch. A CHECK constraint you did not look at is the most common way a correct-looking insert fails.',
      ].join('\n')
      return finalize({ ok: true, summary: guide, data: { projectId: pid, apiBase: base, restBase: rest } })
    }

    // ── Read: full structured backend metadata (complete agent context) ────
    if (name === 'get_backend_metadata' || name === 'get_project_overview') {
      const { getBackendMetadata } = await import('@/lib/mcp/schema-introspection')
      const meta = await getBackendMetadata(ctx.projectId)
      const tableLines = meta.tables.length
        ? meta.tables
            .map((t) => `• **${t.name}** — ${t.recordCount} rows · ${t.columns} cols · RLS ${t.rlsEnabled ? `on (${t.policyCount} policies)` : 'off'}`)
            .join('\n')
        : '_No tables yet._'
      const relLines = meta.relationships.length
        ? meta.relationships.map((r) => `• ${r.from}.${r.column} → ${r.to}.${r.toColumn}`).join('\n')
        : '_No foreign-key relationships._'
      const installed = meta.extensions.installed.map((e) => `${e.name}${e.version ? ` ${e.version}` : ''}`).join(', ') || 'none'
      const installable = meta.extensions.installable.map((e) => e.name).join(', ') || 'none'
      const summary =
        `**Backend metadata**\n\n` +
        `**Tables (${meta.tables.length})**\n${tableLines}\n\n` +
        `**Relationships**\n${relLines}\n\n` +
        `**Auth:** ${meta.auth.enabled ? meta.auth.providers.join(', ') || 'enabled' : 'disabled'} · ` +
        `**Storage:** ${meta.storage.buckets.length} bucket(s) · ` +
        `**Realtime:** ${meta.realtime.tables.length} table(s) · ` +
        `**Functions:** ${meta.functions.count}\n\n` +
        `**Extensions** (database-wide): installed ${installed}; installable with CREATE EXTENSION in apply_migration: ${installable}`
      return finalize({ ok: true, summary: clip(summary), data: meta })
    }

    // ── Read: table list from the LIVE catalog (single source of truth) ────
    // Previously routed through the LIST_TABLES executor, which read prisma.table
    // metadata that could disagree with the real schema (an agent would then
    // query a table that no longer existed). Now derived from information_schema.
    if (name === 'run_query') {
      const { runReadQuery, ReadQueryError } = await import('@/lib/mcp/read-query')
      const sql = typeof args.sql === 'string' ? args.sql : ''
      try {
        const r = await runReadQuery(
          ctx.projectId,
          sql,
          typeof args.limit === 'number' ? args.limit : undefined,
        )
        const summary =
          r.rowCount === 0
            ? 'Query returned no rows.'
            : `${r.rowCount} row(s)` +
              (r.truncated ? ' (truncated — more rows exist; add a LIMIT or narrow the query)' : '') +
              (r.redactedColumns.length ? ` · redacted: ${r.redactedColumns.join(', ')}` : '')
        return finalize({ ok: true, summary, data: r })
      } catch (err) {
        // A refused statement is a contract answer the model can act on, not a
        // crash — hand back the hint so it retries correctly rather than blindly.
        if (err instanceof ReadQueryError) {
          return finalize({
            ok: false,
            summary: err.message + (err.hint ? ` ${err.hint}` : ''),
            data: { code: err.code, hint: err.hint ?? null },
          })
        }
        throw err
      }
    }

    if (name === 'list_tables') {
      const { listExposedTables } = await import('@/lib/mcp/schema-introspection')
      const tables = await listExposedTables(ctx.projectId)
      if (tables.length === 0) {
        return finalize({
          ok: true,
          summary: "You don't have any tables yet. Try creating one: 'Create a users table'",
          data: { tables: [] },
        })
      }
      const lines = tables
        .map((t) => `• **${t.name}** — ${t.recordCount} rows · ${t.columns} cols · RLS ${t.rlsEnabled ? 'on' : 'off'}`)
        .join('\n')
      return finalize({
        ok: true,
        summary: clip(`📊 **Your Tables (${tables.length}):**\n\n${lines}`),
        data: { tables },
      })
    }

    // ── Read: the live row-level security rules ────────────────────────────
    // read_backend_state's rules section. It listed Backenly's registry of the
    // rules it installed, described from the template's name, and was cut at
    // 800 characters in the middle of a rule with no word of the rest: "30
    // rules", 9 shown, the last stopping at "EXISTS (…", and a public_read
    // table with no owner column described as written "only by the owner (via
    // user_id)" (production audit, 2026-12-05). It now reads pg_policies and
    // shows whole rules, then how many more there are.
    if (name === 'list_permissions') {
      const { listLivePolicies } = await import('@/lib/mcp/schema-introspection')
      const live = await listLivePolicies(ctx.projectId)
      const said = (raw: string | null, editable: string | null): string | null => {
        if (raw == null) return null
        const text = raw.trim()
        if (/^\(*true\)*$/i.test(text)) return 'anyone'
        if (/^\(*false\)*$/i.test(text)) return 'no one'
        if (editable) return editable
        return /service_role/i.test(text) ? 'server keys only' : text
      }
      const words = (p: (typeof live.policies)[number]): string => {
        const target = said(p.using, p.editableUsing)
        const write = said(p.withCheck, p.editableCheck)
        // PostgreSQL: SELECT and DELETE read only USING, INSERT only WITH CHECK;
        // UPDATE and ALL hold new rows to USING when they have no WITH CHECK.
        const parts =
          p.command === 'INSERT' ? [`may write: ${write ?? 'anyone'}`]
          : p.command === 'SELECT' || p.command === 'DELETE' ? [`may target: ${target ?? 'anyone'}`]
          : [`may target: ${target ?? 'anyone'}`, `may write: ${write ?? target ?? 'anyone'}`]
        const roles = p.roles.length && !(p.roles.length === 1 && p.roles[0] === 'public') ? ` to ${p.roles.join(', ')}` : ''
        return `${p.command}${roles}${p.permissive ? '' : ' (restrictive)'} — ${parts.join(' — ')}`
      }
      const policies = live.policies.map((p) => ({
        tableName: p.table,
        policyName: p.name,
        operation: p.command,
        role: p.roles.join(', '),
        roles: p.roles,
        permissive: p.permissive,
        using: p.using,
        withCheck: p.withCheck,
        editableUsing: p.editableUsing,
        editableCheck: p.editableCheck,
        description: words(p),
      }))
      const off = live.tables.filter((t) => !t.rlsEnabled).map((t) => t.table)
      const offLine = off.length ? `\nRow security is off on ${off.join(', ')}.` : ''
      if (policies.length === 0) {
        return finalize({
          ok: true,
          summary: `No row-level security rules yet.${offLine}\n\nTry: *"Users can only see their own posts"* — Backenly enforces it at the database level.`,
          data: { policies, tables: live.tables },
        })
      }
      const ruled = new Set(policies.map((p) => p.tableName)).size
      const head =
        `🔒 **Row-level security: ${policies.length} rule${policies.length === 1 ? '' : 's'} on ${ruled} table${ruled === 1 ? '' : 's'}.** ` +
        `Server (service-role) keys pass every rule Backenly installs.${offLine}\n\n`
      // Whole rules only, as many as fit, then how many more and where they are.
      const BUDGET = 2400
      const lines: string[] = []
      let length = head.length
      for (const p of policies) {
        const line = `🔒 **${p.tableName}** ${p.description}`
        if (length + line.length + 1 > BUDGET) break
        lines.push(line)
        length += line.length + 1
      }
      const rest = policies.slice(lines.length)
      const restTables = new Set(rest.map((p) => p.tableName)).size
      const more = rest.length
        ? `\n… and ${rest.length} more rule${rest.length === 1 ? '' : 's'} on ${restTables} table${restTables === 1 ? '' : 's'}: ` +
          'data.policies lists every rule, and get_table_schema { tableName } shows one table\'s.'
        : ''
      return finalize({ ok: true, summary: `${head}${lines.join('\n')}${more}`, data: { policies, tables: live.tables } })
    }

    // ── Read: REST APIs derived from the LIVE catalog (auto-exposure) ──────
    // Every exposed table HAS a full REST API — the API surface is a projection
    // of the schema, never a separate ApiDefinition record that can drift. Was:
    // LIST_APIS executor reading prisma.apiDefinition.
    if (name === 'list_apis') {
      const { listExposedTables, isAuthManagedTable } = await import('@/lib/mcp/schema-introspection')
      const tables = (await listExposedTables(ctx.projectId)).filter((t) => !isAuthManagedTable(t.name))
      // `basePath` is the FULL path a client calls. It used to be `/${t.name}`,
      // a fragment that matches no route — the same wrong path `generate_api`
      // reported and the 404 handler repeated. An agent reading this field built
      // a client against `/products` and got a 404 with no clue why.
      const apis = tables.map((t) => ({
        name: t.name,
        // /api/v2 is the REST API; /db is deprecated, kept for existing apps
        // (lib/api/v1/deprecation.ts).
        basePath: `/api/v2/${ctx.projectId}/${t.name}`,
        enabled: true,
        operations: { get: true, list: true, create: true, update: true, delete: true, bulk: true, search: true },
      }))
      if (apis.length === 0) {
        return finalize({
          ok: true,
          // "No tables yet" is the only honest reading of an empty list here,
          // because exposure is DERIVED from the catalog — there is no separate
          // generation step that could have been skipped. If you created tables
          // and this is still empty, the tables are not in the catalog, which is
          // a real fault worth saying out loud rather than papering over.
          summary:
            'No tables are exposed. Every table is auto-exposed the moment it exists — ' +
            'so if you have just created tables and this is empty, the create did not ' +
            'take effect. Check read_backend_state { section: "tables" }.',
          data: { apis: [] },
        })
      }
      const lines = apis.map((a) => `✅ **${a.basePath}** — GET · LIST · CREATE · UPDATE · DELETE · SEARCH · BULK`).join('\n')
      return finalize({
        ok: true,
        summary: clip(
          `🚀 **${restTablesInWords(apis.length)}:**\n\n${lines}\n\nEvery table is served at \`/api/v2/${ctx.projectId}/<table>\`, ` +
          `in PostgREST's grammar. \`/api/v1/${ctx.projectId}/db/<table>\` is deprecated, kept for existing apps.`,
        ),
        data: { apis },
      })
    }

    // ── Read: full RLS-aware schema for one table ──────────────────────────
    if (name === 'get_table_schema') {
      const table = String(args.tableName ?? '').trim()
      if (!table) return finalize({ ok: false, summary: 'get_table_schema needs a `tableName`.' })
      // With a branchId, the branch's own copy of the table, found the way
      // read_backend_state finds it: on this project and only while active.
      // An id that names no such branch is refused, never answered for
      // production, which is what an agent working on its branch would
      // otherwise read without knowing (production QA re-test, 2026-11-16).
      const branchId = args.branchId == null ? '' : String(args.branchId).trim()
      let branch: { name: string; schemaName: string } | null = null
      if (branchId) {
        const { prisma } = await import('@/lib/db/prisma')
        branch = await prisma.workspaceBranch.findFirst({
          where: { id: branchId, projectId: ctx.projectId, status: 'active' },
          select: { name: true, schemaName: true },
        })
        if (!branch) {
          return finalize({
            ok: false,
            code: 'BRANCH_NOT_FOUND',
            summary: 'No active preview branch with that id on this project. branch { action: "list" } shows the ids.',
          })
        }
      }
      const { getTableSchema, indexCoverage } = await import('@/lib/mcp/schema-introspection')
      try {
        const s = await getTableSchema(ctx.projectId, table, { branchSchema: branch?.schemaName })
        // The declared type, numeric(12,2) and not numeric: the summary is what
        // an agent reads back to confirm a change it made.
        const cols = s.columns
          .map((c) => `  • ${c.name} ${c.sqlType}${c.primaryKey ? ' PK' : ''}${c.nullable ? '' : ' NOT NULL'}${c.default ? ` default ${c.default}` : ''}`)
          .join('\n')
        const checks = s.checkConstraints.length
          ? '\n**Constraints:**\n' + s.checkConstraints.map((c) => `  • ${c.definition}`).join('\n')
          : ''
        // What else the table refuses: every unique index but the primary key's,
        // a UNIQUE constraint's included. Only data.indexes held them.
        const uniqueIndexes = s.indexes.filter((i) => i.unique && !i.primary)
        const unique = uniqueIndexes.length
          ? '\n**Unique:**\n' + uniqueIndexes.map((i) => `  • ${i.name} ${indexCoverage(i.definition)}`).join('\n')
          : ''
        const fks = s.foreignKeys.length
          ? '\n**Foreign keys:**\n' + s.foreignKeys.map((f) => `  • ${f.column} → ${f.references}`).join('\n')
          : ''
        const rls = s.rlsEnabled
          ? `\n**RLS:** enabled${s.forceRls ? ' (FORCE)' : ''} · ${s.policies.length} policies`
          : '\n**RLS:** disabled'
        const where = branch ? ` on preview branch "${branch.name}"` : ''
        const summary =
          `**${s.table}**${where} — ${s.recordCount} rows\n\n**Columns:**\n${cols}${fks}${checks}${unique}${rls}`
        return finalize({ ok: true, summary: clip(summary), data: branch ? { branch: branch.name, ...s } : s })
      } catch (e: any) {
        return finalize({ ok: false, summary: e?.message ?? `Could not read schema for "${table}".` })
      }
    }

    // ── An agent's migration a person approved ─────────────────────────────
    // apply_migration holds an agent's migration whose steps a person reviews
    // first (app/api/mcp/tool/route.ts, parkMigration). This runs it once they
    // approve, exactly as sent, as their change. No model is offered this
    // name and the MCP door serves apply_migration itself, so the only way
    // here is runApprovedCall, which sets destructiveConfirmed.
    if (name === 'apply_migration') {
      if (ctx.destructiveConfirmed !== true) {
        return finalize({
          ok: false,
          summary: 'apply_migration runs here only once a person has approved the migration.',
          code: 'NOT_APPROVED',
        })
      }
      const sql = typeof args.sql === 'string' ? args.sql : ''
      const { applyMigrationToMain } = await import('@/lib/mcp/apply-migration')
      const { workspaceSchemaName } = await import('@/lib/security/workspace-schema')
      const outcome = await applyMigrationToMain(ctx.projectId, ctx.userId ?? '', sql, {
        agentSurface: false,
        workspaceSchema: workspaceSchemaName(ctx.projectId),
      })
      if (outcome.ok) {
        const done = outcome as import('@/lib/mcp/apply-migration').MigrationSuccess
        return finalize({
          ok: true,
          summary: done.change
            ? `${done.summary} Recorded as change #${done.change.seq}${done.change.verified ? ', verified' : ''}.`
            : done.summary,
          data: { applied: done.applied, ...(done.change ? { change: done.change } : {}) },
        })
      }
      const failed = outcome as { error: string; detail?: string; hint?: string; code: string }
      return finalize({
        ok: false,
        summary: [failed.error, failed.detail, failed.hint].filter(Boolean).join(' '),
        code: failed.code,
      })
    }

    // ── An extension, from a migration's CREATE EXTENSION ──────────────────
    // Planned only by the migration parser: no model is offered this name and
    // it is not on the MCP surface, so apply_migration is its one door. It is
    // the console's install, with its allowlist, live checks and refusals
    // (lib/services/extensions.ts, which says why it waits for nobody).
    if (name === 'install_extension') {
      const { installForMigration } = await import('@/lib/services/extensions')
      const r = await installForMigration(ctx.projectId, args, ctx.userId)
      return finalize({
        ok: r.ok,
        summary: r.summary,
        ...(r.code ? { code: r.code } : {}),
        ...(r.ok ? { data: { extension: String(args.name ?? ''), version: r.outcome.version, schema: r.outcome.schema, alreadyInstalled: r.outcome.alreadyInstalled } } : {}),
      })
    }

    // ── Preview branches ───────────────────────────────────────────────────
    // Direct calls into lib/branches/engine.ts — there is no executor action
    // for these, so they do not go through TOOL_TO_ACTION.
    if (name === 'create_branch' || name === 'connect_branch' || name === 'list_branches' ||
        name === 'diff_branch' || name === 'merge_branch' || name === 'discard_branch') {
      const engine = await import('@/lib/branches/engine')
      const preview = await import('@/lib/branches/preview')
      // A branch is served where its project is: the project's own API address.
      // Resolved before a branch is created or a key minted, so a region with no
      // address configured fails the call rather than leaving a branch nobody
      // was told how to reach.
      const apiOrigin = name === 'create_branch' || name === 'connect_branch'
        ? await (await import('@/lib/data-plane/regional')).projectApiOrigin(ctx.projectId, publicOrigin())
        : publicOrigin()
      // An agent reaches these through branch { action: … }.
      const branchCall = (action: string, brain: string) => toolFor(ctx, brain, `branch { action: "${action}" }`)

      // The preview endpoint, as one block an agent can act on. The key is in
      // the summary because the caller has to use it, exactly as create_api_key
      // returns its key; it is shown once and never stored.
      const describePreview = (
        branch: { id: string; name: string },
        minted: { key: string; serviceRole: boolean } | null,
      ) => {
        const endpoint = preview.previewEndpoint(ctx.projectId, branch, publicOrigin(), apiOrigin)
        const keyText = minted?.key ?? '$BACKENLY_PREVIEW_KEY'
        const lines = [
          `**Preview endpoint for "${branch.name}"**`,
          `  • Base URL: ${endpoint.baseUrl} (same as production; the key selects the branch)`,
          minted
            ? `  • ${minted.serviceRole ? 'Service-role key (server-side only, bypasses RLS on the branch)' : 'Client key'}, shown once: ${minted.key}`
            : `  • No key was issued: call ${branchCall('connect', 'connect_branch')} for one.`,
          `  • Every data response carries ${endpoint.environmentHeader.name}: ${endpoint.environmentHeader.value}`,
          `  • Smoke test: ${preview.previewCurl(endpoint, 'your_table', keyText)}`,
          // Mirrors BRANCH_SCOPED_SURFACES (lib/branches/key-scope.ts) — the
          // instructions in data.preview say the same; this line used to
          // claim auth refuses the key while they said auth runs on the
          // branch, in the same response.
          `  • Branch-scoped: /api/v2 (and the deprecated /db), and end-user auth (signup, signin, refresh-token, logout). ` +
          `Functions, storage, realtime and the emailed auth flows refuse this key (403 BRANCH_SURFACE_UNAVAILABLE).`,
        ]
        return {
          summary: lines.join('\n'),
          data: {
            preview: {
              ...endpoint,
              ...(minted ? { key: minted.key, keyServiceRole: minted.serviceRole } : {}),
              instructions: preview.previewAgentInstructions(endpoint, keyText),
            },
          },
        }
      }

      if (name === 'connect_branch') {
        const branchId = String(args.branchId ?? '').trim()
        if (!branchId) {
          return finalize({
            ok: false,
            summary: `${branchCall('connect', 'connect_branch')} needs a \`branchId\` — get it from ${branchCall('list', 'list_branches')}.`,
          })
        }
        const res = await preview.mintPreviewKey(ctx.projectId, branchId, { serviceRole: args.serviceRole === true })
        if (!res.ok) {
          const fail = res as Extract<typeof res, { ok: false }>
          return finalize({ ok: false, summary: `${fail.error} Call ${branchCall('list', 'list_branches')} for valid ids.`, code: fail.code })
        }
        const ok = res as Extract<typeof res, { ok: true }>
        const d = describePreview(ok.branch, ok.minted)
        return finalize({ ok: true, summary: d.summary, data: { branch: ok.branch, ...d.data } })
      }

      if (name === 'list_branches') {
        const branches = await engine.listBranches(ctx.projectId)
        if (!branches.length) {
          return finalize({
            ok: true,
            summary:
              `No preview branches. Create one with ${branchCall('create', 'create_branch')} to test against an isolated copy ` +
              'of the schema; it starts empty and costs nothing to throw away.',
            data: { branches: [] },
          })
        }
        // The limit counts active branches only. A total that included merged
        // ones read "Preview branches (6)" on a project holding five of five,
        // and an agent took it for a project past its limit.
        const active = branches.filter((b: any) => b.status === 'active')
        const rest = branches.filter((b: any) => b.status !== 'active')
        const merged = rest.filter((b: any) => b.status === 'merged').length
        const lines = [...active, ...rest].map((b: any) => `  • ${b.name} (${b.status}) — id ${b.id}`).join('\n')
        const head = `**Preview branches:** ${active.length} of ${engine.MAX_ACTIVE_BRANCHES} active${merged ? `, ${merged} merged` : ''}.`
        return finalize({ ok: true, summary: `${head}\n${lines}`, data: { branches, active: active.length, limit: engine.MAX_ACTIVE_BRANCHES } })
      }

      if (name === 'create_branch') {
        const branchName = String(args.name ?? '').trim()
        if (!branchName) return finalize({ ok: false, summary: `${branchCall('create', 'create_branch')} needs a \`name\`.` })
        const res = await engine.createBranch(ctx.projectId, ctx.userId ?? '', branchName, {
          includeData: args.includeData === true,
        })
        if (!res.ok) return finalize({ ok: false, summary: res.error })
        // The summary states what the branch actually CONTAINS and how to reach
        // it. An agent told only "created" has no way to know the branch is
        // empty, and no way to point a client at it — which is how a correct
        // feature still ends up unusable from the agent lane. So the branch
        // comes back with a working preview endpoint and a client key for it.
        const minted = await preview.mintPreviewKey(ctx.projectId, res.branch.id).catch(() => null)
        const key = minted && minted.ok ? (minted as Extract<typeof minted, { ok: true }>).minted : null
        const d = describePreview({ id: res.branch.id, name: res.branch.name }, key)
        return finalize({
          ok: true,
          summary:
            `Created preview branch "${res.branch.name}" — ${res.tablesCloned} table(s) cloned, ` +
            `${res.policiesReplicated} row-security policy/policies replicated, ` +
            `${res.sequencesIsolated} sequence(s) isolated from main. ` +
            (res.dataCopied
              ? `Production rows WERE copied into it: ${copiedRowsLine(res.rowsCopied)}.`
              : 'It is EMPTY — production rows were not copied. Seed what you need.') +
            `\n\n${d.summary}\n\n` +
            (ctx.vocabulary === 'brain'
              ? `Diff with diff_branch { branchId: "${res.branch.id}" } and merge when you are happy.`
              : `Diff with branch { action: "diff", branchId: "${res.branch.id}" } and merge when you are happy.`),
          data: {
            branch: res.branch,
            tablesCloned: res.tablesCloned,
            dataCopied: res.dataCopied,
            ...(res.rowsCopied ? { rowsCopied: res.rowsCopied } : {}),
            policiesReplicated: res.policiesReplicated,
            sequencesIsolated: res.sequencesIsolated,
            ...d.data,
          },
        })
      }

      const branchId = String(args.branchId ?? '').trim()
      if (!branchId) {
        const action = name.replace(/_branch$/, '')
        return finalize({
          ok: false,
          summary: `${branchCall(action, name)} needs a \`branchId\` — get it from ${branchCall('list', 'list_branches')}.`,
        })
      }

      if (name === 'diff_branch') {
        // This tsconfig has strictNullChecks off, so a boolean `ok` does not
        // narrow the union — cast the failure arm explicitly (same reason
        // mergeBranch re-shapes its early return).
        const res = await engine.diffBranch(ctx.projectId, branchId)
        if (!res.ok) return finalize({ ok: false, summary: (res as { ok: false; error: string }).error })
        const { renameText } = await import('@/lib/branches/renames')
        const full = res as Extract<typeof res, { ok: true }>
        const d: any = full.diff
        const parts: string[] = []
        if (d.addedTables?.length) parts.push(`Tables added: ${d.addedTables.map((t: any) => t.tableName).join(', ')}`)
        if (d.droppedTables?.length) parts.push(`Tables dropped: ${d.droppedTables.join(', ')}`)
        for (const a of d.altered ?? []) {
          // Renames come from the branch's statements (lib/branches/renames.ts),
          // so the columns moved aside read as renamed, not as new.
          const renamed: Array<{ from: string; to: string; readded: boolean }> = a.renamedColumns ?? []
          for (const r of renamed) parts.push(`${a.table}: ${renameText(r)}`)
          const readded = new Set(renamed.filter((r) => r.readded).map((r) => r.from))
          const added = (a.addedColumns ?? []).map((c: any) => c.name).filter((n: string) => !readded.has(n))
          if (added.length) parts.push(`${a.table}: +${added.join(', +')}`)
          if (a.droppedColumns?.length) parts.push(`${a.table}: -${a.droppedColumns.join(', -')}`)
          for (const tc of a.typeChanged ?? []) parts.push(`${a.table}.${tc.column}: ${tc.from} → ${tc.to}`)
        }
        const { stepView } = await import('@/lib/branches/staged-steps')
        const staged = full.staged.map(stepView)
        const migrations = full.migrations.length
          ? `\n**A merge replays ${full.migrations.length} statement(s) onto production:**\n  ${full.migrations.map((s, i) => `${i + 1}. ${s}`).join('\n  ')}`
          : full.recorded && !staged.length ? '\nNo migrations were applied on this branch, so a merge changes nothing.' : ''
        // Then the row security and functions staged on it, in the order the merge runs them.
        const steps = staged.length
          ? `\n**${full.migrations.length ? 'Then it applies' : 'A merge applies'} ${staged.length} staged step(s) to production, row security before functions:**\n  ` +
            staged.map((s, i) => `${i + 1}. ${s.lines.join('\n     ')}`).join('\n  ')
          : ''
        const conflicts = full.conflicts.length
          ? `\n⚠️ Main has changed ${full.conflicts.join(', ')} since this branch was cut, and the ${staged.length ? 'branch\'s changes' : 'migrations'} touch ${full.conflicts.length === 1 ? 'it' : 'them'}: the merge will be refused. Create a fresh branch and reapply.`
          : ''
        return finalize({
          ok: true,
          summary:
            (parts.length ? `**${full.branch}, what changed:**\n  • ${parts.join('\n  • ')}` : `"${full.branch}" has no schema changes.`) +
            migrations + steps + conflicts,
          data: { diff: full.diff, migrations: full.migrations, staged, conflicts: full.conflicts, mainChanged: full.mainChanged },
        })
      }

      if (name === 'merge_branch') {
        const approvedMigrations = Array.isArray((args as any).approvedMigrations)
          ? ((args as any).approvedMigrations as unknown[]).map(String)
          : undefined
        // The staged row security and functions the person approved, pinned
        // like the statements (lib/branches/merge-request.ts).
        const approvedSteps = Array.isArray((args as any).approvedSteps)
          ? ((args as any).approvedSteps as unknown[]).map(String)
          : undefined
        // And the endpoints Backenly generates for the tables it creates, which
        // the card lists with their code (lib/branches/merge-request.ts).
        const approvedEndpoints = Array.isArray((args as any).approvedEndpoints)
          ? ((args as any).approvedEndpoints as unknown[]).map(String)
          : undefined
        // Every merge_branch is an agent's request, run once a person approved
        // it (DESTRUCTIVE_TOOLS); a person merging themselves uses the dashboard.
        const res = await engine.mergeBranch(ctx.projectId, ctx.userId ?? '', branchId, approvedMigrations, approvedSteps, approvedEndpoints, { requestedBy: 'agent' })
        if (!res.ok) return finalize({ ok: false, summary: (res as any).error, code: (res as any).code })
        const r: any = res
        const applied = r.applied?.length ? `Applied: ${r.applied.join('; ')}.` : 'Nothing was applied automatically.'
        const review = r.review?.length
          ? ` ${r.review.length} change(s) need the governed path rather than an automatic apply — a merge never reshapes a live column silently:\n  • ${r.review.join('\n  • ')}`
          : ''
        // A table the merge made does not stream until realtime is turned on for it.
        const realtime = r.realtime?.note ? `\n${r.realtime.note}` : ''
        return finalize({
          ok: true,
          summary: `Merge of "${r.branch}" ${r.fullyMerged ? 'complete' : 'partial'}. ${applied}${review}${realtime}`,
          data: r,
        })
      }

      // discard_branch — drops the branch's schema and ends its keys. No
      // approval: nothing of production's is touched.
      const res = await engine.discardBranch(ctx.projectId, ctx.userId ?? '', branchId)
      if (!res.ok) return finalize({ ok: false, summary: (res as any).error })
      return finalize({ ok: true, summary: 'Branch discarded. Main is untouched.', data: res })
    }

    // ── Control: finish ───────────────────────────────────────────────────
    if (name === 'finish') {
      return finalize({
        ok: true,
        summary: String(args.summary ?? 'Done.'),
        terminal: true,
        needsUser: !!args.needsUser,
        data: { needsUser: !!args.needsUser },
      })
    }

    // ── Control: ask_user ─────────────────────────────────────────────────
    if (name === 'ask_user') {
      const q = String(args.question ?? 'Could you clarify what you\'d like me to do?')
      const opts = Array.isArray(args.options) ? (args.options as unknown[]).map(String).slice(0, 4) : []
      const summary = opts.length
        ? `${q}\n\n${opts.map(o => `• ${o}`).join('\n')}`
        : q
      return finalize({
        ok: true,
        summary,
        terminal: true,
        needsUser: true,
        data: { question: q, options: opts, kind: 'ask_user' },
      })
    }

    // ── Control: propose_plan ─────────────────────────────────────────────
    if (name === 'propose_plan') {
      const title = String(args.title ?? 'Proposed plan')
      const steps = Array.isArray(args.steps) ? args.steps as Array<{ label?: string; tool?: string; destructive?: boolean }> : []
      const warnings = Array.isArray(args.warnings) ? (args.warnings as unknown[]).map(String) : []
      const blast = String(args.blastRadius ?? 'medium')

      const lines = [
        `**${title}**`,
        '',
        ...steps.map((s, i) => `${i + 1}. ${s.label}${s.destructive ? ' · destructive' : ''}`),
        ...(warnings.length ? ['', '**Notes**', ...warnings] : []),
        '',
        'Reply "go ahead" to run this, or tell me what to change.',
      ]
      return finalize({
        ok: true,
        summary: lines.join('\n'),
        terminal: true,
        needsUser: true,
        data: { kind: 'plan_proposal', title, steps, warnings, blastRadius: blast },
      })
    }

    // ── Control: answer_question ──────────────────────────────────────────
    if (name === 'answer_question') {
      const question = String(args.question ?? ctx.userMessage ?? '').trim()
      // The turns before this one, clipped as the classifier clips them. With
      // the question alone, "why the first one?" reached the model with no
      // first one in it.
      const recent = (ctx.recentHistory ?? []).slice(-4).map((turn) => ({
        role: turn.role,
        content: turn.content.length > 600 ? turn.content.slice(0, 600) + '…' : turn.content,
      }))
      try {
        // Imported here, not at the top: prompts.ts reads DESTRUCTIVE_TOOLS from
        // this module, and two modules importing each other at load hand one of
        // them a half-initialised copy of the other.
        const { answererPrompt } = await import('./prompts')
        const result = await generate({
          purpose: 'brain.answer',
          system: answererPrompt(),
          ...(ctx.understandingBlock ? { context: `THIS PROJECT:\n${ctx.understandingBlock}` } : {}),
          messages: conversationFor(recent, question || 'Can you help me?'),
          billing: { projectId: ctx.projectId },
          label: 'brain-answer',
        })
        const text = result.text.trim() || 'I don\'t have a confident answer for that.'
        return finalize({
          ok: true,
          summary: text,
          terminal: true,
          data: { kind: 'answer' },
        })
      } catch (err) {
        // Say why, in words a person can act on. Never the provider's own text.
        return finalize({
          ok: false,
          summary: err instanceof AiError
            ? `I couldn't answer that. ${err.userMessage}`
            : 'I hit an error trying to answer that. Could you try again?',
        })
      }
    }

    // ── Autonomy: read dial + trust report ────────────────────────────────
    if (name === 'get_autonomy_status') {
      const { buildTrustReport } = await import('@/lib/autonomy/trust-report')
      const { listPendingAgentApprovals } = await import('@/lib/mcp/pending-approvals')
      const windowDays = Math.max(1, Math.min(90, Number(args.windowDays ?? 30)))
      const [report, agentRequests] = await Promise.all([
        buildTrustReport(ctx.projectId, windowDays).catch(() => null),
        listPendingAgentApprovals(ctx.projectId).catch(() => []),
      ])
      if (!report) {
        return finalize({
          ok: false,
          summary: 'Could not read the autonomy status right now — try again in a moment.',
        })
      }
      const s = report.scoreboard
      // Stated before anything else, because an agent reading "AGGRESSIVE"
      // and reporting that the backend self-heals would be repeating the
      // exact claim the deployment cannot support.
      const modeLine = report.executionMode?.repairsAreApplied
        ? ''
        : `\n\n**NOT REPAIRING.** ${report.executionMode?.explanation ?? ''}`
      // Two queues wait on a human, as the briefing tool says: fixes the loop
      // is holding, and calls agents parked. This counted the first and
      // labelled it "Awaiting approval", so an agent that had parked two calls
      // briefed its human "Awaiting approval: 0" while the Review Queue
      // showed both (AUT-07).
      const heldFixes = report.pendingApprovals.length
      const pending = heldFixes + agentRequests.length
      const verifiedPct =
        s.verifiedRate === null ? '—' : `${Math.round(s.verifiedRate * 100)}%`
      const capLine =
        report.cap === report.level
          ? ''
          : `\nPlan ceiling: **${report.cap}** (raising beyond this requires upgrading).`
      const summary =
        `Autonomy: **${report.level}** (window: ${windowDays}d)\n` +
        `Self-applied: ${s.autonomousFixes} · ` +
        `Awaiting approval: ${pending} (${agentRequests.length} agent-requested ` +
        `operation${agentRequests.length === 1 ? '' : 's'} in the Review Queue, ` +
        `${heldFixes} autonomy fix${heldFixes === 1 ? '' : 'es'} held) · ` +
        `Escalated: ${s.escalations} · ` +
        `Rollbacks: ${s.rollbacks} · ` +
        `Verified: ${verifiedPct} · ` +
        `Breaker trips: ${s.breakerTrips}` +
        capLine +
        modeLine
      return finalize({
        ok: true,
        summary,
        data: {
          level: report.level,
          cap: report.cap,
          // Hoisted out of `report` so an agent reading the structured data
          // cannot miss it behind the dial.
          executionMode: report.executionMode,
          windowDays,
          // The calls agents parked, which check_approval polls by id.
          agentApprovals: agentRequests.map((r) => ({
            id: r.id,
            tool: r.tool,
            target: r.target,
            createdAt: r.createdAt.toISOString(),
            expiresAt: r.expiresAt.toISOString(),
          })),
          report,
        },
      })
    }

    // ── Autonomy: the maintenance ladder awaiting a decision ──────────────
    //
    // READ-ONLY on purpose. A ladder rewrites schema, and the property that
    // makes unattended execution safe is that a person consented to one exact
    // planVersion. An agent able to grant that consent on the user's behalf
    // would be approving its own work, which is the single thing the tier
    // system exists to prevent. So the agent can see what is waiting and
    // explain it; the approving happens on the Autonomy page or the API.
    if (name === 'get_maintenance_ladder') {
      const { describePendingLadder, isLadderRefusal } = await import(
        '@/lib/autonomy/maintenance/approval'
      )
      const ladder = await describePendingLadder({ projectId: ctx.projectId }).catch(() => null)
      if (!ladder) {
        return finalize({
          ok: false,
          summary: 'Could not read the maintenance ladder right now. Try again in a moment.',
        })
      }
      if (isLadderRefusal(ladder)) {
        // Not a failure. "Nothing structural is wrong here" is the answer this
        // gives most of the time, and reporting it as an error would teach an
        // agent to treat a healthy backend as a broken tool.
        return finalize({
          ok: true,
          summary: `No maintenance ladder is pending: ${ladder.refusal}.`,
          data: { pending: false, reason: ladder.refusal },
        })
      }

      const rung = (r: { ordinal: number; kind: string; tier: number; rollback: string | null }) =>
        `  ${r.ordinal}. ${r.kind} (tier ${r.tier}, ${r.rollback ? `undo: ${r.rollback}` : 'no undo'})`
      const rungs = ladder.needsBinding.map(rung).join('\n')
      const consent = ladder.approval
        ? `Approved by ${ladder.approval.approvedBy}, up to tier ${ladder.approval.maxTier}.`
        : ladder.staleApproval
          ? `An approval exists for version ${ladder.staleApproval.planVersion}, but the plan rebuilt to ${ladder.planVersion}, so it needs re-approving.`
          : 'Nobody has approved it, so it will not run until somebody does.'

      const summary = [
        `Maintenance ladder for **${ladder.table}** (plan ${ladder.planId}@${ladder.planVersion})`,
        `Diagnosis: ${ladder.diagnosis.hypothesis} (${ladder.diagnosis.verdict})`,
        `Validity: ${ladder.validity}`,
        ...(rungs ? [`Rungs:\n${rungs}`] : []),
        ...(ladder.humanOnly.length > 0
          ? [`Human-only, never run by the robot: ${ladder.humanOnly.map(h => h.kind).join(', ')}`]
          : []),
        consent,
      ].join('\n')

      return finalize({ ok: true, summary, data: { pending: true, ladder } })
    }

    // ── Architecture evolution: what changed, what waits, what was left ────
    //
    // READ-ONLY for the same reason as the maintenance ladder: a change of
    // architecture restructures production tables, and the property that makes
    // running it safe is a person's consent to one exact plan version. An agent
    // that could grant it would be approving its own proposal; the decision
    // routes need a platform session, which an MCP key is not.
    if (name === 'get_evolution_proposals') {
      const engine = await import('@/lib/evolution-engine/engine')
      const decisionId = typeof args.decision === 'string' && args.decision.trim() ? args.decision.trim() : null
      if (decisionId) {
        const detail = await engine.decisionDetail(ctx.projectId, decisionId).catch(() => null)
        return detail
          ? finalize({ ok: true, summary: `History of one architecture change (${detail.status?.label ?? 'unknown'}): ${detail.trail.filter(t => t.milestone).map(t => t.sentence).join(' ')}`, data: detail })
          : finalize({ ok: false, summary: 'No architecture change with that id in this project.' })
      }
      const summary = await engine.architectureSummary(ctx.projectId, { detail: args.detail === true }).catch(() => null)
      if (!summary) return finalize({ ok: false, summary: 'Could not read architecture evolution right now. Try again in a moment.' })
      const lines: string[] = []
      for (const c of summary.changes) lines.push(`- ${c.headline} ${c.detail} (${c.status.label}${c.outcome ? `; ${c.outcome.plain}` : ''})`)
      if (summary.waitingOnYou > 0) {
        lines.push(`${summary.waitingOnYou} architecture change(s) wait for the owner's approval on the Autonomy page. Approval is theirs to give; an agent cannot give it.`)
      }
      // Each sentence already says what it is ("Recommended for orders, not proposed to run: …").
      for (const r of summary.recommendations.slice(0, 3)) lines.push(`- ${r.sentence}`)
      for (const n of summary.noChange.slice(0, 3)) lines.push(`- ${n.subject}: ${n.reason}`)
      if (!summary.execution.enabled) lines.push(summary.execution.reason ?? '')
      let data: Record<string, unknown> = { ...summary }
      if (args.detail === true) {
        const { allPrimitives } = await import('@/lib/evolution-engine/primitive')
        const { readMemory, priorsFor, summarizeDecisions } = await import('@/lib/evolution-engine/memory')
        const table = typeof args.table === 'string' && args.table.trim() ? args.table.trim() : null
        const priors = priorsFor(summarizeDecisions(await readMemory(ctx.projectId)))
        const analyses = []
        for (const p of allPrimitives()) {
          const assessment = await p.assess(ctx.projectId, { priors, ...(table ? { subjects: [table] } : {}) }).catch(() => null)
          if (assessment) analyses.push({ primitive: p.id, title: p.title, assessment })
        }
        data = { ...data, analyses }
      }
      // When the review behind these lines ran, and how often it runs: without
      // it an agent read a night-old review as the backend now (Hack Hour
      // rehearsal on production, 2026-12-10). detail's analyses are read now.
      const ran = summary.analyzedAt
        ? `The architecture review behind this ran ${summary.analyzedAt.slice(0, 16).replace('T', ' ')} UTC.`
        : 'The architecture review has not run yet.'
      const cadence = (await engine.reviewsDaily(ctx.projectId))
        ? 'It runs once a day; Look now on the Autonomy page runs it sooner.'
        : 'It runs when someone presses Look now on the Autonomy page.'
      const head = lines.length
        ? ['Architecture evolution:', ...lines.filter(Boolean)].join('\n')
        : summary.analyzedAt
          ? 'No architecture changes, requests or recommendations: the shape of this backend is right as it stands.'
          : 'No architecture changes, requests or recommendations yet.'
      return finalize({
        ok: true,
        summary: [head, [ran, cadence, args.detail === true ? 'data.analyses was read just now.' : ''].filter(Boolean).join(' ')].join('\n'),
        data,
      })
    }

    // ── Autonomy: set dial ────────────────────────────────────────────────
    if (name === 'set_autonomy_level') {
      const {
        clampToPlan,
        coerceAutonomyLevel,
        getProjectAutonomyCap,
      } = await import('@/lib/autonomy/autonomy-level')
      const { prisma } = await import('@/lib/db/prisma')
      const requested = coerceAutonomyLevel(args.level)
      if (!requested) {
        return finalize({
          ok: false,
          summary: 'Level must be one of: OFF, CONSERVATIVE, BALANCED, AGGRESSIVE.',
        })
      }
      const cap = await getProjectAutonomyCap(ctx.projectId)
      const level = clampToPlan(requested, cap)
      const clamped = level !== requested

      await prisma.project.update({
        where: { id: ctx.projectId },
        data: { autonomyLevel: level },
      })
      // Audit the EFFECTIVE level. If clamped, record the attempt + cap so the
      // history is honest about what actually happened.
      if (ctx.userId) {
        await prisma.auditLog.create({
          data: {
            projectId: ctx.projectId,
            userId: ctx.userId,
            action: 'AUTONOMY_LEVEL_CHANGED',
            type: 'autonomy',
            details: JSON.stringify({
              level,
              ...(clamped ? { requested, cap, clampedByPlan: true } : {}),
              at: new Date().toISOString(),
              source: 'brain',
            }),
            timestamp: new Date(),
          },
        }).catch(() => {})
      }

      // Speak product mode names (Off / Review-only / Autopilot — the 3-mode
      // dial, 2026-07-18), never the internal enum values. Legacy BALANCED
      // reads as Autopilot.
      const modeName = (l: string) =>
        l === 'OFF' ? 'Off' : l === 'CONSERVATIVE' ? 'Review-only' : 'Autopilot'

      // Plan-cap explanations — keep the chat honest: tell them their
      // effective mode + how to lift the cap (defence in depth; no current
      // plan caps the dial).
      if (clamped) {
        return finalize({
          ok: true,
          summary:
            `Set to **${modeName(level)}** — your plan's ceiling is **${modeName(cap)}**, so **${modeName(requested)}** can't be applied. ` +
            'Upgrade to Pro ($25/mo) to unlock the full dial.',
          data: { level, requested, cap, clamped: true },
        })
      }

      const tail =
        level === 'OFF'
          ? 'The loop observes and records what it would fix, and repairs nothing on its own: no index is added or rebuilt.'
          : level === 'CONSERVATIVE'
            ? 'Every visible fix waits for one-click approval. Silent additive upkeep (indexes, API definitions) still applies; Off stops that too.'
            : 'The loop heals everything safe on its own. Auth, external-credential and destructive changes still require explicit approval.'
      return finalize({
        ok: true,
        summary: `✅ Autonomy set to **${modeName(level)}**. ${tail}`,
        data: { level, cap, clamped: false },
      })
    }

    // ── Push integration: connect OneSignal ───────────────────────────────
    if (name === 'enable_push_notifications') {
      const { dispatchIntegration } = await import('@/lib/integrations')
      const result = await dispatchIntegration('onesignal', ctx.projectId, {
        appId: args.appId,
        restApiKey: args.restApiKey,
      })
      if (!result.success && result.needsCredentials) {
        // No credentials yet — let the brain ask the user for them.
        return finalize({
          ok: false,
          summary: result.message,
          needsUser: true,
          data: { needsCredentials: true, hint: result.credentialHint },
        })
      }
      return finalize({ ok: result.success, summary: clip(result.message) })
    }

    // ── Auth: add an OAuth sign-in provider (credential-gated) ────────────
    // The executor needs the project's OAuth client ID + secret. If the model
    // did not pass them, we either confirm the provider is already configured
    // or stop the turn and ask the user — exactly like the credential flow for
    // push notifications. This is why add_oauth_provider is NOT a plain
    // TOOL_TO_ACTION passthrough.
    if (name === 'add_oauth_provider') {
      const provider = String(args.provider ?? '').trim().toLowerCase()
      const clientId = typeof args.clientId === 'string' ? args.clientId.trim() : ''
      const clientSecret = typeof args.clientSecret === 'string' ? args.clientSecret.trim() : ''
      const cap = provider ? provider.charAt(0).toUpperCase() + provider.slice(1) : 'that provider'

      if (!provider) {
        return finalize({ ok: false, summary: `Which OAuth provider? Supported: ${SERVED_OAUTH_PROVIDERS.join(', ')}.` })
      }
      // Refuse before asking the owner for credentials a provider with no
      // sign-in flow could never use.
      if (!isServedOAuthProvider(provider)) {
        return finalize({
          ok: false,
          code: 'UNSUPPORTED_PROVIDER',
          summary: `${cap} sign-in is not available: the runtime serves ${SERVED_OAUTH_PROVIDERS.join(', ')}.`,
        })
      }

      if (!clientId || !clientSecret) {
        // No credentials in this call — is the provider already wired up?
        let alreadyConfigured = false
        try {
          const { WorkspaceOAuthService } = await import('@/lib/services/workspaceOAuth')
          const existing = await WorkspaceOAuthService.getConfig(ctx.projectId, provider)
          alreadyConfigured = !!existing?.enabled
        } catch { /* fall through to ask */ }

        if (alreadyConfigured) {
          return finalize({
            ok: true,
            summary: `${cap} sign-in is already configured for this project — end-users can sign in with ${cap} now. Nothing to change.`,
          })
        }

        // Stop the turn and ask the owner for credentials.
        return finalize({
          ok: false,
          summary:
            `To turn on **${cap} sign-in** I need your ${cap} OAuth credentials. ` +
            `Create an OAuth app in the ${cap} developer console, then paste the **Client ID** and **Client Secret** here — ` +
            `I'll wire it into your backend and confirm it's live.`,
          terminal: true,
          needsUser: true,
          data: { kind: 'needs_oauth_credentials', provider },
        })
      }

      // Credentials present — run the executor end-to-end.
      return finalize(await runExecutor(
        { action: 'ADD_PROVIDER', params: { provider, clientId, clientSecret } },
        ctx,
      ))
    }

    // ── Outbound webhook endpoints (the Webhooks page) ────────────────────
    // Same operations and gates as /api/projects/[id]/webhooks/*, in
    // lib/webhooks/agent-actions.ts.
    if (WEBHOOK_ENDPOINT_TOOLS.has(name)) {
      if (!ctx.userId) return finalize({ ok: false, summary: 'Webhooks need a caller identity, and this call has none.' })
      const w = await import('@/lib/webhooks/agent-actions')
      const actor = { userId: ctx.userId, projectId: ctx.projectId }
      const run: Record<string, () => Promise<{ ok: boolean; summary: string; data?: unknown; code?: string }>> = {
        list_webhooks: () => w.listWebhooks(actor),
        create_webhook: () => w.createProjectWebhook(actor, args),
        update_webhook: () => w.updateProjectWebhook(actor, args),
        delete_webhook: () => w.deleteProjectWebhook(actor, args),
        test_webhook: () => w.testProjectWebhook(actor, args),
        list_webhook_logs: () => w.listWebhookLogs(actor, args),
        rotate_webhook_endpoint_secret: () => w.rotateProjectWebhookSecret(actor, args),
        replay_webhook_log: () => w.replayWebhookDelivery(actor, args),
      }
      return finalize(await run[name]())
    }

    // ── Functions: inspect, run, logs, deploy agent-written code ──────────
    if (name === 'get_ai_function' || name === 'invoke_ai_function' || name === 'list_ai_function_logs' || name === 'deploy_function_code') {
      const f = await import('@/lib/services/ai-functions/agent-actions')
      const actor = { userId: ctx.userId, projectId: ctx.projectId }
      const result = name === 'get_ai_function'
        ? await f.getFunction(actor, args)
        : name === 'invoke_ai_function'
          ? await f.invokeFunction(actor, args)
          : name === 'deploy_function_code'
            ? await f.deployFunctionCode(actor, args)
            : await f.listFunctionLogs(actor, args)
      return finalize(result)
    }

    // ── Monitoring: request log ───────────────────────────────────────────
    if (name === 'list_request_logs') {
      const { queryRequestLogs } = await import('@/lib/monitoring/request-log-query')
      const rows = await queryRequestLogs(ctx.projectId, {
        method: typeof args.method === 'string' ? args.method : undefined,
        minStatus: typeof args.minStatus === 'number' ? args.minStatus : undefined,
        pathPrefix: typeof args.pathPrefix === 'string' ? args.pathPrefix : undefined,
        sinceMinutes: typeof args.sinceMinutes === 'number' ? args.sinceMinutes : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        // Scoped by projectId as well, so another project's branch id reads nothing.
        branchId: typeof args.branchId === 'string' && args.branchId.trim() ? args.branchId.trim() : null,
      })
      const lines = rows.slice(0, 15).map((r) => `• ${r.timestamp} ${r.method} ${r.path} → ${r.status} (${r.latencyMs}ms)`)
      return finalize({
        ok: true,
        summary: rows.length
          ? `Requests served, newest first:\n${lines.join('\n')}` + (rows.length > 15 ? `\n…${rows.length - 15} more in data.requests.` : '')
          : 'No requests match. Only traffic to this project\'s runtime API (/api/v2, /db, /auth, /fn, /storage, /realtime) is recorded.',
        data: { requests: rows },
      })
    }

    // ── Integrations: capabilities and a key re-check ─────────────────────
    if (name === 'list_integration_capabilities' || name === 'verify_integration_key') {
      const i = await import('@/lib/integrations/agent-actions')
      return finalize(name === 'list_integration_capabilities'
        ? await i.integrationCapabilities(ctx.projectId, args)
        : await i.verifyIntegration(ctx.projectId, args))
    }

    // ── End-user auth email (the Auth page) ───────────────────────────────
    if (AUTH_EMAIL_TOOLS.has(name)) {
      const e = await import('@/lib/email/agent-actions')
      const actor = { userId: ctx.userId, projectId: ctx.projectId }
      const run: Record<string, () => Promise<{ ok: boolean; summary: string; data?: unknown; code?: string }>> = {
        get_auth_email_settings: () => e.emailSettings(actor),
        set_auth_smtp: () => e.setSmtp(actor, args),
        test_auth_smtp: () => e.testSmtp(actor, args),
        remove_auth_smtp: () => e.removeSmtp(actor),
        set_auth_email_template: () => e.setEmailTemplate(actor, args),
        reset_auth_email_template: () => e.resetEmailTemplate(actor, args),
        set_auth_email_policy: () => e.setEmailPolicy(actor, args),
      }
      return finalize(await run[name]())
    }

    // ── Connection identity ───────────────────────────────────────────────
    if (name === 'get_connection_identity') {
      const { connectionIdentity } = await import('@/lib/mcp/identity')
      return finalize(await connectionIdentity(ctx))
    }

    // ── Deploy: version history ───────────────────────────────────────────
    if (name === 'list_deploy_versions') {
      const { listPublishedVersions } = await import('@/lib/deployment/published-versions')
      const history = await listPublishedVersions(ctx.projectId)
      if (!history) return finalize({ ok: false, summary: 'Project not found.' })
      const lines = history.versions.slice(0, 15).map((v) =>
        `• v${v.version} (${v.id}) ${v.publishedAt}: ${v.changeSummary}` +
        (v.isActive ? ' [serving]' : '') + (v.canRollback ? '' : ' [cannot roll back to]'))
      return finalize({
        ok: true,
        summary: history.versions.length
          ? `Published versions, newest first:\n${lines.join('\n')}`
          : 'Nothing has been published yet. The backend is fully usable unpublished; deploy { action: "deploy" } publishes a version.',
        data: history,
      })
    }

    // ── Webhook delivery replay (DEAD → re-attempt) ───────────────────────
    if (name === 'replay_webhook_delivery') {
      const { replayDelivery } = await import('@/lib/services/trigger-service')
      const id = String(args.id ?? '')
      const deliveries = toolFor(ctx, 'list_webhook_deliveries', 'webhooks { action: "trigger_deliveries" }')
      if (!id) return finalize({ ok: false, summary: `\`id\` is required (from ${deliveries}).` })
      const result = await replayDelivery(ctx.projectId, id)
      if (!result.success) {
        return finalize({ ok: false, summary: `Replay failed: ${result.error ?? 'unknown error'}` })
      }
      return finalize({
        ok: true,
        summary:
          `✅ Replayed delivery \`${id}\`. The webhook was re-signed with the current secret and sent again. ` +
          `Use ${deliveries} to see the new attempt's status.`,
      })
    }

    // ── Webhook delivery log (read-only) ──────────────────────────────────
    if (name === 'list_webhook_deliveries') {
      const { listDeliveryLogs } = await import('@/lib/services/trigger-service')
      const status = args.status as 'SUCCESS' | 'FAILED' | 'DEAD' | undefined
      const limit = Math.min(100, Math.max(1, Number(args.limit ?? 25)))
      const logs = await listDeliveryLogs(ctx.projectId, { status, limit })
      if (!logs || logs.length === 0) {
        return finalize({
          ok: true,
          summary: status
            ? `No webhook deliveries with status=${status} in the last ${limit}.`
            : `No webhook deliveries yet on this project.`,
          data: { deliveries: [] },
        })
      }
      const lines = logs.slice(0, 10).map((d: any) =>
        `• ${d.status} — ${d.eventType} on \`${d.table}\` — HTTP ${d.statusCode ?? 'n/a'} ` +
        `— attempt ${d.attemptCount}${d.error ? ` — ${String(d.error).slice(0, 80)}` : ''}`
      )
      return finalize({
        ok: true,
        summary:
          `Recent webhook deliveries${status ? ` (status=${status})` : ''}:\n` +
          lines.join('\n') +
          (logs.length > 10 ? `\n…and ${logs.length - 10} more. Open the deliveries tab for the full list.` : ''),
        data: { deliveries: logs.slice(0, limit) },
      })
    }

    // ── Repair: apply_proposal ────────────────────────────────────────────
    if (name === 'apply_proposal') {
      const { loadAndApplyActiveProposal } = await import('../proposals/apply')
      const report = await loadAndApplyActiveProposal({
        projectId: ctx.projectId,
        sessionToken: ctx.sessionToken,
        scope: args.scope === 'all' ? 'all' : 'executable_only',
      })
      if (!report) return finalize({ ok: false, summary: 'No active proposal to apply.' })
      return finalize({
        ok: report.failed === 0,
        summary: clip(report.markdown),
        data: { attempted: report.attempted, succeeded: report.succeeded, failed: report.failed },
      })
    }

    // ── Repair: fix_backend ───────────────────────────────────────────────
    if (name === 'fix_backend') {
      const act = FIX_TARGET_TO_ACTION[String(args.target)]
      if (!act) return finalize({ ok: false, summary: `Unknown fix target: ${args.target}` })
      return finalize(
        await runExecutor({ action: act, params: { tableName: args.tableName } }, ctx),
      )
    }

    // ── Findings: list_findings ───────────────────────────────────────────
    if (name === 'list_findings') {
      const { prisma } = await import('@/lib/db/prisma')
      const findings = await prisma.healthFinding.findMany({
        where: { projectId: ctx.projectId, status: { in: ['open', 'pending_approval'] } },
        orderBy: { detectedAt: 'desc' },
        take: 30,
      })
      if (findings.length === 0) {
        return finalize({ ok: true, summary: 'No open issues — the backend is healthy.', data: { findings: [] } })
      }
      // A finding Backenly holds for a person says so, why, and until when: the
      // agent otherwise reads a held fix as one Backenly never makes.
      const { holdsOf, holdLine } = await import('@/lib/autonomy/finding-holds')
      const { suggestedStatementOf } = await import('@/lib/core/fix-actions')
      const holds = await holdsOf(ctx.projectId, findings).catch(() => null)
      const rows = findings.map((f) => {
        const det = (f.details ?? {}) as Record<string, unknown>
        const target = [det.tableName, det.columnName].filter(Boolean).join('.')
        const hold = holds?.get(f.id)
        // The statement a finding Backenly does not repair hands over, such as
        // the migration that makes a column match its data.
        const sql = suggestedStatementOf(f.type, det)
        return {
          id: f.id,
          type: f.type,
          severity: f.severity,
          status: f.status,
          target: target || undefined,
          reason: det.reason,
          ...(hold ? { hold } : {}),
          ...(sql ? { sql } : {}),
        }
      })
      const listLines = rows.map(
        (r) => `- id=${r.id} | ${r.type} | ${r.severity}${r.hold ? ` | ${holdLine(r.hold)}` : ''}${r.target ? ` | ${r.target}` : ''}${r.reason ? ` | ${r.reason}` : ''}`,
      )
      const waiting = rows.filter((r) => r.hold).length
      const head = waiting > 0 ? `Open issues (${waiting} waiting for a person; why is in each one's hold.why):` : 'Open issues:'
      // Said before the list, which the clip may cut.
      const advice = rows.some((r) => 'sql' in r)
        ? ['Backenly does not apply the issues that carry `sql`: that statement is the fix, run with apply_migration once the owner agrees.']
        : []
      return finalize({ ok: true, summary: clip([head, ...advice, ...listLines].join('\n')), data: { findings: rows } })
    }

    // ── Findings: resolve_finding ─────────────────────────────────────────
    if (name === 'resolve_finding') {
      const { resolveFindingFromChat, findResolvableFinding } = await import('@/lib/core/auto-fix-engine')
      let fid = typeof args.findingId === 'string' ? args.findingId.trim() : ''
      if (!fid) {
        const match = await findResolvableFinding(ctx.projectId, {
          findingType: typeof args.findingType === 'string' ? args.findingType : undefined,
          tableName: typeof args.tableName === 'string' ? args.tableName : undefined,
          columnName: typeof args.columnName === 'string' ? args.columnName : undefined,
        })
        if (!match) {
          return finalize({
            ok: false,
            summary:
              'No matching open issue found. Call list_findings to see exact ids, or use read_backend_state + fix_backend to repair directly.',
          })
        }
        fid = match
      }
      // A coding agent on a protected production changes neither its rules nor
      // its schema without a person: a fix it would apply itself goes where a
      // person approves it instead (lib/branches/protection.ts).
      const forPerson = ctx.agentSurface === true &&
        (await import('@/lib/branches/protection').then((m) => m.isProductionProtected(ctx.projectId)))
      const res = await resolveFindingFromChat(fid, ctx.projectId, {
        confirmed: ctx.destructiveConfirmed,
        userId: ctx.userId,
        ...(forPerson ? { forPerson: true } : {}),
      })
      // 'fixed' is success. needs_confirmation / notify / failed are surfaced as
      // ok:false so the model relays the message (where a person approves the
      // fix, or the manual step) rather than claiming it fixed something.
      return finalize({
        ok: res.outcome === 'fixed',
        summary: clip(res.message),
        data: { outcome: res.outcome, findingId: res.findingId, findingType: res.findingType },
      })
    }

    // ── Operator briefing: get_pending_incidents ──────────────────────────
    // The 3am dossier for a returning agent: what autonomy detected, fixed,
    // or queued since anyone last looked. Read-only aggregation.
    if (name === 'get_pending_incidents') {
      const { prisma } = await import('@/lib/db/prisma')
      const { listPendingAgentApprovals } = await import('@/lib/mcp/pending-approvals')
      const { summariseFinding } = await import('@/lib/core/finding-summaries')
      const { fixVerificationOf } = await import('@/lib/autonomy/resolution')
      const { loadSensorState } = await import('@/lib/autonomy/sensor-state')
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000)

      const { listPublishedVersions } = await import('@/lib/deployment/published-versions')
      const [open, approvals, driftPending, autoFixed, published, latestChange, sensors] = await Promise.all([
        prisma.healthFinding.findMany({
          where: { projectId: ctx.projectId, status: { in: ['open', 'pending_approval'] } },
          orderBy: { detectedAt: 'desc' },
          take: 25,
        }),
        listPendingAgentApprovals(ctx.projectId, 10).catch(() => []),
        // In the project's region, where they are captured. Null when they could
        // not be read: "0 external changes" is a claim, not a default.
        (await import('@/lib/data-plane/regional')).projectDriftEvents(ctx.projectId)
          .then((events) => events.countPending(ctx.projectId))
          .catch(() => null),
        prisma.healthFinding.findMany({
          where: { projectId: ctx.projectId, status: 'auto_fixed', fixAppliedAt: { gte: since24h } },
          orderBy: { fixAppliedAt: 'desc' },
          take: 10,
        }),
        // The two things a person can restore: a published version (the Deploy
        // page's v1, v2, …, from the same authority) and the state before one
        // governed change. This used to name the internal schema snapshot
        // counter as "Latest restore point: v48 (16 tables, …)", on a project
        // whose Deploy page listed v1 to v3 and 12 tables: that counter is
        // taken around every migration and repair, counts Backenly's own
        // tables, and is not what either restore uses (production, 2026-12-01).
        listPublishedVersions(ctx.projectId).catch(() => null),
        prisma.backendChange.findFirst({
          where: { projectId: ctx.projectId },
          orderBy: { seq: 'desc' },
          select: { seq: true, createdAt: true },
        }).catch(() => null),
        loadSensorState(ctx.projectId),
      ])

      const sevRank: Record<string, number> = { critical: 0, warning: 1, info: 2 }
      const openRows = open
        .sort((a, b) => (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3))
        .map((f) => ({
          id: f.id,
          type: f.type,
          severity: f.severity,
          status: f.status,
          detectedAt: f.detectedAt.toISOString(),
          summary: summariseFinding(f.type, f.details as Record<string, unknown>),
          // Only a diagnosis made from the evidence the finding carries now.
          diagnosis: withProvenance(currentDiagnosis(f.type, (f.details ?? {}) as Record<string, unknown>)),
        }))
      // A repair is "fixed" only when a re-check confirmed it. The rest ran
      // without confirmation and are reported as exactly that.
      const repairRows = autoFixed.map((f) => ({
        type: f.type,
        fixedAt: f.fixAppliedAt?.toISOString(),
        verified: fixVerificationOf(f.details as Record<string, unknown>) === 'confirmed',
        summary: summariseFinding(f.type, f.details as Record<string, unknown>),
      }))
      const fixedRows = repairRows.filter((r) => r.verified)
      const unconfirmedRows = repairRows.filter((r) => !r.verified)

      // ── TWO queues wait on a human, and they are not the same queue ──────
      //
      // `agentApprovalRequest` holds destructive operations an AGENT asked for.
      // `healthFinding{status:'pending_approval'}` holds fixes the AUTONOMY LOOP
      // prepared or escalated. The Autonomy page counts the second; this
      // briefing counted only the first and labelled it "awaiting human
      // approval" — so the dashboard could say "Awaiting approval: 2 ·
      // Escalated: 2" in the same moment this said "0 awaiting human approval".
      //
      // Both numbers were correct about different things and the labels made
      // them look like one contradictory number. Count both, name both.
      const escalatedFindings = openRows.filter((r) => r.status === 'pending_approval')
      const waitingTotal = approvals.length + escalatedFindings.length

      const lines: string[] = [
        `Backend briefing: ${openRows.length} open issue${openRows.length === 1 ? '' : 's'}, ` +
        `${waitingTotal} waiting on you ` +
        `(${approvals.length} agent-requested operation${approvals.length === 1 ? '' : 's'} in the Review Queue, ` +
        `${escalatedFindings.length} autonomy fix${escalatedFindings.length === 1 ? '' : 'es'} escalated), ` +
        `${fixedRows.length} fixed and confirmed by a re-check in the last 24h` +
        (unconfirmedRows.length > 0 ? ` (${unconfirmedRows.length} more applied without confirmation)` : '') + ', ' +
        `${driftPending} external schema change${driftPending === 1 ? '' : 's'} pending adoption.`,
      ]
      if (openRows.length > 0) {
        lines.push('', 'Open issues (worst first):')
        for (const r of openRows.slice(0, 10)) {
          lines.push(`- [${r.severity}] ${r.summary} (id=${r.id}${r.status === 'pending_approval' ? ', escalated — waiting on your approval' : ''})`)
        }
      }
      if (approvals.length > 0) {
        lines.push('', 'Operations an agent requested, waiting in the Review Queue (only the human can approve, from the dashboard):')
        for (const a of approvals) lines.push(`- ${a.tool} on ${a.target} (id=${a.id})`)
      }
      if (fixedRows.length > 0) {
        lines.push('', 'Fixed in the last 24h, each confirmed by a re-check:')
        for (const r of fixedRows.slice(0, 5)) lines.push(`- ${r.summary}`)
      }
      if (unconfirmedRows.length > 0) {
        lines.push('', 'Applied in the last 24h but NOT confirmed (nothing could re-check them; verify before relying on them):')
        for (const r of unconfirmedRows.slice(0, 5)) lines.push(`- ${r.summary}`)
      }
      if (driftPending > 0) {
        lines.push('', `${driftPending} schema change(s) arrived over a direct DB connection — call adopt_external_schema to fold them into the contract, or review under Autonomy.`)
      }
      const latestPublished = published?.versions[0]
      if (latestPublished || latestChange) {
        lines.push(
          '',
          'What can be restored (a person approves each restore):' +
            (latestPublished
              ? ` v${latestPublished.version} is the latest published version (${latestPublished.publishedAt.slice(0, 10)}), ` +
                'and deploy { action: "rollback", version } restores the backend to a published version.'
              : ' no version has been published yet.') +
            (latestChange
              ? ` The state before each change is kept too: change #${latestChange.seq} (${latestChange.createdAt.toISOString().slice(0, 10)}) ` +
                'is the latest, deploy { action: "changes" } lists them, and deploy { action: "revert_change", changeId } restores one.'
              : ''),
        )
      }
      if (openRows.length === 0 && approvals.length === 0 && driftPending === 0) {
        // An empty queue is evidence only for the checks that ran. Say which
        // could not, rather than calling the backend healthy.
        const blind = sensors?.errored ?? []
        lines.push(
          '',
          sensors
            ? `Nothing is waiting: the ${sensors.ran} check(s) that ran on the last pass (${sensors.at}) found no issues.` +
              (blind.length > 0
                ? ` ${blind.length} check(s) could not run (${blind.map((b) => b.title).slice(0, 3).join(', ')}), so problems there would not appear here.`
                : '')
            : 'Nothing is waiting, but there is no recent record of which checks ran, so this is not a statement that the backend is healthy.',
        )
      }

      return finalize({
        ok: true,
        summary: clip(lines.join('\n'), 2400),
        data: {
          openFindings: openRows,
          /** Destructive operations an AGENT requested (agentApprovalRequest). */
          pendingApprovals: approvals,
          /** Fixes the AUTONOMY LOOP escalated (healthFinding.pending_approval). */
          escalatedFindings,
          /** The number a UI should show as "waiting on you" — the two combined. */
          waitingOnHuman: waitingTotal,
          /** Repairs a re-check confirmed. */
          autoFixedLast24h: fixedRows,
          /** Repairs that ran without confirmation — not fixes until re-checked. */
          appliedUnconfirmedLast24h: unconfirmedRows,
          /** Which checks the loop's last pass could run. */
          sensors,
          /** Schema changes over a direct connection not yet adopted; null when unreadable. */
          pendingDriftEvents: driftPending,
          /**
           * What a person can restore: the latest published version (as the
           * Deploy page lists them) and the latest governed change, whose
           * checkpoint revert_change restores. Null where there is none.
           */
          restorePoints: {
            latestPublishedVersion: latestPublished
              ? { version: latestPublished.version, publishedAt: latestPublished.publishedAt }
              : null,
            latestChange: latestChange ? { seq: latestChange.seq, createdAt: latestChange.createdAt.toISOString() } : null,
          },
        },
      })
    }

    // ── Direct access: get_database_credentials ───────────────────────────
    // READ_ONLY provisions on demand (SELECT-only role). It DOES grant more
    // reach than db_query — full SQL, not a filter DSL — which is why
    // `run_query` now exposes that same power through a governed, audited tool
    // instead of leaving a connection string as the only way to get it.
    // READ_WRITE is returned only when
    // the human already armed it in Connect → Direct: the dashboard click is
    // the consent artifact, so a scoped agent key can never self-grant DDL.
    if (name === 'get_database_credentials') {
      /** Attach the project's direct-access posture to any result shape. */
      const withAccess = <T extends { data?: unknown }>(r: T, access: Record<string, unknown>): T => ({
        ...r,
        data: { ...(r.data as Record<string, unknown> | undefined), ...access },
      })
      const mode = args.mode === 'READ_WRITE' ? 'READ_WRITE' as const : 'READ_ONLY' as const
      const da = await import('@/lib/services/direct-access')
      const status = await da.getDirectAccessStatus(ctx.projectId)
      // Nothing outside Backenly can reach this project's database, so no
      // string is issued, and the answer says why and what does work instead.
      if (!status.available) {
        return finalize({
          ok: false,
          code: 'DIRECT_ACCESS_UNAVAILABLE',
          summary:
            `${status.unavailable ?? da.DIRECT_ACCESS_UNAVAILABLE_MESSAGE} Read with run_query (SQL, read-only, ` +
            'nothing to install), change rows through the REST API, change the schema with apply_migration, and take a ' +
            'full pg_dump file from Connect → Postgres → Backups.',
          data: { available: false, ...(status.unavailableReason ? { reason: status.unavailableReason } : {}) },
        })
      }

      const existing = status.credentials.find((c) => c.mode === mode)

      const describe = (c: typeof status.credentials[number], provisioned: boolean) => ({
        ok: true as const,
        summary: clip([
          `${provisioned ? 'Provisioned' : 'Existing'} ${mode === 'READ_ONLY' ? 'read-only' : 'read-write'} Postgres access: role ${c.roleName} @ ${c.host}:${c.port}/${c.database} (${status.pooler ? 'through the connection pooler, sslmode=verify-full' : 'TLS required'}, search_path pinned to ${status.schema}).`,
          ...(status.pooler && c.transactionConnectionString
            ? [
                `data.connectionString is port ${status.pooler.sessionPort}, session pooling: migrations, psql, pg_dump and anything that holds a session. ` +
                  `data.transactionConnectionString is port ${status.pooler.transactionPort}, transaction pooling: application traffic and serverless functions. ` +
                  `Prisma: url on ${status.pooler.transactionPort}, directUrl (Prisma Migrate) on ${status.pooler.sessionPort}. ` +
                  "The psql and pg_dump commands add sslrootcert=system, which psql 16 or later reads as the system's trusted roots.",
              ]
            : []),
          ...(c.passwordShown === 'once' && !c.password
            ? [
                "The password is not in these strings: a read-write login's password on this database is shown only when the login is made or " +
                  'rotated, and nothing keeps it. Ask the person for the one they saved, or ask them to rotate the login in Connect → Postgres, ' +
                  'and put it in place of [YOUR-PASSWORD].',
              ]
            : []),
          ...(c.passwordShown === 'rotate'
            ? [
                'This login was made before the project had a database of its own, so it does not connect through the pooler yet: ' +
                  'ask the person to rotate it in Connect → Postgres, which gives it a password that does.',
              ]
            : []),
          ...(typeof status.connectionLimit === 'number'
            ? [
                `Each login may hold ${status.connectionLimit} connections at once on this project's plan.` +
                  // What the number covers through the pooler: each port has its own share of it.
                  (status.connectionShares &&
                  status.pooler &&
                  status.connectionShares.session + status.connectionShares.transaction === status.connectionLimit
                    ? ` ${status.connectionShares.session} of them on port ${status.pooler.sessionPort} (sessions) and ${status.connectionShares.transaction} on port ${status.pooler.transactionPort} (transactions): using one port never takes from the other. A session on port ${status.pooler.sessionPort} beyond its share waits up to 5 seconds for one to close, then is refused with query_wait_timeout: end the session holding it (a psql left open, say) and run it again.`
                    : ''),
              ]
            : []),
          mode === 'READ_ONLY'
            ? 'SELECT-only — safe for inspection, EXPLAIN, BI, and pg_dump (run pg_dump with --enable-row-security; the returned pgDumpCommand includes it). It cannot mutate anything.'
            : c.schemaChanges === 'allowed'
              ? 'Rows and schema: the project owner allowed schema changes over it. They skip approvals and History and are observed as drift — call adopt_external_schema when you finish migrating.'
              : c.schemaChangesUnavailable === 'shared_database'
                ? 'Rows only: schema changes over it are refused (permission denied), and cannot be allowed on this database, which other projects share. Change the schema with apply_migration, which is governed, verified and reversible.'
                : 'Rows only: schema changes over it are refused (permission denied). Change the schema with apply_migration, which is governed, verified and reversible.',
          'The connection string is in data.connectionString — treat it as a secret (do not write it into code, files, or logs; reference it from env).',
        ].join('\n'), 2000),
        data: {
          mode: c.mode,
          ...(c.schemaChanges ? { schemaChanges: c.schemaChanges } : {}),
          ...(c.schemaChangesUnavailable ? { schemaChangesUnavailable: c.schemaChangesUnavailable } : {}),
          roleName: c.roleName,
          host: c.host,
          port: c.port,
          database: c.database,
          schema: status.schema,
          passwordShown: c.passwordShown,
          connectionString: c.connectionString,
          ...(c.transactionConnectionString ? { transactionConnectionString: c.transactionConnectionString, transactionPort: c.transactionPort } : {}),
          ...(typeof status.connectionLimit === 'number' ? { connectionLimit: status.connectionLimit } : {}),
          psqlCommand: c.psqlCommand,
          pgDumpCommand: c.pgDumpCommand,
          // Schemas and roles the project made itself over this login
          // (lib/services/own-roles.ts), and how another is made. In data, not
          // the summary: that is cut at its limit, from the end.
          ...(c.schemaChanges === 'allowed' && status.own
            ? {
                ownSchemasAndRoles: {
                  howTo:
                    "For a plugin, tenant or service that needs a schema and a role of its own: CREATE SCHEMA works as usual; instead of CREATE ROLE run SELECT backenly.create_role('<name>', '<password>', '<schema>') over this login. It returns the role's name in Postgres, to connect with and to GRANT to. These schemas can use the project's tables; nothing in the project's own schema can use them.",
                  schemas: status.own.schemas.map((s) => s.name),
                  roles: status.own.roles.map((r) => ({ name: r.name, role: r.role, canLogIn: r.canLogIn })),
                },
              }
            : {}),
        },
      })

      // ── The arm status is ALWAYS reported, on every branch ─────────────────
      //
      // There was no way to ask "is read-write armed?" without REQUESTING it and
      // reading the refusal, and no link to hand the human. Two sessions dead-
      // ended here. Both facts are cheap — `status` is already loaded — so both
      // ride along on every response, and the refusal carries the deep link.
      const appUrl = publicOrigin()
      const armUrl = `${appUrl}/app/projects/${ctx.projectId}/connect?tab=postgres`
      const access = {
        readOnlyProvisioned: status.credentials.some((c) => c.mode === 'READ_ONLY'),
        readWriteArmed: status.credentials.some((c) => c.mode === 'READ_WRITE'),
        armReadWriteUrl: armUrl,
      }

      if (existing) return finalize(withAccess(describe(existing, false), access))
      if (mode === 'READ_ONLY') {
        const cred = await da.provisionDirectAccess(ctx.projectId, 'READ_ONLY')
        return finalize(withAccess(describe({ ...cred }, true), access))
      }
      return finalize({
        ok: false,
        needsUser: true,
        code: 'WRITE_ACCESS_NOT_ARMED',
        summary:
          'Read-write database access is not armed for this project, so there is no read-write connection ' +
          'string to hand you. Only the project OWNER can arm it, and it is one click:\n\n' +
          `  ${armUrl}\n\n` +
          'Give the human that link and ask them to create read-write credentials (Connect → Postgres). The login ' +
          'reads and writes rows; schema changes over it stay refused unless the owner allows them there, which a ' +
          'database other projects share never lets them do. Then ' +
          'call this tool again with mode=READ_WRITE.\n' +
          'Read-only access needs no approval and is available right now via mode=READ_ONLY — it covers ' +
          'inspection, EXPLAIN, BI and pg_dump (with --enable-row-security — the returned pgDumpCommand includes it). For SCHEMA CHANGES you do not need direct access at all: ' +
          'apply_migration takes ordinary DDL and is governed, verified and reversible.',
        data: access,
      })
    }

    // ── Verify: run_test ──────────────────────────────────────────────────
    if (name === 'run_test') {
      const { runEndpointTest } = await import('./verifier')
      const result = await runEndpointTest({
        projectId: ctx.projectId,
        tableName: String(args.tableName ?? ''),
        operation: (args.operation as 'list' | 'create' | 'get') ?? 'list',
        sessionToken: ctx.sessionToken,
      })
      return finalize({
        ok: result.ok,
        summary: result.summary,
        data: result,
      })
    }

    // ── Change history and recovery (lib/changes) ─────────────────────────
    if (name === 'list_schema_changes') {
      const { listChanges } = await import('@/lib/changes/history')
      const limit = Math.max(1, Math.min(50, Number(args.limit ?? 15) || 15))
      const { changes, windowDays } = await listChanges(ctx.projectId, { limit })
      if (changes.length === 0) {
        return finalize({ ok: true, summary: 'No changes recorded yet. Every governed change to the production backend is recorded here, with a checkpoint, from the first one on.', data: { changes: [], windowDays } })
      }
      const OUTCOME: Record<string, string> = {
        healthy: 'applied and verified',
        unverified: 'applied, not verified',
        // Failed while running or in verification: the note says which, and why.
        recovered: 'failed, recovered automatically',
        restored: 'restored to the state before it',
        awaiting_approval: 'failed, recovery waiting for a person',
        kept: 'failed, kept as it is by a person',
        needs_attention: 'failed, needs a person',
        in_progress: 'in progress',
      }
      const lines = changes.map((c) => {
        const restore = c.action?.available ? `${c.action.kind} available` : c.action?.reason ?? 'no restore available'
        // A branch merge names who merged it and who wrote it; any other change, who made it.
        return `• #${c.seq} (${c.id}) ${c.summary} · ${OUTCOME[c.outcome.state] ?? c.outcome.state} · ${c.merge?.credit ?? c.actor.label} · ${c.createdAt}` +
          `${c.outcome.note ? `\n  ${c.outcome.note}` : ''}\n  ${restore}`
      })
      return finalize({
        ok: true,
        summary: `Changes, newest first:\n${lines.join('\n')}\n\n` +
          'To ask for the state before one, use deploy { action: "revert_change", changeId }: a person approves it.',
        data: {
          windowDays,
          changes: changes.map((c) => ({
            changeId: c.id, seq: c.seq, summary: c.summary, outcome: c.outcome.state, note: c.outcome.note,
            actor: c.actor.label, createdAt: c.createdAt, touched: c.touched,
            // A branch merge: its branch and who wrote it, apart from `actor`, who
            // merged it. authorsRecorded false: who wrote it was not recorded.
            ...(c.merge
              ? {
                  merge: {
                    branch: c.merge.branch,
                    writtenBy: c.merge.authors.map((a) => a.label),
                    authorsRecorded: c.merge.authorsRecorded,
                    credit: c.merge.credit,
                  },
                }
              : {}),
            canRestore: !!c.action?.available && c.action.kind === 'restore',
            ...(c.action && !c.action.available ? { whyNot: c.action.reason } : {}),
          })),
        },
      })
    }

    if (name === 'revert_schema_change') {
      // Reached only once a person has decided: over MCP the call is parked
      // for approval, and in a brain run the destructive gate stops it first.
      // What the person approved travels in `acknowledged`, computed by
      // Backenly when the request was made, never taken from the agent.
      const changeId = String(args.changeId ?? '').trim()
      if (!changeId) return finalize({ ok: false, summary: '`changeId` is required. list_schema_changes gives each change\'s id.' })
      if (!ctx.destructiveConfirmed) {
        return finalize({ ok: false, summary: 'A restore runs only once a person approves it.', code: 'DESTRUCTIVE_NEEDS_APPROVAL' })
      }
      const { recoverChange, describeBroughtBack } = await import('@/lib/changes/recovery')
      const acknowledged = (args.acknowledged && typeof args.acknowledged === 'object' ? args.acknowledged : null) as Record<string, number> | null
      const out = await recoverChange(ctx.projectId, changeId, {
        mode: 'approved',
        actorUserId: ctx.userId ?? null,
        acknowledged,
      })
      if (!out.ok) {
        // This tsconfig does not narrow on a boolean discriminant.
        const fail = out as Extract<typeof out, { ok: false }>
        const blocked = fail.blockedBy?.length ? ` Restore ${fail.blockedBy.map((b) => `#${b.seq}`).join(', ')} first.` : ''
        return finalize({ ok: false, summary: `${fail.error}${blocked}`, code: fail.code, data: fail })
      }
      const done = out as Extract<typeof out, { ok: true }>
      const kept = done.impact.items.filter((i) => i.needsApproval)
      const back = describeBroughtBack(done.broughtBack ?? [])
      return finalize({
        ok: true,
        summary:
          `Restored the state before this change, and verified it (recorded as #${done.recoverySeq}).` +
          (back ? ` It brought back ${back}.` : '') +
          (kept.length ? ` Kept in a recovery snapshot, as approved: ${kept.map((i) => i.detail).join(' ')}` : ''),
        data: done,
      })
    }

    if (name === 'rollback_deploy') {
      // Reached only once a person has approved it: over MCP and in a brain run
      // the call is parked first, with Backenly's list of the changes it would
      // undo (lib/mcp/approvals.ts). `steps` is that list; if the history moved
      // since, nothing runs. The person who approved is the one who restores.
      if (!ctx.destructiveConfirmed) {
        return finalize({ ok: false, summary: 'Restoring the backend to a published version runs only once a person approves it.', code: 'DESTRUCTIVE_NEEDS_APPROVAL' })
      }
      if (!ctx.userId) return finalize({ ok: false, summary: 'A restore needs the person who approved it.', code: 'NO_APPROVER' })
      const { restoreToVersion } = await import('@/lib/changes/range')
      const out = await restoreToVersion(
        ctx.projectId,
        { version: args.version, deploymentId: args.deploymentId },
        { actorUserId: ctx.userId, approvedSteps: args.steps, via: 'APPROVAL' },
      )
      if (!out.ok) {
        const fail = out as Extract<typeof out, { ok: false }>
        return finalize({ ok: false, summary: fail.error, code: fail.code })
      }
      const { version, outcome, versionCurrent } = out as Extract<typeof out, { ok: true }>
      const restored = outcome.restored.map((r) => `#${r.seq}`).join(', ')
      const kept = outcome.kept.length ? ` Left as they are: ${outcome.kept.map((k) => `#${k.seq} (${k.reason})`).join(' ')}` : ''
      if (outcome.stoppedAt) {
        return finalize({
          ok: true,
          summary:
            `Partly restored toward v${version}: ${restored ? `undid ${restored}, then ` : ''}stopped at #${outcome.stoppedAt.seq}. ` +
            `${outcome.stoppedAt.reason} A person reviews that change in History; asking again finishes restoring to v${version}.${kept}`,
          data: out,
        })
      }
      return finalize({
        ok: true,
        summary: outcome.restored.length
          ? `Restored the backend to v${version}: undid ${outcome.restored.length} change${outcome.restored.length === 1 ? '' : 's'} newest first (${restored}), each verified.${kept}${versionCurrent ? ` v${version} is the current version.` : ''}`
          : `Nothing to restore: the backend is already as it was when v${version} was published.${kept}`,
        data: out,
      })
    }

    // ── Mutations ─────────────────────────────────────────────────────────
    const builder = TOOL_TO_ACTION[name]
    if (builder) {
      const result = await runExecutor(builder(args), ctx)
      // Track tables created this turn so fix_backend on them is gated by the
      // pre-flight validator. Only on success — failed creates do not "exist".
      if (result.ok && name === 'create_table' && typeof args.tableName === 'string') {
        ctx.createdThisTurn?.add(args.tableName)
      }
      // Event-driven autonomy: fire a debounced reconciler kick so the loop
      // closes the FK-index / missing-API / RLS gap the mutation opened within
      // seconds, not on the next cron tick. Coalesces a chain of mutations in
      // one turn into a single probe. Fire-and-forget — never blocks the tool.
      if (result.ok && shouldKickFor(name)) {
        kickReconciler(ctx.projectId, name)
      }
      return finalize(result)
    }

    return finalize({ ok: false, summary: `Unknown tool: ${name}` })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Tool threw'
    return finalize({ ok: false, summary: clip(msg) })
  }
}

async function runExecutor(
  action: AIAction,
  ctx: ToolDispatchContext,
): Promise<ToolResult> {
  // When a human approved this exact call (lib/mcp/approvals.ts sets
  // destructiveConfirmed on the approved dispatch only), or the MCP tool route
  // already applied its own approval rule, forward `confirmed:true` so the
  // executor's second gate does not ask again for a confirmation that was
  // already given. The brain's agent loop never sets either flag.
  const confirmedParams = (ctx.destructiveConfirmed || ctx.mcpOwnerConfirmed)
    ? { ...(action.params || {}), confirmed: true }
    : action.params
  // Deploys and rollbacks write audit rows that name a person. executeAction
  // has no user argument, so the executors used to record the project owner
  // acting "from CHAT" even when an org admin approved an agent's call. Name
  // the real actor and how the call was authorised; set here, after the tool
  // mapper, so no argument an agent sends can stand in for them (DEP-11).
  const audited = ACTOR_AUDITED_ACTIONS.has(action.action) && ctx.userId
    ? {
        ...(confirmedParams || {}),
        actorUserId: ctx.userId,
        actorVia: ctx.destructiveConfirmed ? 'APPROVAL' : ctx.mcpOwnerConfirmed ? 'API' : 'CHAT',
      }
    : confirmedParams
  // A read-only key never starts a run of the readiness checks, which write
  // test rows (rolled back) and sign a test user up: its read gets the latest
  // run's result. Set here, from the key as the MCP guard decided it, never
  // from an argument.
  //
  // On a protected production a coding agent changes neither the access rules
  // nor the function code without a person (lib/branches/protection.ts), so
  // readiness's fixes leave the rules of tables that have none, and a
  // connected integration stores its key but wires no function (their code is
  // written by Backenly's model), each saying so. Also from the door and the
  // project, never from an argument.
  //
  // A publish runs readiness with its fixes, which add rules to tables that
  // have none and switch off placeholder functions, before anything else: none
  // of that is on the card a person approves for an agent's deploy, so on a
  // protected production an agent's publish, and one a person approved from an
  // agent's request (every approved call is one), applies neither.
  //
  // generate_api, for a table production has but the platform's registry does
  // not, ran create_table on it first: the rules Backenly infers for it (and,
  // through the reconcile after it, for every table without any) and an
  // updatedAt trigger, none of it on a card. On a protected production an
  // agent's generate_api, and one a person approved from an agent's card,
  // records the table and registers its endpoints, nothing else.
  const mayHold =
    (ctx.agentSurface === true &&
      ((action.action === 'GET_READINESS' && confirmedParams?.autoFix === true) || action.action === 'STORE_INTEGRATION_KEY')) ||
    ((action.action === 'TRIGGER_DEPLOY' || action.action === 'GENERATE_API') && (ctx.agentSurface === true || ctx.destructiveConfirmed === true))
  const held = mayHold && (await import('@/lib/branches/protection').then((m) => m.isProductionProtected(ctx.projectId)))
  const params = action.action === 'GET_READINESS' || action.action === 'TRIGGER_DEPLOY'
    ? {
        ...(audited || {}),
        ...(action.action === 'GET_READINESS' ? { recentOnly: ctx.keyReadOnly === true } : {}),
        ...(held ? { rulesHeld: true } : {}),
      }
    : action.action === 'GENERATE_API'
      ? { ...(audited || {}), ...(held ? { registryOnly: true } : {}) }
      : held
        ? { ...(audited || {}), wiringHeld: true }
        : audited
  const result = await executeAction(
    { ...action, params },
    ctx.projectId,
    ctx.sessionToken,
    0,
    undefined,
    ctx.allowReplan ?? false,
  )
  if (result.success) {
    // Engine-side confirmation gate: stop the loop and surface the prompt to
    // the user. The model must NOT keep chaining tools after this — the next
    // user message ("CONNECT" / "DISCONNECT") is what proceeds.
    const requiresConfirmation = (result.data as any)?.requiresConfirmation === true
    // Preserve the established success shape unless postcondition verification
    // was unavailable. In that case expose a machine-readable uncertainty on
    // the same data channel the MCP route already forwards.
    const data = result.verification
      ? {
          ...(result.artifacts ?? {}),
          ...(result.data && typeof result.data === 'object' && !Array.isArray(result.data)
            ? result.data
            : result.data === undefined
              ? {}
              : { result: result.data }),
          verification: result.verification,
          ...(result.verificationError ? { verificationError: result.verificationError } : {}),
        }
      : result.artifacts ?? result.data
    return {
      ok: true,
      summary: clip(result.message || 'Done.'),
      data,
      ...(requiresConfirmation ? { terminal: true, needsUser: true } : {}),
    }
  }
  // ── `message` first, `error` second ───────────────────────────────────────
  //
  // This was the other way round, so an executor that took the trouble to write
  // "Cannot create a unique index on conversations (user_a, user_b) — the table
  // already contains duplicate rows; find them with SELECT … HAVING count(*) > 1"
  // had that replaced by the raw driver text in `error`. The actionable sentence
  // was computed and then thrown away in favour of the one the agent cannot act
  // on. `error` remains the fallback for executors that only set that field.
  //
  // `code` is forwarded so an agent can branch without regexing prose — the MCP
  // tool route already surfaces it, but nothing was ever putting it there.
  return {
    ok: false,
    summary: clip(result.message || result.error || 'Action failed.'),
    ...(result.code ? { code: result.code } : {}),
    ...(result.data !== undefined ? { data: result.data } : {}),
  }
}

function clip(s: string, max = 800): string {
  if (!s) return ''
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`
}

/**
 * A short human label for a tool call, e.g. "Creating table posts".
 *
 * Exported because `runBrain` needs the same phrasing for the `applied` list it
 * reports on a failed turn — a second, drifting copy of these strings inside the
 * agent is how "Applied 2 change(s): Securing conversations" ended up describing
 * something other than what the events said.
 */
export function humanTitle(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'read_backend_state': return 'Reading backend state'
    case 'get_instructions': return 'Reading the agent instructions'
    case 'get_backend_metadata': return 'Reading backend metadata'
    case 'get_project_overview': return 'Reading the project overview'
    case 'get_table_schema': return `Reading the schema of ${args.tableName ?? 'a table'}`
    case 'list_findings': return 'Checking open issues'
    case 'resolve_finding': return 'Resolving the issue'
    case 'get_pending_incidents': return 'Preparing your backend briefing'
    case 'get_database_credentials': return 'Fetching database credentials'
    case 'adopt_external_schema': return 'Adopting external schema changes'
    case 'create_table': return `Creating table ${args.tableName ?? ''}`.trim()
    case 'add_column': return `Adding column to ${args.tableName ?? ''}`.trim()
    case 'create_index': return `Indexing ${args.tableName ?? ''}`.trim()
    case 'generate_api': return `Generating API for ${args.tableName ?? ''}`.trim()
    case 'enable_auth': return 'Enabling authentication'
    case 'add_oauth_provider': return `Adding ${args.provider ?? 'OAuth'} sign-in`
    case 'create_bucket': return `Creating bucket ${args.bucketName ?? ''}`.trim()
    case 'set_rls': {
      // The commands actually named, in SQL order — the whole point of this tool
      // is that a subset stays a subset, so the title has to show which one.
      const named = ['select', 'insert', 'update', 'delete'].filter((c) => args[c] != null)
      return named.length && named.length < 4
        ? `Securing ${args.tableName ?? ''} · RLS (${named.join('/')} only)`.trim()
        : `Securing ${args.tableName ?? ''} · RLS (all four commands)`.trim()
    }
    case 'add_rls': {
      // Name the policy in the title so a failed owner-only attempt and a
      // successful retry on a different template read as distinct steps —
      // never as the contradictory "Cannot apply… ✓ Securing" same-label pair.
      const rlsLabels: Record<string, string> = {
        owner_read_write: 'owner-only', public_read: 'public-read',
        org_members: 'org-scoped', admin_only: 'admin-only', all_access: 'open',
      }
      const policy = args.policy
        ? ` · ${rlsLabels[String(args.policy)] ?? String(args.policy)} RLS`
        : ' with RLS'
      // A SCOPED edit names its commands in the title. "Securing profiles ·
      // custom RLS" read identically whether the call replaced all four
      // commands or two, which is how a run that reverted SELECT to owner-only
      // looked exactly like the run that had set it correctly.
      const cmds =
        args.commands && typeof args.commands === 'object' && !Array.isArray(args.commands)
          ? Object.keys(args.commands as Record<string, unknown>)
          : []
      const scope = cmds.length > 0 && cmds.length < 4 ? ` (${cmds.join('/')} only)` : ''
      return `Securing ${args.tableName ?? ''}${policy}${scope}`.trim()
    }
    case 'create_trigger': return `Adding ${args.on ?? ''} trigger on ${args.tableName ?? ''}`.trim()
    case 'sync_column':
      return `Keeping ${args.targetTable ?? ''}.${args.targetColumn ?? ''} in sync with ${args.sourceTable ?? ''}`.trim()
    case 'list_synced_columns': return 'Listing derived columns'
    case 'remove_sync_column':
      return `No longer maintaining ${args.targetTable ?? ''}.${args.targetColumn ?? ''}`.trim()
    case 'enable_realtime': return `Enabling realtime on ${args.tableName ?? ''}`.trim()
    case 'get_realtime_status': return 'Reading realtime status'
    case 'generate_function': {
      const t = String(args.trigger || 'http')
      const kind =
        t === 'http' ? 'HTTP function'
        : t === 'on_signup' ? 'signup function'
        : t.startsWith('on_') ? `${t.replace('on_', '')}-event function`
        : 'function'
      return `Generating ${kind} ${args.name ?? ''}`.trim()
    }
    case 'enable_vector_search': return `Enabling semantic search on ${args.tableName ?? ''}`.trim()
    case 'create_cron_job': return `Scheduling job (${args.schedule ?? ''})`.trim()
    case 'set_rate_limit': return `Setting rate limit on ${args.tableName ?? ''}`.trim()
    case 'generate_aggregate_api': return `Generating ${args.name ?? 'stats'} stats endpoint`.trim()
    case 'run_data_migration': {
      // It rewrites live rows, so the title names the tables it touches and
      // says when the call is only the dry run that counts them.
      const tables = Array.isArray(args.operations)
        ? [...new Set(args.operations.map((op) => op?.table).filter((t) => typeof t === 'string' && t !== ''))]
        : []
      const scope = tables.length ? ` in ${tables.join(', ')}` : ''
      return args.dryRun ? `Previewing a data migration${scope}` : `Migrating data${scope}`
    }
    case 'enable_teams': return 'Setting up team multi-tenancy'
    case 'enable_push_notifications': return 'Connecting OneSignal'
    case 'send_push': return `Sending push${args.title ? `: ${args.title}` : ''}`.trim()
    case 'rotate_webhook_secret': return `Rotating signing secret for ${args.triggerName ?? 'webhook'}`.trim()
    case 'list_webhook_deliveries': return 'Reading webhook delivery log'
    case 'replay_webhook_delivery': return `Replaying delivery ${args.id ?? ''}`.trim()
    case 'list_webhooks': return 'Reading webhook endpoints'
    case 'create_webhook': return `Creating a ${args.eventType ?? ''} webhook`.replace(/\s+/g, ' ')
    case 'update_webhook': return `Updating webhook ${args.webhookId ?? ''}`.trim()
    case 'delete_webhook': return `Deleting webhook ${args.webhookId ?? ''}`.trim()
    case 'test_webhook': return `Sending a test delivery to ${args.webhookId ?? 'a webhook'}`
    case 'list_webhook_logs': return `Reading deliveries of ${args.webhookId ?? 'a webhook'}`
    case 'rotate_webhook_endpoint_secret': return `Rotating the signing secret of ${args.webhookId ?? 'a webhook'}`
    case 'replay_webhook_log': return `Sending delivery ${args.deliveryId ?? ''} again`.replace(/\s+/g, ' ')
    case 'get_ai_function': return `Reading function ${args.name ?? args.functionId ?? ''}`.trim()
    case 'invoke_ai_function': return `Running function ${args.name ?? args.functionId ?? ''}`.trim()
    case 'list_ai_function_logs': return 'Reading function runs'
    case 'deploy_function_code': return `Deploying function ${args.name ?? ''}`.trim()
    case 'list_request_logs': return 'Reading the request log'
    case 'list_deploy_versions': return 'Reading published versions'
    case 'list_integration_capabilities': return 'Reading what each integration can do'
    case 'get_connection_identity': return 'Reading which project this connection is bound to'
    case 'get_auth_email_settings': return 'Reading the auth email settings'
    case 'set_auth_smtp': return 'Saving the auth email sender'
    case 'test_auth_smtp': return 'Sending a test email'
    case 'remove_auth_smtp': return 'Removing the auth email sender'
    case 'set_auth_email_template': return `Saving the ${args.kind ?? ''} email template`.replace(/  +/g, ' ')
    case 'reset_auth_email_template': return `Resetting the ${args.kind ?? ''} email template`.replace(/  +/g, ' ')
    case 'set_auth_email_policy': return 'Saving the auth email policy'
    case 'verify_integration_key': return `Checking the ${args.integrationId ?? ''} key with its provider`.replace(/\s+/g, ' ')
    case 'fix_backend': return `Repairing ${args.target ?? 'backend'}`
    case 'apply_proposal': return 'Applying the recommendation list'
    case 'drop_table': return `Dropping table ${args.tableName ?? ''}`.trim()
    case 'truncate_table': return `Truncating ${args.tableName ?? ''}`.trim()
    case 'drop_column': return `Dropping column ${args.columnName ?? ''} from ${args.tableName ?? ''}`.trim()
    case 'drop_index': return `Dropping index ${args.indexName ?? ''}`.trim()
    case 'drop_constraint': return `Dropping constraint ${args.constraintName ?? ''} from ${args.tableName ?? ''}`.trim()
    case 'alter_column_type': return `Changing the type of ${args.tableName ?? ''}.${args.columnName ?? ''} to ${args.sqlType ?? args.newType ?? '…'}`
    case 'install_extension': return `Installing the ${args.name ?? ''} extension`
    case 'disable_realtime': return args.tableName ? `Disabling realtime on ${args.tableName}` : 'Disabling realtime project-wide'
    case 'rename_column': return `Renaming ${args.oldName ?? ''} → ${args.newName ?? ''} on ${args.tableName ?? ''}`.trim()
    case 'add_constraint': {
      // `columns` wins over `columnName`, as it does in the executor. Reading
      // only columnName titled a composite UNIQUE "Adding unique on
      // conversations." with both of its columns missing.
      const columns = Array.isArray(args.columns) && args.columns.length ? args.columns.join(', ') : ''
      return columns
        ? `Adding ${args.constraintType ?? 'constraint'} on ${args.tableName ?? ''} (${columns})`
        : `Adding ${args.constraintType ?? 'constraint'} on ${args.tableName ?? ''}.${args.columnName ?? ''}`
    }
    case 'run_query': return 'Running a read-only query'
    case 'list_tables': return 'Listing tables'
    case 'list_apis': return 'Listing REST endpoints'
    case 'list_buckets': return 'Listing storage buckets'
    case 'list_files': return `Listing files in ${args.bucketName ?? ''}`.trim()
    case 'generate_signed_url': return `Signing URL for ${args.path ?? ''}`.trim()
    case 'list_api_keys': return 'Listing API keys'
    case 'list_end_users': return 'Listing end-users'
    case 'list_permissions': return 'Listing RLS policies'
    case 'list_triggers': return 'Listing triggers'
    case 'list_ai_functions': return 'Listing AI functions'
    case 'list_cron_jobs': return 'Listing scheduled jobs'
    case 'create_branch': return `Creating preview branch ${args.name ?? ''}`.trim()
    case 'connect_branch': return `Issuing a ${args.serviceRole === true ? 'service-role' : 'client'} key for branch ${args.branchId ?? ''}`.trim()
    case 'list_branches': return 'Listing preview branches'
    case 'diff_branch': return `Diffing branch ${args.branchId ?? ''}`.trim()
    case 'merge_branch': return `Merging branch ${args.branchId ?? ''} into production`.replace(/\s+/g, ' ')
    case 'apply_migration': return 'Applying an approved migration to production'
    case 'discard_branch': return `Discarding branch ${args.branchId ?? ''}`.trim()
    case 'list_integration_keys': return 'Listing integrations'
    case 'list_connected_apps': return 'Listing connected frontends'
    case 'get_deploy_status': return 'Reading deployment status'
    case 'get_metrics': return 'Reading performance metrics'
    case 'get_errors': return 'Reading recent errors'
    case 'get_usage': return 'Reading usage + quota'
    case 'get_autonomy_status': return 'Reading autonomy + trust report'
    case 'get_maintenance_ladder': return 'Reading the maintenance ladder'
    case 'get_evolution_proposals': return 'Reading architecture evolution'
    case 'set_bucket_public': return `Making ${args.bucketName ?? 'bucket'} ${args.isPublic ? 'public' : 'private'}`
    case 'set_bucket_policy': return `Setting ${args.bucketName ?? 'bucket'} access policy to ${args.policy ?? '…'}`
    case 'set_bucket_uploads': return `Setting who may upload into ${args.bucketName ?? 'bucket'} to ${args.uploads ?? '…'}`
    case 'set_bucket_file_rules': return `Setting which files ${args.bucketName ?? 'bucket'} takes`
    case 'delete_bucket': return `Deleting bucket ${args.bucketName ?? ''}`.trim()
    case 'delete_file': return `Deleting file ${args.path ?? ''}`.trim()
    case 'connect_frontend': return `Connecting frontend ${args.url ?? ''}`.trim()
    case 'disconnect_frontend': return `Disconnecting frontend ${args.url ?? ''}`.trim()
    case 'trigger_deploy': return args.force ? 'Publishing backend' : 'Previewing deploy'
    case 'rollback_deploy': return args.version ? `Restoring the backend to v${args.version}` : 'Restoring the backend to a published version'
    case 'list_schema_changes': return 'Reading the change history'
    case 'revert_schema_change': return 'Restoring the state before a change'
    case 'get_readiness':
      return !isReadOnlyCall(name, args)
        ? 'Applying the safe readiness fixes'
        : args.rerun === true
          ? 'Running the readiness checks again'
          : 'Reading deploy readiness'
    case 'set_env_var': return `Saving env var ${args.key ?? ''}`.trim()
    case 'list_env_vars': return 'Listing project env vars'
    case 'delete_env_var': return `Deleting env var ${args.key ?? ''}`.trim()
    case 'reset_end_user_password': return `Resetting password for ${args.email ?? args.userId ?? 'user'}`
    case 'block_end_user': return `Blocking user ${args.email ?? args.userId ?? ''}`.trim()
    case 'unblock_end_user': return `Unblocking user ${args.email ?? args.userId ?? ''}`.trim()
    case 'delete_end_user': return `Deleting user ${args.email ?? args.userId ?? ''}`.trim()
    case 'disable_oauth_provider': return `Disabling ${args.provider ?? 'OAuth'} sign-in`
    case 'remove_permission': return `Removing RLS from ${args.tableName ?? ''}`.trim()
    case 'create_api_key': return `Creating API key${args.description ? `: ${args.description}` : ''}`
    case 'revoke_api_key': return `Revoking key ${args.keyId ?? ''}`.trim()
    case 'rotate_api_key': return `Rotating key ${args.keyId ?? ''}`.trim()
    case 'set_key_permissions': return `Updating permissions on key ${args.keyId ?? ''}`.trim()
    case 'store_integration_key': return `Connecting ${args.integrationId ?? 'integration'}`
    case 'remove_integration_key': return `Disconnecting ${args.integrationId ?? ''}`.trim()
    case 'delete_trigger': return `Deleting trigger ${args.name ?? args.triggerId ?? ''}`.trim()
    case 'toggle_ai_function': return `${args.active ? 'Enabling' : 'Disabling'} function ${args.name ?? args.functionId ?? ''}`.trim()
    case 'delete_ai_function': return `Deleting function ${args.name ?? args.functionId ?? ''}`.trim()
    case 'delete_cron_job': return `Deleting job ${args.name ?? args.jobId ?? ''}`.trim()
    case 'set_autonomy_level': return `Setting autonomy to ${args.level ?? ''}`
    case 'propose_plan': return 'Proposing a plan'
    case 'ask_user': return 'Asking for clarification'
    case 'answer_question': return 'Answering'
    case 'run_test': return `Testing ${args.operation ?? 'endpoint'} on ${args.tableName ?? ''}`.trim()
    case 'finish': return 'Wrapping up'
    default: return name
  }
}

/**
 * A stored diagnosis with its source made explicit for agents. A deterministic
 * investigation concluded from observations it made; anything else (including a
 * diagnosis with no recorded source) is a model-written hypothesis nothing has
 * verified, and is labelled so an agent does not act on it as fact.
 */
function withProvenance(diagnosis: unknown): unknown {
  if (!diagnosis || typeof diagnosis !== 'object' || Array.isArray(diagnosis)) return diagnosis
  const d = diagnosis as Record<string, unknown>
  // A hypothesis that failed the investigator's own checks is not passed on as
  // one: only that an investigation ran and what it got wrong.
  const validation = d.validation as { ok?: unknown; problems?: unknown } | undefined
  if (validation && validation.ok === false) {
    return { provenance: 'ai_hypothesis', verdict: 'uncertain', failedChecks: validation.problems ?? [], at: d.at }
  }
  return {
    ...d,
    provenance: d.model === 'deterministic-investigation' ? 'investigation' : 'ai_hypothesis',
  }
}
