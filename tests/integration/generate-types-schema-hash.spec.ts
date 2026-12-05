/**
 * generate_types' schemaHash, and the CLI's X-Backenly-Schema-Hash, stay the
 * same while the schema does, and change when it changes.
 *
 * The hash was taken over the generated text, which starts with the moment it
 * was generated, so two calls in a row on an unchanged schema gave different
 * hashes, though the tool says to compare them to detect drift (production
 * audit, 2026-12-05). It is now a hash of the schema (lib/typegen/schema-hash.ts).
 * The tool's description also promised Row<T>, Insert<T> and Update<T>, which
 * are not generated; it now names the types that are.
 *
 * Through the real /api/mcp/tool and /api/cli/types routes, against Postgres.
 */

import '../helpers/next-request-polyfill'
import crypto from 'crypto'
import { NextRequest } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { hashApiKey } from '@/lib/auth/apiKeyAuth'
import { createProvisionedProject } from '@/lib/projects/provision'
import { POST } from '@/app/api/mcp/tool/route'
import { GET as cliTypes } from '@/app/api/cli/types/route'
import { buildCatalog } from '@/lib/mcp/catalog'

let ownerId: string
let projectId: string
let schema: string
const KEY = `mcp_live_${crypto.randomBytes(20).toString('hex')}`
const originalEdition = process.env.BACKENLY_EDITION
const originalEngineMode = process.env.ENGINE_MODE

async function call(tool: string, args: Record<string, unknown>) {
  const res = await POST(new NextRequest('https://backenly.test/api/mcp/tool', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify({ tool, args }),
  }))
  return { status: res.status, body: await res.json() as any }
}

async function cliHash(format: string) {
  const res = await cliTypes(new NextRequest(`https://backenly.test/api/cli/types?format=${format}`, { headers: { 'x-api-key': KEY } }))
  expect(res.status).toBe(200)
  return res.headers.get('x-backenly-schema-hash')
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (await prisma.user.create({
    data: { email: `types-hash-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'types' },
  })).id
  const project = await createProvisionedProject({ name: 'types-hash', userId: ownerId })
  projectId = project.id
  await prisma.project.update({ where: { id: projectId }, data: { protectedProduction: false } })
  schema = project.postgresSchema
  await prisma.apiKey.create({
    data: {
      name: 'agent', keyPrefix: KEY.slice(0, 12), keyHash: hashApiKey(KEY), userId: ownerId, projectId,
      scope: 'mcp', mcpReadOnly: false, permissions: [], capabilities: [],
    },
  })
  const made = await call('apply_migration', { sql: 'CREATE TABLE posts (title text NOT NULL)' })
  expect(made.body.ok).toBe(true)
}, 180_000)

afterAll(async () => {
  if (originalEdition === undefined) delete process.env.BACKENLY_EDITION
  else process.env.BACKENLY_EDITION = originalEdition
  if (originalEngineMode === undefined) delete process.env.ENGINE_MODE
  else process.env.ENGINE_MODE = originalEngineMode
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { userId: ownerId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

it('gives the same hash twice in a row on an unchanged schema, in every format and from the CLI', async () => {
  const first = await call('generate_types', { format: 'dts' })
  await pause(1100)
  const second = await call('generate_types', { format: 'dts' })
  expect(first.body.data.schemaHash).toMatch(/^[0-9a-f]{16}$/)
  expect(second.body.data.schemaHash).toBe(first.body.data.schemaHash)
  expect((await call('generate_types', { format: 'client' })).body.data.schemaHash).toBe(first.body.data.schemaHash)
  expect((await call('generate_types', { format: 'openapi' })).body.data.schemaHash).toBe(first.body.data.schemaHash)
  expect(await cliHash('dts')).toBe(first.body.data.schemaHash)
  await pause(1100)
  expect(await cliHash('client')).toBe(first.body.data.schemaHash)
}, 60_000)

it('gives a new hash once the schema changes', async () => {
  const before = (await call('generate_types', {})).body.data.schemaHash
  const added = await call('apply_migration', { sql: 'ALTER TABLE posts ADD COLUMN views integer' })
  expect(added.body.ok).toBe(true)
  const after = (await call('generate_types', {})).body.data.schemaHash
  expect(after).not.toBe(before)
  expect(await cliHash('dts')).toBe(after)
}, 60_000)

it('names in its description only types it generates', async () => {
  const description = buildCatalog().find((t) => t.name === 'generate_types')!.description
  expect(description).not.toMatch(/Row<T>|Insert<T>|Update<T>/)
  const source = (await call('generate_types', {})).body.data.source as string
  for (const type of ['PostsRow', 'Database', 'TableName']) expect(description).toContain(type)
  for (const type of ['PostsRow', 'PostsInsert', 'PostsUpdate', 'Database', 'TableName']) {
    expect(source).toMatch(new RegExp(`(interface|type) ${type}\\b`))
  }
}, 60_000)
