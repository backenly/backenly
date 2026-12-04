import {
  Activity,
  BadgeCheck,
  BookOpen,
  Boxes,
  Building2,
  CalendarClock,
  Camera,
  Code2,
  Cpu,
  Database,
  DatabaseBackup,
  Download,
  FileJson,
  FileText,
  Filter,
  Fingerprint,
  FolderOpen,
  GitBranch,
  GitCompare,
  Github,
  Globe,
  Hand,
  HardDrive,
  KeyRound,
  Link2,
  ListChecks,
  LockKeyhole,
  LogIn,
  Mail,
  Megaphone,
  Network,
  Package,
  Plug,
  Radio,
  Receipt,
  RefreshCw,
  Rocket,
  ScrollText,
  SearchCode,
  Server,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Split,
  Table2,
  Terminal,
  Timer,
  Undo2,
  Upload,
  Users,
  Wand2,
  Webhook,
  Zap,
  type LucideIcon,
} from 'lucide-react'

/**
 * Features: the product catalog (/features) and its seven deep-dive pages.
 *
 * Kept out of the route files because a Next.js page module may only export
 * its component, metadata and route config, and the index needs the deep-dive
 * names and slugs too.
 *
 * Every line here must be true of the product today. Plan-gated capabilities
 * say which plan they need, in the line itself, so nobody reads a Pro feature
 * as a Free one. Numbers that can move (quotas, prices) live on /pricing and are
 * not restated here beyond what the pricing table itself states.
 *
 * Slugs are permanent: the sitemap and a redirect in next.config.js point at
 * them, and search engines have indexed them.
 */

/* ── The deep-dive pages ─────────────────────────────────────────────────── */

export type FeatureData = {
  slug: string
  /** Short display name, used in the trail, cards and related links. */
  name: string
  icon: LucideIcon
  metaTitle: string
  metaDescription: string
  headline: string
  subheadline: string
  what: string
  how: string
  why: string
  /** A concrete, verifiable walkthrough of the feature doing its job. */
  inPractice: string
  details: { title: string; body: string }[]
  faq: { q: string; a: string }[]
  relatedFeatures: string[]
}

