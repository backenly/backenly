/**
 * Builds no longer offer Backenly's built-in cart and checkout.
 *
 * The e-commerce plan carried a "Cart → Order checkout" step, added for any
 * project with billing tables, whose action reported "Checkout flow ready"
 * with five /cart and /checkout endpoints. Those routes never worked and now
 * answer 410 (production audit 2026-12-05, D9). The step is gone; a plan
 * compiled before keeps it, and running it builds nothing and says why.
 */

const executeAction = jest.fn(async () => ({ success: true, message: 'should not run' }))
jest.mock('@/lib/ai/minimal-executor', () => ({ executeAction }))

import { ecommercePhases } from '@/lib/ai/build-runtime/domain-phases'
import { executeNode } from '@/lib/ai/build-runtime/node-executor'

describe('the e-commerce plan', () => {
  it('has no built-in checkout step', () => {
    const ids = ecommercePhases().flatMap((phase) => phase.nodes.map((node) => node.id))
    expect(ids).not.toContain('flow.checkout')
    expect(ids).toContain('flow.cart_management')
  })
})

describe('a plan compiled before the step was removed', () => {
  it('builds nothing for it and says why, instead of reporting endpoints', async () => {
    const result = await executeNode(
      { id: 'flow.checkout', label: 'Cart → Order checkout', type: 'flow', phase: 3, status: 'pending', dependencies: [] } as any,
      '00000000-0000-4000-8000-000000000001',
    )
    expect(executeAction).not.toHaveBeenCalled()
    expect(result).toEqual({
      nodeId: 'flow.checkout',
      status: 'partial',
      detail: expect.stringMatching(/^Backenly no longer has a built-in cart and checkout\./),
    })
  })
})
