-- PHASE 3 — let the application register new workspace schemas with PostgREST
-- without holding any privilege that would let it do anything else.
--
-- PostgREST's `db-schemas` is a STATIC list. A schema created after PostgREST
-- started is invisible to it: requests for that project return 404 with no
-- indication that the cause is configuration rather than a missing table. Every
-- new project would therefore be born broken until someone edited a root-owned
-- file and reloaded.
--
-- PostgREST also reads its configuration FROM THE DATABASE via a `db-pre-config`
-- function, and re-runs that function on `NOTIFY pgrst, 'reload config'`. That
-- turns schema registration into a SQL operation — which the app can perform,
-- and which is transactional.
--
-- The list is held in `public.backenly_pgrst_schema_registry` and handed to
-- PostgREST by `postgrest.pre_config()`. It used to be stamped on the
-- authenticator role with `ALTER ROLE ... SET pgrst.db_schemas`, which requires
-- TRUE SUPERUSER and therefore cannot work on a managed database — see the
-- registry section below for the measured RDS failure.
--
-- The app still holds no privilege of its own: the write path is confined to
-- these SECURITY DEFINER functions, and the argument is validated rather than
-- trusted, since a schema name decides what becomes publicly servable.
--
-- ── THE DANGLING-SCHEMA OUTAGE ──────────────────────────────────────────────
-- A registered schema that no longer exists does not degrade one tenant; it
-- takes down ALL of them. PostgREST builds ONE schema cache covering every entry
-- in `db-schemas`, so a single missing schema fails the whole rebuild and every
-- request from every project gets:
--
--   503  {"code":"PGRST002","message":"Could not query the database for the
--         schema cache. Retrying."}
--
-- Verified on this server, not inferred. Deleting one project would otherwise
-- have taken down every other project's backend, with a symptom that points at
-- PostgREST rather than at the deletion that caused it.
--
-- Because the blast radius is cross-tenant, correctness here cannot rest on
-- remembering to call unregister. Two mechanisms make dangling entries
-- structurally impossible:
--
--   1. an EVENT TRIGGER prunes the list automatically whenever ANY schema is
--      dropped, whatever code path did the dropping;
--   2. register/reload prune first, so a list that somehow drifted is repaired
--      by the next ordinary operation rather than staying broken.
--
-- Run as superuser:
--   psql -d backenly -f postgrest-schema-registry.sql

-- ── App role resolution ──────────────────────────────────────────────────────
--
-- The role the Backenly application connects as. It is NOT the installer: these
-- files are installed by a superuser, and the app then calls the SECURITY
-- DEFINER functions below with far less privilege.
--
-- Resolved rather than hardcoded because nineteen sites across these files
-- named `backenly_user` literally, so an install against a database whose app
-- role is `postgres` — the default on a fresh Ubuntu PostgreSQL, and what CI
-- uses — aborted with `role "backenly_user" does not exist` before creating a
-- single function.
--
-- Override per database or per session:
--   ALTER DATABASE mydb SET backenly.app_role = 'myrole';
CREATE OR REPLACE FUNCTION public.backenly_app_role() RETURNS text
LANGUAGE sql STABLE AS $fn$
  -- Resolved, not a constant.
  --
  -- The old fallback was the literal 'backenly_user'. That is the INSTALLER
  -- role, which is precisely what the application role is meant not to be, and
  -- on a managed deployment it may not exist at all: measured on RDS, where the
  -- app had always run as the master credential, this function returned
  -- 'backenly_user' while no such role was present in the cluster. Every grant
  -- routed through it was therefore aimed at a name nothing could be granted
  -- to, silently.
  --
  -- The explicit setting still wins wherever an operator established one. Where
  -- none exists - and a custom parameter cannot always BE established, since
  -- RDS refuses ALTER DATABASE/ROLE SET of a placeholder from a non-superuser -
  -- this falls through to a role that actually exists, in the order the
  -- credential split intends.
  SELECT coalesce(
    nullif(current_setting('backenly.app_role', true), ''),
    (SELECT rolname::text FROM pg_roles WHERE rolname = 'backenly_app'),
    (SELECT rolname::text FROM pg_roles WHERE rolname = 'backenly_user'),
    current_user::text
  )
$fn$;

-- ── PostgREST roles ─────────────────────────────────────────────────────────
--
-- Established here rather than left to setup-postgrest-roles.ts, because the
-- event triggers in these files GRANT to these roles, and a grant to a role
-- that does not exist aborts the DDL that fired the trigger.
--
-- That deadlocked the documented install order on a fresh cluster. Found on CI:
--
--   1. install this SQL           the CREATE SCHEMA event trigger is now live
--   2. npm run bootstrap          CREATE SCHEMA workspace_<uuid> fires it, which
--                                 reaches backenly_pgrst_prepare_schema, which
--                                 runs GRANT USAGE ON SCHEMA ... TO anon
--                                 ERROR: role "anon" does not exist
--   3. setup-postgrest-roles.ts   would create the roles, but it grants per
--                                 workspace schema and so refuses to run until
--                                 the schema from step 2 exists
--
-- Step 2 is unreachable and step 3 cannot precede it. The roles a trigger
-- depends on are part of installing that trigger, so they are created here and
-- step 3 keeps its real job: passwords, role membership and per-schema grants.
--
-- Guarded because roles are CLUSTER-WIDE. On a cluster already running Backenly
-- every branch below is skipped. Nothing here ALTERs an existing role: doing so
-- is what took the data plane down once already, pinned by
-- __tests__/bootstrap/postgrest-roles-idempotency.test.ts.
DO $roles$
BEGIN
  -- Powerless until something grants to them, which is per workspace schema.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN;
  END IF;

  -- The login role PostgREST authenticates as. It is granted EXECUTE on
  -- postgrest.pre_config() below, which is how PostgREST learns which schemas
  -- to serve, so registration needs it to exist just as much as grants need anon.
  --
  -- Created with NO PASSWORD, so it cannot authenticate yet. NOINHERIT is
  -- load-bearing: with INHERIT it would passively hold the union of every role
  -- it can switch into, and a request that failed to SET ROLE would run with
  -- service_role's reach.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backenly_authenticator') THEN
    CREATE ROLE backenly_authenticator LOGIN NOINHERIT;
  END IF;
