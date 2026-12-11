/** @type {import('next').NextConfig} */
const { withSentryConfig } = require('@sentry/nextjs')

const isDevelopment = process.env.NODE_ENV !== 'production'
// challenges.cloudflare.com is REQUIRED for the Turnstile signup gate: the
// widget loads api.js (script-src) and renders inside an iframe (frame-src).
// Omitting either silently kills email signup rather than failing loudly —
// the script is blocked, no widget renders, so the client never gets a token
// and refuses to submit, while the server still demands one.
//
// accounts.google.com/gsi/ is Google One Tap (components/auth/GoogleOneTap.tsx):
// its script (script-src), its stylesheet (style-src), the prompt's frame in
// browsers without FedCM (frame-src) and its calls home (connect-src). These
// are the four entries Google documents for a site with a CSP.
const enforcedScriptSrc = [
  "script-src 'self' 'unsafe-inline'",
  isDevelopment ? "'unsafe-eval'" : '',
  'https://cdn.jsdelivr.net https://js.sentry-cdn.com https://cdn.paddle.com https://sandbox-cdn.paddle.com https://public.profitwell.com https://app.supademo.com https://challenges.cloudflare.com https://accounts.google.com/gsi/client',
]
  .filter(Boolean)
  .join(' ')

// Mixpanel's ingestion host, for the Cloud overlay's analytics (connect-src
// only: the SDK is bundled, and session replay, whose recorder would load from
// Mixpanel's CDN, is off). NEXT_PUBLIC_MIXPANEL_API_HOST names the project's
// data-residency host and is read by the initializer too, so the two cannot
// disagree; unset, it is the SDK's own default. Only an https origin is
// accepted, so a malformed value cannot widen the policy.
const MIXPANEL_DEFAULT_HOST = 'https://api-js.mixpanel.com'
const mixpanelApiOrigin = (() => {
  try {
    const url = new URL(process.env.NEXT_PUBLIC_MIXPANEL_API_HOST || MIXPANEL_DEFAULT_HOST)
    return url.protocol === 'https:' ? url.origin : MIXPANEL_DEFAULT_HOST
  } catch {
    return MIXPANEL_DEFAULT_HOST
  }
})()

