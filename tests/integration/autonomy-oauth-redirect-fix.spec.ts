/**
 * Autonomy FIX_AUTH for `oauth_redirect_uri_missing` (#1136):
 *
 * When a project's enabled WorkspaceOAuthConfig is missing `redirectUri`,
 * clicking "Approve & fix" runs FIX_AUTH with `{ issue: 'oauth_redirect_uri_missing', provider }`.
 * Previously FIX_AUTH only checked that the config existed and emitted a text warning
 * without populating `redirectUri`, so post-fix verification always saw `recheck = 'unresolved'`
 * and refused to close the finding.
 */

import { randomUUID } from 'crypto'
import { PrismaClient } from '@prisma/client'
import { executeAction } from '@/lib/ai/minimal-executor'
import { executeApprovedFix } from '@/lib/core/auto-fix-engine'
import { checkAuthIntegrity } from '@/lib/core/drift-detector'
import { recheckGap } from '@/lib/autonomy/desired-state'

const prisma = new PrismaClient()

let userId: string
let projectId: string
let schema: string
const savedNextPublicAppUrl = process.env.NEXT_PUBLIC_APP_URL

beforeAll(async () => {
  process.env.NEXT_PUBLIC_APP_URL = 'https://app.backenly.test'
  userId = randomUUID()
  projectId = randomUUID()
  schema = `workspace_${projectId}`

  await prisma.user.create({
    data: {
      id: userId,
      email: `oauth-redirect-fix+${userId.slice(0, 8)}@backenly.test`,
      name: 'OAuth redirect fix test',
      password: 'not-a-real-hash',
    },
  })
  await prisma.project.create({
    data: {
      id: projectId,
      name: 'oauth-redirect-fix-test',
      userId,
      jwtSecret: 'test-project-jwt-secret-at-least-32-chars-long',
      activeIntegrations: { email: { enabled: true } },
    },
  })
  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)
  await prisma.$executeRawUnsafe(`
    CREATE TABLE "${schema}"."users" (
      "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      "email" TEXT UNIQUE NOT NULL,
      "password" TEXT,
      "oauth_provider" TEXT,
      "oauth_id" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  await prisma.workspaceOAuthConfig.create({
    data: {
      projectId,
      provider: 'google',
      clientId: 'google-client-id',
      clientSecret: 'encrypted-or-placeholder-secret',
      redirectUri: null,
      enabled: true,
    },
  })
}, 120_000)

afterAll(async () => {
  if (savedNextPublicAppUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL
  else process.env.NEXT_PUBLIC_APP_URL = savedNextPublicAppUrl

  await prisma.healthFinding.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.workspaceOAuthConfig.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.auditLog.deleteMany({ where: { projectId } }).catch(() => {})
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {})
  await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {})
  await prisma.$disconnect()
}, 120_000)

describe('FIX_AUTH repair for oauth_redirect_uri_missing', () => {
  it('populates missing redirectUri on Approve & fix and passes post-fix recheck', async () => {
    const initialFindings = await checkAuthIntegrity(projectId)
    expect(initialFindings.some((f) => f.type === 'oauth_redirect_uri_missing')).toBe(true)

    const finding = await prisma.healthFinding.create({
      data: {
        projectId,
        type: 'oauth_redirect_uri_missing',
        severity: 'warning',
        status: 'pending_approval',
        details: {
          provider: 'google',
          reason: 'OAuth provider "google" is configured but has no redirect URI — OAuth flow will fail',
        },
      },
    })

    const outcome = await executeApprovedFix(finding.id, projectId)
    expect(outcome.success).toBe(true)
    expect(outcome.verification).toBe('confirmed')

    const updated = await prisma.workspaceOAuthConfig.findUnique({
      where: { projectId_provider: { projectId, provider: 'google' } },
      select: { redirectUri: true },
    })
    expect(updated?.redirectUri).toBe(`https://app.backenly.test/api/v1/${projectId}/auth/google/callback`)

    const recheck = await recheckGap(projectId, 'oauth_redirect_uri_missing', { provider: 'google' })
    expect(recheck).toBe('resolved')
  }, 120_000)

  it('repairs missing redirectUri without explicit provider param and preserves custom redirectUris', async () => {
    await prisma.workspaceOAuthConfig.upsert({
      where: { projectId_provider: { projectId, provider: 'github' } },
      create: {
        projectId,
        provider: 'github',
        clientId: 'github-client-id',
        clientSecret: 'encrypted-or-placeholder-secret',
        redirectUri: null,
        enabled: true,
      },
      update: { redirectUri: null, enabled: true },
    })
    await prisma.workspaceOAuthConfig.update({
      where: { projectId_provider: { projectId, provider: 'google' } },
      data: { redirectUri: 'https://custom.example.test/oauth/google/cb' },
    })

    const result = await executeAction(
      { action: 'FIX_AUTH', params: { issue: 'oauth_redirect_uri_missing' } },
      projectId,
    )
    expect(result.success).toBe(true)

    const [githubCfg, googleCfg] = await Promise.all([
      prisma.workspaceOAuthConfig.findUnique({
        where: { projectId_provider: { projectId, provider: 'github' } },
        select: { redirectUri: true },
      }),
      prisma.workspaceOAuthConfig.findUnique({
        where: { projectId_provider: { projectId, provider: 'google' } },
        select: { redirectUri: true },
      }),
    ])
    expect(githubCfg?.redirectUri).toBe(`https://app.backenly.test/api/v1/${projectId}/auth/github/callback`)
    expect(googleCfg?.redirectUri).toBe('https://custom.example.test/oauth/google/cb')
  }, 120_000)
})
