/**
 * The parity gate's own logic: what it refuses to start with, and how it
 * decides that a release or a restore left a project's grants and policies as
 * they were. The checks it drives against a deployment are the deployment's;
 * these are the gate's.
 */

import { diffSnapshots, normalizeAcl, parseArgs, tokenClaims, type SecuritySnapshot } from '../../scripts/qualify-parity'

const env = {
  BACKENLY_PARITY_SERVICE_KEY: 'svc_live_x',
  BACKENLY_PARITY_PUBLIC_KEY: 'proj_live_x',
  BACKENLY_PARITY_DATABASE_URL: 'postgresql://u:p@db.example.test/x',
}

describe('parseArgs', () => {
  it('takes a run with its defaults', () => {
    const args = parseArgs(['--api', 'https://staging.example.test/', '--project', 'p1'], env)
    expect(args).toMatchObject({ mode: 'run', api: 'https://staging.example.test', project: 'p1', bucket: 'parity', skipLinkExpiry: false, codeEmail: null })
  })

  it('takes keys and the database URL from the environment only', () => {
    expect(() => parseArgs(['--api', 'https://a.test', '--project', 'p', '--service-key', 'svc'], env)).toThrow(/environment only/)
    expect(() => parseArgs(['--api', 'https://a.test', '--project', 'p'], { ...env, BACKENLY_PARITY_SERVICE_KEY: undefined })).toThrow(/SERVICE_KEY/)
    expect(() => parseArgs(['--snapshot', 'a.json'], { ...env, BACKENLY_PARITY_DATABASE_URL: undefined })).toThrow(/DATABASE_URL/)
  })

  it('needs only the database URL to snapshot or compare', () => {
    expect(parseArgs(['--snapshot', 'before.json'], { BACKENLY_PARITY_DATABASE_URL: 'postgresql://x' })).toMatchObject({ mode: 'snapshot', file: 'before.json' })
    expect(parseArgs(['--compare', 'before.json'], { BACKENLY_PARITY_DATABASE_URL: 'postgresql://x' })).toMatchObject({ mode: 'compare' })
    expect(() => parseArgs(['--snapshot', 'a', '--compare', 'b'], env)).toThrow(/separate/)
  })

  it('refuses an unknown flag, a bad bucket and a bad --connect', () => {
    expect(() => parseArgs(['--api', 'https://a.test', '--project', 'p', '--bogus'], env)).toThrow(/unknown flag/)
    expect(() => parseArgs(['--api', 'https://a.test', '--project', 'p', '--bucket', '../x'], env)).toThrow(/bucket/)
    expect(() => parseArgs(['--api', 'https://a.test', '--project', 'p', '--connect', 'nohost'], env)).toThrow(/host=target/)
    expect(parseArgs(['--api', 'https://a.test', '--project', 'p', '--connect', 'A.test=lb.example'], env).connect).toEqual({ 'a.test': 'lb.example' })
  })
})

describe('normalizeAcl', () => {
  it('drops the grantor and sorts, so a restore granting again as another role reads the same', () => {
    expect(normalizeAcl(['authenticated=r/rdsadmin', 'anon=r/bkn_own_1'])).toEqual(['anon=r', 'authenticated=r'])
    expect(normalizeAcl(null)).toEqual([])
  })
})

describe('diffSnapshots', () => {
  const base: SecuritySnapshot = {
    schema: 'workspace_p',
    takenAt: '2026-12-02T00:00:00Z',
    schemaAcl: ['authenticated=U'],
    relations: [
      { name: 'notes', kind: 'r', owner: 'bkn_own_1', rls: true, force: false, acl: ['authenticated=ar'] },
      { name: '_backenly_meta', kind: 'r', owner: 'app', rls: true, force: false, acl: [] },
    ],
    columnAcls: [],
    policies: [{ table: 'notes', name: 'own', permissive: 'PERMISSIVE', roles: ['authenticated'], cmd: 'SELECT', qual: '(owner = x)', withCheck: null }],
    functions: [
      { signature: 'claim(p_slot integer)', owner: 'bkn_own_1', definer: true, acl: ['authenticated=X'], config: [] },
      { signature: 'backenly_jwt_claim(name text)', owner: 'app', definer: false, acl: ['=X'], config: [] },
    ],
    defaults: [],
  }
  const clone = (): SecuritySnapshot => JSON.parse(JSON.stringify(base))

  it('finds nothing when nothing changed', () => {
    expect(diffSnapshots(base, clone())).toEqual({ own: [], backenly: [] })
  })

  it("fails on a widened grant, a lost policy or a changed function owner of the project's own", () => {
    const after = clone()
    after.relations[0].acl = ['anon=r', 'authenticated=ar']
    after.policies = []
    after.functions[0].owner = 'backenly_app'
    const diff = diffSnapshots(base, after)
    expect(diff.own).toHaveLength(3)
    expect(diff.own.join('\n')).toMatch(/relation notes/)
    expect(diff.own.join('\n')).toMatch(/policy notes\.own: gone/)
    expect(diff.own.join('\n')).toMatch(/function claim/)
  })

  it("reports Backenly's own objects apart, without failing on them", () => {
    const after = clone()
    after.functions[1].acl = ['anon=X', 'authenticated=X']
    after.relations[1].acl = ['app=arwd']
    const diff = diffSnapshots(base, after)
    expect(diff.own).toEqual([])
    expect(diff.backenly).toHaveLength(2)
  })

  it('compares only what `only` accepts, and sees a new object of the project as a change', () => {
    const after = clone()
    after.relations.push({ name: 'later', kind: 'r', owner: 'bkn_own_1', rls: false, force: false, acl: [] })
    expect(diffSnapshots(base, after, (n) => n !== 'later').own).toEqual([])
    expect(diffSnapshots(base, after).own).toEqual([expect.stringMatching(/relation later: new/)])
  })
})

describe('tokenClaims', () => {
  it('reads a JWT payload without verifying it', () => {
    const payload = Buffer.from(JSON.stringify({ sub: 'u1', session_id: 's1' })).toString('base64url')
    expect(tokenClaims(`h.${payload}.sig`)).toEqual({ sub: 'u1', session_id: 's1' })
    expect(() => tokenClaims('nope')).toThrow(/JWT/)
  })
})
