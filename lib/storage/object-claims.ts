/**
 * NO FILE IS EVER WRITTEN OVER A NAME ANOTHER FILE HOLDS
 * =====================================================
 *
 * A stored file is found by its name in its bucket (storage_files.name: the
 * path inside the bucket, as the app gave it). The bytes always go to a key of
 * their own (a random part in every storage key), so no upload can clobber
 * another's bytes. What could happen was two files under one name: a bucket
 * that refuses overwrites ('deny') was asked only by the form upload, and the
 * signed and multipart uploads never asked at all.
 *
 * Now every write path claims the name when it creates the row that holds it,
 * in one transaction under a lock on (bucket, name), whenever the upload must
 * not overwrite: the bucket refuses overwrites, or the request said `exact`
 * (the name exactly as given, refused if taken, never renamed or replaced, as
 * Supabase's upload without upsert), or the project's own policies decide what
 * goes into the bucket. Two uploads racing for one name: one creates its row,
 * the other is refused (409 FILE_EXISTS).
 *
 * An upload still in flight holds its name too, so a second signer is refused
 * at signing rather than at the end: a signed upload until its link could no
 * longer be in use, a multipart upload for a day or until it is aborted. A
 * claim past that is free again; the upload that held it is told so if it
 * confirms later (confirmClaim). The check and the write that makes it a
 * stored file are one transaction under the name's lock, so of two uploads
 * whose claims both ran out, confirming at once, exactly one is stored.
 */

import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { UploadRejectedError } from '@/lib/storage/upload-policy'
import { decidedByPolicies } from '@/lib/storage/upload-access'

/** How long a signed upload that has not confirmed still holds its name: its link's life and then some. */
export const SIGNED_UPLOAD_CLAIM_MS = 2 * 60 * 60 * 1000
/** How long a multipart upload that has not completed still holds its name. */
export const MULTIPART_UPLOAD_CLAIM_MS = 24 * 60 * 60 * 1000

/** One name segment the `exact` form accepts: what a content-addressed or app-chosen name is made of. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/

/**
 * A name given with `exact`, checked rather than rewritten: an app that names
 * a file by its content must find it under exactly that name. Folders with
 * `/`, no empty or dot-only segment, at most 1,024 characters.
 */
export function exactObjectName(raw: unknown): string | UploadRejectedError {
  const name = typeof raw === 'string' ? raw.trim().replace(/^\/+/, '') : ''
  const segments = name.split('/')
  if (!name || name.length > 1024 || segments.length > 32 || !segments.every((s) => SEGMENT.test(s) && !/^\.+$/.test(s))) {
    return new UploadRejectedError(
      'INVALID_OBJECT_NAME',
      'An exact name is folders and a file name separated by "/", each of letters, digits, ".", "_" or "-", starting with a letter or digit, at most 1,024 characters in all.',
    )
  }
  return name
}

/**
 * Whether this upload must not take a name another file holds: the request said
 * `exact`, the bucket refuses overwrites, or the project's own policies decide
 * its uploads (lib/storage/sql-policies.ts) and it does not replace files. They
 * were asked about one name, so the file is stored under that one or not at all:
 * a bucket that numbers a taken name would store `me_1.png` on the word of a
 * policy that allows `me.png` alone. `uploadPolicy` has to be said, so a caller
 * that did not read it does not compile.
 */
export function mustNotOverwrite(
  bucket: { overwriteStrategy?: string | null; uploadPolicy: string | null | undefined },
  exact: boolean,
): boolean {
  if (exact || bucket.overwriteStrategy === 'deny') return true
  return decidedByPolicies(bucket.uploadPolicy) && bucket.overwriteStrategy !== 'replace'
}

/**
 * mustNotOverwrite for an upload that goes straight to storage, by a signed link
 * or in parts. Those add a file and replace none, so where the project's
 * policies decide, a taken name is refused whatever the bucket does with one:
 * otherwise two files would hold it, and the next upload to replace "the" file
 * of that name would be asked about either.
 */
export function directMustNotOverwrite(
  bucket: { overwriteStrategy?: string | null; uploadPolicy: string | null | undefined },
  exact: boolean,
): boolean {
  return mustNotOverwrite(bucket, exact || decidedByPolicies(bucket.uploadPolicy))
}

