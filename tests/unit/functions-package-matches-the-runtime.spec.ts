/**
 * @backenly/functions on npm says and does what the runtime does
 * (field report, 2026-12-01, P7).
 *
 * A deployed function never loads packages/functions: the runner hands a route
 * module its own '@backenly/functions'. The package exists so code written to
 * that contract typechecks and runs in a test before it is deployed, which is
 * worth something only while it matches the runner. These read the runner, the
 * session contract and the token signer, and hold the package to them, so a
 * change made on one side alone fails here.
 */

import fs from 'fs'
import path from 'path'
import jwt from 'jsonwebtoken'
import { FUNCTION_DB_SESSION_SQL, SERVICE_DB_CLAIMS, functionDbClaims, functionSearchPath } from '@/lib/services/ai-functions/rls-aware-db'
import * as pkg from '../../packages/functions/src/runtime'
import * as local from '../../packages/functions/src/local'

const read = (file: string) => fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8')

describe('@backenly/functions (packages/functions) matches the runtime', () => {
  it('exports what the runner hands a route module, in its order', () => {
    const runner = read('lib/services/ai-functions/isolation/function-runner.cjs')
    const functionsModule = runner.slice(runner.indexOf('function makeFunctionsModule('))
    const given = [...functionsModule.slice(0, functionsModule.indexOf('})')).matchAll(/^\s+([a-zA-Z]+)[:,]/gm)].map((m) => m[1])
    expect(given).toEqual(['db', 'asService', 'verifyToken', 'isAdminRequest', 'createSession', 'Response', 'Request', 'Headers'])
    const index = read('packages/functions/src/index.ts')
    expect([...index.matchAll(/^export (?:const|function) ([A-Za-z]+)/gm)].map((m) => m[1])).toEqual(given)
  })

  it('opens each transaction with the statement the runtime sends, bound to the same claims', () => {
    expect(pkg.SESSION_SQL).toBe(FUNCTION_DB_SESSION_SQL)
    const identities: pkg.Identity[] = [
      { userId: null, isServiceRole: false },
      { userId: 'u1', isServiceRole: false },
      { userId: 'u1', isServiceRole: false, userRole: 'user' },
      { userId: '42', isServiceRole: false, userRole: 'admin' },
      { userId: null, isServiceRole: true },
    ]
    for (const identity of identities) expect(pkg.sessionParams(identity)).toEqual(functionDbClaims(identity))
    expect(pkg.sessionParams(pkg.SERVICE_ROLE)).toEqual([...SERVICE_DB_CLAIMS])
    expect(pkg.sessionParams(pkg.ANONYMOUS)).toEqual(functionDbClaims({ userId: null, isServiceRole: false }))
    expect(pkg.searchPathFor('workspace_abc123')).toBe(functionSearchPath('workspace_abc123'))
  })

  it('reads the caller from a token as the runtime does, its id under userId', () => {
    const runner = read('lib/services/ai-functions/route-module-runner.ts')
    expect(runner).toContain("realJwt().verify(token, auth.jwtSecret, { algorithms: ['HS256'] })")
    expect(runner).toContain('const userId = payload?.sub ?? payload?.userId ?? payload?.user_id ?? payload?.id ?? null')
    expect(read('server/lib/end-user-identity.ts')).toContain("return { userId: String(payload.userId), role: payload.role ?? 'user' }")
  })

  it('logs the lines a deployed run logs', () => {
    expect(read('lib/services/ai-functions/route-module-runner.ts')).toContain(`'${pkg.AS_SERVICE_NOTE}'`)
    expect(read('lib/services/ai-functions/isolation/function-runner.cjs')).toContain(
      'logs.push(`Backenly: createSession signed in end user ${who}.`)',
    )
    expect(pkg.sessionLogLine('u1')).toBe('Backenly: createSession signed in end user u1.')
  })

  it('signs the claims sign-in signs, for as long, with no sub', () => {
    const session = read('lib/auth/end-user-session.ts')
    const signer = session.slice(session.indexOf('export function signEndUserToken('))
    const payload = signer.slice(signer.indexOf('jwt.sign(\n'), signer.indexOf('endUserTokenSecret('))
    expect([...payload.matchAll(/^\s+(?:\.\.\.)?([a-zA-Z]+)[(:,]/gm)].map((m) => m[1])).toEqual([
      'userId',
      'email',
      'projectId',
      'role',
      'jti',
      'endUserTokenClaims',
    ])
    expect(session).toContain("export const END_USER_TOKEN_LIFETIME = '7d'")
    expect(read('lib/branches/auth-environment.ts')).toContain('return branch ? { br: branch.id } : {}')

    local.configure({ databaseUrl: 'postgresql://localhost:1/never', schema: 'app', jwtSecret: 'a-pin-test-secret', projectId: 'p1' })
    const token = local.signToken({ userId: 'u1', email: 'u1@example.com' })
    const claims = jwt.verify(token, 'a-pin-test-secret', { algorithms: ['HS256'] }) as Record<string, unknown>
    expect(Object.keys(claims).sort()).toEqual(['email', 'exp', 'iat', 'jti', 'projectId', 'role', 'userId'])
    expect([claims.userId, claims.email, claims.projectId, claims.role]).toEqual(['u1', 'u1@example.com', 'p1', 'user'])
    expect((claims.exp as number) - (claims.iat as number)).toBe(7 * 24 * 60 * 60)
    expect(pkg.verifyToken(token)).toEqual(claims)
  })
})