END $roles$;

-- ── The registry ────────────────────────────────────────────────────────────
--
-- The served-schema list USED to live in `ALTER ROLE backenly_authenticator SET
-- pgrst.db_schemas`, PostgREST's in-database configuration. That cannot work on
-- a managed database. `pgrst.db_schemas` is a PLACEHOLDER GUC — an unreserved
-- namespace no extension defines — and PostgreSQL requires TRUE SUPERUSER to set
-- one. RDS never grants that (its master has rolsuper = false), and the PG15
-- `GRANT SET ON PARAMETER` escape hatch does not cover placeholders, so the
-- master cannot even grant itself the privilege. Measured on RDS PG 16.13:
--
--   ALTER ROLE backenly_authenticator SET pgrst.db_schemas = 'x'
--     ERROR:  permission denied to set parameter "pgrst.db_schemas"
--   GRANT SET ON PARAMETER "pgrst.db_schemas" TO backenly_admin
--     ERROR:  permission denied for parameter pgrst.db_schemas
--
-- Every workspace registration failed. So the list lives in a table, and
-- PostgREST reads it through a db-pre-config function (§ below) which calls
-- set_config() — no role setting, no superuser. PostgREST's own guidance moved
-- the same way, for the same reason.
--
-- PRIMARY KEY, not a UNIQUE index: it makes registration idempotent via
-- ON CONFLICT DO NOTHING and makes two projects registering at once safe
-- without an advisory lock.
CREATE TABLE IF NOT EXISTS public.backenly_pgrst_schema_registry (
  schema_name text PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Never reachable through the API. The registry names every served schema, so
-- exposing it would hand any client the tenant list.
REVOKE ALL ON TABLE public.backenly_pgrst_schema_registry FROM PUBLIC;

-- ── One-time migration off the role setting ─────────────────────────────────
--
-- Backfills the table from the OLD location — `pgrst.db_schemas` on the
-- authenticator — so an existing deployment keeps serving exactly the schemas it
-- was serving a moment ago. Read directly from pg_db_role_setting rather than
-- through backenly_pgrst_current_schemas(), because by the time this file
-- finishes that function reads the table instead.
--
-- The source is the SERVED LIST, never a scan of information_schema. A scan
-- would sweep in `_staging` schemas from the migration dry-run path and branch
-- clones, which are full copies of a tenant's tables. Registering one of those
-- would serve a shadow of an entire dataset under a name no dashboard shows.
--
-- FAILS CLOSED. If the legacy list holds an entry this file's own validation
-- would refuse, the install aborts rather than silently serving less (or more)
-- than before. Idempotent, and a no-op on a fresh install and on every re-run.
DO $migrate$
DECLARE
  legacy_raw text;
  legacy     text[];
  rejected   text[];
  migrated   text[];
BEGIN
  SELECT split_part(s.setting, '=', 2) INTO legacy_raw
    FROM pg_db_role_setting r
    CROSS JOIN LATERAL unnest(r.setconfig) AS s(setting)
   WHERE r.setrole = (SELECT oid FROM pg_roles WHERE rolname = 'backenly_authenticator')
     AND s.setting LIKE 'pgrst.db_schemas=%'
   LIMIT 1;

  IF legacy_raw IS NULL OR legacy_raw = '' THEN
    RETURN;  -- fresh install, or already migrated and the setting cleaned up
  END IF;

  legacy := string_to_array(legacy_raw, ',');

  -- Same pattern backenly_pgrst_register_schema enforces. Anything else in the
  -- legacy list is a schema that should never have been servable.
  SELECT array_agg(x) INTO rejected
    FROM unnest(legacy) AS x
   WHERE x !~ '^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(_br_[a-z][a-z0-9_]{1,30})?$';

  IF rejected IS NOT NULL THEN
    RAISE EXCEPTION
      'Refusing to migrate the PostgREST registry: % legacy entr(y/ies) are not canonical workspace schemas: %. Resolve by hand, then re-run.',
      array_length(rejected, 1), array_to_string(rejected, ', ');
  END IF;

  INSERT INTO public.backenly_pgrst_schema_registry(schema_name)
  SELECT unnest(legacy)
  ON CONFLICT (schema_name) DO NOTHING;

  -- Prove the migration preserved the served set exactly. A mismatch here means
  -- the table and the role setting disagree, and continuing would change which
  -- tenants are reachable.
  SELECT array_agg(schema_name ORDER BY schema_name) INTO migrated
    FROM public.backenly_pgrst_schema_registry;

  IF (SELECT array_agg(x ORDER BY x) FROM unnest(legacy) AS x)
     IS DISTINCT FROM migrated THEN
    RAISE EXCEPTION
      'PostgREST registry migration mismatch. legacy=[%] migrated=[%]. No schemas were lost, but the sets differ - inspect public.backenly_pgrst_schema_registry before proceeding.',
      array_to_string((SELECT array_agg(x ORDER BY x) FROM unnest(legacy) AS x), ','),
      array_to_string(migrated, ',');
  END IF;

  RAISE NOTICE 'PostgREST registry migrated % schema(s) off the role setting.',
    array_length(legacy, 1);
END $migrate$;

-- ── The idle schema ─────────────────────────────────────────────────────────
--
-- PostgREST refuses to start with an empty db-schemas, and a fresh install has
-- zero workspaces — so pre_config() must always name at least one schema. This
-- is that schema. It exists to be empty.
--
-- It is emphatically NOT `public`: falling back to public would serve the
-- platform's own Prisma tables — every user, project and API key — over the
-- public REST API for as long as no workspace happened to be registered.
CREATE SCHEMA IF NOT EXISTS backenly_pgrst_idle;

-- Inert by construction, not by convention. Nothing may be created here (a
-- table in this schema would be world-readable the moment the registry empties),
-- and no privilege beyond the USAGE PostgREST needs to consider it a valid
-- schema is granted.
REVOKE ALL ON SCHEMA backenly_pgrst_idle FROM PUBLIC;
REVOKE CREATE ON SCHEMA backenly_pgrst_idle FROM PUBLIC;
GRANT USAGE ON SCHEMA backenly_pgrst_idle TO anon, authenticated, service_role;

-- ── Who manages a schema's security ─────────────────────────────────────────
--
-- Backenly manages a project's access rules by default: the event trigger in
-- postgrest-ddl-sync.sql grants the API roles every table as it appears,
-- registration adds the soft-delete filter and owner-column defaults below,
-- and the application installs row-level security from its templates. A
-- project whose own migrations write its policies and grants (customer-managed
-- security) needs all of that to stop: otherwise the next CREATE TABLE widens
-- again a grant the project narrowed, and a default or policy appears that its
-- migrations never wrote.
--
-- The choice is the project's (projects."securityMode",
-- lib/security/security-mode.ts). It is mirrored here because these functions
-- run inside the database and cannot ask the application. One row per
-- customer-managed schema; a schema without a row is managed.
--
-- A table of its own, not a column of the registry: unregistering deletes the
-- registry row, and a snapshot restore unregisters (it replaces the schema),
-- so the replay's CREATE TABLEs would be granted as a managed project's. A row
-- here outlives its schema, which is harmless: a schema name is never reused.
CREATE TABLE IF NOT EXISTS public.backenly_pgrst_security_mode (
  schema_name text PRIMARY KEY
    CHECK (schema_name ~ '^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'),
  mode        text NOT NULL CHECK (mode = 'customer'),
  set_at      timestamptz NOT NULL DEFAULT now()
);

