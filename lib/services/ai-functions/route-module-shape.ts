/**
 * Which of the two function contracts a function's code is written to.
 *
 * A route module (an HTTP handler module: it exports GET/POST/… or imports
 * @backenly/functions) is run by route-module-runner.ts and reads the
 * project's variables on process.env. Anything else is a sandbox body, run by
 * isolation/function-runner.cjs, which reads them on ctx.env.
 *
 * The runtime decides by this rule, and the console reads a function's code
 * by the same one, so it can say which secrets the code reads. It imports
 * nothing, so the console's own code can use it.
 */

const ROUTE_EXPORT_RE = /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\s*\(/
/** A module that imports @backenly/functions, or next/server as functions did before it, is a route module. */
const ROUTE_IMPORT_RE = /from\s+['"](?:@backenly\/functions|next\/server)['"]/

/**
 * True when `code` is a route-handler module (the shape emitted by
 * domain-business-logic.ts) rather than a bare sandbox function body.
 */
export function isRouteModuleFunction(code: string | null | undefined): boolean {
  if (!code) return false
  return ROUTE_EXPORT_RE.test(code) || ROUTE_IMPORT_RE.test(code)
}