const FEATURE_LIST: FeatureData[] = [
  {
    slug: 'ai-backend-generation',
    name: 'Agent-built backends',
    icon: Sparkles,
    metaTitle: 'AI backend generation with your coding agent',
    metaDescription:
      'Backenly turns a description into a running backend: PostgreSQL schema, REST APIs, auth and storage, applied with approvals and restore points, then verified.',
    headline: 'Agent-built backends',
    subheadline:
      'Your agent describes what it needs. Backenly creates the tables, APIs, auth and access rules, then checks them against the running backend.',
    what: 'Backenly turns a description of what your product needs into a running backend. Your coding agent reaches it over MCP, either through typed tools that compile straight to SQL, or by describing the change in natural language and letting Backenly plan it. Either way the result is the same kind of object: ordinary PostgreSQL tables with real relations, served as REST, protected by row-level security, with auth and storage wired in.',
    how: 'Take a description like "an e-commerce app with products, orders and customers, where each order belongs to a customer and holds several products." Backenly extracts the entities and how they relate, chooses column types, adds foreign keys and indexes, and derives access policies from any rules you stated. All of it becomes a plan of typed actions that says what each step touches. Additive work applies as one atomic change behind a restore point; anything destructive waits for a person. Every new table is served as an API the moment it exists.',
    why: 'An agent can write backend code well. What it cannot do is remember the schema after the session ends, notice that a policy is wrong, or stop itself from dropping a table on a bad turn. Building inside a governed platform keeps what an agent is good at and removes what it is not: the schema persists, every change is checked against the running backend, and nothing destructive happens without you.',
    inPractice:
      'Take the description "users can post recipes with photos, follow each other, and save favorites; users only edit their own recipes." Backenly shows the full plan first: four tables (users, recipes, follows, favorites), the foreign keys between them, the API endpoints, and the access policies derived from that last clause. You confirm, the platform applies the plan as governed steps, and then comes the part that separates this from a code generator. It verifies the result behaviourally: a real test signup over live HTTP, real CRUD calls against the new endpoints, and a second test user who is proven to receive zero rows of the first user\'s private data. Every check comes back with expandable evidence, in your agent\'s response and in the project history. If one fails, you see the failure, not a green checkmark.',
    details: [
      {
        title: 'Intent before SQL',
        body: 'Backenly extracts the entities, relationships, access rules and actions from the description before a single statement is written, so the plan can be read and questioned first.',
      },
      {
        title: 'A normalized schema',
        body: 'Correct PostgreSQL column types, constraints, indexes and foreign keys, chosen from the description rather than defaulted.',
      },
      {
        title: 'APIs from the first table',
        body: 'Every table is served as REST the moment it exists: list, create, read, update, delete, filtering and ordering, behind the same authorization as the database.',
      },
      {
        title: 'Changes after the first build',
        body: 'Describe the next change and Backenly plans it against the live schema, incrementally, with no hand-written migration. Every change is recorded with its actor and its diff.',
      },
    ],
    faq: [
      {
        q: 'What languages or frameworks does Backenly support?',
        a: 'Backenly serves a standard REST API, so anything that can make an HTTP request can use it: JavaScript, Python, Swift, Kotlin or anything else. A JavaScript SDK is included, and the CLI generates a typed client from the live schema.',
      },
      {
        q: 'Can I change my backend after it is generated?',
        a: 'Yes. Describe the change at any time, whether a new table, a renamed column or a new relationship, and Backenly plans it against the live backend and applies it incrementally. Every change is recorded in the project\'s History, where it can be undone on its own, on every plan.',
      },
      {
        q: 'How complex can a backend be?',
        a: 'Backenly handles multi-entity schemas with relationships, business rules and role-based access control. It is built for real production applications, and the verification checks run against the live backend whatever its size.',
      },
    ],
    relatedFeatures: ['database-setup', 'api-generation', 'authentication', 'deployment-ready-backends', 'undo-and-rollback'],
  },
  {
    slug: 'database-setup',
    name: 'Postgres database',
    icon: Database,
    metaTitle: 'Automatic PostgreSQL schema design and setup',
    metaDescription:
      'Backenly designs and applies a PostgreSQL schema from a description: tables, relations, indexes and row-level security, isolated to your project and exportable.',
    headline: 'A real PostgreSQL database',
    subheadline:
      'Describe the data model. Backenly creates the tables, relations, indexes and row-level security, in a schema that belongs to your project alone.',
    what: 'Backenly designs and applies a complete PostgreSQL schema from a description of your data: the tables, columns and types, the foreign keys between them, the indexes and the row-level security policies. No schema design sessions and no hand-written migration files. What you get is ordinary PostgreSQL. Query it with standard SQL, or through the same PostgREST grammar Supabase serves, with embedded resources and the full filter vocabulary. The generation replaces the design work, not the API you already know.',
    how: 'Backenly identifies the entities in your description and the relationships between them. It selects a PostgreSQL type for each field, creates foreign key constraints to keep references intact, adds indexes for the queries the model implies, and applies row-level security so the data is protected in the database itself rather than in application code.',
    why: 'Getting a schema right takes experience: normalization, the right types, indexes for the real query patterns, and security that holds on every path. Getting a change to a live schema right takes more. Backenly does both as governed work, so a production-grade schema does not depend on having a database specialist on the team.',
    inPractice:
      'The test of a schema tool is not creating tables, it is changing them once they hold live data. Ask Backenly to "add a comments table, each task can have multiple comments" and it plans the change against the live backend: the new table, the foreign keys, the APIs, and policies consistent with your existing rules, applied as governed steps and verified afterwards. Ask it to "drop the projects table" and it will not run silently. An approval card shows exactly how many live rows are affected and whether the data is recoverable, and nothing happens until a person confirms. Every change, additive or destructive, gets a restore point. Each project\'s schema is also isolated in its own PostgreSQL namespace, so no query can cross between projects.',
    details: [
      {
        title: 'Normalized by default',
        body: 'Tables without duplicated data, with referential integrity held by foreign keys and join tables rather than by convention.',
      },
      {
        title: 'The right types',
        body: 'UUIDs for identifiers, timestamps with time zone for dates, JSONB where the data is genuinely flexible, and text where it is not.',
      },
      {
        title: 'Row-level security',
        body: 'Policies in PostgreSQL decide what each user can read and write, so access control does not have to be remembered on every API path.',
      },
      {
        title: 'Safe schema evolution',
        body: 'Describe a change and Backenly applies it behind a restore point, records it, and routes anything destructive to a person first.',
      },
    ],
    faq: [
      {
        q: 'Does Backenly use PostgreSQL?',
        a: 'Yes. Every project is standard PostgreSQL, in its own isolated schema, with pgvector available for embeddings.',
      },
      {
        q: 'Can I access the database directly?',
        a: 'Yes. Provision a read-only connection string on demand, and arm a read-write one explicitly from the dashboard, both scoped to your project\'s schema. Full pg_dump exports are available at any time, and read-only SQL (joins, aggregates, window functions, CTEs, EXPLAIN) runs from the CLI and over MCP. What Backenly governs is structural change: schema mutations go through planned, verified, reversible actions rather than ad-hoc DDL. Your data stays portable and your schema stays accountable.',
      },
      {
        q: 'What happens to my data if I change plans?',
        a: 'Your data is preserved across plan changes. Upgrading adds capacity; downgrading keeps your data within the limits of the new plan.',
      },
    ],
    relatedFeatures: ['ai-backend-generation', 'api-generation', 'authentication', 'deployment-ready-backends', 'self-restructuring-schema'],
  },
  {
    slug: 'authentication',
    name: 'Authentication',
    icon: KeyRound,
    metaTitle: 'Built-in user authentication for your backend',
    metaDescription:
      'Email and password, Google sign-in, magic links, email verification and JWT sessions on every plan, signed with a per-project secret and enforced by RLS.',
    headline: 'Auth for your users, built in',
    subheadline:
      'Sign-up, sign-in, sessions and access control on every plan, signed with a secret that belongs to your project alone.',
    what: 'Every Backenly project includes a complete authentication system for the people who use your product. They register, sign in, and authenticate API requests with JWTs. It is isolated per project: each project has its own users table and its own signing secret, completely separate from every other project on the platform.',
    how: 'When a project is created, Backenly provisions a users table in the project\'s own schema, the sign-up and sign-in endpoints, token issuing and validation, and row-level security that scopes each user to their own data. Your frontend calls the endpoints directly or lets the SDK run the flows.',
    why: 'Authentication is one of the most security-critical parts of a backend, and one of the easiest to get subtly wrong. Backenly implements it correctly by default, with industry-standard JWTs, bcrypt password hashing and proper session handling, and then proves the isolation holds after every build.',
    inPractice:
      'From your frontend, auth is two SDK calls. backend.auth.signUp({ email, password }) creates a real row in your project\'s users table, and backend.auth.signIn(...) starts a session the SDK carries on every request. Beyond email and password, projects can enable Google sign-in, email verification and magic links, with hosted pages and branded emails handled by the platform. The part you never see matters most: because sessions integrate with row-level security in PostgreSQL, a signed-in user\'s queries are already scoped to their own data. After every build Backenly proves it by signing in as a second test user and confirming they receive zero rows of another user\'s private data, with the evidence shown rather than asserted.',
    details: [
      {
        title: 'Sign-up and sign-in endpoints',
        body: 'Every project gets its own sign-up and sign-in endpoints. Users register with email and password and receive tokens for their authenticated requests.',
      },
      {
        title: 'JWT sessions',
        body: 'Short-lived access tokens and longer-lived refresh tokens, signed with a project-specific secret that no other project shares.',
      },
      {
        title: 'Enforced by the database',
        body: 'Sessions integrate with row-level security, so a signed-in user reads and writes only their own rows, enforced in PostgreSQL rather than in API code.',
      },
      {
        title: 'SDK helpers',
        body: 'Sign-up, sign-in, sign-out and token refresh in the JavaScript SDK, so a frontend needs a few lines rather than an auth library.',
      },
    ],
    faq: [
      {
        q: 'Is authentication included on the Free plan?',
        a: 'Yes. Authentication is included on every plan, Free included, with no auth-specific charges.',
      },
      {
        q: 'Can I customize the authentication flow?',
        a: 'Auth settings are configured per project. Roles, permission policies and access rules can be set from the dashboard or by your agent.',
      },
      {
        q: 'Does Backenly support OAuth or social login?',
        a: 'Yes. Projects can enable Google sign-in for their users alongside email and password. Email verification and magic-link sign-in are also supported, with hosted pages and branded emails handled by the platform.',
      },
    ],
    relatedFeatures: ['ai-backend-generation', 'database-setup', 'api-generation'],
  },
  {
    slug: 'api-generation',
    name: 'REST API',
    icon: Zap,
    metaTitle: 'Instant REST API from your Postgres schema',
    metaDescription:
      'Every table is served by PostgREST, the engine Supabase runs: filters, ordering, pagination and embedded resources, with access enforced by grants and RLS.',
    headline: 'REST APIs from your schema',
    subheadline:
      'Every table is served by PostgREST, straight from the PostgreSQL catalog. Nothing to regenerate: a table created a second ago is queryable now.',
    what: 'Every table in your project is served by PostgREST, the same engine Supabase runs, reading directly from the PostgreSQL catalog. There is no separate API registry to generate, deploy or keep in sync. The API is the schema, so a table created a second ago is queryable immediately, and a column renamed a second ago is reflected without a rebuild. You get filtering, ordering, pagination, full-text search and embedded resources, across two surfaces that share one engine and one authorization path.',
    how: 'Every table is served at `/api/v2/{projectId}/{table}` in PostgREST\'s native grammar, passed through untouched: `?price=gte.100`, `?or=(a.eq.1,b.eq.2)`, `?order=createdAt.desc`, and embedded resources, where `?select=*,author(*)` returns a post and its author in one round trip. If you already know Supabase or PostgREST, you know this API. The older `/api/v1/{projectId}/db/{table}` is deprecated and kept for existing apps: its answers say so and link to the same table on /api/v2.',
    why: 'Generated API layers drift. Once the code that serves your data is separate from the schema that defines it, the two can disagree, and that gap is where stale endpoints, forgotten authorization checks and "the table exists but the API does not" bugs live. Reading from the catalog removes the gap by construction. Authorization is enforced by PostgreSQL grants and row-level security rather than by application code, so a request for another tenant\'s rows fails on a missing database privilege instead of on a check somebody had to remember to write.',
    inPractice:
      'Every endpoint is testable from the dashboard the moment it exists. The APIs view lists each route per table, and an inline tester sends real requests to your live backend: type a JSON body into POST /auth/signup, send it, read the actual HTTP response, then open the users table and see the row it created. From code, the SDK mirrors the API: backend.tasks.list({ where: { status: \'todo\' }, orderBy: \'due_date\', limit: 25 }) for filtered queries, backend.projects.list({ include: [\'tasks\'] }) to resolve relations server-side in one request, and backend.tasks.count(...) when you need numbers without rows. Because row-level security lives in the database, all of these return only what the calling user may see. There is no authorization check to forget in client code.',
    details: [
      {
        title: 'Two API versions, one engine',
        body: '/api/v2 is the REST API: PostgREST\'s native grammar, passed through untouched. /api/v1\'s /db routes are deprecated and kept for existing apps; their answers carry a Deprecation header and a link to the same table on /api/v2. Both read the same catalog and share one authorization path.',
      },
      {
        title: 'Embedded resources in one round trip',
        body: '`?select=*,author(*)` returns a post and its author together. The relationship is resolved from the foreign key in the catalog, so there is nothing to configure and no N+1 to hand-optimize.',
      },
      {
        title: 'Authorization in the database',
        body: 'Grants and row-level security decide what a request can reach. A read for another tenant\'s rows, for the auth table, or through an embedded resource is refused by Postgres itself.',
      },
      {
        title: 'Typed clients and a drift gate',
        body: 'Generate an OpenAPI spec and a typed client from the CLI. `backenly diff` exits non-zero when committed types drift from the live schema, so contract drift fails CI instead of production.',
      },
    ],
    faq: [
      {
        q: 'Is this a custom API layer or a real standard?',
        a: 'It is PostgREST, the same open-source engine Supabase runs, reading directly from your PostgreSQL catalog. On query capability Backenly is at parity with Supabase: same engine, same grammar, embedded resources included. If you know one, you know the other.',
      },
      {
        q: 'Do I have to regenerate the API when my schema changes?',
        a: 'No. The API is the schema. PostgREST reads the catalog, so a table or column created a second ago is queryable immediately, with no registry to regenerate, redeploy or keep in sync.',
      },
      {
        q: 'Can I add custom API logic or custom endpoints?',
        a: 'Yes. Serverless TypeScript functions and event triggers add business logic that runs on data events, on a schedule, or at a public HTTPS endpoint.',
      },
      {
        q: 'Is there API documentation?',
        a: 'Every project\'s live endpoints are browsable in the dashboard with an inline request tester, and the CLI exports an OpenAPI spec and a typed client for your codebase.',
      },
    ],
    relatedFeatures: ['ai-backend-generation', 'database-setup', 'authentication', 'deployment-ready-backends'],
  },
  {
    slug: 'deployment-ready-backends',
    name: 'Operations and autonomy',
    icon: Rocket,
    metaTitle: 'Self-healing backend, checked every minute',
    metaDescription:
      'A backend that maintains itself: Backenly checks it every minute, fixes a short list of safe problems, verifies each fix and holds risky ones for your approval.',
    headline: 'Live at once, checked every minute',
    subheadline:
      'No Docker, no Kubernetes, no cloud console. Backenly runs the backend, snapshots before every deploy, and watches it every minute once it is live.',
    what: 'Backenly deploys your backend as part of building it. When the schema and APIs exist, the backend is live at a public URL, with no deployment step on your part: no containers to build, no infrastructure to provision, no manifests to write. And it does not stop at deploy. A resident loop keeps operating the backend afterwards.',
    how: 'Backenly runs your backend on managed infrastructure. When a project is created or a change is applied, the platform provisions the database, serves the API, and keeps the endpoints reachable. Once live, the autonomy loop checks every project every minute, applies the fixes that are safe and reversible, verifies them, and turns anything riskier into a proposal for you.',
    why: 'Running a backend is a job of its own: infrastructure, database upkeep, monitoring, and someone awake when an error rate moves at 3am. Backenly takes that job, and does it the way you would want an operator to: with a snapshot before every change and a written account of everything it touched.',
    inPractice:
      'Going live is one sentence, "put it live", and before every deploy the platform captures a rollback snapshot, so shipping is never a one-way door. After launch the autonomy loop takes over. It watches real request traffic (requests, latency, error rates) every minute on every plan, detects anomalies, and reacts at the autonomy level you choose. In Review-only, visible changes wait for your approval while quiet additive repairs such as a missing index still apply; in Autopilot, every safe fix applies on its own and is written up afterwards with what was detected, what changed, and how the fix was verified. Auth and destructive changes wait for you in both. The result is a backend with an operator on duty from day one, one that never sleeps and documents everything it touches.',
    details: [
      {
        title: 'Live without a pipeline',
        body: 'The backend is reachable at a public URL as soon as it is built. No build step, no CI/CD pipeline to configure, no cloud console.',
      },
      {
        title: 'History and rollback',
        body: 'Every change creates a record, and a rollback snapshot is saved before every deploy. On every plan, roll back to an earlier version from the dashboard, as far back as your plan keeps restore points.',
      },
      {
        title: 'Watched every minute',
        body: 'Request metrics, schema integrity, auth configuration and security policies, checked continuously, with the safe fixes applied and the rest reported.',
      },
      {
        title: 'Nothing changes quietly',
        body: 'You never patch servers or babysit the database, and anything that needs a risky change is queued for your approval rather than done quietly.',
      },
    ],
    faq: [
      {
        q: 'What does Backenly fix on its own?',
        a: 'A short list of problems whose fix is additive or touches no data: a missing index, a table left without row-level security, a broken access policy, a missing realtime trigger, a bloated table or index, a data API that stopped answering. Every fix is checked after it runs, and one that changes the schema is recorded in History, where you can undo it. Anything that touches auth or credentials, destroys data or cannot be undone waits for your approval, at every autonomy level.',
      },
      {
        q: 'Does self-healing use AI credits?',
        a: 'No. The checks and fixes are rule-based, so they never draw AI credits, and they run every minute on every plan, Free included.',
      },
      {
        q: 'Where is my backend hosted?',
        a: 'On Backenly Cloud, we run it on managed infrastructure, with each project\'s data in its own isolated PostgreSQL schema. Backenly is also open source under Apache-2.0, so you can self-host the whole platform on your own infrastructure instead.',
      },
      {
        q: 'Can I use a custom domain?',
        a: 'Custom domains are available on Pro ($25 a month) and Enterprise.',
      },
      {
        q: 'What is the uptime guarantee?',
        a: 'Backenly is built for production use. SLA terms are available on Enterprise. Free and Pro run on the same infrastructure; there is no degraded tier.',
      },
    ],
    relatedFeatures: ['ai-backend-generation', 'database-setup', 'api-generation', 'self-restructuring-schema', 'undo-and-rollback'],
  },
  {
    slug: 'self-restructuring-schema',
    name: 'Self-restructuring schema',
    icon: Split,
    metaTitle: 'Self-restructuring Postgres schema',
    metaDescription:
      'As your app evolves, a table can start doing two jobs. Backenly rehearses moving one into its own table, runs it once you approve, and your apps keep working.',
    headline: 'A schema that restructures itself',
    subheadline:
      'When a table starts doing two jobs, Backenly moves the second into a table of its own. It rehearses the move on a copy, waits for your approval, and your apps keep working throughout.',
    what: 'Backenly watches the shape of your tables as well as their health. When a group of columns inside a table starts behaving as a job of its own, and keeping it there has a cost Backenly measured, it proposes moving that group into a new table and, once you approve, carries the move out without breaking the apps that use the table.',
    how: 'The move is a ladder of steps, each one a governed change: rehearse on a copy, create the new table closed, keep it in step with the original in both directions, copy the existing rows across in batches, check that the two agree, then open the new table to reads and writes. Dropping the old columns is planned and shown, and left to you.',
    why: 'A schema an agent builds quickly is rarely shaped for the app it becomes. Restructuring a live table by hand means syncing two tables, a backfill, checks and a cutover, which is why most teams never do it. Backenly runs the same steps in order, proves each one, and only with your consent.',
    inPractice:
      'Take an orders table that has grown refund_amount, refund_reason and refunded_at. Those columns are filled in on the same rows, late in an order\'s life, and changing them has been locking the whole table while it is in use. Backenly proposes order_refunds, rehearses the move on a copy, and asks you. Once you approve, it creates order_refunds, keeps it in step with orders in both directions, copies the existing refunds across, checks that the two agree, and opens it. Code that reads orders keeps working, new code can use order_refunds, and 30 and 90 days later Backenly measures again whether the change helped.',
    details: [
      {
        title: 'It finds the second job',
        body: 'Columns that are filled in on the same rows, or set later in a row\'s life, often form a job of their own, like refunds on an orders table. Backenly proposes moving them only when keeping them costs something it measured, such as changes that lock the whole table.',
      },
      {
        title: 'Rehearsed, then approved',
        body: 'Every move is rehearsed on a copy first, including who can read and write each row. You approve the exact plan on the Autonomy page; if the table changes before it runs, Backenly rehearses it again and asks again.',
      },
      {
        title: 'Your apps keep working',
        body: 'The new table is kept in step with the old one in both directions while the existing data is copied across, so code that uses the old table keeps working and new code can move when it is ready. Who can read or change the data stays the same.',
      },
      {
        title: 'Undo, and the last step is yours',
        body: 'Undo removes the new table and leaves the original exactly as it was, with no data lost, and is refused if it would lose a write. Dropping the old columns is in the plan for you to see; Backenly never runs it.',
      },
    ],
    faq: [
      {
        q: 'What does Backenly restructure today?',
        a: 'One kind of change: moving a group of columns that has become a job of its own out of a table and into a new one, such as refund_amount, refund_reason and refunded_at out of orders into order_refunds. It never changes what the data means, how many rows there are or who can see them; a redesign like that is suggested at most, never run. Auth, storage and functions are not restructured.',
      },
      {
        q: 'Does it change anything without my approval?',
        a: 'No. A restructuring runs only after an admin of your organization approves the exact plan on the project\'s Autonomy page. Your coding agent can read what Backenly proposes over MCP, but it cannot approve it. Most of the time the answer is that no change is needed: a table being large, busy or still changing is not a reason on its own.',
      },
      {
        q: 'Will my app break while it runs?',
        a: 'Apps that use the original table keep working unchanged. The new table is kept in step with it in both directions, the existing data is copied across in batches and checked to match before the new table opens to your apps, and nothing is removed from the original table.',
      },
      {
        q: 'How do I undo a restructuring?',
        a: 'From the Architecture changes card on the project\'s Autonomy page. Undo removes the new table and leaves the original exactly as it was, with no data lost. Backenly refuses to undo if that would lose a write and says why, and code that already uses the new table stops working once it is gone.',
      },
      {
        q: 'Does it use AI credits, and which plans have it?',
        a: 'It uses no AI model: finding, rehearsing and carrying out a restructuring are rule-based, so they draw no credits. On Backenly Cloud it is on for every project, on every plan. When you self-host, it runs once you turn on ENABLE_EVOLUTION_MUTATIONS and ENABLE_EVOLUTION_SCHEDULER.',
      },
    ],
    relatedFeatures: ['deployment-ready-backends', 'undo-and-rollback', 'database-setup'],
  },
  {
    slug: 'undo-and-rollback',
    name: 'Undo and rollback',
    icon: Undo2,
    metaTitle: 'Rollback for changes your AI coding agent makes',
    metaDescription:
      'Roll back one change your coding agent made, or the whole backend to a point or a published version, on every plan. Data your app wrote is never rewound.',
    headline: 'Roll back a change, keep your data',
    subheadline:
      'Every change to your backend is one entry in History. Restore the state before one change, or roll the backend back to a point or a published version, and the rows your app wrote since are never rewound.',
    what: 'Backenly records every change to a project as one entry in its History, whoever made it: the schema, auth, storage, functions, webhooks, environment variables, API keys, integrations, allowed origins and allowed database addresses. Any entry can be undone on its own, or the whole backend restored to a point or to a published version, without rewinding the data your app wrote.',
    how: 'Before a change runs, Backenly takes a checkpoint; after it runs, it verifies the result. A restore is planned from that record and from today\'s data: Backenly measures what it would do, refuses one it cannot run safely, and stops for a person before anything that would set data aside. A restore is itself a change in History, with its own restore point, so it can be reapplied.',
    why: 'Agents make many changes quickly, and the one that broke something is rarely the last. Restoring a backup to undo it costs every row written since. Undoing that one change keeps them.',
    inPractice:
      'Your agent renamed orders.total to amount, and checkout, which still reads total, started failing. Open History, find the change and restore the state before it: Backenly measures the restore, shows that no data is set aside, and renames the column back. Every order placed in the meantime is still there. Or ask your agent, which requests the restore and waits while you approve it.',
    details: [
      {
        title: 'One History for the backend',
        body: 'Schema, auth, storage, functions, webhooks, environment variables, API keys, integrations, allowed origins and allowed database addresses: each change is one entry, with who made it and what it touched, whether your agent, Backenly or you made it.',
      },
      {
        title: 'Undo one change',
        body: 'Restore the state before a single change and leave everything else as it is. Backenly measures the restore first and says why when it cannot run one, for example when a later change touched the same table.',
      },
      {
        title: 'Back to a point or a version',
        body: 'Restore the backend to a moment in History or to a published version. The changes since are undone newest first, each one checked before it runs and verified after.',
      },
      {
        title: 'Your data stays',
        body: 'Rows your app wrote are never rewound. A restore that would set any data aside says exactly what and waits for a person, and a secret or a revoked key never comes back.',
      },
    ],
    faq: [
      {
        q: 'How do I undo a change my AI agent made?',
        a: 'Open History in your project and restore the state before that change. Or ask your agent: it can request a restore of one change, or of the whole backend to a published version, and a person approves it in the dashboard. An agent can ask for a restore; it can never approve one.',
      },
      {
        q: 'Does rolling back delete data my users wrote?',
        a: 'No. A restore never rewinds rows your app wrote. If undoing a change would set data aside, such as removing a column that has been filled in since, Backenly shows exactly what before anything runs and waits for a person to approve it. A restore is itself recorded in History, so you can reapply what you undid.',
      },
      {
        q: 'Is rollback available on the Free plan?',
        a: 'Yes, on every plan. The plan sets only how long a change stays restorable: 7 days on Free, 30 on Pro and 90 on Enterprise, or 365 when you self-host.',
      },
      {
        q: 'How is this different from restoring a backup?',
        a: 'A backup puts the whole database back to a moment, and every row written since is lost. History undoes one change, or the changes since a point, and leaves the data your app wrote where it is. Backenly Cloud keeps daily backups as well, for disasters.',
      },
      {
        q: 'What can History not undo?',
        a: 'A restore that crosses a later change to the same table is refused rather than merged, and a change older than your plan\'s window can no longer be restored. A secret or a revoked key never comes back. Row data your app writes is not versioned; only data a change itself removed or rewrote is kept.',
      },
    ],
    relatedFeatures: ['deployment-ready-backends', 'self-restructuring-schema', 'ai-backend-generation'],
  },
]

