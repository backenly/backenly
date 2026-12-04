-- ============================================================================
-- A project's own SQL functions, and the role they run as
-- ============================================================================
--
-- A project creates PostgreSQL functions with apply_migration (CREATE FUNCTION,
-- lib/sql-functions/) and its app calls them at /rpc/{name}. Each function runs
-- as its project's function role, never as the role that calls it:
--
--   SECURITY DEFINER, owned by bkn_sqlfn_<16 random hex>, with
--   SET search_path = "<project schema>", pg_temp
--
-- The role is NOLOGIN, holds no membership of any other role, and is given only
-- what the REST API's `authenticated` role is given in its project's schemas
-- (the project's own schema and its preview branches' schemas): USAGE on the
-- schema, SELECT, INSERT, UPDATE and DELETE on its tables, USAGE and SELECT on
-- its sequences. Never `users`, which holds end users' credentials, nor a table
-- whose name starts with `_`, which are Backenly's own. It has no CREATE on any
-- schema. So a function reaches its own project's tables, as a signed-in user
-- of the app could, and nothing else, whoever calls it; and PostgreSQL refuses
-- SET ROLE and SET SESSION AUTHORIZATION inside a SECURITY DEFINER function.
-- Row security applies to it as to every role but a table's owner: the
-- project's policies carry no TO clause and read the caller's claims
-- (request.jwt.claims), which PostgREST sets for the call.
--
-- The role's name is random and kept per project (Project.sqlFunctionRole in
-- the platform database, and the table below in the project's own database,
-- where the event trigger reads it); it is never derived from the project id.
--
-- The app role cannot CREATE ROLE, and a function's new owner needs CREATE on
-- the schema for ALTER FUNCTION … OWNER TO, so the steps that need either run
-- in the SECURITY DEFINER helpers below, owned by the installer:
--
--   backenly_sqlfn_role_ensure(schema, role)  create the role and record it
--   backenly_sqlfn_role_sync(schema)          its grants in one schema (called by
--                                             the DDL event trigger for each new
--                                             table, scripts/sql/postgrest-ddl-sync.sql)
--   backenly_sqlfn_adopt(schema, name)        check a function and hand it to the role
--   backenly_sqlfn_adopt_all(schema)          the same for every function in a schema,
--                                             after a restore
--   backenly_sqlfn_set_execute(fn, role, on)  who may call one function
--   backenly_sqlfn_role_drop(role)            when the project is deleted
--
-- backenly_sql_functions_version() is the database's capability flag: where it
-- is missing, Backenly says functions are not available on this database yet.
--
-- Installed by scripts/postgrest-install.sh after postgrest-ddl-sync.sql, which
-- defines public.backenly_app_role(). Idempotent. Creates no event trigger.
-- ============================================================================

DO $$
BEGIN
  IF to_regprocedure('public.backenly_app_role()') IS NULL THEN
    RAISE EXCEPTION 'sql-functions.sql needs public.backenly_app_role(). Install through scripts/postgrest-install.sh, which applies the files in order.';
  END IF;
END $$;

