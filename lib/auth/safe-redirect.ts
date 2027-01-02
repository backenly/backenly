/**
 * Returns true when an OAuth redirect target is a relative in-app path.
 *
 * Rejects absolute URLs, protocol-relative paths (`//host`), backslashes and
 * anything that does not start with `/`, so appending the target to the app
 * origin can never send the browser to another host.
 */
export function isSafeRedirect(target: unknown): target is string {
  if (typeof target !== 'string') return false
  if (!target.startsWith('/')) return false
  if (target.startsWith('//') || target.startsWith('/\\')) return false
  if (target.includes('\\')) return false
  return true
}