export const FEATURES: Record<string, FeatureData> = Object.fromEntries(FEATURE_LIST.map((f) => [f.slug, f]))
export const FEATURE_SLUGS = FEATURE_LIST.map((f) => f.slug)

/**
 * The title and caption of the landing figure that opens each deep-dive page.
 * The drawings themselves are resolved in the page (FIGURE_ART); the words are
 * here so the page and its Markdown copy (./markdown.ts) share them.
 */
export const FEATURE_FIGURES: Record<string, { title: string; body: string }> = {
  'deployment-ready-backends': {
    title: 'A slow lookup, found and fixed',
    body: 'Backenly checks every project every minute. Here it adds a missing index at 03:07, then holds your agent’s risky request for a person at 03:12.',
  },
  'self-restructuring-schema': {
    title: 'A restructure you approve',
    body: 'Rehearsed on a copy of the real rows, run in stages while apps keep working, then judged on what it changed.',
  },
  'undo-and-rollback': {
    title: 'One project’s day, on the record',
    body: 'One change is restored, and the change made after it stays.',
  },
  'database-setup': {
    title: 'One schema per project',
    body: 'Each project is its own Postgres schema. Isolation is a Postgres grant, not a WHERE clause.',
  },
  'api-generation': {
    title: 'A table becomes an endpoint',
    body: 'Every table is served by PostgREST the moment it exists, with filters, related rows and counts.',
  },
  authentication: {
    title: 'A signing secret per project',
    body: 'Passwords, Google sign-in and magic links, with tokens signed by a secret no other project shares.',
  },
  'ai-backend-generation': {
    title: 'Your agent, over MCP',
    body: 'It reads the backend, changes it with typed tools, and sends anything destructive to a person.',
  },
}

