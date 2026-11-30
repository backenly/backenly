# ============================================================================
# Backenly Web — Next.js standalone, the only service behind the load balancer.
# ============================================================================
#
#   docker build --platform linux/amd64 -f docker/web.Dockerfile -t backenly-web .
#
# EDITION: build the Cloud image from a COMPOSED checkout. Run
# scripts/apply-overlay.sh against the private overlay FIRST — this Dockerfile
# cannot fetch it, and a build from a public checkout produces a single-tenant
# image. next.config.js names overlay-allowlist.json and lib/cloud/** in
# outputFileTracingIncludes because the loader reads them at runtime and the
# tracer cannot see through the manifest to find them.
#
# Runtime contract:
#   port          3000 (PORT)
#   health        GET /api/health
#   persistent    WORKSPACE_DIR=/app/workspace and BACKUP_DIR=/app/backups,
#                 both EFS on AWS. Everything else is ephemeral.
#   object store  native S3 through the ECS task role: no STORAGE_S3_ENDPOINT,
#                 no static keys, and STORAGE_S3_PUBLIC_URL / STORAGE_CDN_URL
#                 MUST stay unset or the app will hand out direct URLs to a
#                 Block-Public-Access bucket (lib/services/s3Storage.ts).
#   resources     0.5 vCPU / 1 GB
#   no secrets are baked in — every value arrives at run time
#
# NOT read-only root: Next writes into .next/cache at runtime. The writable
# surface is that, the other app directories created below, the two EFS
# mounts and /tmp.
# ============================================================================

# ── Build ───────────────────────────────────────────────────────────────────
FROM node:20-slim AS build

# Before npm ci: Prisma sniffs the OpenSSL version to pick its query engine,
# and a bare node:20-slim has none, so it would fetch the 1.1.x engine while
# the runtime stage is 3.0.x.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /src

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund

COPY . .

# Build-time public values. These are compiled into the browser bundle, so they
# are public by definition — but they are still build ARGs rather than baked
# defaults, so a different deployment can set its own.
ARG NEXT_PUBLIC_APP_URL=http://localhost:3000
ARG NEXT_PUBLIC_API_URL=http://localhost:3001
# Usage pricing on the public pricing page (lib/pricing/catalog.ts). Nothing is
# advertised unless a release passes `published`, and then only the rates the
# catalog publishes. The default is an explicit non-publishing value, not empty.
ARG NEXT_PUBLIC_USAGE_PRICING=unpublished
# The migration guide (/migrate) and its footer link (components/migrate/flag.ts),
# shown only when a release passes `published`.
ARG NEXT_PUBLIC_MIGRATION=unpublished
ARG NEXT_PUBLIC_SENTRY_DSN=""
ARG NEXT_PUBLIC_TURNSTILE_SITE_KEY=""
# Mixpanel's public project token and, for an EU or India project, its
# data-residency API host. Read by the Cloud overlay's analytics, which runs
# only after a visitor allows analytics; empty, it never initializes. The host
# also feeds next.config.js connect-src.
ARG NEXT_PUBLIC_MIXPANEL_TOKEN=""
ARG NEXT_PUBLIC_MIXPANEL_API_HOST=""
ARG NEXT_PUBLIC_ENABLE_PHASE_10_BUILD_HISTORY=true
ARG NEXT_PUBLIC_ENABLE_NEW_DASHBOARD_READINESS=true
ARG BACKENLY_EDITION=cloud

ENV NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL \
    NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL \
    NEXT_PUBLIC_USAGE_PRICING=$NEXT_PUBLIC_USAGE_PRICING \
    NEXT_PUBLIC_MIGRATION=$NEXT_PUBLIC_MIGRATION \
    NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN \
    NEXT_PUBLIC_TURNSTILE_SITE_KEY=$NEXT_PUBLIC_TURNSTILE_SITE_KEY \
    NEXT_PUBLIC_MIXPANEL_TOKEN=$NEXT_PUBLIC_MIXPANEL_TOKEN \
    NEXT_PUBLIC_MIXPANEL_API_HOST=$NEXT_PUBLIC_MIXPANEL_API_HOST \
    NEXT_PUBLIC_ENABLE_PHASE_10_BUILD_HISTORY=$NEXT_PUBLIC_ENABLE_PHASE_10_BUILD_HISTORY \
    NEXT_PUBLIC_ENABLE_NEW_DASHBOARD_READINESS=$NEXT_PUBLIC_ENABLE_NEW_DASHBOARD_READINESS \
    BACKENLY_EDITION=$BACKENLY_EDITION

