-- ============================================================================
-- A project's own schemas and roles
-- ============================================================================
-- Backenly keeps a project's tables in one schema, workspace_<id>. An
-- application that isolates its plugins, its tenants or its services gives
-- each of them a schema and a role instead, as on any PostgreSQL server. In a
-- project's own database its read-write login does that so:
--
--   CREATE SCHEMA reports;                                   -- plain SQL
--   SELECT backenly.create_role('plugin_slack',              -- a role that logs
--            '<password>', 'plugin_slack');                  -- in, and its schema
--   GRANT SELECT ON orders TO <the role that returned>;      -- plain SQL again
--
-- Only while the project's admin allows schema changes over that login
-- (scripts/setup-direct-access.sql, section 5b), and only in a database that
-- holds one project (section 5c). Backenly manages none of it: no REST API, no
-- row-level security rules, no History. It keeps what it must: the schemas
-- count towards the project's database size, and the roles stop, start and go
-- with the project.
--
-- workspace_<id> stays Backenly's to manage, so what is in it is the project's
-- and stands on its own (section 6): the roles may be granted its use and make
-- nothing there, and nothing there may use a schema of the project's own. Those
-- may use the project's tables as they like.
--
-- ── Why making a role is a function call ────────────────────────────────────
-- The rest is plain SQL, and CREATE ROLE would be too if a project had a
-- server to itself. Its database is one of many on an instance, and roles
-- belong to the instance, which leaves CREATEROLE two ways to go wrong:
--
--   - Its holder makes roles of any name. Two projects that both want
--     "plugin_slack" would collide, and one could take the name Backenly is
--     about to give another project's login. Here the role's name is made for
--     it: bkn_role_<the database>_<random>. Every login on the instance can
--     read pg_roles, and that name tells the others nothing. The project calls
--     the role by the name it chose (backenly.role_name).
--   - Logins connect through the connection pooler, which can sign one in only
--     while it is served exactly the SCRAM verifier the server holds
--     (tools/managed-db/regional/sql/pooler.sql). Amazon RDS shows a stored
--     verifier to nobody and PostgreSQL fires no event trigger for CREATE ROLE,
--     so a login made with it could never be served. Made here, its verifier is
--     computed here.
--
-- ── How the pooler learns of a login ────────────────────────────────────────
-- The pooler looks logins up in a database of its own, and a session in this
-- one cannot write there. Both can read the instance's shared catalogs, and so
-- can every login. So the verifier is sealed under a key that only tables of
-- the administrator's hold, here and in the pooler's database, and kept as the
-- role's comment, where backenly_pooler.lookup opens it. The login is served
-- from the moment the transaction that made it commits, whatever else runs.
--
-- The key is this database's own, derived from one the pooler's database
-- keeps. Sealing is encrypt-then-MAC with HMAC-SHA-256 for both: a keystream
-- of HMAC(key, nonce, counter) over the verifier's two secret keys, then an
-- HMAC over the role, the database and the rest, so a comment changed, or
-- copied to another role or database, opens to nothing. It is written with
-- PostgreSQL's built-in sha256 and not pgcrypto, which can be installed in one
-- schema of a database only, and here the project may want it in another.
--
-- ── Who runs it, and when ───────────────────────────────────────────────────
-- Runs after scripts/setup-direct-access.sql, as the role that installed that
-- file: the step own-roles of a project database's procedure
-- (tools/managed-db/regional/bootstrap.sh), and for a self-hosted deployment
-- scripts/selfhost.ts, or by hand:
--
--   bash scripts/install-sql.sh scripts/sql/own-roles.sql
--
-- Idempotent. It gives nobody anything by itself: until the application has
-- called public.backenly_own_roles_configure, nothing here makes a role and no
-- login may create a schema.
--
-- Two rules hold for what runs in a customer's own session (section 4):
--
--   - It names pg_temp last in its search_path, and every table by schema, so
--     no object of that session's can stand in for one of the catalog's.
--   - It takes no lock another project could wait for. A GRANT locks the role it
--     grants until the transaction ends, on the whole instance, and that
--     transaction is the customer's to keep open: granting a role Backenly
--     shares between projects there would stop it making any other project's
--     login. So only roles of the project's own are granted.

DO $$
BEGIN
  IF to_regprocedure('public.backenly_direct_shared_database()') IS NULL
     OR to_regprocedure('public.backenly_capture_home_schema(text)') IS NULL
     OR to_regprocedure('public.backenly_direct_drop_role(text)') IS NULL THEN
    RAISE EXCEPTION 'own-roles.sql needs the direct-access helpers: install scripts/setup-direct-access.sql first';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace n
              WHERE n.nspname = 'backenly' AND NOT pg_has_role(current_user, n.nspowner, 'USAGE')) THEN
    RAISE EXCEPTION 'own-roles.sql: schema backenly exists and belongs to %, not to %',
      (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'backenly'), current_user;
  END IF;
END $$;

-- backenly: what a project's read-write login calls.
-- backenly_meta: what only the administrator reads (tools/managed-db/regional/sql/ledger.sql).
CREATE SCHEMA IF NOT EXISTS backenly;
REVOKE ALL ON SCHEMA backenly FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS backenly_meta;
REVOKE ALL ON SCHEMA backenly_meta FROM PUBLIC;

