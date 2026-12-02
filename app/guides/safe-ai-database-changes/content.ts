/**
 * The guide's facts, kept apart from its layout so they can be checked.
 *
 * Every table and step here restates the engine's own design
 * (docs/CHANGE_RECOVERY.md, lib/changes/) or the production acceptance record
 * (docs/maintenance-production-acceptance.md).
 * tests/unit/safe-changes-guide-conformance.spec.ts holds them to those
 * sources: the recovery-safety names to lib/changes/recovery.ts, the ladder's
 * rungs and the one that stays a person's to lib/autonomy/maintenance/step.ts,
 * and every figure quoted from the record to the record itself.
 */

export const GUIDE_PATH = '/guides/safe-ai-database-changes'

/** The guide's title and search description; the page and the home page's Markdown copy read them. */
export const TITLE = 'Safe database changes with AI coding agents'

export const DESCRIPTION =
  'How Backenly checkpoints, verifies and recovers the schema changes an AI agent makes, why some rollbacks need a person, and a production run of a column consolidation.'

/** The last real edit of this guide. Sitemap lastmod and the article's dateModified. */
export const GUIDE_UPDATED = '2026-11-30'

const GITHUB = 'https://github.com/backenly/backenly/blob/main'
export const SOURCES = {
  recoveryDesign: `${GITHUB}/docs/CHANGE_RECOVERY.md`,
  acceptanceRecord: `${GITHUB}/docs/maintenance-production-acceptance.md`,
  ledger: `${GITHUB}/lib/changes/ledger.ts`,
  verify: `${GITHUB}/lib/changes/verify.ts`,
  recovery: `${GITHUB}/lib/changes/recovery.ts`,
  preserve: `${GITHUB}/lib/changes/preserve.ts`,
  migrationParser: `${GITHUB}/lib/mcp/migration-parser.ts`,
  ladder: `${GITHUB}/lib/autonomy/maintenance/step.ts`,
  rollbackCapability: `${GITHUB}/lib/autonomy/maintenance/rollback-capability.ts`,
  evolutionEngine: 'https://github.com/backenly/backenly/tree/main/lib/evolution-engine',
} as const

export const AUTHORITIES = [
  {
    who: 'Your coding agent (MCP key)',
    may: 'Request changes, request a restore, read outcomes.',
    mayNot: 'Approve anything, skip or weaken verification, touch checkpoints or the audit trail, or change governance settings without a person.',
  },
  {
    who: 'Backenly',
    may: 'Take checkpoints, verify, recover a failed change when recovery is proven lossless, escalate.',
    mayNot: 'Recover when it cannot prove safety, or report success it has not verified.',
  },
  {
    who: 'A person (admin on the project)',
    may: 'Approve a risky restore, restore by hand, approve an agent’s request.',
    mayNot: '',
  },
]

export const CHANGE_STEPS = [
  {
    title: 'The agent sends SQL',
    body: '`apply_migration` parses the whole migration before anything runs, and refuses all of it if one statement cannot be mapped to a governed action. Each statement is then checked against the tables that exist. A `DROP TABLE` sent on its own is parked for a person instead of run, and a dropped column waits for one before production runs it; `TRUNCATE`, or a `DROP TABLE` inside a larger migration, is refused with `DESTRUCTIVE_REFUSED`.',
  },
  {
    title: 'Backenly takes a checkpoint',
    body: 'Under the project’s change lock, before the first statement, sized to the change’s risk (the table below). One change at a time per project: a second waits, then is refused.',
  },
  {
    title: 'The statements run',
    body: 'Execution stops at the first failure and the response lists what applied and what remains, so the agent can finish the job instead of replaying the lot.',
  },
  {
    title: 'Backenly verifies the result',
    body: 'Protected verification checks that each reported step really happened, that nothing disappeared as a side effect, that row-level security and API grants were not weakened, and that every touched table is still usable. The checks take nothing from the request: no argument an agent sends can skip or narrow them.',
  },
  {
    title: 'The change ends in a recorded state',
    body: '`healthy` when the checks confirm it. Recovered automatically when they contradict it and the way back is provably lossless. Otherwise it waits for a person in the approvals inbox. A check that could not run leaves the change `unverified`, which is never recovered automatically.',
  },
]

export const CHECKPOINTS = [
  { risk: 'Additive', example: 'Create a table, column, index or constraint', protection: 'A catalog restore point.' },
  {
    risk: 'Transforming',
    example: 'Rename, retype, change nullability or a default',
    protection: 'A restore point; a retype also keeps the original values and the values it produced.',
  },
  {
    risk: 'Destructive',
    example: 'Drop a table or a column',
    protection: 'A restore point, and the data moves into the change’s vault in the same transaction as the drop.',
  },
  {
    risk: 'Data rewrite',
    example: 'Backfill, normalise, split, cast with data',
    protection: 'A restore point, with the before and after images of the rewritten columns.',
  },
]

