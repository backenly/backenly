/**
 * The /auth 404's route list is the routes the runtime serves, read from its
 * routers, so the hint cannot fall behind them again.
 *
 * Production audit, 2026-12-05 (A6): GET /auth/session answered "Auth has no
 * user or session route", while GET /auth/sessions exists, and the hint's list
 * left out otp, reset-password, resend-verification, admin/users and more.
 */

import fs from 'fs'
import path from 'path'
import { V1_ROUTES, V1_SECTION_NOTES, v1NotFoundBody } from '@/lib/api/v1/route-not-found'

const ROOT = path.resolve(__dirname, '..', '..')

/**
 * Registered, and deliberately not in the hint: the pages emailed links open
 * (and their form posts), the aliases of listed routes, and the callback the
 * sign-in provider calls.
 */
const NOT_LISTED = new Set([
  'GET verify-email',
  'GET magic',
  'POST magic',
  'GET otp/link',
  'POST otp/link',
  'GET reset',
  'POST reset',
  'POST login',
  'POST register',
  'POST refresh',
  'PUT admin/users/{userId}',
  'GET {provider}/callback',
])

/** "METHOD path" for every /:projectId/auth/… route a router file registers. */
function registered(file: string): string[] {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8')
  return [...source.matchAll(/router\.(get|post|put|patch|delete)\('\/:projectId\/auth\/([^']+)'/g)].map(
    (m) => `${m[1].toUpperCase()} ${m[2].replace(/:(\w+)/g, '{$1}')}`,
  )
}

/** "METHOD path" for every entry of the hint. */
const listed = V1_ROUTES.auth.map((line) => {
  const [method, route] = line.trim().split(/\s+/)
  return `${method} ${route.replace(/^\/auth\//, '')}`
})

const served = [...registered('server/routes/auth.ts'), ...registered('server/routes/oauth.ts')]

describe('the /auth 404 hint', () => {
  it('reads routes from the routers', () => {
    expect(served.length).toBeGreaterThan(20)
  })

  it.each(served.filter((r) => !NOT_LISTED.has(r)))('lists %s', (route) => {
    expect(listed).toContain(route)
  })

  it('lists no route the routers do not serve', () => {
    for (const route of listed) expect(served).toContain(route)
  })

  it('names the sessions route instead of saying there is none', () => {
    const body = v1NotFoundBody('00000000-0000-4000-8000-000000000000', ['auth', 'session'])
    expect(body.hint).toBe(V1_SECTION_NOTES.auth)
    expect(body.hint).toContain('GET /auth/sessions')
    expect(body.hint).not.toContain('has no user or session route')
  })
})
