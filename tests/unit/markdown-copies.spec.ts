/**
 * The Markdown copies of the marketing pages (lib/seo/markdown), as agents
 * read them: at <page>.md, and at the page itself with Accept: text/markdown.
 *
 * What would go wrong without each block:
 * - a page added to the sitemap with no copy, or a copy of a page that is gone;
 * - a copy that says something its page does not, or leaves out a section;
 * - a site-relative link in a copy read away from backenly.com;
 * - a browser handed Markdown, or a negotiated answer stored in a shared cache;
 * - copies served on a self-hosted install, which has no marketing pages.
 */

import '@/tests/helpers/real-web-standard'

// `jose` ships ESM-only and jest cannot parse it. No request below carries a token.
jest.mock('jose', () => ({ jwtVerify: jest.fn(async () => ({ payload: {} })) }))

// The copies exist on Backenly Cloud only. Each block below says which edition it runs as.
let cloud = true
jest.mock('@cloud/control-plane', () => ({
  get CLOUD_CONTROL_PLANE() {
    return cloud
  },
}))

import fs from 'fs'
import path from 'path'
import type { Metadata } from 'next'
import { NextRequest } from 'next/server'
import sitemap from '@/app/sitemap'
import { SITE_URL } from '@/lib/seo/metadata'
import {
  hasMarkdownTwin,
  markdownPathFor,
  NEGOTIATED_HEADER,
  pagePathForMarkdown,
  prefersMarkdown,
} from '@/lib/seo/markdown/paths'
import { absolute, table } from '@/lib/seo/markdown/format'
import { markdownCopyPaths, markdownDocument, PAGE_METAS, renderMarkdownCopy } from '@/lib/seo/markdown/registry'
import { DOC_SECTIONS } from '@/app/docs/content'
import { COMPARISON_LIST } from '@/app/comparisons/data'
import { FEATURE_FIGURES, FEATURES, FEATURE_SLUGS } from '@/app/features/data'
import { CLAUDE_CODE, CURSOR } from '@/app/agents/data'
import { CHANGELOG } from '@/app/changelog/entries'
import { CRITERIA, DO_NOT_SWITCH, NOT_FOR, SWITCHING_COSTS } from '@/app/alternatives/data'
import { INSTALLS, MCP_PAGE, TOOL_GROUPS } from '@/app/mcp/data'
import { PRO_MONTHLY, SUPPORT_EMAIL, comparisonGroups, plansFor, pricingFaq } from '@/app/pricing/data'
import { HOME_FAQ } from '@/components/landing-v8/faq-data'
import * as rollbackGuide from '@/app/guides/roll-back-ai-agent-database-changes/content'
import * as bestBackendGuide from '@/app/guides/best-backend-for-claude-code/content'
import * as safeChangesGuide from '@/app/guides/safe-ai-database-changes/content'
import { ROUTES } from '@/components/site/SiteShell'
import { softwareNode } from '@/lib/seo/schema'
import { usagePricingPublished } from '@/lib/pricing/catalog'
import { GET as markdownRoute } from '@/app/page-markdown/[[...path]]/route'
import { GET as llmsFull } from '@/app/llms-full.txt/route'
import { middleware } from '@/middleware'

type Meta = Metadata & Record<string, any>

const params = (slug: string) => ({ params: Promise.resolve({ slug }) })

/** The metadata each page in this repository renders (as in seo-crawl-surface.spec.ts). */
async function metadataFor(p: string): Promise<Meta> {
  const [, section, slug] = p.split('/')
  if (p === '/') return require('@/app/page').metadata
  if (slug && section === 'features') return require('@/app/features/[slug]/page').generateMetadata(params(slug))
  if (slug && section === 'comparisons') return require('@/app/comparisons/[slug]/page').generateMetadata(params(slug))
  if (slug && section === 'docs') return require('@/app/docs/[slug]/page').generateMetadata(params(slug))
  if (slug && section === 'guides') return require(`@/app/guides/${slug}/page`).metadata
  if (slug && section === 'agents') return require(`@/app/agents/${slug}/page`).metadata
  const fromLayout = ['pricing', 'privacy', 'terms', 'refund-policy']
  return require(`@/app/${section}/${fromLayout.includes(section) ? 'layout' : 'page'}`).metadata
}

