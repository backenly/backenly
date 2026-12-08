import { NextResponse } from 'next/server'
import { ZodError } from 'zod'
import type { QueryContext } from '@/lib/db/query-errors'
import { refusedDataRequest, type DataCaller } from './data-errors'

/**
 * Standard API error response format
 */
export interface ApiError {
  error: {
    code: string
    message: string
    details?: Record<string, any>
    requestId?: string
  }
}

/**
 * Standard API success response format
 */
export interface ApiSuccess<T = any> {
  data: T
  meta?: {
    page?: number
    limit?: number
    total?: number
    hasMore?: boolean
    nextCursor?: string | null
  }
}

/**
 * Create a standardized error response
 */
export function createErrorResponse(
  code: string,
  message: string,
  status: number = 400,
  details?: Record<string, any>,
  requestId?: string
): NextResponse<ApiError> {
  return NextResponse.json(
    {
      error: {
        code,
        message,
        ...(details && { details }),
        ...(requestId && { requestId }),
      },
    },
    { status }
  )
}

/**
 * Create a standardized success response. `status` is 200 unless the request
 * created something (201).
 */
export function createSuccessResponse<T>(
  data: T,
  meta?: ApiSuccess<T>['meta'],
  status: 200 | 201 = 200,
): NextResponse<ApiSuccess<T>> {
  return NextResponse.json(
    {
      data,
      ...(meta && { meta }),
    },
    { status },
  )
}

/**
 * Handle validation errors: a ZodError keeps its per-field detail, and the
 * message validateRequestBody already built (what the v1 data routes pass) is
 * answered as it is. Both are a 400. A string used to reach `error.errors`,
 * which a string does not have, so every invalid request to those routes
 * answered 500 "Failed to execute database query" instead.
 */
export function handleValidationError(error: ZodError | string): NextResponse<ApiError> {
  if (typeof error === 'string') {
    return createErrorResponse('VALIDATION_ERROR', error || 'Request validation failed', 400)
  }

  const details: Record<string, string[]> = {}

  error.errors.forEach((err) => {
    const path = err.path.join('.')
    if (!details[path]) {
      details[path] = []
    }
    details[path].push(err.message)
  })

  return createErrorResponse(
    'VALIDATION_ERROR',
    'Request validation failed',
    400,
    { fields: details }
  )
}

/**
 * The answer for a project whose data is in a region this process has no
 * connection to (REGION_NOT_CONFIGURED), or whose row names a region or a
 * database this build does not know (UNKNOWN_REGION, UNKNOWN_PROJECT_DATABASE,
 * INVALID_PROJECT_DATABASE),
 * or whose own database this server has no room to open right now
 * (PROJECT_DATABASE_BUSY); null for any other error.
 *
 * 503, not 500: nothing was read from another database instead
 * (lib/data-plane/regional.ts), and the request succeeds once the deployment
 * is configured, or, when busy, a moment later. The message names no
 * variables. Matched on the code so this module stays free of the database
 * client.
 */
export function regionErrorResponse(error: unknown): NextResponse<ApiError> | null {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (code === 'PROJECT_DATABASE_BUSY') {
    return createErrorResponse(code, "This project's database is busy on this server. Try again shortly.", 503)
  }
  const unreachable = ['REGION_NOT_CONFIGURED', 'UNKNOWN_REGION', 'UNKNOWN_PROJECT_DATABASE', 'INVALID_PROJECT_DATABASE']
  if (typeof code !== 'string' || !unreachable.includes(code)) return null
  return createErrorResponse(code, "This project's data region is not reachable from this server.", 503)
}

/**
 * The answer for a data request refused for what it asked
 * (lib/api/v1/data-errors.ts): 400 or 409 naming the column, 401 or 403 for a
 * write the table's rules refuse; null for any other error.
 */
export function dataRefusalResponse(error: unknown, context?: QueryContext, caller?: DataCaller): NextResponse<ApiError> | null {
  const refused = refusedDataRequest(error, context, caller)
  return refused ? createErrorResponse(refused.code, refused.message, refused.status, refused.details) : null
}

/**
 * Common error codes
 */
export const ErrorCodes = {
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
  PLAN_LIMIT_EXCEEDED: 'PLAN_LIMIT_EXCEEDED',
  // A file larger than its bucket takes, or than one upload carries: the
  // bucket's own rule, not a plan's limit (413).
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  BAD_REQUEST: 'BAD_REQUEST',
  CONFLICT: 'CONFLICT',
  // The request was valid and a dependency this deployment needs was not
  // reachable. Distinct from INTERNAL_ERROR because it is RETRYABLE, and
  // distinct from NOT_FOUND because the resource exists.
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
} as const

