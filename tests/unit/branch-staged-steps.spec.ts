/**
 * What a person approves when a branch carries row security and function code
 * (field report P3), in the parts that need no database: the digest a merge's
 * approval is pinned to, the order a merge replays steps in, and the lines a
 * card shows for a staged step or a change parked on a protected production.
 * The database side (staging, the merge, the wait) is pinned in
 * tests/integration/branch-staged-rls-and-functions.spec.ts.
 */

import {
  inReplayOrder,
  ruleRole,
  stepDigest,
  stepKindOf,
  stepLabel,
  stepLines,
  type StepShown,
} from '@/lib/branches/staged-steps'
import { liveChangeMessage, liveChangeRequest } from '@/lib/branches/live-change-request'

const OWNER = "owner_id::text = backenly_jwt_claim('sub')"

describe('the digest an approved merge is pinned to', () => {
  it('is the same for the same call however its keys were ordered or left undefined', () => {
    const a = stepDigest('set_rls', { tableName: 'orders', select: { using: 'true' }, update: { using: OWNER, check: OWNER } })
    const b = stepDigest('set_rls', { update: { check: OWNER, using: OWNER }, select: { using: 'true' }, tableName: 'orders', delete: undefined })
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it('differs when any argument differs, or when the same arguments go to another tool', () => {
    const base = { tableName: 'orders', select: { using: 'true' } }
    expect(stepDigest('set_rls', base)).not.toBe(stepDigest('set_rls', { ...base, select: { using: 'false' } }))
    expect(stepDigest('set_rls', base)).not.toBe(stepDigest('add_rls', base))
    expect(stepDigest('deploy_function_code', { name: 'f', trigger: 'manual', code: 'return 1' }))
      .not.toBe(stepDigest('deploy_function_code', { name: 'f', trigger: 'manual', code: 'return 2' }))
  })
})

describe('the order a merge replays staged steps in', () => {
  it('is row security first, then functions, each in the order staged', () => {
    const steps = [
      { seq: 1, kind: 'function' as const },
      { seq: 2, kind: 'rls' as const },
      { seq: 3, kind: 'function' as const },
      { seq: 4, kind: 'rls' as const },
    ]
    expect(inReplayOrder(steps).map((s) => s.seq)).toEqual([2, 4, 1, 3])
  })
})

describe('the tools a branch stages', () => {
  it('are set_rls, add_rls and deploy_code, looked up by their own names only', () => {
    expect(stepKindOf('set_rls')).toBe('rls')
    expect(stepKindOf('add_rls')).toBe('rls')
    expect(stepKindOf('deploy_function_code')).toBe('function')
    // No branch form: a branchId on these stages nothing.
    expect(stepKindOf('generate_function')).toBeNull()
    expect(stepKindOf('create_cron_job')).toBeNull()
    // Never an inherited property of the lookup table.
    expect(stepKindOf('toString')).toBeNull()
    expect(stepKindOf('constructor')).toBeNull()
  })
})

describe('who a rule is written for', () => {
  it('reads every name SET_PERMISSION takes for signed-out callers as anon', () => {
    for (const role of ['anon', 'anonymous', 'public', ' Public ']) expect(ruleRole(role)).toBe('anon')
    for (const role of ['authenticated', '', undefined, 7]) expect(ruleRole(role)).toBeUndefined()
  })
})

describe('the lines a merge card lists for a staged step', () => {
  it('gives each set_rls command its USING and WITH CHECK as sent', () => {
    const shown: StepShown = {
      kind: 'rls',
      table: 'orders',
      rules: [
        { command: 'SELECT', using: 'true', check: null },
        { command: 'UPDATE', using: OWNER, check: OWNER },
      ],
    }
    expect(stepLabel({ shown })).toBe('row security on orders (SELECT, UPDATE)')
    expect(stepLines({ shown })).toEqual([
      'row security on orders, SELECT: USING (true)',
      `row security on orders, UPDATE: USING (${OWNER}) WITH CHECK (${OWNER})`,
    ])
  })

  it('says a rule for signed-out callers is one', () => {
    const shown: StepShown = { kind: 'rls', table: 'posts', role: 'anon', rules: [{ command: 'SELECT', using: 'published', check: null }] }
    expect(stepLines({ shown })).toEqual(['row security on posts, SELECT for signed-out callers: USING (published)'])
  })

  it('names an add_rls template and lists what it installed on the branch', () => {
    const shown: StepShown = {
      kind: 'rls',
      table: 'notes',
      template: 'admin_only',
      rules: [{ command: 'ALL', using: "backenly_jwt_claim('role') = 'admin'", check: null }],
    }
    expect(stepLabel({ shown })).toBe('row security on notes (the admin_only template)')
    expect(stepLines({ shown })).toEqual([
      'row security on notes: the admin_only template, as it installed on the branch:',
      "  ALL: USING (backenly_jwt_claim('role') = 'admin')",
    ])
  })

  it('shows a function by its name, trigger, code digest and size, never its code', () => {
    const shown: StepShown = {
      kind: 'function',
      name: 'notify-owner',
      trigger: 'on_update',
      table: 'orders',
      method: null,
      columns: ['status'],
      codeSha256: 'a'.repeat(64),
      codeBytes: 120,
      replaces: true,
    }
    expect(stepLabel({ shown })).toBe('function notify-owner (on_update on orders, when status changes)')
    expect(stepLines({ shown })).toEqual([
      `function notify-owner (on_update on orders, when status changes, replaces the code production runs now): code sha256 ${'a'.repeat(64)}, 120 bytes`,
    ])
  })
})

describe('the card of a change parked on a protected production', () => {
  it('lists a set_rls exactly as sent, and says who it is written for', async () => {
    const card = await liveChangeRequest('p1', 'set_rls', { tableName: 'posts', select: { using: 'published' }, role: 'public' })
    expect(card.target).toBe('Set row security on posts in production (SELECT)')
    expect(card.lines).toEqual(['row security on posts, SELECT for signed-out callers: USING (published)'])
    expect(liveChangeMessage(card, 'open posts to visitors')).toBe(
      `Requested by an agent: ${card.target}. ${card.prose} The agent wrote: “open posts to visitors”. ` +
        'These will be applied to production, in order:\n  row security on posts, SELECT for signed-out callers: USING (published)',
    )
  })

  it('says a scheduled job\'s code is not written yet, and lists nothing as if it were', async () => {
    const card = await liveChangeRequest('p1', 'create_cron_job', { description: 'purge expired sessions', schedule: 'every day at 4am' })
    expect(card.target).toBe("Schedule a job in production (every day at 4am), its code written by Backenly's model")
    expect(card.prose).toContain('The code is not written yet')
    expect(card.prose).toContain('“purge expired sessions”')
    expect(card.lines).toEqual([])
  })

  it('says the same of a function Backenly\'s model would write', async () => {
    const card = await liveChangeRequest('p1', 'generate_function', { name: 'greet', description: 'Greet new users', trigger: 'on_signup' })
    expect(card.target).toBe("Create function greet in production (on_signup), its code written by Backenly's model")
    expect(card.prose).toContain('The code is not written yet')
    expect(card.lines).toEqual([])
  })
})
