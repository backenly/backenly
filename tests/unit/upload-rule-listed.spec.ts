/**
 * A BUCKET'S UPLOAD RULE CAN NAME THE TABLE THAT LISTS WHO MAY
 * ============================================================
 * Production QA (2026-11-27, report 32): a bucket took uploads from every
 * signed-in user or from the server alone, so an app whose admins add product
 * photos from the browser had to let every shopper upload into the product
 * bucket.
 *
 * The rule is one string wherever it is named (lib/storage/upload-access.ts):
 * `signed_in`, `server_only`, or `listed:<table>.<column>`. Here: how the
 * string is read, what it comes down to for a caller, and that a value this
 * build cannot read is the server alone, never every user. What the list then
 * decides is pinned against a real database in
 * tests/integration/bucket-uploads-listed-in-a-table.spec.ts.
 */

import {
  UPLOAD_KINDS,
  howToUpload,
  isUploadRule,
  listMissingRefusal,
  listedRule,
  notListedRefusal,
  unknownRuleWords,
  uploadDecision,
  uploadKindOf,
  uploadListOf,
  uploadRuleOf,
  uploadsNowWords,
  whoMayUpload,
} from '@/lib/storage/upload-access'

const ADMINS = { table: 'admins', column: 'user_id' }

describe('a rule that names a list', () => {
  it('is written listed:<table>.<column> and read back as the same two names', () => {
    expect(listedRule(ADMINS)).toBe('listed:admins.user_id')
    expect(uploadListOf('listed:admins.user_id')).toEqual(ADMINS)
    // As the table names them: Backenly's own tables call the column "userId".
    expect(uploadListOf('listed:Admins.userId')).toEqual({ table: 'Admins', column: 'userId' })
  })

  it('is a rule, of the kind a person chooses between the others', () => {
    expect(isUploadRule('listed:admins.user_id')).toBe(true)
    expect(uploadRuleOf('listed:admins.user_id')).toBe('listed:admins.user_id')
    expect(uploadKindOf('listed:admins.user_id')).toBe('listed')
    expect(UPLOAD_KINDS).toEqual(['signed_in', 'listed', 'server_only', 'policies'])
    expect(uploadKindOf('signed_in')).toBe('signed_in')
    expect(uploadKindOf('server_only')).toBe('server_only')
  })

  it.each([
    'listed',
    'listed:',
    'listed:admins',
    'listed:.user_id',
    'listed:admins.',
    'listed:admins.user_id.extra',
    'listed:ad mins.user_id',
    'listed:admins.user-id',
    'listed:"admins"."user_id"',
    'listed:admins.user_id; DROP TABLE admins',
    'listed:public.admins.user_id',
    `listed:${'a'.repeat(64)}.user_id`,
    'LISTED:admins.user_id',
  ])('%s names no list, so it is not a rule', (value) => {
    expect(uploadListOf(value)).toBeNull()
    expect(isUploadRule(value)).toBe(false)
  })

  it('reads as the server alone when this build cannot read it, never as every user', () => {
    for (const value of ['listed:admins', 'listed:ad mins.user_id', 'members:admins.user_id', 'everyone', '', null, undefined, 7]) {
      expect(uploadRuleOf(value)).toBe('server_only')
      expect(uploadKindOf(value)).toBe('server_only')
      expect(uploadDecision(value, { serviceRole: false })).toEqual({ may: false })
    }
  })
})

describe('what an upload comes down to', () => {
  const user = { serviceRole: false }
  const server = { serviceRole: true }

  it('is the list’s to decide for a signed-in user, where the bucket names one', () => {
    expect(uploadDecision('listed:admins.user_id', user)).toEqual({ may: 'if_listed', list: ADMINS })
  })

  it('is allowed for a service-role key under every rule, with no list read', () => {
    for (const rule of ['signed_in', 'server_only', 'listed:admins.user_id', 'something-else']) {
      expect(uploadDecision(rule, server)).toEqual({ may: true })
    }
  })

  it('is as it was for the two rules there were', () => {
    expect(uploadDecision('signed_in', user)).toEqual({ may: true })
    expect(uploadDecision('server_only', user)).toEqual({ may: false })
  })
})

describe('the words', () => {
  it('say who may upload into a listed bucket, and how the app uploads', () => {
    expect(whoMayUpload('products', 'listed:admins.user_id')).toBe(
      'Only signed-in users with a row in admins (their id in user_id) can upload into products, and your server with a service-role key; each user changes only their own files.',
    )
    expect(howToUpload('listed:admins.user_id')).toBe(
      'Upload from the app as a signed-in user who has a row in admins (the SDK, or the storage API with X-User-Token).',
    )
    expect(uploadsNowWords('products', 'listed:admins.user_id')).toContain('only signed-in users with a row in admins (their id in user_id) can upload into it')
  })

  it('tell an agent whose bucket takes only the server’s uploads that it can name a list', () => {
    const words = whoMayUpload('products', 'server_only')
    expect(words).toContain('storage { action: "set_uploads", bucketName: "products", uploads: "signed_in" }')
    expect(words).toContain('storage { action: "set_uploads", bucketName: "products", uploads: "listed:<table>.<column>" }')
    expect(words).toContain('listed:admins.user_id')
  })

  it('refuse a user who is not listed without saying who is', () => {
    expect(notListedRefusal('products', ADMINS)).toBe(
      'Bucket "products" takes uploads only from users with a row in admins (their id in user_id), and from your app\'s server. This user has no such row.',
    )
  })

  it('say that nobody can upload while the list is gone, and how to name it again', () => {
    const words = listMissingRefusal('products', ADMINS)
    expect(words).toContain('this project has no such table or column now, so no user can upload into it')
    expect(words).toContain('Storage → products → Upload access')
    expect(words).toContain('storage { action: "set_uploads", bucketName: "products", uploads: "listed:<table>.<column>" }')
  })

  it('name every rule to whoever sends a value that is none of them', () => {
    const words = unknownRuleWords('everyone')
    expect(words).toContain('Unknown uploads value "everyone"')
    for (const rule of ['signed_in', 'listed:<table>.<column>', 'listed:admins.user_id', 'server_only', 'policies']) expect(words).toContain(rule)
  })
})
