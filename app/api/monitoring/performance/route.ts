export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { withAuth } from '@/lib/auth/route-protection'
import { getPerformanceBreakdown } from '@/lib/services/metrics'
import { z } from 'zod'
import { canAccessProject } from '@/lib/edition/guard'

/** The name the console reads a row's subject by, for each source. */
const SUBJECT_FIELD = { api: 'endpoint', function: 'function', database: 'database' } as const

const querySchema = z.object({
  timeRange: z.enum(['1h', '24h', '7d', '30d']).default('24h'),
  source: z.enum(['api', 'function', 'database']).default('api'),
  projectId: z.string().uuid(),
})

/**
 * GET /api/monitoring/performance - Get performance breakdown
 * 🔒 Protected: Requires authentication
 */
export const GET = withAuth(async (request: NextRequest, { user }) => {
  try {
    const searchParams = request.nextUrl.searchParams
    const parsed = querySchema.parse({
      timeRange: searchParams.get('timeRange') ?? '24h',
      source: searchParams.get('source') ?? 'api',
      projectId: searchParams.get('projectId') ?? undefined,
    })

    if (!(await canAccessProject(user.userId, parsed.projectId))) {
      return NextResponse.json(
        { error: 'Invalid project access' },
        { status: 403 }
      )
    }

    const breakdown = await getPerformanceBreakdown(
      parsed.timeRange,
      parsed.source,
      parsed.projectId
    )

    // Every measure the breakdown has, with its subject under the name the
    // console reads it by. Copied field by field, this left out
    // clientErrorRate when the breakdown gained it, so the endpoint table read
    // 0% client errors for routes that had answered nothing but 401 and 404
    // (production QA, 2026-11-21). A measure added to the breakdown now
    // reaches the console without this route being told.
    const formatted = breakdown.map(({ id, ...measures }) => ({
      ...measures,
      [SUBJECT_FIELD[parsed.source]]: id,
    }))

    return NextResponse.json({
      success: true,
      data: formatted,
    })
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          success: false,
          error: 'Validation error',
          details: error.errors,
        },
        { status: 400 }
      )
    }

    console.error('Error fetching performance breakdown:', error)
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to fetch performance breakdown',
        message: error.message,
      },
      { status: 500 }
    )
  }
});
