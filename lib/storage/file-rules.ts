/**
 * WHICH FILES A BUCKET TAKES
 * ==========================
 *
 * Every bucket has rules for the files it takes: the types (a list of MIME
 * types, and of extensions), and the largest file. A bucket made without
 * saying takes files up to 10 MB of the eight types the column defaults name
 * (.jpg .jpeg .png .gif .webp .pdf .txt .csv). Nothing let an agent see or
 * change them: `create_bucket` took no rule, `list_buckets` showed none, and
 * a 12 MB photo was refused with PLAN_LIMIT_EXCEEDED though no plan has a
 * per-file limit (production audit, 2026-12-05, S2).
 *
 * Rules are given as Supabase Storage gives them (`allowedMimeTypes`, which
 * takes `image/*`, and a file size limit): `allowedTypes`, MIME types, `type/*`
 * for a family and an empty list for any type, and `maxFileSizeMb`. Setting the
 * types replaces both of the bucket's lists: the MIME types decide, and the
 * extension list is emptied. What stays whatever the rules say: executables are
 * refused, and a file whose extension claims another type is refused
 * (lib/storage/upload-policy.ts).
 *
 * The checks themselves stay in lib/storage/upload-policy.ts, which knows only
 * exact types. assertBucketAccepts lets a `type/*` family through before them,
 * and leaves a bucket that names no family exactly as it was checked before.
 */
import { assertFileAllowed, type BucketUploadRules, type UploadRejectedError } from '@/lib/storage/upload-policy'

/** The largest file a rule may allow: the largest a single upload of any kind carries (a multipart or signed upload). */
export const MAX_RULE_FILE_BYTES = BigInt(parseInt(process.env.STORAGE_SIGNED_MAX_BYTES || String(2 * 1024 * 1024 * 1024), 10))
export const MAX_RULE_FILE_MB = Number(MAX_RULE_FILE_BYTES) / (1024 * 1024)
/** The most types one rule lists. */
export const MAX_ALLOWED_TYPES = 50

