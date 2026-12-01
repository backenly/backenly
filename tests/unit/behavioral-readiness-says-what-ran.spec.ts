/**
 * Readiness says what the behavioral checks established, and nothing more.
 *
 * Production, 2026-12-01: a project on its own database could not publish.
 * Its four database checks starved the project's pool of two connections, and
 * one platform timeout reached the Deploy page as three different errors (one
 * of them Prisma's own text, naming the ORM call and the pool size) under
 * "4 of 4 behavioral checks failed — backend does not behave correctly", on a
 * backend that had served its traffic that day without one error.
 *
 * The pool itself is pinned in tests/integration/readiness-checks-hold-one-connection.spec.ts.
 * This pins the words: a check that could not get a database connection is
 * not a failure and does not stop a publish; a failure names the checks that
 * failed; every check is listed, the ones that did not apply included.
 */
import { Prisma } from '@prisma/client'
import { CHECK_NAMES, isDatabaseBusy, type BehavioralCheck } from '@/lib/ai/behavioral-verifier'
import { behavioralReadiness } from '@/lib/deployment/readiness-scorer'
import { DatabaseBusyError } from '@/lib/data-plane/database-registry'
import { stopsPublish } from '@/components/deploy/readiness-headline'

type Id = keyof typeof CHECK_NAMES

const passed = (id: Id): BehavioralCheck => ({ id, name: CHECK_NAMES[id], passed: true, skipped: false, details: [] })
const failed = (id: Id, error: string, details: string[] = []): BehavioralCheck => ({
  id, name: CHECK_NAMES[id], passed: false, skipped: false, error, details,
})
const notApplicable = (id: Id, skipReason: string): BehavioralCheck => ({
  id, name: CHECK_NAMES[id], passed: false, skipped: true, skipReason, details: [],
})
const busy = (id: Id): BehavioralCheck => ({
  id,
  name: CHECK_NAMES[id],
  passed: false,
  skipped: true,
  notRun: 'database_busy',
  skipReason: 'Could not run: no database connection came free in time, on two tries.',
  details: [],
})

const noWebhook = notApplicable('webhook_hmac', 'No webhook function or webhook trigger is set up')
const noHttp = notApplicable('live_api_endpoints', 'HTTP test skipped — server unreachable from itself (self-request timeout)')

describe('a check that could not get a database connection', () => {
  const row = behavioralReadiness({
    checks: [busy('crud_lifecycle'), busy('auth_flow'), busy('rls_isolation'), busy('trigger_execution'), noWebhook, noHttp],
  })

  it('is a warning that does not stop a publish', () => {
    expect(row).toMatchObject({ id: 'behavioral_verification', status: 'fail', severity: 'warning' })
    expect(stopsPublish(row)).toBe(false)
  })

  it('says it could not run, and blames nothing on the backend', () => {
    expect(row.message).toMatch(/^4 behavioral checks could not run: no database connection came free in time\./)
    expect(row.message).toMatch(/not a fault in the backend/)
    expect(row.message).not.toMatch(/does not behave correctly/)
  })

  it('lists each one, and each check that did not apply, with its reason', () => {
    expect(row.details).toEqual([
      `⚠ ${CHECK_NAMES.crud_lifecycle}: Could not run: no database connection came free in time, on two tries.`,
      `⚠ ${CHECK_NAMES.auth_flow}: Could not run: no database connection came free in time, on two tries.`,
      `⚠ ${CHECK_NAMES.rls_isolation}: Could not run: no database connection came free in time, on two tries.`,
      `⚠ ${CHECK_NAMES.trigger_execution}: Could not run: no database connection came free in time, on two tries.`,
      `⏭ ${CHECK_NAMES.webhook_hmac}: No webhook function or webhook trigger is set up`,
      `⏭ ${CHECK_NAMES.live_api_endpoints}: HTTP test skipped — server unreachable from itself (self-request timeout)`,
    ])
  })

  it('counts the ones that passed beside it', () => {
    const partly = behavioralReadiness({
      checks: [passed('crud_lifecycle'), passed('auth_flow'), busy('rls_isolation'), busy('trigger_execution'), noWebhook, noHttp],
    })
    expect(partly).toMatchObject({ status: 'fail', severity: 'warning' })
    expect(partly.message).toMatch(/^2 behavioral checks could not run: .* 2 others passed\./)
  })
})

