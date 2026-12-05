# Database

Index: https://backenly.com/llms.txt

Every table lives in the project's own PostgreSQL schema. Structure changes only through governed tools, so every change is planned, verified, snapshotted and reversible; reads are first-class.

## Read first

- `read_backend_state { section: "schema" }` (or `tables`, `rls`, `triggers`): what exists.
- `get_table_schema { tableName }`: one table in full: columns (type, nullability, default, primary key), foreign keys with `ON DELETE`, indexes including `UNIQUE`, CHECK constraints with their permitted values, triggers, and live RLS policies with their roles. Read it before any write.
- `run_query { sql }`: read-only SQL: joins, `GROUP BY`, aggregates, window functions, CTEs, `EXPLAIN`. It runs as a SELECT-only role scoped to the project, one statement per call; tables are already in scope (`SELECT * FROM posts`). The PostgreSQL system catalogs are refused; use the two tools above for schema. Results are capped (default 200 rows, at most 1000) and secret-bearing columns come back redacted.

## Change structure

`apply_migration { sql }` takes `CREATE TABLE`, `ALTER TABLE` (`ADD COLUMN`, `RENAME COLUMN`, `ADD CONSTRAINT`, `ALTER COLUMN SET`/`DROP NOT NULL`, `SET`/`DROP DEFAULT`), `CREATE [UNIQUE] INDEX`, and the project's own SQL functions: `CREATE [OR REPLACE] FUNCTION` and `GRANT`/`REVOKE EXECUTE ON FUNCTION` (see Database functions below). Each statement becomes a governed action. Every statement is checked before any runs: one it cannot map is refused, with the tool to use instead, and nothing is applied. It is not one transaction: a statement that fails while running stops the migration, and the response lists the statements in `applied` (which did take effect; do not replay them) and in `remaining`. Dropping a table: send `DROP TABLE <name>` to `apply_migration` on its own, on production. It is queued for a human's approval (`status: "awaiting_approval"`, poll `check_approval`), no model reads it, so it uses no AI credits, and it runs only once they approve; the table's rows are kept with the change, so restoring it brings the table back. It cannot be one statement among a migration's others, or run on a branch. Truncating a table goes through `backend_chat` and waits for a human's approval too.

**Building an app.** Design its whole data model before writing any of it: every table its features need, with foreign keys, CHECKs and indexes. Send it as one `apply_migration`, parents first: it lands as one governed, verified, reversible change, with REST and row-level security on every table. Then create a storage bucket for each kind of upload, turn on auth, and enable realtime on the tables that update live. A table at a time, or the app described to `backend_chat`, takes many more calls to reach the same backend. On a project whose production is protected, a migration without a `branchId` is refused with `BRANCH_REQUIRED`: apply it on a branch and merge it.

**Columns you did not declare.** Every table created through Backenly gets `id` (uuid primary key), `"createdAt"` and `"updatedAt"` (camelCase, timestamptz) and `"deleted_at"` (snake_case, soft delete). Order by `createdAt`, filter soft deletes on `deleted_at` (app users never see a row with a `deleted_at` time; with a server key, `/db` leaves those rows out unless asked with `include_deleted=true`, the SDK unless its `where` names `deleted_at`, and `/api/v2` returns them unless the request adds `deleted_at=is.null`), and quote camelCase identifiers in SQL: unquoted they fold to lowercase and do not resolve. A declared `id`, `created_at` or `updated_at` in a `CREATE TABLE` is skipped in favour of these, and the receipt says so. Any other column exists exactly as written. `get_table_schema` is the authority.

## Write rows

`db_insert { table, row }`, `db_update { table, filter, patch }`, `db_delete { table, filter }` act as the project owner: they bypass end-user RLS, triggers and function side effects, so they are for seeding and repair, not for simulating an end-user. Filters are column-to-value maps with the operators `$gt`, `$gte`, `$lt`, `$lte`, `$ne`, `$in`, `$contains`, `$ilike`. `db_update` and `db_delete` refuse an empty filter; there is no table-wide update or delete. An unknown argument is refused with the arguments the tool accepts, and one that asks for set-based work (`select`, `groupBy`, `join`, …) is sent to `run_query`.

## Row-level security

