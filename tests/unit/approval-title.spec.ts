/**
 * A parked call's card title says what approving it does, from Backenly's
 * description of the call (lib/mcp/approval-title.ts), not the tool's name and
 * its arguments: cards read "Run revoke_api_key on Connect: revoke_api_key
 * (keyId=…)" (production QA, 2026-11-09).
 */
import { approvalTitle, BACKENLY_CARDS, splitAgentQuote } from '@/lib/mcp/approval-title'

describe('a card Backenly writes from the exact call', () => {
  it('is known by its tool: a merge and the changes a protected production holds for a person', () => {
    for (const tool of ['merge_branch', 'set_rls', 'add_rls', 'deploy_function_code', 'generate_function', 'create_cron_job']) {
      expect(BACKENLY_CARDS.has(tool)).toBe(true)
    }
    expect(BACKENLY_CARDS.has('drop_table')).toBe(false)
  })

  it('keeps its own words as Backenly\'s and only what it quotes as the agent\'s', () => {
    const card =
      'Create function greet in production (on_signup). This project\'s production is protected. ' +
      'The agent wrote: “greet new users”. Code an agent writes itself can be read before it runs.'
    expect(splitAgentQuote(card)).toEqual({
      backenly: 'Create function greet in production (on_signup). This project\'s production is protected. Code an agent writes itself can be read before it runs.',
      agent: 'greet new users',
    })
    expect(splitAgentQuote('Nothing quoted here.')).toEqual({ backenly: 'Nothing quoted here.', agent: '' })
  })
})

it('starts with the verb of what approving does', () => {
  expect(approvalTitle('revoke_api_key', 'the API key “Storefront” (proj_live_3fa2…, a browser key, last used 2 hours ago): every client using it stops working immediately'))
    .toBe('Revoke the API key “Storefront” (proj_live_3fa2…, a browser key, last used 2 hours ago): every client using it stops working immediately')
  expect(approvalTitle('delete_ai_function', 'the function `qa-diag`')).toBe('Delete the function `qa-diag`')
  expect(approvalTitle('discard_branch', 'the preview branch `shop-fixes` and every unmerged change on it'))
    .toBe('Discard the preview branch `shop-fixes` and every unmerged change on it')
  expect(approvalTitle('drop_column', 'column `label` on `notes`')).toBe('Drop column `label` on `notes`')
  expect(approvalTitle('truncate_table', 'all rows in `notes`')).toBe('Delete all rows in `notes`')
  expect(approvalTitle('disable_realtime', 'realtime on `notes` (live subscribers disconnect)')).toBe('Turn off realtime on `notes` (live subscribers disconnect)')
  expect(approvalTitle('trigger_deploy', 'the backend as it is now, as a new published version')).toBe('Publish the backend as it is now, as a new published version')
})

it('reads a merge and a held migration as the sentences they are', () => {
  expect(approvalTitle('merge_branch', 'merge of preview branch `shop` into production (3 statements reach production)'))
    .toBe('Merge preview branch `shop` into production (3 statements reach production)')
  expect(approvalTitle('merge_branch', 'Merge preview branch "shop" into production')).toBe('Merge preview branch "shop" into production')
  expect(approvalTitle('apply_migration', 'Apply a migration to production')).toBe('Apply a migration to production')
})

it('reads a protected production\'s held access rules and function code as the sentences they are', () => {
  expect(approvalTitle('set_rls', 'Set row security on orders in production (UPDATE, DELETE)')).toBe('Set row security on orders in production (UPDATE, DELETE)')
  expect(approvalTitle('deploy_function_code', 'Deploy function notify-owner to production')).toBe('Deploy function notify-owner to production')
  expect(approvalTitle('generate_function', 'Create function greet in production (on_signup), its code written by Backenly\'s model'))
    .toBe('Create function greet in production (on_signup), its code written by Backenly\'s model')
  expect(approvalTitle('create_cron_job', 'Schedule a job in production (every day at 4am), its code written by Backenly\'s model'))
    .toBe('Schedule a job in production (every day at 4am), its code written by Backenly\'s model')
})

it('names the tool only for a call it has no verb for', () => {
  expect(approvalTitle('something_new', '`something_new`')).toBe('Run something_new on `something_new`')
})