# Placeholders so `next build` can evaluate modules while collecting page data.
# None may be real: the image is scanned for them, and nothing here reaches the
# artifact. SENTRY_AUTH_TOKEN is deliberately unset — with it the build uploads
# sourcemaps and hangs against sharp.
ENV DATABASE_URL=postgresql://build:build@127.0.0.1:1/unused \
    DIRECT_URL=postgresql://build:build@127.0.0.1:1/unused \
    JWT_SECRET=build-time-placeholder-not-a-production-secret \
    OPENAI_API_KEY=build-not-a-real-openai-key

# The ARG defaults above are LOCALHOST. A build that forgets --build-arg takes
# them silently and produces an image whose every OAuth redirect and
# password-reset link points at http://localhost:3000, with the signup CAPTCHA
# and error reporting off — and it still boots, serves and passes its health
# check, so nothing downstream catches it. That happened once; this is why it
# cannot happen twice. Run BEFORE the build, so the failure costs seconds.
RUN npx tsx scripts/verify-public-build-inputs.ts --inputs

# The Cloud image is built from public + overlay, and next build type-checks
# that whole tree in one worker. Since the console rebuild (#786) it outgrows
# Node's default ~2 GB heap and the worker dies before reporting anything. Set
# on this RUN only, so NODE_OPTIONS never reaches the image's environment
# (release-web.yml refuses an image that carries it).
RUN NODE_OPTIONS=--max-old-space-size=6144 npm run build

# And again against what was actually emitted, because the check above proves
# only what the build was TOLD. This proves the value reached the artifact.
RUN npx tsx scripts/verify-public-build-inputs.ts --artifact

# The function runner and supervisor, self-contained (see the final stage).
RUN node scripts/build-function-runner.mjs --out /src/dist-fn

# The import sandbox task, self-contained, held to the sandbox's boundary
# (scripts/build-import-worker.mjs fails the build rather than bundle
# Backenly's own clients into it).
RUN node scripts/build-import-worker.mjs --out /src/dist-import

# ── Runtime ─────────────────────────────────────────────────────────────────
FROM node:20-slim AS runtime

# pg_dump and psql for project database backups and restores
# (lib/services/workspace-backup.ts), which the web process runs every day.
# The image carried neither: every scheduled backup failed with
# "spawn pg_dump ENOENT" in staging and production alike. The server is
# PostgreSQL 16, and pg_dump refuses a server newer than itself, so Debian's own
# client (15 on bookworm) cannot back it up either. The client comes from the
# PostgreSQL project's apt repository; its signing key is accepted only if the
# fingerprint matches, and the build asserts the installed version below.
ARG PG_CLIENT_MAJOR=16
ARG PGDG_KEY_FINGERPRINT=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates curl gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
 && test "$(gpg --show-keys --with-colons /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc | awk -F: '/^fpr/ {print $10; exit}')" = "$PGDG_KEY_FINGERPRINT" \
 && . /etc/os-release \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends "postgresql-client-${PG_CLIENT_MAJOR}" \
 && apt-get purge -y curl gnupg \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*
RUN pg_dump --version | grep -E "^pg_dump \(PostgreSQL\) ${PG_CLIENT_MAJOR}\." \
 && psql --version | grep -E "^psql \(PostgreSQL\) ${PG_CLIENT_MAJOR}\."

WORKDIR /app

# The standalone tree already contains its traced node_modules, the Prisma
# engine, and — for a Cloud build — lib/cloud and overlay-allowlist.json.
# postbuild has already copied .next/static and public/ into it.
COPY --from=build /src/.next/standalone ./

# esbuild, and the platform binary it drives. Deploying a route-module function
# validates it by compiling its TypeScript here (validateRouteModule in
# lib/services/ai-functions/route-module-runner.ts), through a require that
# output tracing cannot see: esbuild is a native binary and is loaded that way
# on purpose, so the standalone tree never contained it. Every deploy_code on
# the AWS images failed with "Cannot find module 'esbuild'" (measured on
# staging 2026-09-26; the production v7 image lacked it as well).
COPY --from=build /src/node_modules/esbuild ./node_modules/esbuild
COPY --from=build /src/node_modules/@esbuild ./node_modules/@esbuild

