-- PHASE 3 — keep PostgREST in step with a schema that changes constantly.
--
-- Backenly's whole premise is that an agent creates tables at runtime. PostgREST
-- caches the schema at startup and does NOT re-read it on its own, so a table
-- created a second ago does not exist as far as PostgREST is concerned:
--
--   404  {"code":"PGRST205","message":"Could not find the table
--         '<schema>.<table>' in the schema cache"}
--
-- That is the exact symptom this whole program started from — "not even a single
-- api generated". Under the legacy executor a new table worked immediately
-- because every request read the live catalog. Moving to PostgREST reintroduces
-- the failure unless the cache is refreshed on every DDL change.
--
-- A new table also has NO grants, so even after a reload PostgREST answers 403.
-- ALTER DEFAULT PRIVILEGES is not sufficient on its own: it applies per
-- CREATING ROLE, so a table created by a role nobody configured defaults to
-- unreachable. Grants are therefore issued explicitly, per table, as it appears.
--
-- Doing this from application code would mean finding every path that emits DDL
-- — the AI executor, MCP, migrations, branch clones, the table-lifecycle kernel,
-- and whatever is added next. One of them would be missed, and the failure is a
-- table that silently 404s. An event trigger fires for all of them, including
-- paths that do not exist yet.
--
-- Run as superuser:
--   psql -d backenly -f postgrest-ddl-sync.sql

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

-- ── Give the API roles a schema's tables ────────────────────────────────────
-- Every table, view and sequence to authenticated and service_role, and reading
-- to anon, but for Backenly's own tables (backenly_pgrst_revoke_internal,
-- postgrest-schema-registry.sql). On projects Backenly secures only: the callers
-- below ask first, and it runs with their rights, having none of its own.
--
-- Each grant only where it is missing. GRANT ... ON ALL TABLES writes every
-- table's catalog row again and takes no lock on any, so a CREATE TABLE failed
-- with "tuple concurrently updated" whenever something else had written one of
-- them and not committed: another CREATE TABLE in the same schema, or the sync
-- of the project's direct logins (scripts/setup-direct-access.sql).
CREATE OR REPLACE FUNCTION public.backenly_pgrst_grant_tables(target_schema text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  g record;
BEGIN
  FOR g IN
    SELECT c.relname, k.word, w.role, k.privs
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN (VALUES ('anon'), ('authenticated'), ('service_role')) AS w(role)
     CROSS JOIN LATERAL (
       SELECT CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS word,
              CASE WHEN c.relkind = 'S' THEN CASE WHEN w.role <> 'anon' THEN ARRAY['USAGE', 'SELECT'] END
                   WHEN w.role = 'anon' THEN ARRAY['SELECT']
                   ELSE ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] END AS privs) k
     WHERE n.nspname = target_schema
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
       AND (c.relkind = 'S' OR NOT (c.relname = 'users' OR c.relname LIKE '\_%'))
       AND EXISTS (
         SELECT 1 FROM unnest(k.privs) AS p(priv)
          WHERE NOT EXISTS (
            SELECT 1 FROM aclexplode(c.relacl) a
             WHERE a.grantee = (SELECT r.oid FROM pg_roles r WHERE r.rolname = w.role) AND a.privilege_type = p.priv))
     ORDER BY c.oid, w.role
  LOOP
    EXECUTE format('GRANT %s ON %s %I.%I TO %I', array_to_string(g.privs, ', '), g.word, target_schema, g.relname, g.role);
  END LOOP;
END;
$fn$;

