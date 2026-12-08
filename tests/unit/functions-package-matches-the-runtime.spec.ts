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
import { ACCESS_TOKEN_LIFETIME_SECONDS, sessionClaimsOf, type AuthMethod } from '@/lib/auth/end-user-sessions'
import { jwtClaimsJson } from '@/lib/services/rls-session'
import * as pkg from '../../packages/functions/src/runtime'
import * as local from '../../packages/functions/src/local'

const read = (file: string) => fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8')
/** The lines of `text` from the one starting with `from` up to (not including) the one starting with `to`, each trimmed. */
const lines = (text: string, from: string, to: string) => {
  const start = text.indexOf(from)
  expect(start).toBeGreaterThanOrEqual(0)
  const end = text.indexOf(to, start + from.length)
  expect(end).toBeGreaterThan(start)
  return text.slice(start, end).split('\n').map((line) => line.trim()).filter(Boolean)
}
const SESSION = {
  sub: 'u1',
  session_id: '6f1c2a0e-3b4d-4c5e-8f90-1a2b3c4d5e6f',
  amr: [{ method: 'otp' as AuthMethod, timestamp: 1765000000 }],
  aal: 'aal1' as const,
  auth_time: 1765000000,
}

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
      // A signed-in end user: their address, session and token times reach SQL as a REST request's do.
      { userId: 'u1', isServiceRole: false, userRole: 'user', email: 'u1@example.com', session: SESSION, iat: 1765000000, exp: 1765604800 },
      { userId: 'u1', isServiceRole: false, userRole: 'user', email: null, session: null, iat: 1765000000, exp: 1765604800 },
      // None of it for anyone else.
      { userId: null, isServiceRole: false, email: 'nobody@example.com', session: SESSION, iat: 1, exp: 2 },
      { userId: null, isServiceRole: true, email: 'service@example.com', session: SESSION, iat: 1, exp: 2 },
    ]
    for (const identity of identities) {
      expect(pkg.sessionParams(identity)).toEqual(functionDbClaims(identity))
      expect(pkg.claimsJson(identity)).toBe(jwtClaimsJson(identity))
    }
    expect(pkg.sessionParams(pkg.SERVICE_ROLE)).toEqual([...SERVICE_DB_CLAIMS])
    expect(pkg.sessionParams(pkg.ANONYMOUS)).toEqual(functionDbClaims({ userId: null, isServiceRole: false }))
    expect(pkg.searchPathFor('workspace_abc123')).toBe(functionSearchPath('workspace_abc123'))
  })

  it('reads the caller from a token as the runtime does, its id under userId', () => {
    const runner = read('lib/services/ai-functions/route-module-runner.ts')
    expect(runner).toContain("realJwt().verify(token, auth.jwtSecret, { algorithms: ['HS256'] })")
    expect(runner).toContain('const userId = payload?.sub ?? payload?.userId ?? payload?.user_id ?? payload?.id ?? null')
    // An end user's session: who, their role, address, session and token times, as every data door reads them.
    expect(lines(read('server/lib/end-user-identity.ts'), 'return {\n    userId: String(payload.userId),', '\n}\n')).toEqual([
      'return {',
      'userId: String(payload.userId),',
      "role: payload.role ?? 'user',",
      'session: verdict.claims,',
      "email: typeof payload.email === 'string' ? payload.email : null,",
      "iat: typeof payload.iat === 'number' ? payload.iat : null,",
      "exp: typeof payload.exp === 'number' ? payload.exp : null,",
      '}',
    ])
    expect(lines(runner, 'return {\n      userId: endUser.userId,', '\n  }\n')).toEqual([
      'return {',
      'userId: endUser.userId,',
      'isServiceRole: false,',
      'userRole: endUser.role,',
      'email: endUser.email ?? null,',
      'session: endUser.session ?? null,',
      'iat: endUser.iat ?? null,',
      'exp: endUser.exp ?? null,',
      '}',
    ])
    // Whom the resolver refuses without reading the database, as the package refuses them: another project's
    // token, one without a user, a typed token (a realtime ticket), another environment's (a preview branch's).
    // rejected() also tells the door, so a data route can answer 401, and still returns no caller.
    const identity = read('server/lib/end-user-identity.ts')
    expect(identity).toContain(
      'const rejected = (cause: unknown): null => {\n    caller.onTokenRejected?.(userTokenRejection(cause))\n    return null\n  }',
    )
    expect(identity).toContain('if (payload?.projectId !== projectId || !payload.userId) return rejected(null)')
    expect(identity).toContain('if (payload.typ !== undefined) return rejected(null)')
    expect(identity).toContain('if ((payload.br ?? null) !== (branch?.id ?? null)) return rejected(null)')
    // verifyToken: a token without a project claim on its signature alone, one naming the project only when live.
    expect(runner).toContain(
      "if (typeof (payload as { projectId?: unknown }).projectId !== 'string') {\n      answers.push({ token, verifies: Promise.resolve(true) })",
    )
    expect(runner).toContain(
      "verifies: liveSession(projectId, token, sessions, { countActivity: false }).then((endUser) => !!endUser && endUser !== 'blocked'),",
    )

    // The same token reads as the same caller here, with the claims the runtime would set.
    local.configure({ databaseUrl: 'postgresql://localhost:1/never', schema: 'app', jwtSecret: 'a-pin-test-secret', projectId: 'p1' })
    const token = local.signToken({ userId: 'u1', email: 'u1@example.com' }, { method: 'otp' })
    const payload = jwt.verify(token, 'a-pin-test-secret', { algorithms: ['HS256'] }) as any
    const runtimeIdentity = {
      userId: String(payload.userId),
      isServiceRole: false,
      userRole: payload.role ?? 'user',
      session: sessionClaimsOf(payload),
      email: typeof payload.email === 'string' ? payload.email : null,
      iat: typeof payload.iat === 'number' ? payload.iat : null,
      exp: typeof payload.exp === 'number' ? payload.exp : null,
    }
    expect(runtimeIdentity.session).not.toBeNull()
    expect(pkg.tokenIdentity(token)).toEqual(runtimeIdentity)
    expect(pkg.claimsJson(pkg.tokenIdentity(token))).toBe(jwtClaimsJson(runtimeIdentity))

    // Session claims read alike, whole, malformed or absent.
    const payloads = [
      payload,
      { ...payload, sub: undefined },
      { ...payload, session_id: 'not-a-uuid' },
      { ...payload, amr: [] },
      { ...payload, amr: [{ method: 'otp' }, { method: 'password', timestamp: 5 }] },
      { ...payload, auth_time: '1765000000' },
      { ...payload, session_id: undefined },
      { ...payload, sub: '', userId: '' },
    ]
    for (const p of payloads) expect(pkg.sessionClaimsOf(p)).toEqual(sessionClaimsOf(p))

    // A realtime ticket for the same user is nobody here too, and verifyToken answers null for it.
    const ticket = jwt.sign({ typ: 'sse', projectId: 'p1', userId: 'u1', role: null }, 'a-pin-test-secret', { expiresIn: '60s' })
    expect(pkg.tokenIdentity(ticket)).toEqual(pkg.ANONYMOUS)
    expect(pkg.verifyToken(ticket)).toBeNull()
  })

  it('logs the lines a deployed run logs', () => {
    expect(read('lib/services/ai-functions/route-module-runner.ts')).toContain(`'${pkg.AS_SERVICE_NOTE}'`)
    expect(read('lib/services/ai-functions/isolation/function-runner.cjs')).toContain(
      'logs.push(`Backenly: createSession signed in end user ${who}.`)',
    )
    expect(pkg.sessionLogLine('u1')).toBe('Backenly: createSession signed in end user u1.')
  })

  it("signs the claims sign-in signs a session's first token with, for as long", () => {
    // Every sign-in starts a session (startSessionFor), whose first token is signSessionToken's.
    const sessions = read('lib/auth/end-user-sessions.ts')
    const signer = sessions.slice(sessions.indexOf('export function signSessionToken('))
    expect(lines(signer, 'return jwt.sign(', 'input.secret,')).toEqual([
      'return jwt.sign(',
      '{',
      'userId: input.user.id,',
      'email: input.user.email,',
      'projectId: input.projectId,',
      "role: input.user.role ?? 'user',",
      'jti: input.jti,',
      '...(input.extraClaims ?? {}),',
      '...input.claims,',
      '},',
    ])
    expect(lines(sessions, 'const claims: SessionClaims = {', '\n  const token = signSessionToken(')).toEqual([
      'const claims: SessionClaims = {',
      'sub: String(input.user.id),',
      'session_id: row.id,',
      'amr: [{ method: input.method, timestamp: authTime }],',
      "aal: 'aal1',",
      'auth_time: authTime,',
      '}',
    ])
    expect(ACCESS_TOKEN_LIFETIME_SECONDS).toBe(7 * 24 * 60 * 60)
    // A function's createSession records the method 'custom'.
    expect(lines(read('lib/auth/end-user-session.ts'), 'const { token } = await startSessionFor({\n    projectId,', '})')).toContain(
      "method: 'custom',",
    )
    expect(read('lib/branches/auth-environment.ts')).toContain('return branch ? { br: branch.id } : {}')

    local.configure({ databaseUrl: 'postgresql://localhost:1/never', schema: 'app', jwtSecret: 'a-pin-test-secret', projectId: 'p1' })
    const token = local.signToken({ userId: 'u1', email: 'u1@example.com' })
    const claims = jwt.verify(token, 'a-pin-test-secret', { algorithms: ['HS256'] }) as Record<string, any>
    expect(Object.keys(claims)).toEqual([
      'userId', 'email', 'projectId', 'role', 'jti', 'sub', 'session_id', 'amr', 'aal', 'auth_time', 'iat', 'exp',
    ])
    expect([claims.userId, claims.email, claims.projectId, claims.role, claims.sub]).toEqual(['u1', 'u1@example.com', 'p1', 'user', 'u1'])
    expect(sessionClaimsOf(claims)).toEqual({
      sub: 'u1',
      session_id: claims.session_id,
      amr: [{ method: 'password', timestamp: claims.auth_time }],
      aal: 'aal1',
      auth_time: claims.auth_time,
    })
    expect(claims.exp - claims.iat).toBe(ACCESS_TOKEN_LIFETIME_SECONDS)
    expect(pkg.verifyToken(token)).toEqual(claims)
    expect(pkg.AUTH_METHODS).toEqual(['password', 'otp', 'oauth', 'recovery', 'custom'])
    expect(sessions).toContain("export type AuthMethod = 'password' | 'otp' | 'oauth' | 'recovery' | 'custom'")
  })
})
