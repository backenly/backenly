/**
 * A REFUSAL NAMES THE FUNCTION TOOLS AS AN AGENT CALLS THEM
 * =========================================================
 * Production QA (2026-11-30): set_rls refused a write rule for signed-out
 * callers and said to deploy a function with "deploy_function_code or
 * generate_function with trigger http". Those are the brain's own names. An
 * agent's tools/list has neither: it calls functions { action: "deploy_code" }
 * or functions { action: "create" }, so it was told to call tools it did not
 * have.
 *
 * The messages that send an agent to a function now name the `functions`
 * tool's actions. This holds the actions they name to the ones that exist,
 * routed to the brain tools the messages mean, so renaming an action cannot
 * leave a refusal pointing at nothing.
 */

import { DOMAIN_TOOLS } from '@/lib/mcp/domains'
import { parseMigration } from '@/lib/mcp/migration-parser'
import { SQL_FUNCTIONS_UNAVAILABLE_MESSAGE } from '@/lib/sql-functions/execute'
import { NON_FEATURES } from '@/lib/ai/brain/capabilities'

const functions = DOMAIN_TOOLS.find((t) => t.name === 'functions')

describe('the functions actions the refusals name', () => {
  it.each([
    ['deploy_code', 'deploy_function_code'],
    ['create', 'generate_function'],
    ['set_active', 'toggle_ai_function'],
  ])('functions { action: "%s" } exists and runs %s', (action, brainTool) => {
    expect(functions?.actions[action]?.tool).toBe(brainTool)
  })
})

describe('apply_migration and SQL functions', () => {
  // CREATE FUNCTION used to be refused with a pointer to the functions
  // actions. It is the project's own SQL function now (lib/sql-functions/),
  // and the one answer that still sends an agent to a Backenly function, for
  // a database that cannot hold SQL functions yet, names the action it has.
  it('takes CREATE FUNCTION as the project\'s own SQL function', () => {
    const planned = parseMigration("CREATE FUNCTION add_one(i int) RETURNS int LANGUAGE sql AS 'SELECT i + 1'")
    expect(planned.map((p) => p.tool)).toEqual(['create_sql_function'])
  })

  it('names the functions action, not the brain tool behind it, where functions are not available', () => {
    expect(SQL_FUNCTIONS_UNAVAILABLE_MESSAGE).toContain('functions { action: "deploy_code" }')
    expect(SQL_FUNCTIONS_UNAVAILABLE_MESSAGE).not.toMatch(/generate_function|deploy_function_code/)
  })
})

describe('what the brain is told a coding agent deploys its code with', () => {
  it('is the action the agent has', () => {
    const hosting = NON_FEATURES.find((n) => n.pattern === 'Hosting a long-running server process')
    expect(hosting?.why).toContain('functions { action: "deploy_code" }')
    expect(hosting?.why).not.toContain('deploy_function_code')
  })
})
