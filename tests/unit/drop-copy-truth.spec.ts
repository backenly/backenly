/**
 * What the site says happens when an agent drops something.
 *
 * Since #901 a `DROP TABLE` sent to apply_migration on its own is no longer
 * refused: the MCP route queues it for a person, with no model in between. A
 * dropped column is held for a person before production runs it. TRUNCATE,
 * and a DROP TABLE among a migration's other statements, are still refused
 * with DESTRUCTIVE_REFUSED. Discarding a preview branch runs at once.
 *
 * Several pages said "apply_migration refuses DROP statements outright" for a
 * day after that changed, and /mcp said discarding a branch waits for a person.
 * This file holds each page's sentence to the code it restates:
 *
 *   lone DROP TABLE    lib/mcp/migration-parser.ts loneTableDrop, app/api/mcp/tool/route.ts
 *   dropped column     lib/mcp/apply-migration.ts REVIEWED_BEFORE_PRODUCTION
 *   refusals           lib/mcp/migration-parser.ts DESTRUCTIVE_REFUSED
 *   approvals          lib/ai/brain/tools.ts DESTRUCTIVE_TOOLS
 *   branch discard     lib/mcp/catalog.ts
 */

import fs from 'fs'
import path from 'path'
import { loneTableDrop, MigrationParseError, parseMigration } from '@/lib/mcp/migration-parser'
import { DESTRUCTIVE_TOOLS } from '@/lib/ai/brain/tools'
import { FAQ as MCP_FAQ, MCP_PAGE } from '@/app/mcp/data'

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8')

/** The code apply_migration's parser refuses a migration with, or "parsed". */
function refusal(sql: string): string {
  try {
    parseMigration(sql)
  } catch (e) {
    return (e as MigrationParseError).code
  }
  return 'parsed'
}

const PAGES = {
  mcp: 'app/mcp/data.ts',
  agents: 'app/agents/data.ts',
  safeChanges: 'app/guides/safe-ai-database-changes/content.ts',
  rollback: 'app/guides/roll-back-ai-agent-database-changes/content.ts',
} as const

describe('what the code does with a drop', () => {
  it('queues a DROP TABLE sent on its own for a person, with no model in between', () => {
    expect(loneTableDrop('DROP TABLE reviews')).toEqual({ tableName: 'reviews', ifExists: false })
    expect(read('app/api/mcp/tool/route.ts')).toContain('if (asked.drop) return withCors(await parkTableDrop(')
  })

  it('holds a dropped column for a person before production runs it', () => {
    expect(parseMigration('ALTER TABLE reviews DROP COLUMN body').map((p) => p.tool)).toEqual(['drop_column'])
    expect(read('lib/mcp/apply-migration.ts')).toMatch(/REVIEWED_BEFORE_PRODUCTION = new Set\(\[[^\]]*'drop_column'/)
  })

  it('refuses TRUNCATE, and a DROP TABLE among other statements', () => {
    for (const sql of ['TRUNCATE reviews', 'CREATE TABLE t (x text); DROP TABLE reviews']) {
      expect([sql, loneTableDrop(sql), refusal(sql)]).toEqual([sql, null, 'DESTRUCTIVE_REFUSED'])
    }
  })

  it('parks the destructive calls backend_chat makes', () => {
    for (const tool of ['drop_table', 'truncate_table', 'drop_column', 'delete_file'] as const) {
      expect([tool, DESTRUCTIVE_TOOLS.has(tool)]).toEqual([tool, true])
    }
  })

  it('discards a preview branch at once', () => {
    expect(read('lib/mcp/catalog.ts')).toContain("drops the branch, its rows and keys at once; no approval")
    expect(DESTRUCTIVE_TOOLS.has('discard_branch' as never)).toBe(false)
  })
})

describe('what the pages say about it', () => {
  it('/mcp answers the drop question and describes approvals as the code does', () => {
    const answer = MCP_FAQ.find((f) => /drop a table/.test(f.q))!.a
    expect(answer).toContain('A DROP TABLE sent to apply_migration on its own waits for a person’s approval')
    expect(answer).toContain('TRUNCATE or a DROP TABLE inside a larger migration is refused with DESTRUCTIVE_REFUSED')
    expect(MCP_PAGE.approvals.lede).toContain('whether the agent sends the SQL to `apply_migration` or asks `backend_chat`')
    expect(MCP_PAGE.approvals.lede).toContain('Discarding a preview branch runs at once')
  })

  it('the agent setup pages say the same', () => {
    const agents = read(PAGES.agents)
    expect(agents).toContain('A `DROP TABLE` sent to `apply_migration` on its own is parked on the project’s Autonomy page')
    expect(agents).toContain('A DROP TABLE sent to apply_migration on its own, or a request to drop or empty a table through backend_chat, is parked')
    expect(agents).toContain('even when the agent sends the drop as SQL')
  })

  it('the two guides say the same', () => {
    expect(read(PAGES.safeChanges)).toContain('A `DROP TABLE` sent on its own is parked for a person instead of run')
    expect(read(PAGES.rollback)).toContain('including a `DROP TABLE` the agent sends as SQL')
  })

  it.each(Object.entries(PAGES))('%s never says apply_migration refuses every DROP', (_page, file) => {
    expect(read(file)).not.toMatch(/refuses `?DROP`?( statements|,| with|\.)|`DROP` is refused/)
  })

  it('/mcp no longer says discarding a branch waits for a person', () => {
    expect(MCP_PAGE.approvals.lede).not.toMatch(/discarding a branch go through/i)
  })
})