/** A MIME type (RFC 6838 restricted names), or a `type/*` family, lower-case. */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/([a-z0-9][a-z0-9!#$&^_.+-]{0,126}|\*)$/
/** An extension as the bucket's list holds it: ".png". */
const EXTENSION = /^\.[a-z0-9]{1,16}$/

/** The bucket columns a rule sets. Absent: unchanged. */
export interface FileRuleColumns {
  allowedMimeTypes?: string[]
  allowedExtensions?: string[]
  maxFileSizeBytes?: bigint
}

/** A bucket's rules as list_buckets and the console show them. */
export interface FileRulesView {
  /** MIME types, `type/*` families included; empty: any type. */
  allowedTypes: string[]
  /** Extensions a bucket still lists from before; empty: any. */
  allowedExtensions: string[]
  maxFileSizeBytes: number
  maxFileSizeMb: number
}

const mbOf = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 100) / 100

/**
 * The columns `allowedTypes` and `maxFileSizeMb` set, or what is wrong with
 * them. Either may be absent; `given` says whether any was there.
 */
export function fileRuleColumns(input: { allowedTypes?: unknown; maxFileSizeMb?: unknown }):
  | { ok: true; given: boolean; columns: FileRuleColumns }
  | { ok: false; error: string } {
  const columns: FileRuleColumns = {}
  let given = false
  if (input.allowedTypes !== undefined && input.allowedTypes !== null) {
    given = true
    if (!Array.isArray(input.allowedTypes) || !input.allowedTypes.every((t) => typeof t === 'string')) {
      return { ok: false, error: 'allowedTypes is a list of MIME types, such as ["image/*", "application/pdf"]; [] for any type.' }
    }
    if (input.allowedTypes.length > MAX_ALLOWED_TYPES) {
      return { ok: false, error: `allowedTypes lists at most ${MAX_ALLOWED_TYPES} types; use a family such as image/* for many.` }
    }
    const types = [...new Set(input.allowedTypes.map((t) => t.trim().toLowerCase()))]
    const wrong = types.filter((t) => t !== '*/*' && !MEDIA_TYPE.test(t))
    if (wrong.length > 0) {
      return { ok: false, error: `Not a MIME type: ${wrong.map((t) => JSON.stringify(t)).join(', ')}. Write each as type/subtype (image/png) or type/* (image/*).` }
    }
    // "*/*" anywhere means any type, which an empty list says.
    columns.allowedMimeTypes = types.includes('*/*') ? [] : types
    columns.allowedExtensions = []
  }
  if (input.maxFileSizeMb !== undefined && input.maxFileSizeMb !== null) {
    given = true
    const mb = typeof input.maxFileSizeMb === 'number' ? input.maxFileSizeMb : Number.NaN
    if (!Number.isFinite(mb) || mb <= 0 || mb > MAX_RULE_FILE_MB) {
      return { ok: false, error: `maxFileSizeMb is a number of megabytes above 0 and at most ${MAX_RULE_FILE_MB.toLocaleString('en-US')}.` }
    }
    columns.maxFileSizeBytes = BigInt(Math.max(1, Math.round(mb * 1024 * 1024)))
  }
  return { ok: true, given, columns }
}

/** Whether the raw columns a console request sends are what a rule may hold. */
export function columnsProblem(input: { allowedMimeTypes?: unknown; allowedExtensions?: unknown; maxFileSizeBytes?: unknown; blockExecutables?: unknown }): string | null {
  const list = (v: unknown, test: RegExp) => Array.isArray(v) && v.length <= MAX_ALLOWED_TYPES && v.every((t) => typeof t === 'string' && (t === '*/*' || test.test(t)))
  if (input.allowedMimeTypes !== undefined && !list(input.allowedMimeTypes, MEDIA_TYPE)) {
    return 'allowedMimeTypes is a list of lower-case MIME types, such as image/png or image/*.'
  }
  if (input.allowedExtensions !== undefined && !list(input.allowedExtensions, EXTENSION)) {
    return 'allowedExtensions is a list of lower-case extensions, such as .png.'
  }
  if (input.maxFileSizeBytes !== undefined) {
    const raw = input.maxFileSizeBytes
    const ok = (typeof raw === 'number' && Number.isInteger(raw)) || (typeof raw === 'string' && /^\d{1,13}$/.test(raw))
    if (!ok || BigInt(raw as number | string) < BigInt(1) || BigInt(raw as number | string) > MAX_RULE_FILE_BYTES) {
      return `maxFileSizeBytes is a whole number of bytes from 1 to ${MAX_RULE_FILE_BYTES.toString()}.`
    }
  }
  if (input.blockExecutables !== undefined && typeof input.blockExecutables !== 'boolean') {
    return 'blockExecutables is true or false.'
  }
  return null
}

/** A file's type as a rule compares it: lower-case, without parameters. */
function typeOf(mime: string): string {
  return mime.split(';')[0].trim().toLowerCase()
}

/** Whether `mime` is one of `allowed`, a `type/*` family or `*` included. */
export function typeAllowed(allowed: string[], mime: string): boolean {
  const type = typeOf(mime)
  return allowed.some((entry) => entry === '*/*' || entry === type || (entry.endsWith('/*') && type.startsWith(entry.slice(0, -1))))
}

/**
 * The bucket's checks for one file, a `type/*` family let through first. A
 * bucket whose list names no family is checked exactly as before.
 */
export function assertBucketAccepts(bucket: BucketUploadRules, file: { name: string; mimeType?: string | null }): void {
  const families = bucket.allowedMimeTypes.some((t) => t === '*/*' || t.endsWith('/*'))
  if (!families) return assertFileAllowed(bucket, file)
  const matched = typeAllowed(bucket.allowedMimeTypes, file.mimeType || 'application/octet-stream')
  assertFileAllowed(matched ? { ...bucket, allowedMimeTypes: [] } : bucket, file)
}

/** A bucket's rules, to show. */
export function rulesOf(bucket: { allowedMimeTypes: string[]; allowedExtensions: string[]; maxFileSizeBytes: bigint | number }): FileRulesView {
  const bytes = Number(bucket.maxFileSizeBytes)
  return { allowedTypes: [...bucket.allowedMimeTypes], allowedExtensions: [...bucket.allowedExtensions], maxFileSizeBytes: bytes, maxFileSizeMb: mbOf(bytes) }
}

/** The rules in a few words, for an agent: "files up to 10 MB of image/*, application/pdf". */
export function rulesWords(rules: FileRulesView): string {
  const size = `up to ${rules.maxFileSizeMb.toLocaleString('en-US')} MB`
  const types = rules.allowedTypes.length === 0 ? 'of any type' : `of ${rules.allowedTypes.join(', ')}`
  const exts = rules.allowedExtensions.length > 0 ? ` named ${rules.allowedExtensions.join(' ')}` : ''
  return `files ${size} ${types}${exts}`
}

/**
 * The code an upload's refusal answers with. A file over its bucket's size is
 * FILE_TOO_LARGE: the bucket's rule, which its owner sets, not a plan's limit,
 * though both answer 413. It answered PLAN_LIMIT_EXCEEDED, which tells an
 * agent to stop and ask its human about the plan.
 */
export function uploadRefusalCode(err: Pick<UploadRejectedError, 'status' | 'code'>): string {
  if (err.status === 404) return 'NOT_FOUND'
  if (err.status === 403) return 'FORBIDDEN'
  if (err.status === 409) return 'CONFLICT'
  if (err.status === 413) return err.code === 'FILE_TOO_LARGE' ? 'FILE_TOO_LARGE' : 'PLAN_LIMIT_EXCEEDED'
  return 'VALIDATION_ERROR'
}