# bcrypt, the native password hashing (lib/auth/password.ts), is in the
# standalone tree: output tracing follows its loader to the prebuilt binary for
# this platform. Asserted, not assumed: the build fails unless this image can
# hash and verify.
RUN node -e "const b=require('bcrypt');const h=b.hashSync('x',4);if(!b.compareSync('x',h)||b.compareSync('y',h))process.exit(1);console.log('bcrypt hashes in this image')"

# Asserted, not assumed: the build fails unless this image can compile
# TypeScript the way the function runner does.
RUN node -e "const e=require('esbuild');const o=e.transformSync('export const n: number = 1',{loader:'ts',format:'cjs'});if(!o.code.includes('exports'))process.exit(1);console.log('esbuild '+e.version+' compiles TypeScript in this image')"

# libpg-query, the PostgreSQL 16 parser every run_query, SQL-tab and CLI
# console statement is checked with before it runs (lib/mcp/read-query-ast.ts),
# and @pgsql/types, which it requires. Its loader reads libpg-query.wasm from
# beside its own file at run time, a path output tracing cannot follow, so the
# package is copied in whole even though next.config.js also names it. Without
# it the check fails closed: no read query runs at all.
COPY --from=build /src/node_modules/libpg-query ./node_modules/libpg-query
COPY --from=build /src/node_modules/@pgsql/types ./node_modules/@pgsql/types

# Asserted, not assumed: the build fails unless this image loads the
# WebAssembly and parses SQL with the PostgreSQL 16 grammar the server runs.
RUN node -e "const q=require('libpg-query');q.parse('SELECT 1').then(function(r){if(!r||!r.stmts||r.stmts.length!==1||Math.floor(r.version/10000)!==16)process.exit(1);console.log('libpg-query '+require('libpg-query/package.json').version+' parses PostgreSQL 16 SQL in this image')}).catch(function(e){console.error(e);process.exit(1)})"

# ── Containment at the boundary that can actually assert it ─────────────────
#
# next.config.js bounds ROUTE traces, and that works. It cannot bound
# server/instrumentation.js.nft.json, which is not a route: reading the build's
# own manifests, every file below is referenced by that one trace and by no
# route trace. instrumentation.ts imports most of the repository, so its trace
# carries 2,435 entries.
#
# These four directories cannot be a production runtime dependency, and it was
# checked rather than assumed: nothing under lib/, app/, server/ or
# instrumentation.ts imports, requires or exec()s anything in scripts/ — every
# mention is a comment or documentation string, and the deploy scripts run on
# the host from a git checkout, never from here.
#
# Deliberately untouched: node_modules/, lib/, app/, public/, .next/,
# prisma/ and node_modules/.prisma — real runtime assets live in all of them.
#
# Asserted, not hoped for: the build fails if anything survives.
RUN rm -rf ./tests ./docs ./scripts ./__tests__ \
 && rm -f ./docker-compose*.yml \
 && rm -rf ./docker \
 && REMAIN="$( { find . -path ./node_modules -prune -o \
        \( -path './tests/*' -o -path './docs/*' -o -path './scripts/*' \
           -o -path './__tests__/*' -o -name 'docker-compose*.yml' \) -print; } | wc -l )" \
 && echo "excluded-tree files remaining: $REMAIN" \
 && test "$REMAIN" -eq 0

# Every directory the app writes under /app at run time, owned by the runtime
# user. /app itself is root:node 0750 (below), so the app can create nothing
# else in it, and the uids function code runs as cannot reach any of these.
#   workspace, backups  the EFS mount points (WORKSPACE_DIR, BACKUP_DIR),
#                       created so the image is correct with nothing mounted
#   .next/cache         Next's image optimizer and data cache
#   logs                lib/logger's files (LOG_FILE_PATH, default ./logs); it
#                       creates the directory when imported and throws where
#                       it cannot, so every route importing it fails to load
#   storage             local file storage (STORAGE_DIR, default ./storage)
#   recovery            deployment recovery bundles (RECOVERY_DIR, default ./recovery)
#   tmp                 the preflight route's scratch space (./tmp/preflight)
# .next/server stays root's: it is the server's own code, and a page Next
# renders on demand and cannot write back is kept in memory instead.
RUN mkdir -p /app/workspace /app/backups /app/.next/cache /app/logs /app/storage /app/recovery /app/tmp \
 && chown -R node:node /app/workspace /app/backups /app/.next/cache /app/logs /app/storage /app/recovery /app/tmp

