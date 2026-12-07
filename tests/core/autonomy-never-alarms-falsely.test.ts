/**
 * AUTONOMY NEVER ALARMS FALSELY
 * =============================
 * A customer created a project, connected nothing, built nothing, and was
 * emailed a critical "contract surface broken" alert minutes later. The alert
 * read "runtime unreachable at http://127.0.0.1:3001": the monitor in the web
 * task was knocking on an empty port, and the platform's own fault was filed
 * against the customer's project and sent to their inbox.
 *
 * Each block below pins one of the rules that make that impossible, and each
 * was checked to fail with its fix reverted.
 */

import { probeOrigin } from '@/lib/services/contract-verifier'

describe('the probe enters where customer traffic enters', () => {
  it('uses an explicit CONTRACT_PROBE_ORIGIN verbatim', () => {
    expect(probeOrigin({ CONTRACT_PROBE_ORIGIN: 'http://web.internal:3000/' } as any)).toBe(
      'http://web.internal:3000',
    )
  })

  it('probes the web ingress when Next fronts a separate runtime (AWS, compose)', () => {
    // RUNTIME_API_URL is what makes Next rewrite /api/v1 to a runtime in
    // another task. The web process itself is the ingress, and :3001 is empty.
    expect(
      probeOrigin({ RUNTIME_API_URL: 'http://runtime.internal:3001', PORT: '3000', RUNTIME_PORT: '3001' } as any),
    ).toBe('http://127.0.0.1:3000')
  })

  it('probes the Express runtime on a single box where it fronts Next', () => {
    expect(probeOrigin({ RUNTIME_PORT: '4001' } as any)).toBe('http://127.0.0.1:4001')
    expect(probeOrigin({} as any)).toBe('http://127.0.0.1:3001')
  })
})

// ── An unbuilt project is never watched ──────────────────────────────────────

import { PrismaClient } from '@prisma/client'
import { randomUUID } from 'crypto'
import { watchableProjectsWhere, isWatchableProject } from '@/lib/projects/backend-presence'
import { runObserverForProject } from '@/lib/services/workspace-observer'

const prisma = new PrismaClient()

/** A project in exactly the state provisioning leaves it: named, never built. */
async function namedProject(): Promise<{ userId: string; projectId: string }> {
  const userId = randomUUID()
  const projectId = randomUUID()
  await prisma.user.create({
    data: { id: userId, email: `nafalse+${userId.slice(0, 8)}@backenly.test`, name: 'nafalse', password: 'x' },
  })
  await prisma.project.create({
    data: {
      id: projectId,
      name: 'To-do list',
      userId,
      // Seeded at creation so auth works from day zero. Not evidence of anything.
      jwtSecret: 'a'.repeat(64),
      anonKey: `anon_${projectId.replace(/-/g, '')}`,
    },
  })
  // The auth placeholder a fresh project carries. Not a built backend either.
  await prisma.table.create({ data: { name: 'users', projectId } })
  return { userId, projectId }
}

async function dropProject(p: { userId: string; projectId: string }) {
  await prisma.platformNotification.deleteMany({ where: { userId: p.userId } })
  await prisma.project.deleteMany({ where: { id: p.projectId } })
  await prisma.user.deleteMany({ where: { id: p.userId } })
}

