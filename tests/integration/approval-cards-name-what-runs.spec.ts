/**
 * Every call that waits for a person names, on its card, exactly what will run.
 *
 * describeApproval (lib/mcp/approval-describe.ts) writes the card's target for
 * both doors: the MCP tool route parking a section action, and the brain's
 * gate. It read one shared argument list (bucketName, fileName, path, name,
 * provider, email, keyId, id) for every tool, so a card named whichever came
 * first, or nothing (production audit, 2026-12-05):
 *   - storage delete_file named the bucket as if it were the file;
 *   - connect delete_env named "the env var `unknown`" (the tool takes `key`);
 *   - integrations disconnect, and block_user by userId, named nothing;
 *   - remove_permission named no table;
 *   - disconnect_frontend had no case and read as its tool and arguments.
 * And the card for deleting a function never said why it waits.
 *
 * Table-driven over every action that can wait. Real database: the keys,
 * triggers, webhooks, env vars, integrations, frontends, functions and end
 * users the cards look up.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals'
import { randomUUID } from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { describeApproval } from '@/lib/mcp/approval-describe'
import { approvalTitle } from '@/lib/mcp/approval-title'
import { DOMAIN_TOOLS, needsApproval } from '@/lib/mcp/domains'
import { BRAIN_TOOLS } from '@/lib/ai/brain/tools'
import { forgetProtection } from '@/lib/branches/protection'

const edition = process.env.BACKENLY_EDITION
let userId: string
let projectId: string
let protectedId: string
let schema: string
let endUserId: string
let keyId: string
let triggerId: string
let webhookId: string

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  userId = (await prisma.user.create({ data: { email: `cards-${randomUUID()}@example.test`, password: 'x', name: 'cards' } })).id
  projectId = randomUUID()
  protectedId = randomUUID()
  await prisma.project.create({ data: { id: projectId, name: 'cards', userId, protectedProduction: false } as any })
  await prisma.project.create({ data: { id: protectedId, name: 'cards-protected', userId, protectedProduction: true } as any })
  forgetProtection()

  schema = `workspace_${projectId}`
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
  await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}".users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text)`)
  await prisma.$executeRawUnsafe(`CREATE TABLE "${schema}".orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), label text)`)
  await prisma.$executeRawUnsafe(`INSERT INTO "${schema}".orders (label) VALUES ('a'), ('b')`)
  endUserId = (await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "${schema}".users (email) VALUES ('ana@example.test') RETURNING id::text AS id`,
  ))[0].id

  await prisma.projectEnvVar.create({
    data: { projectId, key: 'QA_TMP', valueCipher: 'x', valueIv: 'x', valueTag: 'x', createdBy: userId },
  })
  await prisma.projectIntegrationKey.create({
    data: { projectId, integrationId: 'stripe', encryptedKey: 'x', maskedKey: 'sk_…x' },
  })
  await prisma.connectedApp.create({
    data: { projectId, origin: 'https://app.example.com', connectedBy: 'UI', backendVersion: 1 },
  })
  keyId = (await prisma.apiKey.create({
    data: { name: 'Storefront', keyPrefix: 'proj_live_ab12', keyHash: `cards-${randomUUID()}`, userId, projectId, permissions: ['read'], capabilities: [] },
  })).id
  triggerId = (await prisma.appTrigger.create({
    data: { projectId, name: 'notify-on-order', sourceTable: 'orders', event: 'insert', actionType: 'webhook', webhookUrl: 'https://hooks.example.com/orders' } as any,
  })).id
  webhookId = (await prisma.webhook.create({
    data: { projectId, eventType: 'row.inserted', targetUrl: 'https://receiver.example.com/in', secret: 'not-a-real-secret' } as any,
  })).id
  // A function that served a call just now: deleting it waits for a person.
  for (const id of [projectId, protectedId]) {
    await prisma.aiFunction.create({
      data: { projectId: id, name: 'summarise', description: 'Summarise a post', generatedCode: 'return {}', triggerType: 'manual', status: 'active', lastRun: new Date() } as any,
    })
  }
  await prisma.aiFunction.create({
    data: { projectId, name: 'nightly-digest', description: 'Digest', generatedCode: 'return {}', triggerType: 'cron', status: 'active' } as any,
  })
}, 60_000)

afterAll(async () => {
  if (edition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = edition
  forgetProtection()
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: { in: [projectId, protectedId] } } }).catch(() => {})
  await prisma.user.delete({ where: { id: userId } }).catch(() => {})
}, 60_000)

interface Row {
  tool: string
  args: () => Record<string, unknown>
  /** Every one of these is in the card's target (a function: read once the fixtures exist). */
  says: Array<string | RegExp | (() => string)>
  /** None of these is. */
  not?: Array<string | RegExp>
  project?: () => string
}