const renderedTitle = (meta: Meta): string =>
  typeof meta.title === 'string' ? `${meta.title} | Backenly` : meta.title.absolute

/** Every sitemap page this repository serves. /startups is the Cloud overlay's. */
const PAGES = sitemap()
  .map((e) => e.url.replace(SITE_URL, '') || '/')
  .filter((p) => p !== '/startups')

const COPY_PATHS = markdownCopyPaths()

/** A source string as a copy states it: no-break spaces and hyphens, which only steer line breaks, made plain. */
const plain = (text: string) => text.replace(/‑/g, '-').replace(/ /g, ' ')

async function copyOf(p: string): Promise<string> {
  const copy = await renderMarkdownCopy(p)
  if (!copy) throw new Error(`no copy for ${p}`)
  return markdownDocument(copy)
}

beforeEach(() => {
  cloud = true
})

// ── Which pages have a copy ───────────────────────────────────────────────────

describe('which pages have a copy', () => {
  it('maps page paths to .md paths and back', () => {
    expect(markdownPathFor('/')).toBe('/index.md')
    expect(markdownPathFor('/docs/database')).toBe('/docs/database.md')
    expect(pagePathForMarkdown('/index.md')).toBe('/')
    expect(pagePathForMarkdown('/pricing.md')).toBe('/pricing')
    expect(pagePathForMarkdown('/docs/database.md')).toBe('/docs/database')
  })

  it('leaves the agent docs and the skill, which are files, alone', () => {
    expect(pagePathForMarkdown('/docs/agents/database.md')).toBeNull()
    expect(pagePathForMarkdown('/skill.md')).toBeNull()
    expect(pagePathForMarkdown('/privacy.md')).toBeNull()
    expect(pagePathForMarkdown('/docs/../app.md')).toBeNull()
  })

  it('gives a copy to exactly the sitemap pages the registry renders', () => {
    for (const p of PAGES) expect([p, hasMarkdownTwin(p)]).toEqual([p, COPY_PATHS.includes(p)])
    for (const p of COPY_PATHS) {
      expect([p, PAGES.includes(p)]).toEqual([p, true])
      expect([p, hasMarkdownTwin(p)]).toEqual([p, true])
    }
  })

  it('links each copy from its page, and only pages with a copy', async () => {
    for (const p of PAGES) {
      const meta = await metadataFor(p)
      const linked = meta.alternates?.types?.['text/markdown']
      expect([p, linked]).toEqual([p, hasMarkdownTwin(p) ? `${SITE_URL}${markdownPathFor(p)}` : undefined])
    }
  })

  it('keeps the changelog feed next to its copy', async () => {
    const meta = await metadataFor('/changelog')
    expect(meta.alternates?.types?.['application/rss+xml']).toEqual([{ url: '/changelog/rss.xml', title: 'Backenly changelog' }])
    expect(meta.alternates?.types?.['text/markdown']).toBe(`${SITE_URL}/changelog.md`)
  })
})

describe('table cells', () => {
  it('keep a row whole whatever the cell holds: pipes, backslashes before pipes, newlines', () => {
    const md = table(['a', 'b'], [['x | y', 'ends in \\|'], ['two\nlines', 'C:\\path']])
    const rows = md.split('\n')
    expect(rows).toHaveLength(4)
    // Every unescaped pipe is a column edge: three per row of two columns.
    for (const row of rows) expect(row.match(/(?<!\\)(?:\\\\)*\|/g)).toHaveLength(3)
    expect(rows[2]).toBe('| x \\| y | ends in \\\\\\| |')
    expect(rows[3]).toBe('| two lines | C:\\\\path |')
  })
})

describe('what counts as asking for Markdown', () => {
  it.each([
    ['text/markdown', true],
    ['text/markdown, text/html;q=0.9', true],
    ['text/x-markdown', true],
    ['text/html, text/markdown', true],
    ['text/markdown;q=0.5, text/html;q=0.5', true],
  ])('%s prefers Markdown', (accept, expected) => {
    expect(prefersMarkdown(accept)).toBe(expected)
  })

  it.each([
    // What Chrome and Safari send for a page.
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    '*/*',
    '',
    'text/html, text/markdown;q=0.1',
    'text/markdown;q=0',
    'application/json',
  ])('%s does not', (accept) => {
    expect(prefersMarkdown(accept)).toBe(false)
  })
})