describe('a project with nothing built is never watched', () => {
  const savedOrigin = process.env.CONTRACT_PROBE_ORIGIN
  // Nothing listens here: exactly what the web task saw at 127.0.0.1:3001.
  beforeAll(() => { process.env.CONTRACT_PROBE_ORIGIN = 'http://127.0.0.1:9' })
  afterAll(async () => {
    if (savedOrigin === undefined) delete process.env.CONTRACT_PROBE_ORIGIN
    else process.env.CONTRACT_PROBE_ORIGIN = savedOrigin
  })

  it('files nothing and emails nothing for a named-only project', async () => {
    const p = await namedProject()
    try {
      expect(await isWatchableProject(p.projectId)).toBe(false)

      const result = await runObserverForProject(p.projectId)

      expect(result.findingsDetected).toBe(0)
      expect(await prisma.healthFinding.count({ where: { projectId: p.projectId } })).toBe(0)
      expect(await prisma.platformNotification.count({ where: { userId: p.userId } })).toBe(0)
      // "Never checked" is the truth, so the stamp stays empty.
      const row = await prisma.project.findUnique({ where: { id: p.projectId }, select: { lastObservedAt: true } })
      expect(row?.lastObservedAt).toBeNull()
    } finally {
      await dropProject(p)
    }
  }, 60_000)

  it('starts watching the moment something real is built', async () => {
    const p = await namedProject()
    try {
      await prisma.table.create({ data: { name: 'todos', projectId: p.projectId } })
      expect(await isWatchableProject(p.projectId)).toBe(true)
    } finally {
      await dropProject(p)
    }
  })

  it('counts genuinely enabled auth, and never a reserved table', async () => {
    const p = await namedProject()
    try {
      await prisma.table.create({ data: { name: '_email_verifications', projectId: p.projectId } })
      expect(await isWatchableProject(p.projectId)).toBe(false)

      const graph = await prisma.backendGraph.create({
        data: { projectId: p.projectId, graphData: { auth: { providers: { email: { enabled: true } } } } },
      })
      await prisma.project.update({ where: { id: p.projectId }, data: { activeGraphId: graph.id } })
      expect(await isWatchableProject(p.projectId)).toBe(true)
    } finally {
      await prisma.project.update({ where: { id: p.projectId }, data: { activeGraphId: null } }).catch(() => {})
      await dropProject(p)
    }
  })

  it('does not watch a paused project, which refuses traffic on purpose', async () => {
    const p = await namedProject()
    try {
      await prisma.table.create({ data: { name: 'todos', projectId: p.projectId } })
      expect(await isWatchableProject(p.projectId)).toBe(true)
      await prisma.project.update({ where: { id: p.projectId }, data: { pausedAt: new Date(), pauseReason: 'inactivity' } })
      expect(await isWatchableProject(p.projectId)).toBe(false)
    } finally {
      await dropProject(p)
    }
  })

  it('does not watch a locked-down project, which refuses traffic on purpose', async () => {
    const p = await namedProject()
    try {
      await prisma.table.create({ data: { name: 'todos', projectId: p.projectId } })
      await prisma.project.update({ where: { id: p.projectId }, data: { lockedDownAt: new Date() } })
      const selected = await prisma.project.findMany({
        where: { id: p.projectId, ...watchableProjectsWhere() },
        select: { id: true },
      })
      expect(selected).toEqual([])
    } finally {
      await dropProject(p)
    }
  })
})

// ── A platform fault is never a tenant finding ───────────────────────────────

import http from 'http'
import type { AddressInfo } from 'net'
import { runContractSweep } from '@/lib/services/workspace-observer'
import { attributeAcrossRegions, attributeContractFailures, type ProbeResult } from '@/lib/services/contract-verifier'
import { reapUnattributableFindings } from '@/lib/core/finding-reaper'
import { PLATFORM_FAULT_HEADER } from '@/lib/runtime/forward-to-runtime'

/** A built project with the anon key the key-authed probes need. */
async function builtProject(): Promise<{ userId: string; projectId: string }> {
  const p = await namedProject()
  await prisma.table.create({ data: { name: 'todos', projectId: p.projectId } })
  return p
}

/**
 * A stand-in ingress. Every surface answers the way a healthy platform does,
 * except the ones a test breaks: `fail.storage` / `fail.db` are project ids.
 */
function stubIngress(
  fail: {
    storage?: Set<string>
    db?: Set<string>
    /** Next is up, the runtime behind it is not: what forwardToRuntime answers. */
    runtimeDown?: boolean
    /** The same 502, WITHOUT the forwarder's marker, for these projects. */
    unmarked502?: Set<string>
    /** Told when a project's probe arrives, and when its answer has been sent. */
    onRequest?: (projectId: string, surface: string) => void
    onRespond?: (projectId: string, surface: string) => void
  } = {},
) {
  const server = http.createServer((req, res) => {
    const url = req.url ?? ''
    const m = url.match(/^\/api\/v1\/([^/]+)\/([^/?]+)/)
    if (m) fail.onRequest?.(m[1], m[2])
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify(body))
      if (m) fail.onRespond?.(m[1], m[2])
    }
    if (url.startsWith('/api/health')) return json(200, { healthy: true })
    if (!m) return json(404, { error: 'not found' })
    const [, projectId, surface] = m
    // Every runtime-served surface; storage is the web app's own.
    if (surface !== 'storage') {
      const unreachable = { error: { code: 'RUNTIME_UNREACHABLE', message: 'The service that answers this route did not respond.' } }
      if (fail.runtimeDown) return json(502, unreachable, { [PLATFORM_FAULT_HEADER]: 'runtime-unreachable' })
      if (fail.unmarked502?.has(projectId)) return json(502, unreachable)
    }
    if (surface === 'healthz') return json(200, { status: 'healthy' })
    if (surface === 'fn') return json(404, { code: 'FUNCTION_NOT_FOUND' })
    if (surface === 'storage') {
      return fail.storage?.has(projectId)
        ? json(500, { error: { message: 'storage handler crashed' } })
        : json(200, { data: [] })
    }
    if (surface === 'db') {
      return fail.db?.has(projectId)
        ? json(404, { error: { message: 'No API definition for "todos"' } })
        : json(200, { data: [] })
    }
    return json(404, { error: 'not found' })
  })
  return new Promise<{ origin: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      })
    })
  })
}

