/**
 * ONE DELIVERY ID PER EVENT AND ENDPOINT
 * ======================================
 *
 * A captured row change taken again by the drain (a pass that stopped before it
 * removed its rows) was logged and sent under a new X-Webhook-Delivery, the
 * header receivers are told to de-duplicate on (production audit 2026-12-05,
 * J12). The id is now derived from the event and the endpoint, so every pass
 * over one event names the same delivery. The end-to-end case is in
 * tests/integration/webhook-delivery.spec.ts.
 */

import { deliveryIdFor } from '@/lib/webhooks'

const project = '0b6f3c1e-1d2a-4c55-9a1e-7f2d3b4c5d6e'
const otherProject = '9a1e7f2d-3b4c-4d6e-8b6f-3c1e1d2a4c55'
const endpoint = '4c55a1e7-f2d3-4b4c-9d6e-0b6f3c1e1d2a'
const otherEndpoint = '7f2d3b4c-5d6e-40b6-af3c-1e1d2a4c559a'
const event = 'outbox:42:2026-12-05T10:15:30.123Z'

it('is the same every time for one event and one endpoint', () => {
  expect(deliveryIdFor(project, event, endpoint)).toBe(deliveryIdFor(project, event, endpoint))
})

it('differs for another endpoint, another event or another project', () => {
  const id = deliveryIdFor(project, event, endpoint)
  expect(deliveryIdFor(project, event, otherEndpoint)).not.toBe(id)
  expect(deliveryIdFor(project, 'outbox:43:2026-12-05T10:15:30.123Z', endpoint)).not.toBe(id)
  expect(deliveryIdFor(project, 'outbox:42:2026-12-05T10:15:30.124Z', endpoint)).not.toBe(id)
  expect(deliveryIdFor(otherProject, event, endpoint)).not.toBe(id)
})

it('is an RFC 4122 name-based (version 5) UUID, as every other delivery id is a UUID', () => {
  expect(deliveryIdFor(project, event, endpoint)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})
