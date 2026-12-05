/**
 * Which functions answer HTTP. An endpoint function is stored with triggerType
 * 'manual' and its route in triggerTable ("POST /checkout"); a function on any
 * other trigger (a row change, a schedule, a sign-up) has no URL. The Functions
 * page (components/functions/model.ts) and the counts of what a project's API
 * serves (lib/api/api-surface.ts) read this one rule. Pure, so the console can
 * import it.
 */

export const HTTP_ROUTE_RE = /^(GET|POST|PUT|PATCH|DELETE)\s+\S/i

export function isHttpFunction(fn: { triggerType: string; triggerTable: string | null }): boolean {
  return fn.triggerType === 'manual' && !!fn.triggerTable && HTTP_ROUTE_RE.test(fn.triggerTable)
}
