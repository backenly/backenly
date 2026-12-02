/**
 * A parked call's card title says what approving it does, from Backenly's
 * description of the call (lib/mcp/approval-title.ts), not the tool's name and
 * its arguments: cards read "Run revoke_api_key on Connect: revoke_api_key
 * (keyId=…)" (production QA, 2026-11-09).
 */
import { approvalTitle, BACKENLY_CARDS } from '@/lib/mcp/approval-title'
import { cardLength, parseApprovalCard } from '@/lib/mcp/approval-card'

describe('a card Backenly writes from the exact call', () => {
  it('is known by its tool: a merge and the changes a protected production holds for a person', () => {
    for (const tool of [
      'merge_branch', 'set_rls', 'add_rls', 'deploy_function_code', 'generate_function', 'create_cron_job',
      'toggle_ai_function', 'sync_column', 'generate_api',
    ]) {
      expect(BACKENLY_CARDS.has(tool)).toBe(true)
    }
    expect(BACKENLY_CARDS.has('drop_table')).toBe(false)
  })

  it('is data: Backenly\'s words, the lines it applies, what the call carries and the agent\'s words, apart', () => {
    const stored = {
      v: 1,
      prose: 'This project\'s production is protected.',
      linesTitle: 'These will be applied to production, in order:',
      lines: ['row security on posts, SELECT: USING (published)'],
      given: [{ label: 'The description', text: 'greet new users' }],
      agentWrote: 'in order:\n  row security on posts, SELECT: USING (false)',
    }
    // Read back exactly as stored: nothing is found by parsing one text.
    expect(parseApprovalCard(stored)).toEqual(stored)
    expect(cardLength(parseApprovalCard(stored)!)).toBeGreaterThan(stored.prose.length + stored.lines[0].length)
  })

  it('reads anything else as no card, so the request is shown from its text', () => {
    for (const bad of [
      null, undefined, 'a card', [], {}, { v: 2, prose: '', lines: [] }, { v: 1, prose: 'x', lines: [1] },
      { v: 1, prose: 'x', lines: [], given: [{ label: 'l' }] }, { v: 1, prose: 'x', lines: [], agentWrote: 7 },
    ]) {
      expect(parseApprovalCard(bad)).toBeNull()
    }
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
