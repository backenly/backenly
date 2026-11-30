/**
 * The landing FAQ: the questions and answers components/landing-v8/FaqV8.tsx
 * renders and publishes as FAQPage structured data. A plain module, not the
 * client component, so server code (the home page's Markdown copy) reads the
 * strings themselves rather than a client reference.
 */
export const HOME_FAQ: { q: string; a: string }[] = [
  {
    q: 'How does my coding agent connect?',
    a: 'One command installs the Backenly MCP server for Claude Code, Cursor, Codex, Cline, or any MCP host. The key is scoped and revocable from your project dashboard. There is also a CLI (npx @backenly/cli) for schema, generated types, CI diffs, logs, and read-only SQL, and a canonical agent skill at backenly.com/skill.md.',
  },
  {
    q: 'What happens when the agent tries something destructive?',
    a: 'Dropping or emptying a table, dropping a column, deleting files and revoking keys do not run. Each parks as an approval request under “Waiting on you” in your dashboard, with the impact laid out (how many live rows, whether the data is recoverable), and waits for a person on the project to decide. The agent’s key can request and poll, never approve. Ordinary row inserts, updates and deletes run as normal.',
  },
  {
    q: 'Is this real production infrastructure, or a prototyping tool?',
    a: 'Real infrastructure: an isolated PostgreSQL schema per project, live REST endpoints, auth with per-project secrets, file storage, and realtime streams. Schema changes are read back from the live database before they count as done, and the autonomy loop keeps monitoring and repairing the backend after you ship.',
  },
  {
    // A non-breaking hyphen, so a phone never ends a line on "self-" (review of 2026-11-27).
    q: 'Is Backenly open source? Can I self‑host?',
    a: 'Yes. The entire platform is open source under Apache-2.0, including the autonomy engine, and the SDK, CLI, MCP server, and agent skill are MIT. Self-host everything on your own infrastructure, with your own Postgres. Or use Backenly Cloud, where we run the infrastructure and handle backups and upgrades. It is the same codebase either way, so you can move between the two.',
  },
  {
    q: 'How is this different from Supabase or Firebase?',
    a: 'Like Supabase, Backenly is open source, built on real PostgreSQL, and self-hostable. The difference is who operates it. Supabase and Firebase hand you excellent parts and leave the assembly, configuration, and upkeep to you. You are the operator. Backenly does not just generate resources; it manages backend change safely. Changes are planned, destructive ones wait for your approval, schema changes are read back from the live database, and a resident autonomy loop keeps fixing the running backend, with receipts, when no one is at the keyboard.',
  },
  {
    q: 'Am I locked in?',
    a: 'No. The contract is standard REST plus a typed SDK, and the database is standard PostgreSQL. Every plan, including Free, gets direct read-only and read-write connection strings (psql, TablePlus, any BI tool) and pg_dump exports that restore on any Postgres: RDS, Neon, your own server. And because the platform itself is open source, the exit path includes running Backenly on your own servers. Everything leaves with you, anytime.',
  },
  {
    q: 'What does it cost?',
    a: 'Self-hosting is free under Apache-2.0: you bring the servers, and an AI provider key (Claude or OpenAI) only for the features that use a model, such as the natural-language build tools. The self-healing fixes themselves are rule-based. On Backenly Cloud, the Free plan is genuinely free, with no credit card, and includes a real, permanent backend plus the self-healing loop every minute. Pro is $25/month and raises capacity, not the self-healing, which is never capped on any plan; Enterprise is custom. Driving the backend from your own coding agent through the typed MCP tools is never metered as AI, and autonomy is included on every Cloud tier.',
  },
  {
    q: 'If my agent does the building, what is the dashboard for?',
    a: 'Oversight. The dashboard is where you inspect every table, user, file, and function; approve or reject destructive requests under “Waiting on you”; read the agent journal and autonomy receipts; manage keys, teams, and branches; and restore earlier versions from restore points. Your agent operates; you stay in command.',
  },
]
