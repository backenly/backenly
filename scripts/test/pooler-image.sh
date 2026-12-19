#!/usr/bin/env bash
# ============================================================================
# THE CONNECTION POOLER IMAGE, RUN AGAINST POSTGRESQL 16
# ============================================================================
# services/pooler, built and started as it ships: one container per mode, on
# a read-only root filesystem, the image's default ports 5432 (session) and
# 6543 (transaction). Behind it, a PostgreSQL 16 cluster made here that
# accepts TLS connections only (every pg_hba line is hostssl), with logins
# whose passwords are verifiers from lib/data-plane/scram.ts, and
# tools/managed-db/regional/sql/pooler.sql installed by an administrator that
# is not a superuser. Throwaway certificates from a throwaway root, made here.
#
# Shown, on both ports unless said otherwise:
#   - a connection without TLS is refused;
#   - a login in backenly_pooler.logins connects to its own project database
#     with verify-full and runs a query, and the pooler's own connection to
#     the server is TLS;
#   - a wrong password, a login on the server but not in the table, and an
#     inactive login are refused;
#   - postgres, the administrator, backenly_app and backenly_pooler_auth are
#     refused, each with its correct password and a database it may use;
#   - a valid customer login asking for any database but its own project's is
#     refused, though the server itself admits it to most of them: the
#     region's shared database, postgres, template1, backenly_pooler, the
#     pgbouncer console database, and another project's database (which the
#     server refuses too, since CONNECT is granted by name); and the server's
#     own connection log shows the pooler never signed in as that login to
#     any of them;
#   - a project database created after the pooler started is served within
#     the refresh interval, and is no longer served once its last login is
#     turned off;
#   - the two processes really pool differently, and a named prepared
#     statement survives moving to another server connection in transaction
#     mode;
#   - a login the server lets hold 2 connections is never locked out of one
#     port by what it did on the other, and the server never holds more than
#     its 2;
#   - a role a project makes itself (scripts/sql/own-roles.sql) is served on
#     both ports from the moment the statement that made it commits, with
#     nothing told to the pooler; a wrong password, another project's database
#     and a stopped role are refused; and an application that gives each of its
#     plugins a role and a schema does the same here as on plain PostgreSQL,
#     but for the statement that makes a role and the one that removes it;
#   - extra_float_digits in options is ignored, search_path in options is
#     applied, and any other setting in options is refused;
#   - nothing the containers log contains a secret;
#   - docker stop ends each pooler cleanly rather than by a kill.
#
#   POOLER_IMAGE_REQUIRE=1 PG_BINDIR=/usr/lib/postgresql/16/bin bash scripts/test/pooler-image.sh
#
# Linux with Docker, PostgreSQL 16 server binaries, openssl, and the
# repository's node_modules (tsx for scram.ts, pg for the mode checks).
# Ports 5432, 6543 and 55432 on the machine must be free.
set -euo pipefail

# A skip is a green tick that proves nothing, so CI sets REQUIRE=1.
REQUIRE="${POOLER_IMAGE_REQUIRE:-0}"
bail() {
  if [ "$REQUIRE" = "1" ]; then echo "FAIL (POOLER_IMAGE_REQUIRE=1): $1"; exit 1; fi
  echo "SKIP: $1"; exit 0
}

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"

[ "$(uname -s)" = "Linux" ] || bail "needs Linux with Docker; this is $(uname -s)"
command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 || bail "needs a running Docker"
command -v openssl >/dev/null 2>&1 || bail "needs openssl"
BIN="${PG_BINDIR:-$(pg_config --bindir 2>/dev/null || true)}"
for tool in initdb pg_ctl psql; do [ -x "$BIN/$tool" ] || bail "needs PostgreSQL 16 server binaries (set PG_BINDIR); no $tool in \"$BIN\""; done
"$BIN/initdb" --version | grep -qE '\(PostgreSQL\) 16\.' || bail "needs PostgreSQL 16; initdb is $("$BIN/initdb" --version)"
[ -x node_modules/.bin/tsx ] && [ -d node_modules/pg ] || bail "needs the repository's node_modules (npm ci)"

DBPORT=55432
SESSION_PORT=5432
TRANSACTION_PORT=6543
for port in "$DBPORT" "$SESSION_PORT" "$TRANSACTION_PORT"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then bail "port $port is already in use"; fi
done

WORK="$(mktemp -d)"
TAG="$$"
IMAGE="backenly-pooler:ci-$TAG"
FAILURES=0

ok()   { echo "  ok    $1"; }
fail() { echo "  FAIL  $1"; FAILURES=$((FAILURES + 1)); }

