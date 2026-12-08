/**
 * GET /api/v1/{projectId}/logs reads its query the same way on both servers.
 *
 * Both copies passed parseInt's result and `new Date(...)` to Prisma, so
 * `?limit=abc` or a time that does not parse answered 500 "Failed to fetch
 * logs", a client's mistake counted as a server error (production audit
 * 2026-12-05, D14). Each is now a 400 naming the parameter; a limit above the
 * maximum is read as the maximum.
 *
 * Next serves the path where it is the ingress (AWS); the runtime
 * (server/routes/logs.ts) where traffic reaches it first.
 */

import '@/tests/helpers/real-web-standard'

import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'

import { GET as nextLogs } from '@/app/api/v1/[projectId]/logs/route'
import app from '@/server/app'
import { mintKey } from '@/lib/auth/key-prefix'
import { LOGS_MAX_LIMIT } from '@/lib/api/v1/logs-query'
import { prisma } from '@/lib/db'
import { closeAllWorkspacePools } from '@/lib/services/workspace-pool'
import { flushRecordedRequests } from '@/lib/traffic/request-recorder'
import { hashApiKey } from '@/server/lib/end-user-identity'

let ownerId = ''
let projectId = ''
let key = ''
let server: http.Server | undefined
let runtime = ''

type Answer = { status: number; body: any }

const throughNext = async (query: string): Promise<Answer> => {
  const res = await nextLogs(
    new NextRequest(`https://next.backenly.test/api/v1/${projectId}/logs${query}`, { headers: { 'x-api-key': key } }),
    { params: Promise.resolve({ projectId }) },
  )
  return { status: res.status, body: await res.json() }
}

const throughRuntime = async (query: string): Promise<Answer> => {
  const res = await fetch(`${runtime}/api/v1/${projectId}/logs${query}`, { headers: { 'x-api-key': key } })
  return { status: res.status, body: await res.json() }
}

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Refusing: NODE_ENV is not test')
  ownerId = (await prisma.user.create({
    data: { email: `logs-query-${randomUUID()}@example.test`, name: 'logs query fixture' },
    select: { id: true },
  })).id
  projectId = (await prisma.project.create({
    data: { name: `logs-query-${randomUUID()}`, userId: ownerId },
    select: { id: true },
  })).id
  const minted = mintKey({ keyType: 'public', serviceRole: true })
  key = minted.key
  await prisma.apiKey.create({
    data: {
      name: 'logs query fixture', keyPrefix: minted.prefix, keyHash: hashApiKey(key), keyType: 'public',
      serviceRole: true, permissions: ['read', 'write', 'admin'], capabilities: [], projectId, userId: ownerId,
    },
  })
  for (const [i, type] of ['api', 'api', 'auth'].entries()) {
    await prisma.log.create({
      data: { type, severity: 'error', message: `entry ${i}`, projectId, createdAt: new Date(Date.UTC(2026, 11, 1, 10, i)) },
    })
  }
  server = http.createServer(app)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  runtime = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  await flushRecordedRequests().catch(() => {})
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  await closeAllWorkspacePools()
  if (projectId) {
    await prisma.log.deleteMany({ where: { projectId } }).catch(() => {})
    await prisma.apiKey.deleteMany({ where: { projectId } }).catch(() => {})
    await prisma.project.deleteMany({ where: { id: projectId } }).catch(() => {})
  }
  if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } }).catch(() => {})
}, 60_000)

describe.each([
  ['Next (the ingress on AWS)', throughNext],
  ['the runtime (server/routes/logs.ts)', throughRuntime],
])('GET /logs through %s', (_door, get) => {
  it.each([
    ['?limit=abc', 'limit'],
    ['?limit=0', 'limit'],
    ['?limit=2.5', 'limit'],
    ['?offset=-1', 'offset'],
    ['?offset=99999999999999999999', 'offset'],
    ['?startTime=garbage', 'startTime'],
    ['?endTime=yesterday-ish', 'endTime'],
  ])('answers 400 naming the parameter for %s', async (query, parameter) => {
    const answer = await get(query)
    expect(answer.status).toBe(400)
    expect(answer.body.error.code).toBe('VALIDATION_ERROR')
    expect(answer.body.error.details).toEqual({ parameter })
    expect(answer.body.error.message).toMatch(new RegExp(`^${parameter} must be`))
  })

  it('reads a limit above the maximum as the maximum', async () => {
    const answer = await get('?limit=5000')
    expect(answer.status).toBe(200)
    expect(answer.body.meta.limit).toBe(LOGS_MAX_LIMIT)
    expect(answer.body.data).toHaveLength(3)
  })

  it('still pages and filters as before', async () => {
    const page = await get('?limit=2&type=api&startTime=2026-12-01T00:00:00Z')
    expect(page.status).toBe(200)
    expect(page.body.data.map((l: any) => l.message)).toEqual(['entry 1', 'entry 0'])
    expect(page.body.meta).toEqual({ limit: 2, page: 0, total: 2, hasMore: false })
  })
})
