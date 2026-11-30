import { SITE_URL } from './metadata'

/**
 * IndexNow (https://www.indexnow.org): telling search engines a page changed,
 * instead of waiting for their next crawl.
 *
 * Bing, Yandex, Naver, Seznam and Yep share submissions through one endpoint.
 * Bing's index is what ChatGPT search, Copilot and DuckDuckGo answer from, so
 * a page Backenly changes reaches those answers in minutes rather than weeks.
 *
 * The key is public by design. A search engine checks a submission by
 * fetching https://backenly.com/<key>.txt and comparing; it only proves the
 * submitter controls backenly.com, and a submission can name only backenly.com
 * URLs. It is not a credential, which is why it lives in source.
 *
 * Submit after a release reaches production: scripts/seo/indexnow-submit.ts.
 */

export const INDEXNOW_KEY = '25154528e4fd189688c006519798f91c'

/**
 * Where the key is served: app/<key>.txt/route.ts, a folder named after the
 * key as app/robots.txt is named after its file. tests/unit/indexnow.spec.ts
 * holds the folder and this constant together.
 */
export const INDEXNOW_KEY_PATH = `/${INDEXNOW_KEY}.txt`

export const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow'

/** The protocol's limit on URLs in one submission. */
export const INDEXNOW_MAX_URLS = 10_000

export type IndexNowPayload = { host: string; key: string; keyLocation: string; urlList: string[] }

/**
 * The body of one submission: only https://backenly.com URLs, each once, at
 * most the protocol's limit. Anything else would be rejected as a whole.
 */
export function indexNowPayload(urls: readonly string[]): IndexNowPayload {
  const host = new URL(SITE_URL).host
  const own = [...new Set(urls)].filter((u) => {
    try {
      const parsed = new URL(u)
      return parsed.protocol === 'https:' && parsed.host === host
    } catch {
      return false
    }
  })
  if (own.length === 0) throw new Error('IndexNow: no backenly.com URLs to submit')
  if (own.length > INDEXNOW_MAX_URLS) throw new Error(`IndexNow: ${own.length} URLs is more than one submission takes`)
  return { host, key: INDEXNOW_KEY, keyLocation: `${SITE_URL}${INDEXNOW_KEY_PATH}`, urlList: own }
}