const ROWS: Row[] = [
  // Storage
  { tool: 'delete_file', args: () => ({ bucketName: 'product-photos', path: 'products/mug.png' }), says: ['the file `products/mug.png` in bucket `product-photos`'], not: ['the file `product-photos`'] },
  { tool: 'delete_file', args: () => ({}), says: ['no file (the call names none)'] },
  { tool: 'delete_bucket', args: () => ({ bucketName: 'media' }), says: ['the `media` bucket and every file in it'] },
  // Connect
  { tool: 'delete_env_var', args: () => ({ key: 'QA_TMP' }), says: ['the env var `QA_TMP` (functions reading it will fail)'], not: ['unknown'] },
  { tool: 'delete_env_var', args: () => ({ key: 'NEVER_SET' }), says: ['the env var `NEVER_SET` (no such env var in this project)'] },
  { tool: 'delete_env_var', args: () => ({}), says: ['no env var (the call names none)'] },
  { tool: 'revoke_api_key', args: () => ({ keyId }), says: ['the API key “Storefront”', 'every client using it stops working immediately'] },
  { tool: 'rotate_api_key', args: () => ({ keyId }), says: ['the API key “Storefront”', 'the old key stops working immediately'] },
  { tool: 'disconnect_frontend', args: () => ({ url: 'https://app.example.com/dashboard' }), says: ['the frontend `https://app.example.com` (its browser requests start failing CORS at once)'], not: ['disconnect_frontend'] },
  { tool: 'disconnect_frontend', args: () => ({ url: 'https://elsewhere.example.com' }), says: ['the frontend `https://elsewhere.example.com` (not connected to this backend, so nothing would be disconnected)'] },
  { tool: 'disconnect_frontend', args: () => ({}), says: ['no frontend (the call names none)'] },
  // Integrations
  { tool: 'remove_integration_key', args: () => ({ integrationId: 'Stripe' }), says: ['the stripe integration (functions calling it will fail)'] },
  { tool: 'remove_integration_key', args: () => ({ integrationId: 'resend' }), says: ['the resend integration (not connected in this project, so nothing would be removed)'] },
  { tool: 'remove_integration_key', args: () => ({}), says: ['no integration (the call names none)'] },
  // Auth
  { tool: 'block_end_user', args: () => ({ userId: endUserId }), says: [() => `the end-user ana@example.test (id \`${endUserId}\`) (they lose access immediately)`] },
  { tool: 'block_end_user', args: () => ({ userId: '00000000-0000-0000-0000-000000000000' }), says: ['the end-user with id `00000000-0000-0000-0000-000000000000` (no such user in this project)'] },
  { tool: 'block_end_user', args: () => ({ email: 'bo@example.test' }), says: ['the end-user bo@example.test (they lose access immediately)'] },
  { tool: 'block_end_user', args: () => ({}), says: ['no end-user (the call names none)'] },
  { tool: 'disable_oauth_provider', args: () => ({ provider: 'google' }), says: ['google sign-in'] },
  { tool: 'remove_auth_smtp', args: () => ({}), says: ["this project's SMTP settings"] },
  // Row security
  { tool: 'remove_permission', args: () => ({ tableName: 'orders' }), says: ['the row-security rules on `orders`', 'row security is then off'] },
  { tool: 'remove_permission', args: () => ({}), says: ['no table (the call names none)'] },
  { tool: 'set_rls', args: () => ({ tableName: 'orders' }), says: ['row security on `orders` in production'] },
  { tool: 'add_rls', args: () => ({ tableName: 'orders' }), says: ['row security on `orders` in production'] },
  // Functions: the card says why the delete waits
  { tool: 'delete_ai_function', args: () => ({ name: 'summarise' }), says: ['the function `summarise`', 'it ran just now, so something may still call it', 'last 7 days waits for a person'] },
  { tool: 'delete_ai_function', args: () => ({ name: 'summarise' }), project: () => protectedId, says: ['the function `summarise`', 'production is protected'] },
  { tool: 'delete_cron_job', args: () => ({ name: 'nightly-digest' }), says: ['the scheduled job `nightly-digest` (its scheduled runs stop)'] },
  { tool: 'deploy_function_code', args: () => ({ name: 'notify' }), says: ['new code for the function `notify` in production'] },
  { tool: 'generate_function', args: () => ({ name: 'notify' }), says: ['a new function `notify` in production'] },
  { tool: 'create_cron_job', args: () => ({ schedule: 'every 15 minutes' }), says: ['a job scheduled every 15 minutes in production'] },
  // Webhooks and triggers
  { tool: 'delete_trigger', args: () => ({ triggerId }), says: ['the trigger `notify-on-order`'] },
  { tool: 'delete_webhook', args: () => ({ webhookId }), says: ['row.inserted → https://receiver.example.com/in'] },
  // Realtime
  { tool: 'disable_realtime', args: () => ({ tableName: 'orders' }), says: ['realtime on `orders`'] },
  // Deploy
  { tool: 'trigger_deploy', args: () => ({}), says: ['the backend as it is now, as a new published version'] },
  { tool: 'rollback_deploy', args: () => ({ version: 3 }), says: ['the backend as it was when v3 was published'] },
  { tool: 'revert_schema_change', args: () => ({ changeId: 'no-such-change' }), says: ['the state before a change'] },
  // Branches
  { tool: 'merge_branch', args: () => ({ branchId: 'ghost-branch' }), says: ['merge of preview branch `ghost-branch` into production'] },
  // Schema
  { tool: 'drop_table', args: () => ({ tableName: 'orders' }), says: ['the `orders` table'] },
  { tool: 'truncate_table', args: () => ({ tableName: 'orders' }), says: ['all rows in `orders`'] },
  { tool: 'drop_column', args: () => ({ tableName: 'orders', columnName: 'label' }), says: ['column `label` on `orders`'] },
]

