/**
 * What agents read says what the product does (production audit, 2026-12-05):
 *   - a missing bucket or file names the call an agent has, not an internal
 *     executor action ("Run LIST_BUCKETS");
 *   - the metrics window says its real default, 24 hours;
 *   - the instructions say how a table or column is dropped and a branch
 *     discarded, and that a migration stops at the first failure rather than
 *     applying "completely or not at all";
 *   - branch names are not said to be kebab-case: feature/x works.
 */
import fs from 'fs'
import path from 'path'
import { BRAIN_TOOLS } from '@/lib/ai/brain/tools'
import { buildCatalog } from '@/lib/mcp/catalog'
import { MCP_RESOURCES } from '@/lib/mcp/protocol/shared'

const executor = fs.readFileSync(path.join(process.cwd(), 'lib', 'ai', 'minimal-executor.ts'), 'utf8')
const tools = fs.readFileSync(path.join(process.cwd(), 'lib', 'ai', 'brain', 'tools.ts'), 'utf8')

it('names no internal executor action in a storage refusal', () => {
  expect(executor).not.toMatch(/Run LIST_[A-Z_]+/)
})

it('says the metrics window defaults to 24 hours', () => {
  const metrics = BRAIN_TOOLS.find((t) => t.function.name === 'get_metrics')!.function as any
  expect(metrics.parameters.properties.windowMinutes.description).toContain('Default 1440 (the last 24 hours)')
  expect(MCP_RESOURCES.find((r) => r.uri === 'backenly://metrics')!.description).toContain('last 24 hours')
})

it('tells agents how to drop and discard, and that a migration stops at its first failure', () => {
  expect(tools).not.toContain('have no domain action: describe them to `backend_chat`')
  expect(tools).not.toContain('applies completely or not at all')
  expect(tools).toContain('a lone `DROP TABLE <name>`')
  expect(tools).toContain('A migration stops at the first statement that fails.')
})

it('does not say branch names are kebab-case', () => {
  const branch = buildCatalog().find((t) => t.name === 'branch')!
  expect(JSON.stringify(branch)).not.toMatch(/kebab/i)
  const create = BRAIN_TOOLS.find((t) => t.function.name === 'create_branch')!.function as any
  expect(create.description).not.toMatch(/kebab/i)
})
