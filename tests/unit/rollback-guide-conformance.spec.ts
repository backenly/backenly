/**
 * /guides/roll-back-ai-agent-database-changes says what can and cannot be
 * brought back after an agent's change. A reader acts on it after something
 * went wrong, so every Backenly statement is held here to the code or the doc
 * it restates, and fails the moment that changes:
 *
 *   row tools          lib/mcp/runtime-db.ts (a real DELETE, no empty filter)
 *   what History holds lib/changes/resources/core.ts, the change ledger
 *   restores           public/docs/agents/deploy.md, components/changes/*
 *   the vault          lib/changes/preserve.ts
 *   snapshots          lib/services/workspace-backup.ts, the backup route, the panel
 *   exports            components/connect/DirectDatabasePanel.tsx
 *   restore windows    app/pricing/data.ts (the pricing table)
 *   before the agent   the catalog, the approval gate, the docs
 */

import fs from 'fs'
import path from 'path'
import { RESOURCE_ORDER } from '@/lib/changes/resources/core'
import { buildCatalog } from '@/lib/mcp/catalog'
import { DESTRUCTIVE_TOOLS } from '@/lib/ai/brain/tools'
import { ADVERTISED_TOOL_COUNT, READ_ONLY_TOOL_COUNT } from '@/app/mcp/data'
import * as guide from '@/app/guides/roll-back-ai-agent-database-changes/content'

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8')

/** Every string the guide renders, for "does the guide say this" checks. */
const ALL = JSON.stringify(guide)

describe('what the guide says about rows', () => {
  const runtime = read('lib/mcp/runtime-db.ts')
  const dbDelete = runtime.slice(runtime.indexOf('export async function dbDelete'))

  it('calls db_delete a real DELETE, because it is one', () => {
    expect(dbDelete).toContain('DELETE FROM "${schema}"."${table}"')
    expect(dbDelete.slice(0, dbDelete.indexOf('\n}\n'))).not.toContain('deleted_at')
    expect(guide.DATA_BACKENLY).toContain('`db_delete` runs a real `DELETE`')
  })

  it('says History keeps no copy of rows: the row tools never enter the change ledger', () => {
    expect(runtime).not.toMatch(/withGovernedChange|from '@\/lib\/changes\/ledger'/)
    expect(read('app/api/mcp/tool/route.ts')).toContain('db_query: dbQuery, db_insert: dbInsert, db_update: dbUpdate, db_delete: dbDelete')
    expect(guide.DATA_BACKENLY).toContain('History keeps no copy of rows')
  })

  it('says db_update and db_delete refuse an empty filter', () => {
    expect(runtime).toContain('(refusing table-wide UPDATE)')
    expect(runtime).toContain('(refusing table-wide DELETE)')
    expect(ALL).toContain('`db_update` and `db_delete` refuse an empty filter')
  })

  it('names the soft-delete column every Backenly table gets', () => {
    expect(read('public/docs/agents/database.md')).toContain('`"deleted_at"` (snake_case, soft delete)')
    expect(ALL).toContain('Every table Backenly creates has a `deleted_at` column')
  })
})

describe('what the guide says History holds and restores', () => {
  it('lists every kind of configuration History records', () => {
    const words: Record<string, string> = {
      auth: 'auth settings',
      storage: 'storage bucket',
      functions: 'a function',
      webhooks: 'a webhook',
      env: 'environment variable',
      keys: 'a key',
      integrations: 'an integration',
      frontends: 'an allowed origin',
      addresses: 'an allowed database address',
    }
    expect([...RESOURCE_ORDER].sort()).toEqual(Object.keys(words).sort())
    const configuration = guide.KINDS.rows.find((r) => r[1] === 'Configuration')![0]
    for (const part of RESOURCE_ORDER) expect([part, configuration.includes(words[part])]).toEqual([part, true])
  })

  it('describes a restore as the agent docs do: requested by the agent, approved by a person, refused at once when impossible', () => {
    const deploy = read('public/docs/agents/deploy.md')
    expect(deploy).toContain('`revert_change { changeId }` asks for the state before one change to be restored. It waits for a human; you can request a restore, never approve one.')
    expect(deploy).toContain('a later change touched the same tables, its restore point expired')
    expect(deploy).toContain('one that would set aside data written since says exactly what, and the person approves exactly that')
    expect(ALL).toContain('`deploy { action: \\"revert_change\\", changeId }`')
    expect(ALL).toContain('An agent can ask for a restore; only a person can approve one.')
  })

  it('names the console actions by their labels', () => {
    const history = read('components/changes/ChangeHistory.tsx')
    expect(history).toContain("label: 'Undo this change'")
    expect(history).toContain('"Restore to this point"')
    expect(ALL).toContain('choose Undo this change, or choose Restore to this point')
  })

  it('says a dropped table or column waits in the change’s vault, and values rewritten in place keep both images', () => {
    // The header comment, with its line breaks and leading asterisks folded into spaces.
    const preserve = read('lib/changes/preserve.ts').replace(/\n \* ?/g, ' ')
    expect(preserve).toContain('move the data into the change\'s vault instead, in the same transaction as the destructive statement')
    expect(preserve).toContain('Restoring the state before the change brings it back.')
    expect(preserve).toContain('A restore puts the original back only on rows whose value is still what the change produced')
    expect(ALL).toContain('moved into the change’s vault in the same transaction rather than deleted')
    expect(ALL).toContain('A restore puts the old value back only on rows that still hold the changed one')
  })

  it('gives the restore windows the pricing table states', () => {
    expect(guide.restorePointWindows()).toEqual({ free: '7 days', pro: '30 days', enterprise: '90 days' })
    expect(guide.SCHEMA_NOTES[0]).toContain('7 days on Free, 30 days on Pro and 90 days on Enterprise')
  })

  it('says History never rewinds the app’s data and a revoked key never comes back, as llms.txt does', () => {
    const llms = read('public/llms.txt')
    expect(llms).toContain('Data the app wrote is never rewound')
    expect(llms).toContain('a revoked key never comes back')
    expect(ALL).toContain('never rewinds data your app wrote')
    expect(ALL).toContain('a revoked key never comes back')
  })
})