/** One row per value of lib/changes/recovery.ts `RecoverySafety`. */
export const RECOVERY_SAFETY = [
  {
    safety: 'lossless',
    meaning: 'No conflicts, no impact on data written since, and the proof passed.',
    who: 'Backenly automatically after a failed verification, or a person.',
  },
  {
    safety: 'needs_approval',
    meaning: 'The proof passed, but data written since the change would stop being available to the app.',
    who: 'A person, who sees exactly what and how many.',
  },
  {
    safety: 'blocked',
    meaning: 'A later change touched the same table, or the proof failed against today’s data.',
    who: 'Nobody, until the named cause is resolved.',
  },
  {
    safety: 'unavailable',
    meaning: 'The restore point expired, was purged, or failed its integrity check.',
    who: 'Nobody. The console does not offer it.',
  },
]

/** What a restore asks before it runs: would data written since stop being available? */
export const IMPACT_CASES = [
  'rows in a table the restore removes',
  'values in a column the restore removes, other than its default',
  'values updated since a retype or a data rewrite',
  'values that would not survive the reverse cast',
  'rows written since that the previous schema cannot hold, such as a restored NOT NULL column they have no value for',
]

/** The production run, as docs/maintenance-production-acceptance.md records it (2026-09-16). */
export const LADDER_RUN = [
  { rung: 'add_structure', outcome: 'Added sessions.lifecycle_state; the table’s oid unchanged; 80 rows preserved.' },
  { rung: 'carry_constraints', outcome: 'Derived the new column’s allowed values from status under upper(): ACTIVE, ARCHIVED, PENDING.' },
  { rung: 'dual_write', outcome: 'Installed a trigger that writes both columns.' },
  { rung: 'backfill', outcome: '80 rows updated in 1 batch, as a background job, through row-level security.' },
  { rung: 'verify', outcome: '80 compared, none disagreed.' },
  { rung: 'switch_readers', outcome: '9 Backenly-authored readers switched to the new column; 3 consumer classes cannot be enumerated and still read the old one.' },
  { rung: 'contract', outcome: 'Awaiting a person. Never executed by Backenly.' },
]

/** Byte-level evidence that rolling back the reader switch restored the original code. */
export const READER_HASHES = [
  { point: 'Before the switch', hash: 'a99ecbe4f30f8af4', reads: 'status' },
  { point: 'After the switch', hash: '020adfff944c0364', reads: 'lifecycle_state' },
  { point: 'After the rollback', hash: 'a99ecbe4f30f8af4', reads: 'status' },
]

export const NOT_AUTOMATED = [
  'Row data your application writes is not versioned; only data a change itself removed or rewrote is kept.',
  'A restore that crosses a later change to the same table is refused, not merged.',
  'A change interrupted by a crash is reconciled to “manual intervention required”, and a person decides.',
  'A restore that today’s rows would break, such as bringing back a constraint rows written since would violate, is never offered.',
  'Dropping the old column at the end of a restructuring is always a person’s step: Backenly cannot know that nothing outside it still reads the column.',
]

/*
 * The guide's own words around its tables. The page renders them with
 * guideProse() (`code` and [label](url) links, components/site/guide.tsx) and
 * the Markdown copy (./markdown.ts) prints them as they are, so the two cannot
 * say different things.
 */

/** The breadcrumb's label. */
export const CRUMB = 'Safe database changes'

/** The paragraph under the title. */
export const SUMMARY =
  'A coding agent can write a correct migration and still lose data: by dropping something it did not know was in use, or by rolling back a change after the app has written to it. This is how Backenly handles both, what it does on its own, and what it leaves to you.'

/** The note after the date under the summary. */
export const META_NOTE = 'Each section links the code it describes'

/** The closing line beside the sign-up button. */
export const CLOSE = 'One free project, no credit card. Connect your agent and ask it to change the schema.'

/** The sections, in order. The ids are the page's anchors and stay as they are, `undo` included. */
export const TOC = [
  { id: 'who', label: 'Who may do what' },
  { id: 'path', label: 'One change, step by step' },
  { id: 'checkpoints', label: 'Checkpoints' },
  { id: 'undo', label: 'Safe to reverse' },
  { id: 'case', label: 'In production' },
  { id: 'limits', label: 'What is not automated' },
  { id: 'next', label: 'Read next' },
] as const

export type SectionId = (typeof TOC)[number]['id']

/** A section's heading where it is longer than its rail label. */
export const HEADINGS: Partial<Record<SectionId, string>> = {
  checkpoints: 'Checkpoints, sized to the risk',
  undo: 'Reversible is not the same as safe to reverse',
  case: 'In production: consolidating a duplicated column',
}

export const WHO_INTRO =
  'Three authorities, never mixed. The agent asks, Backenly checks and records, and a person decides anything Backenly cannot prove safe.'

export const WHO_SOURCE = `Source: [docs/CHANGE_RECOVERY.md](${SOURCES.recoveryDesign})`

