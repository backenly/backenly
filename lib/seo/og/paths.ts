/**
 * Which pages have a share card of their own.
 *
 * A page under one of these prefixes gets its card from the `opengraph-image`
 * route in its segment (lib/seo/og/cards.ts says what the card shows). Every
 * other page shares the site card, public/og.png. `pageMetadata` reads this to
 * leave the site card out where a page has its own: Next ranks a segment's
 * `opengraph-image` above the metadata object, but X reads `twitter:image`
 * first, so naming the site card there would hide the page's own on X.
 *
 * tests/unit/share-cards.spec.ts holds this list, the routes and the cards
 * together: a page under a prefix with no route fails, and so does a route for
 * a page outside them.
 */

export const OG_CARD_PREFIXES = ['/guides/', '/comparisons/', '/agents/', '/features/', '/docs/'] as const

/** Whether `path` has a card of its own rather than the site card. */
export function hasOgCard(path: string): boolean {
  return OG_CARD_PREFIXES.some((prefix) => path.startsWith(prefix) && path.length > prefix.length)
}