async function heartbeat(projectId: string) {
  return prisma.projectPreference.findFirst({ where: { projectId, type: 'contract_liveness' } })
}

describe('a platform fault is never filed against a tenant', () => {
  const savedOrigin = process.env.CONTRACT_PROBE_ORIGIN
  afterEach(() => {
    if (savedOrigin === undefined) delete process.env.CONTRACT_PROBE_ORIGIN
    else process.env.CONTRACT_PROBE_ORIGIN = savedOrigin
  })

  it('files nothing when the ingress itself does not answer', async () => {
    // The production incident: the web task probed an empty port.
    process.env.CONTRACT_PROBE_ORIGIN = 'http://127.0.0.1:9'
    const a = await builtProject()
    const b = await builtProject()
    try {
      const sweep = await runContractSweep({ projectIds: [a.projectId, b.projectId] })

      expect(sweep.platformFaults.map(f => f.kind)).toEqual(['ingress_unreachable'])
      for (const p of [a, b]) {
        expect(await prisma.healthFinding.count({ where: { projectId: p.projectId } })).toBe(0)
        expect(await prisma.platformNotification.count({ where: { userId: p.userId } })).toBe(0)
        // Unknown is not healthy: no heartbeat claims the surfaces answered.
        expect(await heartbeat(p.projectId)).toBeNull()
      }
    } finally {
      await dropProject(a)
      await dropProject(b)
    }
  }, 60_000)

  it('reports a surface failing the same way everywhere once, to the operator', async () => {
    const ps = [await builtProject(), await builtProject(), await builtProject()]
    const ingress = await stubIngress({ storage: new Set(ps.map(p => p.projectId)) })
    process.env.CONTRACT_PROBE_ORIGIN = ingress.origin
    try {
      const sweep = await runContractSweep({ projectIds: ps.map(p => p.projectId) })

      const storage = sweep.platformFaults.filter(f => f.surface === 'storage')
      expect(storage).toHaveLength(1)
      expect(storage[0].kind).toBe('surface_failing_fleetwide')
      for (const p of ps) {
        expect(await prisma.healthFinding.count({ where: { projectId: p.projectId } })).toBe(0)
        expect(await heartbeat(p.projectId)).toBeNull()
      }
    } finally {
      await ingress.close()
      for (const p of ps) await dropProject(p)
    }
  }, 60_000)

  it('files nothing for a lone built project when the runtime behind the ingress is down', async () => {
    // Found qualifying v8 on AWS staging, where one project was built. Next is
    // up, so the ingress preflight passes; the runtime behind it is not, so
    // every runtime surface answers our forwarder's 502. With ONE project there
    // is nothing for fleet correlation to correlate, and that 502 used to be
    // filed as the tenant's critical, then emailed to them.
    const only = await builtProject()
    const ingress = await stubIngress({ runtimeDown: true })
    process.env.CONTRACT_PROBE_ORIGIN = ingress.origin
    try {
      const sweep = await runContractSweep({ projectIds: [only.projectId] })

      expect(sweep.platformFaults.length).toBeGreaterThan(0)
      expect(sweep.platformFaults.every(f => f.kind === 'surface_unreachable')).toBe(true)
      expect(sweep.platformFaults.map(f => f.surface)).toContain('db')
      expect(await prisma.healthFinding.count({ where: { projectId: only.projectId } })).toBe(0)
      expect(await prisma.platformNotification.count({ where: { userId: only.userId } })).toBe(0)
      // Unknown, not healthy: no heartbeat claims the runtime answered.
      expect(await heartbeat(only.projectId)).toBeNull()
    } finally {
      await ingress.close()
      await dropProject(only)
    }
  }, 60_000)

  it("the platform marker is what decides it: the same 502 without it is still the tenant's", async () => {
    // Non-vacuity for the case above. A 502 that our forwarder did NOT mark is
    // not evidence about the platform, so on a lone project it stays exactly
    // what it was: that project's finding.
    const only = await builtProject()
    const ingress = await stubIngress({ unmarked502: new Set([only.projectId]) })
    process.env.CONTRACT_PROBE_ORIGIN = ingress.origin
    try {
      const sweep = await runContractSweep({ projectIds: [only.projectId] })
      expect(sweep.platformFaults).toEqual([])
      const rows = await prisma.healthFinding.findMany({
        where: { projectId: only.projectId, type: 'contract_surface_broken' },
        select: { details: true },
      })
      expect(rows.length).toBeGreaterThan(0)
      // And it does not claim evidence it does not have: nothing else was
      // probed, so it may not say other projects answered (v8 qualification
      // found the unconditional sentence on exactly this single-project pass).
      for (const r of rows) {
        const hint = String((r.details as any).hint)
        expect(hint).toMatch(/^No other project answered on this surface/)
        expect(hint).not.toMatch(/other projects? answered on this surface in the same pass/)
      }
    } finally {
      await ingress.close()
      await dropProject(only)
    }
  }, 60_000)

  it("still files a failure that is genuinely one project's own", async () => {
    // The guard must not blind the detector: one project's broken db surface,
    // while its neighbours answer, is that project's finding, once it has
    // failed two passes in a row.
    const ps = [await builtProject(), await builtProject(), await builtProject()]
    const broken = ps[0]
    const ingress = await stubIngress({ db: new Set([broken.projectId]) })
    process.env.CONTRACT_PROBE_ORIGIN = ingress.origin
    try {
      await runContractSweep({ projectIds: ps.map(p => p.projectId) })
      const sweep = await runContractSweep({ projectIds: ps.map(p => p.projectId) })

      expect(sweep.platformFaults).toEqual([])
      const rows = await prisma.healthFinding.findMany({
        where: { projectId: { in: ps.map(p => p.projectId) }, type: 'contract_surface_broken' },
        select: { projectId: true, details: true },
      })
      expect(rows).toHaveLength(1)
      expect(rows[0].projectId).toBe(broken.projectId)
      expect((rows[0].details as any).surface).toBe('db')
      // The comparison that makes it this project's fault, stated with its count.
      expect((rows[0].details as any).hint).toMatch(/^2 other projects answered on this surface in the same pass/)

      const beat = JSON.parse((await heartbeat(ps[1].projectId))!.value)
      expect(beat.ok).toBe(true)
    } finally {
      await ingress.close()
      for (const p of ps) await dropProject(p)
    }
  }, 60_000)

  it('asks no one about a surface that failed one pass and answered the next', async () => {
    // Production QA (2026-11-09): right after a restore, a contract finding
    // appeared and vanished a minute later. One failing pass is recorded in
    // the heartbeat, not put in front of a person.
    const ps = [await builtProject(), await builtProject(), await builtProject()]
    const flaky = ps[0]
    const failing = await stubIngress({ db: new Set([flaky.projectId]) })
    process.env.CONTRACT_PROBE_ORIGIN = failing.origin
    try {
      const first = await runContractSweep({ projectIds: ps.map(p => p.projectId) })
      expect(first.broken).toBe(1)
      // The failure is on record for the next pass to confirm.
      expect(JSON.parse((await heartbeat(flaky.projectId))!.value)).toMatchObject({ ok: false, brokenSurfaces: ['db'] })
    } finally {
      await failing.close()
    }
    const healthy = await stubIngress()
    process.env.CONTRACT_PROBE_ORIGIN = healthy.origin
    try {
      await runContractSweep({ projectIds: ps.map(p => p.projectId) })
      const rows = await prisma.healthFinding.findMany({
        where: { projectId: { in: ps.map(p => p.projectId) }, type: 'contract_surface_broken' },
      })
      expect(rows).toEqual([])
      expect(JSON.parse((await heartbeat(flaky.projectId))!.value)).toMatchObject({ ok: true })
    } finally {
      await healthy.close()
      for (const p of ps) await dropProject(p)
    }
  }, 60_000)

  it("treats a refused connection as the platform's, whoever it happened to", () => {
    const refused = (surface: ProbeResult['surface']): ProbeResult => ({
      surface, ok: false, critical: true, detail: 'probe error: fetch failed', transport: 'unreachable', durationMs: 1,
    })
    const passed = (surface: ProbeResult['surface']): ProbeResult => ({
      surface, ok: true, critical: true, detail: 'ok', durationMs: 1,
    })
    const out = attributeContractFailures([
      { projectId: 'only', results: [passed('healthz'), refused('db')] },
    ])
    expect(out.tenantBroken.size).toBe(0)
    expect(out.platformFaults.map(f => f.kind)).toEqual(['surface_unreachable'])
    expect([...(out.unknown.get('only') ?? [])]).toEqual(['db'])
  })

  describe('across regions, each with its own data plane', () => {
    const failed = (surface: ProbeResult['surface']): ProbeResult => ({
      surface, ok: false, critical: true, detail: 'HTTP 502', status: 502, durationMs: 1,
    })
    const passed = (surface: ProbeResult['surface']): ProbeResult => ({
      surface, ok: true, critical: true, detail: 'ok', durationMs: 1,
    })
    const home = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']
    const regionOf = (id: string) => (id.startsWith('v') ? 'us-east-1' : 'ap-south-1')

    it("files one region's outage as that region's, not as each of its tenants'", () => {
      // Two of eight projects: under the fleet share, so fleet numbers alone
      // file both as tenant faults.
      const outcomes = [
        ...home.map(projectId => ({ projectId, results: [passed('db')] })),
        { projectId: 'v1', results: [failed('db')] },
        { projectId: 'v2', results: [failed('db')] },
      ]
      expect(attributeContractFailures(outcomes).tenantBroken.size).toBe(2)

      const out = attributeAcrossRegions(outcomes, regionOf)
      expect(out.tenantBroken.size).toBe(0)
      expect(out.platformFaults).toEqual([
        expect.objectContaining({ kind: 'surface_failing_fleetwide', surface: 'db', region: 'us-east-1', projectIds: ['v1', 'v2'] }),
      ])
      expect([...(out.unknown.get('v1') ?? [])]).toEqual(['db'])
    })

    it('keeps an outage everywhere one fleet-wide fault, even for a region with a single project', () => {
      const outcomes = [...home, 'v1'].map(projectId => ({ projectId, results: [failed('functions')] }))
      const out = attributeAcrossRegions(outcomes, regionOf)
      expect(out.platformFaults).toHaveLength(1)
      expect(out.platformFaults[0]).toMatchObject({ kind: 'surface_failing_fleetwide', surface: 'functions' })
      expect(out.platformFaults[0].region).toBeUndefined()
      expect(out.tenantBroken.size).toBe(0)
    })

    it("still files a failure that is one project's own", () => {
      const outcomes = [
        ...home.map(projectId => ({ projectId, results: [passed('storage')] })),
        { projectId: 'v1', results: [passed('storage')] },
        { projectId: 'v2', results: [failed('storage')] },
      ]
      const out = attributeAcrossRegions(outcomes, regionOf)
      expect(out.platformFaults).toEqual([])
      expect([...out.tenantBroken.keys()]).toEqual(['v2'])
    })
  })

  it('withdraws rows that never described a tenant fault', async () => {
    const built = await builtProject()
    const named = await namedProject()
    try {
      const legacy = await prisma.healthFinding.create({
        data: {
          projectId: built.projectId, type: 'contract_surface_broken', severity: 'critical',
          status: 'pending_approval',
          details: { surface: 'runtime', detail: 'runtime unreachable at http://127.0.0.1:3001' },
        },
      })
      const onUnbuilt = await prisma.healthFinding.create({
        data: {
          projectId: named.projectId, type: 'workflow_broken', severity: 'warning',
          status: 'pending_approval', details: { workflow: 'user_auth_flow' },
        },
      })

      await reapUnattributableFindings()

      const after = await prisma.healthFinding.findMany({
        where: { id: { in: [legacy.id, onUnbuilt.id] } },
        select: { id: true, status: true, details: true },
      })
      const byId = new Map(after.map(r => [r.id, r]))
      expect(byId.get(legacy.id)?.status).toBe('dismissed')
      expect((byId.get(legacy.id)?.details as any).withdrawnBy).toBe('platform_fault')
      expect(byId.get(onUnbuilt.id)?.status).toBe('dismissed')
      expect((byId.get(onUnbuilt.id)?.details as any).withdrawnBy).toBe('not_built')
    } finally {
      await dropProject(built)
      await dropProject(named)
    }
  })

  it('never probes the contract from the per-project observer', async () => {
    process.env.CONTRACT_PROBE_ORIGIN = 'http://127.0.0.1:9'
    const p = await builtProject()
    try {
      await runObserverForProject(p.projectId)
      expect(
        await prisma.healthFinding.count({ where: { projectId: p.projectId, type: 'contract_surface_broken' } }),
      ).toBe(0)
    } finally {
      await dropProject(p)
    }
  }, 60_000)
})

