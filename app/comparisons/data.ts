/**
 * Comparison data: the single source of truth for /comparisons.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The four comparison pages used to be object literals inside the route file,
 * and the sitemap kept its own hand-written copy of the same four slugs. Two
 * lists of the same thing with nothing tying them together is how a page goes
 * live and stays out of the sitemap, or stays in the sitemap after it is gone.
 * `scripts/verify-content-integrity.ts` now checks them against each other, and
 * that check is only possible because the data lives here.
 *
 * WHAT A PAGE SHOWS (2026-10-15, founders: "no jargon, no lots of text")
 * ----------------------------------------------------------------------
 * The hero line (`intro`), three short points (`architecture`), the table and
 * its sources, "Which one to pick" (`summary` and the two `choose...When`
 * lists), moving across (`migration`, where there is one) and a short FAQ.
 * Every string is short and plain on purpose. The long reasoning that used to
 * sit between those blocks is gone; the table carries the detail.
 *
 * WHAT A COMPARISON HAS TO CARRY
 * ------------------------------
 * `competitorStrengths` and `chooseCompetitorWhen` are enforced by the gate and
 * by tests/unit/comparisons-content.spec.ts. A comparison page that cannot say
 * why a reader should pick the other product is an advertisement wearing a
 * table. The page shows the "choose when" lists; the strengths stay here as the
 * record of why, because the gate and the test check them.
 *
 * `facts` is the other honesty mechanism. Every statement about a competitor
 * that could be checked against their documentation carries the URL it came
 * from and the date it was read. Competitor pricing and capabilities move; a
 * claim with no date attached is a claim nobody can ever audit. The gate warns
 * when an entry gets stale rather than failing the build.
 *
 * Backenly claims here stay inside the audited boundary. In particular: the
 * automatic repairs are a short, fixed list, and a restore reaches back only as
 * far as the plan keeps restore points (7 days on Free).
 * Since #545 every change is one entry in History and can be restored, alone
 * or back to a point, but data the app wrote is never rewound and a credential
 * never comes back (docs/CHANGE_RECOVERY.md). None of those may be widened in
 * copy.
 *
 * Two phrases are tied to code by the unit test and must stay: the advertised
 * MCP tool count ("twenty-three advertised", lib/mcp/catalog.ts) and the
 * branch cap ("up to five active", lib/branches/engine.ts).
 */

import { migrationPublished } from '@/components/migrate/flag'

/**
 * A statement about a competitor that can be checked against a primary source.
 *
 * Official documentation, official pricing, or the official repository. Not
 * comparison blogs, not recollection.
 */
export type ExternalFact = {
  claim: string
  /** Official competitor URL the claim was read from. */
  source: string
  /** ISO date the source was last read. */
  verifiedOn: string
}

/**
 * One row of a capability table.
 *
 * The fourth column is the reason these tables are worth having. A row that
 * reduces to a tick against a cross tells a reader nothing and flatters
 * whoever wrote it; `practical` says what the difference actually costs or
 * buys, including when the answer is "nothing".
 */
export type ComparisonRow = {
  aspect: string
  competitor: string
  backenly: string
  practical: string
}

export type ComparisonData = {
  slug: string
  /** Display name of the thing being compared against: the crumb, the table column, the index card. */
  competitor: string
  /** The same name mid-sentence ("Choose no-code app builders when"), where it is not a proper noun. */
  nameInSentence?: string
  /** Short category label for the index card. */
  category: string
  metaTitle: string
  metaDescription: string
  /** Index card line. Never restated on /alternatives. */
  positioning: string
  headline: string
  /** The hero line: the difference in one or two short sentences. */
  intro: string
  /** The verdict, one or two sentences, under "Which one to pick". */
  summary: string
  /** Three short points shown first: a heading and one sentence each. */
  architecture: { heading: string; body: string }[]
  table: ComparisonRow[]
  /** Enforced: at least two, and they have to be real. */
  competitorStrengths: { title: string; body: string }[]
  backenlyStrengths: { title: string; body: string }[]
  migration?: {
    heading: string
    body: string
    /** What moves across unchanged, shown as chips. */
    carries?: string[]
    /** What the reader still owns. Never softened. */
    limits: string[]
    link?: { href: string; label: string }
  }
  chooseBackenlyWhen: string[]
  /** Enforced: at least one. */
  chooseCompetitorWhen: string[]
  faq: { q: string; a: string }[]
  facts: ExternalFact[]
}

/** The migration guide, where the build publishes it: nothing links to a page that answers 404 (components/migrate/flag.ts). */
const MIGRATION_GUIDE = migrationPublished() ? { href: '/migrate', label: 'Read the migration guide' } : undefined

