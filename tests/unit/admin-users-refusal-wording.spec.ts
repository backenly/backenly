/**
 * The admin users API says in sentences why it changed nothing.
 *
 * Production audit, 2026-12-04 (K11): a refusal read "Nothing was changed. not
 * a field this API takes: isAdmin.", and a bad value read "Nothing was
 * changed. email: email must be a valid email address.." (the field named
 * twice, two full stops). The body is refused before anything is read, so no
 * database is needed.
 */

import { adminCreateUser, adminUpdateUser } from '@/lib/services/end-user-admin'

const ctx = { projectId: '00000000-0000-4000-8000-000000000000', env: { schemaName: 'workspace_unused', branch: null } } as any
const TAKES = '(it takes email, password, name, role, emailVerified, blocked and metadata)'

const message = (r: { status: number; body: any }) => {
  expect(r.status).toBe(400)
  expect(r.body.error.code).toBe('VALIDATION_ERROR')
  return r.body.error.message
}

it('names a field it does not take, and the ones it does', async () => {
  expect(message(await adminCreateUser(ctx, { email: 'ana@example.test', isAdmin: true }))).toBe(
    `Nothing was changed: isAdmin is not a field this API takes ${TAKES}.`,
  )
  expect(message(await adminUpdateUser(ctx, '00000000-0000-4000-8000-000000000001', { isAdmin: true }))).toBe(
    `Nothing was changed: isAdmin is not a field this API takes ${TAKES}.`,
  )
})

it("says a bad value in the field's own sentence", async () => {
  expect(message(await adminCreateUser(ctx, { email: 'not-an-address' }))).toBe('Nothing was changed: email must be a valid email address.')
  expect(message(await adminCreateUser(ctx, { email: 'ana@example.test', password: 'short' }))).toBe(
    'Nothing was changed: password must be at least 8 characters.',
  )
})

it('says both at once', async () => {
  expect(message(await adminCreateUser(ctx, { email: 'not-an-address', isAdmin: true, plan: 'pro' }))).toBe(
    `Nothing was changed: email must be a valid email address. isAdmin and plan are not fields this API takes ${TAKES}.`,
  )
})
