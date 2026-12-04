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
| `verifyToken(token)` | Synchronous. The token's claims when this project signed it and it has not expired, else `null`. Deployed, an end user's session must also be live: not signed out, and its user not blocked. |
| `isAdminRequest(request)` | Whether the request carries the project's admin key, in `x-admin-key` or as `Authorization: Bearer`. |
| `createSession(userId)` | Resolves `{ token, user: { id, email, name, role } }`: the session password sign-in issues, valid for seven days, for a user in the project's `users` table who is not suspended. |
| `Response`, `Request`, `Headers` | The Web classes, which are also globals where functions run. |

`verifyToken` answers with the claims Backenly signs into an end user's session:

```ts
{ userId, email, projectId, role, jti, iat, exp }
```

The caller's id is `payload.userId`. There is no `sub` claim: `payload.sub` is a type error with this package, and `undefined` in Backenly.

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
- `signToken({ userId, email?, role? }, { expiresIn? })` signs a token as sign-in signs one.
- `asCaller(caller, fn)` runs fn with `db` acting as `caller`: `null` (anonymous), a token, a request (its `x-admin-key`, `x-user-token` or `Authorization`, read as Backenly reads them), `{ userId, role? }`, or `{ service: true }`. Outside `asCaller`, `db` acts as an anonymous caller, as a deployed function does for a request that carries no token.
- `close()` ends the database connections.

Each `db` call does what Backenly does with it. It runs in a transaction of its own that sets `app.current_user_id`, `app.is_service_role`, `app.user_role` and `request.jwt.claims` (`{ role, sub, user_role }`, where `sub` is the caller's `userId`), with the schema first on the search_path. bigint columns come back as BigInt. The pool holds two connections with a 15-second statement timeout.

Unconfigured, every helper throws `@backenly/functions is not configured, so it cannot run here`, and the error says how to configure it.

### Where a local run differs from Backenly

- Row-level security applies only when `databaseUrl`'s user owns none of the tables and is not a superuser. Backenly's function login is neither, and it reaches only the project's schema.
- `verifyToken` accepts any token signed with `jwtSecret`. Deployed, it answers only for a token the request itself carries, in a header, a cookie or a top-level body or query field, and only while that session is live: not signed out, its user not blocked. Backenly checks the caller's own session and at most four others a request carries.
- `asCaller` does not check whether a token was revoked by sign-out or its user was blocked. Backenly treats either as no user.
- A deployed handler receives Backenly's own request object, with `url`, `method`, `headers`, `cookies`, `nextUrl`, `json()`, `text()` and `formData()`, and `{ params: { projectId, ...query } }` as its second argument. A test passes what its handler reads.

## License

MIT