/** The header of /features, shared with its Markdown copy. */
export const FEATURES_INDEX = {
  title: 'Features',
  lede: 'Everything your backend needs, built by your coding agent and kept running by Backenly.',
} as const

/** Headings every deep-dive page uses, shared with its Markdown copy. */
export const FEATURE_PAGE_LABELS = {
  whatYouGet: 'What you get',
  faq: 'Questions',
  related: 'Related features',
} as const

/* ── The catalog on /features ────────────────────────────────────────────── */

/**
 * One capability, as a chip on /features. `plan` names the plan a capability
 * needs, shown on the chip itself, so nobody reads a Pro feature as a Free one.
 * The longer explanations live on the deep-dive pages and in the docs
 * (founders, 2026-10-15: the catalog shows names, not paragraphs).
 */
export type Capability = { icon: LucideIcon; name: string; plan?: 'Pro' | 'Enterprise' }

/** Which drawing a group carries. Resolved to a component in the page. */
export type AtlasVisual = 'database' | 'rest' | 'auth' | 'storage' | 'realtime' | 'functions'

export type AtlasGroup = {
  id: string
  title: string
  /** One short sentence, in plain words. */
  lede: string
  items: Capability[]
  visual?: AtlasVisual
  deepDive?: { slug: string; label: string }
}

