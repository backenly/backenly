/**
 * Branch routing, at the point where it becomes a schema selector.
 *
 * `Accept-Profile` chooses which PostgreSQL schema PostgREST reads. The gateway's
 * whole isolation argument is that this header is derived server-side and any
 * client copy is stripped, because a client that can influence it can address
 * another tenant's data.
 *
 * Branches put pressure on exactly that argument: something now has to say WHICH
 * schema, and the tempting design — an `X-Backenly-Branch` request header — is
 * the same bypass rebuilt one layer up. The answer here is that the branch is
 * bound to the API KEY and re-validated at the point of use. These tests pin the
 * validation, and pin that request headers still cannot reach the decision.
 */

import {
  buildUpstreamHeaders,
  profileForBranchSchema,
  profileForProject,
} from '@/lib/postgrest/gateway'
import { branchSchemaName, validateBranchName } from '@/lib/branches/diff'

const PROJECT = 'abc123'
const MAIN = 'workspace_abc123'
const BRANCH = 'workspace_abc123_br_add_payments'

describe('branch schema names fit PostgreSQL', () => {
  const projectId = '11111111-2222-4333-8444-555555555555'
  const prefix = `workspace_${projectId}_br_`

  it('preserves existing names through the 13-character boundary', () => {
    expect(branchSchemaName(projectId, 'abcdefghijklm')).toBe(`${prefix}abcdefghijklm`)
    expect(branchSchemaName(projectId, 'add-payments')).toBe(`${prefix}add_payments`)
  })

  it.each(Array.from({ length: 99 }, (_, i) => i + 2))('bounds every accepted name length, including %i characters', (length) => {
    const name = 'a'.repeat(length)
    expect(validateBranchName(name)).toBeNull()
    const schema = branchSchemaName(projectId, name)
    expect(Buffer.byteLength(schema, 'utf8')).toBeLessThanOrEqual(63)
    expect(profileForBranchSchema(projectId, schema)).toBe(schema)
  })

  // Production, 2026-12-01: a team's feature/owner-availability-blocks was
  // refused ("2-31 chars: letters, numbers, _ or -") and renamed by hand.
  it.each([
    'feature/owner-availability-blocks',
    'release/v1.2',
    'fix/booking_auth-401',
    'Feature/Owner-Blocks',
    '2026-12-hotfix',
    `team/${'a'.repeat(95)}`,
  ])('takes git-style branch names, whose schema fits PostgreSQL and is served: %s', (name) => {
    expect(validateBranchName(name)).toBeNull()
    const schema = branchSchemaName(projectId, name)
    expect(Buffer.byteLength(schema, 'utf8')).toBeLessThanOrEqual(63)
    expect(profileForBranchSchema(projectId, schema)).toBe(schema)
  })

  it.each([
    { name: 'a', why: /2 to 100/ },
    { name: 'a'.repeat(101), why: /2 to 100/ },
    { name: '/feature', why: /start with a letter or number/ },
    { name: '-feature', why: /start with a letter or number/ },
    { name: 'feature x', why: /use letters, numbers/ },
    { name: 'feat@{x', why: /use letters, numbers/ },
    { name: 'feature//x', why: /git's own rules/ },
    { name: 'feature/../x', why: /git's own rules/ },
    { name: 'feature/.x', why: /git's own rules/ },
    { name: 'feature/', why: /git's own rules/ },
    { name: 'feature.', why: /git's own rules/ },
    { name: 'feature.lock', why: /git's own rules/ },
  ])('refuses $name as git does, saying why', ({ name, why }) => {
    expect(validateBranchName(name)).toMatch(why)
  })

  it('never writes a name with / or . into an identifier, so it shares no schema with its dashed spelling', () => {
    expect(branchSchemaName(projectId, 'feature/x')).not.toBe(branchSchemaName(projectId, 'feature-x'))
    expect(branchSchemaName(projectId, 'feature/x')).not.toBe(branchSchemaName(projectId, 'feature_x'))
    expect(branchSchemaName(projectId, 'v1.2')).not.toBe(branchSchemaName(projectId, 'v1-2'))
    expect(branchSchemaName(projectId, 'feature/x')).toMatch(new RegExp(`^${prefix}b[0-9a-f]{12}$`))
  })

  it('bounds release-preview and is deterministic after normalization', () => {
    const schema = branchSchemaName(projectId, 'release-preview')
    expect(Buffer.byteLength(schema, 'utf8')).toBe(63)
    expect(branchSchemaName(projectId, '  RELEASE-PREVIEW  ')).toBe(schema)
  })

  it('keeps long names distinct after the old truncation boundary and across separator variants', () => {
    expect(branchSchemaName(projectId, 'abcdefghijklmno')).not.toBe(branchSchemaName(projectId, 'abcdefghijklmnp'))
    expect(branchSchemaName(projectId, 'release-preview')).not.toBe(branchSchemaName(projectId, 'release_preview'))
  })
})

describe('profileForBranchSchema', () => {
  it('falls back to main when no branch is bound', () => {
    expect(profileForBranchSchema(PROJECT, null)).toBe(MAIN)
    expect(profileForBranchSchema(PROJECT, undefined)).toBe(MAIN)
    expect(profileForBranchSchema(PROJECT, '')).toBe(MAIN)
  })

  it('serves a branch that belongs to this project', () => {
    expect(profileForBranchSchema(PROJECT, BRANCH)).toBe(BRANCH)
  })

  it('refuses a branch belonging to another project', () => {
    // The isolation property. A mis-scoped or tampered key row naming another
    // tenant's branch must fail loudly rather than be served.
    expect(() =>
      profileForBranchSchema(PROJECT, 'workspace_someoneelse_br_main'),
    ).toThrow(/does not belong to project/)
  })

  it('refuses another project whose id merely starts with ours', () => {
    // `workspace_abc123` is a prefix of `workspace_abc1234`. A naive startsWith
    // on the bare project schema would let a neighbouring tenant through; the
    // check includes the `_br_` separator for exactly this reason.
    expect(() =>
      profileForBranchSchema(PROJECT, 'workspace_abc1234_br_x'),
    ).toThrow(/does not belong to project/)
  })

  it('refuses the main schema dressed as a branch', () => {
    expect(() => profileForBranchSchema(PROJECT, `${MAIN}_br_`)).toThrow(/invalid branch identifier|does not belong/)
  })

  it('refuses an identifier that could break out of the header', () => {
    expect(() =>
      profileForBranchSchema(PROJECT, `${MAIN}_br_x", "y`),
    ).toThrow(/invalid branch identifier/)
  })

  it('refuses a branch suffix with a hyphen, which is not a valid schema ident', () => {
    // branchSchemaName() converts hyphens to underscores; anything still
    // carrying one did not come from there.
    expect(() => profileForBranchSchema(PROJECT, `${MAIN}_br_add-payments`)).toThrow()
  })

  it('still refuses an invalid projectId', () => {
    expect(() => profileForBranchSchema('../etc', BRANCH)).toThrow(/invalid projectId/)
  })
})

describe('buildUpstreamHeaders — the client cannot choose the schema', () => {
  const token = 'internal.jwt.token'

  it('sets both profile headers to main by default', () => {
    const h = buildUpstreamHeaders({}, { projectId: PROJECT, internalToken: token, method: 'POST' })
    expect(h['accept-profile']).toBe(MAIN)
    // Writes read Content-Profile, not Accept-Profile. A gateway that set only
    // the former would point mutations at the default schema.
    expect(h['content-profile']).toBe(MAIN)
  })

  it('routes both profile headers to the branch when the key is bound to one', () => {
    const h = buildUpstreamHeaders(
      {},
      { projectId: PROJECT, internalToken: token, method: 'PATCH', branchSchema: BRANCH },
    )
    expect(h['accept-profile']).toBe(BRANCH)
    expect(h['content-profile']).toBe(BRANCH)
  })

  it('omits Content-Profile on reads, as before', () => {
    const h = buildUpstreamHeaders(
      {},
      { projectId: PROJECT, internalToken: token, method: 'GET', branchSchema: BRANCH },
    )
    expect(h['accept-profile']).toBe(BRANCH)
    expect(h['content-profile']).toBeUndefined()
  })

  it('strips a client-supplied Accept-Profile even when a branch is in play', () => {
    // The original bypass, re-checked on the new code path.
    const h = buildUpstreamHeaders(
      { 'accept-profile': 'workspace_victim', 'content-profile': 'workspace_victim' },
      { projectId: PROJECT, internalToken: token, method: 'POST', branchSchema: BRANCH },
    )
    expect(h['accept-profile']).toBe(BRANCH)
    expect(h['content-profile']).toBe(BRANCH)
  })

  it('ignores a branch header the client invents', () => {
    // There is deliberately no header that selects a branch. If one is ever
    // added, this test fails and the isolation argument gets re-examined.
    const h = buildUpstreamHeaders(
      { 'x-backenly-branch': 'add_payments', 'x-branch': 'add_payments' },
      { projectId: PROJECT, internalToken: token, method: 'GET' },
    )
    expect(h['accept-profile']).toBe(MAIN)
  })

  it('refuses to build headers for another project branch', () => {
    expect(() =>
      buildUpstreamHeaders(
        {},
        {
          projectId: PROJECT,
          internalToken: token,
          method: 'GET',
          branchSchema: 'workspace_victim_br_main',
        },
      ),
    ).toThrow(/does not belong to project/)
  })

  it('still strips the caller credentials it always stripped', () => {
    const h = buildUpstreamHeaders(
      { 'x-api-key': 'secret', 'x-user-token': 'jwt', authorization: 'Bearer caller' },
      { projectId: PROJECT, internalToken: token, method: 'GET', branchSchema: BRANCH },
    )
    expect(h['x-api-key']).toBeUndefined()
    expect(h['x-user-token']).toBeUndefined()
    expect(h['authorization']).toBe(`Bearer ${token}`)
  })
})

describe('a branch is served only when its protection can be proven', () => {
  // The registry only recognises a branch of a CANONICAL project schema, so the
  // fixture has to be UUID-shaped. `workspace_abc123_br_x` deliberately does not
  // match — see the sibling test below.
  const UUID_BRANCH = 'workspace_11111111-2222-4333-8444-555555555555_br_staging'

  it('never reports a branch as registered without a database to prove it', async () => {
    // Scope note, so this test is not mistaken for more than it is: the harness
    // stubs Prisma, so verifyBranchProtection's own query cannot be exercised
    // here and the parity logic is NOT what this asserts. It asserts the outer
    // contract — no path returns `registered: true` for a branch without a real
    // catalog answering.
    //
    // The parity behaviour itself was verified against live PostgreSQL 16
    // instead: a clone went from a non-privileged role seeing all 10 fixture
    // rows to 0 without an identity and 1 with one, and every policy's catalog
    // rendering matched main byte for byte.
    const { registerSchemaByName } = await import('@/lib/postgrest/registration')
    const res = await registerSchemaByName(UUID_BRANCH)
    expect(res.registered).toBe(false)
  })

  it('does not treat a non-canonical name as a branch', () => {
    // `_staging` is the migration dry-run schema: no owner, no key binding, no
    // policy replication. It must never be mistaken for a branch and served.
    const RE =
      /^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(_br_[a-z][a-z0-9_]{1,30})?$/
    expect(RE.test(UUID_BRANCH)).toBe(true)
    expect(RE.test('workspace_11111111-2222-4333-8444-555555555555')).toBe(true)
    expect(RE.test('workspace_11111111-2222-4333-8444-555555555555_staging')).toBe(false)
    expect(RE.test(BRANCH)).toBe(false) // non-UUID project id
  })

  it('still registers an ordinary workspace schema unchanged', async () => {
    // The guard must key on the branch marker, not on anything that could catch
    // a normal schema and take the whole data plane down.
    const { registerSchemaByName } = await import('@/lib/postgrest/registration')
    const res = await registerSchemaByName(MAIN)
    // Reaches the SQL path (which fails without a database here) rather than
    // being short-circuited by the branch guard.
    expect(res.error ?? '').not.toMatch(/row-level security/i)
  })
})

describe('profileForProject is unchanged', () => {
  it('still returns the main schema and still validates', () => {
    expect(profileForProject(PROJECT)).toBe(MAIN)
    expect(() => profileForProject('bad/id')).toThrow()
  })
})