-- Which role runs each project's functions. Written only by the helpers.
CREATE TABLE IF NOT EXISTS public.backenly_sql_function_roles (
  schema_name text PRIMARY KEY
    CHECK (schema_name ~ '^workspace_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  role_name   text NOT NULL UNIQUE CHECK (role_name ~ '^bkn_sqlfn_[0-9a-f]{16}$'),
  created_at  timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.backenly_sql_function_roles FROM PUBLIC;

-- The capability flag, and the version of these helpers.
CREATE OR REPLACE FUNCTION public.backenly_sql_functions_version() RETURNS integer
LANGUAGE sql IMMUTABLE AS $fn$ SELECT 1 $fn$;

-- A project's schema for one of its schemas: itself, or the schema a preview
-- branch's schema belongs to. Null for anything else.
CREATE OR REPLACE FUNCTION public.backenly_sqlfn_base_schema(p_schema text) RETURNS text
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT substring(p_schema FROM '^(workspace_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_br_[a-z0-9_]+)?$')
$fn$;

-- The role's grants in one of its project's schemas, as `authenticated` has
-- them there, without `users` and `_` tables. False when the schema belongs to
-- no project with a function role, or its project's own migrations manage its
-- grants (customer-managed security), or it does not exist.
CREATE OR REPLACE FUNCTION public.backenly_sqlfn_role_sync(p_schema text) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  base text := public.backenly_sqlfn_base_schema(p_schema);
  r    text;
  t    text;
BEGIN
  IF base IS NULL THEN
    RETURN false;
  END IF;
  SELECT role_name INTO r FROM public.backenly_sql_function_roles WHERE schema_name = base;
  IF r IS NULL OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
     OR NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = p_schema) THEN
    RETURN false;
  END IF;
  -- Two statements: PL/pgSQL plans an expression whole.
  IF to_regprocedure('public.backenly_pgrst_is_customer_managed(text)') IS NOT NULL THEN
    IF public.backenly_pgrst_is_customer_managed(base) THEN
      RETURN false;
    END IF;
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', p_schema, r);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', p_schema, r);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', p_schema, r);
  -- Last: the grant above covers them too.
  FOR t IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = p_schema AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND (c.relname = 'users' OR c.relname LIKE '\_%')
  LOOP
    EXECUTE format('REVOKE ALL ON %I.%I FROM %I', p_schema, t, r);
  END LOOP;
  RETURN true;
END;
$fn$;

-- Create a project's function role, record it, and give it its grants in the
-- project's schema and each preview branch's. The name comes from the app,
-- random, and is checked here; a schema keeps the role it was first given, and
-- a role nobody recorded is never taken over.
CREATE OR REPLACE FUNCTION public.backenly_sqlfn_role_ensure(p_schema text, p_role text) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  app    text := public.backenly_app_role();
  mapped text;
  s      text;
BEGIN
  IF p_schema IS NULL OR public.backenly_sqlfn_base_schema(p_schema) IS DISTINCT FROM p_schema THEN
    RAISE EXCEPTION 'not a project schema: %', p_schema USING ERRCODE = '22023';
  END IF;
  IF p_role IS NULL OR p_role !~ '^bkn_sqlfn_[0-9a-f]{16}$' THEN
    RAISE EXCEPTION 'not a function role name: %', p_role USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = p_schema) THEN
    RAISE EXCEPTION 'schema % does not exist', p_schema USING ERRCODE = '3F000';
  END IF;

  SELECT role_name INTO mapped FROM public.backenly_sql_function_roles WHERE schema_name = p_schema;
  IF mapped IS NOT NULL AND mapped <> p_role THEN
    RAISE EXCEPTION 'schema % already runs its functions as another role', p_schema USING ERRCODE = '42710';
  END IF;
  IF mapped IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.backenly_sql_function_roles WHERE role_name = p_role)
       OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = p_role) THEN
      RAISE EXCEPTION 'role % exists already', p_role USING ERRCODE = '42710';
    END IF;
    EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT', p_role);
    INSERT INTO public.backenly_sql_function_roles (schema_name, role_name) VALUES (p_schema, p_role);
  END IF;

  IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = p_role)) THEN
    RAISE EXCEPTION 'role % is a member of another role', p_role USING ERRCODE = '42501';
  END IF;
  -- The application replaces, grants and drops the functions this role owns.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app) AND NOT pg_has_role(app, p_role, 'MEMBER') THEN
    EXECUTE format(CASE WHEN current_setting('server_version_num')::int >= 160000
                        THEN 'GRANT %I TO %I WITH INHERIT TRUE, SET TRUE'
                        ELSE 'GRANT %I TO %I' END, p_role, app);
  END IF;

  FOR s IN SELECT nspname FROM pg_namespace WHERE public.backenly_sqlfn_base_schema(nspname) = p_schema LOOP
    PERFORM public.backenly_sqlfn_role_sync(s);
  END LOOP;
  RETURN p_role;
END;
$fn$;

