/**
 * WHICH ROWS A FILE LISTING SHOWS
 * ===============================
 *
 * A listing shows stored files. The routes that list a bucket (the runtime
 * API's GET /storage/files, the console, the agent's list_files) used to show
 * every row that was not deleted, so an upload that was signed and never sent
 * appeared with a size and a link that did not work. Its `prefix` was a
 * case-insensitive substring with LIKE wildcards left live (`d9a0` matched
 * `qa-d9a0-signed.png`, `a_` matched `axb.png`), and the runtime route
 * filtered rows by the bucket's read rule after LIMIT, so a page could come
 * back short and `total` was the size of the page (production audit,
 * 2026-12-05, S5).
 *
 * Three pieces, used by both storage drivers and the agent's listing:
 *   STORED_FILES         rows that hold a stored file
 *   likePattern          a name or prefix with its LIKE wildcards taken literally
 *   readableFilesWhere   the listing form of mayRead (lib/storage/access-policy.ts),
 *                        so the filter, the page and the count are one query's
 */
import { Prisma } from '@prisma/client'
import { normalisePolicy, policyAllowsPublic, type Reader } from '@/lib/storage/access-policy'

/**
 * A row that is no stored file yet, or never became one: a signed upload not
 * yet confirmed, a multipart upload not completed, and uploads that were
 * aborted, failed or lost their name. The same set /storage/sign and the
 * project's own storage records leave out.
 */
export const NOT_STORED_STATUSES = ['pending', 'uploading', 'aborted', 'failed', 'conflict'] as const

const NOT_STORED_STATUS_SET = new Set<string>(NOT_STORED_STATUSES)

/** Whether a StorageFile row's metadata represents a stored file (not in-flight or aborted). */
export function isStoredFileRow(metadata: unknown): boolean {
  const status = (metadata as { status?: unknown } | null)?.status
  return typeof status !== 'string' || !NOT_STORED_STATUS_SET.has(status)
}

/**
 * Rows holding a stored file: no status at all (every form upload), or one
 * that is not in flight. A missing key reads as NULL in SQL, which a bare NOT
 * would drop with the rest, so a row without one is let in by name.
 */
export const STORED_FILES: Prisma.StorageFileWhereInput = {
  OR: [
    { metadata: { path: ['status'], equals: Prisma.DbNull } },
    { NOT: NOT_STORED_STATUSES.map((status) => ({ metadata: { path: ['status'], equals: status } })) },
  ],
}

/** `text` for a LIKE pattern, its wildcards and escape character taken literally (PostgreSQL's default escape is "\"). */
export function likePattern(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/**
 * Which of a bucket's files this reader may see in a listing, as a filter:
 * {} for all of them, null for none. The same answers mayRead gives one file
 * at a time (tests/unit/storage-listing-readable.spec.ts holds the two together).
 */
export function readableFilesWhere(bucketPolicy: unknown, reader: Reader): Prisma.StorageFileWhereInput | null {
  const policy = normalisePolicy(bucketPolicy)
  const publicCapable = policyAllowsPublic(policy)
  if (reader.kind === 'operator') return {}
  if (reader.kind === 'signed') {
    if (reader.purpose === 'export') return {}
    return policy === 'owner_only' ? null : {}
  }
  // The project's own policies decide, in the database: the listing asks them
  // (visibleFileIds, lib/storage/sql-policies.ts), and one that does not shows nothing.
  if (policy === 'policies') return null
  if (policy === 'owner_only') return reader.kind === 'endUser' ? { uploadedBy: reader.userId } : null
  return publicCapable ? { isPublic: true } : null
}
