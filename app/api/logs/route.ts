export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { withTenantIsolation, TenantIsolationError } from '@/lib/tenant/isolation'
import { z } from 'zod'
import { MAX_SAFE_PAGE, parsePositiveIntParam } from '@/lib/validation/pagination'

const querySchema = z.object({
  page: z.string().optional().transform((val) => parsePositiveIntParam(val, 1, MAX_SAFE_PAGE)),
  limit: z.string().optional().transform((val) => parsePositiveIntParam(val, 50, 100)),
  type: z.enum(['api', 'auth', 'database', 'function', 'system', 'all']).optional(),
  severity: z.enum(['error', 'warning', 'info', 'debug', 'all']).optional(),
  service: z.string().optional(),
  search: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
})

export async function GET(request: NextRequest) {
  try {
    return await withTenantIsolation(request, async (projectId) => {
      const searchParams = request.nextUrl.searchParams
      const params = querySchema.parse({
        page: searchParams.get('page') || undefined,
        limit: searchParams.get('limit') || undefined,
        type: searchParams.get('type') || undefined,
        severity: searchParams.get('severity') || undefined,
        service: searchParams.get('service') || undefined,
        search: searchParams.get('search') || undefined,
        startDate: searchParams.get('startDate') || undefined,
        endDate: searchParams.get('endDate') || undefined,
      })

      const page = params.page || 1
      const limit = Math.min(params.limit || 50, 100) // Max 100 per page
      const skip = (page - 1) * limit

      // ── One answer from BOTH record stores ─────────────────────────────
      //
      // Project traffic has never been written to `Log`: its only writers are
      // platform auth events with no projectId, so this explorer rendered
      // "No logs yet" forever while api_request_logs filled with the real
      // requests. The union below reads both — legacy Log rows AND runtime
      // requests mapped into the same shape — and pages, counts and groups in
      // the database so the explorer's numbers are about the union, not about
      // whichever source happened to fill the page.
      //
      // The rows are built twice: once with every filter, for the page and its
      // total, and once with every filter but the level, for the count beside
      // each level in the Level menu. Counted with the level applied, choosing
      // Errors read "Warnings 0, Info 0".
      const listed = unionOf(projectId, params)
      const leveled = unionOf(projectId, { ...params, severity: undefined })

      const { prisma: rawDb } = await import('@/lib/db/prisma')
      const [logs, totalRows, severityGroups] = await Promise.all([
        rawDb.$queryRawUnsafe<any[]>(
          `SELECT * FROM (${listed.sql}) u ORDER BY "timestamp" DESC LIMIT ${limit} OFFSET ${skip}`,
          ...listed.values
        ),
        rawDb.$queryRawUnsafe<Array<{ count: number }>>(
          `SELECT COUNT(*)::int AS count FROM (${listed.sql}) u`,
          ...listed.values
        ),
        rawDb.$queryRawUnsafe<Array<{ severity: string; count: number }>>(
          `SELECT "severity", COUNT(*)::int AS count FROM (${leveled.sql}) u GROUP BY "severity"`,
          ...leveled.values
        ),
      ])
      const total = totalRows[0]?.count ?? 0

      // Zeroes are kept explicit. A severity missing from the group-by means
      // none matched, and the UI renders a count of 0 rather than a gap. Each
      // level's count follows every filter but the level; `total` is the page's
      // own total, with the level applied.
      const severityCounts = { error: 0, warning: 0, info: 0, debug: 0 }
      for (const g of severityGroups) {
        if (g.severity in severityCounts) {
          severityCounts[g.severity as keyof typeof severityCounts] = g.count
        }
      }

      return NextResponse.json({
        logs,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        stats: {
          total,
          ...severityCounts,
        },
      })
    })
  } catch (error: any) {
    if (error instanceof TenantIsolationError) {
      return NextResponse.json(
        { error: error.message },
        { status: 403 }
      )
    }
    console.error('Error fetching logs:', error)
    return NextResponse.json(
      { error: error.message || 'Failed to fetch logs' },
      { status: 500 }
    )
  }
}