finish() {
  local status=$?
  if [ "$status" -ne 0 ] || [ "$FAILURES" -ne 0 ]; then
    for mode in session transaction; do
      echo "── pooler-$mode logs ──"
      docker logs "pooler-$mode-$TAG" 2>&1 | tail -80 || true
    done
    echo "── server log ──"
    tail -40 "$WORK/server.log" 2>/dev/null || true
  fi
  docker rm -f "pooler-session-$TAG" "pooler-transaction-$TAG" >/dev/null 2>&1 || true
  docker image rm -f "$IMAGE" >/dev/null 2>&1 || true
  [ -d "$WORK/data" ] && "$BIN/pg_ctl" -D "$WORK/data" -m immediate -w stop >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap finish EXIT

secret() { openssl rand -hex 24; }
SUPER_PW="$(secret)"
ADMIN_PW="$(secret)"
APP_PW="$(secret)"
AUTH_PW="$(secret)"
LOGIN_PW="$(secret)"
ABSENT_PW="$(secret)"
INACTIVE_PW="$(secret)"
OTHER_PW="$(secret)"
NEW_PW="$(secret)"
LIMITED_PW="$(secret)"
OWN_PW="$(secret)"
REPORTS_PW="$(secret)"
PROJECT_DB="p_$(openssl rand -hex 16)"
OTHER_DB="p_$(openssl rand -hex 16)"
NEW_DB="p_$(openssl rand -hex 16)"
LIMITED_DB="p_$(openssl rand -hex 16)"
OWN_DB="p_$(openssl rand -hex 16)"
# Stands in for a region's own shared database, which any login may CONNECT to.
SHARED_DB=backenly_regional
REFRESH_SECONDS=2

# ── Certificates ────────────────────────────────────────────────────────────
echo "certificates"
(
  cd "$WORK"
  # Configuration files of their own, so nothing depends on the machine's openssl.cnf.
  cat > root.cnf <<'CNF'
[req]
prompt = no
distinguished_name = dn
[dn]
CN = pooler ci root
[root]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
CNF
  cat > leaf.cnf <<'CNF'
[req]
prompt = no
distinguished_name = dn
[dn]
CN = localhost
CNF
  cat > leaf.ext <<'CNF'
subjectAltName = DNS:localhost,IP:127.0.0.1
basicConstraints = CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
CNF
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -config root.cnf -extensions root -keyout ca.key -out ca.pem 2>/dev/null
  for name in server pooler; do
    openssl req -new -newkey rsa:2048 -nodes -config leaf.cnf -keyout "$name.key" -out "$name.csr" 2>/dev/null
    openssl x509 -req -in "$name.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile leaf.ext -out "$name.pem" 2>/dev/null
    openssl verify -CAfile ca.pem "$name.pem" >/dev/null
  done
  chmod 0600 server.key pooler.key ca.key
)

# ── The server: PostgreSQL 16, TLS only ─────────────────────────────────────
echo "server"
printf '%s' "$SUPER_PW" > "$WORK/superuser-password"
"$BIN/initdb" -D "$WORK/data" -U postgres --pwfile="$WORK/superuser-password" --auth=scram-sha-256 \
  -E UTF8 --locale=C --no-sync >/dev/null
cat >> "$WORK/data/postgresql.conf" <<EOF
port = $DBPORT
listen_addresses = 'localhost'
unix_socket_directories = ''
ssl = on
ssl_cert_file = '$WORK/server.pem'
ssl_key_file = '$WORK/server.key'
ssl_min_protocol_version = 'TLSv1.2'
fsync = off
log_connections = on
EOF
cat > "$WORK/data/pg_hba.conf" <<EOF
hostssl all all 127.0.0.1/32 scram-sha-256
hostssl all all ::1/128 scram-sha-256
EOF
"$BIN/pg_ctl" -D "$WORK/data" -l "$WORK/server.log" -w -t 60 start >/dev/null

# db USER PASSWORD DATABASE [psql args...]: straight to the server.
db() {
  local user="$1" password="$2" database="$3"; shift 3
  "$BIN/psql" -X -q -tA -v ON_ERROR_STOP=1 \
    -d "host=localhost port=$DBPORT dbname=$database user=$user password=$password sslmode=verify-full sslrootcert=$WORK/ca.pem" "$@"
}

# Verifiers from lib/data-plane/scram.ts, one per line, in this order.
mapfile -t V < <(
  PW_APP="$APP_PW" PW_AUTH="$AUTH_PW" PW_LOGIN="$LOGIN_PW" PW_ABSENT="$ABSENT_PW" PW_INACTIVE="$INACTIVE_PW" \
  PW_OTHER="$OTHER_PW" PW_NEW="$NEW_PW" PW_LIMITED="$LIMITED_PW" PW_OWN="$OWN_PW" \
    node_modules/.bin/tsx -e "
      const { scramSha256Verifier } = require('./lib/data-plane/scram');
      for (const k of ['APP', 'AUTH', 'LOGIN', 'ABSENT', 'INACTIVE', 'OTHER', 'NEW', 'LIMITED', 'OWN']) console.log(scramSha256Verifier(process.env['PW_' + k]));
    "
)
[ "${#V[@]}" -eq 9 ] || { echo "scram.ts did not produce nine verifiers"; exit 1; }

# An administrator like the RDS master, which is not a superuser.
db postgres "$SUPER_PW" postgres -c "CREATE ROLE pooler_admin LOGIN CREATEROLE CREATEDB PASSWORD '$ADMIN_PW'"
db pooler_admin "$ADMIN_PW" postgres <<SQL
CREATE ROLE backenly_app LOGIN PASSWORD '${V[0]}';
CREATE ROLE backenly_pooler_auth LOGIN NOINHERIT PASSWORD '${V[1]}';
CREATE ROLE bkn_ci_login LOGIN PASSWORD '${V[2]}';
CREATE ROLE bkn_ci_absent LOGIN PASSWORD '${V[3]}';
CREATE ROLE bkn_ci_inactive LOGIN PASSWORD '${V[4]}';
CREATE ROLE bkn_ci_other LOGIN PASSWORD '${V[5]}';
CREATE ROLE bkn_ci_new LOGIN PASSWORD '${V[6]}';
-- The Free plan's login: the server lets it hold 2 connections at once.
CREATE ROLE bkn_ci_limited LOGIN CONNECTION LIMIT 2 PASSWORD '${V[7]}';
CREATE DATABASE backenly_pooler;
-- Created with PostgreSQL's default grants, as a region's shared database
-- still is: CONNECT for PUBLIC.
CREATE DATABASE $SHARED_DB;
CREATE DATABASE $PROJECT_DB;
CREATE DATABASE $OTHER_DB;
CREATE DATABASE $LIMITED_DB;
SQL
db pooler_admin "$ADMIN_PW" "$PROJECT_DB" <<SQL
REVOKE ALL ON DATABASE $PROJECT_DB FROM PUBLIC;
REVOKE ALL ON DATABASE $OTHER_DB FROM PUBLIC;
REVOKE ALL ON DATABASE $LIMITED_DB FROM PUBLIC;
-- backenly_app may connect too, so the pooler refusing it is the pooler's doing.
GRANT CONNECT ON DATABASE $PROJECT_DB TO bkn_ci_login, bkn_ci_absent, bkn_ci_inactive, backenly_app;
GRANT CREATE ON DATABASE $PROJECT_DB TO bkn_ci_login;
GRANT CONNECT ON DATABASE $OTHER_DB TO bkn_ci_other;
GRANT CONNECT ON DATABASE $LIMITED_DB TO bkn_ci_limited;
SQL
db bkn_ci_login "$LOGIN_PW" "$PROJECT_DB" -c "CREATE SCHEMA ci_schema"
db pooler_admin "$ADMIN_PW" backenly_pooler -f tools/managed-db/regional/sql/pooler.sql
db backenly_app "$APP_PW" backenly_pooler <<SQL
INSERT INTO backenly_pooler.logins (rolname, verifier, database, active) VALUES
  ('bkn_ci_login', '${V[2]}', '$PROJECT_DB', true),
  ('bkn_ci_inactive', '${V[4]}', '$PROJECT_DB', false),
  ('bkn_ci_other', '${V[5]}', '$OTHER_DB', true),
  ('bkn_ci_limited', '${V[7]}', '$LIMITED_DB', true);
SQL

# The control: straight to the server, each of these logs in. Whatever the
# pooler refuses below, it refuses on its own account.
for pair in "bkn_ci_absent:$ABSENT_PW:$PROJECT_DB" "bkn_ci_inactive:$INACTIVE_PW:$PROJECT_DB" \
            "backenly_app:$APP_PW:$PROJECT_DB" "backenly_pooler_auth:$AUTH_PW:backenly_pooler" \
            "pooler_admin:$ADMIN_PW:postgres" "postgres:$SUPER_PW:$PROJECT_DB" \
            "bkn_ci_login:$LOGIN_PW:$SHARED_DB" "bkn_ci_login:$LOGIN_PW:postgres" "bkn_ci_login:$LOGIN_PW:template1"; do
  IFS=: read -r user password database <<< "$pair"
  [ "$(db "$user" "$password" "$database" -c 'SELECT current_user')" = "$user" ] ||
    { echo "control failed: $user cannot log in to $database on the server itself"; exit 1; }
done
# And the server's own answer to another project's database.
if db bkn_ci_login "$LOGIN_PW" "$OTHER_DB" -c 'SELECT 1' >/dev/null 2>&1; then
  echo "control failed: the server admits bkn_ci_login to another project's database"; exit 1
fi

# server_logins DATABASE: how often the server has let bkn_ci_login past its
# password into DATABASE (logged before the CONNECT check, so a login the
# server then refuses is counted too).
server_logins() { grep -c "connection authorized: user=bkn_ci_login database=$1 " "$WORK/server.log" || true; }
OFF_LIMITS=("$SHARED_DB" postgres template1 backenly_pooler "$OTHER_DB")
declare -A BEFORE=()
for database in "${OFF_LIMITS[@]}"; do BEFORE[$database]="$(server_logins "$database")"; done
[ "${BEFORE[$SHARED_DB]}" -ge 1 ] && [ "${BEFORE[$OTHER_DB]}" -ge 1 ] ||
  { echo "control failed: the server log does not record logins (log_connections)"; exit 1; }

# ── The image ───────────────────────────────────────────────────────────────
echo "image"
docker build -q -f services/pooler/Dockerfile -t "$IMAGE" . >/dev/null
# The tmpfs below is mounted with the image user's owner, which hides what a
# Fargate task volume does: it starts owned by root, and only an image that
# declares /run/pooler a VOLUME gets the directory's owner carried onto it.
[ "$(docker inspect -f '{{json .Config.Volumes}}' "$IMAGE")" = '{"/run/pooler":{}}' ] ||
  { echo "the image does not declare /run/pooler a VOLUME: a Fargate task volume there stays root's and the pooler cannot start"; exit 1; }
echo "  declares VOLUME /run/pooler"
echo "  $(docker run --rm --entrypoint pgbouncer "$IMAGE" --version | head -n 1)"

export POOLER_SERVER_CA_PEM POOLER_TLS_CERT_PEM POOLER_TLS_KEY_PEM POOLER_AUTH_PASSWORD
POOLER_SERVER_CA_PEM="$(cat "$WORK/ca.pem")"
POOLER_TLS_CERT_PEM="$(cat "$WORK/pooler.pem")"
POOLER_TLS_KEY_PEM="$(cat "$WORK/pooler.key")"
POOLER_AUTH_PASSWORD="$AUTH_PW"
for mode in session transaction; do
  docker run -d --name "pooler-$mode-$TAG" --network host --read-only \
    --tmpfs /run/pooler:rw,uid=10001,gid=10001,mode=0700 --ulimit nofile=65536:65536 \
    -e POOLER_MODE="$mode" -e POOLER_SERVER_HOST=localhost -e POOLER_SERVER_PORT="$DBPORT" \
    -e POOLER_DATABASE_REFRESH_SECONDS="$REFRESH_SECONDS" \
    -e POOLER_SERVER_CA_PEM -e POOLER_TLS_CERT_PEM -e POOLER_TLS_KEY_PEM -e POOLER_AUTH_PASSWORD \
    "$IMAGE" >/dev/null
done
unset POOLER_SERVER_CA_PEM POOLER_TLS_CERT_PEM POOLER_TLS_KEY_PEM POOLER_AUTH_PASSWORD

for port in "$SESSION_PORT" "$TRANSACTION_PORT"; do
  for _ in $(seq 1 90); do
    (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && break
    for mode in session transaction; do
      [ "$(docker inspect -f '{{.State.Running}}' "pooler-$mode-$TAG")" = true ] ||
        { echo "pooler-$mode exited"; exit 1; }
    done
    sleep 1
  done
  (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null || { echo "nothing listens on $port"; exit 1; }
done

# via PORT USER PASSWORD DATABASE SSLMODE SQL [EXTRA conninfo]: through the pooler.
via() {
  "$BIN/psql" -X -tA -v ON_ERROR_STOP=1 \
    -d "host=localhost port=$1 dbname=$4 user=$2 password=$3 sslmode=$5 sslrootcert=$WORK/ca.pem connect_timeout=10 ${7:-}" \
    -c "$6" 2>&1
}

# refused DESCRIPTION PATTERN via-args...: the connection or query fails, saying PATTERN.
refused() {
  local description="$1" pattern="$2" out; shift 2
  if out="$(via "$@")"; then
    fail "$description: it connected ($out)"
  elif grep -qiE "$pattern" <<< "$out"; then
    ok "$description"
  else
    fail "$description: refused, but not as expected: $out"
  fi
}

# ── What the pooler admits, and what it does not ────────────────────────────
for port in "$SESSION_PORT" "$TRANSACTION_PORT"; do
  echo "port $port"
  refused "a connection without TLS is refused" "SSL required" \
    "$port" bkn_ci_login "$LOGIN_PW" "$PROJECT_DB" disable 'SELECT 1'

  out="$(via "$port" bkn_ci_login "$LOGIN_PW" "$PROJECT_DB" verify-full \
    "SELECT current_user || '|' || current_database() || '|' || CASE WHEN ssl THEN 'tls' ELSE 'plain' END FROM pg_stat_ssl WHERE pid = pg_backend_pid()")" || true
  if [ "$out" = "bkn_ci_login|$PROJECT_DB|tls" ]; then
    ok "a login in the table connects to its own database with verify-full and runs a query, over TLS to the server too"
  else
    fail "a login in the table could not run a query in its own database: $out"
  fi

  refused "a wrong password is refused" "authentication failed" \
    "$port" bkn_ci_login "$(secret)" "$PROJECT_DB" verify-full 'SELECT 1'
  refused "a login on the server but not in the table is refused" "no such user|authentication failed" \
    "$port" bkn_ci_absent "$ABSENT_PW" "$PROJECT_DB" verify-full 'SELECT 1'
  refused "an inactive login is refused" "no such user|authentication failed" \
    "$port" bkn_ci_inactive "$INACTIVE_PW" "$PROJECT_DB" verify-full 'SELECT 1'
  refused "postgres is refused" "no such user|authentication failed" \
    "$port" postgres "$SUPER_PW" "$PROJECT_DB" verify-full 'SELECT 1'
  refused "the administrator is refused" "no such database|no such user|authentication failed" \
    "$port" pooler_admin "$ADMIN_PW" postgres verify-full 'SELECT 1'
  refused "backenly_app is refused" "no such user|authentication failed" \
    "$port" backenly_app "$APP_PW" "$PROJECT_DB" verify-full 'SELECT 1'
  refused "backenly_pooler_auth is refused, even with its password" "rejected|no authentication method|not allowed" \
    "$port" backenly_pooler_auth "$AUTH_PW" "$PROJECT_DB" verify-full 'SELECT 1'

  # A valid customer login, asking for a database that is not its own. An
  # unlisted name fails as a wrong password would (PgBouncer's mock login).
  for database in "$SHARED_DB" postgres template1; do
    refused "a customer login asking for $database is refused" "authentication failed|no such database" \
      "$port" bkn_ci_login "$LOGIN_PW" "$database" verify-full 'SELECT 1'
  done
  refused "a customer login asking for backenly_pooler is refused" "rejected|no such user|no authentication method" \
    "$port" bkn_ci_login "$LOGIN_PW" backenly_pooler verify-full 'SELECT 1'
  refused "a customer login asking for the pgbouncer console database is refused" "rejected|not allowed|no authentication method|no such user" \
    "$port" bkn_ci_login "$LOGIN_PW" pgbouncer verify-full 'SHOW POOLS'
  refused "the pgbouncer console database is refused to the lookup role" "rejected|not allowed|no authentication method" \
    "$port" backenly_pooler_auth "$AUTH_PW" pgbouncer verify-full 'SHOW POOLS'
  refused "a customer login asking for another project's database is refused" "no such user|authentication failed|permission denied" \
    "$port" bkn_ci_login "$LOGIN_PW" "$OTHER_DB" verify-full 'SELECT 1'
  out="$(via "$port" bkn_ci_other "$OTHER_PW" "$OTHER_DB" verify-full 'SELECT current_database()')" || true
  [ "$out" = "$OTHER_DB" ] && ok "that other project's own login reaches it" || fail "the other project's login could not reach its database: $out"
done

echo "the server's view"
for database in "${OFF_LIMITS[@]}"; do
  after="$(server_logins "$database")"
  [ "$after" = "${BEFORE[$database]}" ] && ok "the pooler never signed in as the customer login to $database" ||
    fail "the server logged $((after - BEFORE[$database])) login(s) as bkn_ci_login to $database through the pooler"
done

# ── A project database created while the pooler runs ───────────────────────
echo "a new project database (list refreshed every ${REFRESH_SECONDS}s)"
db pooler_admin "$ADMIN_PW" postgres -c "CREATE DATABASE $NEW_DB"
db pooler_admin "$ADMIN_PW" "$NEW_DB" <<SQL
REVOKE ALL ON DATABASE $NEW_DB FROM PUBLIC;
GRANT CONNECT ON DATABASE $NEW_DB TO bkn_ci_new;
SQL
db backenly_app "$APP_PW" backenly_pooler -c \
  "INSERT INTO backenly_pooler.logins (rolname, verifier, database) VALUES ('bkn_ci_new', '${V[6]}', '$NEW_DB')"

# until_through PORT USER PASSWORD DATABASE EXPECTED-PATTERN DESCRIPTION: poll a login through the pooler.
until_through() {
  local port="$1" user="$2" password="$3" database="$4" pattern="$5" description="$6" out=""
  for _ in $(seq 1 $((REFRESH_SECONDS * 10 + 10))); do
    out="$(via "$port" "$user" "$password" "$database" verify-full 'SELECT current_database()')" || true
    if grep -qE "$pattern" <<< "$out"; then ok "$description"; return 0; fi
    sleep 1
  done
  fail "$description: last answer $out"
}
for port in "$SESSION_PORT" "$TRANSACTION_PORT"; do
  until_through "$port" bkn_ci_new "$NEW_PW" "$NEW_DB" "^$NEW_DB\$" "port $port serves the new project database"
done
db backenly_app "$APP_PW" backenly_pooler -c \
  "UPDATE backenly_pooler.logins SET active = false, updated_at = now() WHERE rolname = 'bkn_ci_new'"
# The lookup answers "no such user" at once; the expected answer is the one
# for a database that is no longer on the list (the mock login fails as a
# wrong password would), which shows the list itself changed.
for port in "$SESSION_PORT" "$TRANSACTION_PORT"; do
  until_through "$port" bkn_ci_new "$NEW_PW" "$NEW_DB" "authentication failed|no such database" \
    "port $port drops the database from its list once its last login is turned off"
done

# ── Roles a project makes itself ────────────────────────────────────────────
# A project's own database as the regional procedure leaves one, as far as its
# logins go: the same files, installed by the server's superuser because stock
# PostgreSQL keeps event triggers for one. Then what the application does
# for a project whose admin allows schema changes over its read-write login
# (lib/services/direct-access.ts, lib/services/own-roles.ts). From there on
# everything is that login's, through the pooler, and nothing is written to the
# pooler's database: a role's verifier reaches it sealed, as the role's comment.
echo "roles a project makes itself"
OWN_ID="$(cat /proc/sys/kernel/random/uuid)"
OWN_RW="bkn_rw_$(printf '%s' "$OWN_ID" | sha256sum | cut -c1-12)"
db postgres "$SUPER_PW" postgres -c "CREATE DATABASE $OWN_DB"
db postgres "$SUPER_PW" "$OWN_DB" -c "REVOKE ALL ON DATABASE $OWN_DB FROM PUBLIC" \
  -c "GRANT CONNECT, TEMPORARY, CREATE ON DATABASE $OWN_DB TO backenly_app"
for file in scripts/sql/dedicated-database.sql scripts/setup-direct-access.sql scripts/sql/schema-drift-events.sql scripts/sql/own-roles.sql; do
  db postgres "$SUPER_PW" "$OWN_DB" -f "$file" >/dev/null 2>"$WORK/install.log" || { cat "$WORK/install.log"; exit 1; }
done
OWN_KEY="$(db backenly_app "$APP_PW" backenly_pooler -c "SELECT backenly_pooler.own_login_key('$OWN_DB')")"
db backenly_app "$APP_PW" "$OWN_DB" >/dev/null <<SQL
CREATE SCHEMA "workspace_$OWN_ID";
SELECT public.backenly_direct_create_role('$OWN_RW', '${V[8]}', 'workspace_$OWN_ID', 'READ_WRITE');
SELECT public.backenly_direct_set_connection_limit('$OWN_RW', 6);
SELECT public.backenly_own_roles_configure('$OWN_KEY', 6, 20);
SELECT public.backenly_direct_set_schema_changes('$OWN_RW', true);
SELECT public.backenly_direct_sync_schema('workspace_$OWN_ID', NULL, '$OWN_RW', 'bkn_own_${OWN_RW#bkn_rw_}');
SQL
db backenly_app "$APP_PW" backenly_pooler -c \
  "INSERT INTO backenly_pooler.logins (rolname, verifier, database) VALUES ('$OWN_RW', '${V[8]}', '$OWN_DB')"
for port in "$SESSION_PORT" "$TRANSACTION_PORT"; do
  until_through "$port" "$OWN_RW" "$OWN_PW" "$OWN_DB" "^$OWN_DB\$" "port $port serves the project’s read-write login"
done

REPORTS="$(via "$SESSION_PORT" "$OWN_RW" "$OWN_PW" "$OWN_DB" verify-full "SELECT backenly.create_role('reports', '$REPORTS_PW', 'reports')")" || true
grep -qE '^bkn_role_[0-9a-f]{12}_[0-9a-f]{12}$' <<< "$REPORTS" || { echo "the read-write login could not make a role: $REPORTS"; exit 1; }
for port in "$SESSION_PORT" "$TRANSACTION_PORT"; do
  # Once, not polled: it must be served as soon as the statement that made it returned.
  out="$(via "$port" "$REPORTS" "$REPORTS_PW" "$OWN_DB" verify-full "SELECT current_user || '|' || current_schema()")" || true
  [ "$out" = "$REPORTS|reports" ] && ok "port $port serves a role the project just made, in its own schema" ||
    fail "port $port does not serve a role the project just made: $out"
  refused "with a wrong password it is refused" "authentication failed" "$port" "$REPORTS" "$(secret)" "$OWN_DB" verify-full 'SELECT 1'
  refused "asking for another project's database it is refused" "no such user|authentication failed" \
    "$port" "$REPORTS" "$REPORTS_PW" "$PROJECT_DB" verify-full 'SELECT 1'
  refused "asking for the region's shared database it is refused" "authentication failed|no such database" \
    "$port" "$REPORTS" "$REPORTS_PW" "$SHARED_DB" verify-full 'SELECT 1'
  refused "a role of that form that does not exist is refused" "no such user|authentication failed" \
    "$port" "${REPORTS%?????}00000" "$REPORTS_PW" "$OWN_DB" verify-full 'SELECT 1'
done
[ "$(db pooler_admin "$ADMIN_PW" backenly_pooler -c "SELECT count(*) FROM backenly_pooler.logins WHERE rolname LIKE 'bkn_role_%'")" = 0 ] &&
  ok "with no row of it in the pooler’s database" || fail "a row of the role is in backenly_pooler.logins"

# An application that gives each plugin a role and a schema of its own: the same
# code against plain PostgreSQL as a superuser and against the project as its
# read-write login, the two statements in ROLES apart.
cat > "$WORK/plugins.cjs" <<'JS'
const fs = require('fs')
const { Client } = require('pg')
const E = process.env
const q = (name) => `"${name.replace(/"/g, '""')}"`
const ROLES = {
  postgres: {
    make: async (db, name, password) => {
      const { rowCount } = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])
      await db.query(`${rowCount ? 'ALTER' : 'CREATE'} ROLE ${q(name)} LOGIN PASSWORD '${password}'`)
      return name
    },
    drop: (db, name) => db.query(`DROP ROLE ${q(name)}`),
  },
  backenly: {
    make: async (db, name, password) => (await db.query('SELECT backenly.create_role($1, $2) AS role', [name, password])).rows[0].role,
    drop: (db, name) => db.query('SELECT backenly.drop_role($1)', [name]),
  },
}[E.P_ON]
const steps = []
const open = async (user, password, port) => {
  const client = new Client({ host: 'localhost', port: Number(port), database: E.P_DB, user, password, ssl: { ca: fs.readFileSync(E.P_CA, 'utf8') } })
  client.on('error', () => {})
  await client.connect()
  return client
}
/** What happened: the rows, or the error's class (a role's name differs, so no message). */
const outcome = (work) => work.then((r) => (r && r.rows ? r.rows : 'ok'), (err) => `error ${err.code || err.message}`)
const step = async (what, work) => steps.push([what, await outcome(work)])
const as = async (plugin, sql, port = E.P_PORT_APP) => {
  const client = await open(plugin.role, plugin.password, port)
  try { return await client.query(sql) } finally { await client.end() }
}

async function install(core, plugin) {
  await core.query('BEGIN')
  plugin.role = await ROLES.make(core, plugin.name, plugin.password)
  await core.query(`CREATE SCHEMA IF NOT EXISTS ${q(plugin.name)} AUTHORIZATION ${q(plugin.role)}`)
  await core.query(`GRANT USAGE ON SCHEMA core TO ${q(plugin.role)}`)
  await core.query(`GRANT SELECT ON core.traces TO ${q(plugin.role)}`)
  await core.query('COMMIT')
  // Its own migrations, over its own login.
  const own = await open(plugin.role, plugin.password, E.P_PORT_MIGRATE)
  await own.query(`CREATE TABLE IF NOT EXISTS ${q(plugin.name)}.migrations (version int PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())`)
  for (const [i, sql] of plugin.migrations.entries()) {
    const { rowCount } = await own.query(`SELECT 1 FROM ${q(plugin.name)}.migrations WHERE version = $1`, [i + 1])
    if (rowCount) continue
    await own.query('BEGIN')
    await own.query(sql)
    await own.query(`INSERT INTO ${q(plugin.name)}.migrations (version) VALUES ($1)`, [i + 1])
    await own.query('COMMIT')
  }
  await own.end()
}

;(async () => {
  const core = await open(E.P_USER, E.P_PASSWORD, E.P_PORT_MIGRATE)
  await core.query('CREATE SCHEMA IF NOT EXISTS core')
  await core.query('CREATE TABLE IF NOT EXISTS core.traces (id serial PRIMARY KEY, model text NOT NULL, cost numeric NOT NULL)')
  await core.query(`INSERT INTO core.traces (model, cost) VALUES ('a', 1.5), ('b', 2.25)`)
  const slack = { name: 'plugin_slack', password: E.P_PW_1, migrations: [
    `CREATE TABLE plugin_slack.alerts (id serial PRIMARY KEY, trace int REFERENCES core.traces (id), body text)`,
  ] }
  const evals = { name: 'plugin-evals', password: E.P_PW_2, migrations: [
    `CREATE TYPE "plugin-evals".verdict AS ENUM ('pass', 'fail')`,
    `CREATE TABLE "plugin-evals".runs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), verdict "plugin-evals".verdict NOT NULL, at timestamptz NOT NULL DEFAULT now())`,
    `CREATE INDEX runs_at ON "plugin-evals".runs (at DESC)`,
    `CREATE FUNCTION "plugin-evals".passed() RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT count(*) FROM "plugin-evals".runs WHERE verdict = 'pass' $$`,
  ] }
  await step('core lets plugins point at its traces', core.query('GRANT REFERENCES ON core.traces TO PUBLIC'))
  await step('slack installs', install(core, slack))
  await step('evals installs', install(core, evals))

  await step('a plugin reads what core granted it', as(slack, 'SELECT model, cost::text FROM core.traces ORDER BY id'))
  await step('and writes its own tables', as(slack, `INSERT INTO plugin_slack.alerts (trace, body) VALUES (1, 'over budget') RETURNING id, body`))
  await step('its types, defaults and functions work', as(evals, `INSERT INTO "plugin-evals".runs (verdict) VALUES ('pass'), ('fail') RETURNING verdict::text`))
  await step('through its function', as(evals, 'SELECT "plugin-evals".passed()::int AS n'))
  await step('it may not write core’s', as(slack, 'DELETE FROM core.traces'))
  await step('nor make a table there', as(slack, 'CREATE TABLE core.planted (id int)'))
  await step('nor read another plugin’s', as(slack, 'SELECT * FROM "plugin-evals".runs'))
  await step('nor change what it was given', as(slack, 'GRANT ALL ON core.traces TO PUBLIC').then(() => core.query(`SELECT has_table_privilege('public', 'core.traces', 'DELETE') AS d`)))
  await step('nor make a role', as(slack, 'CREATE ROLE another'))
  await step('core reads every plugin’s', core.query('SELECT body FROM plugin_slack.alerts UNION ALL SELECT verdict::text FROM "plugin-evals".runs ORDER BY 1'))
  await step('core acts as a plugin', core.query(`SET ROLE ${q(slack.role)}`).then(() => core.query('INSERT INTO plugin_slack.alerts (body) VALUES (\'as the plugin\') RETURNING body')))
  await core.query('RESET ROLE')

  await step('an upgrade runs only what is new', (async () => {
    slack.migrations.push('ALTER TABLE plugin_slack.alerts ADD COLUMN sent_at timestamptz')
    await install(core, slack)
    return as(slack, 'SELECT (SELECT count(*)::int FROM plugin_slack.migrations) AS migrations, count(sent_at)::int AS sent, count(*)::int AS alerts FROM plugin_slack.alerts')
  })())
  await step('a new password', (async () => {
    const before = { ...slack }
    slack.password = E.P_PW_3
    await install(core, slack)
    // Its words, not its code: PgBouncer answers every refusal of its own with 08P01.
    steps.push(['the old one is refused', await as(before, 'SELECT 1').then(() => 'no', (err) => (/authentication failed/.test(err.message) ? 'yes' : err.message))])
    return as(slack, 'SELECT count(*)::int AS alerts FROM plugin_slack.alerts', E.P_PORT_MIGRATE)
  })())

  await step('a role that owns a schema is not dropped', ROLES.drop(core, evals.name))
  await step('evals is uninstalled', (async () => {
    await core.query('DROP SCHEMA "plugin-evals" CASCADE')
    await core.query(`REVOKE ALL ON core.traces FROM ${q(evals.role)}`)
    await core.query(`REVOKE ALL ON SCHEMA core FROM ${q(evals.role)}`)
    await ROLES.drop(core, evals.name)
  })())
  await step('its login is gone', core.query('SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1', [evals.role]))
  await step('slack is not touched', as(slack, 'SELECT count(*)::int AS alerts FROM plugin_slack.alerts'))
  await core.end()
  for (const s of steps) console.log(JSON.stringify(s))
})().catch((err) => {
  for (const s of steps) console.log(JSON.stringify(s))
  console.log(JSON.stringify(['stopped', err.code, err.message]))
  process.exit(1)
})
JS
PLUGIN_PWS=("$(secret)" "$(secret)" "$(secret)")
# plugins ON MIGRATIONS-PORT APPLICATION-PORT DATABASE USER PASSWORD
plugins() {
  P_ON="$1" P_PORT_MIGRATE="$2" P_PORT_APP="$3" P_DB="$4" P_USER="$5" P_PASSWORD="$6" P_CA="$WORK/ca.pem" \
    P_PW_1="${PLUGIN_PWS[0]}" P_PW_2="${PLUGIN_PWS[1]}" P_PW_3="${PLUGIN_PWS[2]}" NODE_PATH="$REPO/node_modules" node "$WORK/plugins.cjs" 2>&1
}
db postgres "$SUPER_PW" postgres -c "CREATE DATABASE plain_application"
plugins postgres "$DBPORT" "$DBPORT" plain_application postgres "$SUPER_PW" > "$WORK/plain.txt" || fail "the application did not finish on plain PostgreSQL"
plugins backenly "$SESSION_PORT" "$TRANSACTION_PORT" "$OWN_DB" "$OWN_RW" "$OWN_PW" > "$WORK/ours.txt" || fail "the application did not finish on Backenly"
if diff "$WORK/plain.txt" "$WORK/ours.txt" > "$WORK/plugins.diff"; then
  ok "an application that gives each plugin a role and a schema does the same here as on plain PostgreSQL, all $(wc -l < "$WORK/ours.txt") steps"
else
  fail "an application that gives each plugin a role and a schema does otherwise here than on plain PostgreSQL (<) :"
  cat "$WORK/plugins.diff"
fi

# More roles than the pooler opens server connections to one database (10 a
# port): on the transaction port all of them are served at once, a transaction
# taking over a connection another role has finished with.
cat > "$WORK/many.cjs" <<'JS'
const fs = require('fs')
const { Client } = require('pg')
const E = process.env
const open = async (user, password, port) => {
  const client = new Client({ host: 'localhost', port: Number(port), database: E.P_DB, user, password, ssl: { ca: fs.readFileSync(E.P_CA, 'utf8') } })
  client.on('error', () => {})
  await client.connect()
  return client
}
;(async () => {
  const core = await open(E.P_USER, E.P_PASSWORD, E.P_PORT_MIGRATE)
  const { rows } = await core.query(`SELECT backenly.create_role('many_' || n, $1) AS role FROM generate_series(1, 12) AS n`, [E.P_PW])
  await core.end()
  const clients = await Promise.all(rows.map(({ role }) => open(role, E.P_PW, E.P_PORT_APP)))
  let transactions = 0
  await Promise.all(clients.map(async (client) => {
    for (let i = 0; i < 20; i++) {
      await client.query('BEGIN')
      await client.query('SELECT pg_sleep(0.01)')
      await client.query('COMMIT')
      transactions++
    }
  }))
  await Promise.all(clients.map((client) => client.end()))
  console.log(JSON.stringify({ roles: new Set(rows.map((r) => r.role)).size, transactions }))
})().catch((err) => {
  console.log(JSON.stringify({ error: err.message }))
  process.exit(1)
})
JS
out="$(P_PORT_MIGRATE="$SESSION_PORT" P_PORT_APP="$TRANSACTION_PORT" P_DB="$OWN_DB" P_USER="$OWN_RW" P_PASSWORD="$OWN_PW" P_PW="${PLUGIN_PWS[0]}" \
  P_CA="$WORK/ca.pem" NODE_PATH="$REPO/node_modules" node "$WORK/many.cjs" 2>&1)" || true
held_by_server="$(db pooler_admin "$ADMIN_PW" postgres -c "SELECT count(*) FROM pg_stat_activity WHERE datname = '$OWN_DB' AND usename LIKE 'bkn\_role\_%'")"
[ "$out" = '{"roles":12,"transactions":240}' ] && [ "$held_by_server" -le 20 ] &&
  ok "twelve roles at once on port $TRANSACTION_PORT are all served, over $held_by_server server connections" ||
  fail "twelve roles at once on port $TRANSACTION_PORT were not all served: $out, $held_by_server server connections"

# The project revokes the login Backenly made and its own go on being served,
# its database still listed for them; a pause stops them, a resume brings them
# back with the password they had.
db backenly_app "$APP_PW" backenly_pooler -c "UPDATE backenly_pooler.logins SET active = false, updated_at = now() WHERE rolname = '$OWN_RW'"
sleep $((REFRESH_SECONDS * 3))
for port in "$SESSION_PORT" "$TRANSACTION_PORT"; do
  refused "port $port refuses the read-write login once it is turned off" "no such user|authentication failed" \
    "$port" "$OWN_RW" "$OWN_PW" "$OWN_DB" verify-full 'SELECT 1'
  out="$(via "$port" "$REPORTS" "$REPORTS_PW" "$OWN_DB" verify-full 'SELECT 1')" || true
  [ "$out" = 1 ] && ok "port $port still serves the project’s own role" || fail "port $port stopped serving the project’s own role: $out"
done
via "$SESSION_PORT" "$REPORTS" "$REPORTS_PW" "$OWN_DB" verify-full 'SELECT pg_sleep(30)' > "$WORK/held.txt" &
held=$!
sleep 1
db backenly_app "$APP_PW" "$OWN_DB" -c 'SELECT public.backenly_own_roles_set_active(false)' >/dev/null
for port in "$SESSION_PORT" "$TRANSACTION_PORT"; do
  refused "port $port refuses it while the project is paused" "no such user|authentication failed|no such database" \
    "$port" "$REPORTS" "$REPORTS_PW" "$OWN_DB" verify-full 'SELECT 1'
done
wait "$held" && fail "its open session outlived the pause" || ok "its open session ended with the pause"
db backenly_app "$APP_PW" "$OWN_DB" -c 'SELECT public.backenly_own_roles_set_active(true)' >/dev/null
for port in "$SESSION_PORT" "$TRANSACTION_PORT"; do
  until_through "$port" "$REPORTS" "$REPORTS_PW" "$OWN_DB" "^$OWN_DB\$" "port $port serves it again, with the same password, once the project is resumed"
done

# ── Startup parameters ──────────────────────────────────────────────────────
echo "startup parameters (port $TRANSACTION_PORT)"
out="$(via "$TRANSACTION_PORT" bkn_ci_login "$LOGIN_PW" "$PROJECT_DB" verify-full 'SELECT 1' "options='-c extra_float_digits=3'")" || true
[ "$out" = 1 ] && ok "extra_float_digits, as JDBC sends it, is accepted and ignored" || fail "extra_float_digits was not accepted: $out"
out="$(via "$TRANSACTION_PORT" bkn_ci_login "$LOGIN_PW" "$PROJECT_DB" verify-full 'SHOW search_path' "options='-c search_path=ci_schema'")" || true
[ "$out" = ci_schema ] && ok "search_path in options is applied" || fail "search_path in options was not applied: $out"
refused "any other setting in options is refused, not dropped" "unsupported" \
  "$TRANSACTION_PORT" bkn_ci_login "$LOGIN_PW" "$PROJECT_DB" verify-full 'SELECT 1' "options='-c statement_timeout=5s'"

# Not asserted: whether PgBouncer offers SCRAM channel binding to clients.
if via "$TRANSACTION_PORT" bkn_ci_login "$LOGIN_PW" "$PROJECT_DB" verify-full 'SELECT 1' 'channel_binding=require' >/dev/null; then
  echo "  info  channel_binding=require connects"
else
  echo "  info  channel_binding=require does not connect: clients must leave channel_binding at prefer"
fi

# ── The two modes, and prepared statements ──────────────────────────────────
echo "pooling modes"
cat > "$WORK/modes.cjs" <<'JS'
const fs = require('fs')
const { Client } = require('pg')
const config = () => ({
  host: 'localhost',
  port: Number(process.env.P_PORT),
  database: process.env.P_DB,
  user: process.env.P_USER,
  password: process.env.P_PASSWORD,
  ssl: { ca: fs.readFileSync(process.env.P_CA, 'utf8') },
})
const pid = async (client) => (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
;(async () => {
  const a = new Client(config())
  const b = new Client(config())
  await a.connect()
  await b.connect()
  // Two idle clients: in session mode each holds its own server connection;
  // in transaction mode the second reuses the one the first just released.
  const first = await pid(a)
  const second = await pid(b)
  // A named prepared statement, then the same name again from a different
  // server connection: b holds the first one inside a transaction meanwhile.
  const prepared = { name: 'ci_statement', text: 'SELECT $1::int + 1 AS n' }
  const one = (await a.query({ ...prepared, values: [1] })).rows[0].n
  await b.query('BEGIN')
  await b.query('SELECT 1')
  const two = (await a.query({ ...prepared, values: [2] })).rows[0].n
  const movedFrom = await pid(b)
  const movedTo = await pid(a)
  await b.query('COMMIT')
  await a.end()
  await b.end()
  console.log(JSON.stringify({ samePid: first === second, prepared: one === 2 && two === 3, moved: movedFrom !== movedTo }))
})().catch((err) => {
  console.log(JSON.stringify({ error: err.message }))
  process.exit(1)
})
JS
modes() {
  P_PORT="$1" P_DB="$PROJECT_DB" P_USER=bkn_ci_login P_PASSWORD="$LOGIN_PW" P_CA="$WORK/ca.pem" \
    NODE_PATH="$REPO/node_modules" node "$WORK/modes.cjs" 2>&1 || true
}
out="$(modes "$SESSION_PORT")"
[ "$out" = '{"samePid":false,"prepared":true,"moved":true}' ] &&
  ok "session pooling: each client keeps its own server connection" || fail "session pooling: $out"
out="$(modes "$TRANSACTION_PORT")"
[ "$out" = '{"samePid":true,"prepared":true,"moved":true}' ] &&
  ok "transaction pooling: server connections are shared between transactions, and prepared statements follow" ||
  fail "transaction pooling: $out"

# ── A login's connections, shared by the two ports ──────────────────────────
# bkn_ci_limited may hold 2 connections at once on the server, the Free plan's
# limit, and each pooler takes one of them (services/pooler/entrypoint.sh,
# pool_share). Each used to take both: two sessions on port 5432 left two idle
# server connections in that pool once they closed, and the same login was
# refused on port 6543 until they timed out a minute later (production QA,
# 2026-11-27).
echo "a login's connection limit, shared by the two ports"
# limited PORT SQL: bkn_ci_limited through the pooler.
limited() { via "$1" bkn_ci_limited "$LIMITED_PW" "$LIMITED_DB" verify-full "$2"; }
for mode in session transaction; do
  out="$(docker exec "pooler-$mode-$TAG" grep -c "^$LIMITED_DB = .* pool_size=1 " "/run/pooler/$mode/databases.ini" 2>&1)" || true
  [ "$out" = 1 ] && ok "$mode pooling sizes the login's pool to its share of the limit, 1 of 2" ||
    fail "$mode pooling does not give the login's database a pool of 1: $out"
done
# Two sessions on port 5432 at the same moment. The pool holds one server
# connection, so the second runs once the first has ended.
limited "$SESSION_PORT" 'SELECT pg_sleep(1)' >/dev/null &
first=$!
limited "$SESSION_PORT" 'SELECT pg_sleep(1)' >/dev/null &
second=$!
if wait "$first" && wait "$second"; then
  ok "two sessions asked for at once on port $SESSION_PORT both ran"
else
  fail "two sessions asked for at once on port $SESSION_PORT did not both run"
fi
out="$(limited "$TRANSACTION_PORT" 'SELECT 1')" || true
[ "$out" = 1 ] && ok "port $TRANSACTION_PORT admits the login straight after its sessions on port $SESSION_PORT closed" ||
  fail "port $TRANSACTION_PORT refused the login after its sessions on port $SESSION_PORT closed: $out"
# A session held open on port 5432, as a migration holds one, while the
# application's port goes on answering.
limited "$SESSION_PORT" 'SELECT pg_sleep(4)' >/dev/null &
held=$!
sleep 1
out="$(limited "$TRANSACTION_PORT" 'SELECT 1')" || true
[ "$out" = 1 ] && ok "port $TRANSACTION_PORT answers while a session is held on port $SESSION_PORT" ||
  fail "port $TRANSACTION_PORT refused the login while a session was held on port $SESSION_PORT: $out"
held_by_server="$(db pooler_admin "$ADMIN_PW" postgres -c "SELECT count(*) FROM pg_stat_activity WHERE usename = 'bkn_ci_limited'")"
[ "$held_by_server" -ge 1 ] && [ "$held_by_server" -le 2 ] &&
  ok "the server holds $held_by_server of the login's 2 connections with both ports in use" ||
  fail "the server holds $held_by_server connections for a login it lets hold 2"
wait "$held" || fail "the session held on port $SESSION_PORT did not finish"
out="$(limited "$SESSION_PORT" 'SELECT 1')" || true
[ "$out" = 1 ] && ok "port $SESSION_PORT admits the login straight after port $TRANSACTION_PORT was used" ||
  fail "port $SESSION_PORT refused the login after port $TRANSACTION_PORT was used: $out"
# A session asked for while the login's one session is held open, as a
# migration started beside an open psql. It connects, its first query waits for
# the held session up to query_wait_timeout, 5 s on this port, and it is refused
# with query_wait_timeout. The wait was PgBouncer's 120 s, so the migration
# stalled for two minutes and then failed the same way (production QA,
# 2026-11-30).
limited "$SESSION_PORT" 'SELECT pg_sleep(20)' >/dev/null &
held=$!
sleep 2
started=$SECONDS
if out="$(limited "$SESSION_PORT" 'SELECT 1')"; then
  fail "a session behind one held open on port $SESSION_PORT ran while the other was still open: $out"
else
  waited=$((SECONDS - started))
  if grep -q query_wait_timeout <<< "$out" && [ "$waited" -le 12 ]; then
    ok "a session behind one held open on port $SESSION_PORT is refused with query_wait_timeout after ${waited} s, not 120"
  else
    fail "a session behind one held open on port $SESSION_PORT was refused after ${waited} s, not as expected: $out"
  fi
fi
wait "$held" || fail "the session held on port $SESSION_PORT did not finish"

# ── Logs ────────────────────────────────────────────────────────────────────
echo "logs"
for mode in session transaction; do
  logs="$(docker logs "pooler-$mode-$TAG" 2>&1)"
  grep -q "pooler: $mode pooling on port" <<< "$logs" && ok "$mode: the start line names the mode" || fail "$mode: no start line"
  # Three with an active login when the poolers start: the customer's, the
  # other project's, and the one whose login is limited to 2 connections.
  grep -q "pooler: serving 3 project database(s)" <<< "$logs" && ok "$mode: the start listed the three project databases" ||
    fail "$mode: the project database list was not logged at start"
  found=0
  for value in "$AUTH_PW" "$LOGIN_PW" "$LIMITED_PW" "$OWN_PW" "$REPORTS_PW" "$OWN_KEY" "${PLUGIN_PWS[@]}" "$(sed -n 2p "$WORK/pooler.key")" "$(sed -n 2p "$WORK/pooler.pem")"; do
    if grep -qF -- "$value" <<< "$logs"; then found=1; fi
  done
  [ "$found" = 0 ] && ok "$mode: no secret in the logs" || fail "$mode: a secret value appears in the logs"
done

# ── Stopping ────────────────────────────────────────────────────────────────
echo "stopping"
for mode in session transaction; do
  docker stop -t 30 "pooler-$mode-$TAG" >/dev/null
  code="$(docker inspect -f '{{.State.ExitCode}}' "pooler-$mode-$TAG")"
  [ "$code" != 137 ] && ok "$mode: docker stop ends it cleanly (exit $code)" || fail "$mode: it had to be killed"
done

echo
if [ "$FAILURES" -ne 0 ]; then echo "$FAILURES check(s) failed"; exit 1; fi
echo "the pooler image behaves as documented"
