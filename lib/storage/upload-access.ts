/**
 * WHO MAY UPLOAD INTO A BUCKET
 * ============================
 *
 * Writing to a project's storage through the public API needs a signed-in end
 * user or a server's service-role key (requireStorageWriter,
 * lib/api/v1/middleware.ts), and an end user changes only the files they
 * uploaded. Which of them may upload into a given bucket is the bucket's to
 * say, in `StorageBucket.uploadPolicy`:
 *
 *   signed_in                any signed-in end user of the project; each still
 *                            changes only their own files. For what an app's
 *                            users send: profile photos, attachments.
 *   listed:<table>.<column>  only the signed-in end users who have a row in
 *                            that table of the project, their id in that
 *                            column: `listed:admins.user_id`. For what some of
 *                            the app's users publish from the app itself:
 *                            product photos its admins add, a seller's
 *                            listings. The lookup is lib/storage/upload-list.ts.
 *   server_only              only a service-role key, which only the app's
 *                            server holds, and the project's team from the
 *                            console. For what the app publishes itself.
 *   policies                 the project's own row-level security policies on
 *                            storage_objects decide each upload, and each
 *                            delete (lib/storage/sql-policies.ts). Only on a
 *                            project that writes its own security.
 *
 * A service-role key may upload under every rule.
 *
 * Who may READ a bucket's files is a separate rule (lib/storage/access-policy.ts).
 *
 * ── Why a table, and not only the two ───────────────────────────────────────
 *
 * With only `signed_in` and `server_only`, an app whose admins add product
 * photos from the browser had two choices, both wrong: let every shopper
 * upload into the product bucket, or hold a service-role key in the browser,
 * which Backenly refuses. An agent building such a store chose the first and
 * said so in its report (production QA, 2026-11-27). The app already has the
 * list of who may: its `admins` table. The rule names it.
 *
 * ── One value ───────────────────────────────────────────────────────────────
 *
 * The rule is one string wherever it is named: stored on the bucket, sent by
 * the console, passed by an agent, recorded in History. A release that does
 * not know `listed:` reads it as it reads anything it does not know, as
 * `server_only` (uploadRuleOf), so a rule a build cannot read never lets every
 * user in.
 *
 * ── What a bucket starts with ───────────────────────────────────────────────
 *
 * A bucket made on purpose (by an agent, or by Backenly's own build) takes
 * `server_only` unless whoever makes it asks for another rule. Established
 * stores start closed the same way: Supabase Storage takes no upload until a
 * policy allows it, Firebase Storage's production rules refuse writes, and an
 * Appwrite bucket needs a create permission. An import asks for `signed_in`,
 * so the app it moves in keeps uploading as it did. Every bucket from before
 * buckets said this took uploads from signed-in users, and the migration that
 * added the column kept that for each of them.
 *
 * ── A bucket an upload names that does not exist ────────────────────────────
 *
 * The SDK uploads to `default` when the app names no bucket, and the first
 * upload creates it, for any writer, taking `signed_in`: that is the SDK's
 * zero-config path. A signed or multipart upload creates any other bucket it
 * names only for a service-role key, which only the app's server holds, and
 * that bucket takes `server_only` like any other made without saying. Anyone
 * else is told to create the bucket first, and nothing is made.
 *
 * The rule is read when each upload arrives, as the read rule is when each read
 * does, so a change applies from the next upload, including the next step of
 * one already under way. A `listed` bucket looks the user up each time too, so
 * a row removed from the table stops that user's next upload.
 */

/** The kinds of rule, in the order a person chooses between them. */
export const UPLOAD_KINDS = ['signed_in', 'listed', 'server_only', 'policies'] as const
export type UploadKind = (typeof UPLOAD_KINDS)[number]

/** A bucket's rule, as it is stored and as every caller names it. */
export type UploadRule = 'signed_in' | 'server_only' | 'policies' | `listed:${string}`

/** Where a `listed` bucket looks its uploaders up: a table of the project, and its column holding the user's id. */
export interface UploadList {
  table: string
  column: string
}

const LISTED = 'listed:'

/**
 * A table or column a rule can name: a plain identifier, so `<table>.<column>`
 * reads one way and nothing in it needs quoting.
 */
const LIST_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

export function isListName(value: unknown): value is string {
  return typeof value === 'string' && LIST_NAME.test(value)
}

/** The rule that takes uploads from the users listed in this table and column. */
export function listedRule(list: UploadList): UploadRule {
  return `${LISTED}${list.table}.${list.column}`
}

