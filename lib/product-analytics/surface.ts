/**
 * Where a page sits in the product, as analytics names it.
 *
 * Every page-level event carries a surface (marketing, auth, console...), a
 * section (pricing, database, connect...) and a route. The route is the part
 * that needs care: a console URL carries a project id, and deeper pages can
 * carry a table name, a function name or a token. So outside the marketing site
 * the route is rebuilt as a TEMPLATE from the router's own dynamic params
 * (/app/projects/[id]/database/[table]): every segment the router filled in
 * from the URL is replaced by its name, and what remains are the static
 * segments written in this repository's app/ directory. Nothing a person or a
 * customer named can survive that.
 *
 * Marketing pages keep their real path, because their paths are Backenly's own
 * published content (/docs/realtime, /guides/supabase-migration) and which of
 * them brings people in is the question being asked.
 *
 * The founder console (/admin) is not described at all: analytics never runs
 * there, as with Amplitude's page views (its paths name customers' accounts,
 * and its views are Backenly's own staff at work).
 */

import { isMarketingPath } from '@/lib/marketing-surfaces'
import type { Surface } from './events'

export type RouteParams = Record<string, string | string[] | undefined>

export interface PageDescription {
  surface: Surface
  section: string
  route: string
  projectId?: string
}

const UNTRACKED_PREFIXES = ['/admin']

/** Whether analytics stays silent on this page: the founder console and below. */
export function isUntrackedPath(pathname: string): boolean {
  return UNTRACKED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix + '/'))
}

const AUTH_ROOTS = ['/auth', '/login', '/signup', '/register', '/forgot-password', '/reset-password', '/verify-email']

/**
 * A segment that looks like an id or a token even though the router did not
 * mark it as a param: a fallback for a static route that embeds one, so the
 * worst case is a less useful route, never a leaked value.
 */
const ID_LIKE = /^(?=.*\d)[A-Za-z0-9_-]{16,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^\d+$/i

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** The route template: router-filled segments replaced by [name], id-like leftovers by [id]. */
export function routeTemplate(pathname: string, params: RouteParams = {}): string {
  const byValue = new Map<string, string>()
  for (const [name, value] of Object.entries(params)) {
    for (const filled of Array.isArray(value) ? value : value ? [value] : []) byValue.set(decode(filled), name)
  }
  const segments = pathname.split('/').filter(Boolean)
  const out: string[] = []
  for (const raw of segments) {
    const segment = decode(raw)
    const name = byValue.get(segment)
    if (name) {
      // A catch-all fills several segments; one placeholder stands for all of them.
      const placeholder = `[${name}]`
      if (out[out.length - 1] !== placeholder) out.push(placeholder)
    } else if (ID_LIKE.test(segment) || !/^[A-Za-z0-9._~-]+$/.test(segment)) {
      out.push('[id]')
    } else {
      out.push(segment)
    }
  }
  return '/' + out.join('/')
}

const firstSegment = (pathname: string) => pathname.split('/').filter(Boolean)[0] ?? ''
const slugOf = (segment: string | undefined, fallback: string) =>
  segment && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(segment) ? segment : fallback

/**
 * How many leading segments of a route are static on each surface, so safe to
 * keep when the router's params are not at hand: /app/projects/[id]/<section>,
 * /auth/<page>, /app/<page>. Below that, a segment could be a table or function
 * name that only the params would reveal as dynamic.
 */
function clipped(route: string, keep: number): string {
  const parts = route.split('/').filter(Boolean)
  return '/' + parts.slice(0, keep).join('/')
}

/**
 * Surface, section and route for a page. Call isUntrackedPath first.
 *
 * Pass the router's params (useParams()) whenever they are available: the route
 * is then the full template. Without them the route is clipped to the depth
 * that is static on that surface, because a deeper segment might be a name.
 */
export function describePath(pathname: string, params?: RouteParams): PageDescription {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname

  if (isMarketingPath(path)) {
    return { surface: 'marketing', section: path === '/' ? 'home' : slugOf(firstSegment(path), 'other'), route: path }
  }

  const full = routeTemplate(path, params ?? {})
  const known = params !== undefined
  const consoleProject = /^\/app\/projects\/\[[^\]]+\]/.test(full)
  const route = known
    ? full
    : clipped(full, full.startsWith('/app/') ? (consoleProject ? 4 : 2) : 2)

  if (path === '/mcp/authorize' || path.startsWith('/mcp/authorize/')) {
    return { surface: 'agent_authorize', section: 'mcp-authorize', route }
  }

  if (AUTH_ROOTS.some((root) => path === root || path.startsWith(root + '/'))) {
    const parts = route.split('/').filter(Boolean)
    // /auth/login -> login; /login -> login
    const section = parts[0] === 'auth' ? slugOf(parts[1], 'auth') : slugOf(parts[0], 'auth')
    return { surface: 'auth', section, route }
  }

  if (path === '/app' || path.startsWith('/app/')) {
    const parts = route.split('/').filter(Boolean) // ['app', 'projects', '[id]', 'database', ...]
    if (parts[1] === 'projects' && parts[2]?.startsWith('[')) {
      const projectId = typeof params?.id === 'string' ? params.id : undefined
      return {
        surface: 'console',
        section: slugOf(parts[3], 'overview'),
        route,
        ...(projectId ? { projectId } : {}),
      }
    }
    return { surface: 'console', section: slugOf(parts[1], 'home'), route }
  }

  return { surface: 'other', section: slugOf(firstSegment(route), 'other'), route }
}

/* ── Where an error's words may be sent ───────────────────────────────────── */

/**
 * Console sections whose errors are about the person's own account and setup,
 * so the words of an error shown there may be sent (redacted).
 *
 * Everywhere else in the console an error can quote a customer's data: the SQL
 * workspace shows PostgreSQL's own messages ("Key (email)=(...) already
 * exists"), a function's test run shows what the function returned, end-user
 * Auth shows end users' addresses. There, analytics records that an error was
 * shown and on which page, and not a word of it. A section is added here only
 * after reading what its errors can contain.
 */
const MESSAGE_SAFE_CONSOLE_SECTIONS = new Set([
  'home',
  'projects',
  'overview',
  'connect',
  'welcome',
  'settings',
  'usage',
  'billing',
  'support',
])

/** Whether an error's words may be sent from this page. */
export function messageAllowedOn(where: { surface: string; section: string }): boolean {
  if (where.surface === 'console') return MESSAGE_SAFE_CONSOLE_SECTIONS.has(where.section)
  return where.surface === 'marketing' || where.surface === 'auth' || where.surface === 'agent_authorize'
}

/* ── The page analytics is on now ─────────────────────────────────────────── */

let latest: { pathname: string; page: PageDescription } | null = null

/** Kept by components/analytics/AnalyticsRuntime.tsx, which has the router's params, on every navigation. */
export function rememberPage(pathname: string, page: PageDescription): void {
  latest = { pathname, page }
}

/**
 * Where the person is right now, for an event that carries surface, section and
 * route: the runtime's precise description when it describes this page, a
 * clipped one (see describePath) when it does not.
 */
export function whereNow(): Pick<PageDescription, 'surface' | 'section' | 'route'> {
  const fallback = { surface: 'other', section: 'other', route: '/' } as const
  if (typeof window === 'undefined') return fallback
  const pathname = window.location.pathname
  if (isUntrackedPath(pathname)) return fallback
  const page = latest && latest.pathname === pathname ? latest.page : describePath(pathname)
  return { surface: page.surface, section: page.section, route: page.route }
}