# HOSTNAME=0.0.0.0 is REQUIRED, not cosmetic. Next's standalone server binds to
# process.env.HOSTNAME, and Docker sets that to the container's own hostname —
# so the server comes up, logs "Ready", listens on a name nothing else can
# reach, and every request times out. It looks like a hung app rather than a
# binding mistake.
# Trust the Amazon RDS root CAs for every Node TLS connection.
#
# node-postgres treats `sslmode=require` as full verification (pg 8.13+), and
# the RDS certificate chain is not in Node's default roots. So every `pg.Pool`
# in the app - the workspace pool behind every autonomy catalog probe among
# them - failed with "self-signed certificate in certificate chain" against
# RDS, while Prisma, which ships its own trust store, connected fine. Measured
# on AWS staging 2026-09-22: fourteen invariants reported as errors, so the
# reconciler saw no gaps and healed nothing, and every health check was green.
#
# NODE_EXTRA_CA_CERTS ADDS these roots; public CAs stay trusted and chain
# verification stays on. They are the roots of every Backenly Cloud region:
# the console and MCP connect to each regional project's database, and a
# regional task to its own region's, all verify-full. RDS roots are per region,
# so one region's bundle does not verify another region's database. Each is a
# pinned, committed copy (tests/unit/rds-ca-bundle-is-pinned.spec.ts and
# regional-bootstrap.spec.ts); ap-south-1's is the set tools/migration-lineage
# uses. Inert against any server not signed by RDS, so it is safe in every
# image; an operator on another RDS region overrides the variable with that
# region's bundle.
COPY docker/certs/rds-ca-ap-south-1.pem docker/certs/rds-ca-us-east-1.pem docker/certs/rds-ca-us-west-2.pem docker/certs/rds-ca-eu-central-1.pem docker/certs/rds-ca-ap-southeast-1.pem /app/certs/
RUN cat /app/certs/rds-ca-ap-south-1.pem /app/certs/rds-ca-us-east-1.pem /app/certs/rds-ca-us-west-2.pem /app/certs/rds-ca-eu-central-1.pem /app/certs/rds-ca-ap-southeast-1.pem > /app/certs/rds-ca-cloud-regions.pem

# KEEP_ALIVE_TIMEOUT must stay ABOVE the load balancer's idle timeout. Next's
# standalone server applies it to its HTTP server's keepAliveTimeout; unset,
# Node 20 keeps 5000 ms and closes an idle keep-alive connection about one
# second later. A load balancer keeps its idle connections to the target open
# far longer (an AWS ALB: 60 s by default) and ignores the "Keep-Alive:
# timeout=5" the server advertises, so it reuses a connection at the moment
# Node closes it, and that request fails as a 502 with no response from the
# target. It looks like a rare, random gateway error on any route, mostly on
# the health check because that is the steadiest traffic. 65 s clears the
# ALB's 60 s default (tests/unit/web-image-keep-alive.spec.ts); behind a proxy
# whose idle timeout is longer, set the variable above that one.
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    KEEP_ALIVE_TIMEOUT=65000 \
    WORKSPACE_DIR=/app/workspace \
    BACKUP_DIR=/app/backups \
    NODE_EXTRA_CA_CERTS=/app/certs/rds-ca-cloud-regions.pem

EXPOSE 3000