export function fileExistsError(name: string): UploadRejectedError {
  return new UploadRejectedError(
    'FILE_EXISTS',
    `A file named "${name}" already exists in this bucket, or is being uploaded. Files are never written over here: choose another name, or delete that file first.`,
  )
}

/** Hold the lock on one name in one bucket until the transaction ends. */
export async function lockObjectName(tx: Prisma.TransactionClient, bucketId: string, storedName: string): Promise<void> {
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, `storage-name:${bucketId}:${storedName}`)
}

type MetaRow = { id: string; metadata: unknown; createdAt: Date }

/** Whether this row still holds its name: a stored file, or an upload still in time. */
function holdsName(row: MetaRow, now: number): boolean {
  const status = (row.metadata as { status?: unknown } | null)?.status
  if (status === 'pending') return now - row.createdAt.getTime() < SIGNED_UPLOAD_CLAIM_MS
  if (status === 'uploading') return now - row.createdAt.getTime() < MULTIPART_UPLOAD_CLAIM_MS
  if (status === 'aborted' || status === 'failed' || status === 'conflict') return false
  return true
}

/** Whether a row other than these holds this (stored) name in this bucket. */
export async function nameHeld(
  db: Prisma.TransactionClient | typeof prisma,
  bucketId: string,
  storedName: string,
  ...except: Array<string | null | undefined>
): Promise<boolean> {
  const others = except.filter((id): id is string => !!id)
  const rows: MetaRow[] = await db.storageFile.findMany({
    where: { bucketId, name: storedName, deletedAt: null, ...(others.length > 0 ? { NOT: { id: { in: others } } } : {}) },
    select: { id: true, metadata: true, createdAt: true },
  })
  const now = Date.now()
  return rows.some((row) => holdsName(row, now))
}

/**
 * Create the row that holds a name, refusing (FILE_EXISTS) when another row
 * holds it: the check and the insert under one lock, in one transaction, so
 * of two uploads racing for the name exactly one gets it.
 */
export async function createClaimedRow<T>(
  bucketId: string,
  storedName: string,
  displayName: string,
  create: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await lockObjectName(tx, bucketId, storedName)
    if (await nameHeld(tx, bucketId, storedName)) throw fileExistsError(displayName)
    return create(tx)
  })
}

/** An upload no call has completed yet. A row with no status is let in by name: a bare NOT drops it, its key reading as NULL. */
export const NOT_COMPLETE = {
  OR: [
    { metadata: { path: ['status'], equals: Prisma.DbNull } },
    { NOT: { metadata: { path: ['status'], equals: 'complete' } } },
  ],
} satisfies Prisma.StorageFileWhereInput

/**
 * At the end of an upload that claimed its name: under the name's lock,
 * whether it still holds it and, if so, its row written as stored (`data`),
 * in one transaction. False, with nothing written, when its claim ran out and
 * another upload took the name meanwhile; the caller then removes what it
 * stored and answers FILE_EXISTS.
 *
 * The write is inside the lock because a check alone is not enough: two
 * uploads whose claims both ran out would each find the other's claim expired
 * and both be stored under one name. Here the second to take the lock finds
 * the first already stored.
 *
 * False too when the row was completed or deleted meanwhile, so an upload
 * confirmed twice at once is stored, and counted, once.
 */
export async function confirmClaim(
  bucketId: string,
  storedName: string,
  rowId: string,
  data: Prisma.StorageFileUpdateManyMutationInput,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockObjectName(tx, bucketId, storedName)
    if (await nameHeld(tx, bucketId, storedName, rowId)) return false
    const stored = await tx.storageFile.updateMany({ where: { id: rowId, deletedAt: null, ...NOT_COMPLETE }, data })
    return stored.count > 0
  })
}

/** The base64 SHA-256 of these bytes, refusing them when the client declared another. */
export function checksumOf(buffer: Buffer, declared?: string | null): string {
  const actual = createHash('sha256').update(buffer).digest('base64')
  if (declared && declared.trim() !== actual) {
    throw new UploadRejectedError(
      'CHECKSUM_MISMATCH',
      "The file's SHA-256 does not match the one sent with it (x-amz-checksum-sha256): nothing was stored.",
    )
  }
  return actual
}