-- ── Prepare a schema for PostgREST ──────────────────────────────────────────
-- Grants + default privileges + internal-table revocation, idempotent. Called at
-- cutover; safe to re-run at any time.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_prepare_schema(target_schema text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF target_schema !~ '^workspace_[a-zA-Z0-9_-]{1,63}$' THEN
    RAISE EXCEPTION 'Refusing to prepare %: not a workspace schema', target_schema;
  END IF;

  -- A project whose own migrations write its grants (customer-managed
  -- security, backenly_pgrst_is_customer_managed in
  -- postgrest-schema-registry.sql) keeps every one of them: nothing is granted
  -- and no default privilege is set. This runs again on every registration,
  -- self-heal and restore, so granting here would undo each REVOKE the project
  -- made. Backenly's own tables are still closed to the API roles, as on every
  -- project.
  --
  -- Asked only once the helper exists: postgrest-install.sh installs it
  -- first, but a database that took this file without the newer registry file
  -- must keep provisioning rather than fail every CREATE SCHEMA. Two
  -- statements, not one AND: PL/pgSQL plans an expression whole, so a call in
  -- the same expression is resolved even when the test before it is false.
  IF to_regprocedure('public.backenly_pgrst_is_customer_managed(text)') IS NOT NULL THEN
    IF public.backenly_pgrst_is_customer_managed(target_schema) THEN
      PERFORM public.backenly_pgrst_revoke_internal(target_schema);
      RETURN;
    END IF;
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO anon, authenticated, service_role', target_schema);
  PERFORM public.backenly_pgrst_grant_tables(target_schema);

  -- Default privileges for the roles that actually emit DDL here. Recorded for
  -- both because tables arrive from the app connection and from migrations run
  -- as the owner, and a default set for only one of them leaves the other's
  -- tables unreachable.
  EXECUTE (
    format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I
       GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated, service_role',
      public.backenly_app_role(), target_schema));
  EXECUTE (
    format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I
       GRANT SELECT ON TABLES TO anon', public.backenly_app_role(), target_schema));

  -- Runs LAST: the default privileges above give a credential table to the API
  -- roles the moment it is made, and an older install granted every table.
  PERFORM public.backenly_pgrst_revoke_internal(target_schema);
END;
$fn$;

-- ── React to DDL ────────────────────────────────────────────────────────────
-- Fires after any successful DDL. Only acts on schemas PostgREST is actually
-- serving, so projects still on the legacy executor cost nothing.
CREATE OR REPLACE FUNCTION public.backenly_pgrst_on_ddl()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  obj        record;
  registered text[];
  touched    boolean := false;
  sch        text;
  customer   boolean;
BEGIN
  registered := string_to_array(public.backenly_pgrst_current_schemas(), ',');
  IF registered IS NULL OR array_length(registered, 1) IS NULL THEN
    RETURN;
  END IF;

  FOR obj IN SELECT * FROM pg_event_trigger_ddl_commands()
  LOOP
    CONTINUE WHEN obj.schema_name IS NULL;

    -- Something moved into a change's vault (workspace_<id>_r<seq>, where a
    -- governed change keeps what it removed; lib/changes/preserve.ts) has left
    -- the schema PostgREST serves, and this trigger sees only the schema it
    -- moved to. PostgREST must forget it. A vault is never served, so nothing
    -- is granted there.
    IF obj.schema_name ~ '_r[0-9]+$'
       AND regexp_replace(obj.schema_name, '_r[0-9]+$', '') = ANY (registered) THEN
      touched := true;
      CONTINUE;
    END IF;

    CONTINUE WHEN NOT (obj.schema_name = ANY (registered));

    sch := obj.schema_name;
    touched := true;
    -- A project that writes its own grants, policies and defaults
    -- (customer-managed security, postgrest-schema-registry.sql) gets none of
    -- the three below. The schema-cache reload at the end still happens, so a
    -- table, view or function it creates is served at once, and Backenly's own
    -- tables are still closed to the API roles. Asked only once the helper
    -- exists, as in prepare_schema: a failing event trigger aborts the DDL
    -- that fired it, in every schema of the database.
    customer := false;
    IF to_regprocedure('public.backenly_pgrst_is_customer_managed(text)') IS NOT NULL THEN
      customer := public.backenly_pgrst_is_customer_managed(sch);
    END IF;

    -- A newly created table has no grants; without this it is visible in the
    -- cache but answers 403, which reads like a permissions bug rather than a
    -- provisioning gap.
    IF obj.command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') THEN
      -- This looks at every table, not only the new one, and so gives back
      -- what was narrowed, which is exactly what must not happen to a grant a
      -- customer-managed project narrowed.
      IF NOT customer THEN
        PERFORM public.backenly_pgrst_grant_tables(sch);
      END IF;
      -- Re-assert the exclusion: the default privileges cover `users` too if
      -- the project just created it.
      PERFORM public.backenly_pgrst_revoke_internal(sch);
    END IF;

    -- Soft-delete parity has to be re-applied on ALTER as well as CREATE: a
    -- table that gains `deleted_at` later would otherwise serve deleted rows
    -- until someone re-registered the schema by hand. Cheap and idempotent —
    -- the function only touches tables that lack the policy.
    IF NOT customer AND obj.command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO', 'ALTER TABLE') THEN
      PERFORM public.backenly_pgrst_apply_soft_delete(sch);
      -- A table that gains an owner column later must get its default too, or
      -- inserts against it start 403ing for no visible reason.
      PERFORM public.backenly_pgrst_apply_owner_defaults(sch);
    END IF;
  END LOOP;

  -- One notification per DDL statement, not per object: a migration creating
  -- twenty tables should trigger one cache rebuild, not twenty.
  IF touched THEN
    NOTIFY pgrst, 'reload schema';
  END IF;
END;
$fn$;

DROP EVENT TRIGGER IF EXISTS backenly_pgrst_ddl_sync;
CREATE EVENT TRIGGER backenly_pgrst_ddl_sync
  ON ddl_command_end
  EXECUTE FUNCTION public.backenly_pgrst_on_ddl();