// ── What each copy says ───────────────────────────────────────────────────────

describe.each(COPY_PATHS)('%s.md', (p) => {
  let doc: string

  beforeAll(async () => {
    cloud = true
    doc = await copyOf(p)
  })

  it('opens with front matter naming the page and its copy, then one title', () => {
    const [, front, rest] = doc.split(/^---$/m)
    expect(front).toContain(`url: ${p === '/' ? SITE_URL : SITE_URL + p}`)
    expect(front).toContain(`markdown_url: ${SITE_URL}${markdownPathFor(p)}`)
    expect(rest.trimStart().startsWith('# ')).toBe(true)
    expect(rest.match(/^# /gm)).toHaveLength(1)
  })

  it('carries the title and description the page is found by', async () => {
    const meta = await metadataFor(p)
    const copy = (await renderMarkdownCopy(p))!
    expect(copy.meta.title).toBe(renderedTitle(meta))
    expect(copy.meta.description).toBe(meta.description)
  })

  it('links only absolute URLs, so it reads anywhere', () => {
    expect(doc).not.toMatch(/\]\(\//)
  })

  it('links only copies that exist', () => {
    const linked = [...doc.matchAll(/https:\/\/backenly\.com(\/[a-z0-9/-]*)\.md\b/g)].map((m) => m[1])
    for (const target of linked) {
      const file = path.join(process.cwd(), 'public', `${target}.md`)
      const page = target === '/index' ? '/' : target
      expect([target, COPY_PATHS.includes(page) || fs.existsSync(file)]).toEqual([target, true])
    }
  })

  it('keeps layout-only characters out', () => {
    expect(doc).not.toMatch(/[‑ ]/)
  })
})

describe('each copy says what its page says', () => {
  it('docs: the summary, every step, prompt and note', async () => {
    for (const d of DOC_SECTIONS) {
      const doc = await copyOf(`/docs/${d.slug}`)
      for (const text of [d.summary, d.why, ...d.examples, ...d.how.map((s) => s.body), ...d.prompts, ...d.notes]) {
        expect([d.slug, doc.includes(absolute(text))]).toEqual([d.slug, true])
      }
      if (d.code) expect(doc).toContain(d.code.code)
    }
  })

  it('comparisons: every row, both lists, every question and source', async () => {
    for (const c of COMPARISON_LIST) {
      const doc = await copyOf(`/comparisons/${c.slug}`)
      const rows = table(['', c.competitor, 'Backenly', 'In practice'], c.table.map((r) => [r.aspect, r.competitor, r.backenly, r.practical]))
      expect(doc).toContain(rows)
      for (const text of [c.intro, c.summary, ...c.chooseBackenlyWhen, ...c.chooseCompetitorWhen, ...c.faq.map((f) => f.q), ...c.facts.map((f) => f.source)]) {
        expect([c.slug, text, doc.includes(absolute(text))]).toEqual([c.slug, text, true])
      }
    }
  })

  it('features: the figure, every detail and question, never the essays the page dropped', async () => {
    for (const slug of FEATURE_SLUGS) {
      const f = FEATURES[slug]
      const doc = await copyOf(`/features/${slug}`)
      for (const text of [f.headline, ...f.details.map((d) => d.title), ...f.faq.map((q) => q.q)]) expect(doc).toContain(text)
      if (FEATURE_FIGURES[slug]) expect(doc).toContain(FEATURE_FIGURES[slug].body)
      expect(doc).not.toContain(f.what)
      expect(doc).not.toContain(f.inPractice)
    }
  })

  it('agents: every command and question', async () => {
    const claude = await copyOf('/agents/claude-code')
    for (const install of CLAUDE_CODE.installs) expect(claude).toContain(install.code)
    for (const q of CLAUDE_CODE.faq) expect(claude).toContain(q.q)
    expect(claude).toContain(CLAUDE_CODE.headings.access)
    const cursor = await copyOf('/agents/cursor')
    for (const config of CURSOR.configs) expect(cursor).toContain(config.code)
    expect(cursor).toContain(CURSOR.rules.code)
    expect(cursor).toContain(CURSOR.headings.placement)
  })

  it('pricing: every plan line, every limit and every question, at the published price', async () => {
    const doc = await copyOf('/pricing')
    const published = usagePricingPublished()
    expect(doc).toContain(`### Pro: ${PRO_MONTHLY}/month`)
    for (const plan of plansFor(published)) for (const item of plan.items) expect(doc).toContain(plain(item.text))
    for (const group of comparisonGroups(published)) for (const row of group.rows) expect(doc).toContain(plain(row.label))
    for (const q of pricingFaq(published)) expect(doc).toContain(plain(q.q))
  })

  it('mcp: every client block, every tool, and the limits', async () => {
    const doc = await copyOf('/mcp')
    for (const install of INSTALLS) expect(doc).toContain(install.code)
    for (const group of TOOL_GROUPS) for (const tool of group.tools) expect(doc).toContain(`\`${tool}\``)
    for (const item of MCP_PAGE.boundaries.items) expect(doc).toContain(item.title)
  })

  it('alternatives: every question, limit and cost', async () => {
    const doc = await copyOf('/alternatives')
    for (const c of CRITERIA) expect(doc).toContain(c.question)
    for (const item of [...NOT_FOR, ...DO_NOT_SWITCH]) expect(doc).toContain(item.title)
    for (const cost of SWITCHING_COSTS) expect(doc).toContain(cost.item)
  })

  it('changelog: every change, newest first', async () => {
    const doc = await copyOf('/changelog')
    const titles = CHANGELOG.flatMap((m) => m.entries.map((e) => e.title))
    for (const t of titles) expect(doc).toContain(t)
    expect(doc.indexOf(titles[0])).toBeLessThan(doc.indexOf(titles[titles.length - 1]))
  })

  it('the rollback guide: every table row, step, fact and limit, with its sources', async () => {
    const doc = await copyOf(rollbackGuide.GUIDE_PATH)
    const g = rollbackGuide
    expect(doc).toContain(table(g.KINDS.columns, g.KINDS.rows))
    for (const text of [
      g.SUMMARY,
      g.FIRST_INTRO,
      ...g.SCHEMA_GENERAL,
      ...g.SCHEMA_NOTES,
      g.DATA_GENERAL,
      ...g.DATA_METHODS.map((m) => m.body),
      g.DATA_BACKENLY,
      ...g.SNAPSHOT_FACTS,
      g.SELECTIVE_INTRO,
      ...g.BEFORE.map((b) => b.body),
      ...g.LIMITS,
    ]) {
      expect([text.slice(0, 40), doc.includes(absolute(text))]).toEqual([text.slice(0, 40), true])
    }
    for (const s of [...g.SCHEMA_STEPS, ...g.SELECTIVE_STEPS]) expect(doc).toContain(absolute(s.body))
    for (const url of Object.values(g.SOURCES)) expect(doc).toContain(url)
  })

  it('the best-backend guide: every backend’s row for every question, with its sources, and every alternative', async () => {
    const doc = await copyOf(bestBackendGuide.GUIDE_PATH)
    const g = bestBackendGuide
    for (const c of g.CRITERIA) expect(doc).toContain(`### ${c.title}`)
    for (const option of g.OPTIONS) {
      for (const c of g.CRITERIA) {
        const claims = g.COMPARISON[option.id][c.id]
        const row = claims.map((x) => x.text).join(' ')
        expect([option.id, c.id, doc.includes(row)]).toEqual([option.id, c.id, true])
        for (const claim of claims) expect([option.id, c.id, doc.includes(claim.source)]).toEqual([option.id, c.id, true])
      }
    }
    const words = [
      g.SUMMARY,
      ...Object.values(g.INTROS),
      g.PRODUCTION_ADVICE_LEAD,
      g.CLIENT_PROMPT_AFTER,
      g.PRICES_NOTE,
      ...g.ALTERNATIVES.map((a) => a.when),
      // The first paragraph carries the date the vendor pages were read.
      ...g.method('').slice(1),
    ]
    for (const text of words) expect([text.slice(0, 40), doc.includes(absolute(text))]).toEqual([text.slice(0, 40), true])
    for (const claim of g.ALTERNATIVES.flatMap((a) => a.claims)) expect(doc).toContain(claim.text.replace(/\.$/, ''))
  })

  it('the safe-changes guide: every table, step and limit, the production record, and its sources', async () => {
    const doc = await copyOf(safeChangesGuide.GUIDE_PATH)
    const g = safeChangesGuide
    expect(doc).toContain(table(['Risk', 'For example', 'What is kept'], g.CHECKPOINTS.map((c) => [c.risk, c.example, c.protection])))
    for (const r of g.RECOVERY_SAFETY) expect(doc).toContain(`\`${r.safety}\``)
    for (const r of g.LADDER_RUN) expect(doc).toContain(r.outcome)
    for (const r of g.READER_HASHES) expect(doc).toContain(r.hash)
    for (const s of g.CHANGE_STEPS) expect(doc).toContain(absolute(s.body))
    const words = [
      g.SUMMARY,
      g.WHO_INTRO,
      g.PATH_INTRO,
      g.CHECKPOINTS_INTRO,
      ...Object.values(g.SAFE_TO_REVERSE),
      g.CASE.intro,
      g.CASE.hashesIntro,
      ...g.CASE.proved,
      ...g.CASE.today,
      ...g.IMPACT_CASES,
      ...g.NOT_AUTOMATED,
    ]
    for (const text of words) expect([text.slice(0, 40), doc.includes(absolute(text))]).toEqual([text.slice(0, 40), true])
    for (const url of Object.values(g.SOURCES)) expect(doc).toContain(url)
  })

  it('home: the overview agents get from llms.txt, every copy, and the questions', async () => {
    const doc = await copyOf('/')
    const llms = fs.readFileSync(path.join(process.cwd(), 'public', 'llms.txt'), 'utf8')
    expect(doc).toContain(llms.split('\n').find((l) => l.startsWith('> '))!)
    expect(doc).toContain('prefer this page')
    for (const p of COPY_PATHS.filter((x) => x !== '/')) expect(doc).toContain(`${SITE_URL}${markdownPathFor(p)}`)
    for (const q of HOME_FAQ) expect(doc).toContain(plain(q.q))
    // The index is not the overview.
    expect(doc).not.toContain('The rest of this file is the index')
  })
})

describe('the copies agree with the site around them', () => {
  it('state the pages’ own titles and descriptions for the single pages', async () => {
    for (const [p, meta] of Object.entries(PAGE_METAS)) {
      const page = await metadataFor(p)
      expect([p, meta.title, meta.description]).toEqual([p, renderedTitle(page), page.description])
    }
  })

  it('say rollback, and never promise that any change can be rolled back', () => {
    // The founders' rule for descriptions search engines and answer engines quote.
    const descriptions = [
      ...Object.values(PAGE_METAS).map((m) => m.description),
      softwareNode.description,
      ...softwareNode.featureList,
    ]
    for (const d of descriptions) expect([d, /\bundo\b|can (undo|roll back) any|for any change/i.test(d)]).toEqual([d, false])
  })

  it('price Pro as the product structured data does', () => {
    const pro = softwareNode.offers.find((o) => o.name === 'Pro')!
    expect(`$${pro.price}`).toBe(PRO_MONTHLY)
  })

  it('send Enterprise questions to the support address the site uses', () => {
    expect(SUPPORT_EMAIL).toBe(ROUTES.supportEmail)
  })
})

// ── Serving ───────────────────────────────────────────────────────────────────

describe('the copy route', () => {
  const get = (p: string, headers: Record<string, string> = {}) =>
    markdownRoute(new Request(`https://backenly.com/page-markdown${p}`, { headers }), {
      params: Promise.resolve({ path: p === '' ? undefined : p.slice(1).split('/') }),
    })

  it('serves a copy as Markdown, naming the page as canonical', async () => {
    const res = await get('/pricing')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(res.headers.get('link')).toBe('<https://backenly.com/pricing>; rel="canonical"')
    expect(res.headers.get('vary')).toBeNull()
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
  })

  it('serves the home page copy at the bare route', async () => {
    const res = await get('')
    expect(res.status).toBe(200)
    expect(res.headers.get('link')).toBe('<https://backenly.com>; rel="canonical"')
  })

  it('keeps a negotiated answer out of shared caches, varying on Accept', async () => {
    const res = await get('/docs/database', { [NEGOTIATED_HEADER]: '1' })
    expect(res.headers.get('vary')).toBe('Accept')
    expect(res.headers.get('cache-control')).toBe('private, no-cache')
  })

  it('answers 404 for a page with no copy', async () => {
    expect((await get('/docs/not-a-section')).status).toBe(404)
    expect((await get('/privacy')).status).toBe(404)
  })

  it('serves nothing on a self-hosted install, which has no marketing pages', async () => {
    cloud = false
    expect((await get('/pricing')).status).toBe(404)
  })
})

describe('middleware, for copies', () => {
  const ORIGINAL_APP_URL = process.env.NEXT_PUBLIC_APP_URL
  beforeAll(() => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://backenly.com'
  })
  afterAll(() => {
    process.env.NEXT_PUBLIC_APP_URL = ORIGINAL_APP_URL
  })

  const request = (url: string, accept?: string, method = 'GET') =>
    middleware(new NextRequest(url, { method, headers: { host: 'backenly.com', ...(accept ? { accept } : {}) } }))

  const BROWSER = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

  it('rewrites <page>.md to the copy', async () => {
    const res = await request('https://backenly.com/pricing.md')
    expect(res?.headers.get('x-middleware-rewrite')).toBe('https://backenly.com/page-markdown/pricing')
    expect(res?.headers.get(`x-middleware-request-${NEGOTIATED_HEADER}`)).toBeNull()
  })

  it('rewrites /index.md to the home page copy', async () => {
    const res = await request('https://backenly.com/index.md')
    expect(res?.headers.get('x-middleware-rewrite')).toBe('https://backenly.com/page-markdown')
  })

  it('answers Accept: text/markdown at the page URL with the copy, marked as negotiated', async () => {
    const res = await request('https://backenly.com/docs/database', 'text/markdown, text/html;q=0.8')
    expect(res?.headers.get('x-middleware-rewrite')).toBe('https://backenly.com/page-markdown/docs/database')
    expect(res?.headers.get(`x-middleware-request-${NEGOTIATED_HEADER}`)).toBe('1')
  })

  it('gives a browser the page, with the copy named in a Link header', async () => {
    const res = await request('https://backenly.com/docs/database', BROWSER)
    expect(res?.headers.get('x-middleware-rewrite')).toBeNull()
    expect(res?.headers.get('link')).toBe('</docs/database.md>; rel="alternate"; type="text/markdown"')
  })

  it('leaves the agent docs and the skill to the static files', async () => {
    for (const url of ['https://backenly.com/docs/agents/database.md', 'https://backenly.com/skill.md', 'https://backenly.com/llms.txt']) {
      const res = await request(url)
      expect([url, res?.headers.get('x-middleware-rewrite') ?? null]).toEqual([url, null])
    }
  })

  it('does not rewrite a write', async () => {
    const res = await request('https://backenly.com/pricing.md', undefined, 'POST')
    expect(res?.headers.get('x-middleware-rewrite') ?? '').not.toContain('/page-markdown')
  })

  it('does nothing for copies on a self-hosted install', async () => {
    cloud = false
    const res = await request('https://backenly.com/docs/database', 'text/markdown')
    expect(res?.headers.get('x-middleware-rewrite') ?? '').not.toContain('/page-markdown')
  })
})

describe('/llms-full.txt', () => {
  it('is llms.txt, then every agent topic, then the console docs', async () => {
    const res = await llmsFull()
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    const text = await res.text()
    const llms = fs.readFileSync(path.join(process.cwd(), 'public', 'llms.txt'), 'utf8').trim()
    expect(text).toContain(llms)
    const topics = fs.readdirSync(path.join(process.cwd(), 'public', 'docs', 'agents'))
    for (const file of topics) {
      const first = fs.readFileSync(path.join(process.cwd(), 'public', 'docs', 'agents', file), 'utf8').split('\n')[0]
      expect([file, text.includes(first)]).toEqual([file, true])
    }
    for (const d of DOC_SECTIONS) expect([d.slug, text.includes(`# ${d.title}\n`)]).toEqual([d.slug, true])
  })

  it('names the files llms.txt points agents at', () => {
    const llms = fs.readFileSync(path.join(process.cwd(), 'public', 'llms.txt'), 'utf8')
    expect(llms).toContain('https://backenly.com/llms-full.txt')
    expect(llms).toContain('https://backenly.com/index.md')
  })
})
