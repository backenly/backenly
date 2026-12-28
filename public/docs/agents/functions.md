# Functions

Index: https://backenly.com/llms.txt

Server-side code, fired by an end-user signing up (`on_signup`), a row event (`on_insert`, `on_update`, `on_delete` on a table), an HTTP request (`http`), a schedule, or by hand (`manual`). Row events are captured inside PostgreSQL, so every writer fires them — REST, SDK, MCP, SQL in another function — within about a minute of the write; auth-managed tables (`users`) are not captured, so use `on_signup` for sign-ups. There are two ways to make one:

- `functions { action: "create" }`: Backenly writes the code from your plain-English spec with its own model, which draws AI credits. Name the tables it touches and the integrations it calls.
- `functions { action: "deploy_code" }`: you write the code; it is stored exactly as written, with no model reading or rewriting it, after the runtime that will run it checks that it can.

## Actions

<!-- generated:actions:functions by scripts/generate-agent-docs.ts from lib/mcp/domains.ts; do not edit -->
Call as `functions { action: "<action>", … }`.

| Action | What it does | Needs | Read-only key | Approval |
| --- | --- | --- | --- | --- |
| `create` | a function from a plain-English spec, fired by sign-up, a table event, HTTP or manually | `name`, `description`, `trigger` | no | waits for a human on a protected production |
| `deploy_code` | your own source: a route module for trigger http, a ctx sandbox body for every other trigger; replaces the code of a function with the same name; with branchId, checked and staged for that preview branch's merge instead of deployed | `name`, `code`, `trigger` | no | waits for a human on a protected production |
| `list` | every function with its trigger and on/off state | nothing | yes | no |
| `get` | one function in full: its code, trigger, endpoint, state and last error | nothing | yes | no |
| `invoke` | run it once now and get its answer, return value and log lines; a failure is reported, never auto-repaired | nothing | no | no |
| `logs` | recent runs from every trigger, with errors and ctx.log lines | nothing | yes | no |
| `set_active` | turn a function on or off | `active` | no | waits for a human on a protected production |
| `delete` | remove a function | nothing | no | waits for a human |
| `schedule` | a job on a schedule ("every 15 minutes" or 5-field cron), its code written from your description by Backenly's model | `description`, `schedule` | no | waits for a human on a protected production |
| `list_schedules` | every scheduled job | nothing | yes | no |
| `delete_schedule` | remove a scheduled job | nothing | no | waits for a human |
<!-- end generated -->

`delete` waits for a human only when the function ran in the last 7 days. A function that is switched off, or has not run in that time, is deleted at once: History keeps it, and restoring the change brings it back.

## The two runtime contracts

Which one a function uses is set by its trigger.

**`trigger: "http"`: a route module**, served at `https://backenly.com/api/v1/{projectId}/fn/{name}`:

```ts
import { db } from '@backenly/functions'

export async function POST(request: Request) {
  const { title } = await request.json()
  const rows = await db.$queryRawUnsafe('SELECT id FROM posts WHERE title = $1', title)
  return Response.json({ rows })
}
```

It may import only `@backenly/functions`, `crypto`, `bcryptjs` and `jsonwebtoken`. `@backenly/functions` gives `db` (raw SQL that runs in this project's schema), `asService`, `verifyToken` (for this project's end-user sessions), `isAdminRequest` and `createSession`. `verifyToken` reads a signed-out session or a blocked user's as `null`. It checks the caller's own session and at most four others one request carries, and reads any further one as `null`; a token is accepted when the list of revoked tokens or its user's blocked status cannot be read, as the data doors accept it, but not when its session cannot be read. Answer with `Response.json(body, { status, headers })`, `new Response(body, { status, headers })`, or `Response.redirect(url, status)`; `Response` is a global. `/fn/{name}` forwards `content-type` (HTML, XML, SVG and JavaScript are sent as `text/plain` with `nosniff` and a sandbox CSP), `cache-control`, `location` (`http:`, `https:`, or single-leading-`/` relative paths only), `content-disposition`, `etag`, `last-modified`, `vary`, `retry-after` and `link`. `Set-Cookie` and other headers are withheld because `/fn/{name}` shares Backenly's origin. Bodiless statuses (`204`, `205`, `304`) and empty redirects send no body. This is what Backenly's own builder writes. A function deployed with the earlier imports (`next/server`, `@/lib/db`, `@/lib/auth/jwt`, `@/lib/auth/session`) still runs, and the deploy answer says which module to use from now on.

