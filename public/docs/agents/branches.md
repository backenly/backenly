# Branches

Index: https://backenly.com/llms.txt

Preview branches, on Backenly Cloud: a copy of the project's schema in an isolated PostgreSQL schema where you build and test a change while production keeps serving. A merge, approved by a human, replays the change onto production.

`branch { action }`:

- `list`: every branch and its state.
- `create`: a new branch, returned with its preview endpoint and a client key. It starts **empty**: the schema is copied with its row-level security and its own sequences, the rows are not, unless you pass `includeData: true`.
- `connect`: another key for an active branch, with its preview endpoint. `serviceRole: true` issues a server-side key that bypasses row-level security on the branch only.
- `diff`: the migrations applied on the branch, in order (exactly what a merge replays), what they changed, the row security and functions staged on it, and any conflict with production.
- `merge`: replay the branch's migrations onto production, then its staged row security, then its staged functions, as one governed change. **Waits for a human**: you get an approval id to poll with `check_approval`. Refused with `MERGE_CONFLICT` while production has changed a table the migrations touch or the staged row security sets. When it runs, the branch is closed and its schema dropped.
- `discard`: drop the branch, its rows and its keys at once. No approval and no undo; production is untouched.

## Building on a branch

1. `branch` `create` with a name. Keep the `branchId` and the preview key it returns.
2. `apply_migration { sql, branchId }`. Same grammar and checks as on production, applied to the branch only; production is untouched. Each statement that applies is logged for the merge. A branch enforces foreign keys: it starts with every key production has, and a key a migration declares is created on it.
3. Set the row security the change needs with `set_rls { tableName, …, branchId }`, and stage its functions with `functions { action: "deploy_code", name, trigger, code, branchId }` (below). A `set_rls` without the `branchId` is set on production's tables, so one naming a table only the branch has, or whose `EXISTS` reads one, is refused with `TABLE_ON_UNMERGED_BRANCH`, which names the branch to send it with.
4. Seed rows with `db_insert { table, row, branchId }`, or with the preview key over the data API.
5. Test against the preview endpoint (below). Read the branch's schema with `read_backend_state { section: "schema", branchId }` and its rows with `db_query { table, branchId }`. `run_query` reads production only.
6. `branch` `diff`, then `branch` `merge`, and tell your human it is waiting for their approval.