describe('the card of a call that waits for a person', () => {
  it.each(ROWS.map((r, i) => [`${r.tool} #${i}`, r] as const))('%s names what runs', async (_name, row) => {
    const card = await describeApproval(row.project?.() ?? projectId, row.tool, row.args())
    for (const said of row.says) {
      const s = typeof said === 'function' ? said() : said
      if (typeof s === 'string') expect(card.target).toContain(s)
      else expect(card.target).toMatch(s)
    }
    for (const s of row.not ?? []) {
      if (typeof s === 'string') expect(card.target).not.toContain(s)
      else expect(card.target).not.toMatch(s)
    }
    // The title starts with what approving does, never with the tool's name.
    expect(approvalTitle(row.tool, card.target)).not.toMatch(/^Run /)
  })

  it('reads a frontend disconnect as a sentence', async () => {
    const card = await describeApproval(projectId, 'disconnect_frontend', { url: 'https://app.example.com' })
    expect(approvalTitle('disconnect_frontend', card.target)).toBe(
      'Disconnect the frontend `https://app.example.com` (its browser requests start failing CORS at once)',
    )
  })
})

describe('every action that can wait', () => {
  // The section actions a person approves (lib/mcp/domains.ts) and every brain
  // tool the gate stops: needsApproval decides both.
  const gated = new Set([
    ...DOMAIN_TOOLS.flatMap((d) => Object.values(d.actions).map((a) => a.tool)),
    ...BRAIN_TOOLS.map((t) => t.function.name),
  ].filter((tool) => needsApproval(tool)))

  it('is a real set', () => {
    expect(gated.size).toBeGreaterThanOrEqual(20)
  })

  it.each([...gated])('%s has a card of its own', async (tool) => {
    const card = await describeApproval(projectId, tool, {})
    // A tool with no case falls to the default, whose target is its own name.
    // The rows above say what each card names; a tool added later says it in its own test.
    expect(card.target).not.toBe(`\`${tool}\``)
  })
})
