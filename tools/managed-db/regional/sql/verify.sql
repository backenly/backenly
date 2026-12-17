-- ============================================================================
-- Verify: the regional database is what the steps promise, or the run fails.
-- ============================================================================
-- Asserted from the catalog rather than trusted from the steps' exit codes: an
-- install that exits 0 having installed nothing is a failure this repository
-- has met before. Every problem is collected and reported together, so one run
-- shows all of them. Read-only, so BOOTSTRAP_MODE=check runs it too, against a
-- database whose steps are all recorded, as an audit of a live region.
--
-- Grants are checked from both sides: the role that needs one has it, and
-- PUBLIC does not. A definer function anyone could call is the failure that
-- matters most here, and it looks identical to a working install.

\if :{?allow_missing_extensions}
\else
  \set allow_missing_extensions false
\endif
SELECT set_config('backenly.allow_missing_extensions', :'allow_missing_extensions', false) AS a
\gset _

DO $$
DECLARE
  problems text[] := '{}';
  allow_missing boolean := current_setting('backenly.allow_missing_extensions')::boolean;
  r record;
  rname text;
  priv text;
  logins text[];
  installed_in text;
  self_grant text;
  app_exists boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backenly_app');
  authenticator_exists boolean := EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backenly_authenticator');
BEGIN
  -- ── Still a regional database ─────────────────────────────────────────────
  IF to_regclass('public.projects') IS NOT NULL OR to_regclass('public._prisma_migrations') IS NOT NULL THEN
    problems := problems || 'this database holds platform tables; it is not a regional database'::text;
  END IF;

  -- ── Roles: the declared attributes, exactly ───────────────────────────────
  -- inherit is NULL where it does not matter (the NOLOGIN API roles).
  FOR r IN
    SELECT v.role_name, v.login, v.inherit, v.bypassrls, p.rolname IS NOT NULL AS present,
           p.rolsuper, p.rolcreatedb, p.rolcreaterole, p.rolreplication,
           p.rolcanlogin, p.rolinherit, p.rolbypassrls
      FROM (VALUES
        ('backenly_app',           true,  true,  false),
        ('backenly_backup',        true,  false, true),
        ('backenly_authenticator', true,  false, false),
        ('anon',                   false, NULL,  false),
        ('authenticated',          false, NULL,  false),
        ('service_role',           false, NULL,  false),
        ('backenly_external',      false, NULL,  false),
        ('backenly_no_schema_changes', false, NULL, false)
      ) AS v(role_name, login, inherit, bypassrls)
      LEFT JOIN pg_roles p ON p.rolname = v.role_name
  LOOP
    IF NOT r.present THEN
      problems := problems || format('role %s is missing', r.role_name);
      CONTINUE;
    END IF;
    IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication THEN
      problems := problems || format('role %s must be NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION', r.role_name);
    END IF;
    IF r.rolcanlogin IS DISTINCT FROM r.login THEN
      problems := problems || format('role %s must be %s', r.role_name, CASE WHEN r.login THEN 'LOGIN' ELSE 'NOLOGIN' END);
    END IF;
    IF r.inherit IS NOT NULL AND r.rolinherit IS DISTINCT FROM r.inherit THEN
      problems := problems || format('role %s must be %s', r.role_name, CASE WHEN r.inherit THEN 'INHERIT' ELSE 'NOINHERIT' END);
    END IF;
    IF r.rolbypassrls IS DISTINCT FROM r.bypassrls THEN
      problems := problems || format('role %s must be %s', r.role_name, CASE WHEN r.bypassrls THEN 'BYPASSRLS' ELSE 'NOBYPASSRLS' END);
    END IF;
  END LOOP;

  -- The authenticator can become each API role and holds none of their
  -- privileges itself, and cannot become the application or the backup role.
  IF authenticator_exists THEN
    FOREACH rname IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rname);
      IF NOT pg_has_role('backenly_authenticator', rname, 'SET') THEN
        problems := problems || format('backenly_authenticator cannot SET ROLE %s', rname);
      END IF;
      IF pg_has_role('backenly_authenticator', rname, 'USAGE') THEN
        problems := problems || format('backenly_authenticator holds the privileges of %s without SET ROLE', rname);
      END IF;
    END LOOP;
    FOREACH rname IN ARRAY ARRAY['backenly_app', 'backenly_backup'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rname);
      IF pg_has_role('backenly_authenticator', rname, 'MEMBER') THEN
        problems := problems || format('backenly_authenticator is a member of %s', rname);
      END IF;
    END LOOP;
  END IF;

  -- The role that creates project databases, where the region has one: it
  -- creates and drops databases and does nothing else, holds the privileges of
  -- pg_signal_backend and of no other role (DROP DATABASE ... WITH (FORCE)
  -- needs them), and nothing the platform runs as holds it (roles.sql).
  FOR r IN SELECT p.* FROM pg_roles p WHERE p.rolname = 'backenly_dbcreator' LOOP
    IF r.rolsuper OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR r.rolinherit
       OR NOT r.rolcreatedb OR NOT r.rolcanlogin THEN
      problems := problems || 'role backenly_dbcreator must be LOGIN CREATEDB NOINHERIT, and NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS'::text;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid AND m.roleid <> 'pg_signal_backend'::regrole) THEN
      problems := problems || format('role backenly_dbcreator is a member of %s; pg_signal_backend is the only role it may hold',
        (SELECT string_agg(m.roleid::regrole::text, ', ') FROM pg_auth_members m
          WHERE m.member = r.oid AND m.roleid <> 'pg_signal_backend'::regrole));
    END IF;
    IF NOT pg_has_role(r.oid, 'pg_signal_backend', 'USAGE') THEN
      problems := problems || 'role backenly_dbcreator lacks the privileges of pg_signal_backend, so DROP DATABASE ... WITH (FORCE) cannot end the sessions in a project database'::text;
    ELSIF pg_has_role(r.oid, 'pg_signal_backend', 'SET') THEN
      problems := problems || 'role backenly_dbcreator can SET ROLE pg_signal_backend; it should hold its privileges only'::text;
    END IF;
    FOREACH rname IN ARRAY ARRAY['backenly_app', 'backenly_backup', 'backenly_authenticator',
                                 'anon', 'authenticated', 'service_role', 'backenly_external',
                                 'backenly_pooler_auth'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rname);
      IF pg_has_role(rname, 'backenly_dbcreator', 'MEMBER') THEN
        problems := problems || format('%s is a member of backenly_dbcreator', rname);
      END IF;
    END LOOP;
  END LOOP;

  -- The connection pooler's login, where the region has one: it can log in,
  -- holds nothing itself, and nothing the platform runs as holds it
  -- (roles.sql). What it may do in database backenly_pooler is checked there,
  -- by verify-pooler.sql, which bootstrap.sh runs after this file.
  FOR r IN SELECT p.* FROM pg_roles p WHERE p.rolname = 'backenly_pooler_auth' LOOP
    IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR r.rolinherit
       OR NOT r.rolcanlogin THEN
      problems := problems || 'role backenly_pooler_auth must be LOGIN NOINHERIT, and NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'::text;
    END IF;
    IF r.rolconnlimit <> 60 THEN
      problems := problems || format('role backenly_pooler_auth must have CONNECTION LIMIT 60, not %s', r.rolconnlimit);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) THEN
      problems := problems || format('role backenly_pooler_auth is a member of %s; it may hold no role',
        (SELECT string_agg(m.roleid::regrole::text, ', ' ORDER BY m.roleid::regrole::text) FROM pg_auth_members m WHERE m.member = r.oid));
    END IF;
    FOREACH rname IN ARRAY ARRAY['backenly_app', 'backenly_backup', 'backenly_authenticator', 'backenly_dbcreator',
                                 'anon', 'authenticated', 'service_role', 'backenly_external'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rname);
      IF pg_has_role(rname, 'backenly_pooler_auth', 'MEMBER') THEN
        problems := problems || format('%s is a member of backenly_pooler_auth', rname);
      END IF;
    END LOOP;
    -- Its database, made by the administrator that runs the procedure (the
    -- step `pooler` of bootstrap.sh), and the step that made it.
    IF NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'backenly_pooler') THEN
      problems := problems || 'database backenly_pooler is missing; an apply makes it (the step pooler)'::text;
    ELSIF NOT EXISTS (SELECT 1 FROM pg_database d WHERE d.datname = 'backenly_pooler' AND pg_has_role(current_user, d.datdba, 'MEMBER')) THEN
      problems := problems || format('database backenly_pooler belongs to %s, not to %s, which runs the procedure',
        (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'backenly_pooler'), current_user);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM backenly_meta.bootstrap_steps s WHERE s.step = 'pooler') THEN
      problems := problems || 'step pooler is not recorded in backenly_meta.bootstrap_steps, though backenly_pooler_auth exists'::text;
    END IF;
  END LOOP;

  -- Each login role has the credential this procedure set (roles.sql). The
  -- database creator and the pooler's login only where the region has them.
  FOREACH rname IN ARRAY ARRAY['backenly_app', 'backenly_backup', 'backenly_authenticator', 'backenly_dbcreator',
                               'backenly_pooler_auth'] LOOP
    CONTINUE WHEN rname IN ('backenly_dbcreator', 'backenly_pooler_auth') AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rname);
    IF NOT EXISTS (SELECT 1 FROM backenly_meta.bootstrap_credentials c WHERE c.role_name = rname) THEN
      problems := problems || format('no credential recorded for %s', rname);
    END IF;
  END LOOP;

  -- ── Database privileges ───────────────────────────────────────────────────
  -- Nested rather than joined with AND throughout: SQL does not promise to
  -- short-circuit, and a privilege check on a missing role raises instead of
  -- adding to the list. One privilege per check: given a list, the
  -- has_*_privilege functions are true when ANY of it is held.
  IF app_exists THEN
    FOREACH priv IN ARRAY ARRAY['CONNECT', 'CREATE', 'TEMPORARY'] LOOP
      IF NOT has_database_privilege('backenly_app', current_database(), priv) THEN
        problems := problems || format('backenly_app needs %s on the database', priv);
      END IF;
    END LOOP;
    -- The text of statements PostgREST's roles ran (roles.sql).
    IF NOT pg_has_role('backenly_app', 'pg_read_all_stats', 'USAGE') THEN
      problems := problems || 'backenly_app needs the privileges of pg_read_all_stats to read the statements PostgREST runs'::text;
    END IF;
    -- The free space map, which database size leaves out (roles.sql).
    IF NOT pg_has_role('backenly_app', 'pg_stat_scan_tables', 'USAGE') THEN
      problems := problems || 'backenly_app needs the privileges of pg_stat_scan_tables to read the free space map'::text;
    END IF;
  END IF;
  FOREACH rname IN ARRAY ARRAY['backenly_backup', 'backenly_authenticator'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rname) THEN
      IF NOT has_database_privilege(rname, current_database(), 'CONNECT') THEN
        problems := problems || format('%s needs CONNECT on the database', rname);
      END IF;
    END IF;
  END LOOP;

  -- ── The application role every installed grant goes to ────────────────────
  IF to_regprocedure('public.backenly_app_role()') IS NULL THEN
    problems := problems || 'public.backenly_app_role() is missing'::text;
  ELSIF public.backenly_app_role() <> 'backenly_app' THEN
    problems := problems || format('public.backenly_app_role() resolves to %s, not backenly_app', public.backenly_app_role());
  END IF;

  -- ── The definer functions: present, the app's to call, nobody else's ──────
  FOR r IN
    SELECT * FROM (VALUES
      ('public.backenly_pgrst_current_schemas()',                       true),
      ('public.backenly_pgrst_register_schema(text)',                   true),
      ('public.backenly_pgrst_unregister_schema(text)',                 true),
      ('public.backenly_pgrst_reload()',                                true),
      ('public.backenly_pgrst_revoke_internal(text)',                   true),
      ('public.backenly_pgrst_prepare_schema(text)',                    true),
      ('public.backenly_pgrst_is_customer_managed(text)',              true),
      ('public.backenly_pgrst_set_security_mode(text,text)',           true),
      ('public.backenly_fn_role_sync(text,text)',                       true),
      ('public.backenly_fn_role_drop(text)',                            true),
      ('public.backenly_fn_role_retire(text)',                          true),
      ('public.backenly_direct_create_role(text,text,text,text)',       true),
      ('public.backenly_direct_set_password(text,text)',                true),
      ('public.backenly_direct_set_connection_limit(text,integer)',     true),
      ('public.backenly_direct_drop_role(text)',                        true),
      ('public.backenly_direct_retire_role(text)',                      true),
      ('public.backenly_direct_sync_schema(text,text,text,text)',       true),
      ('public.backenly_direct_set_schema_changes(text,boolean)',       true),
      ('public.backenly_direct_shared_database()',                      true),
      ('public.backenly_direct_end_stripped_sessions(text)',            true),
      ('public.backenly_direct_has(oid[],"char",aclitem[],oid,text[])', false),
      ('public.backenly_direct_login_holds(text,text)',                 false),
      ('public.backenly_direct_schema_change_holds(text)',              false),
      ('public.backenly_direct_shared_holds(text,text)',                false),
      ('public.backenly_direct_strip_schema_changes(text,text,text)',   false),
      ('public.backenly_direct_login_elsewhere(text)',                  false),
      ('public.backenly_pgrst_prune_schemas()',                         false),
      ('public.backenly_pgrst_grant_tables(text)',                      false),
      ('public.backenly_pgrst_apply_owner_defaults(text)',              false),
      ('public.backenly_pgrst_apply_soft_delete(text)',                 false),
      ('public.backenly_pgrst_cutover_blockers(text)',                  false),
      ('public.backenly_capture_ddl()',                                 false),
      ('public.backenly_capture_drop()',                                false),
      ('public.backenly_capture_home_schema(text)',                     false),
      ('public.backenly_capture_outside(text,text)',                    false),
      ('public.backenly_capture_moved(oid,oid)',                       false),
      ('public.backenly_direct_own_role_elsewhere(text)',               false)
    ) AS f(signature, app_calls)
  LOOP
    IF to_regprocedure(r.signature) IS NULL THEN
      problems := problems || format('function %s is missing', r.signature);
      CONTINUE;
    END IF;
    IF has_function_privilege('public', r.signature, 'EXECUTE') THEN
      problems := problems || format('PUBLIC can execute %s', r.signature);
    END IF;
    IF r.app_calls AND app_exists THEN
      IF NOT has_function_privilege('backenly_app', r.signature, 'EXECUTE') THEN
        problems := problems || format('backenly_app cannot execute %s', r.signature);
      END IF;
    END IF;
  END LOOP;

  -- The definers can act on what the app owns, and become the roles they create
  -- for it (sql/roles.sql explains both; without them no workspace can be made).
  IF app_exists THEN
    FOR r IN
      SELECT DISTINCT pg_get_userbyid(p.proowner)::text AS owner
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosecdef
         AND (p.proname LIKE 'backenly\_pgrst\_%' OR p.proname LIKE 'backenly\_direct\_%'
              OR p.proname LIKE 'backenly\_capture\_%' OR p.proname LIKE 'backenly\_fn\_role\_%')
    LOOP
      IF NOT pg_has_role(r.owner, 'backenly_app', 'USAGE') THEN
        problems := problems || format('the definer functions run as %s, which lacks the privileges of backenly_app', r.owner);
      END IF;
    END LOOP;
    self_grant := coalesce(
      (SELECT substring(c FROM '^createrole_self_grant=(.*)$') FROM pg_db_role_setting s, unnest(s.setconfig) c
        WHERE s.setrole = 'backenly_app'::regrole AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND c LIKE 'createrole\_self\_grant=%'),
      (SELECT substring(c FROM '^createrole_self_grant=(.*)$') FROM pg_db_role_setting s, unnest(s.setconfig) c
        WHERE s.setrole = 'backenly_app'::regrole AND s.setdatabase = 0 AND c LIKE 'createrole\_self\_grant=%'),
      (SELECT substring(c FROM '^createrole_self_grant=(.*)$') FROM pg_db_role_setting s, unnest(s.setconfig) c
        WHERE s.setrole = 0 AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND c LIKE 'createrole\_self\_grant=%'),
      '');
    IF NOT ('set' = ANY (string_to_array(regexp_replace(self_grant, '\s+', '', 'g'), ','))
            AND 'inherit' = ANY (string_to_array(regexp_replace(self_grant, '\s+', '', 'g'), ','))) THEN
      problems := problems || format('sessions of backenly_app have createrole_self_grant "%s", not "set, inherit"', self_grant);
    END IF;
  END IF;

  -- PostgREST reads its served schemas through postgrest.pre_config().
  IF to_regprocedure('postgrest.pre_config()') IS NULL THEN
    problems := problems || 'postgrest.pre_config() is missing'::text;
  ELSE
    IF has_function_privilege('public', 'postgrest.pre_config()', 'EXECUTE') THEN
      problems := problems || 'PUBLIC can execute postgrest.pre_config()'::text;
    END IF;
    IF authenticator_exists THEN
      IF NOT has_schema_privilege('backenly_authenticator', 'postgrest', 'USAGE')
         OR NOT has_function_privilege('backenly_authenticator', 'postgrest.pre_config()', 'EXECUTE') THEN
        problems := problems || 'backenly_authenticator cannot call postgrest.pre_config()'::text;
      END IF;
    END IF;
  END IF;

  -- ── Event triggers: PostgREST registration and sync, and DDL capture ──────
  FOREACH rname IN ARRAY ARRAY['backenly_pgrst_schema_create', 'backenly_pgrst_schema_drop', 'backenly_pgrst_ddl_sync',
                               'backenly_pgrst_drop_sync', 'backenly_ddl_watch', 'backenly_drop_watch'] LOOP
    SELECT evtenabled::text AS enabled INTO r FROM pg_event_trigger WHERE evtname = rname;
    IF NOT FOUND THEN
      problems := problems || format('event trigger %s is missing', rname);
    ELSIF r.enabled = 'D' THEN
      problems := problems || format('event trigger %s is disabled', rname);
    END IF;
  END LOOP;

  -- ── Drift events: the capture writes, the app reads, adopts and prunes ────
  IF to_regclass('public.schema_drift_events') IS NULL THEN
    problems := problems || 'public.schema_drift_events is missing'::text;
  ELSE
    -- The capture functions are SECURITY DEFINER and insert as their owner.
    FOR r IN
      SELECT p.proname::text AS fn, pg_get_userbyid(p.proowner)::text AS owner
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname IN ('backenly_capture_ddl', 'backenly_capture_drop')
    LOOP
      IF NOT has_table_privilege(r.owner, 'public.schema_drift_events', 'INSERT') THEN
        problems := problems || format('%s runs as %s, which cannot insert drift events', r.fn, r.owner);
      END IF;
    END LOOP;
    IF app_exists THEN
      FOREACH priv IN ARRAY ARRAY['SELECT', 'UPDATE', 'DELETE'] LOOP
        IF NOT has_table_privilege('backenly_app', 'public.schema_drift_events', priv) THEN
          problems := problems || format('backenly_app cannot read, adopt and prune drift events (no %s)', priv);
        END IF;
      END LOOP;
      IF has_table_privilege('backenly_app', 'public.schema_drift_events', 'INSERT') THEN
        problems := problems || 'backenly_app can insert drift events; only the capture triggers may'::text;
      END IF;
    END IF;
    IF has_table_privilege('public', 'public.schema_drift_events', 'SELECT') THEN
      problems := problems || 'PUBLIC can read drift events'::text;
    END IF;
  END IF;

  -- ── Regional bodies: the app writes, reads and prunes; nobody else reads ──
  IF to_regclass('public.regional_bodies') IS NULL THEN
    problems := problems || 'public.regional_bodies is missing'::text;
  ELSE
    IF app_exists THEN
      FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
        IF NOT has_table_privilege('backenly_app', 'public.regional_bodies', priv) THEN
          problems := problems || format('backenly_app cannot write, read and prune regional bodies (no %s)', priv);
        END IF;
      END LOOP;
    END IF;
    IF has_table_privilege('public', 'public.regional_bodies', 'SELECT') THEN
      problems := problems || 'PUBLIC can read regional bodies'::text;
    END IF;
  END IF;

  -- ── Authorization projection: the app reads it and home writes it as the app ──
  FOR r IN
    SELECT * FROM (VALUES
      ('public.auth_projection_state'),
      ('public.auth_projection_projects'),
      ('public.auth_projection_keys'),
      ('public.auth_projection_branches'),
      ('public.auth_rate_windows')
    ) AS x(relation)
  LOOP
    IF to_regclass(r.relation) IS NULL THEN
      problems := problems || format('%s is missing', r.relation);
    ELSE
      IF app_exists THEN
        FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
          IF NOT has_table_privilege('backenly_app', r.relation, priv) THEN
            problems := problems || format('backenly_app cannot read and write %s (no %s)', r.relation, priv);
          END IF;
        END LOOP;
      END IF;
      IF has_table_privilege('public', r.relation, 'SELECT') THEN
        problems := problems || format('PUBLIC can read %s', r.relation);
      END IF;
    END IF;
  END LOOP;

  -- ── Workspaces: the backup role can dump every one ────────────────────────
  -- Snapshots run pg_dump --schema workspace_<id> as backenly_backup. It locks
  -- every table, which needs USAGE on the schema and SELECT on the table, and
  -- reads every sequence, so one object it cannot read fails every snapshot of
  -- that project. backenly_direct_sync_schema grants it for each workspace the
  -- application creates or changes, and the direct-access step converges those
  -- that already exist. The schemas are the ones that sync accepts.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backenly_backup') THEN
    FOR r IN
      SELECT n.nspname::text AS workspace,
             has_schema_privilege('backenly_backup', n.oid, 'USAGE') AS usable,
             array(SELECT c.relname::text FROM pg_class c
                    WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'S')
                      AND NOT has_table_privilege('backenly_backup', c.oid, 'SELECT')
                    ORDER BY 1) AS unreadable
        FROM pg_namespace n
       WHERE n.nspname ~ '^workspace_[0-9a-fA-F][0-9a-fA-F-]{10,60}$'
       ORDER BY 1
    LOOP
      IF NOT r.usable THEN
        problems := problems || format('backenly_backup cannot use workspace schema %s, so its snapshots fail', r.workspace);
      ELSIF cardinality(r.unreadable) > 0 THEN
        problems := problems || format('backenly_backup cannot read %s in workspace schema %s, so its snapshots fail',
                                       array_to_string(r.unreadable, ', '), r.workspace);
      END IF;
    END LOOP;
  END IF;

  -- ── Direct access: on this shared database, read-write logins change rows ──
  -- A region's database holds every project in the region. Code one project's
  -- login created in its schema would run in the sessions that serve all of
  -- them, so no login may create anything (scripts/setup-direct-access.sql,
  -- sections 5c and 7, which the direct-access step applies). Neither mark of
  -- a database dedicated to one project may be here.
  IF to_regprocedure('public.backenly_direct_shared_database()') IS NOT NULL THEN
    IF NOT public.backenly_direct_shared_database() THEN
      problems := problems || 'this database is marked as dedicated to one project, but a region''s database is shared by its projects'::text;
    END IF;
  END IF;
  IF to_regclass('backenly_meta.tenancy') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM backenly_meta.tenancy t WHERE t.dedicated) THEN
      problems := problems || 'this database is marked in backenly_meta.tenancy as holding one project, but a region''s database is shared by its projects'::text;
    END IF;
  END IF;
  -- The logins of this database. A login a project's own database on the same
  -- instance made is that database's (public.backenly_direct_login_elsewhere),
  -- and verify-project-db.sql checks it there. Where the helpers predate the
  -- question, every read-write login is this database's, as before.
  IF to_regprocedure('public.backenly_direct_login_elsewhere(text)') IS NOT NULL THEN
    SELECT coalesce(array_agg(p.rolname::text ORDER BY p.rolname), '{}') INTO logins
      FROM pg_roles p
     WHERE p.rolname ~ '^bkn_rw_[0-9a-f]{12}$' AND NOT public.backenly_direct_login_elsewhere(p.rolname::text);
  ELSE
    SELECT coalesce(array_agg(p.rolname::text ORDER BY p.rolname), '{}') INTO logins
      FROM pg_roles p
     WHERE p.rolname ~ '^bkn_rw_[0-9a-f]{12}$';
  END IF;
  IF to_regprocedure('public.backenly_direct_schema_change_holds(text)') IS NOT NULL THEN
    FOR r IN
      SELECT p.rolname::text AS login,
             public.backenly_direct_schema_change_holds(p.rolname::text) AS holds,
             EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                      WHERE m.member = p.oid AND g.rolname = 'backenly_no_schema_changes') AS marked
        FROM pg_roles p
       WHERE p.rolname::text = ANY (logins)
       ORDER BY 1
    LOOP
      IF cardinality(r.holds) > 0 THEN
        problems := problems || format('read-write login %s can change the schema: %s', r.login, array_to_string(r.holds, ', '));
      ELSIF NOT r.marked THEN
        problems := problems || format('read-write login %s is not a member of backenly_no_schema_changes', r.login);
      END IF;
    END LOOP;
  END IF;
  -- A strip ends its login's sessions as it runs, and marks the login so that
  -- the sessions that logged in before it committed are ended once it has.
  -- The application does that right after each sync, and the direct-access
  -- step itself (section 7b), so a mark still here is a strip whose sessions
  -- nothing ended.
  FOR r IN
    SELECT a.rolname::text AS login
      FROM pg_shdescription d JOIN pg_roles a ON a.oid = d.objoid
     WHERE d.classoid = 'pg_authid'::regclass AND a.rolname ~ '^bkn_rw_[0-9a-f]{12}$'
       AND d.description LIKE 'backenly: sessions to end after a strip%'
       AND a.rolname::text = ANY (logins)
     ORDER BY 1
  LOOP
    problems := problems || format('read-write login %s was stripped and its sessions were not ended since: SELECT public.backenly_direct_end_stripped_sessions()', r.login);
  END LOOP;
  -- What every direct-access login holds at once: through PUBLIC, through the
  -- group each joins and whose privileges each has, or through the marker
  -- role, which must hold nothing (section 5c, backenly_direct_shared_holds).
  -- Except what the install itself names and leaves (setup-direct-access.sql,
  -- section 7): a login's SET on backenly_external that a superuser granted, on
  -- a server that lets only a superuser take it. Amazon RDS takes it.
  IF to_regprocedure('public.backenly_direct_shared_holds(text,text)') IS NOT NULL THEN
    FOR r IN SELECT h.holder, h.item, h.fix FROM public.backenly_direct_shared_holds() h ORDER BY 1, 2 LOOP
      CONTINUE WHEN r.item = 'SET on backenly_external' AND r.fix NOT LIKE '% GRANTED BY %';
      problems := problems || format('%s holds %s, and so every direct-access login does', r.holder, r.item);
    END LOOP;
  END IF;

  -- ── Extensions: installed in public, and working ──────────────────────────
  -- The probes are tools/managed-db/extension-spec.ts operationalProbe, verbatim.
  FOR r IN
    SELECT * FROM (VALUES
      ('pg_stat_statements', 'SELECT 1 FROM pg_stat_statements LIMIT 1'),
      ('pgstattuple',        'SELECT 1 FROM pgstattuple(''pg_class'') LIMIT 1'),
      ('vector',             'SELECT ''[1,2,3]''::vector IS NOT NULL AS ok'),
      ('pg_freespacemap',    'SELECT 1 FROM pg_freespace(''pg_class'') LIMIT 1')
    ) AS x(name, probe)
  LOOP
    SELECT n.nspname INTO installed_in
      FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
     WHERE e.extname = r.name;
    IF NOT FOUND THEN
      IF NOT allow_missing THEN
        problems := problems || format('extension %s is not installed', r.name);
      END IF;
      CONTINUE;
    END IF;
    IF installed_in <> 'public' THEN
      problems := problems || format('extension %s is in schema %s, not public', r.name, installed_in);
    END IF;
    BEGIN
      EXECUTE r.probe;
    EXCEPTION WHEN OTHERS THEN
      problems := problems || format('extension %s is installed but does not work: %s', r.name, SQLERRM);
    END;
  END LOOP;

  -- ── Every step recorded ───────────────────────────────────────────────────
  FOREACH rname IN ARRAY ARRAY['roles', 'postgrest', 'drift-events', 'regional-bodies', 'auth-projection', 'direct-access', 'extensions'] LOOP
    IF NOT EXISTS (SELECT 1 FROM backenly_meta.bootstrap_steps s WHERE s.step = rname) THEN
      problems := problems || format('step %s is not recorded in backenly_meta.bootstrap_steps', rname);
    END IF;
  END LOOP;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'regional database verification failed: %', array_to_string(problems, '; ');
  END IF;
  RAISE NOTICE 'regional database verified';
END $$;