-- ── 1. What is kept ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS backenly_meta.own_roles (
  role_name       text        PRIMARY KEY CHECK (role_name ~ '^bkn_role_[0-9a-f]{12}_[0-9a-f]{12}$'),
  -- The name the project calls it by.
  label           text        NOT NULL UNIQUE,
  -- Whether it may log in. A paused project's roles are NOLOGIN on the server
  -- and still true here, which is how a resume knows which to bring back.
  logs_in         boolean     NOT NULL DEFAULT false,
  verifier        text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      text        NOT NULL,
  password_set_at timestamptz,
  CHECK (NOT logs_in OR verifier IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS backenly_meta.own_roles_settings (
  one              boolean     PRIMARY KEY DEFAULT true CHECK (one),
  -- Null where no pooler stands in front of the database (a self-hosted one).
  login_key        bytea       CHECK (octet_length(login_key) = 32),
  connection_limit integer     NOT NULL CHECK (connection_limit BETWEEN 1 AND 100),
  max_roles        integer     NOT NULL CHECK (max_roles BETWEEN 0 AND 500),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE backenly_meta.own_roles, backenly_meta.own_roles_settings FROM PUBLIC;

-- ── 2. SCRAM-SHA-256 and the seal ───────────────────────────────────────────

-- RFC 2104.
CREATE OR REPLACE FUNCTION backenly_meta.hmac_sha256(p_key bytea, p_data bytea) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  k    bytea := CASE WHEN octet_length(p_key) > 64 THEN sha256(p_key) ELSE p_key END;
  ipad bytea := decode(repeat('36', 64), 'hex');
  opad bytea := decode(repeat('5c', 64), 'hex');
BEGIN
  FOR i IN 0 .. octet_length(k) - 1 LOOP
    ipad := set_byte(ipad, i, get_byte(k, i) # 54);
    opad := set_byte(opad, i, get_byte(k, i) # 92);
  END LOOP;
  RETURN sha256(opad || sha256(ipad || p_data));
END
$fn$;

-- The verifier PostgreSQL stores for a password (RFC 5802, RFC 7677), as
-- lib/data-plane/scram.ts computes it: 4096 iterations, which is the one count
-- the pooler is served. tests/integration/own-roles.spec.ts holds the two to
-- the same answers. The password is printable ASCII (backenly.create_role
-- checks), so there is nothing for SASLprep to change.
CREATE OR REPLACE FUNCTION backenly_meta.scram_verifier(p_password text, p_salt bytea) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  k      bytea := convert_to(p_password, 'UTF8');
  ipad   bytea := decode(repeat('36', 64), 'hex');
  opad   bytea := decode(repeat('5c', 64), 'hex');
  u      bytea;
  acc    bit(256);
  salted bytea;
BEGIN
  IF octet_length(k) > 64 THEN k := sha256(k); END IF;
  FOR i IN 0 .. octet_length(k) - 1 LOOP
    ipad := set_byte(ipad, i, get_byte(k, i) # 54);
    opad := set_byte(opad, i, get_byte(k, i) # 92);
  END LOOP;
  -- Hi(): PBKDF2 with one block. The pads are made once, not 4096 times.
  u := sha256(opad || sha256(ipad || p_salt || '\x00000001'::bytea));
  acc := ('x' || encode(u, 'hex'))::bit(256);
  FOR i IN 2 .. 4096 LOOP
    u := sha256(opad || sha256(ipad || u));
    acc := acc # ('x' || encode(u, 'hex'))::bit(256);
  END LOOP;
  salted := int8send(substring(acc FROM 1 FOR 64)::bit(64)::bigint)
         || int8send(substring(acc FROM 65 FOR 64)::bit(64)::bigint)
         || int8send(substring(acc FROM 129 FOR 64)::bit(64)::bigint)
         || int8send(substring(acc FROM 193 FOR 64)::bit(64)::bigint);
  -- encode() breaks a line after 76 characters, and a salt of 64 bytes takes 88.
  RETURN 'SCRAM-SHA-256$4096:' || translate(encode(p_salt, 'base64'), E'\n', '')
      || '$' || encode(sha256(backenly_meta.hmac_sha256(salted, convert_to('Client Key', 'UTF8'))), 'base64')
      || ':' || encode(backenly_meta.hmac_sha256(salted, convert_to('Server Key', 'UTF8')), 'base64');
END
$fn$;

-- Random bytes, at most 32, from PostgreSQL's own strong source.
CREATE OR REPLACE FUNCTION backenly_meta.random_bytes(p_count integer) RETURNS bytea
LANGUAGE sql VOLATILE STRICT SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT substring(sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()))
                   FROM 1 FOR p_count)
$fn$;

-- A verifier sealed for the pooler, as the role's comment carries it:
--   backenly login v1 <nonce> <sealed StoredKey and ServerKey> <check> <salt>
-- in hex. tools/managed-db/regional/sql/pooler.sql opens it.
CREATE OR REPLACE FUNCTION backenly_meta.sealed_login(p_key bytea, p_role text, p_database text, p_verifier text) RETURNS text
LANGUAGE plpgsql VOLATILE STRICT SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  parts  text[] := regexp_match(p_verifier, '^SCRAM-SHA-256\$4096:([A-Za-z0-9+/]+={0,2})\$([A-Za-z0-9+/]{43}=):([A-Za-z0-9+/]{43}=)$');
  nonce  bytea := backenly_meta.random_bytes(16);
  salt   bytea;
  keys   bytea;
  stream bytea;
  k      bytea := backenly_meta.hmac_sha256(p_key, convert_to('seal', 'UTF8'));
BEGIN
  IF parts IS NULL THEN
    RAISE EXCEPTION 'not a SCRAM-SHA-256 verifier of 4096 iterations';
  END IF;
  salt := decode(parts[1], 'base64');
  keys := decode(parts[2], 'base64') || decode(parts[3], 'base64');
  stream := backenly_meta.hmac_sha256(k, nonce || '\x01'::bytea) || backenly_meta.hmac_sha256(k, nonce || '\x02'::bytea);
  FOR i IN 0 .. 63 LOOP
    keys := set_byte(keys, i, get_byte(keys, i) # get_byte(stream, i));
  END LOOP;
  RETURN concat_ws(' ', 'backenly login v1', encode(nonce, 'hex'), encode(keys, 'hex'),
    encode(backenly_meta.hmac_sha256(
      backenly_meta.hmac_sha256(p_key, convert_to('check', 'UTF8')),
      convert_to(p_role, 'UTF8') || '\x00'::bytea || convert_to(p_database, 'UTF8') || '\x00'::bytea || nonce || keys || salt), 'hex'),
    encode(salt, 'hex'));
END
$fn$;

-- ── 3. Names, and who may ask ───────────────────────────────────────────────

-- Schema names a project's logins may not take: PostgreSQL's, Backenly's, and
-- those Backenly makes in a project's database for its migrations to call.
CREATE OR REPLACE FUNCTION backenly_meta.reserved_schema_name(p_name text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT p_name ~ '^(pg_|workspace_|backenly|bkn_|postgrest|pgrst)'
      OR p_name = ANY (ARRAY['public', 'information_schema', 'auth', 'storage'])
$fn$;

-- The role a project means by a name: the one it chose, or the role's own.
-- The two never meet, because a chosen name may not begin with bkn_.
CREATE OR REPLACE FUNCTION backenly_meta.own_role(p_name text) RETURNS text
LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT r.role_name FROM backenly_meta.own_roles r WHERE r.label = p_name OR r.role_name = p_name
$fn$;

-- The read-write login asking, or an error saying why it may not. session_user,
-- not current_user: that is this file's owner inside a SECURITY DEFINER
-- function, and SET ROLE changes it. Only the login itself may ask, never a
-- session of Backenly's.
CREATE OR REPLACE FUNCTION backenly_meta.own_roles_caller() RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_login constant text := session_user;
BEGIN
  IF v_login !~ '^bkn_rw_[0-9a-f]{12}$' OR public.backenly_capture_home_schema(v_login) IS NULL THEN
    RAISE EXCEPTION 'only the project''s read-write login can make, change or remove its roles'
      USING ERRCODE = 'insufficient_privilege',
            HINT = 'Connect with the read-write connection string from Connect → Postgres.';
  END IF;
  IF public.backenly_direct_shared_database() THEN
    RAISE EXCEPTION 'this database is shared by several projects, so a project cannot make roles of its own in it'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
              WHERE m.roleid = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'backenly_no_schema_changes')
                AND m.member = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = v_login)) THEN
    RAISE EXCEPTION 'schema changes are not allowed over this login, so it cannot make, change or remove roles'
      USING ERRCODE = 'insufficient_privilege',
            HINT = 'A project admin allows them in Connect → Postgres, under the read-write login.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM backenly_meta.own_roles_settings) THEN
    RAISE EXCEPTION 'this project''s database is not ready for roles of its own yet'
      USING ERRCODE = 'object_not_in_prerequisite_state',
            HINT = 'Open Connect → Postgres in the Backenly console once, then try again.';
  END IF;
  RETURN v_login;
END
$fn$;

-- Take a role's privileges for the rest of the transaction, and answer the
-- statement that gives them back, or null when there was nothing to take. The
-- administrator holds ADMIN on the roles it made and, on Amazon RDS, nothing
-- more (public.backenly_direct_drop_role explains). Whether the grant made a
-- membership or changed one is read before and after, never from the grantor:
-- Amazon RDS records every grant its master makes as another role's.
CREATE OR REPLACE FUNCTION backenly_meta.take_role(p_role text) RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_before jsonb;
  v_after  jsonb;
  v_key    text;
BEGIN
  IF pg_has_role(current_user, p_role, 'USAGE') THEN RETURN NULL; END IF;
  SELECT coalesce(jsonb_object_agg(m.grantor::text, jsonb_build_array(to_jsonb(m) -> 'inherit_option', to_jsonb(m) -> 'set_option')), '{}'::jsonb)
    INTO v_before
    FROM pg_catalog.pg_auth_members m
   WHERE m.roleid = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = p_role)
     AND m.member = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user);
  EXECUTE format(CASE WHEN current_setting('server_version_num')::int >= 160000
                      THEN 'GRANT %I TO %I WITH INHERIT TRUE, SET FALSE' ELSE 'GRANT %I TO %I' END, p_role, current_user);
  SELECT coalesce(jsonb_object_agg(m.grantor::text, jsonb_build_array(to_jsonb(m) -> 'inherit_option', to_jsonb(m) -> 'set_option')), '{}'::jsonb)
    INTO v_after
    FROM pg_catalog.pg_auth_members m
   WHERE m.roleid = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = p_role)
     AND m.member = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user);
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(v_after) k WHERE NOT v_before ? k) THEN
    RETURN format('REVOKE %I FROM %I', p_role, current_user);
  END IF;
  SELECT k INTO v_key FROM jsonb_object_keys(v_before) k WHERE v_before -> k IS DISTINCT FROM v_after -> k LIMIT 1;
  IF v_key IS NULL THEN RETURN NULL; END IF;
  RETURN format('GRANT %I TO %I WITH INHERIT %s, SET %s', p_role, current_user,
                CASE WHEN coalesce((v_before -> v_key ->> 0)::boolean, false) THEN 'TRUE' ELSE 'FALSE' END,
                CASE WHEN coalesce((v_before -> v_key ->> 1)::boolean, false) THEN 'TRUE' ELSE 'FALSE' END);
END
$fn$;