# ── Function isolation ──────────────────────────────────────────────────────
#
# Customer function code must never run in a process holding a platform
# secret, and this process holds all of them. Each run is a fresh process
# under a uid of its own, started by a root supervisor
# (lib/services/ai-functions/isolation/). So the image starts as ROOT, with no
# USER line: docker/function-isolation/entrypoint.sh starts the supervisor with
# an empty environment, then runs CMD as `node` under no_new_privs and umask
# 077. A task or compose file must not set a user; started as anyone else,
# functions refuse to run and say why.
#
#   tini            PID 1, reaping what a killed run leaves behind
#   /opt/backenly-fn  runner, supervisor and sandbox packages, outside /app
#   /app 0750 root:node  pool uids cannot traverse the app tree, and so cannot
#                   reach the EFS volumes mounted in it: an EFS access point
#                   with a POSIX user answers every client uid as that user,
#                   so the mount's own modes protect nothing
#   no setuid bits  nothing a run executes can raise its privileges
#
# Asserted, not assumed: the build fails unless a pool uid can run a module
# through the runner and cannot read /app.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/*
# The import sandbox task (lib/import/worker/entry.ts). This container never
# runs it: the web registers a task definition from this image that runs it as
# node, with no role and no secret (lib/import/sandbox.ts). It reads nothing
# under /app.
COPY --from=build /src/dist-import/ /opt/backenly-import/
RUN chown -R root:root /opt/backenly-import \
 && chmod -R u=rwX,go=rX /opt/backenly-import \
 && test -s /opt/backenly-import/import-worker.cjs
COPY --from=build /src/dist-fn/ /opt/backenly-fn/
COPY docker/function-isolation/entrypoint.sh /opt/backenly-fn/entrypoint.sh
RUN cp /app/certs/rds-ca-cloud-regions.pem /opt/backenly-fn/rds-ca-cloud-regions.pem \
 && chown -R root:root /opt/backenly-fn \
 && chmod -R u=rwX,go=rX /opt/backenly-fn \
 && chmod 0755 /opt/backenly-fn/entrypoint.sh \
 && chown root:node /app \
 && chmod 0750 /app \
 && chmod 0700 /home/node \
 && find / -xdev -type f -perm /6000 -exec chmod ug-s {} +
RUN setpriv --version && prlimit --version && choom --version && tini --version \
 && test "$(stat -c '%U:%G %a' /app)" = "root:node 750" \
 && test -z "$(find / -xdev -type f -perm /6000 -print -quit)" \
 && printf '%s\n' '{"v":1,"kind":"selftest"}' \
    | setpriv --reuid=20000 --regid=20000 --clear-groups --no-new-privs -- node /opt/backenly-fn/function-runner.cjs \
    | grep -q '"ok":true' \
 && printf '%s\n' '{"v":1,"kind":"probe","mustNotRead":["/app","/app/workspace","/app/backups"]}' \
    | setpriv --reuid=20000 --regid=20000 --clear-groups --no-new-privs -- node /opt/backenly-fn/function-runner.cjs \
    | grep -q '"/app":"EACCES","/app/workspace":"EACCES","/app/backups":"EACCES"' \
 && node -e "for (const p of ['pdfkit','csv-parse/sync','date-fns','qrcode','nodemailer','archiver']) require(require.resolve(p, { paths: ['/opt/backenly-fn'] })); console.log('function isolation verified in this image')"

# Children read the RDS roots from outside /app. Three runs at once, each held
# under the supervisor's heap and resident limits; more wait up to 10 s, then
# get a 503. Set BACKENLY_FN_MAX_CONCURRENCY, _MAX_QUEUE and _QUEUE_WAIT_MS on
# the task to size it (.env.example, "Where function code runs").
ENV BACKENLY_FN_CA_CERTS=/opt/backenly-fn/rds-ca-cloud-regions.pem \
    BACKENLY_FN_MAX_CONCURRENCY=3

ENTRYPOINT ["/usr/bin/tini", "--", "/opt/backenly-fn/entrypoint.sh"]

# server.js calls process.chdir(__dirname) on startup, which is why .env has to
# live beside it on the Hetzner host. In a container there is no .env at all:
# configuration arrives as real environment variables.
#
# HOSTNAME is set HERE, at exec, as well as in ENV above, because the ENV value
# does not survive every platform. ECS Fargate replaces it with the task's own
# hostname: measured on AWS staging 2026-09-25, Next logged
# "Local: http://ip-10-20-10-179.ap-south-1.compute.internal:3000", so nothing
# listened on loopback. The ALB still worked (it targets that address), which
# is why it looked healthy, while everything in the task that calls
# 127.0.0.1:3000 failed. The contract sweep reported "ingress_unreachable" every
# minute and never verified a single project. `exec` hands node the process,
# which is tini's child, so SIGTERM from tini reaches it directly.
CMD ["sh", "-c", "HOSTNAME=0.0.0.0 exec node server.js"]