/** The table and column a `listed` rule names. Null for any other rule, and for one that names them badly. */
export function uploadListOf(value: unknown): UploadList | null {
  if (typeof value !== 'string' || !value.startsWith(LISTED)) return null
  const parts = value.slice(LISTED.length).split('.')
  if (parts.length !== 2 || !isListName(parts[0]) || !isListName(parts[1])) return null
  return { table: parts[0], column: parts[1] }
}

export function isUploadRule(value: unknown): value is UploadRule {
  return value === 'signed_in' || value === 'server_only' || value === 'policies' || uploadListOf(value) !== null
}

/** What a bucket made on purpose takes, unless whoever makes it asks for another rule. */
export const NEW_BUCKET_UPLOADS: UploadRule = 'server_only'

/** The bucket the SDK uploads to when the app names none; the first upload creates it. */
export const DEFAULT_BUCKET = 'default'

/**
 * Who may upload into a bucket an upload creates: signed-in users for
 * `default`, so the SDK's uploads go in, and the server alone for any other.
 */
export function uploadsForCreatedBucket(bucketName: string): UploadRule {
  return bucketName === DEFAULT_BUCKET ? 'signed_in' : NEW_BUCKET_UPLOADS
}

/**
 * May this caller create a bucket by uploading into a name that does not exist
 * (a signed or multipart upload)? Only a service-role key may.
 */
export function mayCreateByUploading(caller: { serviceRole?: boolean | null }): boolean {
  return caller.serviceRole === true
}

/**
 * A stored rule, read safely. Anything unrecognised takes uploads from the
 * server alone: a rule this build cannot read must not let every user in.
 */
export function uploadRuleOf(value: unknown): UploadRule {
  return isUploadRule(value) ? value : 'server_only'
}

/** Which kind of rule a stored value is, read as safely. */
export function uploadKindOf(value: unknown): UploadKind {
  const rule = uploadRuleOf(value)
  return rule === 'signed_in' || rule === 'server_only' || rule === 'policies' ? rule : 'listed'
}

/** Whether the project's own policies decide what goes into a bucket with this rule. */
export function decidedByPolicies(uploadPolicy: unknown): boolean {
  return uploadRuleOf(uploadPolicy) === 'policies'
}

/**
 * What an upload into a bucket with this rule comes down to, for this caller of
 * the public API. A service-role key always may. Anyone else reaching here is
 * a signed-in end user (requireStorageWriter turned away the rest): they may
 * where the bucket takes uploads from signed-in users, may not where it takes
 * them from the server alone, where it names a list, the list decides
 * (lib/storage/upload-list.ts), and where the project's policies decide, they
 * are asked (lib/storage/sql-policies.ts).
 */
export function uploadDecision(
  rule: unknown,
  caller: { serviceRole?: boolean | null },
): { may: true } | { may: false } | { may: 'if_listed'; list: UploadList } | { may: 'if_policies' } {
  if (caller.serviceRole === true) return { may: true }
  const read = uploadRuleOf(rule)
  if (read === 'signed_in') return { may: true }
  if (read === 'policies') return { may: 'if_policies' }
  const list = uploadListOf(read)
  return list ? { may: 'if_listed', list } : { may: false }
}

/** The call that lets a bucket's signed-in users upload, as an agent makes it. */
export function letSignedInUsersCall(bucketName: string): string {
  return `storage { action: "set_uploads", bucketName: ${JSON.stringify(bucketName)}, uploads: "signed_in" }`
}

/** The call that lets only the users listed in a table upload, as an agent makes it. */
export function letListedUsersCall(bucketName: string, list: UploadList | null = null): string {
  const rule = list ? listedRule(list) : 'listed:<table>.<column>'
  return `storage { action: "set_uploads", bucketName: ${JSON.stringify(bucketName)}, uploads: ${JSON.stringify(rule)} }`
}

/**
 * Who may upload into a bucket, and how to change it, in one sentence for an
 * agent: so one building profile photos knows to ask for signed_in, and one
 * building an admin's product photos knows it can name the admins table.
 */
export function whoMayUpload(bucketName: string, rule: unknown): string {
  const read = uploadRuleOf(rule)
  if (read === 'signed_in') return `Any signed-in user of your app can upload into ${bucketName}; each changes only their own files.`
  if (read === 'policies') {
    return (
      `Your own policies on storage_objects decide who can upload into ${bucketName} (INSERT) and delete from it (DELETE), ` +
      'and your server can with a service-role key. With no policy, no user can.'
    )
  }
  const list = uploadListOf(read)
  if (list) {
    return (
      `Only signed-in users with a row in ${list.table} (their id in ${list.column}) can upload into ${bucketName}, ` +
      'and your server with a service-role key; each user changes only their own files.'
    )
  }
  return (
    `Only your app's server can upload into ${bucketName}, with a service-role key. ` +
    `If your users upload files here (profile photos, attachments), let them: ${letSignedInUsersCall(bucketName)}. ` +
    `If only some of them do (admins adding product photos), name the table that lists them: ${letListedUsersCall(bucketName)}, ` +
    'such as listed:admins.user_id.'
  )
}

