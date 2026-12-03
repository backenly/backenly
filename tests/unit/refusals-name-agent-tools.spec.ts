/**
 * A REFUSAL NAMES THE TOOL ITS READER HAS
 * =======================================
 * Production QA (2026-12-02): set_rls on a table that exists nowhere answered
 * TABLE_NOT_FOUND ending "If it is a new table, create it first with
 * create_table". No agent is offered create_table: it creates tables with
 * apply_migration, on a branch where production is protected. About twenty
 * other answers an agent can read named the brain's own tools the same way
 * (create_cron_job, create_webhook, enable_auth, enable_realtime, add_rls,
 * list_tables, run_data_migration, create_index).
 *
 * The brain loop marks its calls (ToolDispatchContext.vocabulary 'brain') and
 * is told its own names; every other caller is told the calls of the public
 * MCP surface. The cases here need no database: the preflights below answer
 * before dispatch reaches one, and the rest are pure.
 */

import { dispatchTool } from '@/lib/ai/brain/tools'
import { explainDbError } from '@/lib/db/query-errors'
import { validateConversionExpression } from '@/lib/db/sql-expression'

const agent = { projectId: 'p1' }
const brain = { projectId: 'p1', vocabulary: 'brain' as const }

/** Brain-only names an agent's tools/list never offers (lib/mcp/catalog.ts MCP_SURFACE). */
const BRAIN_ONLY = /\b(create_table|create_cron_job|create_webhook|enable_auth|generate_function|add_rls|list_tables|run_data_migration)\b/

describe('a refusal an agent reads', () => {
  it('sends a hand-made users table to auth { action: "enable" }', async () => {
    const res = await dispatchTool('create_table', { tableName: 'users' }, agent)
    expect(res.ok).toBe(false)
    expect(res.summary).toContain('auth { action: "enable" } creates and owns it')
    expect(res.summary).not.toMatch(/enable_auth|create_table/)
  })

  it('sends a row webhook to webhooks { action: "create" }', async () => {
    const res = await dispatchTool('create_trigger', { kind: 'webhook', tableName: 'orders' }, agent)
    expect(res.ok).toBe(false)
    expect(res.summary).toContain('webhooks { action: "create" }')
    expect(res.summary).not.toMatch(/create_webhook/)
  })

  it('sends a schedule to functions { action: "schedule" }, and names the call it refused as the agent made it', async () => {
    const res = await dispatchTool('generate_function', { name: 'nightly', trigger: 'cron', description: 'clean old rows every night' }, agent)
    expect(res.ok).toBe(false)
    expect(res.summary).toContain('functions { action: "create" } rejected')
    expect(res.summary).toContain('functions { action: "schedule" }')
    expect(res.summary).not.toMatch(BRAIN_ONLY)
  })
})

describe('the same refusal Backenly\'s own model reads', () => {
  it('keeps the brain\'s names, which are the tools it has', async () => {
    expect((await dispatchTool('create_table', { tableName: 'users' }, brain)).summary).toContain('enable_auth creates and owns it')
    expect((await dispatchTool('create_trigger', { kind: 'webhook', tableName: 'orders' }, brain)).summary).toContain('create_webhook')
    const fn = await dispatchTool('generate_function', { name: 'nightly', trigger: 'cron', description: 'clean old rows every night' }, brain)
    expect(fn.summary).toContain('generate_function rejected')
    expect(fn.summary).toContain('create_cron_job')
  })
})

describe('answers that only an agent reads', () => {
  it('a missing table (42P01) is looked up with read_backend_state, not list_tables', () => {
    const err = explainDbError(
      new Error('Invalid `prisma.$queryRawUnsafe()` invocation:\n\nRaw query failed. Code: `42P01`. Message: `ERROR: relation "ordrs" does not exist`'),
      undefined,
    )
    expect(err.structured.code).toBe('42P01')
    expect(err.structured.hint).toContain('read_backend_state { "section": "tables" }')
    expect(err.structured.hint).not.toMatch(BRAIN_ONLY)
  })

  it('a conversion that reads another column is filled through backend_chat from apply_migration, and with run_data_migration by the brain', () => {
    const opts = { column: 'c', castType: () => true }
    const forAgent = validateConversionExpression('lower(d)', { ...opts, fillWith: 'a data migration through backend_chat' })
    expect(forAgent.ok).toBe(false)
    expect((forAgent as { hint: string }).hint).toContain('fill it with a data migration through backend_chat')
    expect((forAgent as { hint: string }).hint).not.toMatch(BRAIN_ONLY)
    // The executor's own path (the brain's alter_column) keeps its tool.
    const forBrain = validateConversionExpression('lower(d)', opts)
    expect((forBrain as { hint: string }).hint).toContain('fill it with run_data_migration')
  })
})
