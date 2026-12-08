/**
 * The agent's keys list says the preview keys that ended with their branches
 * on one line, after the keys in use, and data.keys still has every key.
 *
 * A merged or discarded branch's keys end with it and never answer again, but
 * they were listed among the live keys, so after a session's branches the list
 * read as if they were still in use (production audit, 2026-12-05).
 *
 * Through the real /api/mcp/tool route, against Postgres.
 */

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { POST } from '@/app/api/mcp/tool/route'

let userId: string
let projectId: string
const KEY = `mcp_live_${crypto.randomBytes(20).toString('hex')}`

async function call(tool: string, args: Record<string, unknown>) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

const key = (name: string, branchId: string | null = null) => prisma.apiKey.create({
  data: {
    name, keyPrefix: 'proj_preview_ab', keyHash: `ended-${crypto.randomBytes(12).toString('hex')}`, userId, projectId,
    permissions: ['read', 'write'], capabilities: [], ...(branchId ? { branchId } : {}),
  },
})

beforeAll(async () => {
  userId = (await prisma.user.create({ data: { email: `ended-keys-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'x', name: 'ended' } })).id
  projectId = crypto.randomUUID()
  await prisma.project.create({ data: { id: projectId, name: 'ended-keys', userId } as any })
  await prisma.apiKey.create({
    data: { name: 'MCP Key', keyPrefix: KEY.slice(0, 12), keyHash: hashApiKey(KEY), userId, projectId, scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [] },
  })
  const branch = (name: string, status: string) => prisma.workspaceBranch.create({
    data: { projectId, name, schemaName: `workspace_${projectId}_br_${name}`, status, createdBy: userId },
  })
  await key('shop web app')
  await key('Preview: shop-schema', (await branch('shop-schema', 'merged')).id)
  await key('Preview: qa-sweep', (await branch('qa-sweep', 'discarded')).id)
  await key('Preview: live-branch', (await branch('live-branch', 'active')).id)
}, 60_000)

afterAll(async () => {
  await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.workspaceBranch.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.project.delete({ where: { id: projectId } }).catch(() => {})
  await prisma.user.delete({ where: { id: userId } }).catch(() => {})
}, 60_000)

it('says ended preview keys on one line after the keys in use', async () => {
  const r = await call('read_backend_state', { section: 'keys' })
  expect(r.status).toBe(200)
  const summary: string = r.body.summary
  expect(summary).toContain('Your API Keys (3)')
  expect(summary).toContain('**shop web app**')
  expect(summary).toContain('**Preview: live-branch**')
  expect(summary).toMatch(/2 preview keys ended with their branches: (Preview: qa-sweep \(discarded\), Preview: shop-schema \(merged\)|Preview: shop-schema \(merged\), Preview: qa-sweep \(discarded\))\. They no longer answer\./)
  expect(summary).not.toContain('**Preview: shop-schema**')
  expect(summary).not.toContain('**Preview: qa-sweep**')
  // The data is unchanged: every key, each with its branch.
  expect(r.body.data.keys.map((k: any) => k.name).sort()).toEqual(['MCP Key', 'Preview: live-branch', 'Preview: qa-sweep', 'Preview: shop-schema', 'shop web app'])
  expect(r.body.data.keys.find((k: any) => k.name === 'Preview: qa-sweep').branch).toEqual({ name: 'qa-sweep', status: 'discarded' })
}, 60_000)