`set_rls` takes the policy as **exact SQL**, one rule per command. Predicates are installed verbatim and read back from `pg_policies` before it reports success. It is idempotent, and commands you do not name are left as they were. Predicates may reach a parent row through `EXISTS (SELECT 1 FROM parent p WHERE p.id = child.parent_id AND …)`; the end-user is `backenly_jwt_claim('sub')`. That WHERE may hold another `EXISTS` of the same form, up to three deep, and a nested one may read the rows of those around it: `EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = o.team_id AND m.user_id::text = backenly_jwt_claim('sub')))`. No other subquery, and no join, is accepted.

No rule lets a signed-out caller write. A publishable key writes nothing without an end-user's `X-User-Token`, whatever the table's rules say, so an insert rule of `true` lets every signed-in user insert and nobody else. `set_rls` with `role: "anon"` therefore takes `select` only and refuses the rest. For a write from someone who is not signed in (a page view, a contact form), deploy a function that does the write and call it from the app.

Use `set_rls` whenever you can write the predicate. Describing a policy to a model means it is re-derived rather than applied, and a re-derived predicate can come back more permissive. When you cannot write it, the named templates are reached through `add_rls` via `backend_chat` ("lock messages down so only the conversation's participants can read them"): `auto`, `owner_read_write`, `participants` (two or more user columns), `owned_via_parent`, `public_read`, `org_members`, `admin_only`, `admin_read_all`, `role_based`, `moderator_access`, `all_access` and `custom`. An unrecognised template is refused with the real list.