// ── Verifier accounts are never counted as people ────────────────────────────

import { trackEndUserActive } from '@/lib/quota/kernel'

// ── The sweep spreads its probes, and re-checks before blaming a tenant ─────

describe('the contract sweep spreads its probes across the minute', () => {
  // Probed five projects at a time, back to back from second 40, the sweep
  // slowed every request the web process answered for as long as the fleet
  // took (production QA, 2026-12-03: seconds 40-49).
  const savedOrigin = process.env.CONTRACT_PROBE_ORIGIN
  afterEach(() => {
    if (savedOrigin === undefined) delete process.env.CONTRACT_PROBE_ORIGIN
    else process.env.CONTRACT_PROBE_ORIGIN = savedOrigin
  })

  it('starts each project at its own moment across the window, never more than two at once', async () => {
    const ps = [] as Array<{ userId: string; projectId: string }>
    for (let i = 0; i < 8; i++) ps.push(await builtProject())
    const first = new Map<string, number>()
    const last = new Map<string, number>()
    const ingress = await stubIngress({
      onRequest: (id) => { if (!first.has(id)) first.set(id, Date.now()) },
      onRespond: (id) => { last.set(id, Date.now()) },
    })
    process.env.CONTRACT_PROBE_ORIGIN = ingress.origin
    try {
      const result = await runContractSweep({ projectIds: ps.map(p => p.projectId), windowMs: 2_000 })
      expect(result.processed).toBe(8)

      const starts = [...first.values()].sort((a, b) => a - b)
      // Eight starts a quarter of a second apart: the last is most of the
      // window after the first, not a few milliseconds.
      expect(starts[starts.length - 1] - starts[0]).toBeGreaterThanOrEqual(1_500)

      // From each project's first probe arriving to its last answer: never
      // more than two projects at once.
      const edges = ps
        .flatMap(p => [[first.get(p.projectId)!, 1], [last.get(p.projectId)!, -1]] as Array<[number, number]>)
        .sort((a, b) => a[0] - b[0] || a[1] - b[1])
      let inFlight = 0
      let most = 0
      for (const [, step] of edges) {
        inFlight += step
        most = Math.max(most, inFlight)
      }
      expect(most).toBeLessThanOrEqual(2)
    } finally {
      await ingress.close()
      for (const p of ps) await dropProject(p)
    }
  }, 60_000)

  it("calls a fault that reached only the last projects of the pass the platform's, once the re-check sees it everywhere", async () => {
    // Storage breaks for everyone while the pass is under way: only the
    // projects probed after that fail it, too few for the fleet share. The
    // re-check probes one of them again beside projects that answered, at one
    // moment, and finds them failing too.
    const ps = [] as Array<{ userId: string; projectId: string }>
    for (let i = 0; i < 6; i++) ps.push(await builtProject())
    const storage = new Set<string>()
    const seen = new Set<string>()
    const ingress = await stubIngress({
      storage,
      onRequest: (id) => {
        seen.add(id)
        if (seen.size > 4) for (const p of ps) storage.add(p.projectId)
      },
    })
    process.env.CONTRACT_PROBE_ORIGIN = ingress.origin
    try {
      const result = await runContractSweep({ projectIds: ps.map(p => p.projectId), windowMs: 1_200 })
      expect(result.broken).toBe(0)
      expect(result.platformFaults).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'surface_failing_fleetwide', surface: 'storage' })]),
      )
      expect(
        await prisma.healthFinding.count({ where: { projectId: { in: ps.map(p => p.projectId) }, type: 'contract_surface_broken' } }),
      ).toBe(0)
    } finally {
      await ingress.close()
      for (const p of ps) await dropProject(p)
    }
  }, 60_000)

  it("leaves a failure that cleared by the re-check to no one", async () => {
    // One project's storage fails once, then answers: a moment, not a fault.
    const ps = [await builtProject(), await builtProject(), await builtProject()]
    const storage = new Set<string>([ps[0].projectId])
    const ingress = await stubIngress({
      storage,
      onRespond: (id, surface) => { if (id === ps[0].projectId && surface === 'storage') storage.delete(id) },
    })
    process.env.CONTRACT_PROBE_ORIGIN = ingress.origin
    try {
      const result = await runContractSweep({ projectIds: ps.map(p => p.projectId) })
      expect(result.broken).toBe(0)
      expect(result.platformFaults).toEqual([])
    } finally {
      await ingress.close()
      for (const p of ps) await dropProject(p)
    }
  }, 60_000)
})

