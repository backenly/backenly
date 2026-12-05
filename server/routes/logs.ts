/**
 * Logs API — Express version.
 *
 * GET /api/v1/:projectId/logs
 */

import { Router, Request, Response } from 'express'
import { prisma } from '@/lib/db'
import { v1AuthMiddleware, checkPermission, checkCapability } from '../lib/auth'
import { sendError, sendSuccess, ErrorCodes } from '../lib/response'
import { asyncRoute } from '../lib/async-route'
import { logsWhere, readLogsQuery } from '@/lib/api/v1/logs-query'

const router = Router()

router.get('/:projectId/logs', asyncRoute(v1AuthMiddleware), asyncRoute(async (req: Request, res: Response) => {
  const ctx = req.v1Context!

  if (!checkPermission(res, ctx, ['read', 'admin'])) return
  if (!checkCapability(res, ctx, '/logs')) return

  // A parameter that cannot be read answers 400 naming it (lib/api/v1/logs-query.ts).
  const reading = readLogsQuery((name) => {
    const value = req.query[name]
    const first = Array.isArray(value) ? value[0] : value
    return typeof first === 'string' ? first : undefined
  })
  if (reading.refusal) {
    const { message, parameter } = reading.refusal
    sendError(res, ErrorCodes.VALIDATION_ERROR, message, 400, { parameter })
    return
  }

  try {
    const { limit, offset } = reading.query
    const where = logsWhere(ctx.projectId, reading.query)

    const [logs, total] = await Promise.all([
      prisma.log.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
        select: { id: true, type: true, severity: true, message: true, metadata: true, createdAt: true },
      }),
      prisma.log.count({ where }),
    ])

    sendSuccess(res, logs, {
      limit,
      page: Math.floor(offset / limit),
      total,
      hasMore: offset + logs.length < total,
    })
  } catch (error: any) {
    console.error('Logs fetch error:', error)
    sendError(res, ErrorCodes.INTERNAL_ERROR, 'Failed to fetch logs', 500)
  }
}))

export default router
