/**
 * HOW LONG A PRIVATE FILE'S LINK LASTS
 * ====================================
 *
 * A caller may ask for a link's lifetime in seconds (`expiresIn`), as with
 * Supabase's createSignedUrl: from 10 seconds to 7 days. A shorter link than
 * the default hour is anyone's to ask for, since it only narrows access. A
 * longer one is for the project's server (a service-role or admin key) and for
 * the end user who uploaded the file.
 *
 * What a link really lasts also depends on who signs it, so the answer's
 * `expiresAt` comes from the code that signs it (getFileLink in
 * lib/services/storage.ts and lib/services/s3Storage.ts):
 *   - the local driver signs its own tokens and honours the whole range;
 *   - a signed CDN (Backenly Cloud's CloudFront) signs from 10 seconds to a
 *     day (lib/storage/cdn.ts, cdnLinkSeconds);
 *   - an S3 presigned link is held to a day (generatePresignedUrlExpiry), and
 *     ends sooner when the credentials that signed it expire first: a task
 *     role's credentials are temporary.
 */

export const MIN_LINK_SECONDS = 10
export const MAX_LINK_SECONDS = 604_800
export const DEFAULT_LINK_SECONDS = 3_600

export type LinkLifetime = { seconds: number | undefined } | { error: string }

/**
 * The lifetime to sign a link with: undefined for the default, the clamped
 * number otherwise, or why the value cannot be one. `mayExtend`: whether this
 * caller may ask for longer than the default.
 */
export function linkLifetime(raw: unknown, mayExtend: boolean): LinkLifetime {
  if (raw === undefined || raw === null || raw === '') return { seconds: undefined }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(n) || !Number.isInteger(n)) return { error: 'expiresIn must be a whole number of seconds.' }
  const clamped = Math.min(MAX_LINK_SECONDS, Math.max(MIN_LINK_SECONDS, n))
  return { seconds: mayExtend ? clamped : Math.min(clamped, DEFAULT_LINK_SECONDS) }
}
