import { renderRobotsTxt } from '@/lib/seo/robots'

/**
 * robots.txt, from lib/seo/robots.ts.
 *
 * A route rather than app/robots.ts because the metadata file can only emit
 * user-agent, allow, disallow, host and sitemap lines, and the policy also
 * carries Content-Signal. Static: the body depends on nothing but the code.
 */
export const dynamic = 'force-static'

export function GET() {
  return new Response(renderRobotsTxt(), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  })
}
