/**
 * The query of GET /api/v1/{projectId}/logs, read the same way by both servers
 * (app/api/v1/[projectId]/logs/route.ts and server/routes/logs.ts).
 *
 * Both passed parseInt's result and `new Date(...)` straight to Prisma, so
 * `?limit=abc` (NaN) or a time that does not parse answered 500 "Failed to
 * fetch logs" and counted against the project's error rate (production audit
 * 2026-12-05, D14). A value that cannot be read is the caller's to correct: it
 * answers 400 naming the parameter. A limit above the maximum is read as the
 * maximum, which the answer's meta.limit then says, so no request that worked
 * before is refused.
 *
 * No imports, so both servers can use it.
 */

export const LOGS_DEFAULT_LIMIT = 100
export const LOGS_MAX_LIMIT = 1000

export interface LogsQuery {
  type?: string
  severity?: string
  limit: number
  offset: number
  startTime?: Date
  endTime?: Date
}

/**
 * Either the query, or why it was refused. Not a union discriminated by a
 * boolean: strictNullChecks is off in the app, which disables that narrowing.
 */
export type LogsQueryReading =
  | { query: LogsQuery; refusal?: undefined }
  | { query?: undefined; refusal: { parameter: string; message: string } }

const WHOLE_NUMBER = /^\d+$/

/** `get` returns a parameter's first value, or null/undefined when it was not sent. */
export function readLogsQuery(get: (name: string) => string | null | undefined): LogsQueryReading {
  const sent = (name: string): string | undefined => {
    const value = get(name)
    return typeof value === 'string' && value !== '' ? value : undefined
  }

  const rawLimit = sent('limit')
  let limit = LOGS_DEFAULT_LIMIT
  if (rawLimit !== undefined) {
    if (!WHOLE_NUMBER.test(rawLimit) || Number(rawLimit) < 1) {
      return { refusal: { parameter: 'limit', message: `limit must be a whole number from 1 to ${LOGS_MAX_LIMIT}.` } }
    }
    limit = Math.min(Number(rawLimit), LOGS_MAX_LIMIT)
  }

  const rawOffset = sent('offset')
  let offset = 0
  if (rawOffset !== undefined) {
    if (!WHOLE_NUMBER.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) {
      return { refusal: { parameter: 'offset', message: 'offset must be a whole number, 0 or more.' } }
    }
    offset = Number(rawOffset)
  }

  const query: LogsQuery = { limit, offset }
  const type = sent('type')
  const severity = sent('severity')
  if (type) query.type = type
  if (severity) query.severity = severity

  for (const name of ['startTime', 'endTime'] as const) {
    const raw = sent(name)
    if (raw === undefined) continue
    const at = new Date(raw)
    if (Number.isNaN(at.getTime())) {
      return { refusal: { parameter: name, message: `${name} must be a date and time, such as 2026-12-05T10:00:00Z.` } }
    }
    query[name] = at
  }

  return { query }
}

/** The Prisma `where` for a reading: the project, and each filter that was sent. */
export function logsWhere(projectId: string, query: LogsQuery): Record<string, unknown> {
  const where: Record<string, unknown> = { projectId }
  if (query.type) where.type = query.type
  if (query.severity) where.severity = query.severity
  if (query.startTime || query.endTime) {
    where.createdAt = {
      ...(query.startTime ? { gte: query.startTime } : {}),
      ...(query.endTime ? { lte: query.endTime } : {}),
    }
  }
  return where
}