-- ── React to drops ──────────────────────────────────────────────────────────
-- ddl_command_end reports what a statement created or altered, never what it
-- dropped: DROP TABLE, DROP VIEW and DROP FUNCTION reach the trigger above with
-- nothing to look at. PostgREST then kept the dropped table in its cache and
-- answered requests for it with a database error, and kept offering a dropped
-- function, until something else reloaded it. sql_drop lists what went.
--
-- A dropped schema is left to the registry, which unregisters it and reloads
-- (backenly_pgrst_on_schema_drop in postgrest-schema-registry.sql).
CREATE OR REPLACE FUNCTION public.backenly_pgrst_on_drop()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  registered text[];
BEGIN
  registered := string_to_array(public.backenly_pgrst_current_schemas(), ',');
  IF registered IS NULL OR array_length(registered, 1) IS NULL THEN
    RETURN;
  END IF;

  -- One notification per statement, however many objects it dropped.
  IF EXISTS (
    SELECT 1 FROM pg_event_trigger_dropped_objects() d
     WHERE d.object_type <> 'schema' AND d.schema_name = ANY (registered)
  ) THEN
    NOTIFY pgrst, 'reload schema';
  END IF;
END;
$fn$;

DROP EVENT TRIGGER IF EXISTS backenly_pgrst_drop_sync;
CREATE EVENT TRIGGER backenly_pgrst_drop_sync
  ON sql_drop
  EXECUTE FUNCTION public.backenly_pgrst_on_drop();

REVOKE ALL ON FUNCTION public.backenly_pgrst_prepare_schema(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_pgrst_grant_tables(text) FROM PUBLIC;

DO $grant$
DECLARE r text := public.backenly_app_role();
BEGIN
  -- Skipped rather than failed when the role is absent: the functions are still
  -- installed and a later run grants them, which is what makes this re-runnable.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_pgrst_prepare_schema(text) TO %I', r);
  END IF;
END $grant$;

-- ── The definer must be able to set defaults FOR the app role ───────────────
--
-- `backenly_pgrst_prepare_schema` is SECURITY DEFINER and runs
-- `ALTER DEFAULT PRIVILEGES FOR ROLE <app role>`. PostgreSQL permits that only
-- to a role that is a MEMBER of the role whose defaults are being set. The
-- definer is the function's owner, so unless that owner is a member of the app
-- role, the statement raises 42501 for every caller — and nothing in the
-- install notices, because the functions are created correctly.
--
-- What that costs is out of all proportion to the missing grant. The CREATE
-- SCHEMA event trigger reaches register_schema, register_schema performs
-- prepare_schema, and a failing event trigger ABORTS THE STATEMENT THAT FIRED
-- IT. So `CREATE SCHEMA workspace_<uuid>` fails outright and rolls back: the
-- deployment cannot provision a single new project, while every existing
-- workspace keeps working and every health check stays green.
--
-- Measured on AWS staging on 2026-09-22, where the functions are owned by the
-- managed instance's administrative role and the application runs as a separate
-- unprivileged role that the owner was never made a member of.
--
-- This runs LAST in the install, after both files, so the owner it reads is the
-- owner the cluster will actually run these functions as. It grants to that
-- OWNER rather than to CURRENT_USER: on a re-install the two differ, because
-- CREATE OR REPLACE FUNCTION leaves ownership alone.
--
-- It raises rather than warns. A warning here is a silent promise that project
-- creation works, and the whole point of this block is that nothing else in the
-- system reports the failure until a customer's first project.
DO $membership$
DECLARE
  r     text := public.backenly_app_role();
  owner text;
BEGIN
  IF r IS NULL OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
    -- The app role arrives with setup-app-role on a fresh cluster. Skipped
    -- rather than failed, for the same reason the EXECUTE grant above is.
    RETURN;
  END IF;

  SELECT pg_get_userbyid(p.proowner) INTO owner
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'backenly_pgrst_prepare_schema';

  IF owner IS NULL OR pg_has_role(owner, r, 'MEMBER') THEN
    -- Already satisfied, including the common case where the owner IS the app
    -- role because one credential installed and runs everything.
    RETURN;
  END IF;

  BEGIN
    EXECUTE format('GRANT %I TO %I', r, owner);
  EXCEPTION WHEN insufficient_privilege THEN
    -- RAISE takes % placeholders only; %I belongs to format(). Quoting the
    -- names for the hand-run command is done with format() below.
    RAISE EXCEPTION
      'Installed, but role % cannot set default privileges for role %: it is not a member of it, so every CREATE SCHEMA workspace_<uuid> will fail with 42501 and no project can be provisioned. Re-run this install as a role that may administer %, or grant it by hand: %',
      owner, r, r, format('GRANT %I TO %I;', r, owner);
  END;
END $membership$;