-- What a role owns in this database, described. Its default privileges are not
-- counted: they go with it.
CREATE OR REPLACE FUNCTION backenly_meta.owned_by(p_role text) RETURNS text[]
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT coalesce(array_agg(pg_describe_object(d.classid, d.objid, d.objsubid) ORDER BY d.classid, d.objid), '{}')
    FROM pg_catalog.pg_shdepend d
   WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass AND d.deptype = 'o'
     AND d.refobjid = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = p_role)
     AND d.dbid = (SELECT b.oid FROM pg_catalog.pg_database b WHERE b.datname = current_database())
     AND d.classid <> 'pg_catalog.pg_default_acl'::regclass
$fn$;

-- Give a role the use of every schema of the project's own and of what is in
-- each, acting as the roles that own them. Only what it lacks: a GRANT writes a
-- table's row in the catalog even when it changes nothing, a migration that
-- alters that table meanwhile then fails ("tuple concurrently updated"), and
-- there may be thousands of them. A schema whose table a role is changing in a
-- transaction it keeps open is left for the next time, after three seconds or
-- the caller's own lock_timeout: no plugin holds up what Backenly does for the
-- rest of the project.
CREATE OR REPLACE FUNCTION backenly_meta.give_own(p_role text, p_on_tables text[], p_on_sequences text[]) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_back  text[] := '{}';
  v_owner text;
  v_stmt  text;
  v_waits constant boolean := current_setting('lock_timeout') = '0';
  r       record;
BEGIN
  IF v_waits THEN PERFORM set_config('lock_timeout', '3s', true); END IF;
  FOR r IN
    SELECT s.name, array_append(array_agg(DISTINCT pg_get_userbyid(c.relowner)::text) FILTER (WHERE c.oid IS NOT NULL), s.owner) AS owners,
           NOT has_schema_privilege(p_role, n.oid, 'USAGE') AS usage,
           coalesce(bool_or(CASE WHEN c.relkind <> 'S' THEN (SELECT bool_or(NOT has_table_privilege(p_role, c.oid, p)) FROM unnest(p_on_tables) p) END), false) AS tables,
           coalesce(bool_or(CASE WHEN c.relkind = 'S' THEN (SELECT bool_or(NOT has_sequence_privilege(p_role, c.oid, p)) FROM unnest(p_on_sequences) p) END), false) AS sequences
      FROM public.backenly_own_schemas() s
      JOIN pg_catalog.pg_namespace n ON n.nspname = s.name
      LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
     GROUP BY s.name, s.owner, n.oid
  LOOP
    CONTINUE WHEN NOT (r.usage OR r.tables OR r.sequences);
    FOREACH v_owner IN ARRAY r.owners LOOP
      v_stmt := backenly_meta.take_role(v_owner);
      IF v_stmt IS NOT NULL THEN v_back := v_back || v_stmt; END IF;
    END LOOP;
    BEGIN
      IF r.usage THEN EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', r.name, p_role); END IF;
      IF r.tables THEN EXECUTE format('GRANT %s ON ALL TABLES IN SCHEMA %I TO %I', array_to_string(p_on_tables, ', '), r.name, p_role); END IF;
      IF r.sequences THEN EXECUTE format('GRANT %s ON ALL SEQUENCES IN SCHEMA %I TO %I', array_to_string(p_on_sequences, ', '), r.name, p_role); END IF;
    EXCEPTION WHEN lock_not_available OR internal_error THEN -- the second is "tuple concurrently updated"
      RAISE WARNING 'schema % is being changed, so % is given what is new in it the next time: %', r.name, p_role, SQLERRM;
    END;
  END LOOP;
  FOREACH v_stmt IN ARRAY v_back LOOP
    EXECUTE v_stmt;
  END LOOP;
  IF v_waits THEN PERFORM set_config('lock_timeout', '0', true); END IF;
END
$fn$;

-- ── 4. What the read-write login calls ──────────────────────────────────────

-- Make a role, or change one that exists, and answer its name in PostgreSQL,
-- which is what GRANT, SET ROLE and a connection string take.
--
--   name      what the project calls it; the same name is the same role
--   password  lets it log in. Given again it changes nothing, so an installer
--             may run on every start; another one replaces it. Null leaves the
--             login as it is, and makes a new role that cannot log in: one to
--             GRANT to and to SET ROLE. A SCRAM-SHA-256 verifier of 4096
--             iterations is taken as it is, as PASSWORD takes one.
--   schema    its own schema: made if it is missing, and the role's to create
--             in. Unqualified names the role uses are looked up there, then in
--             public, where extensions are.
--
-- The read-write login becomes a member of the role, so it can SET ROLE to it
-- and change anything it owns. Nobody is given ADMIN on it: with that, its
-- holder could grant the role to any role on the instance.
CREATE OR REPLACE FUNCTION backenly.create_role(name text, password text DEFAULT NULL, schema text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_pg16     constant boolean := current_setting('server_version_num')::int >= 160000;
  v_caller   constant text := backenly_meta.own_roles_caller();
  v_settings backenly_meta.own_roles_settings%ROWTYPE;
  v_role     text;
  v_verifier text;
  v_kept     text;
  v_owner    text;
  v_back     text;
BEGIN
  -- One at a time in this database, until the caller's transaction ends: two
  -- calls for one name make one role. A lock on a table nobody else may touch,
  -- not an advisory one, which any session here could take and keep.
  LOCK TABLE backenly_meta.own_roles IN SHARE ROW EXCLUSIVE MODE;
  SELECT * INTO v_settings FROM backenly_meta.own_roles_settings;
  v_role := backenly_meta.own_role(create_role.name);

  -- Every argument is checked before anything is made.
  IF v_role IS NULL AND (create_role.name IS NULL OR create_role.name COLLATE "C" !~ '^[A-Za-z_][A-Za-z0-9_.-]*$'
                         OR length(create_role.name) > 63 OR create_role.name ~ '^(bkn_|pg_)') THEN
    RAISE EXCEPTION 'role name % is not one a project can give: 1 to 63 letters, digits, "_", "-" or ".", starting with a letter or "_", and not with "bkn_" or "pg_"',
      coalesce(quote_literal(left(create_role.name, 80)), 'null')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF create_role.password ~ '^SCRAM-SHA-256\$' THEN
    v_verifier := create_role.password;
    IF v_verifier !~ '^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{16,88}={0,2}\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$' THEN
      RAISE EXCEPTION 'that SCRAM-SHA-256 verifier cannot be used: it must have 4096 iterations and a salt of 12 to 64 bytes, as PostgreSQL makes one'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  ELSIF create_role.password IS NOT NULL
        AND (create_role.password COLLATE "C" !~ '^[!-~]+$' OR length(create_role.password) NOT BETWEEN 16 AND 256
             OR create_role.password ~ '^md5[0-9a-f]{32}$') THEN
    -- Never quoted back: an error's text reaches logs.
    RAISE EXCEPTION 'that password cannot be used: 16 to 256 printable ASCII characters without spaces, and not an MD5 hash'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF create_role.password IS NOT NULL AND v_settings.login_key IS NULL AND current_database() ~ '^p_[0-9a-f]{32}$' THEN
    RAISE EXCEPTION 'this project''s database is not ready for logins of its own yet'
      USING ERRCODE = 'object_not_in_prerequisite_state',
            HINT = 'Open Connect → Postgres in the Backenly console once, then try again.';
  END IF;
  IF create_role.schema IS NOT NULL
     AND (create_role.schema = '' OR octet_length(create_role.schema) > 63 OR backenly_meta.reserved_schema_name(create_role.schema)) THEN
    RAISE EXCEPTION 'schema name % is reserved, empty or longer than 63 bytes', quote_literal(left(create_role.schema, 80))
      USING ERRCODE = 'reserved_name', HINT = 'Choose another name.';
  END IF;

  -- ── The role ──────────────────────────────────────────────────────────────
  IF v_role IS NULL THEN
    IF (SELECT count(*) FROM backenly_meta.own_roles) >= v_settings.max_roles THEN
      RAISE EXCEPTION 'this project has all the roles its plan includes: %', v_settings.max_roles
        USING ERRCODE = 'configuration_limit_exceeded',
              HINT = 'Remove one that is no longer used with backenly.drop_role, or move to a larger plan.';
    END IF;
    v_role := 'bkn_role_' || left(encode(sha256(convert_to(current_database(), 'UTF8')), 'hex'), 12)
              || '_' || encode(backenly_meta.random_bytes(6), 'hex');
    EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT %s',
                   v_role, v_settings.connection_limit);
    -- This function's owner acts for the role from here on: it gives it a
    -- schema, reads what it owns for a backup, ends its sessions.
    IF NOT coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) THEN
      EXECUTE format(CASE WHEN v_pg16 THEN 'GRANT %I TO %I WITH INHERIT TRUE, SET TRUE' ELSE 'GRANT %I TO %I' END, v_role, current_user);
    END IF;
    EXECUTE format(CASE WHEN v_pg16 THEN 'GRANT %I TO %I WITH INHERIT TRUE, SET TRUE' ELSE 'GRANT %I TO %I' END, v_role, v_caller);
    IF v_pg16 AND has_database_privilege('public', current_database(), 'CONNECT') THEN
      -- A self-hosted server, with no other project on it: from outside it
      -- admits only members of this group (pg_hba, scripts/setup-direct-access.sh).
      -- Without INHERIT, which PostgreSQL has from 16: the group's read policy
      -- on every table would otherwise show the role rows that no policy of
      -- the project's gives it.
      EXECUTE format('GRANT backenly_external TO %I WITH INHERIT FALSE, SET FALSE', v_role);
    END IF;
    -- As every login Backenly makes (backenly_direct_create_role). A session
    -- may set its own.
    EXECUTE format('ALTER ROLE %I SET statement_timeout = %L', v_role, '60s');
    EXECUTE format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', v_role, '120s');
    INSERT INTO backenly_meta.own_roles (role_name, label, created_by) VALUES (v_role, create_role.name, v_caller);
  END IF;

  -- ── Its password ──────────────────────────────────────────────────────────
  IF create_role.password IS NOT NULL THEN
    SELECT r.verifier INTO v_kept FROM backenly_meta.own_roles r WHERE r.role_name = v_role;
    IF v_verifier IS NULL AND v_kept IS NOT NULL
       AND v_kept = backenly_meta.scram_verifier(create_role.password, decode(split_part(split_part(v_kept, '$', 2), ':', 2), 'base64')) THEN
      v_verifier := v_kept; -- the password it has: its clients carry on
    END IF;
    v_verifier := coalesce(v_verifier, backenly_meta.scram_verifier(create_role.password, backenly_meta.random_bytes(16)));
    -- By name, as each login gets it: a project's own database lets none in
    -- through PUBLIC. Here and not where the role is made, because a pause takes
    -- it from every role and a resume gives it back to those that log in.
    IF NOT has_database_privilege(v_role, current_database(), 'CONNECT') THEN
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), v_role);
    END IF;
    EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', v_role, v_verifier);
    IF v_settings.login_key IS NOT NULL THEN
      EXECUTE format('COMMENT ON ROLE %I IS %L', v_role,
                     backenly_meta.sealed_login(v_settings.login_key, v_role, current_database(), v_verifier));
    END IF;
    UPDATE backenly_meta.own_roles r
       SET logs_in = true, verifier = v_verifier,
           password_set_at = CASE WHEN r.verifier IS DISTINCT FROM v_verifier THEN now() ELSE r.password_set_at END
     WHERE r.role_name = v_role;
  END IF;

  -- ── Its schema ────────────────────────────────────────────────────────────
  IF create_role.schema IS NOT NULL THEN
    SELECT pg_get_userbyid(n.nspowner)::text INTO v_owner FROM pg_catalog.pg_namespace n WHERE n.nspname = create_role.schema;
    IF v_owner IS NULL THEN
      EXECUTE format('CREATE SCHEMA %I AUTHORIZATION %I', create_role.schema, v_role);
    ELSIF NOT EXISTS (SELECT 1 FROM public.backenly_own_schemas() o WHERE o.name = create_role.schema) THEN
      RAISE EXCEPTION 'schema % is not one of this project''s own', quote_ident(create_role.schema)
        USING ERRCODE = 'insufficient_privilege';
    ELSIF v_owner <> v_role THEN
      v_back := backenly_meta.take_role(v_owner);
      EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO %I', create_role.schema, v_role);
      IF v_back IS NOT NULL THEN EXECUTE v_back; END IF;
    END IF;
    EXECUTE format('ALTER ROLE %I SET search_path = %I, public', v_role, create_role.schema);
  END IF;

  RETURN v_role;
