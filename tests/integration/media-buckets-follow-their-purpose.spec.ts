/**
 * The buckets a video or asset table brings do what they are for.
 *
 * CREATE_TABLE for a table such as `render_jobs` also makes `videos`,
 * `thumbnails` and `source-assets`. Production audit (2026-12-05, S12): they
 * were created with only a name and a public flag, so `thumbnails`, meant to
 * be public, was private (accessPolicy `private`), all three took uploads from
 * any signed-in user, and `videos` refused video files. A bucket of the same
 * name that already exists is not changed. Real provisioned project, real
 * executor, real DDL.
 */
jest.mock('@cloud/entitlements', () => {
  const actual = jest.requireActual('@cloud/entitlements')
  const { selfHostedEntitlements } = jest.requireActual('@/lib/entitlements/self-hosted')
  return { ...actual, cloudEntitlements: async () => ({ ...selfHostedEntitlements(), planName: 'BUILDER' }) }
})
jest.mock('@/lib/postgrest/registration', () => {
  const actual = jest.requireActual('@/lib/postgrest/registration')
  return {
    ...actual,
    registerSchemaByName: async (schema: string) => ({ registered: true, schema }),
    ensureSchemaRegistered: async (projectId: string) => ({ registered: true, schema: `workspace_${projectId}` }),
    unregisterSchema: async () => {},
  }
})

import crypto from 'crypto'
import { prisma } from '@/lib/db/prisma'
import { createProvisionedProject } from '@/lib/projects/provision'
import { executeAction } from '@/lib/ai/minimal-executor'
import { closeChangeLockPool } from '@/lib/changes/lock'
import { assertFileAllowed } from '@/lib/storage/upload-policy'

let ownerId: string
let projectId: string
let schema: string
const env = { BACKENLY_EDITION: process.env.BACKENLY_EDITION, ENGINE_MODE: process.env.ENGINE_MODE }

beforeAll(async () => {
  process.env.BACKENLY_EDITION = 'cloud'
  process.env.ENGINE_MODE = 'runtime'
  ownerId = (
    await prisma.user.create({
      data: { email: `media-buckets-${crypto.randomBytes(6).toString('hex')}@example.test`, password: 'not-a-real-hash', name: 'owner' },
    })
  ).id
  const project = await createProvisionedProject({ name: 'media-buckets', userId: ownerId })
  projectId = project.id
  schema = project.postgresSchema
  // A source-assets bucket from before, taking signed-in users' uploads.
  await prisma.storageBucket.create({ data: { name: 'source-assets', projectId, uploadPolicy: 'signed_in' } })
}, 240_000)

afterAll(async () => {
  await prisma.storageBucket.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
  await closeChangeLockPool().catch(() => {})
  process.env.BACKENLY_EDITION = env.BACKENLY_EDITION
  process.env.ENGINE_MODE = env.ENGINE_MODE
})

it('a render_jobs table makes a public thumbnails bucket and a private videos bucket, both for the server to fill', async () => {
  const r = await executeAction(
    { action: 'CREATE_TABLE', params: { tableName: 'render_jobs', columns: [{ name: 'prompt', type: 'TEXT' }] } } as any,
    projectId,
  )
  expect(r.success).toBe(true)
  const rows = await prisma.storageBucket.findMany({ where: { projectId }, orderBy: { name: 'asc' } })
  const byName = Object.fromEntries(rows.map((b) => [b.name, b]))
  expect(Object.keys(byName)).toEqual(['source-assets', 'thumbnails', 'videos'])

  expect(byName.thumbnails).toMatchObject({ accessPolicy: 'public_read', isPublic: true, uploadPolicy: 'server_only' })
  expect(byName.videos).toMatchObject({ accessPolicy: 'private', isPublic: false, uploadPolicy: 'server_only' })

  // The videos bucket takes a video, as large as a multipart upload carries.
  expect(() => assertFileAllowed(byName.videos, { name: 'clip.mp4', mimeType: 'video/mp4' })).not.toThrow()
  expect(Number(byName.videos.maxFileSizeBytes)).toBeGreaterThan(100 * 1024 * 1024)
  // Thumbnails are images.
  expect(() => assertFileAllowed(byName.thumbnails, { name: 'frame.webp', mimeType: 'image/webp' })).not.toThrow()
  expect(() => assertFileAllowed(byName.thumbnails, { name: 'clip.mp4', mimeType: 'video/mp4' })).toThrow()

  // The bucket that already existed is exactly as it was.
  expect(byName['source-assets']).toMatchObject({ accessPolicy: 'private', uploadPolicy: 'signed_in' })
}, 120_000)
