# @backenly/functions

Types and a local runner for [Backenly](https://backenly.com) http functions. A route module imports `db`, `asService`, `verifyToken`, `isAdminRequest` and `createSession` from `@backenly/functions`. With this package installed, that code typechecks, and its tests run against your own PostgreSQL, before you deploy it.

A deployed function never loads this package. Backenly's runtime hands a route module its own `@backenly/functions`, and that is the module that runs. So install this one as a dev dependency:

```sh
npm install --save-dev @backenly/functions
npm install --save-dev pg   # only for running db, asService and createSession in tests
```

## What a route module gets

| Export | What it is |
| --- | --- |
| `db` | The project's database, as the caller. `$queryRawUnsafe(sql, ...values)` answers the rows, `$executeRawUnsafe(sql, ...values)` how many rows changed; `$queryRaw` and `$executeRaw` take a tagged template; `$transaction(fn)` runs all of fn's SQL in one transaction. Row-level security applies to the caller the request carries. |
| `asService(fn)` | fn's SQL in one transaction as the service role, so row-level security does not apply to it. The run's logs record each use. |
| `verifyToken(token)` | Synchronous. The token's claims when this project signed it and it has not expired, else `null`. A token that names the project must be one of its end users' sessions (not a realtime ticket, not a preview branch's), and deployed that session must also be live: not signed out, and its user not blocked. |
| `isAdminRequest(request)` | Whether the request carries the project's admin key, in `x-admin-key` or as `Authorization: Bearer`. Only a key in `x-admin-key` makes `db` run as the service role; after accepting one sent as Bearer, use `asService`. |
| `createSession(userId)` | Starts a session for a user in the project's `users` table who is not suspended, as sign-in does, with the sign-in method `custom`, and resolves `{ token, user: { id, email, name, role } }`. The token is valid for seven days, or less when the project ends its sessions sooner. |
| `Response`, `Request`, `Headers` | The Web classes, which are also globals where functions run. |

`verifyToken` answers with the claims Backenly signs into a session's token:

```ts
{ userId, email, projectId, role, jti, sub, session_id, amr, aal, auth_time, iat, exp }
```

The caller's id is `payload.userId`, in every token Backenly signs. A session token also carries it as `sub`, a string, with the session's id (`session_id`), how and when its user signed in (`amr`, `auth_time`) and the assurance level (`aal`, always `'aal1'`). A token from before sessions has none of those five, so this package types them as optional: read the caller's id from `payload.userId`.

A token your own code signed with the project's secret, without a `projectId` claim, also verifies, on its signature alone, and carries only what that code put in it. For such a token `db` reads the caller from `sub`, `userId`, `user_id` or `id`, the first one present.

## Typecheck

```ts
// notes.ts, deployed with functions { action: "deploy_code", trigger: "http" }
import { db, verifyToken } from '@backenly/functions'

export async function GET(request: Request) {
  const raw = request.headers.get('x-user-token') || request.headers.get('authorization') || ''
  const payload = verifyToken(raw.replace(/^Bearer /i, ''))
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const notes = await db.$queryRawUnsafe<{ id: number; body: string }[]>(
    'SELECT id, body FROM notes WHERE owner = $1',
    String(payload.userId),
  )
  return Response.json({ notes })
}
```

```sh
npx tsc --noEmit   # with "strict": true in tsconfig.json
```

The package's tests typecheck a route module like this one, strict, under `moduleResolution` `node16`, `bundler` and `node`.

## Test locally

`@backenly/functions/local` makes the same helpers run against a PostgreSQL you choose:

```ts
// notes.test.ts
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { configure, signToken, asCaller, close } from '@backenly/functions/local'
import { GET } from './notes'

configure({
  databaseUrl: process.env.DATABASE_URL!, // a user that owns none of the tables, so row-level security applies
  schema: 'app', // the schema holding your tables, put first on the search_path
  jwtSecret: 'any-local-secret', // what verifyToken checks and signToken signs with
  adminKey: 'any-local-admin-key', // what isAdminRequest compares with
})
after(close)

test('a signed-in user gets their notes', async () => {
  const token = signToken({ userId: 'u1', email: 'u1@example.com' })
  const request = new Request('http://localhost/fn/notes', { headers: { authorization: `Bearer ${token}` } })
  const response = await asCaller(request, () => GET(request))
  assert.equal(response.status, 200)
})
```

- `configure({ databaseUrl, schema, jwtSecret, adminKey?, projectId?, log? })`. `projectId` is the claim the tokens signed here carry (default `'local'`). `log` receives the lines a deployed run logs, one for each `asService` block and each session `createSession` signs.
- `signToken({ userId, email?, role? }, { expiresIn?, method? })` signs a session's first token as sign-in signs one. `method` is how the user signed in, its `amr`: `'password'` (the default), `'otp'`, `'oauth'`, `'recovery'` or `'custom'`.
- `asCaller(caller, fn)` runs fn with `db` acting as `caller`: `null` (anonymous), a token, a request (its `x-admin-key`, `x-user-token` or `Authorization`, read as Backenly reads them), `{ userId, role? }`, or `{ service: true }`. `{ userId, role? }` names the user only, with no address or session in the claims; pass a token from `signToken` for the claims a signed-in request sets. Outside `asCaller`, `db` acts as an anonymous caller, as a deployed function does for a request that carries no token.
- `close()` ends the database connections.

Each `db` call does what Backenly does with it. It runs in a transaction of its own that sets `app.current_user_id`, `app.is_service_role`, `app.user_role` and `request.jwt.claims`, with the schema first on the search_path. An anonymous or service-role caller's claims carry only `role`. An end user's also carry `sub` (their id) and `user_role`, and, when their token says so, `email`, `session_id`, `amr`, `aal`, `auth_time`, `iat` and `exp`, as a REST request with that token sets them. bigint columns come back as BigInt. The pool holds two connections with a 15-second statement timeout.

Unconfigured, every helper throws `@backenly/functions is not configured, so it cannot run here`, and the error says how to configure it.

### Where a local run differs from Backenly

- Row-level security applies only when `databaseUrl`'s user is not a superuser, has no `BYPASSRLS`, and owns none of the tables (or the tables use `FORCE ROW LEVEL SECURITY`, which holds their owner to it too). Backenly's function login is such a user, and it reaches only the project's schema.
- `verifyToken` and `asCaller` check a token without the database. Deployed, an end user's token counts only while its session is live: not signed out, its user not blocked, and, on a project whose migrations manage its security, only a token with a session (one from before sessions is refused). `verifyToken` answers only for a token the request itself carries, in a header, a cookie or a top-level body or query field, and Backenly checks the caller's own session and at most four others a request carries.
- `createSession` and `signToken` sign a session's token but record no session, and their tokens last seven days (`signToken`'s `expiresIn` sets another). Deployed, `createSession` adds the session to the project's `_sessions` table, which sign-out ends and SQL's `backenly_session_is_live()` reads, and its token ends when the session does if the project ends sessions sooner.
- A deployed handler receives Backenly's own request object, with `url`, `method`, `headers`, `cookies`, `nextUrl`, `json()`, `text()` and `formData()`, and `{ params: { projectId, ...query } }` as its second argument. A test passes what its handler reads.
- Deployed, that request carries only these headers: `authorization`, `x-user-token`, `x-admin-key`, `x-api-key`, `content-type`, `cookie`, `stripe-signature`, `x-webhook-signature` and `x-signature`. Any other, such as `x-hub-signature-256` or `svix-signature`, is not there, though a local test can send it.
- Deployed, a token in `Authorization` is also in `x-user-token`, and the other way round, so a handler may read either. When neither header carries one, a top-level body field `token`, `authorization` or `__authToken` becomes the caller's token, and `db` acts as that user. `asCaller(request)` reads only the headers: pass the token itself to `asCaller` to test that.

## License

MIT