const LIST: ComparisonData[] = [
  // ───────────────────────────────────────────────────────────────────────────
  {
    slug: 'backenly-vs-supabase',
    competitor: 'Supabase',
    category: 'Open-source Postgres platform',
    metaTitle: 'Backenly vs Supabase: same Postgres, different workflow',
    metaDescription:
      'Same Postgres and query API. Supabase leaves migrations, restores and fixes to you. Backenly checks each change, rolls back one and fixes safe problems itself.',
    positioning:
      'The same Postgres and query API. The difference is who handles schema changes, access rules and upkeep.',
    headline: 'Backenly vs. Supabase',
    intro:
      'Both run PostgreSQL behind the same query API. The difference is how changes are made, and who looks after the backend after launch.',
    summary:
      'Neither suits every team. If yours wants to own migrations, access rules and upkeep, Supabase gives it that control. If it does not, Backenly takes on part of that work.',
    architecture: [
      {
        heading: 'Same query API',
        body: 'Both serve your tables through PostgREST on PostgreSQL. Queries are written the same way, so most client code carries over.',
      },
      {
        heading: 'How changes are made',
        body: 'On Supabase you write and run migrations. On Backenly each change is recorded, and destructive ones wait for a person to approve.',
      },
      {
        heading: 'After launch',
        body: 'Supabase gives you logs and metrics to act on. Backenly also fixes a short list of safe problems itself and reports the rest.',
      },
    ],
    table: [
      {
        aspect: 'Database',
        competitor: 'PostgreSQL',
        backenly: 'PostgreSQL',
        practical: 'No difference. pg_dump moves data in either direction.',
      },
      {
        aspect: 'Query API',
        competitor: 'PostgREST',
        backenly: 'PostgREST, plus a typed REST API',
        practical: 'The same syntax, so query code carries over without a rewrite.',
      },
      {
        aspect: 'Schema changes',
        competitor: 'Migrations you write and run',
        backenly: 'Every change recorded in one History, restorable on its own or back to a point',
        practical: 'Supabase leaves every decision to you. Backenly keeps a record and a way back.',
      },
      {
        aspect: 'Destructive changes',
        competitor: 'Run when you run them',
        backenly: 'Wait for approval, showing the target and, where available, how many rows it holds',
        practical: 'Both can drop a table. Only Backenly asks a person first.',
      },
      {
        aspect: 'Rolling back a bad change',
        competitor: 'Restore a daily backup, or a point in time with the PITR add-on; the project is offline while it restores',
        backenly: 'Restore that one change from History, checked first; anything that would touch later data waits for you',
        practical: 'A backup takes the whole project back. Backenly rolls back one change and leaves the rest as it is.',
      },
      {
        aspect: 'Row-level security',
        competitor: 'You write the policies; its guide calls for a pgTAP test suite',
        backenly: 'Your policy SQL is installed as written and read back; known mistakes are checked',
        practical: 'The rule is still yours on both. Backenly checks a few ways a policy can be wrong.',
      },
      {
        aspect: 'After launch',
        competitor: 'Advisors flag security and performance issues; you run the fix',
        backenly: 'Self-healing fixes a short list of safe problems; risky ones wait for a person',
        practical: 'Both find problems. Backenly applies a short list of safe fixes itself and reports the rest.',
      },
      {
        aspect: 'Preview environments',
        competitor: 'Branches tied to GitHub pull requests',
        backenly: 'Data branches, up to five active, picked by API key',
        practical: "Supabase's branches fit your git workflow. Backenly's cover data and the REST API; auth, functions and storage stay on main.",
      },
      {
        aspect: 'Agent access',
        competitor: 'Official MCP server with a read-only mode and project scoping',
        backenly: 'Twenty-three advertised tools; destructive actions wait for a person',
        practical: 'Supabase reaches more product areas and gives you settings to limit it. Backenly limits destructive actions for you.',
      },
      {
        aspect: 'Functions',
        competitor: 'Edge Functions',
        backenly: 'Functions on database events, HTTP calls or a schedule',
        practical: "Supabase's run any server code at the edge. Backenly's are built around database events.",
      },
      {
        aspect: 'License',
        competitor: 'Apache-2.0, self-hostable',
        backenly: 'Apache-2.0, self-hostable',
        practical: 'The same on both. Neither locks you in.',
      },
      {
        aspect: 'Pricing',
        competitor: 'Pro from $25 a month, with metered usage above the included limits',
        backenly: 'Pro is $25 a month; quotas are hard caps unless you set a spend limit',
        practical: 'The same starting price. Backenly bills nothing past $25 unless you set a limit, and never more than it.',
      },
    ],
    competitorStrengths: [
      {
        title: 'A larger ecosystem',
        body: 'Supabase has been generally available for years. That shows in answered questions, integrations, tutorials and engineers who already know it.',
      },
      {
        title: 'Branching tied to pull requests',
        body: 'Supabase branches are driven from GitHub, with preview branches for pull requests. Backenly has data branches but nothing wired into pull requests.',
      },
      {
        title: 'A general-purpose edge runtime',
        body: 'Edge Functions run any server-side code at the edge. Backenly functions are built around database events, HTTP calls and schedules.',
      },
      {
        title: 'More agent tools',
        body: "Supabase's official MCP server covers more product areas than Backenly's, including account management and Edge Functions.",
      },
      {
        title: 'A plan between Pro and Enterprise',
        body: 'Supabase publishes a Team plan above Pro. Backenly goes from Pro straight to a sales-led Enterprise conversation.',
      },
    ],
    backenlyStrengths: [
      {
        title: 'One recorded path for every change',
        body: 'Changes from the dashboard, an agent or self-healing, to the schema, auth, storage, functions or keys, all take the same path into one History, which is what makes restores and approvals possible.',
      },
      {
        title: 'Policies installed as written',
        body: 'Backenly installs your row-level security SQL exactly as written and reads it back from the database before it reports success.',
      },
      {
        title: 'Checks that keep running',
        body: 'Backenly checks for policy mistakes a dashboard cannot show, such as a policy that allows every row, one that blocks even the owner, or one that matches nothing.',
      },
      {
        title: 'An agent cannot drop a table',
        body: "An agent's request to drop a table becomes an approval for a person instead of running.",
      },
    ],
    migration: {
      heading: 'Moving from Supabase',
      body: "On Backenly Cloud, an import copies your tables, rows, users with their passwords, and files into a new project, and only reads the old one. Backenly's SDK has a Supabase-compatible entry point, so most supabase-js query code works unchanged.",
      carries: ['Filters and ordering', 'Related rows in one request', 'Upsert', 'Exact counts', '{ data, error } results', 'rpc() to your own SQL functions'],
      limits: [
        'There is no migration service. Pointing your app at Backenly and the cutover are your work, on every plan.',
        'Common row-level security policies are translated and wait for your approval. The rest you write again.',
        'SQL functions and Edge Functions are not copied. rpc() works once you create the function again and turn RPC on in the project\'s settings.',
        'One import moves up to 5 GB of rows, within your plan\'s storage. Files over 100 MB stay behind.',
        "Auth and storage are Backenly's own. Common calls work; check anything Supabase-specific.",
      ],
      link: MIGRATION_GUIDE,
    },
    chooseBackenlyWhen: [
      'Nobody on the team wants to own migrations, access rules and incident response.',
      'A coding agent does much of the building, and you want it unable to drop a table on its own.',
      'Predictable billing matters more than paying only for what you use.',
      'You want the Postgres API you know without running the backend yourself.',
    ],
    chooseCompetitorWhen: [
      'Your team wants to own schema design, migrations and access rules.',
      'A preview environment per pull request is central to how you ship.',
      'You need a general-purpose edge runtime.',
      'A large ecosystem and hiring pool matter most. Supabase is ahead on both.',
      'You want a self-serve plan between Pro and Enterprise.',
    ],
    faq: [
      {
        q: 'Do Backenly and Supabase use the same query syntax?',
        a: 'For the common path, yes. Both serve tables through PostgREST, so filters, ordering, related rows, upserts and exact counts work the same way. rpc() calls your own SQL functions once RPC is turned on in the project\'s settings.',
      },
      {
        q: 'Is Backenly cheaper than Supabase?',
        a: 'It depends on your usage. Both Pro plans start at $25 a month. Supabase meters usage above its included limits. Backenly bills nothing past $25 unless you set a spend limit, so by default you reach a quota instead of a larger bill.',
      },
      {
        q: 'Does Backenly get row-level security right for me?',
        a: 'No. It installs a policy exactly as you write it and reads it back to confirm. It can write one when the schema shows who owns each row, and asks you when it does not. It also checks for a few common ways a policy fails. The rule itself is yours on both platforms.',
      },
      {
        q: 'Are both open source?',
        a: "Yes. Supabase's main repository and Backenly are both Apache-2.0 and self-hostable, and self-hosted Backenly includes self-healing. Backenly's client packages are MIT.",
      },
    ],
    facts: [
      {
        claim:
          'Supabase plans: Free from $0/month, Pro from $25/month, Team from $599/month, Enterprise custom. Pro includes metered dimensions above plan limits, with spend caps on by default.',
        source: 'https://supabase.com/pricing',
        verifiedOn: '2026-09-02',
      },
      {
        claim:
          'Supabase ships an official MCP server with a read-only mode and project scoping. Its documentation says to connect a production project only when the task requires production evidence, and then to scope the server to that project and enable read-only mode.',
        source: 'https://supabase.com/docs/guides/getting-started/mcp',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Supabase documents branching driven from GitHub, with preview branches tied to pull requests and a deployment workflow that runs on commits pushed to a git branch. New branches start without data from the main project.',
        source: 'https://supabase.com/docs/guides/deployment/branching',
        verifiedOn: '2026-09-02',
      },
      {
        claim:
          'Supabase documents that RLS is not enabled by default on new tables, and its guide requires a pgTAP test suite, stating that until the suite passes you do not know whether the policies do what you intended.',
        source: 'https://supabase.com/docs/guides/database/postgres/row-level-security',
        verifiedOn: '2026-09-02',
      },
      {
        claim: 'The main supabase/supabase repository is licensed Apache-2.0, and self-hosting is offered.',
        source: 'https://github.com/supabase/supabase',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Supabase backs up Pro, Team and Enterprise projects daily. Point-in-Time Recovery is an add-on on those plans, and the project is inaccessible while a restore runs.',
        source: 'https://supabase.com/docs/guides/platform/backups',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          "Supabase's Security and Performance Advisors flag health, security and performance issues. The documented fixes are SQL or settings changes the user runs.",
        source: 'https://supabase.com/docs/guides/database/database-advisors',
        verifiedOn: '2026-11-30',
      },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    slug: 'backenly-vs-firebase',
    competitor: 'Firebase',
    category: 'Google mobile and app platform',
    metaTitle: 'Backenly vs Firebase: Postgres or a document database',
    metaDescription:
      'Firebase: documents and mature mobile SDKs. Backenly: relational Postgres that checks each schema change and repairs itself. The data model decides most of it.',
    positioning: 'Documents and strong mobile SDKs, or relational Postgres. The data model decides most of it.',
    headline: 'Backenly vs. Firebase',
    intro:
      'Firebase is a document database with strong mobile SDKs. Backenly is relational PostgreSQL. The data model is the choice that is hardest to change later.',
    summary:
      'For a mobile-first app with simple data, Firebase is the stronger choice. If your data has relationships, start relational.',
    architecture: [
      {
        heading: 'Documents or tables',
        body: "Firestore's standard queries have no joins, so related data is copied between documents and kept in sync by your code. In Postgres, a join is an ordinary query.",
      },
      {
        heading: 'How you pay',
        body: 'Firestore bills per operation, so cost follows usage. Backenly is a flat monthly plan, so you reach a quota instead of a bigger bill.',
      },
      {
        heading: 'When something breaks',
        body: 'Both report problems. Backenly also fixes a short list of safe ones itself, such as a missing index, and reports the rest to you.',
      },
    ],
    table: [
      {
        aspect: 'Data model',
        competitor: 'Documents in collections (Firestore, Realtime Database)',
        backenly: 'Relational PostgreSQL',
        practical: 'The hardest choice to change later. Pick it for how your data relates, not for your first screen.',
      },
      {
        aspect: 'Related data',
        competitor: 'No joins in the standard query API, so data is copied between documents. Enterprise edition documents pipeline joins',
        backenly: 'SQL joins, and related rows over REST in one request',
        practical: 'On Firestore, a related query is a modeling job. On Postgres, it is a query.',
      },
      {
        aspect: 'Mobile apps',
        competitor: 'Mature Android and Apple SDKs, with offline support on by default',
        backenly: 'A JavaScript SDK and a standard REST API',
        practical: 'Firebase is clearly stronger. For a native mobile app, this row may decide it.',
      },
      {
        aspect: 'Offline',
        competitor: 'Offline reads and writes, on by default on Android and Apple platforms',
        backenly: 'No offline layer; the app talks to the API',
        practical: 'For an app that must work without a connection, Firebase solves a problem Backenly does not.',
      },
      {
        aspect: 'Access control',
        competitor: 'Security Rules, a rules language with its own test tools',
        backenly: 'PostgreSQL grants and row-level security; policies are read back after install',
        practical: 'Both work, and both can be written wrong. They differ in the rule language and where it runs.',
      },
      {
        aspect: 'Realtime',
        competitor: 'Realtime Database and Firestore listeners, a core strength',
        backenly: 'Database changes, sent live over server-sent events',
        practical: 'Both send live updates. Only Firebase pairs them with offline support.',
      },
      {
        aspect: 'Rolling back a bad change',
        competitor: 'Point-in-time recovery keeps 7 days: read past versions and write them back, or clone the database',
        backenly: 'Restore that one change from History, checked first; anything that would touch later data waits for you',
        practical: 'Firestore recovers documents. Backenly rolls back one schema change and never drops later data without asking.',
      },
      {
        aspect: 'Monitoring and fixes',
        competitor: 'Firebase console plus Google Cloud monitoring, logs and alerts',
        backenly: 'Reports problems too, and fixes a short list of safe ones itself; the rest wait for approval',
        practical: 'The difference is a small set of fixes Backenly applies on its own.',
      },
      {
        aspect: 'Other products',
        competitor: 'Crashlytics, Analytics, App Distribution, Remote Config, Cloud Messaging',
        backenly: 'None of these',
        practical: 'Firebase is a product suite and Backenly is a backend. If you want the suite, Firebase wins here.',
      },
      {
        aspect: 'Leaving',
        competitor: "Export tools; the data model is Firebase's own",
        backenly: 'Plain PostgreSQL and pg_dump; Apache-2.0 and self-hostable',
        practical: 'Leaving Postgres is a dump and restore. Leaving a document store usually means remodeling the data.',
      },
      {
        aspect: 'Pricing',
        competitor: 'Free Spark plan, then pay-as-you-go Blaze, billed per operation',
        backenly: 'Flat monthly plans with visible quotas',
        practical: 'Per-operation pricing can be far cheaper or far more expensive. A flat plan is predictable.',
      },
    ],
    competitorStrengths: [
      {
        title: 'Mature mobile SDKs',
        body: 'First-party Android and Apple SDKs with offline support on by default. For a native mobile app, Backenly does not compete with this.',
      },
      {
        title: 'Offline support that works',
        body: 'Firestore caches data on the device and keeps working offline, syncing when it reconnects. Building that on a REST API is a project of its own.',
      },
      {
        title: 'A product suite',
        body: 'Crashlytics, Analytics, Cloud Messaging, Remote Config and App Distribution sit next to the database, ready on day one.',
      },
      {
        title: 'Google Cloud underneath',
        body: 'Scale, regions, IAM and monitoring a small team could not build, and an easier path for a company already on Google Cloud.',
      },
      {
        title: 'A free tier that costs nothing',
        body: 'The Spark plan needs no payment method, and Blaze keeps the free allowances, so a light prototype can stay free for a long time.',
      },
    ],
    backenlyStrengths: [
      {
        title: 'Relational data as tables',
        body: 'Joins, foreign keys, constraints and transactions are built in, which removes a whole class of sync code from your app.',
      },
      {
        title: 'Access rules in the database',
        body: 'Access control is PostgreSQL grants and row-level security, applied where the data lives, and policies are read back after they are installed.',
      },
      {
        title: 'Checks for silent policy mistakes',
        body: 'A policy that allows every row, or one that matches nothing, looks healthy from outside. Backenly checks for both.',
      },
      {
        title: 'Leaving is a database dump',
        body: 'Standard PostgreSQL and REST, Apache-2.0 and self-hostable. Moving off is a dump and a restore, not a remodeling project.',
      },
    ],
    migration: {
      heading: 'Moving from Firestore',
      body: 'On Backenly Cloud, an import turns each collection into a table, brings your users with their passwords and your files, and only reads the old project. The destination is plain PostgreSQL, so any later move is a pg_dump.',
      limits: [
        'There is no migration service. Replacing your app\'s Firebase calls and the cutover are your work, on every plan.',
        'Each collection becomes one table. Remodeling those into related tables is design work you own.',
        'Security Rules do not convert to row-level security. They are rewritten.',
        'Cloud Functions and Realtime Database data are not copied. Neither are files over 100 MB.',
        'Backenly has no offline layer, so an offline-first app needs rethinking.',
        'Crashlytics, Analytics and Cloud Messaging have no Backenly equivalent. Keep them or replace them.',
      ],
      link: MIGRATION_GUIDE,
    },
    chooseBackenlyWhen: [
      'Your data has relationships, and you want joins, foreign keys and transactions.',
      'You want access rules enforced by the database, not a separate rules language.',
      'A predictable monthly cost matters more than paying per operation.',
      'You want to be able to leave with a standard Postgres dump.',
    ],
    chooseCompetitorWhen: [
      'You are building a native mobile app and want first-party SDKs with offline support.',
      'Your app must work offline and sync later. Backenly does not do this.',
      'You want Crashlytics, Analytics, Cloud Messaging and Remote Config in one place.',
      'Your data is document-shaped, with few relationships.',
      'Your company already runs on Google Cloud.',
    ],
    faq: [
      {
        q: 'Can Firestore really not do joins?',
        a: 'Not in its standard query API, where copying data between documents is the documented pattern. The Enterprise edition documents joins through pipeline operations. On Postgres, a join is an ordinary query.',
      },
      {
        q: 'Does Backenly do realtime like Firebase?',
        a: 'It sends database changes live over server-sent events, built on PostgreSQL LISTEN/NOTIFY. It has no offline cache, which is a large part of how Firebase realtime feels on mobile.',
      },
      {
        q: 'Is Firebase less secure than Backenly?',
        a: 'No. Security Rules are capable, and a correct rule set is secure. Firebase checks rules at its API layer; Backenly enforces grants and row-level security inside PostgreSQL. Either can be written wrong.',
      },
      {
        q: 'Which one is cheaper?',
        a: 'It depends on your traffic and data model. Firestore bills per operation with a free daily allowance, so a quiet app can cost nothing and a busy one a lot. Backenly is a flat monthly plan, so the cost is fixed and you reach a quota instead.',
      },
    ],
    facts: [
      {
        claim:
          'Firebase offers a no-cost Spark plan requiring no payment method and a pay-as-you-go Blaze plan that retains the Spark free allowances. Firestore is billed per operation, with free daily allowances for reads, writes, and deletes.',
        source: 'https://firebase.google.com/pricing',
        verifiedOn: '2026-09-02',
      },
      {
        claim:
          'Cloud Firestore documents no cross-collection joins in its native query API. Enterprise edition documents pipeline operations that perform joins with subqueries.',
        source: 'https://firebase.google.com/docs/firestore/query-data/queries',
        verifiedOn: '2026-09-02',
      },
      {
        claim:
          'Cloud Firestore offline persistence is supported on Android, Apple platforms, and web, and is enabled by default on Android and Apple platforms. On web it is off by default and must be enabled explicitly.',
        source: 'https://firebase.google.com/docs/firestore/manage-data/enable-offline',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Firestore point-in-time recovery keeps 7 days. Recovery is a read of documents at a past timestamp written back to the live database, or a clone or export of the database at that timestamp.',
        source: 'https://firebase.google.com/docs/firestore/pitr',
        verifiedOn: '2026-10-24',
      },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    slug: 'backenly-vs-neon',
    competitor: 'Neon',
    category: 'Serverless Postgres',
    metaTitle: 'Backenly vs Neon: Postgres for coding agents compared',
    metaDescription:
      'Neon is serverless Postgres with instant branches and restore to any moment. Backenly is a Postgres backend that checks each change your coding agent makes.',
    positioning: 'Both run Postgres. Neon is built around branches and restore by time, Backenly around checking each change an agent makes.',
    headline: 'Backenly vs. Neon',
    intro:
      'Both run PostgreSQL and both connect to coding agents over MCP. Neon gives the agent branches and restore by time. Backenly checks each change and holds destructive ones for a person.',
    summary:
      'If you want many free Postgres databases, branches of everything and restore to any moment, Neon is built for that. If an agent changes your production backend and you want each change checked and drops held for a person, Backenly is.',
    architecture: [
      {
        heading: 'Same database',
        body: 'Both run PostgreSQL, so your SQL works on both and pg_dump moves data either way.',
      },
      {
        heading: 'Agents on production',
        body: 'Neon recommends its MCP server for development and testing only. Backenly’s works on production and holds destructive calls for a person.',
      },
      {
        heading: 'Going back',
        body: 'Neon restores a whole branch to a moment in its history. Backenly rolls back one change from History and never rewinds what your app wrote.',
      },
    ],
    table: [
      {
        aspect: 'Database',
        competitor: 'Serverless PostgreSQL; idle compute scales to zero',
        backenly: 'PostgreSQL, with every table served as a REST API',
        practical: 'Your SQL works on both, and pg_dump moves data either way.',
      },
      {
        aspect: 'Agent access',
        competitor: 'Hosted MCP server with a read-only mode and a Postgres role you choose',
        backenly: 'Twenty-three advertised tools; destructive actions wait for a person',
        practical: 'Neon limits the agent with settings you choose. Backenly also holds destructive calls until a person approves.',
      },
      {
        aspect: 'Production',
        competitor: 'Its MCP server is recommended for development and testing only',
        backenly: 'Works on production; a drop waits for a person’s approval',
        practical: 'If the agent will touch live data, this row matters most.',
      },
      {
        aspect: 'Schema changes',
        competitor: 'prepare_database_migration tests a change on a temporary branch before it is applied',
        backenly: 'Each change applied, verified against the live database and recorded in History',
        practical: 'Neon rehearses a migration on a copy. Backenly checks the result on the real database.',
      },
      {
        aspect: 'Rolling back a bad change',
        competitor: 'Instant restore of a branch to any moment in its history window, keeping a backup branch',
        backenly: 'Restore that one change from History, checked first; anything that would touch later data waits for you',
        practical: 'Neon takes a whole branch back in time. Backenly rolls back one change and leaves the rest as it is.',
      },
      {
        aspect: 'Branches',
        competitor: 'Copy-on-write branches; auth, storage and functions branch with the data',
        backenly: 'Data branches, up to five active, picked by API key; in beta',
        practical: "Branches are what Neon is built around. Backenly's cover data and the REST API; auth, functions and storage stay on main.",
      },
      {
        aspect: 'After launch',
        competitor: 'Monitoring, query performance, and advisors that recommend a fix for each issue',
        backenly: 'Checks every minute and applies a short list of safe fixes itself; risky ones wait for a person',
        practical: 'Both find problems. Backenly fixes a short list of safe ones without an agent session.',
      },
      {
        aspect: 'License',
        competitor: 'Apache-2.0; the README covers running it locally for small experiments',
        backenly: 'Apache-2.0, with a supported self-hosted install',
        practical: 'Both are open source. Backenly documents running it on your own servers.',
      },
      {
        aspect: 'Free plan',
        competitor: '100 projects, each with 1 GB and 100 CU-hours a month; no credit card',
        backenly: '1 live project and a 512 MB Postgres database; no credit card',
        practical: 'Neon’s free plan is far larger. For many small databases, it wins.',
      },
      {
        aspect: 'Pricing',
        competitor: 'Usage-based: $0.106 per CU-hour and $0.35 per GB-month on Launch',
        backenly: 'Pro is $25 a month; quotas are hard caps unless you set a spend limit',
        practical: 'Neon bills what you use. Backenly is a flat plan with a ceiling you choose.',
      },
    ],
    competitorStrengths: [
      {
        title: 'Branches at the core',
        body: 'A Neon branch is a copy-on-write clone of your data, and auth, object storage, functions and the AI gateway branch with it. Backenly’s branches are in beta and cover data and the REST API.',
      },
      {
        title: 'Restore to any moment',
        body: 'Instant restore takes a branch back to any point in its history window, down to the millisecond, and keeps the state before as a backup branch.',
      },
      {
        title: 'A large free plan',
        body: '100 projects with no credit card, each with 1 GB of storage and 100 CU-hours of compute a month, and idle compute scales to zero.',
      },
      {
        title: 'Postgres that stays out of the way',
        body: 'If your team writes its own migrations and wants Postgres underneath with nothing decided for it, Neon gives it exactly that.',
      },
    ],
    backenlyStrengths: [
      {
        title: 'Built for agents on production',
        body: 'A drop waits for a person, a read-only key cannot write, and every change is recorded in History.',
      },
      {
        title: 'Roll back one change',
        body: 'Every change is one entry in History. Restore it alone without taking the whole database back in time.',
      },
      {
        title: 'Checked by the platform',
        body: 'Backenly verifies each schema change against the live database: every reported step happened and row-level security was not weakened.',
      },
      {
        title: 'Fixes without an agent',
        body: 'Checks run every minute on every plan, and a short list of safe fixes is applied without waiting for an agent session.',
      },
    ],
    chooseBackenlyWhen: [
      'A coding agent works on your production backend and you want drops held for a person.',
      'You want to roll back one change without taking the database back in time.',
      'Nobody will start an agent session each time something needs fixing.',
    ],
    chooseCompetitorWhen: [
      'You want many free Postgres databases, or compute that scales to zero when idle.',
      'Branches are central to how you work, and you want auth, storage and functions in them.',
      'You want to restore a database to any moment in its history.',
      'Your team writes its own migrations and wants plain Postgres underneath.',
    ],
    faq: [
      {
        q: 'Which is better for Claude Code, Neon or Backenly?',
        a: 'It depends on where the agent works. Neon recommends its MCP server for development and testing, with a read-only mode and a Postgres role you choose. Backenly’s works on production: drops wait for a person, and each change is checked and recorded.',
      },
      {
        q: 'Can I move data between Neon and Backenly?',
        a: 'Yes. Both are PostgreSQL, so pg_dump moves the data. Auth users, functions and stored files are each platform’s own and move by hand.',
      },
      {
        q: 'Are both open source?',
        a: 'Yes. Neon’s main repository and Backenly are both Apache-2.0. Backenly documents a self-hosted install; Neon’s README covers running it locally for small experiments.',
      },
      {
        q: 'Which is cheaper?',
        a: 'For many small or idle databases, Neon: its free plan has 100 projects and idle compute scales to zero. Backenly Pro is $25 a month, and its quotas are hard caps unless you set a spend limit.',
      },
    ],
    facts: [
      {
        claim:
          'The Neon MCP server is hosted at mcp.neon.tech/mcp, and the local stdio package is deprecated. readonly=true keeps SELECT queries and schema inspection and turns writes off; roleName makes every SQL tool log in as a Postgres role you choose. Neon recommends MCP for development and testing only, not production environments, and says to review and authorize every action an LLM requests before it runs.',
        source: 'https://neon.com/docs/ai/neon-mcp-server',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'prepare_database_migration creates a temporary branch to apply and test a migration; complete_database_migration then applies it to the main branch.',
        source: 'https://github.com/neondatabase/mcp-server-neon',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Instant restore returns a root or child branch to any point in its history window, down to the millisecond, and keeps the state before the restore in an automatically created backup branch.',
        source: 'https://neon.com/docs/introduction/branch-restore',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'A Neon branch is a copy-on-write clone of your data. Auth state, Object Storage, Functions and the AI Gateway branch with the data.',
        source: 'https://neon.com/docs/introduction/branching',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Data API Advisors check the database for security and performance issues and give each one a severity and a recommended fix.',
        source: 'https://neon.com/docs/data-api/database-advisor',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Neon Free is $0 with no credit card: 100 projects, each with 100 CU-hours a month and 1 GB of storage, a history window of up to 6 hours or 1 GB of changes, and compute that suspends after 5 minutes idle. Launch is $0.106 per CU-hour and $0.35 per GB-month.',
        source: 'https://neon.com/pricing',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'The neondatabase/neon repository is Apache-2.0, with about 23,000 stars. Its README covers running Neon on a workstation for small experiments.',
        source: 'https://github.com/neondatabase/neon',
        verifiedOn: '2026-11-30',
      },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    slug: 'backenly-vs-convex',
    competitor: 'Convex',
    category: 'Reactive TypeScript backend',
    metaTitle: 'Backenly vs Convex: Postgres or a TypeScript backend',
    metaDescription:
      'Convex is a reactive backend where queries are TypeScript functions over documents. Backenly is PostgreSQL with SQL and a REST API, and checks agent changes.',
    positioning: 'TypeScript functions over a live document store, or PostgreSQL with SQL and a REST API.',
    headline: 'Backenly vs. Convex',
    intro:
      'Convex is a backend you write in TypeScript: queries and mutations are functions, and results update live in the client. Backenly is PostgreSQL with SQL and a REST API, run and checked for you.',
    summary:
      'If your team writes TypeScript and wants live queries with no database to manage, Convex fits well. If you want SQL, tables any Postgres tool can read, and agent changes checked and held for approval, choose Backenly.',
    architecture: [
      {
        heading: 'How you query',
        body: 'On Convex, queries and mutations are TypeScript functions you deploy, and you write no SQL. On Backenly you use SQL, the REST API or the SDK.',
      },
      {
        heading: 'How data is shaped',
        body: 'Convex stores JSON-like documents in tables, with an optional schema. Backenly stores rows in PostgreSQL tables with types and constraints.',
      },
      {
        heading: 'Agents and production',
        body: 'Convex keeps its MCP server off production writes unless you pass a flag. Backenly’s works on production and holds destructive calls for a person.',
      },
    ],
    table: [
      {
        aspect: 'Data model',
        competitor: 'JSON-like documents in tables, with or without a schema',
        backenly: 'Relational PostgreSQL tables',
        practical: 'The choice that is hardest to change later. Pick it for how your data relates.',
      },
      {
        aspect: 'Queries',
        competitor: 'TypeScript query and mutation functions; no SQL to write',
        backenly: 'SQL, a REST API over PostgREST and a typed SDK',
        practical: 'Convex keeps the backend in TypeScript. Backenly lets any SQL client or HTTP tool read your data.',
      },
      {
        aspect: 'Live updates',
        competitor: 'Built in: subscribed queries update when their data changes',
        backenly: 'Database changes sent live over server-sent events',
        practical: 'Convex’s live queries need no extra code. On Backenly your app subscribes to change events.',
      },
      {
        aspect: 'Schema changes',
        competitor: 'A push validates every existing document against the new schema and fails if any do not match',
        backenly: 'Each change applied, verified against the live database and recorded in History',
        practical: 'Convex checks your documents against the schema. Backenly checks the change itself and records it.',
      },
      {
        aspect: 'Agent access',
        competitor: 'Local MCP server; on production, only read-only tools that expose no personal data unless you pass a flag',
        backenly: 'Twenty-three advertised tools; destructive actions wait for a person',
        practical: 'Convex keeps agents away from production writes. Backenly lets them work there and holds destructive calls.',
      },
      {
        aspect: 'Rolling back a bad change',
        competitor: 'Restore a backup: it wipes the current data and replaces it',
        backenly: 'Restore that one change from History, checked first; anything that would touch later data waits for you',
        practical: 'A Convex restore replaces everything. Backenly rolls back one change and leaves the rest as it is.',
      },
      {
        aspect: 'After launch',
        competitor: 'A Health page with insights, each saying how to resolve it',
        backenly: 'Checks every minute and applies a short list of safe fixes itself; risky ones wait for a person',
        practical: 'Both find problems. Backenly fixes a short list of safe ones itself.',
      },
      {
        aspect: 'License',
        competitor: 'FSL Apache 2.0: no competing hosted product, Apache-2.0 after two years; self-hosting runs the same code',
        backenly: 'Apache-2.0, self-hostable',
        practical: 'Both run on your own servers. Backenly’s licence has no competing-use limit.',
      },
      {
        aspect: 'Free plan',
        competitor: 'Hard caps: 0.5 GB of database and 1,000,000 function calls a month',
        backenly: '1 live project and a 512 MB Postgres database; unlimited API requests',
        practical: 'About the same database size. Convex counts function calls; Backenly does not count requests.',
      },
      {
        aspect: 'Pricing',
        competitor: 'Professional is $25 per developer a month',
        backenly: 'Pro is $25 a month with 5 team seats; quotas are hard caps unless you set a spend limit',
        practical: 'Convex charges per developer. Backenly’s Pro price covers five seats.',
      },
    ],
    competitorStrengths: [
      {
        title: 'Live queries built in',
        body: 'Convex is realtime by default: when data changes, every client subscribed to a query gets the new result, with no subscription code to write.',
      },
      {
        title: 'The backend is TypeScript',
        body: 'Schema, queries, mutations and scheduled functions are TypeScript in your repository, reviewed like the rest of your code.',
      },
      {
        title: 'Agents kept off production writes',
        body: 'On a production deployment its MCP server allows only read-only tools that expose no personal data, unless you start it with a flag.',
      },
      {
        title: 'Schema checked against stored data',
        body: 'A push that changes the schema validates every existing document against it, and fails if any do not match.',
      },
    ],
    backenlyStrengths: [
      {
        title: 'SQL and standard tools',
        body: 'Every project is PostgreSQL, so any SQL client, ORM, BI tool or pg_dump works with your data, on every plan.',
      },
      {
        title: 'Destructive calls wait for a person',
        body: 'An agent’s drop becomes an approval for a person instead of running.',
      },
      {
        title: 'Roll back one change',
        body: 'Every change is one entry in History. Restore it alone without replacing the rest of the data.',
      },
      {
        title: 'Fixes without an agent',
        body: 'Checks run every minute on every plan, and a short list of safe fixes is applied without waiting for an agent session.',
      },
    ],
    chooseBackenlyWhen: [
      'You want SQL, and tables any Postgres tool can read.',
      'A coding agent works on your production backend and you want drops held for a person.',
      'You want to roll back one change without restoring a backup.',
    ],
    chooseCompetitorWhen: [
      'Your team writes TypeScript and wants the whole backend in code.',
      'Live-updating queries are central to your app.',
      'You want agents kept away from production writes by default.',
    ],
    faq: [
      {
        q: 'Does Convex use SQL?',
        a: 'You write no SQL on Convex: queries and mutations are TypeScript functions over documents stored in tables. Backenly is PostgreSQL, so SQL works directly.',
      },
      {
        q: 'Is Convex open source?',
        a: 'Its backend is under the FSL Apache 2.0 licence: almost anything Apache-2.0 allows, except a product that competes with Convex Cloud, and code becomes Apache-2.0 two years after it is written. Backenly is Apache-2.0.',
      },
      {
        q: 'Can I move from Convex to Backenly?',
        a: 'There is no automatic path. Documents become tables, and TypeScript functions become SQL, REST calls or Backenly functions. That is design work your team owns.',
      },
      {
        q: 'Which is cheaper?',
        a: 'Both start free. Convex Professional is $25 per developer a month. Backenly Pro is $25 a month with five team seats, and its quotas are hard caps unless you set a spend limit.',
      },
    ],
    facts: [
      {
        claim:
          'The Convex MCP server runs locally with npx -y convex@latest mcp start and connects to the development deployment by default. On production, by default, it allows only read-only tools that expose no personal data; run, envSet and envRemove need --dangerously-enable-production-deployments.',
        source: 'https://docs.convex.dev/ai/convex-mcp-server',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'The Convex database provides a relational data model, stores JSON-like documents, can be used with or without a schema, and needs no SQL.',
        source: 'https://docs.convex.dev/database',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'The first push after a schema is added or changed validates all existing documents and fails if any do not match; later inserts and updates are validated too.',
        source: 'https://docs.convex.dev/database/schemas',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Convex is automatically realtime: a database change triggers the subscriptions in the client libraries.',
        source: 'https://docs.convex.dev/realtime',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Backups hold table data and can include file storage. Free/Starter keeps up to two per deployment; periodic daily or weekly backups need Pro. A restore wipes the existing data and replaces it with the backup.',
        source: 'https://docs.convex.dev/database/backup-restore',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'The Health page shows the failure rate and insights, each with the issue, its impact and how to resolve it.',
        source: 'https://docs.convex.dev/dashboard/deployments/health',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Self-hosted Convex runs the same code the cloud service uses. The FSL Apache 2.0 licence allows almost anything Apache-2.0 does except a product that competes with Convex Cloud, and code becomes Apache-2.0 two years after it is written.',
        source: 'https://docs.convex.dev/self-hosting',
        verifiedOn: '2026-11-30',
      },
      {
        claim: 'Free has hard caps of 0.5 GB of storage and 1,000,000 function calls a month.',
        source: 'https://docs.convex.dev/production/state/limits',
        verifiedOn: '2026-11-30',
      },
      {
        claim: 'Convex Professional is $25 per developer a month; Business and Enterprise have a $2,500 monthly minimum.',
        source: 'https://www.convex.dev/pricing',
        verifiedOn: '2026-11-30',
      },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    slug: 'backenly-vs-appwrite',
    competitor: 'Appwrite',
    category: 'Open-source backend platform',
    metaTitle: 'Backenly vs Appwrite: open-source backends compared',
    metaDescription:
      'Appwrite puts its own database API and site hosting in one platform. Backenly is PostgreSQL with SQL on every plan, and checks each change your agent makes.',
    positioning: 'One platform with its own database API and hosting, or PostgreSQL with SQL and checked agent changes.',
    headline: 'Backenly vs. Appwrite',
    intro:
      'Both are open-source backends with auth, storage, functions and realtime. Appwrite serves data through its own database API and also hosts your sites. Backenly is PostgreSQL you can query with SQL.',
    summary:
      'If you want the backend and the web app on one platform, Appwrite covers more. If you want SQL on every plan, a standard Postgres database, and agent changes checked and held for approval, choose Backenly.',
    architecture: [
      {
        heading: 'How data is reached',
        body: 'Appwrite’s TablesDB is read and written through its SDKs and REST API, not SQL. Backenly is PostgreSQL, open to SQL and any Postgres client.',
      },
      {
        heading: 'Agent changes',
        body: 'Appwrite’s MCP server asks the model for a reason with each change and logs it. Backenly holds destructive changes until a person approves.',
      },
      {
        heading: 'Hosting',
        body: 'Appwrite Sites hosts your web app beside the backend. Backenly runs the backend; the frontend lives wherever you choose.',
      },
    ],
    table: [
      {
        aspect: 'Database',
        competitor: 'TablesDB, DocumentsDB and VectorsDB through its API; managed PostgreSQL or MySQL on paid plans',
        backenly: 'PostgreSQL on every plan, with SQL, a REST API and an SDK',
        practical: 'On Appwrite, SQL means a separate managed database on a paid plan. On Backenly, every plan is PostgreSQL.',
      },
      {
        aspect: 'Agent access',
        competitor: 'Hosted MCP server with an OAuth sign-in; a local server for self-hosted Appwrite',
        backenly: 'Twenty-three advertised tools, hosted or local; destructive actions wait for a person',
        practical: 'Both connect the same agents, hosted or on your own servers.',
      },
      {
        aspect: 'Destructive changes',
        competitor: 'Each change needs confirm_write and a reason, shown in the Activity tab; clients may ask you first',
        backenly: 'A drop waits for a person’s approval before it runs',
        practical: 'Appwrite records why the agent changed something. Backenly stops a drop until a person says yes.',
      },
      {
        aspect: 'Rolling back a bad change',
        competitor: 'Database backups on Pro and Enterprise, restored as a new database',
        backenly: 'Restore that one change from History, checked first; anything that would touch later data waits for you',
        practical: 'Appwrite restores a copy beside the live database. Backenly rolls back one change in place.',
      },
      {
        aspect: 'Environments',
        competitor: 'Project environments in beta on Pro and Enterprise, up to 3, each with its own data, users and functions',
        backenly: 'Data branches, up to five active, picked by API key',
        practical: "Appwrite's environments copy more of the project. Backenly's branches cover data and the REST API.",
      },
      {
        aspect: 'Beyond the backend',
        competitor: 'Sites for web hosting and Messaging, beside auth, storage, functions and realtime',
        backenly: 'Auth, storage, functions and realtime; no hosting or messaging',
        practical: 'Appwrite covers more of the app. Backenly is the backend only.',
      },
      {
        aspect: 'License',
        competitor: 'BSD-3-Clause; self-hosted with Docker or a Helm chart',
        backenly: 'Apache-2.0, self-hostable',
        practical: 'Both are open source and run on your own servers.',
      },
      {
        aspect: 'Free plan',
        competitor: 'One organization and 2 projects sharing its resources; a project freezes at a limit',
        backenly: '1 live project and a 512 MB Postgres database; no credit card',
        practical: 'Appwrite’s free plan has two projects to Backenly’s one.',
      },
    ],
    competitorStrengths: [
      {
        title: 'Hosting included',
        body: 'Appwrite Sites deploys web apps from Git, each with its own URL, custom domains and environment variables, on the same platform as the backend.',
      },
      {
        title: 'Environments for the whole project',
        body: 'Project environments give staging or QA their own databases, storage, users, functions and sites, on Pro and Enterprise while in beta.',
      },
      {
        title: 'A reason on every agent change',
        body: 'Its MCP server asks the model for a reason with each change and shows it beside the change in the Activity tab.',
      },
      {
        title: 'A large community',
        body: 'The appwrite/appwrite repository has about 58,000 stars, so there are many answered questions and examples to start from.',
      },
    ],
    backenlyStrengths: [
      {
        title: 'SQL on every plan',
        body: 'Every project is PostgreSQL, open to SQL, any Postgres client and pg_dump, on the Free plan as well.',
      },
      {
        title: 'Drops wait for a person',
        body: 'An agent’s drop becomes an approval for a person instead of running.',
      },
      {
        title: 'Roll back one change',
        body: 'Every change is one entry in History. Restore it alone, in place, without restoring a backup.',
      },
      {
        title: 'Fixes without an agent',
        body: 'Checks run every minute on every plan, and a short list of safe fixes is applied without waiting for an agent session.',
      },
    ],
    chooseBackenlyWhen: [
      'You want SQL and a standard Postgres database on every plan.',
      'A coding agent works on your production backend and you want drops held for a person.',
      'You want to roll back one change without restoring a backup.',
    ],
    chooseCompetitorWhen: [
      'You want your web app hosted on the same platform as the backend.',
      'You want staging and QA environments with their own users, functions and sites.',
      'You want messaging in the same platform.',
    ],
    faq: [
      {
        q: 'Can I use SQL with Appwrite?',
        a: 'Not against TablesDB, which you read and write through Appwrite’s SDKs and REST API. On paid plans you can add a managed PostgreSQL or MySQL database with direct SQL access. Backenly is PostgreSQL on every plan.',
      },
      {
        q: 'Does Appwrite’s MCP server ask before changing things?',
        a: 'Each change needs confirm_write and a reason from the model, and clients that read its tool annotations ask you first. Appwrite documents no step on the server that waits for a person. Backenly holds a drop until a person approves it.',
      },
      {
        q: 'Are both open source?',
        a: 'Yes. Appwrite is BSD-3-Clause and Backenly is Apache-2.0, and both can be self-hosted.',
      },
    ],
    facts: [
      {
        claim:
          'Appwrite’s MCP server is hosted at mcp.appwrite.io and signs in with OAuth. Changes run through appwrite_call_write_tool, which needs confirm_write: true and a reason that appears beside the change in the project’s Activity tab; tool annotations let clients ask for approval before a change.',
        source: 'https://appwrite.io/docs/tooling/mcp',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Self-hosted Appwrite uses a local MCP server over stdio, with an API key you create with the scopes it needs.',
        source: 'https://appwrite.io/docs/advanced/self-hosting/mcp',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Appwrite Databases offers TablesDB, DocumentsDB and VectorsDB. TablesDB is read and written through the SDKs and REST API, not SQL. Managed PostgreSQL and MySQL with direct SQL access are on paid plans, from $10 a month.',
        source: 'https://appwrite.io/docs/products/databases',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Backups are on Appwrite Cloud for Pro and Enterprise. Pro gets a daily backup policy, a restore creates a database under a new name, and project environments have no backups of their own.',
        source: 'https://appwrite.io/docs/products/databases/backups',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Project environments are in beta on Appwrite Cloud, on Pro and Enterprise, with up to 3 per project. Each has its own databases, storage, users, functions, sites and settings.',
        source: 'https://appwrite.io/docs/advanced/environments',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Appwrite Sites deploys web apps from Git. Each site has its own URL and can use custom domains and environment variables.',
        source: 'https://appwrite.io/docs/products/sites',
        verifiedOn: '2026-11-30',
      },
      {
        claim: 'Each Appwrite Cloud account can have one organization and 2 projects on the Free plan, and Free resources are shared across projects.',
        source: 'https://appwrite.io/docs/advanced/platform/free',
        verifiedOn: '2026-11-30',
      },
      {
        claim: 'When a Free plan reaches a resource limit, the project freezes and the Appwrite Console runs in read-only mode.',
        source: 'https://appwrite.io/pricing',
        verifiedOn: '2026-11-30',
      },
      {
        claim: 'The appwrite/appwrite repository is BSD-3-Clause, with about 58,000 stars.',
        source: 'https://github.com/appwrite/appwrite',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Self-hosted Appwrite runs anywhere a Docker CLI runs, or on Kubernetes with the official Helm chart, and stores data in PostgreSQL by default.',
        source: 'https://appwrite.io/docs/advanced/self-hosting',
        verifiedOn: '2026-11-30',
      },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    slug: 'backenly-vs-insforge',
    competitor: 'InsForge',
    category: 'Open-source agent backend',
    metaTitle: 'Backenly vs InsForge: two backends for coding agents',
    metaDescription:
      'Both are open-source Postgres backends for coding agents. InsForge has more products. Backenly checks each change, holds destructive ones and can roll back one.',
    positioning: 'Both are open-source backends built for coding agents. They differ in what happens when the agent gets a change wrong.',
    headline: 'Backenly vs. InsForge',
    intro:
      'Both give a coding agent a Postgres backend over MCP and a CLI. The difference is what happens when the agent gets a change wrong, and who fixes problems after it leaves.',
    summary:
      'If you want the most products under one agent interface, InsForge has more of them. If you want each change checked, destructive calls held for a person and a way to roll back a single change, that is what Backenly is built around.',
    architecture: [
      {
        heading: 'Same starting point',
        body: 'Both run PostgreSQL with every table served as a REST API, plus auth, storage, realtime and functions, all reached by the agent over MCP.',
      },
      {
        heading: 'When a change is wrong',
        body: 'InsForge restores a backup, which replaces the database and loses data written since. Backenly restores that one change from History and keeps what the app wrote.',
      },
      {
        heading: 'After the agent leaves',
        body: "InsForge's advisor writes a fix for the agent to apply. Backenly applies a short list of safe fixes itself and holds the rest for you.",
      },
    ],
    table: [
      {
        aspect: 'Database',
        competitor: 'PostgreSQL; every table becomes a typed REST and SDK surface',
        backenly: 'PostgreSQL; every table is a REST API over PostgREST',
        practical: 'No real difference in the data layer.',
      },
      {
        aspect: 'Agent access',
        competitor: 'MCP server and CLI; write and admin actions need the admin API key',
        backenly: 'Twenty-three advertised tools; destructive actions wait for a person',
        practical: 'Both connect the same agents. Only Backenly parks a destructive call until a person approves it.',
      },
      {
        aspect: 'Raw SQL',
        competitor: 'run-raw-sql in strict mode with the admin key; system tables and auth.users blocked',
        backenly: 'Read-only SQL as a SELECT-only role; writes go through typed, checked actions',
        practical: 'InsForge lets the agent write any SQL with the admin key. Backenly lets it read any SQL and write only through checked actions.',
      },
      {
        aspect: 'Schema changes',
        competitor: 'Forward-only SQL migrations the CLI applies in a transaction',
        backenly: 'Each change checkpointed, applied and verified by Backenly, then recorded in History',
        practical: "On InsForge a migration that runs is done. On Backenly a change is done when Backenly's own checks pass.",
      },
      {
        aspect: 'Rolling back a bad change',
        competitor: 'Restore a backup: it replaces the database, takes the project offline and loses data created since',
        backenly: 'Restore that one change from History, checked first; anything that would touch later data waits for you',
        practical: 'A backup restore is all or nothing. Backenly rolls back one change and leaves the rest as it is.',
      },
      {
        aspect: 'Preview environments',
        competitor: 'Branches are child projects with their own Postgres, auth, storage and functions; two active per project',
        backenly: 'Data branches, up to five active, picked by API key',
        practical: "InsForge branches more of the backend. Backenly's cover data and the REST API; auth, functions and storage stay on main.",
      },
      {
        aspect: 'After launch',
        competitor: 'An advisor writes a remediation for each issue; the agent applies it',
        backenly: 'Checks every minute and applies a short list of safe fixes itself; risky ones wait for a person',
        practical: "InsForge's fixes need an agent session. Backenly's safe fixes do not.",
      },
      {
        aspect: 'Other products',
        competitor: 'Sites, a model gateway, messaging, payments and compute',
        backenly: 'None of these; provider integrations for Stripe, Resend, OpenAI, Anthropic and PostHog',
        practical: 'InsForge covers more of the stack. Backenly is the backend only.',
      },
      {
        aspect: 'License',
        competitor: 'Apache-2.0, self-hostable with Docker Compose',
        backenly: 'Apache-2.0, self-hostable',
        practical: 'The same on both. Neither locks you in.',
      },
      {
        aspect: 'Pricing',
        competitor: 'Free with a 500 MB database; Pro $25 a month, with metered usage above it',
        backenly: 'Pro is $25 a month; quotas are hard caps unless you set a spend limit',
        practical: 'The same starting price. Backenly bills nothing past $25 unless you set a limit.',
      },
    ],
    competitorStrengths: [
      {
        title: 'More products in one place',
        body: 'InsForge ships sites, a model gateway, messaging and payments behind the same MCP server and SDK. Backenly is the backend only.',
      },
      {
        title: 'Branches beyond the data',
        body: 'An InsForge branch copies Postgres, auth, storage and functions and merges back with a three-way diff. Backenly branches cover data and the REST API.',
      },
      {
        title: 'Settings as a config file',
        body: 'InsForge keeps auth, SMTP, storage and deployment settings in an insforge.toml that the agent plans and applies, so they can be reviewed in a pull request.',
      },
      {
        title: 'A larger community',
        body: "InsForge's repository has about 13,000 stars, and its site offers templates, so there are more worked examples to start from.",
      },
    ],
    backenlyStrengths: [
      {
        title: 'Destructive calls wait for a person',
        body: 'Dropping a table or column, deleting files or revoking a key is parked until a person approves that exact call, even when the agent sends the drop as SQL.',
      },
      {
        title: 'Roll back one change',
        body: 'Every change is one entry in History. Restore it alone or everything back to a point, without rewinding what the app wrote.',
      },
      {
        title: 'Checked by the platform',
        body: 'Backenly verifies each schema change against the live database: every reported step happened and row-level security was not weakened.',
      },
      {
        title: 'Fixes without an agent',
        body: 'Checks run every minute on every plan, and a short list of safe fixes is applied without waiting for an agent session.',
      },
    ],
    chooseBackenlyWhen: [
      'Your agent works on a production backend and you want destructive calls held for you.',
      'You want to roll back one bad change without restoring a backup.',
      'Nobody will start an agent session every time an advisor finds something.',
    ],
    chooseCompetitorWhen: [
      'You want hosting, a model gateway or payments in the same platform as the backend.',
      'You want branches that copy auth, storage and functions as well as data.',
      'You want backend settings in a config file that is reviewed in pull requests.',
    ],
    faq: [
      {
        q: 'Are both open source?',
        a: "Yes. Both platforms are Apache-2.0 and can be self-hosted. Backenly's SDK, CLI and MCP server are MIT.",
      },
      {
        q: 'Do both work with Claude Code and Cursor?',
        a: 'Yes. Both have an MCP server and a CLI, and both document setup for Claude Code, Cursor and other clients.',
      },
      {
        q: 'What happens if my agent drops a table?',
        a: "On InsForge, raw SQL runs with the admin key, and the documented way back is a backup restore, which replaces the whole database. On Backenly, a drop waits for a person, whether the agent sends it as SQL to apply_migration or asks backend_chat, and the dropped table's data is kept in the change's vault.",
      },
      {
        q: 'Which is cheaper?',
        a: "Both start at $0 and both Pro plans are $25 a month. InsForge meters usage above the plan; Backenly's quotas are hard caps unless you set a spend limit.",
      },
    ],
    facts: [
      {
        claim:
          'The InsForge MCP server exposes get-table-schema, run-raw-sql and bulk-upsert for the database, plus delete-bucket and delete-function among others. Write and admin actions require the admin API key; raw SQL runs in strict mode with system tables and auth.users blocked.',
        source: 'https://docs.insforge.dev/mcp-setup',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'InsForge migrations are timestamped SQL files applied forward-only by the CLI, each inside a transaction, recorded only on success.',
        source: 'https://docs.insforge.dev/core-concepts/database/migrations',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'Restoring an InsForge backup replaces the current database: the project goes offline during the restore, data created after the backup is lost, and the restore cannot be reversed. Backups cover the database only.',
        source: 'https://docs.insforge.dev/core-concepts/database/backups',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'An InsForge branch is a child project with its own Postgres, auth config, storage and edge functions, merged with a three-way diff or reset. Two active branches per parent project.',
        source: 'https://docs.insforge.dev/agent-native/branching',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          "InsForge's advisor scans for security, performance and health issues and writes a remediation for each; the agent fetches the findings and applies the fix itself.",
        source: 'https://docs.insforge.dev/agent-native/diagnostics',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'InsForge ships ten products behind one MCP server and SDK: Postgres, auth, storage, realtime, edge functions, a model gateway, sites, messaging, payments and compute.',
        source: 'https://docs.insforge.dev/products',
        verifiedOn: '2026-11-30',
      },
      {
        claim: 'InsForge manages auth, SMTP, storage and deployment settings from an insforge.toml with the CLI’s plan, apply and export workflow.',
        source: 'https://docs.insforge.dev/agent-native/config-as-code',
        verifiedOn: '2026-11-30',
      },
      {
        claim: 'The InsForge/InsForge repository is licensed Apache-2.0, with about 13,000 stars; self-hosting with Docker Compose is documented.',
        source: 'https://github.com/InsForge/InsForge',
        verifiedOn: '2026-11-30',
      },
      {
        claim:
          'InsForge Free is $0 with a 500 MB database and 50,000 monthly active users; free projects pause after a week of inactivity. Pro is $25 a month ($20 billed yearly), with usage above the plan billed per unit.',
        source: 'https://insforge.dev/pricing',
        verifiedOn: '2026-11-30',
      },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    slug: 'backenly-vs-no-code-builders',
    competitor: 'No-code app builders',
    nameInSentence: 'no-code app builders',
    category: 'Integrated visual builders',
    metaTitle: 'Backenly vs no-code app builders: a standalone backend',
    metaDescription:
      'Visual app builders keep the frontend and the backend in one system. Backenly is backend only: standard PostgreSQL and a REST API that any frontend can use.',
    positioning: 'One tool for screens and data, or a separate backend that any frontend can use.',
    headline: 'Backenly vs. no-code app builders',
    intro:
      'A visual builder keeps the screens and the data in one tool. Backenly is only the backend, so any frontend can use it.',
    summary:
      'Often it is not either-or. Many teams keep a builder for the screens and put the data in a backend they can query and take with them.',
    architecture: [
      {
        heading: 'One tool or two',
        body: 'A builder is quick because screens and data live in one tool. You can only build what that tool supports.',
      },
      {
        heading: 'A standard backend',
        body: 'Backenly is PostgreSQL and a REST API, so any frontend can use it and most developers already know it.',
      },
      {
        heading: 'Or use both',
        body: 'A builder that can call a REST API can use Backenly for real tables, sign-in and file storage instead of its own store.',
      },
    ],
    table: [
      {
        aspect: 'Scope',
        competitor: 'Screens, logic and data in one tool',
        backenly: 'Backend only: database, API, auth, storage, realtime',
        practical: 'Not substitutes. A builder replaces your whole stack; Backenly replaces the back half.',
      },
      {
        aspect: 'First working screen',
        competitor: 'Fast. Design and data live in the same place',
        backenly: 'Not provided. You bring or build the frontend',
        practical: 'To put something in front of users this week, a builder is quicker.',
      },
      {
        aspect: 'Frontend',
        competitor: "The builder's own editor",
        backenly: 'Any app that can make an HTTP request',
        practical: 'Matters when you need a second app, such as mobile, on the same data.',
      },
      {
        aspect: 'Database access',
        competitor: 'Depends on the product; usually through the builder',
        backenly: 'Standard PostgreSQL, open to SQL and any Postgres client',
        practical: 'Decides whether reports and one-off queries are easy or a support ticket.',
      },
      {
        aspect: 'API',
        competitor: 'Depends on the product',
        backenly: 'A documented REST API and a typed SDK',
        practical: 'Lets any tool, script or new hire work with your data unaided.',
      },
      {
        aspect: 'Access rules',
        competitor: "Set in the builder's own permissions",
        backenly: 'PostgreSQL grants and row-level security, in the database',
        practical: 'The rules sit in the database, so an app you add later does not need them rebuilt.',
      },
      {
        aspect: 'Handing to a developer',
        competitor: 'They work inside the builder',
        backenly: 'They get Postgres and REST, which they already know',
        practical: 'Matters the day you hire, or hand the project to someone else.',
      },
      {
        aspect: 'Leaving',
        competitor: 'Depends on the product; check its export before you commit',
        backenly: 'pg_dump, plus Apache-2.0 source you can self-host',
        practical: 'Worth checking on any platform before you build on it.',
      },
    ],
    competitorStrengths: [
      {
        title: 'One system instead of two',
        body: 'Screens, logic and data in one place, with no API to design and nothing to integrate. For a simple app that removes most of the work.',
      },
      {
        title: 'Fast to a working app',
        body: 'A good visual builder gets from idea to something people can use in hours. Backenly gives you no interface at all.',
      },
      {
        title: 'Usable without code',
        body: 'Someone who has never opened a terminal can use a builder. Backenly assumes a developer or a coding agent builds the frontend.',
      },
      {
        title: 'Hosting included',
        body: 'The builder hosts and serves the app it builds. With Backenly the backend is hosted, and where the frontend lives is up to you.',
      },
    ],
    backenlyStrengths: [
      {
        title: 'Data separate from the screens',
        body: 'Replacing or adding a frontend does not touch the backend. One API serves a web app, a mobile app and background jobs.',
      },
      {
        title: 'Standard PostgreSQL',
        body: 'Query it with SQL, connect any Postgres client, hire people who already know it, and export it with pg_dump.',
      },
      {
        title: 'Access rules in the database',
        body: 'Row-level security lives in the database, so an app you add later does not need the rules written again.',
      },
      {
        title: 'Works with the tools you use',
        body: 'A standard REST API and typed SDK let a visual or AI frontend tool work with real tables instead of a store of its own.',
      },
    ],
    chooseBackenlyWhen: [
      'You want your data to outlast whatever draws the screens today.',
      'You need more than one app on the same data, such as web and mobile.',
      'You want SQL access, a standard REST API, and a backend a developer can pick up without a tour.',
      'A coding agent or AI tool is building your frontend and needs a real backend.',
    ],
    chooseCompetitorWhen: [
      'You want a working app, not a backend, and you want it this week.',
      'Nobody on the project writes code, and no agent or developer will build the screens.',
      'The app fits easily inside what the builder supports.',
      'Having screens, data and hosting in one place matters more than a portable backend.',
    ],
    faq: [
      {
        q: 'Is Backenly a no-code tool?',
        a: 'Not in the usual sense. You do not write backend code, but there is no visual app builder. You get a real database and API, and someone still builds the frontend: you, a developer or a coding agent.',
      },
      {
        q: 'Can I use Backenly with a visual builder or an AI frontend tool?',
        a: 'Yes. Backenly has a standard REST API and a typed SDK, so any tool that can make an HTTP request or import a package can use your tables, sign-in and file storage.',
      },
      {
        q: 'Why add a second system instead of using one?',
        a: 'Often you should not. If the app fits inside a builder, one system is simpler. Separate them when you need a second app on the same data, SQL access, a frontend you may replace, or a backend you can take with you.',
      },
    ],
    facts: [],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    slug: 'backenly-vs-traditional-backend-development',
    competitor: 'Your own backend',
    nameInSentence: 'your own backend',
    category: 'Custom-built backends',
    metaTitle: 'Backenly vs building your own backend: what it covers',
    metaDescription:
      'A hand-built backend has no limits but costs engineering time to build and run. Backenly covers the common parts and checks them; design decisions stay yours.',
    positioning: 'Build every part yourself, or start from a platform that covers the common parts.',
    headline: 'Backenly vs. building your own backend',
    intro:
      'A hand-built backend has no limits, but you build and run all of it. Backenly covers the common parts. The design decisions stay yours.',
    summary:
      'Build it yourself when the backend is the product or needs something unusual. Otherwise a platform saves the repeated work, and the judgment stays with you.',
    architecture: [
      {
        heading: 'What a platform covers',
        body: 'The parts most products share: tables, an API, sign-in, access rules, files, change events and scheduled jobs.',
      },
      {
        heading: 'Where building wins',
        body: 'A hand-built backend can do anything. If the backend is your product, build it with your own engineers.',
      },
      {
        heading: 'The work after launch',
        body: 'Schema changes, monitoring and incidents continue after version one. Backenly checks the backend on a schedule and fixes a short list of safe problems.',
      },
    ],
    table: [
      {
        aspect: 'What it can do',
        competitor: 'Anything you can write',
        backenly: 'What the platform supports',
        practical: 'The most important row. If your needs fall outside the common shape, build.',
      },
      {
        aspect: 'Time to a working backend',
        competitor: 'Design, build, test, deploy',
        backenly: 'Describe it, review the plan, apply',
        practical: 'A platform is faster to start. The gap shrinks as your needs get unusual.',
      },
      {
        aspect: 'Expertise needed',
        competitor: 'Backend engineering: SQL, API design, auth and running it in production',
        backenly: 'Less implementation work; the judgment is still yours',
        practical: 'You still choose the data model and access rules. Backenly does not make those choices right.',
      },
      {
        aspect: 'Control',
        competitor: 'Complete. Every decision is yours',
        backenly: 'You direct it; defaults fill the gaps',
        practical: 'Full control pays off when you have firm views on the design.',
      },
      {
        aspect: 'Schema changes',
        competitor: 'Migrations you write, review and run',
        backenly: 'Every change recorded in one History, restorable on its own or back to a point',
        practical: 'Both work. One puts the review in your pull request, the other in the platform.',
      },
      {
        aspect: 'After launch',
        competitor: 'Your monitoring, alerts and on-call',
        backenly: 'Scheduled checks, a short list of safe fixes, approval for the rest',
        practical: 'It will not replace an experienced engineer. It keeps checking in weeks when nobody has time.',
      },
      {
        aspect: 'Portability',
        competitor: 'Complete. Your code, your servers',
        backenly: 'Standard PostgreSQL and REST, Apache-2.0, self-hostable',
        practical: 'No real difference. Neither route locks you in.',
      },
      {
        aspect: 'Cost',
        competitor: 'Engineering time, up front and ongoing',
        backenly: 'A subscription, plus your time directing it',
        practical: 'Which is cheaper depends on your team and needs. There is no general answer.',
      },
    ],
    competitorStrengths: [
      {
        title: 'No limit on what it can do',
        body: 'Unusual data models, specific performance needs, uncommon protocols and custom consistency rules are all possible when you write the code.',
      },
      {
        title: 'Every decision is yours',
        body: 'Where a platform applies a default, a hand-built system applies your choice. That is worth a lot when you have a firm view.',
      },
      {
        title: 'No platform to depend on',
        body: 'Your dependencies are the ones you chose, with no feature list to check and no roadmap to wait for.',
      },
      {
        title: 'Right when the backend is the product',
        body: 'If the backend itself is what you sell, its behavior is your edge, and your own engineers should build it.',
      },
    ],
    backenlyStrengths: [
      {
        title: 'The common parts are built',
        body: 'Tables, an API, sign-in, row access, file storage, change events and scheduled jobs are ready from the start.',
      },
      {
        title: 'One recorded path for changes',
        body: 'Every schema change takes one path, so the history, the restore point and the approval for destructive changes exist without relying on discipline.',
      },
      {
        title: 'Checks that run without you',
        body: 'Scheduled checks catch problems such as unindexed relation columns, bloated tables, policies that match nothing and an API that stopped answering.',
      },
      {
        title: 'A handover engineers understand',
        body: 'A new hire inherits PostgreSQL and REST, not a proprietary runtime. The handover is a schema and an API.',
      },
    ],
    chooseBackenlyWhen: [
      'Your backend supports your product rather than being it.',
      'You need relational data, sign-in, permissions, files, realtime and scheduled or event-driven work.',
      'You would rather spend engineering time on what makes your product different.',
      'You want routine checks to run on a schedule, not when someone remembers.',
    ],
    chooseCompetitorWhen: [
      'Your backend is your product, or how it behaves is what sets you apart.',
      'You need what a platform will not cover: unusual data models, tight latency budgets, uncommon protocols or custom consistency rules.',
      'You have backend engineers who want to own the system, and that ownership is an advantage.',
      'You want every architecture decision made on purpose, not by default.',
      'Regulatory, contract or company rules require an implementation you control end to end.',
    ],
    faq: [
      {
        q: 'Does Backenly mean I never think about the backend?',
        a: 'No. It builds and runs a common backend shape and fixes a short list of problems itself. You still decide the data model, whether a schema fits your product, and what the access rules are.',
      },
      {
        q: 'Can I hire a developer to extend a Backenly backend?',
        a: 'Yes. They get standard PostgreSQL and a REST API, and can work from the dashboard, the API or SQL directly. There is no proprietary runtime to learn first.',
      },
      {
        q: 'What if I need custom logic the platform does not cover?',
        a: 'Functions run on database events, HTTP requests or a schedule, which covers a lot of app logic. Past that there is a real limit, and a hand-built backend is the better choice.',
      },
      {
        q: 'Is it cheaper than hiring an engineer?',
        a: 'That depends on what you need and who is on your team, and a general figure would be made up. A platform is a subscription plus your time directing it. Building is engineering time, up front and ongoing.',
      },
    ],
    facts: [],
  },
]

export const COMPARISON_LIST: readonly ComparisonData[] = LIST

export const COMPARISONS: Record<string, ComparisonData> = Object.fromEntries(
  LIST.map((c) => [c.slug, c]),
)

/** Canonical slug list. The sitemap derives from this, never hand-maintained. */
export const COMPARISON_SLUGS: readonly string[] = LIST.map((c) => c.slug)

/** The headings every comparison page uses, shared by the page and its Markdown copy (./markdown.ts). */
export const COMPARISON_LABELS = {
  sideBySide: 'Side by side',
  sideBySideLede: 'What changes in practice, capability by capability.',
  pick: 'Which one to pick',
  chooseCompetitor: (name: string) => `Choose ${name} when`,
  chooseBackenly: 'Choose Backenly when',
  carries: 'What carries over',
  limits: 'What stays your work',
  faq: 'Common questions',
  sources: (competitor: string) => `Where the ${competitor} facts on this page come from`,
} as const

/** The words on /comparisons itself, shared by the page and its Markdown copy (./markdown.ts). */
export const COMPARISONS_INDEX = {
  title: 'Comparisons',
  lede: 'How Backenly compares with the main alternatives, including when to pick them instead.',
  pickTitle: 'Pick a comparison',
  pickBody: 'Each one says plainly when the other option is the better choice.',
  /** The last cell: the guide for readers who have no shortlist yet. */
  guide: {
    title: 'Choosing a backend platform',
    body: 'Six questions to ask any platform, this one included, and when to stay where you are.',
    note: 'Before you have a shortlist',
    href: '/alternatives',
  },
} as const