/** A run's trigger in the Functions page's words (components/functions/model.ts triggerWords). */
const RUN_TRIGGER_WORDS = `CASE l."triggerType"
                 WHEN 'http' THEN 'HTTP request'
                 WHEN 'manual' THEN 'run by hand'
                 WHEN 'cron' THEN 'scheduled'
                 WHEN 'on_signup' THEN 'on sign-up'
                 WHEN 'on_db_insert' THEN 'on insert'
                 WHEN 'on_db_update' THEN 'on update'
                 WHEN 'on_db_delete' THEN 'on delete'
                 WHEN 'on_webhook' THEN 'on webhook'
                 WHEN 'creation_check' THEN 'creation check'
                 ELSE l."triggerType" END`

type Filters = Pick<z.infer<typeof querySchema>, 'type' | 'severity' | 'service' | 'search' | 'startDate' | 'endDate'>

/**
 * The explorer's rows for one project, as one SQL union with its bound
 * values: legacy Log rows, runtime requests and function runs, each filtered
 * by `f`.
 */
function unionOf(projectId: string, f: Filters): { sql: string; values: unknown[] } {
  const values: unknown[] = [projectId]
  const n = () => `$${values.length}`

  // Log-side conditions mirror the old prisma where-clause.
  const logConds: string[] = [`"projectId" = $1`]
  if (f.type && f.type !== 'all') { values.push(f.type); logConds.push(`"type" = ${n()}`) }
  if (f.severity && f.severity !== 'all') { values.push(f.severity); logConds.push(`"severity" = ${n()}`) }
  if (f.service) { values.push(f.service); logConds.push(`"service" = ${n()}`) }
  if (f.search) {
    values.push(`%${f.search}%`)
    const i = n()
    logConds.push(`("message" ILIKE ${i} OR "endpoint" ILIKE ${i} OR "service" ILIKE ${i})`)
  }
  if (f.startDate) { values.push(new Date(f.startDate).toISOString()); logConds.push(`"timestamp" >= (${n()}::timestamptz AT TIME ZONE 'UTC')`) }
  if (f.endDate) { values.push(new Date(f.endDate).toISOString()); logConds.push(`"timestamp" <= (${n()}::timestamptz AT TIME ZONE 'UTC')`) }

  // Request-side conditions: runtime rows surface as type 'api', with
  // severity derived from the status code. Preview-branch traffic is kept
  // out, matching every production monitoring reader.
  //
  // Auth is a view of the same rows, not a second copy of them: the requests
  // to the end-user auth API (/auth/signup, /auth/signin, /auth/refresh-token,
  // …), shown as Auth when Auth is chosen. Under All and API they stay API
  // rows, so API counts every request, as Monitoring does. No end-user auth
  // event is recorded anywhere else: Log's auth rows are platform sign-ins,
  // with no project.
  //
  // The project's own traffic only: Backenly writes its own calls into the
  // same table (the dashboard assistant's questions as POST /api/ai/chat, by
  // its rate limiter until it stopped), and runtime paths never start with
  // /api/, so those rows are left out here as every Monitoring reader leaves
  // them out (lib/services/metrics.ts RUNTIME_PATH_FILTER).
  const authView = f.type === 'auth'
  const reqConds: string[] = [`"projectId" = $1`, `"branchId" IS NULL`, `"path" NOT LIKE '/api/%'`]
  if (authView) reqConds.push(`"path" LIKE '/auth/%'`)
  else if (f.type && f.type !== 'all' && f.type !== 'api') reqConds.push('FALSE')
  if (f.severity && f.severity !== 'all') {
    if (f.severity === 'error') reqConds.push(`"statusCode" >= 500`)
    else if (f.severity === 'warning') reqConds.push(`"statusCode" >= 400 AND "statusCode" < 500`)
    else if (f.severity === 'info') reqConds.push(`"statusCode" < 400`)
    else reqConds.push('FALSE') // debug has no runtime equivalent
  }
  if (f.service && f.service !== 'runtime') reqConds.push('FALSE')
  if (f.search) {
    values.push(`%${f.search}%`)
    const i = n()
    reqConds.push(`("path" ILIKE ${i} OR "method" ILIKE ${i})`)
  }
  if (f.startDate) { values.push(new Date(f.startDate).toISOString()); reqConds.push(`"timestamp" >= (${n()}::timestamptz AT TIME ZONE 'UTC')`) }
  if (f.endDate) { values.push(new Date(f.endDate).toISOString()); reqConds.push(`"timestamp" <= (${n()}::timestamptz AT TIME ZONE 'UTC')`) }

  // Function runs: every run a project's functions make is recorded in
  // ai_function_logs (lib/services/ai-functions/run-records.ts), the rows the
  // Functions page lists. They surface as type 'function': info when the run
  // succeeded, error when it failed, warning for a record that is not a run
  // (a run the month's limit stopped, a notice; lib/services/ai-functions/record-kinds.ts).
  // A failed run's message carries the first line of its error where the
  // platform row holds it; a regional project's error text stays in its region.
  const runConds: string[] = [`l."projectId" = $1`]
  if (f.type && f.type !== 'all' && f.type !== 'function') runConds.push('FALSE')
  if (f.severity && f.severity !== 'all') {
    if (f.severity === 'error') runConds.push(`NOT l."success" AND l."triggerType" NOT IN ('not_run', 'notice')`)
    else if (f.severity === 'warning') runConds.push(`l."triggerType" IN ('not_run', 'notice')`)
    else if (f.severity === 'info') runConds.push(`l."success" AND l."triggerType" NOT IN ('not_run', 'notice')`)
    else runConds.push('FALSE')
  }
  if (f.service && f.service !== 'function') runConds.push('FALSE')
  if (f.search) {
    values.push(`%${f.search}%`)
    const i = n()
    runConds.push(`(fn."name" ILIKE ${i} OR l."error" ILIKE ${i})`)
  }
  if (f.startDate) { values.push(new Date(f.startDate).toISOString()); runConds.push(`l."createdAt" >= (${n()}::timestamptz AT TIME ZONE 'UTC')`) }
  if (f.endDate) { values.push(new Date(f.endDate).toISOString()); runConds.push(`l."createdAt" <= (${n()}::timestamptz AT TIME ZONE 'UTC')`) }

  const sql = `
        SELECT "id", "type", "severity", "message", "service", "endpoint",
               "method", "statusCode", "duration", "timestamp"
          FROM "logs"
         WHERE ${logConds.join(' AND ')}
        UNION ALL
        SELECT "id",
               ${authView ? `'auth'` : `'api'`} AS "type",
               CASE WHEN "statusCode" >= 500 THEN 'error'
                    WHEN "statusCode" >= 400 THEN 'warning'
                    ELSE 'info' END AS "severity",
               "method" || ' ' || "path" || ' -> ' || "statusCode"::text AS "message",
               'runtime' AS "service",
               "path" AS "endpoint",
               "method",
               "statusCode",
               "duration",
               "timestamp"
          FROM "api_request_logs"
         WHERE ${reqConds.join(' AND ')}
        UNION ALL
        SELECT l."id",
               'function' AS "type",
               CASE WHEN l."triggerType" IN ('not_run', 'notice') THEN 'warning'
                    WHEN l."success" THEN 'info'
                    ELSE 'error' END AS "severity",
               CASE WHEN l."triggerType" = 'not_run' THEN fn."name" || ' did not run: this month''s function runs are used up'
                    WHEN l."triggerType" = 'notice' THEN fn."name" || ': more runs were queued than this month has left'
                    WHEN l."success" THEN fn."name" || ' ran (' || ${RUN_TRIGGER_WORDS} || ')'
                    ELSE fn."name" || ' failed (' || ${RUN_TRIGGER_WORDS} || ')'
                         || COALESCE(': ' || NULLIF(left(split_part(l."error", E'\\n', 1), 300), ''), '')
               END AS "message",
               'function' AS "service",
               NULL::text AS "endpoint",
               NULL::text AS "method",
               NULL::int AS "statusCode",
               l."durationMs" AS "duration",
               l."createdAt" AS "timestamp"
          FROM "ai_function_logs" l
          JOIN "ai_functions" fn ON fn."id" = l."functionId"
         WHERE ${runConds.join(' AND ')}`
  return { sql, values }
}
