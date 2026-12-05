# @backenly/sdk

Official client SDK for [Backenly](https://backenly.com) — database, auth, storage and realtime for a project you built with an agent.

Ships ESM and CommonJS, with TypeScript declarations. No dependencies.

```bash
npm install @backenly/sdk
```

```ts
import { createClient } from '@backenly/sdk'

const backend = createClient({
  projectId: process.env.BACKENLY_PROJECT_ID!,
  apiKey: process.env.BACKENLY_CLIENT_KEY!,
})

const { data } = await backend.from('posts').select().eq('published', true).order('createdAt', { ascending: false })
```

`apiKey` is a client (publishable) key: Settings → API keys → New key → Client
in the dashboard, or `connect { action: "create_api_key" }` from your coding
agent. It is safe in browser code and bound by your row-level security. Never
use your agent's MCP key (`mcp_live_…`) here: the API refuses it.

A request the API refuses throws a `BackenlyError` carrying the API's `code`,
`status` and message.

## Auth

End-user accounts (the users of *your* app), not your Backenly login.

```ts
const { user } = await backend.auth.signUp({ email, password }) // and signed in
await backend.auth.signIn({ email, password })
const me = await backend.auth.getUser() // null when nobody is signed in
await backend.auth.logout()
```

Every request after `signIn` carries the end-user's JWT automatically. The wire
format is two headers — `x-api-key: <apiKey>` identifies the
*project*, `X-User-Token: <jwt>` identifies the *end-user*. Row-level security
policies read the second one. If you are writing a client by hand instead of
using this SDK, see the [REST reference](https://backenly.com/docs/agents/client-setup.md) — the
two-header scheme is documented there and is not guessable.

### Sign-in by emailed code

Once email codes are on for the project (Auth in the console, with a working
sender), a user signs in with a six-digit code typed into your app:

```ts
await backend.auth.requestEmailCode({ email })
// …the user types the code from the email into your app as `code`…
const { user } = await backend.auth.verifyEmailCode({ email, code })
```

A code lasts 10 minutes (5 to 15, set per project) and stops working after
five wrong tries. A new address gets an account when its code is verified,
unless sign-up is closed; `requestEmailCode({ email, createUser: false })`
sends codes only to addresses that already have one.

### Sessions

```ts
const sessions = await backend.auth.listSessions() // the signed-in user's devices; `current` marks this one
await backend.auth.revokeSession(sessions[1].id)    // sign one device out
await backend.auth.logout({ scope: 'others' })      // every other device; this one stays signed in
await backend.auth.logout({ scope: 'global' })      // every device
```

A plain `logout()` never throws: this device is signed out whatever the server
answers. `'others'` and `'global'` throw when the server did not sign the other
devices out, since they are then still signed in.

### Managing accounts from your server

With a service-role key, which the API refuses from a browser:

```ts
import { createClient } from '@backenly/sdk'

const admin = createClient({ projectId, apiKey: process.env.BACKENLY_SERVICE_ROLE_KEY! })

const user = await admin.auth.admin.createUser({ email, password, role: 'staff', emailVerified: true })
const { users, total } = await admin.auth.admin.listUsers({ page: 1, perPage: 50 })
await admin.auth.admin.updateUser(user.id, { blocked: true }) // also ends their sessions
await admin.auth.admin.createUser({ email: 'pending@example.com', blocked: true }) // cannot sign in until unblocked
await admin.auth.admin.revokeSessions(user.id)
await admin.auth.admin.deleteUser(user.id)
```

For an app whose team creates the accounts, turn off "Allow new sign-ups" in
the console: sign-up is then refused, and only your server creates accounts.

## Reading many rows

`list()` returns one page: up to `limit` rows, 100 unless you say, at most 1,000.
`page()` also says how many rows match, whether more follow and where the next
page starts, and `listAll()` reads every matching row, a page at a time:

```ts
import { createTypedClient } from '@backenly/sdk'
import type { Database } from './backenly.types'

const backend = createTypedClient<Database>({ projectId, apiKey })
const first = await backend.posts.page({ limit: 50 }) // { data, total, hasMore, limit, page: 1, nextCursor }
const second = await backend.posts.page({ limit: 50, page: 2 })
const all = await backend.posts.listAll({ where: { published: true } })
```

`listAll()` throws `RESULT_TOO_LARGE` instead of returning part of the rows when more
than 10,000 match; pass `max` to allow more, or read page by page.

## Database functions

```ts
const slot = await backend.rpc('reserve_slot', { p_slot_id: slotId })
const open = await backend.rpc('open_slots', { day: '2026-12-07' }, { get: true }) // a STABLE function, with GET
```

Calls one of the project's own PostgreSQL functions as the signed-in user,
whose `EXECUTE` grants decide whether it may. Turn it on in the project's
Settings, under Security. A failure throws a `BackenlyError` with
PostgreSQL's code (for example `P0001` from `RAISE EXCEPTION`), message and
hint.

## Realtime

In the browser, a table's inserts, updates and deletes as they happen:

```ts
const unsubscribe = backend.realtime.subscribe('messages', (event) => {
  if (event.type === 'insert' || event.type === 'update') console.log(event.type, event.data)
  if (event.type === 'delete') console.log('deleted', event.data) // the row's primary key
})

unsubscribe() // when the view goes away
```

`backend.messages.subscribe(callback)` is the same subscription. An event
carries the row in `data`. The callback also receives the stream's `connected`
and `error` events, so check `type` first. Inserts and updates reach a stream
only for rows its signed-in user may read. A table streams nothing until
realtime is enabled for it: ask your agent (`realtime { action: "enable" }`).

Server-Sent Events over a shared `LISTEN/NOTIFY` hub. Auto-reconnects with
backoff. No WebSocket dependency. Outside a browser, `subscribe` does nothing.

## Storage

```ts
// `avatars` is a bucket whose policy lets files be public, and whose uploads are signed_in.
const { id } = await backend.storage.upload(file, `${userId}.png`, { bucket: 'avatars', isPublic: true })
avatar.src = backend.storage.getUrl(id) // the file itself, served to anyone

await backend.storage.delete(id)
```

`upload(file, path, options)` resolves with the file's `id`, `path`, `size`,
`contentType` and `url`. A named bucket must exist already: create one in the
dashboard or ask your agent. Without `bucket`, the file goes to the project's
private `default` bucket. `isPublic: true` makes a file public when its
bucket's policy allows public files (`public_read` or `cdn_cacheable`).

An upload from the app is made as the signed-in user, into a bucket whose
uploads are `signed_in` (the `default` bucket's are). A bucket whose uploads
are `server_only`, the default for one your agent creates, takes files only
from your server with a service-role key, and answers the app's upload with
`UPLOADS_SERVER_ONLY`; your agent or the dashboard (Storage, Upload access)
changes that.

`getUrl(id)` is the address a file is served at. A public file is served there
to anyone, so the address works as an `<img src>`. Any other file is served
there only to a reader its bucket's policy allows. For one of those, the `url`
that `upload()` resolved is a signed link that works for an hour. An
`owner_only` bucket refuses links: its files are read only by the end user who
uploaded them.

`delete(id)` removes a file. Only the end user who uploaded it, or a
service-role key, may.

```ts
// Under exactly this name, or a 409 (code CONFLICT, details.reason FILE_EXISTS): never renamed, never replaced.
const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
const checksumSha256 = btoa(String.fromCharCode(...new Uint8Array(digest)))
const receipt = await backend.storage.upload(file, 'reservations/r1/receipt.jpg', { bucket: 'receipts', exact: true, checksumSha256 })

// A link for 60 seconds; from your server (`admin`, above), up to 100 files at once.
const { signedUrl, expiresAt } = await backend.storage.createSignedUrl(receipt.id, 60)
const links = await admin.storage.createSignedUrls({ bucket: 'receipts', paths: ['reservations/r1/receipt.jpg'] }, 60)

// A large file, straight to storage, under a name claimed when the link is made.
const signed = await backend.storage.createSignedUploadUrl({
  bucket: 'receipts', path: 'reservations/r1', filename: 'receipt.jpg',
  contentType: file.type, contentLength: file.size, exact: true,
})
const stored = await backend.storage.uploadToSignedUrl(signed, file)
```

`checksumSha256` is the base64 SHA-256 of the bytes; the upload is refused
when they differ. A link lasts 10 seconds to 7 days, an hour by default, and
longer than an hour only for a service-role key or the file's uploader. On
Backenly Cloud an S3 link lasts at most 24 hours.

## Migrating from supabase-js

A compatibility shim maps the supabase-js surface onto Backenly, so an existing
frontend moves by changing the import and the constructor call:

```ts
import { createClient } from '@backenly/sdk/supabase'

const supabase = createClient('https://backenly.com/api/v1/<PROJECT_ID>', '<BACKENLY_ANON_KEY>')
```

`.from().select().eq()`, `.or()`, embedded resources (`select('*, author(*)')`),
`.overlaps()`, `upsert(..., { onConflict })`, `rpc(fn, args)`,
`auth.signInWithPassword`, `auth.signInWithOtp` / `auth.verifyOtp` (an
emailed code, with `options.shouldCreateUser`), `auth.signOut({ scope })`,
`auth.admin`, `postgres_changes` and broadcast channels all work. `signOut()` with no scope
signs out this device only. The
`{ data, error }` contract is preserved and nothing throws.

`rpc()` resolves a promise rather than a filter builder. `auth.admin` takes
`email_confirm`, `user_metadata`, `app_metadata.role` and `ban_duration`
(`'none'` unblocks; any other value blocks until unblocked, on `createUser`
too), and answers users
with `user_metadata`, `app_metadata`, `created_at` and `email_confirmed_at`
(Backenly records whether an address is verified, not when, so that is the
account's last change).

`channel().on('postgres_changes', …)` hands a handler the changed row in `new`,
and a deleted row in `old`. A client without a service-role key receives a
deleted row, and an update's previous row, as their primary key only. A
`filter` (`'room_id=eq.5'`) is applied to each change's row, with `eq`, `neq`,
`lt`, `lte`, `gt`, `gte`, `in`, `is`, `like`, `ilike`, `isdistinct`, `not.` and
commas for AND; a change whose row does not carry the filtered column is not
handed over, as Supabase does not deliver it either. `subscribe()` reports
`SUBSCRIBED` once the stream has connected, and an error on the stream as
`CHANNEL_ERROR`.

`on('broadcast', { event })` and `channel.send({ type: 'broadcast', event,
payload })` go through Backenly broadcast for a channel named with letters,
digits, hyphens and underscores; as in supabase-js, a client does not receive its
own messages unless the channel is opened with `{ config: { broadcast: { self:
true } } }`. Presence has no per-channel counterpart: a presence listener makes
the channel `CHANNEL_ERROR`. Use `backend.presence` from `@backenly/sdk`
(`join`, `leave`, `list`, `subscribe`), which keeps one list per project, keyed
by the signed-in user.

`storage.from(bucket).upload(path, file)` stores the file in that bucket under
that path. The bucket must exist, except `default`, which is private. Backenly
addresses a stored file by its id, so the `data.path` that `upload()` resolves
is that id: pass it, not your own path, to `getPublicUrl()`, `createSignedUrl()`
and `remove()`. As in Supabase, that URL serves the file to anyone only when its
bucket is public. `upload(path, file, { upsert: false })` stores the file under
exactly `path`, or answers an error when another file holds it, for a path of
letters, digits, `.`, `_`, `-` and `/`; any other path (a space, an accent)
is stored as it is without `upsert: false`. `createSignedUrls(paths, expiresIn)` signs up
to 100 files by id, or by name in the bucket, with a service-role key.

## Typed clients

```bash
npx @backenly/cli types --out src/backenly.types.ts
```

Or, from an agent with MCP configured, call `generate_types`.

```ts
import { createTypedClient } from '@backenly/sdk'
import type { Database } from './backenly.types'

const backend = createTypedClient<Database>({ projectId, apiKey })
const posts = await backend.posts.list({ where: { published: true } }) // PostsRow[]
```

## Browser use without an API key

In the browser `apiKey` may be omitted: the SDK fetches the project's public
anon key via `GET /api/v1/{projectId}/bootstrap` before the first authenticated
request. Pass it explicitly in Node and SSR.

## Also available from a CDN

For a plain HTML page with no build step:

```html
<script src="https://backenly.com/backenly-sdk.js"></script>
<script>
  const backend = createClient({ projectId: '...', apiKey: '...' })
</script>
```

Prefer the npm package everywhere else — a CDN URL cannot be typechecked,
lockfiled, or bundled, and breaks under SSR.

## License

MIT
