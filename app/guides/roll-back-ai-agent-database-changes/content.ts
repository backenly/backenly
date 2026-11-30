/**
 * /guides/roll-back-ai-agent-database-changes: every word the page renders,
 * and the Markdown copy reads the same data (./markdown.ts).
 *
 * Written for the question people search after an agent did something wrong:
 * how do I get back what it changed? The honest answer depends on what it
 * changed, so the guide separates schema from rows before anything else.
 *
 * Every Backenly fact here is held to the code by
 * tests/unit/rollback-guide-conformance.spec.ts: that `db_delete` is a real
 * DELETE, what a snapshot holds and who may restore one, how long restore
 * points last, what History covers. The general PostgreSQL methods link the
 * PostgreSQL manual.
 *
 * Inline syntax: `code` and [label](url), rendered by components/docs/rich.tsx
 * on the page and passed through as Markdown in the copy. Step bodies take
 * `code` only.
 */

import { ADVERTISED_TOOL_COUNT, READ_ONLY_TOOL_COUNT } from '@/app/mcp/data'
import { comparisonGroups } from '@/app/pricing/data'

export const GUIDE_PATH = '/guides/roll-back-ai-agent-database-changes'

/** The last real edit to this guide's content. */
export const GUIDE_UPDATED = '2026-11-30'

const GITHUB = 'https://github.com/backenly/backenly/blob/main'

/** The code and docs each Backenly statement restates, linked under its section. */
export const SOURCES = {
  rowTools: `${GITHUB}/lib/mcp/runtime-db.ts`,
  snapshots: `${GITHUB}/lib/services/workspace-backup.ts`,
  snapshotPanel: `${GITHUB}/components/database/DatabaseSnapshots.tsx`,
  history: `${GITHUB}/lib/changes/resources/core.ts`,
  restoreDocs: 'https://backenly.com/docs/agents/deploy.md',
  recoveryDesign: `${GITHUB}/docs/CHANGE_RECOVERY.md`,
  pitr: 'https://www.postgresql.org/docs/current/continuous-archiving.html',
  transactions: 'https://www.postgresql.org/docs/current/tutorial-transactions.html',
  pgDump: 'https://www.postgresql.org/docs/current/app-pgdump.html',
  triggers: 'https://www.postgresql.org/docs/current/plpgsql-trigger.html',
} as const

/** How long each plan keeps a change's restore point, as the pricing table states it. */
export function restorePointWindows(): { free: string; pro: string; enterprise: string } {
  const row = comparisonGroups(false)
    .flatMap((g) => g.rows)
    .find((r) => r.label === 'Schema change restore points kept')
  if (!row) throw new Error('pricing: no "Schema change restore points kept" row')
  const [free, pro, enterprise] = row.cells.map((c) => String(c))
  return { free, pro, enterprise }
}

const WINDOWS = restorePointWindows()

export const TITLE = 'How to roll back what an AI agent changed in your database'

export const DESCRIPTION =
  'Schema changes and row changes roll back differently. How to find what an AI agent changed, restore it, and what Backenly can and cannot bring back.'

export const CRUMB = 'Roll back AI agent changes'

export const SUMMARY =
  'A coding agent changes two different things: the schema (tables, columns, policies) and the rows in them. They roll back in different ways, and only schema changes can be rolled back one at a time. This guide covers both, on any PostgreSQL and on Backenly, and what to set up before the agent runs.'

export const CLOSE = 'One free project, no credit card. Take a snapshot, connect your agent, and see what waits for your approval.'

/** The meta line beside the date. */
export const META_NOTE = 'Each Backenly fact links the code it describes'

/** The sub-heading over the selective restore, in "Roll back rows". */
export const SELECTIVE_HEADING = 'Only the rows the agent touched'

/** The sections, in order: the headings and the "On this page" rail. */
export const TOC = [
  { id: 'first', label: 'Find out what changed' },
  { id: 'schema', label: 'Roll back a schema change' },
  { id: 'data', label: 'Roll back rows' },
  { id: 'before', label: 'Before the agent runs' },
  { id: 'limits', label: 'What cannot come back' },
  { id: 'next', label: 'Read next' },
] as const

export type SectionId = (typeof TOC)[number]['id']

/** A section's heading where it is longer than its rail label. */
export const HEADINGS: Partial<Record<SectionId, string>> = {
  first: 'First, find out what changed',
  data: 'Roll back rows the agent wrote or deleted',
  limits: 'What Backenly cannot bring back',
}

