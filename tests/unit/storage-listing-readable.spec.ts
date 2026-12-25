/**
 * A listing shows a reader exactly the files mayRead lets them read.
 *
 * The runtime listing used to read a page and then drop the rows the bucket's
 * policy hides from the caller, so a page could come back short and the total
 * was the size of the page (production audit, 2026-12-05, S5). The rule now
 * runs in the query, as readableFilesWhere; this holds it to mayRead for every
 * policy, every kind of reader and every kind of file, so the two cannot drift.
 */
import { ACCESS_POLICIES, mayRead, type Reader } from '@/lib/storage/access-policy'
import { NOT_STORED_STATUSES, isStoredFileRow, readableFilesWhere } from '@/lib/storage/file-listing'

describe('isStoredFileRow', () => {
  it('excludes pending, uploading, aborted, failed, and conflict upload rows', () => {
    for (const status of NOT_STORED_STATUSES) {
      expect(isStoredFileRow({ status })).toBe(false)
    }
  })

  it('includes completed and legacy rows without a status', () => {
    expect(isStoredFileRow({ status: 'complete' })).toBe(true)
    expect(isStoredFileRow({})).toBe(true)
    expect(isStoredFileRow(null)).toBe(true)
    expect(isStoredFileRow(undefined)).toBe(true)
  })
})

const READERS: Reader[] = [
  { kind: 'anonymous' },
  { kind: 'signed' },
  { kind: 'signed', purpose: 'export' },
  { kind: 'operator', userId: 'owner' },
  { kind: 'endUser', userId: 'alice' },
  { kind: 'stranger', userId: 'someone' },
]
const FILES = [true, false].flatMap((fileIsPublic) => [null, 'alice', 'bob'].map((uploadedBy) => ({ fileIsPublic, uploadedBy })))

/** Whether a file satisfies the (small) filter readableFilesWhere returns. */
function matches(where: Record<string, unknown> | null, file: { fileIsPublic: boolean; uploadedBy: string | null }): boolean {
  if (where === null) return false
  for (const [key, value] of Object.entries(where)) {
    if (key === 'isPublic' && file.fileIsPublic !== value) return false
    else if (key === 'uploadedBy' && file.uploadedBy !== value) return false
    else if (key !== 'isPublic' && key !== 'uploadedBy') throw new Error(`unexpected filter key ${key}`)
  }
  return true
}

describe.each([...ACCESS_POLICIES, 'something-unknown'])('a %s bucket', (policy) => {
  it.each(READERS.map((r) => [r.kind + ('purpose' in r && r.purpose ? `:${r.purpose}` : ''), r] as const))('lists for %s what mayRead allows', (_label, reader) => {
    const where = readableFilesWhere(policy, reader) as Record<string, unknown> | null
    for (const file of FILES) {
      expect({ file, listed: matches(where, file) }).toEqual({ file, listed: mayRead({ bucketPolicy: policy, ...file }, reader).allowed })
    }
  })
})
