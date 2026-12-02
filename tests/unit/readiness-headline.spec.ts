/**
 * The Deploy page's readiness (report 86, rebuilt 2026-11-16): one line only
 * when every check that ran passed, checks that were skipped are not counted,
 * a failing warning is counted apart from what stops a publish, and each
 * failing check says where it is fixed.
 */
import { checkLines, checkName, fixPageFor, readinessSummary, stopsPublish, type HeadlineCheck } from '@/components/deploy/readiness-headline'

const pass: HeadlineCheck = { status: 'pass', severity: 'blocking' }
const skip: HeadlineCheck = { status: 'skip', severity: 'warning' }
const warn: HeadlineCheck = { status: 'fail', severity: 'warning' }
const block: HeadlineCheck = { status: 'fail', severity: 'blocking' }

it('says all pass only when every check that ran passed, and leaves skipped checks out', () => {
  const s = readinessSummary([pass, pass, skip])
  expect(s.allPass).toBe(true)
  expect(s.ran).toBe(2)
  expect(s.line).toBe('All 2 checks pass. Publishing runs them again.')
})

it('counts a failing warning, and does not call the section passing', () => {
  const s = readinessSummary([pass, pass, warn])
  expect(s.allPass).toBe(false)
  expect(s.line).toBe('')
  expect(s.warnings).toBe(1)
  expect(s.blocking).toBe(0)
  expect(s.othersLine).toBe('2 other checks pass.')
})

it('counts what stops a publish apart from warnings', () => {
  const s = readinessSummary([pass, warn, block, block])
  expect(s.blocking).toBe(2)
  expect(s.warnings).toBe(1)
  expect(stopsPublish(block)).toBe(true)
  expect(stopsPublish(warn)).toBe(false)
  // An auto-fixable check stops a publish until its fix is applied.
  expect(stopsPublish({ status: 'fail', severity: 'auto-fixable' })).toBe(true)
  expect(stopsPublish({ status: 'fail', severity: 'auto-fixable', fixApplied: true })).toBe(false)
})

it('links a failing check to the page where it is fixed, and names the server check plainly', () => {
  expect(fixPageFor('rls_applied')).toEqual({ path: 'database', label: 'Database' })
  expect(fixPageFor('webhook_security')).toEqual({ path: 'webhooks', label: 'Webhooks' })
  expect(fixPageFor('env_vars')).toBeNull()
  expect(checkName({ id: 'env_vars', name: 'Required environment variables' })).toBe('Server configuration')
})

// Production, 2026-12-01: "4 of 4 behavioral checks failed" showed four failure
// lines and nothing of the two checks that were skipped, which the agent's
// view of the same gate listed with their reasons.
it('shows every part of a failing check: what failed, what could not run, and what did not apply', () => {
  const lines = checkLines([
    '✗ RLS two-user isolation (user A inserts row → user B sees nothing): RLS isolation failure: user B can read user A\'s row (table: bookings)',
    '    ✗ User B (1234abcd…) returned 1 row(s) — should be 0',
    '✓ CRUD lifecycle (create → read → update → delete → post-delete read returns nothing)',
    '⚠ Row-event functions (a row change reaches each function that runs on it): Could not run: no database connection came free in time, on two tries.',
    '⏭ Webhook HMAC security (invalid signature → 401 rejection): No webhook function or webhook trigger is set up',
  ])
  expect(lines.failed).toEqual([
    'RLS two-user isolation (user A inserts row → user B sees nothing): RLS isolation failure: user B can read user A\'s row (table: bookings)',
    'User B (1234abcd…) returned 1 row(s) — should be 0',
  ])
  expect(lines.warnings).toEqual([
    'Row-event functions (a row change reaches each function that runs on it): Could not run: no database connection came free in time, on two tries.',
  ])
  expect(lines.notApplicable).toEqual([
    'Webhook HMAC security (invalid signature → 401 rejection): No webhook function or webhook trigger is set up',
  ])
})

it('keeps each kind of line to six', () => {
  const many = Array.from({ length: 9 }, (_, i) => `✗ check ${i}`)
  expect(checkLines(many).failed).toHaveLength(6)
})