describe('a check that ran and failed', () => {
  const row = behavioralReadiness({
    checks: [
      passed('crud_lifecycle'),
      passed('auth_flow'),
      failed('rls_isolation', "RLS isolation failure: user B can read user A's row (table: bookings)", [
        '✓ User A (aaaaaaaa…) inserted a row into "bookings"',
        '✗ User B (bbbbbbbb…) returned 1 row(s) — should be 0',
      ]),
      busy('trigger_execution'),
      noWebhook,
      noHttp,
    ],
  })

  it('stops a publish, and names the check that failed', () => {
    expect(row).toMatchObject({ status: 'fail', severity: 'blocking' })
    expect(stopsPublish(row)).toBe(true)
    expect(row.message).toBe(
      '1 of 3 behavioral checks failed: RLS two-user isolation; 1 could not run ' +
        '(no database connection came free in time, which is not a fault in the backend)',
    )
  })

  it('lists what failed first, then what passed, could not run, and did not apply', () => {
    expect(row.details).toEqual([
      `✗ ${CHECK_NAMES.rls_isolation}: RLS isolation failure: user B can read user A's row (table: bookings)`,
      '    ✗ User B (bbbbbbbb…) returned 1 row(s) — should be 0',
      `✓ ${CHECK_NAMES.crud_lifecycle}`,
      `✓ ${CHECK_NAMES.auth_flow}`,
      `⚠ ${CHECK_NAMES.trigger_execution}: Could not run: no database connection came free in time, on two tries.`,
      `⏭ ${CHECK_NAMES.webhook_hmac}: No webhook function or webhook trigger is set up`,
      `⏭ ${CHECK_NAMES.live_api_endpoints}: HTTP test skipped — server unreachable from itself (self-request timeout)`,
    ])
  })
})

describe('checks that all ran and passed, or did not apply', () => {
  it('pass, saying how many did not apply', () => {
    const row = behavioralReadiness({
      checks: [passed('crud_lifecycle'), passed('auth_flow'), passed('rls_isolation'), passed('trigger_execution'), noWebhook, noHttp],
    })
    expect(row).toMatchObject({ status: 'pass', severity: 'blocking' })
    expect(row.message).toBe('All 4 behavioral checks passed (2 skipped — not applicable)')
  })

  it('are skipped when none applied', () => {
    const row = behavioralReadiness({
      checks: [notApplicable('crud_lifecycle', 'No application tables exist yet to exercise a CRUD lifecycle against.'), noWebhook],
    })
    expect(row).toMatchObject({ status: 'skip', severity: 'warning' })
  })
})

describe('what counts as no database connection coming free', () => {
  const known = (code: string, message: string) =>
    new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test' })

  it("is Prisma's pool timeout, a transaction that could not start in time, this server's cap, and PostgreSQL's own refusal", () => {
    expect(isDatabaseBusy(known('P2024', 'Timed out fetching a new connection from the connection pool.'))).toBe(true)
    expect(isDatabaseBusy(known('P2028', 'Transaction API error: Unable to start a transaction in the given time.'))).toBe(true)
    expect(isDatabaseBusy(new DatabaseBusyError('connections to project databases in ap-south-1', 60))).toBe(true)
    expect(isDatabaseBusy(Object.assign(new Error('Raw query failed. Code: `53300`. Message: `sorry, too many clients already`'), {}))).toBe(true)
  })

  it('is not a transaction that had its connection and then expired, nor any other error', () => {
    expect(isDatabaseBusy(known('P2028', 'Transaction API error: Transaction already closed: the timeout for this transaction was 30000 ms.'))).toBe(false)
    expect(isDatabaseBusy(known('P2002', 'Unique constraint failed on the fields: (`email`)'))).toBe(false)
    expect(isDatabaseBusy(new Error('Raw query failed. Code: `42501`. Message: `permission denied for table bookings`'))).toBe(false)
    expect(isDatabaseBusy(new Error('fetch failed'))).toBe(false)
    expect(isDatabaseBusy(null)).toBe(false)
    expect(isDatabaseBusy('P2024')).toBe(false)
  })
})