const nextConfig = {
  reactStrictMode: true,
  allowedDevOrigins: [
    '192.168.*',
    '10.*',
    '*.local',
    'localhost',
    '127.0.0.1',
    '*.trycloudflare.com',
    '*.loca.lt',
    '*.ngrok-free.app',
    '*.ngrok.io',
    '*.pinggy.link',
  ],

  // ── IA restructure route migration (IA restructure §14) ────────
  // Every section that moved to the single project workspace keeps a permanent
  // redirect so bookmarks, router.push call sites, and OAuth redirect URIs still
  // land. The `?hub=<section>` overlay deep links map to their new pages too, so
  // the Control Hub can be fully retired without dead links.
  async redirects() {
    const P = '/app/projects/:id'
    return [
      // Path renames / merges → first-class pages
      { source: `${P}/api-builder`, destination: `${P}/apis`, permanent: true },
      { source: `${P}/users`, destination: `${P}/auth`, permanent: true },
      { source: `${P}/memory`, destination: `${P}/autonomy`, permanent: true },
      { source: `${P}/auto-fixes`, destination: `${P}/review-queue`, permanent: true },
      // History page deleted 2026-07-18 — the Overview's agent journal is the
      // activity surface; the full ledger stays recorded server-side.
      { source: `${P}/intent-log`, destination: P, permanent: true },
      { source: `${P}/history`, destination: P, permanent: true },
      { source: `${P}/iam`, destination: `${P}/settings`, permanent: true },
      // Standalone mock Service Keys page deleted 2026-07-17 — IAM = access,
      // and the live access surface is the org Members page.
      { source: '/app/iam', destination: '/app/members', permanent: true },

      // Second in-app pricing page deleted 2026-08-07. Nothing ever linked to
      // it — it was not in the nav, the sitemap, or either guard list in
      // app/app/layout.tsx, so it rendered chrome-less and bounced anyone with
      // zero projects back to /app. It still cost real maintenance: three
      // separate pricing commits had to edit it in parallel with the billing
      // panel, and it drifted anyway (dead sales@ CTA, a "dedicated isolation"
      // claim nothing in the codebase provides, the superseded #080A0F
      // palette). The live plan chooser is the one in /app/billing.
      { source: '/app/pricing', destination: '/app/billing', permanent: true },
      // The payment emails linked here, a path no page has ever served, so
      // "Manage subscription" opened a 404 after sign-in. Emails already sent
      // still carry it; the templates now link /app/billing directly.
      { source: '/settings/billing', destination: '/app/billing', permanent: true },
      { source: `${P}/mcp`, destination: `${P}/connect`, permanent: true },
      { source: `${P}/inspector/connected-apps`, destination: `${P}/connect`, permanent: true },
      { source: `${P}/inspector/deployment-status`, destination: `${P}/deploy`, permanent: true },

      // Control Hub `?hub=<section>` overlay deep links → real pages (transitional)
      { source: P, has: [{ type: 'query', key: 'hub', value: 'autonomy' }], destination: `${P}/autonomy`, permanent: false },
      { source: P, has: [{ type: 'query', key: 'hub', value: 'integrations' }], destination: `${P}/integrations`, permanent: false },
      { source: P, has: [{ type: 'query', key: 'hub', value: 'connect-frontend' }], destination: `${P}/connect`, permanent: false },
      { source: P, has: [{ type: 'query', key: 'hub', value: 'mcp' }], destination: `${P}/connect`, permanent: false },
      { source: P, has: [{ type: 'query', key: 'hub', value: 'client-keys' }], destination: `${P}/settings?tab=keys`, permanent: false },

      // /mcp and /quickstart were two pages answering "how do I connect my
      // agent". /mcp was merged into /quickstart, then /quickstart itself was
      // removed — the connect flow lives in the product, not on a marketing
      // page. /quickstart is indexed and still printed in older copies of the
      // published @backenly/mcp-server and @backenly/sdk packages, so it keeps
      // resolving, permanently, to the docs page that answers the same
      // question. /mcp is a page again (app/mcp): what the MCP server is,
      // which links to that guide.
      { source: '/quickstart', destination: '/docs/connect', permanent: true },

      // Audience repositioning 2026-07-18: marketing slugs renamed away from
      // "vibe coders" / "non-technical founders" to agent-era audience names.
      // Old URLs are indexed — keep permanent redirects.
      // Repointed 2026-10-15, when the use-case pages were removed (see the
      // block at the end of this list): each goes to its final page directly.
      { source: '/use-cases/vibe-coders', destination: '/docs/connect', permanent: true },
      { source: '/use-cases/non-technical-founders', destination: '/', permanent: true },
      // Repointed 2026-08-29: this used to land on
      // /resources/full-stack-development-with-ai-coding-agents, which is now
      // itself redirected. Chaining two 301s costs a round trip and dilutes the
      // signal, so it goes straight to the final destination.
      { source: '/resources/how-vibe-coders-can-build-full-stack-apps-faster', destination: '/docs/connect', permanent: true },

      // ── Resources rebuilt as documentation 2026-08-29 ──────────────────────
      //
      // /resources is where /docs, /mcp and /quickstart already redirect and
      // what the footer calls "Documentation", but it was shaped as an SEO blog
      // and had no connect guide at all — three redirects landing on nothing.
      // It is now seven task- and mechanism-shaped guides.
      //
      // Two of the retired articles duplicated sections that already exist
      // (/features/ai-backend-generation, /comparisons/*) and two were written
      // for the "non-technical founder" audience the rest of the site moved
      // away from in the 2026-07-18 repositioning above. Every old slug is
      // indexed, so each one points at its nearest real replacement.
      { source: '/resources/what-is-ai-backend-generation', destination: '/features/ai-backend-generation', permanent: true },
      { source: '/resources/how-to-build-a-backend-without-coding', destination: '/docs/database', permanent: true },
      { source: '/resources/best-backend-tools-for-non-technical-founders', destination: '/comparisons', permanent: true },
      { source: '/resources/full-stack-development-with-ai-coding-agents', destination: '/docs/connect', permanent: true },
      { source: '/resources/backend-development-for-ai-app-builders', destination: '/', permanent: true },

      // ── /resources became /docs 2026-10-11 ─────────────────────────────────
      //
      // Customers read the seven guides above as architecture essays and still
      // could not say what Storage or Functions were for. The docs are now one
      // page per console section, at /docs, the path Supabase, Neon and Clerk
      // use for theirs. Each guide points at the section page that answers its
      // question; self-hosting has no console section and was already covered
      // by the repository README, so it goes there. The catch-all keeps any
      // other /resources link from landing on a 404.
      //
      // The docs have no index page since 2026-10-15 (founders: Docs in the
      // navbar opens straight onto a section, the way the article view reads).
      // /docs goes to the first section in sidebar order, Database, and is a
      // temporary redirect so the first section can change without browsers
      // caching the old one. The /resources rules point at the same page
      // directly, so none of them chains through /docs.
      { source: '/docs', destination: '/docs/connect', permanent: false },
      { source: '/resources', destination: '/docs/database', permanent: true },
      { source: '/resources/connect-your-coding-agent', destination: '/docs/connect', permanent: true },
      { source: '/resources/your-first-backend', destination: '/docs/database', permanent: true },
      { source: '/resources/the-data-api', destination: '/docs/database', permanent: true },
      { source: '/resources/access-control-and-rls', destination: '/docs/database', permanent: true },
      { source: '/resources/how-backenly-works', destination: '/docs/database', permanent: true },
      { source: '/resources/after-you-launch', destination: '/docs/autonomy', permanent: true },
      { source: '/resources/self-hosting', destination: 'https://github.com/backenly/backenly#self-hosted', permanent: true },
      { source: '/resources/:path*', destination: '/docs/database', permanent: true },

      // ── Use cases removed 2026-10-15 ───────────────────────────────────────
      //
      // The founders dropped the use-case section and its navbar entry. Each
      // page goes to its nearest real successor: the agent workflow to the
      // Connect docs, the Supabase move to the Supabase comparison, the rest
      // to the home page. The three slugs retired 2026-08-29 (startup-mvps,
      // side-projects, ai-app-builders) stay permanent; the pages removed now
      // are temporary while the site is still being reshaped, so a browser
      // does not cache a decision that may change.
      { source: '/use-cases/ai-app-builders', destination: '/', permanent: true },
      { source: '/use-cases/startup-mvps', destination: '/', permanent: true },
      { source: '/use-cases/side-projects', destination: '/', permanent: true },
      { source: '/use-cases/ai-assisted-developers', destination: '/docs/connect', permanent: false },
      { source: '/use-cases/migrate-from-supabase', destination: '/comparisons/backenly-vs-supabase', permanent: false },
      { source: '/use-cases', destination: '/', permanent: false },
      { source: '/use-cases/:path*', destination: '/', permanent: false },
    ]
  },

  async rewrites() {
    const rules = [
      // The published CLI and older copies of the MCP setup prompt point
      // agents at /docs/llms.txt; the file is served from /llms.txt. Serve
      // it directly (no redirect) so naive fetchers get a 200.
      { source: '/docs/llms.txt', destination: '/llms.txt' },
      // OAuth discovery must live at the RFC-mandated well-known paths, but the
      // App Router will not route a literal `.well-known` directory. Rewrites
      // (not redirects) so a client reading the metadata gets a 200 at the URL
      // it derived, which is what the spec requires.
      //
      // Both the bare and the path-suffixed forms are served: RFC 9728 tells a
      // client to insert the resource path, so a resource of
      // `https://backenly.com/api/mcp` yields
      // `/.well-known/oauth-protected-resource/api/mcp`, while some hosts try
      // the bare path first. Answering only one strands the other.
      {
        source: '/.well-known/oauth-protected-resource',
        destination: '/api/mcp/oauth/protected-resource',
      },
      {
        source: '/.well-known/oauth-protected-resource/api/mcp',
        destination: '/api/mcp/oauth/protected-resource',
      },
      {
        source: '/.well-known/oauth-authorization-server',
        destination: '/api/mcp/oauth/authorization-server',
      },
      {
        source: '/.well-known/oauth-authorization-server/api/mcp',
        destination: '/api/mcp/oauth/authorization-server',
      },
    ]
    // Only when RUNTIME_API_URL is set, and only as a FALLBACK rewrite, which
    // runs when no route matches. Under /api/v1/{projectId}/ the [...unmatched]
    // catch-all matches everything, so that route is what forwards the
    // runtime's paths (lib/runtime/forward-to-runtime.ts); this covers
    // /api/v1/* paths outside a project.
    //
    // It was a plain array entry, which Next runs as an afterFiles rewrite:
    // BEFORE dynamic routes. Every route under [projectId] is dynamic, so with
    // RUNTIME_API_URL set when the config was read (`next dev`, or a build that
    // had it) the rewrite took healthz, storage, functions, stats and the rest
    // away from Next and sent them to the runtime, whose proxy back to Next
    // (server/routes/next-proxy.ts) found nothing: 502 on every one, which the
    // contract sweep then filed against every project as a broken surface.
    if (process.env.RUNTIME_API_URL) {
      return {
        beforeFiles: [],
        afterFiles: rules,
        fallback: [{
          source: '/api/v1/:path*',
          destination: `${process.env.RUNTIME_API_URL}/api/v1/:path*`,
        }],
      }
    }
    return rules
  },
  output: 'standalone',
  // Lets a deploy build into a staging directory instead of overwriting the
  // one the live process is serving from. `npm run build` rewrites .next in
  // place over minutes, and the running server resolves route chunks lazily —
  // so every request landing mid-build could hit a module that had just been
  // swapped out, returning 500 until the restart (observed 2026-07-20: real
  // 500s on /healthz and /storage/files during the build window, and the
  // reason backenly-nextjs has accumulated 300+ crash-restarts). scripts/
  // deploy.sh sets this, builds off to the side, then renames into place.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  // No `eslint` key: Next 16 removed `next lint`, so the build no longer runs
  // ESLint at all and rejects the option as unrecognised. Linting is its own
  // step now, `npm run lint` -> eslint, enforced by the `static` CI job. That
  // job is what actually keeps main green; ignoreDuringBuilds meant the build
  // never enforced it anyway.
  // instrumentation.ts is loaded unconditionally since Next 15, so the
  // experimental.instrumentationHook flag that used to enable it is gone. It
  // was not a no-op to leave in place: Next 16 rejects unrecognised keys under
  // `experimental`.
  experimental: {
    // With middleware present Next buffers every request body up to this size
    // and silently truncates the rest, so its 10 MB default turned the 100 MB
    // upload ceiling into 10 MB and answered bigger uploads with 500. It equals
    // MAX_UPLOAD_REQUEST_BYTES in lib/storage/body-limits.ts (a unit test holds
    // them equal); the middleware refuses any other route's body over 10 MB,
    // so only the upload routes can use the larger buffer.
    proxyClientMaxBodySize: 101 * 1024 * 1024,
  },
  // libpg-query is the PostgreSQL parser every read-only SQL statement is
  // checked with before it runs (lib/mcp/read-query-ast.ts). Its loader reads
  // libpg-query.wasm from beside its own file (__dirname), so it is required
  // from node_modules at run time rather than bundled into a chunk that has no
  // .wasm beside it. Without the file the check fails closed and every
  // run_query and SQL-tab query is refused.
  serverExternalPackages: ['libpg-query'],
  outputFileTracingIncludes: {
    // libpg-query.wasm is read through a path built at run time, which output
    // tracing cannot follow, so the package is named whole, with @pgsql/types,
    // which it requires. docker/web.Dockerfile also copies both in and asserts
    // that the image can parse.
    '/api/**/*': ['./node_modules/.prisma/**/*', './node_modules/libpg-query/**/*', './node_modules/@pgsql/types/**/*'],
    // Cloud composition, named explicitly because it is read at RUNTIME by
    // lib/edition/cloud-extension.ts and cannot be traced:
    //
    //   overlay-allowlist.json   findRepoRoot() walks up looking for this
    //   lib/cloud/manifest.json  the manifest itself
    //   lib/cloud/**             the extension module the manifest names,
    //                            whose path is only known from that JSON
    //
    // These reached .next/standalone before only as a side effect of the
    // whole-project tracing this change removes. Without naming them, an
    // explicit BACKENLY_EDITION=cloud container would find no composition and
    // refuse to start — correctly, but for the wrong reason.
    //
    // In a single-tenant build lib/cloud does not exist and the glob matches
    // nothing, which is the intended outcome rather than an error.
    '/**/*': ['./overlay-allowlist.json', './lib/cloud/**/*'],
  },
  // CONTAINMENT, not a root-cause fix.
  //
  // The tracer pulls far more of this repository into .next/standalone than the
  // server can execute — 315 MB and 18,105 files, including 78 files under
  // __tests__, 142 under tests/ and the docs tree. The mechanism was bisected
  // across several controlled builds and never identified; a plausible
  // contributor is that some filesystem calls take computed paths the tracer
  // cannot resolve, so it falls back to including everything nearby.
  //
  // Rather than keep hunting, the directories below are named as things that
  // CANNOT legitimately be a production runtime dependency. Each was checked
  // rather than assumed: nothing under lib/, app/, server/ or instrumentation.ts
  // imports, requires, or exec()s anything in scripts/ — every mention of it is
  // a comment or documentation string. The deployment scripts run on the host
  // from the git checkout, never from .next/standalone, so excluding them from
  // the TRACE does not affect deploy.sh or backup.sh.
  //
  // Deliberately NOT excluded, because real runtime assets live there:
  // prisma/, public/, lib/, app/, packages/, node_modules/.prisma.
  // MEASURED SCOPE, not a guess. Route traces obey this: it takes 78 files
  // under __tests__ out of the standalone output.
  //
  // It does NOT remove tests/, docs/, scripts/ or the compose files, and that
  // is not a pattern bug. Reading the .nft.json manifests the build itself
  // produced, every one of those survivors is referenced by exactly one
  // manifest — server/instrumentation.js.nft.json — and by no route manifest at
  // all. instrumentation.js is not a route, so a route-keyed exclusion cannot
  // reach it. That single trace carries 2,435 entries, including 772 under
  // lib/ and 468 under app/: instrumentation.ts is the tracer's doorway into
  // most of the repository, which is the real shape of the over-tracing.
  //
  // The rest of the containment therefore lives at the CONTAINER boundary,
  // where it can be asserted rather than hoped for — see docker/web.Dockerfile.
  outputFileTracingExcludes: {
    '/*': [
      './__tests__/**/*',
      './tests/**/*',
      './docs/**/*',
      './scripts/**/*',
      './docker-compose*.yml',
      './docker/docker-compose*.yml',
      './.github/**/*',
      './coverage/**/*',
    ],
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'i.pravatar.cc',
        port: '',
        pathname: '/**',
      },
    ],
  },
  async headers() {
    return [
      {
        // SDK must be publicly embeddable from any AI app-builder host.
        source: '/backenly-sdk.js',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET, OPTIONS' },
          { key: 'Access-Control-Allow-Headers', value: 'Content-Type' },
          { key: 'Cache-Control', value: 'public, max-age=3600, stale-while-revalidate=86400' },
          // <script src> without crossorigin is a no-cors request, which the
          // site-wide same-site policy below refused on every other site.
          { key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' },
        ],
      },
      {
        source: '/backenly-sdk.esm.js',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET, OPTIONS' },
          { key: 'Access-Control-Allow-Headers', value: 'Content-Type' },
          { key: 'Cache-Control', value: 'public, max-age=3600, stale-while-revalidate=86400' },
          { key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' },
        ],
      },
      {
        // The supabase-js shim, imported from another site as a module
        // (`import { createClient } from 'https://backenly.com/backenly-supabase.esm.js'`).
        // A module script is a CORS request, so it needs the same headers.
        source: '/backenly-supabase.esm.js',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET, OPTIONS' },
          { key: 'Access-Control-Allow-Headers', value: 'Content-Type' },
          { key: 'Cache-Control', value: 'public, max-age=3600, stale-while-revalidate=86400' },
          { key: 'Cross-Origin-Resource-Policy', value: 'cross-origin' },
        ],
      },
      {
        // The hero film and its poster (components/landing/HeroFilm). Every
        // file here carries its version in its name, so a re-render ships
        // under a new name and these can be cached for good. Never replace a
        // file under public/media in place: browsers that already hold it
        // would keep the old one for a year.
        source: '/media/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
        ],
      },
      // /api/v1/* CORS is decided dynamically in middleware.ts so we can
      // (a) per-project allowedOrigins and (b) avoid wildcard+credentials
      // mismatch. We intentionally do NOT set Access-Control-Allow-Origin
      // here — the static wildcard was wrong.
      {
        // Landing page must always revalidate — Next.js was setting
        // s-maxage=31536000 by default which let browsers serve year-old HTML.
        source: '/',
        headers: [
          { key: 'Cache-Control', value: 'no-cache, must-revalidate' },
        ],
      },
      {
        source: '/:path*',
        headers: [
          { key: 'X-DNS-Prefetch-Control', value: 'on' },
          ...(!isDevelopment
            ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' }]
            : []),
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // X-XSS-Protection removed — the legacy header is deprecated and
          // known to *introduce* XSS in some old browsers; modern browsers
          // ignore it.
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              // Inline scripts are still required by Next.js hydration. Next
              // dev also needs eval for source maps/HMR; production keeps
              // eval disabled.
              // Migration to nonces tracked separately — the next step is
              // generating a per-request nonce in middleware and switching
              // to `'strict-dynamic'`.
              enforcedScriptSrc,
              "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.paddle.com https://sandbox-cdn.paddle.com https://accounts.google.com/gsi/style",
              "font-src 'self' https://fonts.gstatic.com",
              "img-src 'self' data: https: blob:",
              // Tighten connect-src — we explicitly allow Sentry, Paddle, and
              // the project's own backend. Wildcard `https:` / `wss:` removed.
              `connect-src 'self' ${isDevelopment ? 'ws: wss:' : ''} https://api.backenly.com https://*.backenly.com https://*.ingest.sentry.io https://*.sentry.io https://api.paddle.com https://sandbox-api.paddle.com https://buy.paddle.com https://sandbox-buy.paddle.com https://api.openai.com https://*.amplitude.com ${mixpanelApiOrigin} wss://*.backenly.com https://challenges.cloudflare.com https://accounts.google.com/gsi/`,
              "frame-src 'self' https://buy.paddle.com https://sandbox-buy.paddle.com https://app.supademo.com https://challenges.cloudflare.com https://accounts.google.com/gsi/",
              "frame-ancestors 'self'",
              "base-uri 'self'",
              "form-action 'self'",
              "object-src 'none'",
              !isDevelopment ? "upgrade-insecure-requests" : null,
            ].filter(Boolean).join('; '),
          },
          // No Content-Security-Policy-Report-Only header. One was sent here, a
          // nonce-less 'strict-dynamic' policy that every Next page breaks,
          // with no report-to or report-uri: browsers had nowhere to send the
          // reports, so all it did was log a "[Report Only] Refused to …"
          // error to the console for every script, inline script and style
          // attribute on every page (production QA re-test 2026-11-16, N13:
          // about 13 on the MCP consent page). A report-only policy belongs
          // with an endpoint that collects its reports, and with the
          // nonce-based policy it is meant to try out.
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), interest-cohort=()' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
        ],
      },
      {
        // Same-site for everything but what other sites are meant to embed: a
        // stored file's download URL, whose route answers by who may read the
        // file (public files and signed links load anywhere), and the SDK
        // bundles above. With same-site here, Chromium refused a store's own
        // product photos in an <img> on its own domain or on localhost
        // (ERR_BLOCKED_BY_RESPONSE.NotSameSite; production QA re-test,
        // 2026-11-16, N3). Excluded here, not overridden in the route: a header
        // this file sets wins over the one a route handler sets.
        source: '/:path((?!api/storage/files/[^/]+/download$|backenly-sdk\\.js$|backenly-sdk\\.esm\\.js$|backenly-supabase\\.esm\\.js$).*)',
        headers: [{ key: 'Cross-Origin-Resource-Policy', value: 'same-site' }],
      },
      // A function's answer and the REST APIs' are data for the app that called
      // them, never a page of this site (lib/security/data-answers.ts). On
      // every such path (isDataAnswerPath there: /api/v1/[{projectId}/][db/]fn/…,
      // /api/v1/{projectId}/rpc/…, /api/v1/[{projectId}/]db…, /api/v2/…, in any case), this policy
      // replaces the site's: a document made from an answer is sandboxed with
      // nothing allowed, so it has no script, no style and no access to this
      // origin. After the site-wide rule, because the later rule's value is the
      // one sent, and here rather than in the route, because a header this file
      // sets wins over one a route handler sets (tests/unit/answers-are-data.spec.ts
      // follows both through Next's own matcher and response code).
      ...[
        '/api/v1/fn/:path+',
        '/api/v1/:projectId/fn/:path+',
        '/api/v1/:projectId/rpc/:path+',
        '/api/v1/db/:path*',
        '/api/v1/:projectId/db/:path*',
        '/api/v2/:path*',
      ].map((source) => ({
        source,
        headers: [
          { key: 'Content-Security-Policy', value: "sandbox; default-src 'none'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      })),
    ]
  },
}

// The Sentry webpack plugin only does anything useful at build time when a
// SENTRY_AUTH_TOKEN is present (source-map upload + release creation). With no
// token it uploads nothing but STILL phones home to sentry.io via the native
// @sentry/cli binary — and on hosts where the IPv6 route to sentry.io is dead
// (e.g. our Hetzner box) that call hangs for the full TCP timeout and freezes
// the entire `next build`. So only wrap with Sentry when a token is configured.
// Runtime error tracking (NEXT_PUBLIC_SENTRY_DSN + sentry.*.config.ts) is
// unaffected by this — it does not depend on the webpack plugin.
module.exports = process.env.SENTRY_AUTH_TOKEN
  ? withSentryConfig(nextConfig, {
      silent: true,
      hideSourceMaps: true,
      disableLogger: true,
    })
  : nextConfig
