/**
 * Which pages have a Markdown copy, and how a request asks for one.
 *
 * Agents read pages. A rendered page is navigation, scripts and styled markup
 * around a few kilobytes of facts; the same facts as Markdown cost an agent a
 * tenth of the tokens and nothing gets lost in the conversion. So every page
 * listed here is also served as Markdown, two ways:
 *
 *   - at its own URL plus `.md`: /docs/database.md, /pricing.md, and
 *     /index.md for the home page. Each HTML page links its copy with
 *     <link rel="alternate" type="text/markdown">.
 *   - at the page URL itself, to a request whose Accept header prefers
 *     text/markdown over text/html. Browsers never send that.
 *
 * Supabase and InsForge serve their sites the same two ways. The copies are
 * rendered from the same data the pages render (see ./registry.ts), so the
 * two cannot say different things.
 *
 * Dependency-free on purpose: middleware.ts runs on the Edge runtime and
 * imports this, and lib/seo/metadata.ts imports it for every page.
 */

/** Pages with a Markdown copy, by exact path. */
export const MARKDOWN_PAGES = [
  '/',
  '/pricing',
  '/changelog',
  '/alternatives',
  '/comparisons',
  '/features',
  '/mcp',
  // The guides: every word lives in their content.ts, which the page and the copy both render.
  '/guides/roll-back-ai-agent-database-changes',
  '/guides/best-backend-for-claude-code',
  '/guides/safe-ai-database-changes',
] as const

/** Sections whose every page (`/<section>/<slug>`) has a Markdown copy. */
export const MARKDOWN_SECTIONS = ['/docs', '/comparisons', '/features', '/agents'] as const

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Whether the page at `path` (no trailing slash, no `.md`) has a Markdown copy. */
export function hasMarkdownTwin(path: string): boolean {
  if ((MARKDOWN_PAGES as readonly string[]).includes(path)) return true
  return MARKDOWN_SECTIONS.some((section) => {
    if (!path.startsWith(section + '/')) return false
    return SLUG.test(path.slice(section.length + 1))
  })
}

/** `/docs/database` → `/docs/database.md`; the home page is `/index.md`. */
export function markdownPathFor(path: string): string {
  return path === '/' ? '/index.md' : `${path}.md`
}

/** `/docs/database.md` → `/docs/database`, or null when no page has that copy. */
export function pagePathForMarkdown(pathname: string): string | null {
  if (!pathname.endsWith('.md')) return null
  const page = pathname === '/index.md' ? '/' : pathname.slice(0, -'.md'.length)
  return hasMarkdownTwin(page) ? page : null
}

/** The route that renders the copies (app/page-markdown). Not linked anywhere; middleware rewrites to it. */
export const MARKDOWN_ROUTE = '/page-markdown'

export function markdownRouteFor(path: string): string {
  return path === '/' ? MARKDOWN_ROUTE : `${MARKDOWN_ROUTE}${path}`
}

/**
 * Set by middleware on a request it rewrote because of its Accept header. That
 * response is a second representation of the page URL, so it must say
 * `Vary: Accept` and stay out of shared caches.
 */
export const NEGOTIATED_HEADER = 'x-backenly-markdown-negotiated'

/**
 * Whether an Accept header prefers Markdown to HTML. Only an explicit
 * text/markdown with a q at least as high as text/html's counts, so `*\/*`,
 * a browser's header, and a client that lists Markdown below HTML all get
 * the page.
 */
export function prefersMarkdown(accept: string | null | undefined): boolean {
  if (!accept) return false
  let markdown = 0
  let html = 0
  for (const range of accept.split(',')) {
    const [type, ...params] = range.trim().toLowerCase().split(';')
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='))
    const q = qParam ? Number(qParam.slice(2)) : 1
    if (!Number.isFinite(q)) continue
    if (type === 'text/markdown' || type === 'text/x-markdown') markdown = Math.max(markdown, q)
    if (type === 'text/html' || type === 'application/xhtml+xml') html = Math.max(html, q)
  }
  return markdown > 0 && markdown >= html
}
