/**
 * Which files a bucket takes (lib/storage/file-rules.ts).
 *
 * A rule is given as Supabase gives it: MIME types, `type/*` for a family, an
 * empty list for any type, and a largest file in MB. A bucket that names no
 * family is checked exactly as it was before; executables and a type the
 * extension contradicts stay refused whatever the rule says (production audit,
 * 2026-12-05, S2).
 */
import { assertFileAllowed } from '@/lib/storage/upload-policy'
import { assertBucketAccepts, fileRuleColumns, rulesWords, typeAllowed, uploadRefusalCode, rulesOf } from '@/lib/storage/file-rules'

const DEFAULTS = {
  blockExecutables: true,
  allowedExtensions: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.txt', '.csv'],
  allowedMimeTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf', 'text/plain', 'text/csv'],
}
const outcome = (fn: () => void) => {
  try {
    fn()
    return 'ok'
  } catch (e: any) {
    return e.code
  }
}

describe('fileRuleColumns', () => {
  it('reads types as MIME types, families and all, and empties the extension list', () => {
    expect(fileRuleColumns({ allowedTypes: [' Image/* ', 'application/pdf', 'application/pdf'] })).toEqual({
      ok: true, given: true, columns: { allowedMimeTypes: ['image/*', 'application/pdf'], allowedExtensions: [] },
    })
  })
  it('reads [] and */* as any type', () => {
    expect(fileRuleColumns({ allowedTypes: [] })).toMatchObject({ ok: true, columns: { allowedMimeTypes: [], allowedExtensions: [] } })
    expect(fileRuleColumns({ allowedTypes: ['*/*', 'image/png'] })).toMatchObject({ ok: true, columns: { allowedMimeTypes: [] } })
  })
  it('reads the size in MB', () => {
    expect(fileRuleColumns({ maxFileSizeMb: 25 })).toEqual({ ok: true, given: true, columns: { maxFileSizeBytes: BigInt(25 * 1024 * 1024) } })
    expect(fileRuleColumns({ maxFileSizeMb: 0.5 })).toMatchObject({ ok: true, columns: { maxFileSizeBytes: BigInt(512 * 1024) } })
  })
  it('says nothing was given when nothing was', () => {
    expect(fileRuleColumns({})).toEqual({ ok: true, given: false, columns: {} })
  })
  it.each([
    [{ allowedTypes: 'image/png' }],
    [{ allowedTypes: ['images'] }],
    [{ allowedTypes: ['image/png; charset=x'] }],
    [{ allowedTypes: Array.from({ length: 51 }, (_, i) => `image/x-${i}`) }],
    [{ maxFileSizeMb: 0 }],
    [{ maxFileSizeMb: -1 }],
    [{ maxFileSizeMb: '10' }],
    [{ maxFileSizeMb: 2049 }],
  ])('refuses %j', (input) => {
    expect(fileRuleColumns(input as never)).toMatchObject({ ok: false })
  })
})

describe('typeAllowed', () => {
  it('matches exact types, families and any, ignoring case and parameters', () => {
    expect(typeAllowed(['image/*'], 'image/heic')).toBe(true)
    expect(typeAllowed(['image/*'], 'IMAGE/PNG')).toBe(true)
    expect(typeAllowed(['text/plain'], 'text/plain; charset=utf-8')).toBe(true)
    expect(typeAllowed(['*/*'], 'application/zip')).toBe(true)
    expect(typeAllowed(['image/*'], 'video/mp4')).toBe(false)
    expect(typeAllowed(['image/*'], 'imagex/png')).toBe(false)
  })
})

describe('assertBucketAccepts', () => {
  const files = [
    { name: 'a.png', mimeType: 'image/png' },
    { name: 'a.json', mimeType: 'application/json' },
    { name: 'a.png', mimeType: 'image/jpeg' },
    { name: 'run.exe', mimeType: 'application/octet-stream' },
    { name: 'noext', mimeType: 'text/plain' },
  ]
  it('checks a bucket that names no family exactly as before', () => {
    for (const file of files) expect(outcome(() => assertBucketAccepts(DEFAULTS, file))).toBe(outcome(() => assertFileAllowed(DEFAULTS, file)))
  })
  it('lets a family through, and nothing outside the list', () => {
    const rules = { blockExecutables: true, allowedExtensions: [], allowedMimeTypes: ['image/*', 'application/pdf'] }
    expect(outcome(() => assertBucketAccepts(rules, { name: 'photo.heic', mimeType: 'image/heic' }))).toBe('ok')
    expect(outcome(() => assertBucketAccepts(rules, { name: 'doc.pdf', mimeType: 'application/pdf' }))).toBe('ok')
    expect(outcome(() => assertBucketAccepts(rules, { name: 'notes.txt', mimeType: 'text/plain' }))).toBe('MIME_TYPE_NOT_ALLOWED')
  })
  it('still refuses executables and a type the extension contradicts', () => {
    const any = { blockExecutables: true, allowedExtensions: [], allowedMimeTypes: ['*/*'] }
    expect(outcome(() => assertBucketAccepts(any, { name: 'run.exe', mimeType: 'application/octet-stream' }))).toBe('EXECUTABLE_BLOCKED')
    const images = { blockExecutables: true, allowedExtensions: [], allowedMimeTypes: ['image/*'] }
    expect(outcome(() => assertBucketAccepts(images, { name: 'a.png', mimeType: 'image/jpeg' }))).toBe('MIME_TYPE_MISMATCH')
  })
})

describe('what an agent is told, and the code a refusal answers', () => {
  it('says the rules in a few words', () => {
    expect(rulesWords(rulesOf({ allowedMimeTypes: [], allowedExtensions: [], maxFileSizeBytes: BigInt(10 * 1024 * 1024) }))).toBe('files up to 10 MB of any type')
    expect(rulesWords(rulesOf({ allowedMimeTypes: ['image/*'], allowedExtensions: ['.png'], maxFileSizeBytes: BigInt(1536 * 1024) }))).toBe('files up to 1.5 MB of image/* named .png')
  })
  it('answers a bucket’s size FILE_TOO_LARGE and a quota PLAN_LIMIT_EXCEEDED', () => {
    expect(uploadRefusalCode({ status: 413, code: 'FILE_TOO_LARGE' })).toBe('FILE_TOO_LARGE')
    expect(uploadRefusalCode({ status: 413, code: 'STORAGE_QUOTA_EXCEEDED' })).toBe('PLAN_LIMIT_EXCEEDED')
    expect(uploadRefusalCode({ status: 409, code: 'FILE_EXISTS' })).toBe('CONFLICT')
    expect(uploadRefusalCode({ status: 400, code: 'MIME_TYPE_NOT_ALLOWED' })).toBe('VALIDATION_ERROR')
  })
})
