export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware } from '@/lib/api/v1/middleware'
import { retiredCommerceResponse } from '@/lib/api/v1/retired-commerce'
import { recordedV1 } from '@/lib/traffic/recorded-v1'

/**
 * PATCH, DELETE /v1/{projectId}/cart/items/{productId}
 * Retired with the rest of Backenly's built-in cart and checkout: a request
 * with a valid key answers 410 and changes nothing (lib/api/v1/retired-commerce.ts).
 */
async function retired(request: NextRequest, props: { params: Promise<{ projectId: string; productId: string }> }) {
  const middleware = await v1ApiMiddleware(request, await props.params)
  if (middleware.response) return middleware.response
  return retiredCommerceResponse()
}

export const PATCH = recordedV1(retired)
export const DELETE = recordedV1(retired)