/* ── First, find out what changed ─────────────────────────────────────── */

export const FIRST_INTRO =
  'Decide which kind of change it was before you roll anything back. Rolling back a schema change does not bring back rows the agent deleted, and restoring rows from a backup does not remove a column the agent added.'

export const KINDS = {
  caption: 'The three kinds of change an agent makes, and where each is recorded',
  columns: ['What the agent did', 'Kind', 'Where it is recorded'],
  rows: [
    [
      'Created or dropped a table or a column, changed a type, an index or a row-level security policy',
      'Schema',
      'On Backenly, History: who made it, what it did, whether it was verified and whether the state before it can be restored. On plain PostgreSQL, the migration it ran, if it ran one.',
    ],
    [
      'Changed auth settings, a storage bucket, a function, a webhook, an environment variable, a key, an integration, an allowed origin or an allowed database address',
      'Configuration',
      'On Backenly, History, next to the schema changes.',
    ],
    [
      'Inserted, updated or deleted rows',
      'Data',
      'No copy of the rows is kept by default, on Backenly or on PostgreSQL. The agent’s tool calls and what they returned are the record: `db_delete` answers with how many rows it deleted.',
    ],
  ],
} as const

/* ── Roll back a schema change ────────────────────────────────────────── */

export const SCHEMA_GENERAL = [
  'On plain PostgreSQL a committed schema change is permanent. Inside an open transaction, `ROLLBACK` discards it ([PostgreSQL: transactions](https://www.postgresql.org/docs/current/tutorial-transactions.html)); after `COMMIT`, it rolls back only if someone wrote the reverse, as a down migration or by hand. A dropped table is gone with its rows unless a backup has it.',
  'On Backenly, every schema change made through Backenly is an entry in the project’s History with a restore point. You can restore the state before one change, or everything back to a point, which restores each later change newest first. A dropped table or column is moved into the change’s vault in the same transaction rather than deleted, so restoring the state before the drop brings it back with its rows.',
]

export const SCHEMA_STEPS = [
  {
    title: 'Ask for the restore',
    body: 'Your agent calls `deploy { action: "revert_change", changeId }`. In the console, open the change in History and choose Undo this change, or choose Restore to this point to restore everything after it. An agent can ask for a restore; only a person can approve one.',
  },
  {
    title: 'Backenly measures it first',
    body: 'It checks that the tables the change touched still look as it left them, orders the reverse statements, and measures what the restore would do to data your app wrote since. A restore that cannot work, because a later change touched the same tables or the restore point has expired, is answered at once.',
  },
  {
    title: 'A person approves exactly that',
    body: 'If restoring would set aside data written since, the request says exactly what, and the person approves that and nothing else.',
  },
  {
    title: 'It runs, then it is verified',
    body: 'The reverse statements run, and the result is checked against the live database.',
  },
]

export const SCHEMA_NOTES = [
  `Restore points are kept for ${WINDOWS.free} on Free, ${WINDOWS.pro} on Pro and ${WINDOWS.enterprise} on Enterprise. After that, the state before a change cannot be restored from History.`,
  'A History restore never rewinds data your app wrote after the change.',
  'A change that rewrote values in place, such as a type change, keeps both the old and the new value. A restore puts the old value back only on rows that still hold the changed one, and leaves rows written since as they are.',
  'Configuration changes restore from History the same way, except that a revoked key never comes back.',
]

/* ── Roll back rows ───────────────────────────────────────────────────── */

export const DATA_GENERAL =
  'PostgreSQL has no command that reverses a committed row change. There are three ways back, and each has to be in place before the mistake:'

export const DATA_METHODS = [
  {
    title: 'Point-in-time recovery',
    body: 'With continuous WAL archiving on, the whole database cluster can be restored to a moment just before the mistake ([PostgreSQL: PITR](https://www.postgresql.org/docs/current/continuous-archiving.html)). Everything written after that moment is lost unless you copy it out first.',
  },
  {
    title: 'A backup restored beside production',
    body: 'Load the last good backup into a separate database ([PostgreSQL: pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html)), then copy back only the rows the agent removed or changed, with `INSERT ... SELECT` or `UPDATE ... FROM`. It takes longer, and it keeps every other write made since the backup.',
  },
  {
    title: 'A history table',
    body: 'A trigger that copies each old row into an audit table before it changes keeps the previous values to copy back ([PostgreSQL: trigger functions](https://www.postgresql.org/docs/current/plpgsql-trigger.html)). It records only what happens after you add it.',
  },
]