describe("synthetic probe sign-ins never count toward a customer's active users", () => {
  it("records a real end user and ignores the signed probe's own check account", async () => {
    const p = await builtProject()
    try {
      await trackEndUserActive(p.projectId, randomUUID(), '__cv_abc123@backenly.internal', { platformProbe: true })
      expect(await prisma.projectActiveUser.count({ where: { projectId: p.projectId } })).toBe(0)

      await trackEndUserActive(p.projectId, randomUUID(), 'real.person@example.com')
      expect(await prisma.projectActiveUser.count({ where: { projectId: p.projectId } })).toBe(1)
    } finally {
      await dropProject(p)
    }
  })
})

// ── The critical email tells the truth ───────────────────────────────────────

import * as platformNotifications from '@/lib/notifications/platform'
import { notifyCritical, CRITICAL_ALERT_CONFIRM_MS } from '@/lib/services/workspace-observer'
import { buildNotificationEmail } from '@/lib/notifications/email-templates'
import type { RawFinding } from '@/lib/core/types'

const critical: RawFinding = {
  type: 'missing_rls',
  severity: 'critical',
  autoFixable: false,
  details: { tableName: 'todos' },
}
const ago = (ms: number) => new Date(Date.now() - ms)

// Wrapped rather than replaced: every other block in this file gets the real
// function. The email block stubs it so no test sends real mail, and counts
// the calls. (jest.mock is hoisted to the top of the file.)
jest.mock('@/lib/notifications/platform', () => {
  const actual = jest.requireActual('@/lib/notifications/platform')
  return { ...actual, createPlatformNotification: jest.fn(actual.createPlatformNotification) }
})