END
$fn$;

COMMENT ON FUNCTION backenly.create_role(text, text, text) IS
  'Make a role of the project''s own, or change it, and answer its name in PostgreSQL. With a password it can log in; with a schema it owns that schema.';

-- Remove a role. As DROP ROLE does, it refuses one that still owns something,
-- and takes every privilege it was given with it. False when there is none.
CREATE OR REPLACE FUNCTION backenly.drop_role(name text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_caller constant text := backenly_meta.own_roles_caller();
  v_role   text;
  v_owned  text[];
BEGIN
  LOCK TABLE backenly_meta.own_roles IN SHARE ROW EXCLUSIVE MODE; -- as backenly.create_role
  v_role := backenly_meta.own_role(drop_role.name);
  IF v_role IS NULL THEN RETURN false; END IF;

  v_owned := backenly_meta.owned_by(v_role);
  IF cardinality(v_owned) > 0 THEN
    RAISE EXCEPTION 'role "%" cannot be dropped because it still owns % object(s)', drop_role.name, cardinality(v_owned)
      USING ERRCODE = 'dependent_objects_still_exist',
            DETAIL = array_to_string(v_owned[1:10], ', ') || CASE WHEN cardinality(v_owned) > 10 THEN ', ...' ELSE '' END,
            HINT = format('Drop them first, or keep them as yours: REASSIGN OWNED BY %I TO CURRENT_USER', v_role);
  END IF;

  -- Ends its sessions, takes what it was granted, and drops it. Not where
  -- something this cannot take back still names it.
  IF NOT public.backenly_direct_drop_role(v_role) THEN
    RAISE EXCEPTION 'role "%" cannot be dropped because something outside this database still names it', drop_role.name
      USING ERRCODE = 'dependent_objects_still_exist', HINT = 'An admin of the project can stop it for good in Connect → Postgres.';
  END IF;
  DELETE FROM backenly_meta.own_roles r WHERE r.role_name = v_role;
  RETURN true;
END
$fn$;

COMMENT ON FUNCTION backenly.drop_role(text) IS
  'Remove a role of the project''s own. Refuses one that still owns something, as DROP ROLE does.';

-- The name in PostgreSQL of a role the project named, or null. For SQL kept in
-- a file: EXECUTE format('GRANT SELECT ON orders TO %I', backenly.role_name('plugin_slack')).
CREATE OR REPLACE FUNCTION backenly.role_name(name text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT backenly_meta.own_role(role_name.name)
$fn$;

COMMENT ON FUNCTION backenly.role_name(text) IS
  'The name in PostgreSQL of a role of the project''s own, by the name the project gave it.';

-- Make one of the project's roles a member of another, or end that. GRANT a TO
-- b needs ADMIN on a, which nobody is given (see backenly.create_role).
CREATE OR REPLACE FUNCTION backenly.grant_role(role text, member text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_caller constant text := backenly_meta.own_roles_caller();
  v_role   constant text := backenly_meta.own_role(grant_role.role);
  v_member constant text := backenly_meta.own_role(grant_role.member);
BEGIN
  IF v_role IS NULL OR v_member IS NULL THEN
    RAISE EXCEPTION 'this project has no role "%"', CASE WHEN v_role IS NULL THEN grant_role.role ELSE grant_role.member END
      USING ERRCODE = 'undefined_object';
  END IF;
  EXECUTE format(CASE WHEN current_setting('server_version_num')::int >= 160000
                      THEN 'GRANT %I TO %I WITH INHERIT TRUE, SET TRUE' ELSE 'GRANT %I TO %I' END, v_role, v_member);
END
$fn$;

COMMENT ON FUNCTION backenly.grant_role(text, text) IS
  'Make one of the project''s own roles a member of another.';

CREATE OR REPLACE FUNCTION backenly.revoke_role(role text, member text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_caller constant text := backenly_meta.own_roles_caller();
  v_role   constant text := backenly_meta.own_role(revoke_role.role);
  v_member constant text := backenly_meta.own_role(revoke_role.member);
BEGIN
  IF v_role IS NULL OR v_member IS NULL THEN
    RAISE EXCEPTION 'this project has no role "%"', CASE WHEN v_role IS NULL THEN revoke_role.role ELSE revoke_role.member END
      USING ERRCODE = 'undefined_object';
  END IF;
  EXECUTE format('REVOKE %I FROM %I', v_role, v_member);
END
$fn$;

COMMENT ON FUNCTION backenly.revoke_role(text, text) IS
  'End one of the project''s own roles'' membership of another.';

CREATE OR REPLACE VIEW backenly.roles AS
  SELECT r.label AS name, r.role_name AS role, r.logs_in AS can_log_in, r.created_at, r.password_set_at
    FROM backenly_meta.own_roles r;

COMMENT ON VIEW backenly.roles IS
  'The project''s own roles: the name the project gave each, and its name in PostgreSQL.';

REVOKE ALL ON FUNCTION backenly.create_role(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION backenly.drop_role(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION backenly.role_name(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION backenly.grant_role(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION backenly.revoke_role(text, text) FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA backenly_meta FROM PUBLIC;
REVOKE ALL ON backenly.roles FROM PUBLIC;

-- ── 5. What the application calls ───────────────────────────────────────────

-- The schemas of a project's own: those one of its logins or roles owns,
-- besides the ones Backenly keeps. Read for the project's database size, its
-- exports and the console.
CREATE OR REPLACE FUNCTION public.backenly_own_schemas() RETURNS TABLE (name text, owner text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT n.nspname::text, r.rolname::text
    FROM pg_catalog.pg_namespace n
    JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner
   WHERE r.rolname ~ '^(bkn_(rw|own)_[0-9a-f]{12}|bkn_role_[0-9a-f]{12}_[0-9a-f]{12})$'
     AND n.nspname !~ '^(pg_|workspace_|backenly|bkn_|postgrest|pgrst)'
     AND n.nspname <> ALL (ARRAY['public', 'information_schema', 'auth', 'storage'])
   ORDER BY 1
$fn$;

-- What the project's plan allows and, where a pooler stands in front of this
-- database, the key its logins are sealed under (hex, from
-- backenly_pooler.own_login_key). Until it is called nothing here makes a
-- role. Applied to the roles there are: their connection limit, and every
-- seal, when the key is another than before. Answers how many roles changed.
CREATE OR REPLACE FUNCTION public.backenly_own_roles_configure(p_key text, p_connection_limit integer, p_max_roles integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5s'
AS $fn$
DECLARE
  v_key     bytea;
  v_before  bytea;
  v_changed integer := 0;
  v_did     boolean;
  r         record;
BEGIN
  IF p_key IS NOT NULL AND p_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'backenly_own_roles_configure: the key must be 32 bytes in hex';
  END IF;
  IF p_connection_limit IS NULL OR p_connection_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'backenly_own_roles_configure: connection limit % is outside 1 to 100', p_connection_limit;
  END IF;
  IF p_max_roles IS NULL OR p_max_roles NOT BETWEEN 0 AND 500 THEN
    RAISE EXCEPTION 'backenly_own_roles_configure: % roles is outside 0 to 500', p_max_roles;
  END IF;
  IF public.backenly_direct_shared_database() THEN
    RAISE EXCEPTION 'backenly_own_roles_configure: this database is shared by several projects';
  END IF;
  -- Waits for a transaction of the project's that is making a role, but not for
  -- as long as that may stay open: the next pass tries again.
  LOCK TABLE backenly_meta.own_roles IN SHARE ROW EXCLUSIVE MODE;
  v_key := decode(p_key, 'hex');
  SELECT s.login_key INTO v_before FROM backenly_meta.own_roles_settings s;
  INSERT INTO backenly_meta.own_roles_settings AS s (one, login_key, connection_limit, max_roles)
  VALUES (true, v_key, p_connection_limit, p_max_roles)
  ON CONFLICT (one) DO UPDATE
    SET login_key = EXCLUDED.login_key, connection_limit = EXCLUDED.connection_limit,
        max_roles = EXCLUDED.max_roles, updated_at = now()
  WHERE (s.login_key, s.connection_limit, s.max_roles)
        IS DISTINCT FROM (EXCLUDED.login_key, EXCLUDED.connection_limit, EXCLUDED.max_roles);

  FOR r IN SELECT o.role_name, o.verifier, p.rolconnlimit, pg_catalog.shobj_description(p.oid, 'pg_authid') AS seal
             FROM backenly_meta.own_roles o JOIN pg_catalog.pg_roles p ON p.rolname = o.role_name ORDER BY 1 LOOP
    v_did := false;
    IF r.rolconnlimit <> p_connection_limit THEN
      EXECUTE format('ALTER ROLE %I CONNECTION LIMIT %s', r.role_name, p_connection_limit);
      v_did := true;
    END IF;
    IF r.verifier IS NOT NULL AND v_key IS NOT NULL AND (v_before IS DISTINCT FROM v_key OR r.seal IS NULL) THEN
      EXECUTE format('COMMENT ON ROLE %I IS %L', r.role_name,
                     backenly_meta.sealed_login(v_key, r.role_name, current_database(), r.verifier));
      v_did := true;
    END IF;
    IF v_did THEN v_changed := v_changed + 1; END IF;
  END LOOP;
  RETURN v_changed;
END
$fn$;

-- Whether the application has configured this database, and what its
-- read-write login was given (both false before the login exists).
CREATE OR REPLACE FUNCTION public.backenly_own_roles_state(p_rw text DEFAULT NULL)
RETURNS TABLE (configured boolean, has_key boolean, connection_limit integer, max_roles integer, may_create boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT s.one IS NOT NULL, s.login_key IS NOT NULL, s.connection_limit, s.max_roles,
         CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = p_rw)
              THEN has_database_privilege(p_rw, current_database(), 'CREATE') ELSE false END
    FROM (SELECT 1) one_row LEFT JOIN backenly_meta.own_roles_settings s ON true
$fn$;

-- Bring the read-write login in line with whether it may change the schema
-- (section 5b of setup-direct-access.sql). Called by every sync of the login
-- (backenly_direct_sync_schema), after that sync's own grants.
--
--   allowed   it may create schemas in this database, and it is a member of
--             each of the project's roles: also one that came back, after the
--             login was revoked and made again.
--   refused   the sync has taken all of that (section 5c), and with it what the
--             login owned, which passed to the project's owner role. It keeps
--             what "rows only" promises: reading and writing the rows of every
--             schema of the project's own, as of workspace_<id>.
--
-- Either way it may call the functions of schema backenly, which say why when
-- they refuse. The project's roles keep what they were given: they are its
-- application's, and turning this off must not break it.
CREATE OR REPLACE FUNCTION public.backenly_own_roles_sync(p_rw text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_pg16    constant boolean := current_setting('server_version_num')::int >= 160000;
  v_allowed boolean;
  r         record;
BEGIN
  IF p_rw IS NULL OR p_rw !~ '^bkn_rw_[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'backenly_own_roles_sync: invalid role name %', p_rw;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = p_rw)
     OR NOT EXISTS (SELECT 1 FROM backenly_meta.own_roles_settings) THEN
    RETURN false;
  END IF;
  -- Two syncs of a project at the same moment would write the same rows of the
  -- catalog, and one of them would fail ("tuple concurrently updated"). So they
  -- take turns from here until each commits, and write only what is missing. No
  -- session of the project's can take this lock, or holds one it waits for.
  LOCK TABLE backenly_meta.own_roles_settings IN SHARE ROW EXCLUSIVE MODE;
  v_allowed := NOT public.backenly_direct_shared_database() AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
     WHERE m.roleid = (SELECT x.oid FROM pg_catalog.pg_roles x WHERE x.rolname = 'backenly_no_schema_changes')
       AND m.member = (SELECT x.oid FROM pg_catalog.pg_roles x WHERE x.rolname = p_rw));

  IF NOT has_schema_privilege(p_rw, 'backenly', 'USAGE') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA backenly TO %I', p_rw);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.pronamespace = (SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = 'backenly')
                AND NOT has_function_privilege(p_rw, p.oid, 'EXECUTE')) THEN
    EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA backenly TO %I', p_rw);
  END IF;
  IF NOT has_table_privilege(p_rw, 'backenly.roles', 'SELECT') THEN
    EXECUTE format('GRANT SELECT ON backenly.roles TO %I', p_rw);
  END IF;

  IF v_allowed THEN
    IF NOT has_database_privilege(p_rw, current_database(), 'CREATE') THEN
      EXECUTE format('GRANT CREATE ON DATABASE %I TO %I', current_database(), p_rw);
      -- A GRANT the definer cannot make only warns, so the result is read back.
      IF NOT has_database_privilege(p_rw, current_database(), 'CREATE') THEN
        RAISE EXCEPTION 'backenly_own_roles_sync: % could not be given CREATE on database %; the role that owns this function needs CREATE on it WITH GRANT OPTION (scripts/sql/project-database-acl.sql)',
          p_rw, current_database();
      END IF;
    END IF;
    FOR r IN SELECT o.role_name FROM backenly_meta.own_roles o JOIN pg_catalog.pg_roles p ON p.rolname = o.role_name ORDER BY 1 LOOP
      CONTINUE WHEN EXISTS (
        SELECT 1 FROM pg_catalog.pg_auth_members m
         WHERE m.roleid = (SELECT x.oid FROM pg_catalog.pg_roles x WHERE x.rolname = r.role_name)
           AND m.member = (SELECT x.oid FROM pg_catalog.pg_roles x WHERE x.rolname = p_rw)
           AND coalesce((to_jsonb(m) ->> 'inherit_option')::boolean, true)
           AND coalesce((to_jsonb(m) ->> 'set_option')::boolean, true));
      EXECUTE format(CASE WHEN v_pg16 THEN 'GRANT %I TO %I WITH INHERIT TRUE, SET TRUE' ELSE 'GRANT %I TO %I' END, r.role_name, p_rw);
    END LOOP;
    RETURN true;
  END IF;

  -- Refused: rows only.
  PERFORM backenly_meta.give_own(p_rw, ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REFERENCES'], ARRAY['USAGE', 'SELECT', 'UPDATE']);
  RETURN false;
END
$fn$;

-- Stop every role of the project's from logging in and end its sessions, for a
-- pause or a deletion, or let those that could log in again, for a resume. The
-- passwords stay. Sessions are ended before the role is changed as well as
-- after: a role may change its own password, and one that keeps the transaction
-- it did that in open holds the row this must write. Stopping is asked for
-- twice, the second time once the first has committed: a session that logged in
-- before then outlives it (backenly_direct_retire_role explains). It waits for
-- no lock the project can keep. Answers how many changed.
CREATE OR REPLACE FUNCTION public.backenly_own_roles_set_active(p_active boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_changed integer := 0;
  r         record;
BEGIN
  IF p_active IS NULL THEN
    RAISE EXCEPTION 'backenly_own_roles_set_active: say whether they may log in';
  END IF;
  IF NOT p_active THEN
    PERFORM pg_terminate_backend(a.pid) FROM pg_catalog.pg_stat_activity a
     WHERE a.usename IN (SELECT o.role_name FROM backenly_meta.own_roles o);
  END IF;
  FOR r IN SELECT o.role_name, p.rolcanlogin
             FROM backenly_meta.own_roles o JOIN pg_catalog.pg_roles p ON p.rolname = o.role_name
            WHERE o.logs_in ORDER BY 1 LOOP
    IF r.rolcanlogin <> p_active THEN
      EXECUTE format('ALTER ROLE %I %s', r.role_name, CASE WHEN p_active THEN 'LOGIN' ELSE 'NOLOGIN' END);
      v_changed := v_changed + 1;
    END IF;
    -- A pause takes CONNECT from every login (lib/data-plane/project-databases.ts).
    -- Given back here, by the role that can take it again: the database's creator
    -- gives it to the other logins, and what it gave one of these kept the role
    -- from being dropped.
    IF p_active AND NOT has_database_privilege(r.role_name, current_database(), 'CONNECT') THEN
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), r.role_name);
    END IF;
  END LOOP;
  IF NOT p_active THEN
    PERFORM pg_stat_clear_snapshot(); -- pg_stat_activity is read once per transaction otherwise
    PERFORM pg_terminate_backend(a.pid) FROM pg_catalog.pg_stat_activity a
     WHERE a.usename IN (SELECT o.role_name FROM backenly_meta.own_roles o);
  END IF;
  RETURN v_changed;
END
$fn$;

-- The project's roles, for the console.
CREATE OR REPLACE FUNCTION public.backenly_own_roles_list()
RETURNS TABLE (name text, role text, can_log_in boolean, created_at timestamptz, password_set_at timestamptz,
               connections integer, schemas text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT o.label, o.role_name, o.logs_in, o.created_at, o.password_set_at,
         (SELECT count(*)::integer FROM pg_catalog.pg_stat_activity a WHERE a.usename = o.role_name),
         coalesce((SELECT array_agg(n.nspname::text ORDER BY n.nspname) FROM pg_catalog.pg_namespace n
                    WHERE n.nspowner = (SELECT p.oid FROM pg_catalog.pg_roles p WHERE p.rolname = o.role_name)), '{}'::text[])
    FROM backenly_meta.own_roles o
   ORDER BY o.label
$fn$;

-- Remove one of the project's roles for its admin, from the console. Unlike
-- backenly.drop_role it never refuses: a login that must go, goes. One that owns
-- something is stopped for good and stays, without a password or a login, as
-- the owner of what it made, which the read-write login can use or drop. Passed
-- to the project's owner role instead, a view or an index expression that role
-- wrote would run with the owner role's access from then on. Stopping is asked
-- for twice, as backenly_own_roles_set_active explains. Answers removed or
-- stopped, and null when there is no such role.
CREATE OR REPLACE FUNCTION public.backenly_own_role_remove(p_role text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '10s'
AS $fn$
BEGIN
  LOCK TABLE backenly_meta.own_roles IN SHARE ROW EXCLUSIVE MODE;
  IF NOT EXISTS (SELECT 1 FROM backenly_meta.own_roles o WHERE o.role_name = p_role) THEN RETURN NULL; END IF;
  IF cardinality(backenly_meta.owned_by(p_role)) = 0 AND public.backenly_direct_drop_role(p_role) THEN
    DELETE FROM backenly_meta.own_roles o WHERE o.role_name = p_role;
    RETURN 'removed';
  END IF;
  PERFORM public.backenly_direct_retire_role(p_role);
  EXECUTE format('COMMENT ON ROLE %I IS NULL', p_role);
  UPDATE backenly_meta.own_roles o SET logs_in = false, verifier = NULL, password_set_at = NULL WHERE o.role_name = p_role;
  RETURN 'stopped';
END
$fn$;

-- Remove all of it: every schema of the project's own with what is in it, and
-- every role. For the deletion of a self-hosted deployment's project, whose
-- database stays. A project's own database is dropped whole instead, so there
-- this refuses. Answers how many roles went.
CREATE OR REPLACE FUNCTION public.backenly_own_remove_all() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '10s'
AS $fn$
DECLARE
  v_count integer := 0;
  r       record;
BEGIN
  IF current_database() ~ '^p_[0-9a-f]{32}$' THEN
    RAISE EXCEPTION 'backenly_own_remove_all: this is a project''s own database, which is dropped whole';
  END IF;
  PERFORM public.backenly_own_roles_set_active(false);
  LOCK TABLE backenly_meta.own_roles IN SHARE ROW EXCLUSIVE MODE;
  FOR r IN SELECT s.name, s.owner FROM public.backenly_own_schemas() s LOOP
    PERFORM backenly_meta.take_role(r.owner);
    EXECUTE format('DROP SCHEMA %I CASCADE', r.name);
  END LOOP;
  FOR r IN SELECT o.role_name FROM backenly_meta.own_roles o JOIN pg_catalog.pg_roles p ON p.rolname = o.role_name ORDER BY 1 LOOP
    EXECUTE format('DROP OWNED BY %I', r.role_name);
    PERFORM public.backenly_direct_drop_role(r.role_name);
    v_count := v_count + 1;
  END LOOP;
  DELETE FROM backenly_meta.own_roles;
  RETURN v_count;
END
$fn$;

-- Give the backup role read on every schema of the project's own, and answer
-- those a dump still cannot take whole: one of their tables is being changed, or
-- kept locked, in a transaction that stays open. Called before each export and
-- snapshot of them: pg_dump stops at the first table it may not lock, which
-- would cost every other schema the dump, and here the tables are the project's,
-- made by its own roles at any time. Ten seconds is how long a lock must last
-- to count, asked before anything is granted, so this waits holding nothing.
CREATE OR REPLACE FUNCTION public.backenly_own_schemas_readable() RETURNS text[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '10s'
AS $fn$
DECLARE
  v_backup constant text := coalesce(nullif(current_setting('backenly.backup_role', true), ''), 'backenly_backup');
  v_held   text[];
  v_left   text[];
BEGIN
  FOR i IN 0 .. 20 LOOP
    SELECT coalesce(array_agg(DISTINCT n.nspname::text), '{}') INTO v_held
      FROM pg_catalog.pg_locks l
      -- Any relation: pg_dump's --lock-wait-timeout bounds only its wait at a
      -- table, and it reads a sequence or a view's definition with no limit.
      JOIN pg_catalog.pg_class c ON c.oid = l.relation
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE l.locktype = 'relation' AND l.mode = 'AccessExclusiveLock' AND l.pid IS DISTINCT FROM pg_backend_pid()
       AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
       AND n.nspname IN (SELECT s.name FROM public.backenly_own_schemas() s)
       AND (v_held IS NULL OR n.nspname = ANY (v_held));
    EXIT WHEN v_held = '{}' OR i = 20;
    PERFORM pg_sleep(0.5);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_backup) THEN RETURN v_held; END IF;
  PERFORM backenly_meta.give_own(v_backup, ARRAY['SELECT'], ARRAY['SELECT']);
  SELECT coalesce(array_agg(s.name ORDER BY s.name), '{}') INTO v_left
    FROM public.backenly_own_schemas() s
    JOIN pg_catalog.pg_namespace n ON n.nspname = s.name
   WHERE s.name = ANY (v_held) OR NOT has_schema_privilege(v_backup, n.oid, 'USAGE')
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                  WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'S', 'm', 'v', 'f') AND NOT has_table_privilege(v_backup, c.oid, 'SELECT'));
  RETURN v_left;
END
$fn$;

-- A restore makes the project's schema anew and sets the old one aside
-- (lib/services/workspace-backup.ts). A foreign key of the project's own schemas
-- stays with the table it names, so it would go on checking rows against the old
-- one, in a copy nobody sees. The restore calls this in its own transaction, and
-- each is made again on the restored table. NOT VALID: it holds for every row
-- written from here on, and the rows there are may name one the snapshot does
-- not have. One that cannot be made again fails the restore, which then changes
-- nothing. Only foreign keys, whose definition is names and nothing else: to
-- read back the text of a view or a policy can run code of the project's, here
-- as this function's owner, so those stop a restore before it begins
-- (lib/services/own-roles.ts ownReadersInTheWay), and one made since then stops
-- it here. Answers how many followed.
CREATE OR REPLACE FUNCTION public.backenly_own_follow_restore(p_schema text, p_replaced text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '10s'
AS $fn$
DECLARE
  v_count integer := 0;
  v_old   oid;
  v_back  text;
  r       record;
BEGIN
  IF p_schema IS NULL OR p_schema !~ '^workspace_[0-9a-fA-F-]{36}$'
     OR p_replaced IS NULL OR p_replaced !~ '_pre[0-9a-f]{6}$' OR left(p_replaced, -10) <> p_schema THEN
    RAISE EXCEPTION 'backenly_own_follow_restore: % is not what a restore of % sets aside', p_replaced, p_schema;
  END IF;
  SELECT o.oid INTO v_old FROM pg_catalog.pg_namespace o WHERE o.nspname = p_replaced;
  FOR r IN
    SELECT k.conname, n.nspname, c.relname, pg_get_userbyid(c.relowner)::text AS owner,
           -- The name of the copy ends in digits drawn for this restore, so it is found nowhere else in the text.
           replace(pg_get_constraintdef(k.oid), quote_ident(p_replaced) || '.', quote_ident(p_schema) || '.')
             || CASE WHEN k.convalidated THEN ' NOT VALID' ELSE '' END AS definition
      FROM pg_catalog.pg_constraint k
      JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_class t ON t.oid = k.confrelid
     WHERE k.contype = 'f' AND k.conparentid = 0
       AND t.relnamespace = v_old
       AND n.nspname IN (SELECT s.name FROM public.backenly_own_schemas() s)
     ORDER BY n.nspname, c.relname, k.conname
  LOOP
    v_back := backenly_meta.take_role(r.owner);
    BEGIN
      EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I, ADD CONSTRAINT %I %s', r.nspname, r.relname, r.conname, r.conname, r.definition);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'the foreign key % on %.% cannot follow to the restored tables: %', r.conname, r.nspname, r.relname, SQLERRM
        USING HINT = 'Drop it, restore, and add it again.';
    END;
    IF v_back IS NOT NULL THEN EXECUTE v_back; END IF;
    v_count := v_count + 1;
  END LOOP;

  SELECT regexp_replace(pg_describe_object(d.classid, d.objid, d.objsubid), '^rule "?_RETURN"? on ', '') INTO v_back
    FROM pg_catalog.pg_depend d
    LEFT JOIN pg_catalog.pg_rewrite w ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND w.oid = d.objid
    LEFT JOIN pg_catalog.pg_policy p ON d.classid = 'pg_catalog.pg_policy'::regclass AND p.oid = d.objid
    LEFT JOIN pg_catalog.pg_attrdef a ON d.classid = 'pg_catalog.pg_attrdef'::regclass AND a.oid = d.objid
    LEFT JOIN pg_catalog.pg_trigger g ON d.classid = 'pg_catalog.pg_trigger'::regclass AND g.oid = d.objid
    LEFT JOIN pg_catalog.pg_constraint k ON d.classid = 'pg_catalog.pg_constraint'::regclass AND k.oid = d.objid
    LEFT JOIN pg_catalog.pg_proc f ON d.classid = 'pg_catalog.pg_proc'::regclass AND f.oid = d.objid
    LEFT JOIN pg_catalog.pg_type y ON d.classid = 'pg_catalog.pg_type'::regclass AND y.oid = d.objid
    LEFT JOIN pg_catalog.pg_class c ON c.oid = coalesce(w.ev_class, p.polrelid, a.adrelid, g.tgrelid,
                                                        CASE WHEN d.classid = 'pg_catalog.pg_class'::regclass THEN d.objid END)
    JOIN pg_catalog.pg_namespace n ON n.oid = coalesce(c.relnamespace, k.connamespace, f.pronamespace, y.typnamespace)
   WHERE n.nspname IN (SELECT s.name FROM public.backenly_own_schemas() s)
     AND ((d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid IN (SELECT x.oid FROM pg_catalog.pg_class x WHERE x.relnamespace = v_old))
       OR (d.refclassid = 'pg_catalog.pg_type'::regclass AND d.refobjid IN (SELECT x.oid FROM pg_catalog.pg_type x WHERE x.typnamespace = v_old))
       OR (d.refclassid = 'pg_catalog.pg_proc'::regclass AND d.refobjid IN (SELECT x.oid FROM pg_catalog.pg_proc x WHERE x.pronamespace = v_old)))
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'the restored tables cannot take over from those that % uses', v_back
      USING HINT = 'Drop it, restore, and make it again.';
  END IF;
  RETURN v_count;
END
$fn$;

-- ── 6. What a project's logins may not do with CREATE on the database ───────
--
-- It is what CREATE SCHEMA needs, and it carries things with it that a project's
-- login must not do. Each is refused as it happens, with the reason, for customer
-- logins only: Backenly makes and moves such schemas itself.
--
--   a schema under a reserved name   workspace_<uuid> would be served by the
--                                    REST API as it appeared, and would make
--                                    this database read as shared by several
--                                    projects; the others are Backenly's
--   the project's schema renamed     everything Backenly does looks for
--                                    workspace_<id>
--   an extension                     installed from the Database page or by
--                                    apply_migration, which keep to the list
--                                    that works here and put it in public,
--                                    where every schema can use it. One that is
--                                    there already passes IF NOT EXISTS.
--   anything in the project's        Backenly hands what is there to the project's
--   schema made or changed by a      owner role (backenly_direct_sync_schema), and
--   role of the project's own, or    what that role wrote, a view or a rule, would
--   that belongs to one              then run with access it was never given. It
--                                    would also lose its own table. So it may be
--                                    granted CREATE there, as installers do, and
--                                    still makes nothing
--   anything in the project's        a snapshot of that schema is restored on its
--   schema that uses a schema of     own, by a role that sees no other: one view
--   the project's own                over another schema would fail every restore.
--                                    And what runs when Backenly writes a row
--                                    there would be a plugin's to replace
--   a role of the project's own      a cast, which the check of a foreign key
--   having another role act on its   runs as the owner of the table the key
--   behalf                           names; and a trigger on its own table that
--                                    runs another role's SECURITY DEFINER
--                                    function, such as the one that records rows
--                                    for webhooks, over rows it made up
--
-- Read from the role running the statement as well as the one that logged in:
-- a SECURITY DEFINER function of the project's runs as its owner in whichever
-- session calls it, Backenly's among them. So this function is not SECURITY
-- DEFINER itself, and it reads only what every role may.
CREATE OR REPLACE FUNCTION public.backenly_guard_own_schemas() RETURNS event_trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  c_reserved constant text   := '^(pg_|workspace_|backenly|bkn_|postgrest|pgrst)';
  c_taken    constant text[] := ARRAY['public', 'information_schema', 'auth', 'storage'];
  c_other    constant text   := '^bkn_(?!rw_|own_)'; -- a customer's role that is not the project's own hand
  r       record;
  v_name  text;
  v_own   text[];
  v_item  text;
  v_other text;
BEGIN
  IF session_user NOT LIKE 'bkn\_%' AND current_user NOT LIKE 'bkn\_%' THEN RETURN; END IF;
  FOR r IN SELECT c.command_tag, c.object_type, c.objid, c.object_identity FROM pg_event_trigger_ddl_commands() c LOOP
    IF r.object_type = 'schema' AND r.command_tag IN ('CREATE SCHEMA', 'ALTER SCHEMA') THEN
      SELECT n.nspname::text INTO v_name FROM pg_catalog.pg_namespace n WHERE n.oid = r.objid;
      -- The workspace altered, or gone because this renamed it. Where there are
      -- now two, this renamed another schema to look like one, and the next
      -- check refuses it.
      IF r.command_tag = 'ALTER SCHEMA'
         AND ((SELECT count(*) FROM pg_catalog.pg_namespace n WHERE n.nspname ~ '^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') = 0
              OR (v_name ~ '^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                  AND (SELECT count(*) FROM pg_catalog.pg_namespace n WHERE n.nspname ~ '^workspace_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') = 1)) THEN
        RAISE EXCEPTION 'the project''s own schema keeps its name and its owner'
          USING ERRCODE = 'insufficient_privilege', HINT = 'Create a schema of your own instead: CREATE SCHEMA <name>.';
      END IF;
      IF v_name ~ c_reserved OR v_name = ANY (c_taken) THEN
        RAISE EXCEPTION 'schema name "%" is reserved for Backenly', v_name
          USING ERRCODE = 'reserved_name', HINT = 'Choose another name.';
      END IF;
    ELSIF r.command_tag = 'CREATE EXTENSION' AND r.object_type = 'extension' THEN
      RAISE EXCEPTION 'extension % is not installed, and a direct login cannot install one', r.object_identity
        USING ERRCODE = 'insufficient_privilege',
              HINT = 'Install it from the Database page or with apply_migration (CREATE EXTENSION), then run this again.';
    END IF;
  END LOOP;

  -- What is in the project's schema is the project's: made and changed by its
  -- read-write login, and its owner role's once it is handed over. Read from who
  -- runs the statement, and from who owns what it leaves there, which is another
  -- role's when the login moves that role's table in.
  SELECT c.object_type || ' ' || c.object_identity, coalesce(o.rolname, current_user)::text INTO v_item, v_other
    FROM pg_event_trigger_ddl_commands() c
    LEFT JOIN pg_catalog.pg_shdepend s ON s.classid = c.classid AND s.objid = c.objid AND s.objsubid = 0 AND s.deptype = 'o'
     AND s.dbid = (SELECT b.oid FROM pg_catalog.pg_database b WHERE b.datname = current_database())
    LEFT JOIN pg_catalog.pg_roles o ON o.oid = s.refobjid AND o.rolname ~ c_other
   WHERE (c.schema_name ~ '^workspace_' OR (c.schema_name IS NULL AND c.object_identity ~ '[ "]workspace_'))
     AND (o.oid IS NOT NULL OR current_user ~ c_other)
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'the project''s schema is its read-write login''s to change: % cannot be made, changed or owned there by %', v_item, v_other
      USING ERRCODE = 'insufficient_privilege',
            HINT = 'Make it in a schema of that role''s own, or as the read-write login.';
  END IF;
  IF current_user ~ c_other THEN
    IF tg_tag = 'CREATE CAST' THEN
      RAISE EXCEPTION 'only the project''s read-write login can make a cast, because the check of a foreign key runs it as another role'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT p.oid::regprocedure::text, pg_get_userbyid(p.proowner)::text INTO v_item, v_other
      FROM pg_event_trigger_ddl_commands() c
      JOIN pg_catalog.pg_trigger t ON c.classid = 'pg_catalog.pg_trigger'::regclass AND t.oid = c.objid
      JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
     WHERE p.prosecdef AND NOT pg_has_role(current_user, p.proowner, 'USAGE')
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'a trigger of this role cannot run %, which runs with the access of %', v_item, v_other
        USING ERRCODE = 'insufficient_privilege',
              HINT = 'Use a function of the role''s own, or make the trigger as the read-write login.';
    END IF;
  END IF;

  -- And it stands on its own. Read from what the statement touched and the parts
  -- of it: a table's defaults, constraints, triggers and policies, a view's rule.
  -- The other way round when a table the project's schema uses is moved out of it.
  SELECT coalesce(array_agg(n.nspname::text), '{}') INTO v_own
    FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles o ON o.oid = n.nspowner
   WHERE o.rolname ~ '^bkn_(rw|own|role)_' AND n.nspname !~ c_reserved AND n.nspname <> ALL (c_taken);
  IF v_own = '{}' THEN RETURN; END IF;
  WITH part AS (
    SELECT c.object_type || ' ' || c.object_identity AS item, c.schema_name, p.classid, p.objid,
           c.schema_name ~ '^workspace_' OR (c.schema_name IS NULL AND c.object_identity ~ '[ "]workspace_') AS inside
      FROM pg_event_trigger_ddl_commands() c
     CROSS JOIN LATERAL (
       SELECT c.classid, c.objid
       UNION ALL
       SELECT d.classid, d.objid FROM pg_catalog.pg_depend d
        WHERE d.refclassid = c.classid AND d.refobjid = c.objid AND d.deptype IN ('a', 'i')
       UNION ALL
       SELECT d.refclassid, d.refobjid FROM pg_catalog.pg_depend d
        WHERE d.classid = c.classid AND d.objid = c.objid AND d.deptype = 'i') p(classid, objid))
  SELECT x.item, x.other INTO v_item, v_other
    FROM (SELECT part.item, pg_describe_object(d.refclassid, d.refobjid, 0) AS other
            FROM part
            JOIN pg_catalog.pg_depend d ON d.classid = part.classid AND d.objid = part.objid AND d.deptype IN ('n', 'a')
           CROSS JOIN LATERAL pg_identify_object(d.refclassid, d.refobjid, 0) i
           WHERE part.inside AND i.schema = ANY (v_own)
          UNION ALL
          SELECT regexp_replace(pg_describe_object(d.classid, d.objid, d.objsubid), '^rule "?_RETURN"? on ', ''), part.item
            FROM part
            JOIN pg_catalog.pg_depend d ON d.refclassid = part.classid AND d.refobjid = part.objid AND d.deptype IN ('n', 'a')
           CROSS JOIN LATERAL pg_identify_object(d.classid, d.objid, d.objsubid) i
           WHERE part.schema_name = ANY (v_own)
             AND (i.schema ~ '^workspace_' OR (i.schema IS NULL AND i.identity ~ '[ "]workspace_'))) x
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'nothing in the project''s schema can use a schema you made: % uses %', v_item, v_other
      USING ERRCODE = 'feature_not_supported',
            HINT = 'Backenly snapshots and restores the project''s schema on its own. Keep this in a schema you made: those can use the project''s tables.';
  END IF;
END
$fn$;

DROP EVENT TRIGGER IF EXISTS backenly_own_schema_guard;
CREATE EVENT TRIGGER backenly_own_schema_guard ON ddl_command_end
  EXECUTE FUNCTION public.backenly_guard_own_schemas();

-- ── 7. Who may call what ────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.backenly_own_schemas() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_own_roles_configure(text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_own_roles_state(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_own_roles_sync(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_own_roles_set_active(boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_own_roles_list() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_own_role_remove(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_own_remove_all() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_own_follow_restore(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_own_schemas_readable() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backenly_guard_own_schemas() FROM PUBLIC;

DO $grant$
DECLARE r text := public.backenly_app_role();
BEGIN
  -- Skipped rather than failed when the role is absent, as in setup-direct-access.sql.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.backenly_own_schemas(), public.backenly_own_roles_configure(text, integer, integer), '
                   'public.backenly_own_roles_state(text), public.backenly_own_roles_sync(text), public.backenly_own_roles_set_active(boolean), '
                   'public.backenly_own_roles_list(), public.backenly_own_role_remove(text), public.backenly_own_remove_all(), '
                   'public.backenly_own_schemas_readable(), public.backenly_own_follow_restore(text, text) TO %I', r);
  END IF;
END $grant$;

-- Installed again over a database whose login already has this, the functions
-- above are new ones it has no EXECUTE on only where a signature changed; the
-- next sync grants every one. A project's login is synced by the application
-- after this file runs (lib/services/own-roles.ts, the hourly pass).