describe('what the guide says about snapshots and exports', () => {
  const backup = read('lib/services/workspace-backup.ts')
  const panel = read('components/database/DatabaseSnapshots.tsx')

  it('gives the retention the snapshot service keeps', () => {
    expect(backup).toContain('const RETENTION_DAYS = 7')
    expect(backup).toContain('const MIN_RETAINED_PER_PROJECT = 2')
    expect(ALL).toContain('Snapshots are kept for 7 days, and the two most recent are kept whatever their age.')
  })

  it('says only a project admin restores one, never an AI action', () => {
    expect(backup).toContain('Restore by a project admin from Database → Snapshots (never from an AI action)')
    expect(read('app/api/projects/[id]/backup/route.ts')).toContain("{ floor: 'administer' }")
    expect(ALL).toContain('Only a project admin can restore a snapshot, and never through an AI action.')
  })

  it('describes the restore as the confirmation does', () => {
    expect(panel).toContain('Take snapshot')
    expect(panel).toContain('Rows written since then are not kept. The live schema is set aside first, so a restore that fails leaves today')
    expect(ALL).toContain('Rows written since are not kept. The live schema is set aside first, so a restore that fails leaves today’s data in place.')
  })

  it('says what a snapshot holds and leaves out, as the panel does', () => {
    expect(panel).toContain('Tables, rows, indexes, constraints and RLS policies, end users included. Not files, keys, settings or function code.')
    expect(ALL).toContain('It does not hold storage files, keys, settings or function code.')
  })

  it('points a selective restore at the full backup the Connect page exports', () => {
    const exportPanel = read('components/connect/DirectDatabasePanel.tsx')
    expect(exportPanel).toContain('[Full backup (.sql)]')
    expect(exportPanel).toContain('Standard pg_dump. Restores on any Postgres.')
    expect(exportPanel).toContain('Only owners and admins can see database logins and download backups.')
    expect(ALL).toContain('An owner or admin downloads a full backup from Postgres on the Connect page')
    // The old snapshots themselves are not downloadable from the panel, so the guide never says they are.
    expect(panel).toContain('To download a copy, use')
    expect(ALL).not.toMatch(/download(s)? (a|the) snapshot/i)
  })
})

describe('what the guide says to set up before the agent runs', () => {
  it('counts the tools a read-only key sees, from the catalog', () => {
    expect(ADVERTISED_TOOL_COUNT).toBe(buildCatalog().length)
    expect(READ_ONLY_TOOL_COUNT).toBe(buildCatalog({ readOnly: true }).length)
    expect(ALL).toContain(`A read-only key sees ${READ_ONLY_TOOL_COUNT} of the ${ADVERTISED_TOOL_COUNT} tools`)
    expect(read('lib/mcp/guard.ts')).toContain("code: 'READ_ONLY_KEY'")
  })

  it('names destructive actions the approval gate really holds', () => {
    for (const tool of ['drop_table', 'truncate_table', 'drop_column', 'delete_file'] as const) {
      expect([tool, DESTRUCTIVE_TOOLS.has(tool)]).toEqual([tool, true])
    }
    // A DROP TABLE sent on its own is queued for a person (tests/unit/drop-copy-truth.spec.ts holds the code).
    expect(read('lib/mcp/migration-parser.ts')).toContain("'DESTRUCTIVE_REFUSED'")
    expect(read('app/api/mcp/tool/route.ts')).toContain('if (asked.drop) return withCors(await parkTableDrop(')
    expect(ALL).toContain('including a `DROP TABLE` the agent sends as SQL')
    expect(ALL).toContain('`apply_migration` refuses `TRUNCATE` and a `DROP TABLE` inside a larger migration')
  })

  it('describes branches as the docs do: a schema copy, empty unless the data is copied, in beta on Cloud', () => {
    const docs = read('app/docs/content.ts')
    expect(docs).toContain('It starts empty unless you choose to copy the data too.')
    expect(docs).toContain('Branches are in beta and available on Backenly Cloud.')
    expect(ALL).toContain('empty unless you copy the data too')
    expect(ALL).toContain('Branches are in beta.')
  })
})

describe('the guide’s sources', () => {
  it('link files that exist in this repository', () => {
    const prefix = 'https://github.com/backenly/backenly/blob/main/'
    for (const url of Object.values(guide.SOURCES).filter((u) => u.startsWith(prefix))) {
      expect([url, fs.existsSync(path.join(process.cwd(), url.slice(prefix.length)))]).toEqual([url, true])
    }
  })

  it('link the PostgreSQL manual for the general methods', () => {
    for (const url of [guide.SOURCES.pitr, guide.SOURCES.transactions, guide.SOURCES.pgDump, guide.SOURCES.triggers]) {
      expect(url).toMatch(/^https:\/\/www\.postgresql\.org\/docs\/current\/[a-z-]+\.html$/)
      expect(ALL).toContain(url)
    }
  })

  it('uses “roll back”, not “undo”, in its own words', () => {
    // The console's button is quoted by its label, Undo this change, and the
    // feature page keeps its indexed slug; nothing else says undo.
    const own = ALL.replace(/Undo this change/g, '').replace(/\/features\/undo-and-rollback/g, '')
    expect(own).not.toMatch(/\bundo\b/i)
  })
})
