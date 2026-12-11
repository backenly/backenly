/**
 * What a person and the agent read after an approved call fails.
 *
 * A governed change that failed and that Backenly restored and verified says
 * so in its summary. The approval result used to add "Whether any part of it
 * took effect is not known here" to every failure, contradicting it
 * (production audit, 2026-12-04). A failure Backenly cannot account for keeps
 * that warning.
 */

import { runApprovedCall } from '@/lib/mcp/approvals'
import type { ToolDispatchContext, ToolResult } from '@/lib/ai/brain/tools'

const ctx = { projectId: 'p', userId: 'u', createdThisTurn: new Set<string>() } as unknown as ToolDispatchContext
const answering = (r: ToolResult) => async () => r

describe('runApprovedCall', () => {
  it('says nothing is in effect when Backenly restored the change, without contradicting it', async () => {
    const r = await runApprovedCall('set_rls', {}, ctx, answering({
      ok: false,
      code: 'CHANGE_RECOVERED',
      summary:
        'Tried to change the access policies on orders. It failed part-way. Backenly restored the previous state and ' +
        'verified it. What failed: PostgreSQL rejected the policy: column "total" does not exist.',
    }))
    expect(r.status).toBe('failed')
    expect(r.summary).toContain('column "total" does not exist')
    expect(r.summary).toContain('Nothing from the approved call is in effect.')
    expect(r.summary).not.toContain('is not known here')
  })

  it('keeps the warning when nothing says what took effect', async () => {
    const r = await runApprovedCall('deploy', {}, ctx, answering({ ok: false, summary: 'The deploy stopped.' }))
    expect(r.status).toBe('failed')
    expect(r.summary).toContain('is not known here')
  })
})