export const DATA_BACKENLY =
  'On Backenly the agent’s row tools write straight to the table. `db_delete` runs a real `DELETE`, and History keeps no copy of rows. Rows come back from a database snapshot:'

export const SNAPSHOT_FACTS = [
  'A snapshot is taken every day, and whenever you choose: Database → Snapshots → Take snapshot.',
  'Snapshots are kept for 7 days, and the two most recent are kept whatever their age.',
  'Restoring one replaces every table in the project with the snapshot. Rows written since are not kept. The live schema is set aside first, so a restore that fails leaves today’s data in place.',
  'Only a project admin can restore a snapshot, and never through an AI action.',
  'A snapshot holds the project’s tables, rows, indexes, constraints and row-level security policies. It does not hold storage files, keys, settings or function code.',
]

export const SELECTIVE_INTRO =
  'A snapshot restore takes the whole project back. To bring back only the rows the agent touched and keep everything written since, you need a copy from before the mistake outside the project:'

export const SELECTIVE_STEPS = [
  {
    title: 'Export a copy before the task',
    body: 'An owner or admin downloads a full backup from Postgres on the Connect page: a standard `pg_dump` `.sql` file that restores on any PostgreSQL.',
  },
  {
    title: 'Load it into a scratch database',
    body: 'On your own machine: `psql "<scratch database URL>" -f <backup>.sql`.',
  },
  {
    title: 'Copy back what was lost',
    body: 'Query the scratch copy for the rows the agent deleted or changed, then write them back through the REST API or over a read-write connection, which a person arms in the dashboard.',
  },
]

/* ── Before the agent runs ────────────────────────────────────────────── */

export const BEFORE = [
  {
    title: 'Take a snapshot first',
    body: 'A snapshot from a minute before a risky task loses a minute of writes if you restore it; last night’s loses a day. Export a full backup too if you may want only some rows back.',
  },
  {
    title: 'Give questions a read-only key',
    body: `A read-only key sees ${READ_ONLY_TOOL_COUNT} of the ${ADVERTISED_TOOL_COUNT} tools, and a write called anyway is refused with \`READ_ONLY_KEY\`. The agent cannot upgrade its own key.`,
  },
  {
    title: 'Let destructive changes wait for you',
    body: 'Dropping or emptying a table, dropping a column, deleting files and revoking keys do not run on an agent’s say-so: each waits for a person’s approval, including a `DROP TABLE` the agent sends as SQL. `apply_migration` refuses `TRUNCATE` and a `DROP TABLE` inside a larger migration.',
  },
  {
    title: 'No table-wide writes',
    body: '`db_update` and `db_delete` refuse an empty filter, so there is no update or delete of every row in one call.',
  },
  {
    title: 'Prefer a soft delete',
    body: 'Every table Backenly creates has a `deleted_at` column. An agent told to set it instead of deleting keeps the row, and clearing it brings the row back.',
  },
  {
    title: 'Build on a branch',
    body: 'On Backenly Cloud a preview branch is a copy of the schema, empty unless you copy the data too, where the agent builds and tests before you merge. Branches are in beta.',
  },
]

/* ── What Backenly cannot bring back ──────────────────────────────────── */

export const LIMITS = [
  'Rows one call at a time. There is no per-row history: rows come back with a whole-project snapshot, or selectively from a backup you exported before.',
  `Anything older than its window: snapshots after 7 days, restore points after ${WINDOWS.free}, ${WINDOWS.pro} or ${WINDOWS.enterprise}, by plan.`,
  'Storage files, keys and settings from a snapshot. Configuration restores from History instead, and a revoked key never comes back.',
]

/* ── Read next ────────────────────────────────────────────────────────── */

export const READ_NEXT = [
  {
    href: '/guides/safe-ai-database-changes',
    meta: 'Guide',
    title: 'Safe database changes with AI agents',
    body: 'How a schema change is checked, applied and restored, with a production run.',
  },
  {
    href: '/features/undo-and-rollback',
    meta: 'Feature',
    title: 'Rollback for agent changes',
    body: 'One History for the schema and configuration, and what a restore keeps.',
  },
  {
    href: '/docs/deploy',
    meta: 'Docs',
    title: 'Deploy and rollback',
    body: 'Numbered versions of your backend, and rolling back to an earlier one.',
  },
  {
    href: '/docs/database',
    meta: 'Docs',
    title: 'Database',
    body: 'Tables, the REST API, row-level security and how schema changes apply.',
  },
] as const
