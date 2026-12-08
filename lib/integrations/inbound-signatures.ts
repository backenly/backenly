/**
 * How each provider signs the webhooks it sends, checked the provider's way.
 *
 * The receiver (app/api/v1/[projectId]/webhooks/[integration]/route.ts) took a
 * hex HMAC-SHA256 of the body for every provider but Stripe, and parsed every
 * body as JSON. Neither Resend nor Twilio signs that way, and Twilio sends a
 * form, so neither could ever be received (production audit 2026-12-05, S4).
 *
 * Resend signs with Svix (https://docs.svix.com/receiving/verifying-payloads/how-manual;
 * the reference code is the `standardwebhooks` library that Svix's own wraps):
 *   headers  svix-id, svix-timestamp, svix-signature (webhook-* on some accounts)
 *   signed   `${id}.${timestamp}.${rawBody}`
 *   key      the base64 after `whsec_` in the endpoint's signing secret, decoded
 *   value    base64 HMAC-SHA256, listed as `v1,<signature>`, several separated
 *            by spaces (one per active secret while a secret is rotated)
 *   window   the timestamp within 5 minutes of now, either way
 *
 * Twilio signs with X-Twilio-Signature (https://www.twilio.com/docs/usage/security;
 * the reference code is twilio-node's src/webhooks/webhooks.ts):
 *   signed   the full URL Twilio called, query included, then each POST
 *            parameter's name and value with no separator, sorted by name
 *            (a repeated name: its values, de-duplicated, sorted)
 *   key      the account's auth token
 *   value    base64 HMAC-SHA1
 *   JSON     a JSON body is signed with no parameters; the URL carries
 *            bodySHA256, the hex SHA-256 of the raw body
 *   port     the URL is tried with and without its default port, as Twilio
 *            may sign either
 * Twilio's signature has no timestamp, so there is no replay window to check:
 * a function should treat MessageSid (CallSid for calls) as the request's
 * identity and ignore one it has handled.
 *
 * Every comparison here is constant-time.
 */

import crypto from 'crypto'

/** The Svix and Standard Webhooks tolerance, either way. */
export const SVIX_TOLERANCE_SECONDS = 5 * 60

/** Equal strings, compared in constant time for equal lengths. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && crypto.timingSafeEqual(left, right)
}

/** The bytes of a Svix signing secret, or null when it is not one. */
export function svixSecretKey(secret: string): Buffer | null {
  const body = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return null
  const key = Buffer.from(body, 'base64')
  return key.length > 0 ? key : null
}

/** The `v1,<base64>` signature Svix sends for this message. */
export function svixSignature(id: string, timestamp: string, rawBody: string, secret: string): string | null {
  const key = svixSecretKey(secret)
  if (!key) return null
  return 'v1,' + crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`, 'utf8').digest('base64')
}

export interface SvixHeaders {
  id: string | null
  timestamp: string | null
  signature: string | null
}

/** A Svix-signed request, checked: its headers, its timestamp's window, then one of its signatures. */
export function verifySvix(
  rawBody: string,
  headers: SvixHeaders,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): { valid: true } | { valid: false; reason: string } {
  const { id, timestamp, signature } = headers
  if (!id || !timestamp || !signature) {
    return { valid: false, reason: 'Missing svix-id, svix-timestamp or svix-signature header' }
  }
  if (!/^\d+$/.test(timestamp)) return { valid: false, reason: 'svix-timestamp is not a number of seconds' }
  const age = nowSeconds - Number(timestamp)
  if (age > SVIX_TOLERANCE_SECONDS) {
    return { valid: false, reason: `The message is ${age}s old; Svix messages are accepted for ${SVIX_TOLERANCE_SECONDS}s` }
  }
  if (-age > SVIX_TOLERANCE_SECONDS) {
    return { valid: false, reason: `The message is dated ${-age}s in the future; at most ${SVIX_TOLERANCE_SECONDS}s is accepted` }
  }
  const expected = svixSignature(id, timestamp, rawBody, secret)
  if (!expected) return { valid: false, reason: 'The stored signing secret is not a whsec_ secret' }
  const matched = signature
    .split(' ')
    .filter(Boolean)
    .some((candidate) => candidate.startsWith('v1,') && safeEqual(candidate, expected))
  return matched ? { valid: true } : { valid: false, reason: 'No signature matches' }
}

export type TwilioParams = Record<string, string | string[]>

/** A form body as Twilio's parameters: a repeated name keeps every value. */
export function twilioFormParams(rawBody: string): TwilioParams {
  const params: TwilioParams = {}
  for (const [name, value] of new URLSearchParams(rawBody)) {
    const held = params[name]
    if (held === undefined) params[name] = value
    else params[name] = Array.isArray(held) ? [...held, value] : [held, value]
  }
  return params
}

/** The X-Twilio-Signature Twilio computes for this URL and these parameters. */
export function twilioSignature(url: string, params: TwilioParams, authToken: string): string {
  let data = url
  for (const name of Object.keys(params).sort()) {
    const value = params[name]
    if (Array.isArray(value)) {
      for (const each of [...new Set(value)].sort()) data += name + each
    } else {
      data += name + value
    }
  }
  return crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64')
}

/** The URL as given, without its default port, and with it: Twilio may have signed any of them. */
export function twilioUrlVariants(url: string): string[] {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return [url]
  }
  const defaultPort = parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : null
  const variants = new Set<string>([url])
  if (defaultPort) {
    const authority = `${parsed.username ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@` : ''}${parsed.hostname}`
    const rest = `${parsed.pathname}${parsed.search}`
    if (!parsed.port || parsed.port === defaultPort) {
      variants.add(`${parsed.protocol}//${authority}${rest}`)
      variants.add(`${parsed.protocol}//${authority}:${defaultPort}${rest}`)
    }
  }
  return [...variants]
}

/**
 * A Twilio request, checked against each URL it may have been signed for. A
 * JSON body is bound by the bodySHA256 in the URL and signed with no
 * parameters; a form body by its parameters.
 */
export function verifyTwilio(input: {
  signature: string
  urls: string[]
  rawBody: string
  authToken: string
}): { valid: true; json: boolean } | { valid: false; reason: string } {
  const { signature, urls, rawBody, authToken } = input
  for (const url of urls) {
    let bodyHash: string | null = null
    try {
      bodyHash = new URL(url).searchParams.get('bodySHA256')
    } catch {
      continue
    }
    const params = bodyHash === null ? twilioFormParams(rawBody) : {}
    const signed = twilioUrlVariants(url).some((variant) => safeEqual(twilioSignature(variant, params, authToken), signature))
    if (!signed) continue
    if (bodyHash === null) return { valid: true, json: false }
    const actual = crypto.createHash('sha256').update(rawBody, 'utf8').digest('hex')
    return safeEqual(actual, bodyHash.toLowerCase())
      ? { valid: true, json: true }
      : { valid: false, reason: 'The body does not match the bodySHA256 Twilio signed' }
  }
  return { valid: false, reason: 'X-Twilio-Signature does not match this URL and these parameters' }
}
