// A test written against '@backenly/functions/local', typechecked with the
// route module beside it by test/package.test.mjs.
import { configure, signToken, asCaller, close, type Caller, type LocalOptions } from '@backenly/functions/local'
import { db, verifyToken, type Session, type TokenClaims } from '@backenly/functions'
import { GET } from './route'

export async function check(): Promise<void> {
  const options: LocalOptions = {
    databaseUrl: 'postgresql://localhost:5432/app',
    schema: 'workspace_local',
    jwtSecret: 'a-local-secret',
    adminKey: 'a-local-admin-key',
    projectId: 'local',
    log: (line) => console.log(line),
  }
  configure(options)

  const token: string = signToken({ userId: 'u1', email: 'u1@example.com' }, { expiresIn: '1h' })
  const claims: TokenClaims | null = verifyToken(token)
  const request = new Request('http://localhost/fn/notes', { headers: { authorization: `Bearer ${token}` } })
  const response: Response = await asCaller(request, () => GET(request, { params: { projectId: 'local' } }))

  const callers: Caller[] = [null, token, request, { userId: 42 }, { userId: 'u1', role: 'admin' }, { service: true }]
  for (const caller of callers) {
    const rows = await asCaller(caller, () => db.$queryRawUnsafe<{ one: number }[]>('SELECT 1 AS one'))
    console.log(rows[0].one)
  }

  const session: Session | null = null
  console.log(claims?.userId, response.status, session)
  await close()
}
