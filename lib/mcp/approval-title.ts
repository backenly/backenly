/**
 * A parked call's card title: what approving it does, as a sentence that starts
 * with its verb, built from Backenly's description of the call
 * (lib/mcp/approval-describe.ts). Cards used to read "Run revoke_api_key on
 * Connect: revoke_api_key (keyId=ec1b…)", the tool's name and its arguments.
 *
 * No server imports: the Review Queue builds the title in the browser.
 */

const VERBS: Record<string, string> = {
  drop_table: 'Drop',
  truncate_table: 'Delete',
  drop_column: 'Drop',
  delete_bucket: 'Delete',
  delete_file: 'Delete',
  disable_realtime: 'Turn off',
  revoke_api_key: 'Revoke',
  rotate_api_key: 'Rotate',
  delete_env_var: 'Delete',
  delete_trigger: 'Delete',
  delete_ai_function: 'Delete',
  delete_cron_job: 'Delete',
  remove_integration_key: 'Disconnect',
  delete_webhook: 'Delete',
  discard_branch: 'Discard',
  block_end_user: 'Block',
  remove_permission: 'Remove',
  disable_oauth_provider: 'Turn off',
  remove_auth_smtp: 'Remove',
  run_data_migration: 'Rewrite',
  trigger_deploy: 'Publish',
}

/**
 * Calls whose description is already the whole sentence. An agent's change to
 * a protected production's access rules or function code is described as one
 * (lib/branches/live-change-request.ts): "Set row security on orders in
 * production (UPDATE)", "Deploy function notify to production".
 */
const SENTENCES = new Set([
  'apply_migration', 'revert_schema_change', 'rollback_deploy',
  'set_rls', 'add_rls', 'deploy_function_code', 'generate_function', 'create_cron_job',
])

/**
 * Requests whose card Backenly writes from its own reading of the exact call:
 * a merge (lib/branches/merge-request.ts) and an agent's change to a protected
 * production's rules or function code (lib/branches/live-change-request.ts).
 * Their words are Backenly's; only a quoted "The agent wrote: “…”." is the
 * agent's. A card with no lines to list (a template, code a model has yet to
 * write) used to be shown as what the agent wrote, unchecked.
 */
export const BACKENLY_CARDS: ReadonlySet<string> = new Set([
  'merge_branch', 'set_rls', 'add_rls', 'deploy_function_code', 'generate_function', 'create_cron_job',
])

/** A Backenly card's words, and the agent's own words it quotes, apart. */
export function splitAgentQuote(text: string): { backenly: string; agent: string } {
  const m = /\s*The agent wrote: “([\s\S]*?)”\.?/.exec(text)
  if (!m) return { backenly: text, agent: '' }
  return { backenly: `${text.slice(0, m.index)}${text.slice(m.index + m[0].length)}`.trim(), agent: m[1] }
}

export function approvalTitle(tool: string, target: string): string {
  const text = target.trim()
  if (SENTENCES.has(tool)) return text.charAt(0).toUpperCase() + text.slice(1)
  // "merge of preview branch `x` into production (…)" reads as a noun; say it.
  if (tool === 'merge_branch') return text.replace(/^merge of /i, 'Merge ').replace(/^merge /, 'Merge ')
  const verb = VERBS[tool]
  return verb ? `${verb} ${text}` : `Run ${tool} on ${text}`
}
