/**
 * Signed CDN delivery for stored files.
 *
 * With STORAGE_CDN_URL alone the CDN is PUBLIC: an operator's CDN serves
 * public objects at `${STORAGE_CDN_URL}/${path}` with no signature (the
 * existing self-host shape, lib/services/s3Storage.ts publicCdnBase).
 *
 * With STORAGE_CDN_KEY_PAIR_ID and STORAGE_CDN_PRIVATE_KEY as well, the CDN is
 * SIGNED (Backenly Cloud's CloudFront): it serves nothing without a signature,
 * so every file, public or private, is handed out as a short-lived CloudFront
 * signed URL minted after Backenly's own checks (access policy, pause, usage
 * restriction). Bytes then leave from the edge, not through the app, and are
 * metered from the CDN's standard logs (lib/usage/log-ingest.ts, source
 * `cloudfront`).
 *
 * The signature is CloudFront's canned policy: RSA-SHA1 over
 *   {"Statement":[{"Resource":"<url>","Condition":{"DateLessThan":{"AWS:EpochTime":<t>}}}]}
 * with the URL-safe base64 CloudFront defines (+ -> -, = -> _, / -> ~).
 * Implemented here with node:crypto rather than a dependency: it is the whole
 * algorithm.
 */
import { createSign } from 'crypto'
import { MIN_LINK_SECONDS } from '@/lib/storage/link-lifetime'

export interface SignedCdnConfig {
  baseUrl: string
  keyPairId: string
  privateKey: string
}

/** The signed-CDN configuration, or null when files are not served through one. */
export function signedCdnConfig(env: NodeJS.ProcessEnv = process.env): SignedCdnConfig | null {
  const base = (env.STORAGE_CDN_URL ?? '').trim()
  const keyPairId = (env.STORAGE_CDN_KEY_PAIR_ID ?? '').trim()
  // Secrets Manager and .env files both flatten newlines; accept either form.
  const privateKey = (env.STORAGE_CDN_PRIVATE_KEY ?? '').trim().replace(/\\n/g, '\n')
  if (!base || !keyPairId || !privateKey) return null
  try {
    const url = new URL(base)
    if (url.protocol !== 'https:') return null
  } catch {
    return null
  }
  return { baseUrl: base.replace(/\/$/, ''), keyPairId, privateKey }
}

/** Encode an object key for a URL path, segment by segment. */
function encodeKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/')
}

function cloudfrontBase64(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/=/g, '_').replace(/\//g, '~')
}

/** The canned policy CloudFront verifies, byte for byte. */
export function cannedPolicy(resource: string, expiresEpoch: number): string {
  return JSON.stringify({
    Statement: [{ Resource: resource, Condition: { DateLessThan: { 'AWS:EpochTime': expiresEpoch } } }],
  })
}

/**
 * How long a CDN link signed for `ttlSeconds` lasts: from the shortest link
 * any route hands out (MIN_LINK_SECONDS, 10 seconds) to a day. The floor was
 * a minute, so a link asked for 10 seconds lasted 60 while the answer said 10
 * (production audit, 2026-12-05, S13). CloudFront's canned policy holds the
 * link to the second it names, whatever that is.
 */
export function cdnLinkSeconds(ttlSeconds: number): number {
  return Math.min(Math.max(Math.floor(ttlSeconds), MIN_LINK_SECONDS), 86_400)
}

/** A CloudFront signed URL for one object, and when it stops working. */
export function signCdnLink(
  key: string,
  ttlSeconds: number,
  config: SignedCdnConfig,
  now: Date = new Date(),
): { url: string; expiresAt: Date } {
  const expires = Math.floor(now.getTime() / 1000) + cdnLinkSeconds(ttlSeconds)
  return { url: signCdnUrlUntil(key, expires, config), expiresAt: new Date(expires * 1000) }
}

/** A CloudFront signed URL for one object, valid for `ttlSeconds` (cdnLinkSeconds). */
export function signCdnUrl(
  key: string,
  ttlSeconds: number,
  config: SignedCdnConfig,
  now: Date = new Date(),
): string {
  return signCdnLink(key, ttlSeconds, config, now).url
}

/** A CloudFront signed URL for one object, valid until `expires` (epoch seconds). */
function signCdnUrlUntil(key: string, expires: number, config: SignedCdnConfig): string {
  const resource = `${config.baseUrl}/${encodeKey(key)}`
  const signer = createSign('RSA-SHA1')
  signer.update(cannedPolicy(resource, expires))
  const signature = cloudfrontBase64(signer.sign(config.privateKey))
  return `${resource}?Expires=${expires}&Signature=${signature}&Key-Pair-Id=${encodeURIComponent(config.keyPairId)}`
}

/** How long a download redirect's signed URL lives: long enough to start, short enough to revoke. */
export const DOWNLOAD_URL_TTL_SECONDS = 15 * 60

/**
 * The signed URL for a PUBLIC file, the same for every request in one window
 * of `windowSeconds`, and how long a browser may keep the redirect to it.
 *
 * A fresh signature on every request made every view of a public image a new
 * URL: the browser could reuse neither the redirect nor the bytes, so each
 * page load went back through the app and out to the edge again. Signed
 * with an expiry fixed to the window, the URL repeats until the window ends
 * (the canned-policy signature is deterministic), and the redirect can be
 * kept for exactly the rest of the window. The URL stays valid one window
 * past that, so a redirect kept to the end never points at an expired URL.
 *
 * Private files keep a fresh, short URL and an uncached redirect: who may
 * read them is decided on every request.
 */
export function windowedPublicCdnUrl(
  key: string,
  config: SignedCdnConfig,
  now: Date = new Date(),
  windowSeconds: number = DOWNLOAD_URL_TTL_SECONDS,
): { url: string; maxAge: number } {
  const nowSeconds = Math.floor(now.getTime() / 1000)
  const windowEnd = (Math.floor(nowSeconds / windowSeconds) + 1) * windowSeconds
  return {
    url: signCdnUrlUntil(key, windowEnd + windowSeconds, config),
    maxAge: windowEnd - nowSeconds,
  }
}