export const ATLAS: AtlasGroup[] = [
  {
    id: 'agents',
    title: 'Build with your agent',
    lede: 'Your coding agent builds the backend over MCP, with a key scoped to one project.',
    deepDive: { slug: 'ai-backend-generation', label: 'How agent-built backends work' },
    items: [
      { icon: Plug, name: 'MCP server' },
      { icon: KeyRound, name: 'Scoped, revocable keys' },
      { icon: Hand, name: 'Approval for destructive changes' },
      { icon: Terminal, name: 'CLI' },
      { icon: BookOpen, name: 'Agent skill' },
      { icon: FileText, name: 'llms.txt' },
    ],
  },
  {
    id: 'database',
    title: 'Database',
    lede: 'Standard PostgreSQL, in a schema of your own.',
    visual: 'database',
    deepDive: { slug: 'database-setup', label: 'The database in depth' },
    items: [
      { icon: Table2, name: 'Tables and relations' },
      { icon: Boxes, name: 'pgvector' },
      { icon: Link2, name: 'Direct connections' },
      { icon: SearchCode, name: 'Read-only SQL' },
      { icon: DatabaseBackup, name: 'Daily backups' },
      { icon: Download, name: 'pg_dump exports' },
    ],
  },
  {
    id: 'apis',
    title: 'REST APIs',
    lede: 'Every table is served by PostgREST the moment it exists.',
    visual: 'rest',
    deepDive: { slug: 'api-generation', label: 'The REST API in depth' },
    items: [
      { icon: Filter, name: 'Filters and pagination' },
      { icon: Network, name: 'Embedded resources' },
      { icon: FileJson, name: 'OpenAPI and typed clients' },
      { icon: GitCompare, name: 'Type checks in CI' },
      { icon: Package, name: 'JavaScript SDK' },
    ],
  },
  {
    id: 'auth',
    title: 'Auth',
    lede: 'Sign-up and sign-in for your users, separate for every project.',
    visual: 'auth',
    deepDive: { slug: 'authentication', label: 'Authentication in depth' },
    items: [
      { icon: Mail, name: 'Email and password' },
      { icon: LogIn, name: 'Google sign-in' },
      { icon: Wand2, name: 'Magic links and verification' },
      { icon: Fingerprint, name: 'A secret per project' },
      { icon: Shield, name: 'Row-level security' },
      { icon: Building2, name: 'Organizations for your users' },
    ],
  },
  {
    id: 'storage',
    title: 'Storage',
    lede: 'Buckets and files, public or shared through links that expire.',
    visual: 'storage',
    items: [
      { icon: FolderOpen, name: 'Public and private buckets' },
      { icon: Upload, name: 'Uploads and metadata' },
      { icon: Timer, name: 'Expiring signed URLs' },
      { icon: HardDrive, name: 'Local disk or S3 when self-hosted' },
    ],
  },
  {
    id: 'realtime',
    title: 'Realtime',
    lede: 'Database changes, presence and broadcast, over server-sent events.',
    visual: 'realtime',
    items: [
      { icon: Radio, name: 'Database changes' },
      { icon: Users, name: 'Presence' },
      { icon: Megaphone, name: 'Broadcast' },
      { icon: RefreshCw, name: 'Automatic reconnect' },
    ],
  },
  {
    id: 'functions',
    title: 'Functions',
    lede: 'TypeScript that runs on row changes, sign-ups, a schedule or an HTTPS call.',
    visual: 'functions',
    items: [
      { icon: Code2, name: 'Serverless TypeScript' },
      { icon: Zap, name: 'Event triggers', plan: 'Pro' },
      { icon: CalendarClock, name: 'Cron schedules' },
      { icon: Webhook, name: 'Outbound webhooks', plan: 'Pro' },
      { icon: Activity, name: 'Rate limits' },
      { icon: Globe, name: 'Public endpoints' },
    ],
  },
  {
    id: 'governance',
    title: 'Safe changes',
    lede: 'Every schema change is checked and recorded, and the state before it can be restored. Destructive ones wait for a person.',
    deepDive: { slug: 'undo-and-rollback', label: 'Undo and rollback in depth' },
    items: [
      { icon: Hand, name: 'Review queue' },
      { icon: Camera, name: 'Restore points' },
      { icon: BadgeCheck, name: 'Checks after every build' },
      { icon: ScrollText, name: 'Change history' },
      { icon: GitBranch, name: 'Branches' },
      { icon: ListChecks, name: 'All or nothing' },
    ],
  },
  {
    id: 'autonomy',
    title: 'Self-healing',
    lede: 'Backenly checks every project every minute, fixes what is safe and records every fix.',
    deepDive: { slug: 'deployment-ready-backends', label: 'Operations and self-healing in depth' },
    items: [
      { icon: Timer, name: 'Every minute, on every plan' },
      { icon: Cpu, name: 'Never uses AI credits' },
      { icon: Camera, name: 'Restore point before each fix' },
      { icon: SlidersHorizontal, name: 'Your choice of autonomy level' },
      { icon: Activity, name: 'Traffic and error monitoring' },
      { icon: Receipt, name: 'A record of every fix' },
      { icon: Split, name: 'Restructuring, on approval' },
    ],
  },
  {
    id: 'platform',
    title: 'Teams and hosting',
    lede: 'Roles for your team, logs, custom domains, single sign-on and self-hosting.',
    items: [
      { icon: Users, name: 'Organizations and roles' },
      { icon: Globe, name: 'Custom domains', plan: 'Pro' },
      { icon: ScrollText, name: 'Logs for 7, 30 or 90 days' },
      { icon: LockKeyhole, name: 'Single sign-on', plan: 'Enterprise' },
      { icon: Github, name: 'Open source' },
      { icon: Server, name: 'Self-host or Cloud' },
    ],
  },
]
