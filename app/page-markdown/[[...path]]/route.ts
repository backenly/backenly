import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { hasMarkdownTwin, NEGOTIATED_HEADER } from '@/lib/seo/markdown/paths'
import { markdownDocument, renderMarkdownCopy } from '@/lib/seo/markdown/registry'
import { absoluteUrl } from '@/lib/seo/metadata'

/**
 * The Markdown copy of a marketing page (lib/seo/markdown/paths.ts).
 *
 * Reached only through middleware, which rewrites /pricing.md, and /pricing
 * asked for with `Accept: text/markdown`, to /page-markdown/pricing. The path
 * is not public on its own: middleware answers it with the 404 page.
 *
 * Off Backenly Cloud there are no marketing pages (middleware sends them to
 * /app), so there are no copies of them either.
 *
 * Every copy names its page as canonical in a Link header, so a search engine
 * that finds a copy credits the page rather than indexing a duplicate.
 */
export const dynamic = 'force-dynamic'

const NOT_FOUND = () => new Response('Not found\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })

export async function GET(request: Request, context: { params: Promise<{ path?: string[] }> }) {
  const { path: parts } = await context.params
  const path = parts && parts.length > 0 ? `/${parts.join('/')}` : '/'
  if (!CLOUD_CONTROL_PLANE || !hasMarkdownTwin(path)) return NOT_FOUND()

  const copy = await renderMarkdownCopy(path)
  if (!copy) return NOT_FOUND()

  // A negotiated answer is a second representation of the page URL: it must
  // vary on Accept and never sit in a shared cache, where a browser asking for
  // the same URL could be handed Markdown.
  const negotiated = request.headers.get(NEGOTIATED_HEADER) === '1'
  return new Response(markdownDocument(copy), {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Link: `<${absoluteUrl(path)}>; rel="canonical"`,
      'Cache-Control': negotiated ? 'private, no-cache' : 'public, max-age=300',
      ...(negotiated ? { Vary: 'Accept' } : {}),
    },
  })
}

export const HEAD = GET