With `branchId`, `set_rls` installs the rules on that preview branch only, where its preview endpoint enforces them, and stages them for the branch's merge, which installs them on production after the branch's schema ([branches](https://backenly.com/docs/agents/branches.md)). On a project whose production is protected, a `set_rls` without a `branchId` does not change production: it waits for a person with its exact arguments (`status: "awaiting_approval"`; poll `check_approval`), whose approval installs exactly those rules. `backend_chat` there stages its row security on its own branch.

## Types

`generate_types { format }`: `dts`, `client` or `openapi`, from the live catalog. The result carries `schemaHash`, a hash of the schema itself, so you can tell whether the schema changed since you last generated. From the shell, `backenly types --client`; `backenly diff` fails in CI when committed types drift.

## REST

`/db/<table>` is live the moment a table exists, resolved from the PostgreSQL catalog per request; there is no API generation step. The one exception is `users`, which is served only through `/auth/*` because it holds password hashes. Headers and grammars are in `client-setup`.

## Database functions (RPC)

### Creating a function

Send `CREATE [OR REPLACE] FUNCTION` to `apply_migration`, alone or among a migration's other statements. On a project whose production is protected, apply it with a `branchId`: the branch gets its own copy of production's functions when it is cut, and the merge a person approves brings yours to production, refused while production's function of the same name has changed since the cut.

```sql
CREATE OR REPLACE FUNCTION reserve_slot(p_slot uuid) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  UPDATE slots SET taken_by = backenly_jwt_claim('sub')::uuid WHERE id = p_slot AND taken_by IS NULL;
  RETURN FOUND;
END $$;
GRANT EXECUTE ON FUNCTION reserve_slot(uuid) TO authenticated;
```

- Every function runs as the project's function role: `SECURITY DEFINER`, with `search_path` set to the project's schema and pg_temp. It reaches this project's tables and nothing else, whoever calls it, and the caller's row rules apply to what it reads and writes, since they read the caller's claims (`backenly_jwt_claim('sub')`). Write table names unqualified. Rows with `deleted_at` set are not hidden inside a function as they are on the REST API: filter `deleted_at IS NULL` where it matters.
- Who may call it: signed-in users (`authenticated`) and server keys (`service_role`). `GRANT EXECUTE ON FUNCTION f(…) TO anon` opens it to signed-out callers, and `REVOKE EXECUTE ON FUNCTION f(…) FROM authenticated` closes it to signed-in users. EXECUTE is never granted to `PUBLIC`.
- Accepted: `LANGUAGE sql` or `plpgsql`; `IMMUTABLE`, `STABLE` or `VOLATILE`; `STRICT`; `PARALLEL`; `COST`; `ROWS`; `RETURNS` a type, `SETOF` a type or a table's row, or `TABLE (…)`; the body as `AS $$ … $$`, up to 64 KB.
- Refused, each with what to send instead: a name in another schema or a type named through one; a name starting `backenly_`, `bkn_`, `pgrst_` or `_`, or a built-in function's name; `SECURITY DEFINER` or `INVOKER` and any `SET` clause, which Backenly writes; other languages; `LEAKPROOF`, `SUPPORT`, `TRANSFORM`, `WINDOW`; a parameter default; a `BEGIN ATOMIC` body; `CREATE PROCEDURE`.
- `DROP FUNCTION name(types)`, sent on its own, waits for a person (`status: "awaiting_approval"`), since apps calling it stop working; restoring the change in History puts it back. Creating, replacing and changing who may call a function are governed changes too: in History, verified, and restorable with their owner and callers.
- Do not put secrets in a function's body: its definition is kept in the database catalog and in History. Keep keys in env vars and use them from a Backenly function.
- Where the project's database does not have the support yet, `apply_migration` answers `SQL_FUNCTIONS_UNAVAILABLE` and the RPC switch in Settings cannot be turned on.

### Calling a function

`POST /api/v1/{projectId}/rpc/{function}` with the arguments as a JSON object runs one of the project's own PostgreSQL functions; `GET` with the arguments in the query string calls a `STABLE` or `IMMUTABLE` one. Off until turned on in Settings, under Security; turning on migration-managed security turns it on too, and it can be turned off again there. Each call counts against the key's rate limit, as a `/db` request does. Send the key in `x-api-key` and a signed-in user's token as `X-User-Token`, as for `/db`.

- Each call is one transaction: an error anywhere rolls everything back, and a `SELECT … FOR UPDATE` holds its lock until the call ends. The function sees `request.jwt.claims` (`sub`, `role`, the user's role, the session).
- The answer is the function's result as PostgreSQL returns it. An error is PostgREST's shape, `{ code, message, details, hint }`: what the function raised (`RAISE EXCEPTION … USING ERRCODE`, `DETAIL`, `HINT`) is passed on, with the schema's name taken out; `40001` answers 409, so a compare-and-set that lost can say so.
- Names starting `backenly_`, `bkn_`, `pgrst_` or `_` are Backenly's own and refused (403). A project with RPC off answers 404 `RPC_DISABLED`.
- A call is never sent twice unless PostgREST refused it before running anything (a schema cache reload, or a function created a moment ago).

## Security managed by your migrations

A project can let its own SQL migrations write its grants, policies and column defaults (Settings, under Security: "Security managed by your migrations"). On such a project:

- A new table gets no grants from Backenly, no policy from a template and no owner-column default. The migration that creates it grants what the app's roles (`anon`, `authenticated`) may do and writes its policies.
- `set_rls` and Backenly's own policy repairs refuse with `CUSTOMER_MANAGED_SECURITY`, saying why, and `apply_migration` refuses, because it adds Backenly's own columns to each table it creates. Run the migration over the project's read-write database connection (Direct access, below) instead.
- Health checks report what they find in the access rules and repair none of it. Grants, policies and function owners come back as they were after a restore.
- RPC is always on.
- The table routes under `/api/v1/{projectId}/database/*` (the native SDK's table calls) and the store routes run as the tables' owner, which your policies do not filter, so they serve service-role keys only, from a server: any other key gets 403 `USE_REST_API`. A Function's `ctx.db`, when an end user calls the Function, throws an error naming `USE_REST_API` instead of running; a Function run by a schedule, a trigger or a server's key is not affected. Use the REST API, `/api/v2/{projectId}/{table}` (what `@backenly/sdk/supabase` calls), which runs as the caller's own role. Realtime streams carry changes to service-role keys only (403 `REALTIME_NOT_AVAILABLE` otherwise).

Backenly's own tables, `users` and the ones starting with `_`, stay closed to the REST API either way. Turning the setting on changes nothing that exists.

In either mode, a table whose row-level security is on but not forced is served by those owner-run paths to service-role keys only (403 `ROW_SECURITY_NOT_FORCED`), because PostgreSQL does not apply a table's policies to its owner unless the table forces them. Every rule Backenly installs forces it; for a table of your own, run `ALTER TABLE ... FORCE ROW LEVEL SECURITY` or use the REST API.

## Direct access

`connect { action: "database_credentials" }` issues a read-only Postgres role on demand, and a read-write role only after a human arms it in the dashboard. `pg_dump` of the workspace schema works when run with `--enable-row-security` (the copied command includes it; without the flag, pg_dump refuses every RLS table the read-only role is subject to). A read-write role changes rows only: Postgres refuses it any schema change unless a human allows schema changes over it in the dashboard, which is possible only on a database that holds one project (a self-hosted deployment), never on one other projects share (Backenly Cloud's). Allowed, DDL run over it bypasses the kernel; reconcile it afterwards with `adopt_external_schema`, which updates Backenly's metadata and never emits DDL itself.