Its SQL logs in as the project's own database role: it reads and writes this project's tables, row-level security applies to the caller the request carries, and PostgreSQL refuses anything outside the project (Backenly's own tables, other projects). `process.env` holds this project's variables (set with `connect { action: "set_env" }`, read as `process.env.KEY`) and `NODE_ENV`: none of Backenly's own configuration, and never the project's signing secret or admin key. Code that reads `JWT_SECRET`, `ADMIN_API_KEY` or `AI_EXECUTION_TOKEN` is refused. Export one handler per HTTP method; when a module exports several, pass `method`.

- An admin-only endpoint checks the project's admin key (Functions page, Copy admin key) without holding it: `if (!isAdminRequest(request)) return Response.json({ error: 'Forbidden' }, { status: 403 })`. The key is sent as `x-admin-key`.
- Work the caller may not do themselves, such as a checkout that creates the order and takes stock the shopper cannot update, runs in `await asService(async (db) => { … })`: one transaction, as the service role, so row-level security does not apply to its SQL. It still reaches only this project's tables. Check who is calling before you use it; the run's logs record each use.
- A function that proves who a user is its own way, such as a code sent by SMS or a sign-in from another identity provider, signs them in with `const { token, user } = await createSession(userId)`. Backenly starts a session for a user who exists in this project's `users` table and is not suspended, as sign-in does, with the sign-in method `custom`, and signs its first token, valid for seven days or until the session ends if the project ends sessions sooner; the function never holds the signing secret. Whoever reaches that line is signed in as that user, so call it only after the proof succeeds. The run's logs record each session it creates.

`verifyToken` returns the claims Backenly signs into a session's token: `{ userId, email, projectId, role, jti, sub, session_id, amr, aal, auth_time, iat, exp }`, and a social sign-in adds `name` and `provider`. The caller's id is `payload.userId`, in every token Backenly signs. `sub` is the same id as a string, and `session_id`, `amr`, `aal` and `auth_time` say which session it is and how and when its user signed in; a token from before sessions has none of those five, so read the id from `userId`.

To typecheck and test a route module before you deploy it, install `@backenly/functions` from npm as a dev dependency. A deployed function never loads that package: the runtime hands it its own module, as above. The package gives the same exports with their types, and `@backenly/functions/local` runs them against your own PostgreSQL in a test, setting the claims Backenly sets for each statement. Its README (https://github.com/backenly/backenly/tree/main/packages/functions) shows both.

**Every other trigger: a sandbox body**, the inside of an async function that receives `event` and `ctx` and may return a value:

```js
const rows = await ctx.db.query('orders', { status: 'paid' })
ctx.log('paid orders', rows.length)
await ctx.integrations.email.send({ to: event.data.email, subject: 'Thanks', html: '<p>Paid.</p>' })
return { count: rows.length }
```

What `event` holds depends on the trigger:

- a row trigger: `{ type, table, data, old }`. `type` is `"insert"`, `"update"` or `"delete"`; `data` is the row as written, or the deleted row for a delete; `old` is the row before an update, and is absent for inserts and deletes.
- `on_signup`: `{ type: "signup", data: { id, email, name } }`, the new end user.
- a schedule: `{ type: "cron", data: { scheduledAt, timestamp } }`, the ISO time it was due and the same time in milliseconds.

- `ctx.db.query(table, where?, { limit, offset, orderBy }?)`, `ctx.db.insert(table, row)`, `ctx.db.update(table, where, patch)`, `ctx.db.delete(table, where)`: this project's tables only; update and delete need a non-empty `where`. `where` matches by equality: every key equals its value, ANDed, with no ranges or patterns. A `null` value in `where` means `IS NULL`, so `{ accepted_at: null }` matches the rows where that column is not set. `query` returns at most `limit` rows (default 100, at most 1000), in no particular order unless you pass `orderBy`, such as `{ id: 'asc' }`. To act on every matching row, page with `offset` under one fixed `orderBy` and collect the ids first.
- `ctx.http.get(url, headers?)`, `ctx.http.post(url, body, headers?)`: outbound requests through the egress guard, which refuses private and metadata addresses.
- `ctx.log(...)`: lines recorded with the run.
- `ctx.integrations.<provider>`: connected providers, with their keys kept server side (`integrations`, and each provider's topic).
- `ctx.env.KEY`: variables set with `connect { action: "set_env" }`.
- `ctx.auth.createSession(userId)`: signs an existing user in, returning `{ token, user }`, as `createSession` does for an http function.
- `ctx.require(name)`: only `pdfkit`, `csv-parse/sync`, `date-fns`, `qrcode`, `nodemailer` and `archiver`.

It runs in an isolated worker with no `process`, no `require`, no dynamic `import`, no `eval`, and a 10-second limit.

## deploy_code

`functions { action: "deploy_code", name, trigger, code }`, plus `table` for a row trigger and `method` for http. Before anything is stored it checks that:

- `code` is the contract its trigger takes, and the runtime accepts it (compiles, uses only what that runtime provides);
- it is at most 64 KB;
- it holds no credential written into it (a Stripe, OpenAI, Anthropic, Resend, SendGrid or GitHub key, a private key, a database URL with a password). Put keys in `integrations` and values in `ctx.env`;
- a row trigger's `table` exists in this project.

The name is lowercased to kebab-case, because it is a URL path segment, and the receipt says when it changed. Deploying a name that exists replaces that function's code, and the change history keeps the code it replaced. The receipt names that change in `change` and carries `codeSha256` and `previousCodeSha256`. Restoring the change in History brings the earlier code back; an agent asks with `deploy { action: "revert_change", changeId }`, which a person approves. A function someone switched off stays off. The receipt never echoes the code.

### On a preview branch

With `branchId`, `deploy_code` runs the same checks, looks for a row trigger's `table` on that branch (it may be a table only the branch has so far), and stages the code for the branch's merge instead of deploying it. Functions do not run on a branch: `/fn` with a branch key answers `BRANCH_SURFACE_UNAVAILABLE`. The receipt says it was staged, with `codeSha256` and `codeBytes`. The merge deploys it to production after the branch's schema and row security, as part of the same governed change, and its approval card lists the function by name, trigger, sha256 and size ([branches](https://backenly.com/docs/agents/branches.md)).

### On a protected production

On a project whose production is protected (the default for new Backenly Cloud projects), a `deploy_code` without a `branchId` does not deploy: it is checked as above, then waits for a person with its exact arguments (`status: "awaiting_approval"`, with an approval id to poll with `check_approval`), and approving deploys exactly the code you sent. If production's function of that name runs other code by then, nothing is deployed and the request fails (`PRODUCTION_CHANGED`): ask again. A `create` or a `schedule` waits the same way before Backenly's model writes anything, its card showing your whole description, the name the function will have (an http function's in kebab-case, any other's in snake_case) and the cron expression a schedule runs on; approving it has the model write the code then. One approving would refuse or run as something else is refused at once instead: an argument that is not a string, an unknown trigger or method, a schedule Backenly cannot read, a row trigger's table production does not have, or a name a function already has (`ALREADY_EXISTS`). `set_active` waits too, and `delete` always does there, however long the function has been idle. A person deploying from the dashboard is not held.

## Running and reading runs

`invoke` runs a function once as the owner's test run and returns what its handler answered, its return value and its log lines. A failure is reported with its error and the code is left exactly as it was: nothing repairs it behind your back. A function that is switched off is refused, not switched on. Each run counts as one invocation against the plan. `logs` returns recent runs from every trigger, successes and failures, with their error and `ctx.log` lines, kept 30 days.

A run that fails once its code has started, because the code throws or a call it makes through `ctx` fails, is recorded as one failed run and is not run again: whatever it wrote, sent or called before the failure happened once. Only a sandbox that fails before the code starts is started again. A row-event run can still run twice if the server running it stops part-way, because those runs are delivered at least once.

## Schedules

`schedule { description, schedule }` takes "every 15 minutes" or a five-field cron expression. Backenly's model writes the job's code from `description`, which draws AI credits; with none left the call is refused with `AI_CREDITS_EXHAUSTED` and nothing is created.