-- Written only through backenly_pgrst_set_security_mode below. A login able
-- to delete its row would hand its schema back to the blanket grants.
REVOKE ALL ON TABLE public.backenly_pgrst_security_mode FROM PUBLIC;

-- Whether a schema's security is managed by its project. A preview branch
-- (workspace_<uuid>_br_<name>) follows the project it branches: its tables are
-- served too, and a blanket grant there would open what main keeps closed.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_is_customer_managed(target_schema text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.backenly_pgrst_security_mode m
     WHERE m.mode = 'customer'
       AND m.schema_name = regexp_replace(target_schema, '_br_[a-z][a-z0-9_]{1,30}$', '')
  )
$fn$;

-- Change who manages a schema's security. Called by the application when a
-- project's admin chooses (lib/security/security-mode.ts), never on its own.
--
--   customer  Nothing that exists changes: every grant, policy, default and
--             owner stays as it is. From then on the event trigger and
--             registration grant nothing, add no policy and set no default,
--             and the platform's default privileges, which would hand the API
--             roles every table the application creates later, are taken
--             back. Backenly's own tables (users and the _-prefixed ones) stay
--             closed to the API roles, as on every project.
--   managed   Backenly's model again at once, rather than at the next CREATE
--             TABLE: the API roles are granted every table, the default
--             privileges return, and the soft-delete filter and owner defaults
--             are added where missing. The application warns before asking.
--
-- Returns the mode now in force.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_set_security_mode(target_schema text, new_mode text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  app text := public.backenly_app_role();
BEGIN
  IF target_schema IS NULL
     OR target_schema !~ '^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    RAISE EXCEPTION 'Refusing to set the security mode of %: not a canonical workspace schema', target_schema;
  END IF;
  IF new_mode IS NULL OR new_mode NOT IN ('managed', 'customer') THEN
    RAISE EXCEPTION 'Unknown security mode %: it is managed or customer', new_mode;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = target_schema) THEN
    RAISE EXCEPTION 'Refusing to set the security mode of %: it does not exist', target_schema;
  END IF;

  IF new_mode = 'customer' THEN
    INSERT INTO public.backenly_pgrst_security_mode (schema_name, mode)
    VALUES (target_schema, 'customer')
    ON CONFLICT (schema_name) DO NOTHING;
    -- What backenly_pgrst_prepare_schema set for tables the application
    -- creates. Per-schema default privileges only ever add to the global ones,
    -- so this takes back exactly what it granted and nothing else.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app) THEN
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM anon, authenticated, service_role',
        app, target_schema);
    END IF;
  ELSE
    DELETE FROM public.backenly_pgrst_security_mode WHERE schema_name = target_schema;
    PERFORM public.backenly_pgrst_prepare_schema(target_schema);
    PERFORM public.backenly_pgrst_apply_soft_delete(target_schema);
    PERFORM public.backenly_pgrst_apply_owner_defaults(target_schema);
  END IF;

  NOTIFY pgrst, 'reload schema';
  RETURN new_mode;