-- Check each function of this name in this schema and give the project's
-- function role the ones it does not own yet, callable by `authenticated` and
-- `service_role`, not by PUBLIC (so not by `anon` either). A function is one
-- Backenly may run only as written by lib/sql-functions/: LANGUAGE sql or
-- plpgsql, SECURITY DEFINER, its search_path exactly the schema and pg_temp,
-- not LEAKPROOF, a function and not a procedure. Anything else is refused and
-- nothing is handed over. Returns how many changed owner.
CREATE OR REPLACE FUNCTION public.backenly_sqlfn_adopt(p_schema text, p_name text) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  base   text := public.backenly_sqlfn_base_schema(p_schema);
  r      text;
  r_oid  oid;
  want   text;
  f      record;
  n      integer := 0;
BEGIN
  IF base IS NULL THEN
    RAISE EXCEPTION 'not a project schema: %', p_schema USING ERRCODE = '22023';
  END IF;
  IF p_name IS NULL OR p_name !~ '^[a-z][a-z0-9_]{0,62}$' THEN
    RAISE EXCEPTION 'not a function name: %', p_name USING ERRCODE = '22023';
  END IF;
  SELECT role_name INTO r FROM public.backenly_sql_function_roles WHERE schema_name = base;
  SELECT oid INTO r_oid FROM pg_roles WHERE rolname = r;
  IF r_oid IS NULL THEN
    RAISE EXCEPTION 'schema % has no function role', base USING ERRCODE = '42704';
  END IF;
  want := 'search_path=' || quote_ident(p_schema) || ', pg_temp';

  FOR f IN
    SELECT p.oid::regprocedure AS sig, p.proowner, l.lanname, p.prosecdef, p.proconfig, p.proleakproof, p.prokind
      FROM pg_proc p
      JOIN pg_namespace ns ON ns.oid = p.pronamespace
      JOIN pg_language l ON l.oid = p.prolang
     WHERE ns.nspname = p_schema AND p.proname = p_name
  LOOP
    IF f.prokind <> 'f' OR f.lanname NOT IN ('sql', 'plpgsql') OR NOT f.prosecdef OR f.proleakproof
       OR f.proconfig IS DISTINCT FROM ARRAY[want] THEN
      RAISE EXCEPTION 'function % is not written the way Backenly runs project functions', f.sig
        USING ERRCODE = '42501';
    END IF;
    IF f.proowner <> r_oid THEN
      EXECUTE format('GRANT CREATE ON SCHEMA %I TO %I', p_schema, r);
      EXECUTE format('ALTER FUNCTION %s OWNER TO %I', f.sig, r);
      EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM %I', p_schema, r);
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f.sig);
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END;
$fn$;

-- Every function in a project schema that its function role should own and
-- does not: after a snapshot restore or a move between databases, which
-- re-create functions under whoever ran them. Backenly's own functions in the
-- schema (backenly_, bkn_, pgrst_ or a leading underscore, and anything an
-- extension owns) are left alone; any other function is checked and handed
-- over as backenly_sqlfn_adopt does, or the call fails and nothing changes.
CREATE OR REPLACE FUNCTION public.backenly_sqlfn_adopt_all(p_schema text) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  nm text;
  n  integer := 0;
BEGIN
  IF public.backenly_sqlfn_base_schema(p_schema) IS NULL THEN
    RAISE EXCEPTION 'not a project schema: %', p_schema USING ERRCODE = '22023';
  END IF;
  FOR nm IN
    SELECT DISTINCT p.proname
      FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
     WHERE ns.nspname = p_schema AND p.prokind = 'f'
       AND p.proname !~ '^(backenly_|bkn_|pgrst_|_)'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    n := n + public.backenly_sqlfn_adopt(p_schema, nm);
  END LOOP;
  RETURN n;
END;
$fn$;

-- Who may call one of a project's functions. Only a function its project's
-- function role owns, and only the REST API's roles by name; PUBLIC may be
-- revoked, never granted, since it would include `anon` without naming it.
CREATE OR REPLACE FUNCTION public.backenly_sqlfn_set_execute(p_function regprocedure, p_role text, p_allow boolean) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  sch    text;
  owner  oid;
  mapped text;
