import type { Metadata } from 'next'
import { hasMarkdownTwin, markdownPathFor } from './markdown/paths'
import { hasOgCard } from './og/paths'

/**
 * Page metadata for the marketing site, built in one place.
 *
 * Next merges metadata shallowly: a page that sets `openGraph` replaces the
 * layout's whole `openGraph`, image included. Every subpage set its own, so
 * every link shared from one previewed without a card, and only the home page
 * had an image. A page also inherited the layout's canonical when it set none,
 * which pointed sign-in screens and shared reports at the home page. Building
 * each page's metadata here gives every page the same complete set: its own
 * canonical, the share card, and Open Graph and X tags that agree with the
 * <title>.
 */

/** The marketing site's one public origin: canonical URLs, the sitemap and structured data. */
export const SITE_URL = 'https://backenly.com'

export const SITE_NAME = 'Backenly'

// No twitter:site / twitter:creator: x.com/Backenly no longer exists (checked
// 2026-11-30), and a handle there names an account the card cannot link to.
// The summary_large_image card renders without them.

/** The share card (public/og.png, 1200×630). Bump `v` when the image changes, so previews refetch it. */
export const OG_IMAGE = {
  url: '/og.png?v=agent-era',
  width: 1200,
  height: 630,
  alt: 'Backenly: your coding agent builds it; Backenly keeps it running.',
} as const

/** `/pricing` → `https://backenly.com/pricing`. The home page is the bare origin, as in the sitemap. */
export function absoluteUrl(path: string): string {
  return path === '/' ? SITE_URL : `${SITE_URL}${path}`
}

export type PageSeo = {
  /**
   * The page's title. The root layout's template appends " | Backenly", so
   * leave the brand out, unless `brandInTitle` says the title already leads
   * with it ("Backenly vs Supabase: …"), in which case it is used as is.
   */
  title: string
  /** What the page answers, in the searcher's words. About 150-160 characters usually shows whole; clarity matters more than the count. */
  description: string
  /** The page's path, e.g. `/pricing`. Becomes the canonical and og:url. */
  path: string
  brandInTitle?: boolean
  /** Shorter copy for link previews, where the description is shown under the card. */
  social?: { title?: string; description?: string }
  type?: 'website' | 'article'
  /** ISO date of the last real edit, for `article` pages. */
  modifiedTime?: string
}

export function pageMetadata(page: PageSeo): Metadata {
  const url = absoluteUrl(page.path)
  const fullTitle = page.brandInTitle ? page.title : `${page.title} | ${SITE_NAME}`
  const socialTitle = page.social?.title ?? fullTitle
  const socialDescription = page.social?.description ?? page.description
  // A page with a card of its own (lib/seo/og/paths.ts) gets it from the
  // opengraph-image route in its segment. Naming the site card here as well
  // would put it in twitter:image, which X reads before og:image.
  const ownCard = hasOgCard(page.path)

  const shared = {
    url,
    siteName: SITE_NAME,
    locale: 'en_US',
    title: socialTitle,
    description: socialDescription,
    ...(ownCard ? {} : { images: [OG_IMAGE] }),
  }

  return {
    title: page.brandInTitle ? { absolute: page.title } : page.title,
    description: page.description,
    // The page's Markdown copy, for agents (lib/seo/markdown/paths.ts).
    alternates: hasMarkdownTwin(page.path)
      ? { canonical: url, types: { 'text/markdown': absoluteUrl(markdownPathFor(page.path)) } }
      : { canonical: url },
    openGraph:
      page.type === 'article'
        ? { ...shared, type: 'article', ...(page.modifiedTime ? { modifiedTime: page.modifiedTime } : {}) }
        : { ...shared, type: 'website' },
    twitter: {
      card: 'summary_large_image',
      title: socialTitle,
      description: socialDescription,
      ...(ownCard ? {} : { images: [OG_IMAGE.url] }),
    },
  }
}
