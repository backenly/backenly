/**
 * The share cards: what a link to a guide, comparison, agent page, feature or
 * docs section shows when it is posted.
 *
 *   which pages        lib/seo/og/paths.ts    (pageMetadata leaves the site card out there)
 *   what each says     lib/seo/og/cards.ts    (the page's own title and line)
 *   how it is drawn    lib/seo/og/card.tsx
 *   where it is served the opengraph-image route in each page's segment
 *
 * A page that should have a card but has no route would preview with no image
 * at all, since its metadata no longer names the site card. That is what the
 * first test stops.
 */

import fs from 'fs'
import path from 'path'
import sitemap from '@/app/sitemap'
import { SITE_URL } from '@/lib/seo/metadata'
import { hasOgCard, OG_CARD_PREFIXES } from '@/lib/seo/og/paths'
import { ogCardFor } from '@/lib/seo/og/cards'
import { clip, titleSize, typeset } from '@/lib/seo/og/card'
import { COMPARISONS } from '@/app/comparisons/data'
import { AGENTS, AGENT_SLUGS } from '@/app/agents/data'

const root = process.cwd()
const paths = sitemap().map((entry) => entry.url.replace(SITE_URL, '') || '/')
const carded = paths.filter(hasOgCard)

/** The opengraph-image route that serves `pagePath`: its own segment's, or its dynamic section's. */
function routeFor(pagePath: string): string | null {
  const own = path.join(root, 'app', pagePath, 'opengraph-image.tsx')
  if (fs.existsSync(own)) return own
  const [, section] = pagePath.split('/')
  const dynamic = path.join(root, 'app', section, '[slug]', 'opengraph-image.tsx')
  return fs.existsSync(dynamic) ? dynamic : null
}

/** Every opengraph-image route under app/. */
function allRoutes(dir = path.join(root, 'app')): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return allRoutes(full)
    return entry.name.startsWith('opengraph-image.') ? [full] : []
  })
}

describe('which pages have a card of their own', () => {
  it('covers the guides, comparisons, agent pages, features and docs in the sitemap', () => {
    expect(carded.length).toBeGreaterThan(20)
    for (const prefix of OG_CARD_PREFIXES) expect([prefix, carded.some((p) => p.startsWith(prefix))]).toEqual([prefix, true])
    expect(hasOgCard('/')).toBe(false)
    expect(hasOgCard('/pricing')).toBe(false)
    expect(hasOgCard('/comparisons')).toBe(false)
    expect(hasOgCard('/comparisons/')).toBe(false)
  })

  it.each(carded)('%s has a route that serves its card', (pagePath) => {
    expect([pagePath, routeFor(pagePath) !== null]).toEqual([pagePath, true])
  })

  it('has no route outside those sections', () => {
    for (const file of allRoutes()) {
      const segment = '/' + path.relative(path.join(root, 'app'), path.dirname(file)).split(path.sep).join('/') + '/'
      expect([segment, OG_CARD_PREFIXES.some((prefix) => segment.startsWith(prefix))]).toEqual([segment, true])
    }
  })

  it('prerenders every card in a dynamic section, so none is drawn at request time', () => {
    for (const file of allRoutes().filter((f) => f.includes('[slug]'))) {
      expect([file, fs.readFileSync(file, 'utf8').includes('export function generateStaticParams()')]).toEqual([file, true])
    }
  })
})

describe('what each card says', () => {
  it.each(carded)('%s shows its page’s own title, whole', (pagePath) => {
    const card = ogCardFor(pagePath)!
    expect(['Guide', 'Comparison', 'Agent setup', 'Feature', 'Docs']).toContain(card.kicker)
    expect(card.title.trim().length).toBeGreaterThan(0)
    // The card clips a title past 96 characters; none should need it.
    expect([pagePath, clip(card.title, 96)]).toEqual([pagePath, card.title])
    expect(card.line?.trim().length).toBeGreaterThan(0)
  })

  it('takes a comparison’s and an agent page’s words from the page itself', () => {
    expect(ogCardFor('/comparisons/backenly-vs-supabase')).toEqual({
      kicker: 'Comparison',
      title: COMPARISONS['backenly-vs-supabase'].headline,
      line: COMPARISONS['backenly-vs-supabase'].positioning,
    })
    for (const slug of AGENT_SLUGS) expect(ogCardFor(`/agents/${slug}`)!.title).toBe(AGENTS[slug].title)
  })

  it('has no card for a page that does not exist', () => {
    expect(ogCardFor('/comparisons/backenly-vs-nothing')).toBeNull()
    expect(ogCardFor('/agents/nobody')).toBeNull()
    expect(ogCardFor('/docs/nothing')).toBeNull()
  })
})

describe('how the card fits its text', () => {
  it('clips a long line at a word, without a dangling comma', () => {
    expect(clip('short', 150)).toBe('short')
    expect(clip('one two, three four', 12)).toBe('one two…')
  })

  it('ends a long line after a whole sentence when one fits', () => {
    const line = 'Every change to your backend is one entry in History. Restore the state before one change.'
    expect(clip(line, 60)).toBe('Every change to your backend is one entry in History.')
  })

  it('sets word spaces the renderer measures as it draws, with a break after each', () => {
    // Ordinary spaces leave a double-width gap after some words in the renderer (lib/seo/og/card.tsx).
    expect(typeset('Backenly vs. Neon')).toBe('Backenly ​vs. ​Neon')
  })

  it('sets shorter titles larger', () => {
    expect(titleSize('Backenly vs. Neon')).toBeGreaterThan(titleSize('How to roll back what an AI agent changed in your database'))
  })
})
