export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware } from '@/lib/api/v1/middleware'
import { createErrorResponse } from '@/lib/api/v1/errors'
import { legacyDataRefusal, unforcedTablesRefusal } from '@/lib/api/v1/customer-managed-data'
import { retiredCommerceResponse } from '@/lib/api/v1/retired-commerce'
import { recordedV1 } from '@/lib/traffic/recorded-v1'

/**
 * POST /v1/{projectId}/checkout
 * Retired with the rest of Backenly's built-in cart and checkout: a request
 * with a valid key answers 410 and changes nothing (lib/api/v1/retired-commerce.ts).
 * The store routes' access rules still apply first, as they do on the routes
 * that remain (lib/api/v1/customer-managed-data.ts).
 */
async function retired(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const middleware = await v1ApiMiddleware(request, await props.params)
  if (middleware.response) return middleware.response
  const { context } = middleware
  // A project whose security its migrations manage: service-role keys only (lib/api/v1/customer-managed-data.ts).
  const ownRules = await legacyDataRefusal(context.projectId, !!context.apiKey?.serviceRole)
  if (ownRules) return createErrorResponse(ownRules.code, ownRules.message, ownRules.status)
  // These tables are read and written as their owner: refused where row-level security is on but not forced.
  const unforced = await unforcedTablesRefusal(context.projectId, !!context.apiKey?.serviceRole, ['products', 'orders', 'order_items'])
  if (unforced) return createErrorResponse(unforced.code, unforced.message, unforced.status)
  return retiredCommerceResponse()
}

export const POST = recordedV1(retired)