BEGIN
  SELECT ns.nspname, p.proowner INTO sch, owner
    FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace WHERE p.oid = p_function;
  SELECT role_name INTO mapped FROM public.backenly_sql_function_roles
   WHERE schema_name = public.backenly_sqlfn_base_schema(sch);
  IF mapped IS NULL OR owner IS DISTINCT FROM (SELECT oid FROM pg_roles WHERE rolname = mapped) THEN
    RAISE EXCEPTION '% is not one of this project''s functions', p_function USING ERRCODE = '42501';
  END IF;
  IF p_role IS NULL OR p_role NOT IN ('anon', 'authenticated', 'service_role', 'public') THEN
    RAISE EXCEPTION 'EXECUTE is given to anon, authenticated or service_role, not %', p_role USING ERRCODE = '22023';
  END IF;
  IF p_allow AND p_role = 'public' THEN
    RAISE EXCEPTION 'EXECUTE is granted to anon, authenticated or service_role by name, not to PUBLIC' USING ERRCODE = '22023';
  END IF;
  EXECUTE format(
    CASE WHEN p_allow THEN 'GRANT EXECUTE ON FUNCTION %s TO %s' ELSE 'REVOKE EXECUTE ON FUNCTION %s FROM %s' END,
    p_function, CASE WHEN p_role = 'public' THEN 'PUBLIC' ELSE quote_ident(p_role) END);
END;
$fn$;

-- Drop a project's function role when the project is deleted
-- (lib/projects/logins.ts), as backenly_fn_role_drop does for function logins
-- (scripts/sql/function-roles.sql): its schemas are gone by then, so DROP OWNED
-- clears what is left in this database. When anything outside it still names
-- the role, it is kept (it cannot log in) and the answer is false.
CREATE OR REPLACE FUNCTION public.backenly_sqlfn_role_drop(p_role text) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF p_role IS NULL OR p_role !~ '^bkn_sqlfn_[0-9a-f]{16}$' THEN
    RAISE EXCEPTION 'not a function role: %', p_role USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = p_role) THEN
    DELETE FROM public.backenly_sql_function_roles WHERE role_name = p_role;
    RETURN true;
  END IF;
  IF NOT pg_has_role(current_user, p_role, 'USAGE') THEN
    EXECUTE format(CASE WHEN current_setting('server_version_num')::int >= 160000
                        THEN 'GRANT %I TO %I WITH INHERIT TRUE, SET FALSE'
                        ELSE 'GRANT %I TO %I' END, p_role, current_user);
  END IF;
  EXECUTE format('DROP OWNED BY %I', p_role);
  DELETE FROM public.backenly_sql_function_roles WHERE role_name = p_role;
  IF EXISTS (
    SELECT 1 FROM pg_shdepend s
     WHERE s.refclassid = 'pg_authid'::regclass
       AND s.refobjid = (SELECT oid FROM pg_roles WHERE rolname = p_role)
       AND s.dbid <> (SELECT oid FROM pg_database WHERE datname = current_database())
  ) THEN
    RETURN false;
  END IF;
  EXECUTE format('DROP ROLE %I', p_role);
  RETURN true;
END;
$fn$;

REVOKE ALL ON FUNCTION public.backenly_sqlfn_role_sync(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_sqlfn_role_ensure(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_sqlfn_adopt(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_sqlfn_adopt_all(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_sqlfn_set_execute(regprocedure, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_sqlfn_role_drop(text) FROM PUBLIC;

DO $$
DECLARE r text := public.backenly_app_role();
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_sqlfn_role_sync(text) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_sqlfn_role_ensure(text, text) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_sqlfn_adopt(text, text) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_sqlfn_adopt_all(text) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_sqlfn_set_execute(regprocedure, text, boolean) TO %I', r);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_sqlfn_role_drop(text) TO %I', r);
  END IF;
END $$;
