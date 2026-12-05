/**
 * What a project's API serves, counted one way for every surface that says it:
 * the Deploy page (GET /api/projects/[id]/state), `backenly status` (GET
 * /api/cli/overview) and read_backend_state. Two numbers, each named for what
 * it counts:
 *
 *   restTables     tables served at /api/v2/{projectId}/<table>
 *                  (lib/api/exposed-resources.ts; the end-user users table is
 *                  served by /auth, not here)
 *   httpFunctions  functions that answer HTTP (lib/functions/http-route.ts)
 *
 * The three surfaces counted three ways under one word. Deploy said "38
 * endpoints": five per table, six for auth whatever its routes are, and one per
 * function of any trigger, though a function run by a row change has no URL.
 * The CLI and the agent said "6 endpoints", meaning the tables.
 */

import { prisma } from '@/lib/db/prisma'
import { countExposedResources } from '@/lib/api/exposed-resources'
import { isHttpFunction } from '@/lib/functions/http-route'

export interface ApiSurface {
  restTables: number
  httpFunctions: number
}

/** The counts from what a caller has already read: the exposed tables' count and the project's functions. */
export function surfaceOf(
  restTables: number,
  functions: ReadonlyArray<{ triggerType: string; triggerTable: string | null }>,
): ApiSurface {
  return { restTables, httpFunctions: functions.filter(isHttpFunction).length }
}

export async function apiSurface(projectId: string): Promise<ApiSurface> {
  const [restTables, functions] = await Promise.all([
    countExposedResources(projectId),
    prisma.aiFunction.findMany({ where: { projectId }, select: { triggerType: true, triggerTable: true } }),
  ])
  return surfaceOf(restTables, functions)
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** "6 tables on the REST API". */
export function restTablesInWords(n: number): string {
  return `${plural(n, 'table', 'tables')} on the REST API`
}

/** "1 HTTP function". */
export function httpFunctionsInWords(n: number): string {
  return plural(n, 'HTTP function', 'HTTP functions')
}