// The mail transport, replaced only by a test that sets it: everything else
// in this file gets the real one (none configured, so mail is logged).
let mockTransport: { sendMail: jest.Mock } | null = null
jest.mock('@/lib/email/smtp-transport', () => {
  const actual = jest.requireActual('@/lib/email/smtp-transport')
  return { ...actual, buildEnvSmtpTransport: (nodemailer: unknown) => mockTransport ?? actual.buildEnvSmtpTransport(nodemailer) }
})

describe('the critical email tells the truth', () => {
  const send = platformNotifications.createPlatformNotification as unknown as jest.Mock
  const real = jest.requireActual('@/lib/notifications/platform').createPlatformNotification
  beforeEach(() => {
    send.mockReset()
    send.mockResolvedValue(undefined)
  })
  afterEach(() => {
    send.mockReset()
    send.mockImplementation(real)
  })

  it('does not page on a finding seen for the first time', async () => {
    const p = await builtProject()
    try {
      await notifyCritical(p.projectId, [{ finding: critical, firstDetectedAt: new Date() }])
      expect(send).not.toHaveBeenCalled()
    } finally {
      await dropProject(p)
    }
  })

  it('pages once for a confirmed critical, as a health alert', async () => {
    const p = await builtProject()
    try {
      await notifyCritical(p.projectId, [{ finding: critical, firstDetectedAt: ago(CRITICAL_ALERT_CONFIRM_MS + 1000) }])
      expect(send).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0][0].type).toBe('health_alert')
      expect(send.mock.calls[0][0].metadata.summaries[0]).toMatch(/todos/)
    } finally {
      await dropProject(p)
    }
  })

  it('stores the issues as the review queue folds them, and the email says since when they waited', async () => {
    // Two tables whose owner Backenly cannot work out: one cause, so one row in
    // the queue and in the email, waiting since the older was first seen.
    const p = await builtProject()
    const undecidable = (tableName: string): RawFinding => ({
      type: 'missing_rls',
      severity: 'critical',
      autoFixable: false,
      details: { tableName, rlsTemplate: null, rlsBasis: 'undecidable' },
    })
    const older = ago(3 * 24 * 60 * 60 * 1000)
    try {
      await notifyCritical(p.projectId, [
        { finding: undecidable('todos'), firstDetectedAt: ago(CRITICAL_ALERT_CONFIRM_MS + 1000) },
        { finding: undecidable('notes'), firstDetectedAt: older },
      ])
      const { title, metadata } = send.mock.calls[0][0]
      expect(metadata.projectName).toBe('To-do list')
      expect(metadata.firstDetectedAt).toBe(older.toISOString())
      expect(metadata.issues).toEqual([
        expect.objectContaining({
          title: '2 tables exposing user data have no row-level security',
          subjects: ['todos', 'notes'],
          findings: 2,
        }),
      ])

      const { subject, text } = buildNotificationEmail('health_alert', title, '', metadata)
      expect(subject).toBe('2 critical issues in To-do list')
      expect(text).toContain('Backenly will not enable row-level security on these tables until it knows who owns a row')
      expect(text).toMatch(/They’re waiting for you on the Autonomy page, the oldest since \w+ \d+, \d{4}\./)
    } finally {
      await dropProject(p)
    }
  })

  it('sends exactly one email when two scans race', async () => {
    const p = await builtProject()
    try {
      const confirmed = [{ finding: critical, firstDetectedAt: ago(CRITICAL_ALERT_CONFIRM_MS + 1000) }]
      await Promise.all([
        notifyCritical(p.projectId, confirmed),
        notifyCritical(p.projectId, confirmed),
        notifyCritical(p.projectId, confirmed),
      ])
      // Each channel has its own slot, so racing passes may split them: one
      // sends the email and another saves the in-app notice. Either way the
      // owner gets one email, and never a second notice.
      const channels = send.mock.calls.map(([n]) => ({ ...(n as { channels?: { inApp?: boolean; email?: boolean } }).channels }))
      expect(channels.filter(c => c.email)).toHaveLength(1)
      expect(channels.filter(c => c.inApp).length).toBeLessThanOrEqual(1)
    } finally {
      await dropProject(p)
    }
  })

  it('holds the window even when the owner turned in-app alerts off', async () => {
    // The old dedup looked for the in-app row, so with in-app off it found
    // nothing and emailed on every scan.
    const p = await builtProject()
    try {
      await prisma.notificationPreference.create({
        data: { userId: p.userId, type: 'health_alert', emailEnabled: true, inAppEnabled: false },
      })
      const confirmed = [{ finding: critical, firstDetectedAt: ago(CRITICAL_ALERT_CONFIRM_MS + 1000) }]
      await notifyCritical(p.projectId, confirmed)
      await notifyCritical(p.projectId, confirmed)
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      await prisma.notificationPreference.deleteMany({ where: { userId: p.userId } })
      await dropProject(p)
    }
  })

  it('tries the email again on the next pass when it was not sent, without a second in-app notice', async () => {
    // The slot used to be claimed before sending and kept whatever happened,
    // and the send error was swallowed: one mail failure silenced the
    // project's critical alerts for a day.
    const p = await builtProject()
    send.mockImplementation(real)
    mockTransport = { sendMail: jest.fn().mockRejectedValueOnce(new Error('421 4.7.0 try again later')).mockResolvedValue({}) }
    const notices = () => prisma.platformNotification.count({ where: { userId: p.userId, type: 'health_alert' } })
    try {
      const confirmed = [{ finding: critical, firstDetectedAt: ago(CRITICAL_ALERT_CONFIRM_MS + 1000) }]
      await notifyCritical(p.projectId, confirmed)
      expect(mockTransport.sendMail).toHaveBeenCalledTimes(1)
      expect(await notices()).toBe(1)

      await notifyCritical(p.projectId, confirmed)
      expect(mockTransport.sendMail).toHaveBeenCalledTimes(2)
      expect(await notices()).toBe(1)

      // Both went out: the day's window holds again.
      await notifyCritical(p.projectId, confirmed)
      expect(mockTransport.sendMail).toHaveBeenCalledTimes(2)
      expect(await notices()).toBe(1)
    } finally {
      mockTransport = null
      await prisma.platformNotification.deleteMany({ where: { userId: p.userId } })
      await dropProject(p)
    }
  })

  it('keeps when a finding was first seen across repeated writes', async () => {
    // Confirmation depends on this: detectedAt moves on every write.
    const ps = [await builtProject(), await builtProject(), await builtProject()]
    const ingress = await stubIngress({ db: new Set([ps[0].projectId]) })
    process.env.CONTRACT_PROBE_ORIGIN = ingress.origin
    try {
      // Two failing passes file it; the third writes it again.
      await runContractSweep({ projectIds: ps.map(p => p.projectId) })
      await runContractSweep({ projectIds: ps.map(p => p.projectId) })
      const first = await prisma.healthFinding.findFirstOrThrow({
        where: { projectId: ps[0].projectId, type: 'contract_surface_broken' },
      })
      await new Promise(r => setTimeout(r, 50))
      await runContractSweep({ projectIds: ps.map(p => p.projectId) })
      const second = await prisma.healthFinding.findFirstOrThrow({ where: { id: first.id } })

      expect((second.details as any).firstDetectedAt).toBe((first.details as any).firstDetectedAt)
      expect(second.detectedAt.getTime()).toBeGreaterThan(first.detectedAt.getTime())
    } finally {
      delete process.env.CONTRACT_PROBE_ORIGIN
      await ingress.close()
      for (const p of ps) await dropProject(p)
    }
  }, 60_000)

  it('never renders a project name as markup', () => {
    const { html } = buildNotificationEmail(
      'health_alert',
      '1 critical issue in "<img src=x onerror=alert(1)>"',
      'Backenly found a problem.',
      { summaries: ['<script>steal()</script>'], actionUrl: 'https://backenly.com/app' },
    )
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;img src=x')
    expect(html).toContain('/app/settings?tab=notifications')
  })
})