END;
$fn$;

-- ── Internal: read the current list ─────────────────────────────────────────
-- Signature and return value are UNCHANGED: a comma-separated text list, in
-- deterministic order. Every caller across lib/** reads through this function,
-- so swapping the storage underneath it is invisible to them. Do not change the
-- shape of this return value without auditing those callers.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_current_schemas()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT COALESCE(
    (SELECT string_agg(schema_name, ',' ORDER BY schema_name)
       FROM public.backenly_pgrst_schema_registry),
    '')
$fn$;

-- ── PostgREST db-pre-config ─────────────────────────────────────────────────
--
-- PostgREST calls this on startup AND on every `NOTIFY pgrst, 'reload config'`,
-- which is what makes registration take effect on a running process with no
-- restart. Proven against postgrest v14.15 on PostgreSQL 16 as a NON-SUPERUSER:
-- a schema registered after boot went 406 -> 200 without restarting, while an
-- already-served tenant stayed 200 across the reload.
--
-- Configure PostgREST with:  PGRST_DB_PRE_CONFIG=postgrest.pre_config
--
-- SECURITY DEFINER so backenly_authenticator needs no read on the registry
-- table itself — only USAGE here and EXECUTE below.
CREATE SCHEMA IF NOT EXISTS postgrest;
REVOKE ALL ON SCHEMA postgrest FROM PUBLIC;

CREATE OR REPLACE FUNCTION postgrest.pre_config()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT set_config(
    'pgrst.db_schemas',
    COALESCE(NULLIF(public.backenly_pgrst_current_schemas(), ''), 'backenly_pgrst_idle'),
    true)
$fn$;

REVOKE ALL ON FUNCTION postgrest.pre_config() FROM PUBLIC;

DO $pre_cfg$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backenly_authenticator') THEN
    GRANT USAGE ON SCHEMA postgrest TO backenly_authenticator;
    GRANT EXECUTE ON FUNCTION postgrest.pre_config() TO backenly_authenticator;
  END IF;
END $pre_cfg$;

-- ── Internal: drop entries whose schema no longer exists ────────────────────
-- Returns the pruned list. Never notifies on its own; callers decide when a
-- reload is appropriate so a prune inside a larger operation reloads once.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_prune_schemas()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  kept text;
BEGIN
  -- One statement instead of read-modify-write: a row whose schema is gone is
  -- deleted directly, so two prunes racing cannot resurrect each other's
  -- entries the way rewriting a whole comma-separated list could.
  DELETE FROM public.backenly_pgrst_schema_registry r
   WHERE NOT EXISTS (
     SELECT 1 FROM information_schema.schemata s WHERE s.schema_name = r.schema_name
   );

  kept := public.backenly_pgrst_current_schemas();
  RETURN COALESCE(kept, '');
END;
$fn$;

-- ── Internal: keep platform-internal tables out of PostgREST ────────────────
-- PostgREST exposes EVERY table the role can reach. The legacy executor never
-- had that property: it served only tables with a generated ApiDefinition, so
-- `users` was unreachable because nothing generated an API for it.
--
-- That difference is not cosmetic. Verified against this server, a service-role
-- request for `users` returned rows including the bcrypt `password` column. The
-- gateway could filter those, but a leak this severe should not depend on
-- application code being correct — so the privilege is removed in the database,
-- where no gateway bug, forgotten flag or direct connection can reintroduce it.
--
-- Applied on every registration rather than once at setup, because
-- ALTER DEFAULT PRIVILEGES grants on FUTURE tables: a project that creates its
-- `users` table after setup ran would otherwise be granted access automatically.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_revoke_internal(target_schema text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  t      record;
  closed integer := 0;
BEGIN
  FOR t IN
    SELECT c.relname,
           -- On the table or on a column of it. A REVOKE that takes nothing away
           -- still writes the table's catalog row, and fails a statement that has
           -- written it and not committed, or is failed by one.
           EXISTS (
             SELECT 1 FROM (SELECT c.relacl AS acl
                            UNION ALL
                            SELECT a.attacl FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attacl IS NOT NULL) held
              CROSS JOIN LATERAL aclexplode(held.acl) g
               JOIN pg_roles r ON r.oid = g.grantee
              WHERE r.rolname IN ('anon', 'authenticated', 'service_role')) AS open
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = target_schema
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       -- `users` holds end-user credentials; `_`-prefixed tables are platform
       -- internals (_token_blacklist, _backenly_presence, migration bookkeeping).
       AND (c.relname = 'users' OR c.relname LIKE '\_%')
  LOOP
    IF t.open THEN
      EXECUTE format('REVOKE ALL ON %I.%I FROM anon, authenticated, service_role', target_schema, t.relname);
    END IF;
    closed := closed + 1;
  END LOOP;
  RETURN closed;
END;
$fn$;

-- ── Internal: soft-delete parity ────────────────────────────────────────────
-- The legacy executor appends `deleted_at IS NULL` to every list, get and
-- search. PostgREST has no such concept — it returns what the table holds — so
-- cutting a project over without this makes every soft-deleted row readable
-- again. Deleting a record and having it reappear through the new data plane is
-- about the worst trust failure this migration could produce.
--
-- RESTRICTIVE is load-bearing. Policies are PERMISSIVE by default and OR
-- together, so a permissive `deleted_at IS NULL` added next to an existing
-- owner-rows policy would WIDEN access rather than narrow it — every row an
-- owner could see, plus every non-deleted row belonging to anyone. RESTRICTIVE
-- policies AND with the rest, which is the only correct shape for a filter.
--
-- service_role is deliberately not named: owner tooling, restore and the
-- autonomy loop must still see soft-deleted rows, matching the legacy
-- executor's includeSoftDeleted path.
--
-- Only applied where RLS is ALREADY enabled. Enabling it here as a side effect
-- would silently empty any table that has no permissive policy yet, turning a
-- filter into an outage. Tables carrying deleted_at WITHOUT RLS are reported by
-- backenly_pgrst_cutover_blockers() instead, because that is a cutover blocker
-- and not something to paper over.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_apply_soft_delete(target_schema text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  t       record;
  applied integer := 0;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = target_schema
      AND c.relkind IN ('r', 'p')
      AND c.relrowsecurity                       -- RLS on: policies will apply
      AND EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'deleted_at' AND a.attnum > 0 AND NOT a.attisdropped
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_policies p
        WHERE p.schemaname = target_schema AND p.tablename = c.relname
          AND p.policyname = 'bkn_pgrst_soft_delete'
      )
  LOOP
    EXECUTE format(
      'CREATE POLICY bkn_pgrst_soft_delete ON %I.%I AS RESTRICTIVE FOR SELECT '
      || 'TO anon, authenticated USING (deleted_at IS NULL)',
      target_schema, t.relname);
    applied := applied + 1;
  END LOOP;
  RETURN applied;
END;
$fn$;

-- ── Internal: owner-column defaults ─────────────────────────────────────────
-- The own-rows policy checks `owner::text = backenly_jwt_claim('sub')`, so a
-- client that simply omits the owner column fails WITH CHECK and gets a 403.
-- That is correct RLS and terrible ergonomics: the caller's identity is already
-- in the request, and making every client restate it is both boilerplate and a
-- footgun (nothing stops them restating it WRONG — the policy catches it, but
-- only after a confusing round trip).
--
-- Supabase solves this with `DEFAULT auth.uid()`. Same idea here: default the
-- owner column to the caller's `sub` claim, so an omitted owner is filled in
-- from the token rather than rejected. Verified against the live plane on
-- 2026-07-20: insert WITHOUT the owner column → 403, WITH it → 201.
--
-- A DEFAULT applies ONLY when the column is omitted, so this never overrides an
-- explicit value and cannot be used to spoof ownership — an explicit wrong
-- owner still hits WITH CHECK. For service_role and anon the claim is NULL, so
-- the default yields NULL and a NOT NULL column still (correctly) refuses an
-- ownerless insert.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_apply_owner_defaults(target_schema text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c       record;
  applied integer := 0;
  expr    text;
BEGIN
  FOR c IN
    SELECT cl.relname AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS coltype
    FROM pg_class cl
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    JOIN pg_attribute a ON a.attrelid = cl.oid
    LEFT JOIN pg_attrdef d ON d.adrelid = cl.oid AND d.adnum = a.attnum
    WHERE n.nspname = target_schema
      AND cl.relkind IN ('r', 'p')
      AND cl.relrowsecurity                    -- only tables RLS actually guards
      AND a.attnum > 0 AND NOT a.attisdropped
      AND a.attname IN ('user_id', 'userid', 'owner_id', 'author_id', 'created_by')
      AND d.adbin IS NULL                      -- never clobber an existing default
      AND format_type(a.atttypid, a.atttypmod) IN ('uuid', 'text', 'character varying')
  LOOP
    -- The claim reader returns text; a uuid column needs the cast or the
    -- DEFAULT is rejected at ALTER time (42804).
    expr := format('%I.backenly_jwt_claim(%L)', target_schema, 'sub');
    IF c.coltype = 'uuid' THEN
      expr := format('(%s)::uuid', expr);
    END IF;
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT %s',
                   target_schema, c.tbl, c.col, expr);
    applied := applied + 1;
  END LOOP;
  RETURN applied;
END;
$fn$;

-- ── Cutover readiness ───────────────────────────────────────────────────────
-- Returns one row per reason this schema is not safe to serve over PostgREST.
-- An empty result is the only thing that may precede a flag flip. This exists
-- because the dangerous failures here are all SILENT: nothing errors, the
-- dashboard stays green, and more data is visible than before.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_cutover_blockers(target_schema text)
RETURNS TABLE (table_name text, reason text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  -- 1. Soft-delete columns that no policy can filter, because RLS is off.
  RETURN QUERY
    SELECT c.relname::text,
           'has deleted_at but RLS is disabled — soft-deleted rows would be readable'::text
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = target_schema
      AND c.relkind IN ('r', 'p')
      AND NOT c.relrowsecurity
      AND EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'deleted_at' AND a.attnum > 0 AND NOT a.attisdropped
      );

  -- 2. ANY client-reachable table without RLS.
  --
  -- This became load-bearing when ApiDefinition stopped gating exposure. Under
  -- the old model a table was unreachable until an ApiDefinition existed for it,
  -- so RLS being off was survivable — two locks, one of them closed. With the
  -- catalog as the only source of truth, grants decide reachability and RLS is
  -- the ONLY row-level protection left. A table without it is readable in full
  -- by anyone holding an API key.
  --
  -- Supabase has the same property and answers it by shouting "RLS disabled" in
  -- the dashboard. A warning is not enough here: agents create tables without a
  -- human watching the screen, so this is a blocker rather than a notice.
  RETURN QUERY
    SELECT c.relname::text,
           'client-reachable but RLS is disabled — every row is readable by any API key'::text
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = target_schema
      AND c.relkind IN ('r', 'p')
      AND NOT c.relrowsecurity
      AND c.relname <> 'users'
      AND c.relname NOT LIKE '\_%'          -- internals are revoked, not RLS-gated
      AND (
        has_table_privilege('anon', c.oid, 'SELECT')
        OR has_table_privilege('authenticated', c.oid, 'SELECT')
      );

  -- 3. Internal tables still reachable by a client role. Re-checked rather than
  --    trusted: this is the account-takeover case, so it is verified against
  --    live privileges instead of assuming the revoke ran.
  RETURN QUERY
    SELECT c.relname::text,
           'internal table is still client-reachable — run backenly_pgrst_revoke_internal'::text
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = target_schema
      AND c.relkind IN ('r', 'p', 'v', 'm')
      AND (c.relname = 'users' OR c.relname LIKE '\_%')
      AND (
        has_table_privilege('anon', c.oid, 'SELECT')
        OR has_table_privilege('authenticated', c.oid, 'SELECT')
      );
END;
$fn$;

-- ── Register a workspace schema ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.backenly_pgrst_register_schema(target_schema text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  new_list text;
BEGIN
  -- The argument lands inside an ALTER ROLE ... SET statement, so it is checked
  -- against a strict pattern instead of being escaped. Only workspace schemas
  -- are registrable: without this, the function could be used to expose
  -- `public` — the platform's own Prisma schema, containing every user, project
  -- and API key — through PostgREST.
  --
  -- The pattern is the CANONICAL `workspace_<uuid>` and nothing else. It used to
  -- be `workspace_[a-zA-Z0-9_-]{1,63}`, which also matched the derived schemas
  -- this platform creates beside the real one — `workspace_<uuid>_staging` from
  -- the migration dry-run path, and branch clones. Those are full copies of a
  -- tenant's tables; registering one would serve a shadow of the entire dataset
  -- over the public API, RLS policies and all, under a name no dashboard shows.
  -- Nothing legitimate registers a non-UUID form: workspaceSchemaName() has
  -- always enforced exactly this shape.
  -- Preview branches (`_br_<slug>`) are permitted as of 2026-08-07, and ONLY
  -- because the hazard named above is now closed rather than assumed away.
  --
  -- What changed: lib/branches/engine.ts replicates row security into the clone
  -- BEFORE any data exists (INCLUDING ALL does not copy it — verified on PG 16,
  -- where a fresh clone had relrowsecurity = false and a non-privileged role
  -- read every fixture row), and lib/postgrest/registration.ts re-verifies
  -- parity against the live catalog immediately before calling this function,
  -- failing closed when it cannot.
  --
  -- `_staging` is still refused and must stay refused: the migration dry-run
  -- schema has no owner, no key binding and no policy replication, so it is
  -- exactly the unprotected copy this check was narrowed to stop.
  IF target_schema !~ '^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(_br_[a-z][a-z0-9_]{1,30})?$' THEN
    RAISE EXCEPTION 'Refusing to register schema %: not a canonical workspace or branch schema', target_schema;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.schemata WHERE schema_name = target_schema
  ) THEN
    RAISE EXCEPTION 'Refusing to register schema %: it does not exist', target_schema;
  END IF;

  -- Repair before extending: registering alongside a dangling entry would
  -- reload straight into the cross-tenant 503 described above. The pruned list
  -- is not captured — the INSERT below no longer builds on it, and reading the
  -- registry once at the end is what the caller gets back.
  PERFORM public.backenly_pgrst_prune_schemas();

  -- Grants. Registration used to omit this, on the assumption that
  -- `backenly_pgrst_on_ddl` had already granted as the tables were created.
  -- It had not: that event trigger skips any schema which is not ALREADY in the
  -- registry, so a schema being registered for the first time has none of its
  -- tables granted. Registering without granting swaps PGRST106 for a blanket
  -- 403 — the same outage wearing a different status code.
  --
  -- prepare_schema is idempotent and ends by re-asserting the credential-table
  -- revocation, so this cannot widen access to `users`.
  PERFORM public.backenly_pgrst_prepare_schema(target_schema);

  -- Close credential exposure BEFORE the schema becomes reachable. Revoking
  -- after registration would leave a window in which `users` is servable.
  -- (prepare_schema already did this; repeated because the ordering guarantee
  -- is what matters and it must not depend on another function's last line.)
  PERFORM public.backenly_pgrst_revoke_internal(target_schema);

  -- Same reasoning for soft-deleted rows: the filter has to exist before the
  -- first request can be served, not shortly after.
  --
  -- And owner defaults, so the first insert after cutover does not 403 merely
  -- for omitting a column the token already carries.
  --
  -- Neither on a schema whose project writes its own policies and defaults
  -- (backenly_pgrst_is_customer_managed): registration runs again on every
  -- self-heal and every restore, and each run would add what its migrations
  -- never wrote. prepare_schema above makes the same distinction for grants.
  IF NOT public.backenly_pgrst_is_customer_managed(target_schema) THEN
    PERFORM public.backenly_pgrst_apply_soft_delete(target_schema);
    PERFORM public.backenly_pgrst_apply_owner_defaults(target_schema);
  END IF;

  -- Idempotent, and now enforced by the PRIMARY KEY rather than by comparing
  -- against a comma-delimited string. The old substring hazard — treating
  -- `workspace_abc` as present because `workspace_abcdef` was — cannot arise
  -- from a keyed row. Two concurrent registrations of the same schema resolve
  -- to one row instead of one clobbering the other's rewritten list.
  INSERT INTO public.backenly_pgrst_schema_registry(schema_name)
  VALUES (target_schema)
  ON CONFLICT (schema_name) DO NOTHING;

  new_list := public.backenly_pgrst_current_schemas();

  -- Config first, then schema cache: reloading the cache before the new schema
  -- is in the config would rebuild it without that schema and report success.
  -- The config reload is what re-runs postgrest.pre_config(), which is how the
  -- row above reaches a running PostgREST with no restart.
  NOTIFY pgrst, 'reload config';
  NOTIFY pgrst, 'reload schema';

  RETURN new_list;
END;
$fn$;

-- ── Unregister ──────────────────────────────────────────────────────────────
-- Called before dropping a schema. The event trigger below covers the case
-- where it is not called at all.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_unregister_schema(target_schema text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  new_list text;
  removed  integer;
BEGIN
  -- Idempotent: unregistering something already absent deletes nothing, emits
  -- nothing, and is not an error. The row count — not a before/after string
  -- comparison — decides whether anything actually changed, so a concurrent
  -- unregister of a different schema cannot make this one look like a no-op.
  DELETE FROM public.backenly_pgrst_schema_registry
   WHERE schema_name = target_schema;
  GET DIAGNOSTICS removed = ROW_COUNT;

  new_list := public.backenly_pgrst_current_schemas();

  IF removed > 0 THEN
    NOTIFY pgrst, 'reload config';
    NOTIFY pgrst, 'reload schema';
  END IF;

  RETURN new_list;
END;
$fn$;

-- ── Reload without changing the list ────────────────────────────────────────
-- Prunes first so a stale entry cannot survive a reload that was meant to fix
-- things — a reload that reinstates the 503 is worse than no reload at all.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_reload()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  PERFORM public.backenly_pgrst_prune_schemas();
  NOTIFY pgrst, 'reload config';
  NOTIFY pgrst, 'reload schema';
END;
$fn$;

-- ── Automatic pruning on schema drop ────────────────────────────────────────
-- The structural guarantee. Any DROP SCHEMA — from the app, a migration, a
-- cleanup script, or a human at psql — prunes the registry in the SAME
-- transaction. If the drop rolls back, so does the prune.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_on_schema_drop()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  obj record;
BEGIN
  FOR obj IN SELECT * FROM pg_event_trigger_dropped_objects()
  LOOP
    IF obj.object_type = 'schema' AND obj.object_name LIKE 'workspace\_%' THEN
      PERFORM public.backenly_pgrst_unregister_schema(obj.object_name);
    END IF;
  END LOOP;
END;
$fn$;

DROP EVENT TRIGGER IF EXISTS backenly_pgrst_schema_drop;
CREATE EVENT TRIGGER backenly_pgrst_schema_drop
  ON sql_drop
  EXECUTE FUNCTION public.backenly_pgrst_on_schema_drop();

-- ── Automatic registration on schema create ─────────────────────────────────
-- The mirror of the drop trigger, and it is here for the same reason: because
-- the correctness of a cross-cutting invariant must not depend on every future
-- code path remembering to call a function.
--
-- It did depend on that, and the bill came due. `backenly_pgrst_register_schema`
-- shipped with the Phase 3 cutover and was wired into the one-off migration
-- script and nowhere else. Six schema-creation paths existed in the application
-- (projects route ×2, workspaceDatabase, workspaceDatabaseSetup,
-- migration-runner, end-user-auth-table) and NOT ONE of them called it. Every
-- project created after the cutover was born with a data plane that answered
--
--   PGRST106  Invalid schema: workspace_<id>
--
-- on every table, forever, while `/auth/*` and `/fn/*` kept working — so the
-- project looked alive and the failure was attributed to the user's own code.
--
-- The application now calls ensureSchemaRegistered() on each of those paths and
-- the runtime self-heals on PGRST106. This trigger is the layer that does not
-- care whether either of those was done correctly: any CREATE SCHEMA matching
-- the canonical name registers in the SAME transaction, whatever created it. If
-- the create rolls back, so does the registration.
--
-- Safe against recursion: `register_schema` performs ALTER ROLE, and Postgres
-- does not fire event triggers for shared objects (roles, databases,
-- tablespaces), so this cannot re-enter itself.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_on_schema_create()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  obj  record;
  name text;
BEGIN
  FOR obj IN SELECT * FROM pg_event_trigger_ddl_commands()
  LOOP
    CONTINUE WHEN obj.command_tag <> 'CREATE SCHEMA';
    CONTINUE WHEN obj.objid IS NULL;

    -- The name is read from the CATALOG, not from `object_identity`.
    --
    -- `object_identity` returns the identifier AS SQL WOULD WRITE IT, which for
    -- a workspace schema means QUOTED — the name contains hyphens, so Postgres
    -- reports `"workspace_7e65…"`, not `workspace_7e65…`. Matching the pattern
    -- below against that string never succeeds, and because the whole function
    -- then falls through silently, the trigger fired correctly on every CREATE
    -- SCHEMA and registered nothing. Caught by round-tripping a real schema on
    -- production rather than by reading the code.
    --
    -- pg_namespace.nspname is the raw name with no quoting decision applied.
    SELECT n.nspname INTO name FROM pg_namespace n WHERE n.oid = obj.objid;
    CONTINUE WHEN name IS NULL;

    -- Canonical names only. Derived schemas (`..._staging`, branch clones) are
    -- full copies of tenant data and must never become client-reachable.
    CONTINUE WHEN name !~
      '^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

    PERFORM public.backenly_pgrst_register_schema(name);
  END LOOP;
END;
$fn$;

DROP EVENT TRIGGER IF EXISTS backenly_pgrst_schema_create;
CREATE EVENT TRIGGER backenly_pgrst_schema_create
  ON ddl_command_end
  WHEN TAG IN ('CREATE SCHEMA')
  EXECUTE FUNCTION public.backenly_pgrst_on_schema_create();

-- ── Grants ──────────────────────────────────────────────────────────────────
-- The app may register, unregister and reload. It may not read or write the
-- underlying role settings by any other route.
REVOKE ALL ON FUNCTION public.backenly_pgrst_current_schemas() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_pgrst_prune_schemas() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_pgrst_apply_owner_defaults(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_pgrst_revoke_internal(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_pgrst_register_schema(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_pgrst_unregister_schema(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_pgrst_reload() FROM PUBLIC;
-- Nobody calls these two but their owner: backenly_pgrst_on_ddl (postgrest-ddl-sync.sql) runs
-- apply_soft_delete as its definer, and the cutover report is read by operators as the owner. Left
-- with PostgreSQL's default EXECUTE for PUBLIC, any role that can run SQL could create the soft-delete
-- policy on another schema's tables and read another schema's report.
REVOKE ALL ON FUNCTION public.backenly_pgrst_apply_soft_delete(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_pgrst_cutover_blockers(text) FROM PUBLIC;
-- The application asks and sets who manages a schema's security; nothing else
-- may, since the answer decides what the event trigger grants.
REVOKE ALL ON FUNCTION public.backenly_pgrst_is_customer_managed(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_pgrst_set_security_mode(text, text) FROM PUBLIC;

DO $grant$
DECLARE r text := public.backenly_app_role();
BEGIN
  -- Skipped rather than failed when the role is absent: the functions are still
  -- installed and a later run grants them, which is what makes this re-runnable.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_pgrst_is_customer_managed(text) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_pgrst_set_security_mode(text, text) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_pgrst_revoke_internal(text) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_pgrst_current_schemas() TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_pgrst_register_schema(text) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_pgrst_unregister_schema(text) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_pgrst_reload() TO %I', r);
  END IF;
END $grant$;