export const PATH_INTRO = `What happens between an agent calling \`apply_migration\` and the change counting as done. The code is [the migration parser](${SOURCES.migrationParser}), [the change ledger](${SOURCES.ledger}) and [protected verification](${SOURCES.verify}).`

export const CHECKPOINTS_INTRO = `Nothing a change removes is deleted. A dropped table or column moves into the change’s vault in the same transaction ([lib/changes/preserve.ts](${SOURCES.preserve})), and a destructive change runs only after a person approves it.`

/** "Reversible is not the same as safe to reverse": before the impact list, after it, and after the outcomes table. */
export const SAFE_TO_REVERSE = {
  before:
    'Putting the schema back is usually possible. Whether it is safe depends on what the application wrote since the change, so before any restore Backenly measures exactly that. A restore plan for “the state before change N” checks that every table the change touched still looks exactly as it left it, orders the reverse statements, measures the impact, and proves the statements in a transaction that is rolled back. The impact question is whether any data written since would stop being available to the app:',
  after: `Any impact at all makes the plan need a person, even though what would leave the app is kept in the restore’s own vault: kept is not the same as available. When the restore runs, Backenly locks the tables, measures again, and refuses if the impact is worse than what the person approved. The code is [lib/changes/recovery.ts](${SOURCES.recovery}).`,
  automatic:
    'Automatic recovery is the `lossless` row only, and only right after a change failed its verification. A recovery that fails stops: no retries, the evidence stays, and a person decides. While any change in the project waits for a person, Backenly takes no further automatic recovery action there.',
} as const

/** "In production": the case study's words, in the page's order. */
export const CASE = {
  intro:
    'Restructuring a live table is risky because the app keeps reading and writing it while the change runs. Backenly does it as an expand/contract ladder of separately reversible steps, and only with the owner’s consent, bound to the exact plan. On 16 September 2026 the ladder ran against a disposable project on Backenly’s production database. The table had `sessions.status` and a duplicate, `sessions.legacy_state`, over 80 rows; the ladder consolidated them onto a new `lifecycle_state`.',
  hashesHeading: 'Rolling back the switch restored the same bytes',
  hashesIntro:
    'Switching readers rewrites the functions that read the old column. The rollback put back the code recorded in the ledger, not regenerated code that happens to behave the same:',
  provedHeading: 'What it proved, and what it did not',
  proved: [
    'It proved the execution path: every gate, the background backfill, the reader switch and its rollback. It was not evidence about detection, since the finding was created for the exercise and labelled as such. Consent behaved as designed: each step changed the catalog, which changed the plan version, and an approval for the old version stopped applying.',
    'Three classes of consumer, such as clients that query the API or the database directly, cannot be enumerated, so they still read the old column. That is why the last step, dropping it, is always a person’s. The run also found seven silent defects, from a redaction regex that stopped working to five reads blind to row-level security, each caught by a gate or by a report contradicting itself.',
  ],
  record: `The full record, with plan and image ids: [docs/maintenance-production-acceptance.md](${SOURCES.acceptanceRecord}). The ladder’s steps: [lib/autonomy/maintenance/step.ts](${SOURCES.ladder}).`,
  todayHeading: 'Where it stands today',
  today: [
    `The rule got stricter after this run. Since 21 September, Backenly schedules a ladder only if it can roll back every step in the deployment it runs on, not merely describe how. The constraint step above cannot be rolled back yet, so this ladder is shown with that reason and not offered for approval until it can. The restructuring offered today consolidates a table’s fragmented access policies, and rolling it back puts back the exact policy set that was there before. The rule is [lib/autonomy/maintenance/rollback-capability.ts](${SOURCES.rollbackCapability}).`,
    `Since 25 October 2026, Backenly Cloud also offers a second kind of restructuring. When a group of columns has become a job of its own, such as refunds on an orders table, and keeping it there has a measured cost, Backenly rehearses moving it into a table of its own on a copy and asks you to approve the exact plan. Both tables are kept in step while the data is copied, so apps that use the old table keep working, and dropping the old columns is again a person’s step. The engine is [lib/evolution-engine](${SOURCES.evolutionEngine}), and [self-restructuring](/features/self-restructuring-schema) explains it without the code.`,
  ],
} as const

/** The guide's last section: where to go from here. */
export const READ_NEXT = [
  {
    href: '/mcp',
    meta: 'MCP server',
    title: 'What your agent can call',
    body: 'The tools, the install for each client, and what waits for you.',
  },
  {
    href: '/guides/roll-back-ai-agent-database-changes',
    meta: 'Guide',
    title: 'Roll back what an agent changed',
    body: 'Schema and rows roll back differently. What to do for each.',
  },
  {
    href: '/docs/autonomy',
    meta: 'Docs',
    title: 'Autonomy',
    body: 'What Backenly fixes on its own, and what waits for your approval.',
  },
  {
    href: '/guides/best-backend-for-claude-code',
    meta: 'Guide',
    title: 'Best backend for Claude Code',
    body: 'What to check before an agent writes to production.',
  },
] as const