On a project whose production is protected (the default for new Backenly Cloud projects), `apply_migration` without a `branchId` is refused with `BRANCH_REQUIRED`: use the steps above, unless it is the [first build](#the-first-build) its owner let go live. `set_rls` and `functions` `deploy_code` without a `branchId`, and `functions` `create` and `schedule`, do not change production there either: each waits for a person (`status: "awaiting_approval"`, with an approval id to poll), who approves the exact call. `backend_chat` takes the steps itself: it builds the schema on a preview branch and stages its row security there, saves what needs the new tables on production (their APIs, realtime, seed rows) for after the merge, and returns the one merge request in `approval`. Once `check_approval` says it is executed, send `backend_chat { "message": "continue" }` to run what was saved. Sign-in's `users` table is Backenly's, not part of your schema, so it is not held there: `auth` `enable`, or the first sign-up, creates it on production as a governed change ([auth](https://backenly.com/docs/agents/auth.md)).

## The first build

An empty project has no working backend to protect, so a project admin may let its first build go live without a merge: when creating the project, or on its Overview. Nothing is assumed: until someone says so, the steps above apply, and `BRANCH_REQUIRED` says when it is on offer.

Once they have, send the whole data model as one `apply_migration` without a `branchId`. It is checked, checkpointed, verified and recorded in History like a merge, and can be rolled back there. For 30 minutes after it starts, `set_rls` on the tables it made, while they hold no rows, is part of the same build, for rules that are for signed-in users and whose writes name the caller (`backenly_jwt_claim('sub')`). A migration that stopped part-way may be finished in the same 30 minutes.

It covers one migration. The next change goes through a branch and a merge. Publishing, function code, deletes, and a rule that is wider than that wait for a person, as on any project.

## Row security and functions on a branch

A branch carries more than schema. Row security and function code are logged with who staged them, listed on the merge's approval card, and replayed by the merge after the schema statements: row security first, then functions, as one governed change with one checkpoint.

- `set_rls { tableName, select, insert, update, delete, branchId }` installs the rules on the branch's table with the same engine production uses, and reads them back from the branch's catalog. The branch's preview endpoint enforces them, so test who can read and write what with a branch key and an end user signed in on the branch before you merge. The table may be one the branch created.
- `functions { action: "deploy_code", name, trigger, code, branchId }` checks the code exactly as a deploy to production does (the runtime that will run it accepts it, its size, no credential written into it, a row trigger's table exists, which may be one only the branch has) and stages it. It is **not deployed**: functions do not run on a branch, and `/fn` with a branch key answers `BRANCH_SURFACE_UNAVAILABLE`. It deploys to production with the merge, last, once the schema and row security it depends on are in place.
- The merge's approval card lists every staged rule with its `USING` and `WITH CHECK` as you sent them, and every staged function with its name, trigger, the sha256 of its code and its size. The approval is pinned to them: a step staged after the person read the card refuses the merge with `MERGE_STALE`, so nothing reaches production unread. Ask for the merge once you are done staging.
- Creating a table on production also registers the endpoints Backenly generates for it (a `jobs` table's cancel and retry, a `payments` table's webhook), as functions the branch never ran. The card lists each after the statement that creates its table, with the sha256 and size of its code, which the person reads in the Review Queue, and the merge registers exactly those: if the code Backenly would generate then differs, nothing is registered and the merge stops and is restored (`ENDPOINTS_CHANGED_SINCE_APPROVAL`).
- A branch cut before Backenly recorded what a branch changes replays no statement: its merge creates each table it added with Backenly's `create_table`, and its card says so. On a protected production such a merge is refused with `BRANCH_TOO_OLD`, since the row security Backenly would infer for the tables cannot be listed: create the tables on a new branch.
- A staged step remembers what production had when it was staged. The merge is refused with `MERGE_CONFLICT` while production's rules on a staged table, or the code of a staged function's production namesake, have changed since: the merge would otherwise replace them unread. A named template (`add_rls` from `backend_chat`) is listed as it installed on the branch, row security turned off included, and the merge installs it on production only if production's table resolves to the same rules; otherwise nothing of it is installed and the merge is restored to its checkpoint.
- If a step fails when the merge runs, the merge stops there and says what reached production and what did not, and the change is restored to its checkpoint when that is lossless, function code included, as for a failed statement. Functions after a failure are never deployed. The branch stays open.

## The preview endpoint

A branch has no separate host. Its endpoint is the project's usual base URL, `https://backenly.com/api/v1/{projectId}`, with a key bound to the branch: the environment comes from the key, and no header or URL switches it. Branch keys start with `proj_preview_` (or `svc_preview_`), so a key in an app's environment shows which one it talks to.

- The key reads and writes the branch through the data API: `/api/v1/{projectId}/db/*` and `/api/v2/{projectId}/*`.
- Every data API and auth response carries `X-Backenly-Environment`: `branch:<name>` for a branch, `main` otherwise. Assert it in tests, so a test can never pass by reading production.
- End-user auth runs on the branch too, see below.
- Every other endpoint (functions, storage, realtime, and the emailed auth flows) refuses a branch key with `BRANCH_SURFACE_UNAVAILABLE` (403), because it would be served from production.
- With the SDK, pass `apiKey` explicitly. Without one, the SDK fetches the project's public anon key, which is a production key.
- The branch's OpenAPI spec: `GET /api/cli/types?format=openapi&branch={branchId}` with your MCP key.
- The branch's own traffic: `monitoring` `request_logs` with its `branchId`. Production's monitoring never counts it.
- When the branch is merged or discarded, the key is refused with `BRANCH_INACTIVE` rather than falling back to the main schema.

## End-user auth on a branch

Send the preview key on `POST /api/v1/{projectId}/auth/signup`, `/auth/signin`, `/auth/refresh-token` and `/auth/logout` (and the `/auth/register`, `/auth/login` and `/auth/refresh` aliases). `GET /auth/me` with the preview key and a branch token answers with the branch's user. The user is created and checked in the branch's own `users` table; production's is untouched. Without a key, or with a main key, these endpoints run on production as always.

- The token they return works only on that branch. Send it as `X-User-Token` together with the preview key, and row-level security on the branch sees that user.
- A production token sent with the preview key is refused with `PRODUCTION_TOKEN_ON_BRANCH`. A branch token sent to production is refused with `BRANCH_TOKEN_ON_MAIN`, and one from another branch with `BRANCH_TOKEN_MISMATCH`.
- A branch sign-up does not run production's side effects: `on_signup` functions, the `auth.user.created` webhook, the monthly active-user count and email verification. The response lists them in `skippedOnBranch`. Sign-in on a branch does not ask for a verified email.
- Password reset, email verification and magic links are not branch-scoped: the emailed link is opened with no key, so it could not say which branch it belongs to.
- `@backenly/sdk` 0.3.1 and earlier send no key on `auth.signUp` and `auth.signIn`, so those two reach production. Call the endpoints over HTTP with the preview key until the app uses a later release.