/** How the app uploads into a bucket with this rule, in one line for an agent. */
export function howToUpload(rule: unknown): string {
  const read = uploadRuleOf(rule)
  if (read === 'signed_in') return 'Upload from the app as a signed-in user (the SDK, or the storage API with X-User-Token).'
  if (read === 'policies') return 'Upload from the app as a signed-in user your INSERT policy on storage_objects lets in (the SDK, or the storage API with X-User-Token).'
  const list = uploadListOf(read)
  return list
    ? `Upload from the app as a signed-in user who has a row in ${list.table} (the SDK, or the storage API with X-User-Token).`
    : 'Upload from your server with a service-role key, through the storage API or the signed-upload endpoint.'
}

/** What a rule is answered with once it is set: who may upload from now on. */
export function uploadsNowWords(bucketName: string, rule: unknown): string {
  const read = uploadRuleOf(rule)
  if (read === 'signed_in') {
    return `Bucket "${bucketName}" uploads are now signed_in: any signed-in user of your app can upload into it, and each changes only their own files.`
  }
  if (read === 'policies') {
    return (
      `Bucket "${bucketName}" uploads are now policies: your own row-level security on storage_objects decides each upload (INSERT) and delete (DELETE). ` +
      'Until it has a policy for them, no user can do either; your server still can with a service-role key.'
    )
  }
  const list = uploadListOf(read)
  if (list) {
    return (
      `Bucket "${bucketName}" uploads are now ${read}: only signed-in users with a row in ${list.table} (their id in ${list.column}) ` +
      'can upload into it, and your server with a service-role key. Each user changes only their own files. ' +
      'Uploads from anyone else are refused from the next request, including ones already under way.'
    )
  }
  return (
    `Bucket "${bucketName}" uploads are now server_only: only your app's server can upload into it, with a service-role key. ` +
    'Uploads from signed-in users are refused from the next request, including ones already under way.'
  )
}

/** What an upload into a bucket that does not exist, which it may not create, is answered with. */
export function missingBucketRefusal(bucketName: string): string {
  return (
    `Bucket "${bucketName}" does not exist. Create it first, with storage { action: "create_bucket", ` +
    `bucketName: ${JSON.stringify(bucketName)}, uploads: "signed_in" } if your users upload into it, or upload ` +
    `from your server with a service-role key, which creates it.`
  )
}

/** What an end user's upload into a server_only bucket is answered with: what happened, and what to do. */
export function serverOnlyRefusal(bucketName: string): string {
  return (
    `Bucket "${bucketName}" takes uploads only from your app's server, with a service-role key. ` +
    `To let signed-in users upload into it, set its uploads to signed_in: in the console under Storage → ${bucketName} → ` +
    `Upload access, or with ${letSignedInUsersCall(bucketName)}.`
  )
}

/** What an end user who is not in a bucket's list is answered with. */
export function notListedRefusal(bucketName: string, list: UploadList): string {
  return (
    `Bucket "${bucketName}" takes uploads only from users with a row in ${list.table} (their id in ${list.column}), ` +
    "and from your app's server. This user has no such row."
  )
}

/**
 * What every end user is answered with while a bucket's list cannot be read as
 * the rule names it: the table or the column is gone. Nobody is let in on a
 * list that is not there.
 */
export function listMissingRefusal(bucketName: string, list: UploadList): string {
  return (
    `Bucket "${bucketName}" takes uploads only from users listed in ${list.table}.${list.column}, and this project has no ` +
    `such table or column now, so no user can upload into it. Name the list again: in the console under Storage → ` +
    `${bucketName} → Upload access, or with ${letListedUsersCall(bucketName)}.`
  )
}

/** What an upload the project's own policies refuse is answered with. `said`: what one of them raised, in its own words. */
export function policyRefusal(bucketName: string, said?: string): string {
  return said ?? `The policies on storage_objects do not let this user upload this file into "${bucketName}".`
}

/** What a rule that is none of them is answered with, wherever one is set. */
export function unknownRuleWords(value: unknown): string {
  return (
    `Unknown uploads value "${String(value)}". A bucket takes uploads from signed_in (any signed-in user of the app; ` +
    'each changes only their own files), from listed:<table>.<column> (only the signed-in users with a row in that table, ' +
    "their id in that column, such as listed:admins.user_id), from server_only (only the app's server, with a service-role key), " +
    'or from policies (your own policies on storage_objects decide; only on a project whose security its own migrations manage).'
  )
}
