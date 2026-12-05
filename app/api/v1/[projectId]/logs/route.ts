export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireCapability } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { logsWhere, readLogsQuery } from '@/lib/api/v1/logs-query'
import { prisma } from '@/lib/db'
import { recordedV1 } from '@/lib/traffic/recorded-v1'

/**
 * GET /v1/{projectId}/logs
 * Get logs (read-only)
 */
async function handleGET(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) {
      return middleware.response
    }

    const { context } = middleware

    // Logs are read-only, so read permission is sufficient
    const permissionCheck = requirePermission(context, ['read', 'admin'])
    if (permissionCheck) {
      return permissionCheck
    }

    const capabilityCheck = requireCapability(context, request.nextUrl.pathname)
    if (capabilityCheck) {
      return capabilityCheck
    }

    // A parameter that cannot be read answers 400 naming it (lib/api/v1/logs-query.ts).
    const reading = readLogsQuery((name) => request.nextUrl.searchParams.get(name))
    if (reading.refusal) {
      const { message, parameter } = reading.refusal
      return createErrorResponse(ErrorCodes.VALIDATION_ERROR, message, 400, { parameter })
    }
    const { limit, offset } = reading.query
    const where = logsWhere(context.projectId, reading.query)

    // Fetch logs
    const [logs, total] = await Promise.all([
      prisma.log.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
        select: {
          id: true,
          type: true,
          severity: true,
          message: true,
          metadata: true,
          createdAt: true,
        },
      }),
      prisma.log.count({ where }),
    ])

    return createSuccessResponse(
      logs,
      {
        limit,
        page: Math.floor(offset / limit),
        total,
        hasMore: offset + logs.length < total,
      }
    )
  } catch (error: any) {
    console.error('Logs fetch error:', error)
    return createErrorResponse(
      ErrorCodes.INTERNAL_ERROR,
      'Failed to fetch logs',
      500
    )
  }
}

export const GET = recordedV1(handleGET)