// ── Monitoring never provisions ──────────────────────────────────────────────

import { ensureAuthUsersTable, AuthNotProvisionedError } from '@/lib/services/end-user-auth-table'

async function schemaExists(projectId: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name = $1`,
    `workspace_${projectId}`,
  )
  return rows[0].n === 1
}

describe('a verifier account never provisions end-user auth', () => {
  it('refuses to create the schema or the users table for a probe signup', async () => {
    // The self-host restore failed because the contract probe's signup ran
    // CREATE SCHEMA between the platform replay and the workspace replay.
    const p = await builtProject()
    try {
      expect(await schemaExists(p.projectId)).toBe(false)
      await expect(
        ensureAuthUsersTable(p.projectId, { email: '__cv_probe@backenly.internal' }),
      ).rejects.toBeInstanceOf(AuthNotProvisionedError)
      expect(await schemaExists(p.projectId)).toBe(false)
    } finally {
      await dropProject(p)
    }
  })

  it('still provisions for a real person, and lets a verifier use what exists', async () => {
    const p = await builtProject()
    try {
      const real = await ensureAuthUsersTable(p.projectId, { email: 'first.user@example.com' })
      expect(real.schemaName).toBe(`workspace_${p.projectId}`)
      expect(await schemaExists(p.projectId)).toBe(true)

      const probe = await ensureAuthUsersTable(p.projectId, { email: '__cv_probe@backenly.internal' })
      expect(probe.schemaName).toBe(real.schemaName)
    } finally {
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "workspace_${p.projectId}" CASCADE`)
      await dropProject(p)
    }
  })
})

afterAll(async () => {
  // Every block above opens workspace pools through the observer and sweep;
  // CI runs all core suites in one process, so they are closed here.
  const { closeAllWorkspacePools } = await import('@/lib/services/workspace-pool')
  await closeAllWorkspacePools()
  await prisma.$disconnect()
})
