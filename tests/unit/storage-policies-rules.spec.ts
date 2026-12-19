/**
 * A bucket set to `policies`, before any database is asked: who is never asked,
 * what a door that cannot ask does, which name a file may be stored under, and
 * what a restore puts back first. The policies themselves are asked in
 * tests/integration/storage-sql-policies.spec.ts, against a real PostgREST.
 */
import { cacheControlFor, clampIsPublic, mayRead, type Reader } from '@/lib/storage/access-policy'
import { readableFilesWhere } from '@/lib/storage/file-listing'
import { isUploadRule, uploadDecision, uploadKindOf, uploadRuleOf, whoMayUpload } from '@/lib/storage/upload-access'
import { directMustNotOverwrite, mustNotOverwrite } from '@/lib/storage/object-claims'
import { withAuthSchema } from '@/lib/recovery/restore'

const USER = 'a3c1f0de-0000-4000-8000-000000000001'
const file = { bucketPolicy: 'policies', fileIsPublic: true, uploadedBy: USER }
const user: Reader = { kind: 'endUser', userId: USER }
const visitor: Reader = { kind: 'anonymous' }

describe('reading a file of such a bucket', () => {
  it('is refused by a door that does not ask them, even to its uploader and even marked public', () => {
    expect(mayRead(file, user)).toMatchObject({ allowed: false, status: 403 })
    expect(mayRead(file, visitor)).toMatchObject({ allowed: false, status: 401 })
    expect(readableFilesWhere('policies', user)).toBeNull()
    expect(readableFilesWhere('policies', visitor)).toBeNull()
  })

  it('is allowed to the project’s team and to whoever holds a link, who are not asked', () => {
    expect(mayRead(file, { kind: 'operator', userId: 'team' }).allowed).toBe(true)
    expect(mayRead(file, { kind: 'signed' }).allowed).toBe(true)
    expect(readableFilesWhere('policies', { kind: 'operator', userId: 'team' })).toEqual({})
  })

  it('is never public: no file in it is made so, and no answer is kept by a shared cache', () => {
    expect(clampIsPublic(true, 'policies')).toBe(false)
    expect(cacheControlFor('policies', true)).not.toMatch(/public/)
  })
})

describe('uploading into such a bucket', () => {
  it('is the policies’ to decide for a signed-in user, and never asked of the app’s server', () => {
    expect(isUploadRule('policies')).toBe(true)
    expect(uploadRuleOf('policies')).toBe('policies')
    expect(uploadKindOf('policies')).toBe('policies')
    expect(uploadDecision('policies', { serviceRole: false })).toEqual({ may: 'if_policies' })
    expect(uploadDecision('policies', { serviceRole: true })).toEqual({ may: true })
    expect(whoMayUpload('photos', 'policies')).toContain('With no policy, no user can.')
  })

  it.each([
    // The policy allowed one name: no bucket setting may store the file under another.
    ['policies', 'auto_rename', true],
    ['policies', 'version', true],
    ['policies', 'deny', true],
    ['policies', 'replace', false],
    ['signed_in', 'auto_rename', false],
    ['signed_in', 'version', false],
    ['signed_in', 'deny', true],
    ['server_only', 'replace', false],
  ])('uploads: %s with %s: a taken name is refused: %s', (uploadPolicy, overwriteStrategy, refused) => {
    expect(mustNotOverwrite({ uploadPolicy, overwriteStrategy }, false)).toBe(refused)
    expect(mustNotOverwrite({ uploadPolicy, overwriteStrategy }, true)).toBe(true)
    // By a signed link or in parts, which replace nothing: a replacing bucket refuses a taken name too.
    expect(directMustNotOverwrite({ uploadPolicy, overwriteStrategy }, false)).toBe(uploadPolicy === 'policies' || refused)
  })
})

describe('restoring a workspace whose policies name Supabase’s helpers', () => {
  const SCHEMA = 'workspace_a3c1f0de-0000-4000-8000-000000000002'
  const dump = (policy: string) => Buffer.from(`CREATE SCHEMA "${SCHEMA}";\nCREATE TABLE "${SCHEMA}".t (path text);\n${policy}\n`)
  const restored = (policy: string) => withAuthSchema(dump(policy))!.toString('utf8')

  it('makes the storage helpers before the policy that calls them', () => {
    const sql = restored(`CREATE POLICY p ON "${SCHEMA}".t USING ((storage.foldername(path))[1] = 'x');`)
    expect(sql.indexOf('CREATE SCHEMA IF NOT EXISTS storage')).toBeGreaterThanOrEqual(0)
    expect(sql.indexOf('FUNCTION storage.foldername')).toBeLessThan(sql.indexOf('CREATE POLICY p'))
    expect(sql).not.toContain('CREATE SCHEMA IF NOT EXISTS auth')
  })

  it('makes each only when it is named, and leaves any other dump as it is', () => {
    expect(restored(`CREATE POLICY p ON "${SCHEMA}".t USING (auth.uid() IS NOT NULL);`)).not.toContain('SCHEMA IF NOT EXISTS storage')
    const plain = dump('-- nothing of theirs')
    expect(withAuthSchema(plain)).toBe(plain)
  })
})
