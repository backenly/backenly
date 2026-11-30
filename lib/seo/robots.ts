import { SITE_URL } from './metadata'

/**
 * Crawl rules for backenly.com, served as text by app/robots.txt/route.ts.
 *
 * Everything public is crawlable; only the signed-in surfaces and the API are
 * not. Two things that used to be here were costing the site:
 *
 * - `/_next/` was disallowed. That is where every script, stylesheet, font and
 *   optimized image is served from, so Google rendered the pages without them.
 * - `/auth/` was disallowed. The sign-in pages are noindex, but a crawler that
 *   may not fetch a page never sees its noindex, and every page links to them.
 *
 * A path that should stay out of results gets `robots: noindex` on the page
 * itself (the auth layout, shared change reports), not a line here.
 *
 * AI crawlers are named, not left to `*`. Answer engines (ChatGPT search,
 * Claude, Perplexity, Gemini, Copilot) are now where developers ask which
 * backend to use, and each vendor runs separate crawlers for its search index,
 * for fetching a page a user asked about, and for training. Naming every one
 * states the policy outright instead of leaving it to each vendor's reading of
 * the wildcard, and a crawler that matches a named group ignores `*` (RFC 9309
 * section 2.2.1), so the group repeats the same disallows.
 *
 * `Content-Signal` (https://contentsignals.org) says what the content may be
 * used for once fetched: search results, answers grounded in it, and model
 * training are all allowed. Backenly is open source under Apache-2.0, and a
 * model that learned the product from these pages describes it correctly.
 */

export type RobotsGroup = {
  /** One or more user-agent tokens sharing the rules below. */
  userAgents: string[]
  allow: string[]
  disallow: string[]
  /** RFC 9309 has no such field; crawlers that do not know it skip the line. */
  contentSignal?: string
}

/** Signed-in surfaces and the API. Never `/_next/`, `/auth/` or `/report/`: see above. */
export const DISALLOWED = ['/app/', '/api/', '/admin/']

export const CONTENT_SIGNAL = 'search=yes, ai-input=yes, ai-train=yes'

/**
 * Crawlers of AI search and assistant products, by vendor. Each vendor's
 * token list is from its own crawler documentation; a token that a vendor
 * retires is harmless here.
 */
export const AI_CRAWLERS: { vendor: string; tokens: string[] }[] = [
  // https://platform.openai.com/docs/bots
  { vendor: 'OpenAI', tokens: ['OAI-SearchBot', 'ChatGPT-User', 'GPTBot'] },
  // https://support.claude.com/en/articles/8896518
  { vendor: 'Anthropic', tokens: ['Claude-SearchBot', 'Claude-User', 'ClaudeBot'] },
  // https://docs.perplexity.ai/guides/bots
  { vendor: 'Perplexity', tokens: ['PerplexityBot', 'Perplexity-User'] },
  // https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers
  { vendor: 'Google', tokens: ['Google-Extended', 'Google-CloudVertexBot'] },
  // https://support.apple.com/en-us/119829
  { vendor: 'Apple', tokens: ['Applebot', 'Applebot-Extended'] },
  // https://www.bing.com/webmasters/help/which-crawlers-does-bing-use-8c184ec0
  { vendor: 'Microsoft', tokens: ['Bingbot'] },
  // https://developers.facebook.com/docs/sharing/webmasters/web-crawlers
  { vendor: 'Meta', tokens: ['meta-externalagent', 'meta-externalfetcher'] },
  // https://developer.amazon.com/amazonbot
  { vendor: 'Amazon', tokens: ['Amazonbot'] },
  // https://duckduckgo.com/duckduckgo-help-pages/results/duckassistbot
  { vendor: 'DuckDuckGo', tokens: ['DuckAssistBot'] },
  // https://docs.mistral.ai/robots
  { vendor: 'Mistral', tokens: ['MistralAI-User'] },
  // https://commoncrawl.org/ccbot (the open corpus most models are trained on)
  { vendor: 'Common Crawl', tokens: ['CCBot'] },
]

export function robotsGroups(): RobotsGroup[] {
  const rules = { allow: ['/'], disallow: DISALLOWED, contentSignal: CONTENT_SIGNAL }
  return [
    { userAgents: ['*'], ...rules },
    { userAgents: AI_CRAWLERS.flatMap((c) => c.tokens), ...rules },
  ]
}

export const SITEMAP_URL = `${SITE_URL}/sitemap.xml`

/** The robots.txt body. Plain RFC 9309 groups, then the sitemap. */
export function renderRobotsTxt(): string {
  const lines: string[] = [
    '# backenly.com crawl policy. Everything public may be crawled, cited and',
    '# learned from. Agents: https://backenly.com/llms.txt indexes the docs, and',
    '# https://backenly.com/index.md links the Markdown copy of each page.',
    '',
  ]
  for (const group of robotsGroups()) {
    for (const ua of group.userAgents) lines.push(`User-agent: ${ua}`)
    for (const path of group.allow) lines.push(`Allow: ${path}`)
    for (const path of group.disallow) lines.push(`Disallow: ${path}`)
    if (group.contentSignal) lines.push(`Content-Signal: ${group.contentSignal}`)
    lines.push('')
  }
  lines.push(`Sitemap: ${SITEMAP_URL}`)
  return lines.join('\n') + '\n'
}
