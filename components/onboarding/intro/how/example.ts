/**
 * The example the introduction's demo screens show, and every word on them
 * (round 3: round3-A.md §2, exact strings; DECISIONS-R3 R4-R7).
 *
 * The example is a task tracker built from one short request whose tables
 * match what the plates show, including the `notes` field the agent later
 * asks to delete. (Overview's FIRST_REQUEST asks for email sign-in too, which
 * an agent turns on straight on the live backend, protection.ts:26-35, so a
 * demo of it could not show the live backend holding still: R4.)
 *
 * Plain words first; the product's own label sits beside them where the
 * person will meet it later; technical detail (tool names, SQL) is behind a
 * toggle. No clock times: an example has none.
 *
 * Tool names, as an agent's calls are recorded (api_key_usage metadata.tool,
 * what Overview later shows as "First call"):
 *   branch          lib/mcp/catalog.ts:768; a create is recorded as `branch`
 *                   (app/api/mcp/tool/route.ts:168, callLabel = tool)
 *   apply_migration lib/mcp/catalog.ts:810; recorded as `apply_migration` (route.ts:583)
 *   branch.merge    the merge request (route.ts:1277)
 */

import type { HowBeat } from './beats'

/**
 * Each demo screen's headline and sentence, which the threshold renders above
 * the plate (DECISIONS-R3 ownership: Builder 1 renders them, Builder 2 owns
 * the words).
 */
export const HOW_COPY: Record<HowBeat, { headline: string; sentence: string }> = {
  build: {
    headline: 'Your agent builds on a preview copy.',
    sentence: 'Ask it for a feature and it builds on a copy of your backend (a branch). Your live backend stays as it was.',
  },
  approve: {
    headline: 'You decide when it goes live.',
    sentence: 'Your agent asks to make its copy live (a merge). The tables reach your live backend only when you approve.',
  },
  check: {
    headline: 'Then Backenly keeps it healthy.',
    sentence: 'Every minute it checks your backend, fixes what’s safe on its own and holds anything risky for you.',
  },
}

export const BRANCH = 'task-tracker'
export const TABLES = ['projects', 'tasks'] as const

export const PLATE_WORDS = {
  example: 'Example',
  project: 'Task tracker',
} as const

/** Build (R5). */
export const BUILD = {
  asked: 'You asked your agent',
  request: '“Add projects and tasks. A project has a name. A task belongs to a project and has a title and notes.”',
  agent: 'Your agent',
  showTools: 'Show tool calls',
  hideTools: 'Hide tool calls',
  work: [
    { words: 'Made a preview copy of your backend', tool: 'branch' },
    { words: 'Added the projects table', tool: 'apply_migration' },
    { words: 'Added the tasks table', tool: 'apply_migration' },
    { words: 'Asked you to make it live', tool: 'branch.merge', waiting: true },
  ],
  preview: 'Preview copy',
  made: 'Made just now',
  live: 'Live backend',
  noTables: 'No tables yet',
  liveNote: 'Gets the tables only when you approve.',
} as const

/** What the merge runs (merge-request.ts:83 lead; the branch's two migrations). */
export const STATEMENTS = [
  'CREATE TABLE projects (name text NOT NULL)',
  'CREATE TABLE tasks (project_id uuid REFERENCES projects, title text, notes text)',
] as const

/** Approve (R6). */
export const APPROVE = {
  asks: 'Your agent asks',
  title: 'Add projects and tasks to your live backend',
  /** The real card's title (merge-request.ts:74), with the branch name set as code. */
  label: { before: 'Merge preview branch "', code: BRANCH, after: '" into production' },
  when: 'Asked just now',
  summary: 'Adds 2 new tables, projects and tasks. Nothing that exists is changed.',
  /** STATEMENTS in plain words, shown until the person asks for the SQL (the same two tables, the same columns). */
  addsLead: 'What it adds',
  adds: [
    { table: 'projects', fields: 'a name for each project' },
    { table: 'tasks', fields: 'a title, notes and the project each task belongs to' },
  ],
  showSql: 'Show SQL',
  hideSql: 'Hide SQL',
  sqlLead: 'These statements will be applied to production, in order:',
  reject: 'Reject',
  approve: 'Approve & run',
  running: 'Running…',
  ran: 'Ran',
  ranNote: 'The tables are live.',
  hint: 'Approve the example to see what happens.',
  live: 'Live backend',
  noTables: 'No tables yet',
  tables: '2 tables: projects, tasks',
  history: 'History',
  record: 'Created projects and tasks',
  actor: 'You, approving your agent’s request',
  recordWhen: 'just now',
  steps: ['Saved a restore point', 'Added the tables', 'Checked that it worked'],
  undo: 'Undo this change',
  undoLimit: 'For 7 days on Free and 30 on Pro, while nothing else changes these tables.',
  after: 'That was the example. Yours will look the same.',
  rejected: 'Rejected. Your live backend didn’t change.',
  tryAgain: 'Try again',
} as const

/** Check (R7): the loop's words before and after its one example pass. */
export const CHECK = {
  autopilot: 'Autopilot',
  checking: 'Checking every minute',
  checked: 'Checked just now',
  /** Check, Find, Fix, Re-check: the approved words, then what this pass found. */
  before: ['Every minute', 'What broke', 'The safe ones', 'Every fix'],
  after: ['27 checks', '1 found', '1 applied', 'Confirmed'],
  fix: {
    title: 'Added a missing index to tasks',
    who: 'Backenly, on its own',
    applied: 'Applied',
    rechecked: 'Checked again: fixed',
  },
  held: {
    title: 'Delete the notes field from tasks',
    who: 'Asked by your agent',
    label: 'Drop column `notes` on `tasks`',
    waiting: 'Waiting on you',
    why: 'It would delete the notes, so it waits for you.',
  },
  never: 'Backenly never changes sign-in, deletes data or makes a change it can’t undo on its own.',
  limit: 'Checks start once something is live, like your first tables. They pause after 30 days with no traffic or changes.',
} as const

/** What the live region says after the person decides on the example (Approve). */
export const SPOKEN = {
  ran: 'Ran. The tables are live. History records one change: Created projects and tasks, by you, approving your agent’s request. Saved a restore point, added the tables, checked that it worked. Undo this change: for 7 days on Free and 30 on Pro, while nothing else changes these tables. That was the example. Yours will look the same.',
  rejected: 'Rejected. Your live backend didn’t change.',
} as const
