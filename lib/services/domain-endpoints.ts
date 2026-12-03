/**
 * THE FUNCTIONS BACKENLY GENERATES FOR A TABLE
 * ============================================
 *
 * Creating a table registers, as AiFunction rows, the endpoints that
 * lib/ai/build-runtime/domain-business-logic.ts writes for a recognised kind
 * of table (jobs, wallets, subscriptions, users). Tables built before
 * 2026-11-11 also got a validation schema endpoint, `<table>-schema`, which is
 * still recognised as generated but no longer registered. They are served at /fn/<name> and read the
 * table, so they follow it. GENERATE_API registers them. A restore that removes
 * the table removes them and keeps them exactly as they were, and only undoing
 * that restore puts them back (lib/changes/recovery.ts).
 */

import { createHash } from 'crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { generateDomainEndpoints, type GeneratedEndpoint } from '@/lib/ai/build-runtime/domain-business-logic'

/** The route GENERATE_API records on each one. A row with any other is not, or no longer, a generated one. */
function routeOf(projectId: string, ep: GeneratedEndpoint): string {
  return `${ep.method} /api/v1/${projectId}/fn/${ep.name}`
}

/** What the generator gives the project's tables: each name, with the routes it is registered under. */
export type GeneratedRoutes = Map<string, Set<string>>

/** The endpoints Backenly generates for these tables, as GENERATE_API registers them. */
export function generatedEndpointRoutes(projectId: string, tables: string[]): GeneratedRoutes {
  const routes: GeneratedRoutes = new Map()
  for (const table of tables) {
    for (const ep of generateDomainEndpoints(table, projectId, tables, { includeSchemaEndpoint: true })) {
      const known = routes.get(ep.name) ?? new Set<string>()
      routes.set(ep.name, known.add(routeOf(projectId, ep)))
    }
  }
  return routes
}

/**
 * The project's tables as endpoint generation reads them: the platform's table
 * registry, in the order the tables were registered, then by name. Some code
 * the generator writes depends on the order (a parent table's nested endpoint
 * lists the other tables in it; a job's or the admin endpoints use the first
 * credits, notifications or jobs table they find), and the registry used to be
 * read in whatever order the database returned it. A merge's card plans the
 * endpoints with the new tables after the existing ones (planEndpointsForNewTables)
 * while the CREATE_TABLE it replays read the registry in that unspecified
 * order, so a pinned merge could fail with ENDPOINTS_CHANGED_SINCE_APPROVAL,
 * or another generate_api write other code. Every read that feeds generation,
 * the plans included, reads it here. A table registered later comes later, so
 * the order a table was first registered in is the one it keeps; regenerating
 * an existing table's endpoints (generate_api, or create_table of it) is the
 * only time their code is written again.
 */
export async function registryTables(projectId: string): Promise<string[]> {
  const rows = await prisma.table.findMany({
    where: { projectId },
    select: { name: true },
    orderBy: [{ createdAt: 'asc' }, { name: 'asc' }],
  })
  return rows.map((t) => t.name)
}

/** Whether the platform's table registry has this table (as GENERATE_API looks it up). */
export async function registryHasTable(projectId: string, tableName: string): Promise<boolean> {
  return !!(await prisma.table.findFirst({ where: { projectId, name: tableName }, select: { id: true } }))
}

/** The same, for the project's tables as registration reads them (registryTables). */
export async function projectGeneratedRoutes(projectId: string): Promise<GeneratedRoutes> {
  return generatedEndpointRoutes(projectId, await registryTables(projectId))
}

/**
 * Whether a function is one Backenly generated for a table: a name and route
 * the generator gives one of the project's tables, the manual trigger
 * GENERATE_API registers, and no code an agent deployed over it (codeOrigin
 * 'agent'). They are part of the table's API, not functions a person or an
 * agent made, so the project's function count leaves them out. Production QA
 * (2026-11-09): the Overview said "Functions 9" for a project with two.
 *
 * The route alone does not tell: a function an agent asks Backenly to write
 * (GENERATE_FUNCTION, lib/ai/function-generator.ts) is stored with the same
 * trigger and the same shape of route.
 */
export function isGeneratedEndpoint(
  fn: { name: string; triggerType: string | null; triggerTable: string | null; codeOrigin?: string | null },
  routes: GeneratedRoutes,
): boolean {
  if (fn.codeOrigin === 'agent' || fn.triggerType !== 'manual' || !fn.triggerTable) return false
  return routes.get(fn.name)?.has(fn.triggerTable) ?? false
}

/**
 * What registering a table's generated endpoints does to each, as GENERATE_API
 * would do it now, without doing it:
 *   create   no function has the name: it is created, on;
 *   refresh  a function with the name, trigger and route the generator gives
 *            it, whose code is rewritten (it stays on or off as it is);
 *   same     such a function, already this code: nothing changes;
 *   taken    a function the project made itself has the name (code an agent
 *            deployed, or another trigger or route): it keeps its code.
 *
 * A refresh may rewrite code Backenly's model wrote for an agent's
 * `functions { action: "create" }` that happens to have the same name and
 * route: that function is stored exactly as a generated endpoint is (trigger
 * manual, the same route, codeOrigin 'generated'), so nothing on the row tells
 * them apart. A refresh therefore carries the code it replaces, which every
 * card shows beside the new code, and its pin names both.
 */
export interface PlannedEndpoint {
  name: string
  method: string
  route: string
  description: string
  code: string
  sha256: string
  bytes: number
  effect: 'create' | 'refresh' | 'same' | 'taken'
  /** For a refresh: the code production's function runs now, which the new code replaces. */
  replaces?: { sha256: string; code: string }
}

function codeSha(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex')
}

/** Whether an existing function is the endpoint the generator registered under this name and route. */
function isOwnGenerated(fn: { codeOrigin: string | null; triggerType: string | null; triggerTable: string | null }, route: string): boolean {
  return fn.codeOrigin !== 'agent' && fn.triggerType === 'manual' && fn.triggerTable === route
}

/** A function as planning reads it: enough to tell what registering an endpoint of its name does to it. */
interface ExistingFunction {
  name: string
  codeOrigin: string | null
  triggerType: string | null
  triggerTable: string | null
  generatedCode: string | null
}

/** The plan for one table's endpoints against the functions as they are (or as a merge will have left them). */
function planAgainst(projectId: string, tableName: string, tables: string[], byName: Map<string, ExistingFunction>): PlannedEndpoint[] {
  return generateDomainEndpoints(tableName, projectId, tables).map((ep) => {
    const route = routeOf(projectId, ep)
    const fn = byName.get(ep.name)
    const effect: PlannedEndpoint['effect'] = !fn
      ? 'create'
      : !isOwnGenerated(fn, route)
        ? 'taken'
        : fn.generatedCode === ep.code ? 'same' : 'refresh'
    const before = fn?.generatedCode ?? ''
    return {
      name: ep.name,
      method: ep.method,
      route,
      description: ep.description,
      code: ep.code,
      sha256: codeSha(ep.code),
      bytes: Buffer.byteLength(ep.code, 'utf8'),
      effect,
      ...(effect === 'refresh' ? { replaces: { sha256: codeSha(before), code: before } } : {}),
    }
  })
}

/**
 * What GENERATE_API registers for a table now (PlannedEndpoint), from the
 * platform's table registry (registryTables). A table the registry does not
 * have yet is recorded there before its endpoints are registered, so it comes
 * last, as it is planned here.
 */
export async function planDomainEndpoints(projectId: string, tableName: string, allTables?: string[]): Promise<PlannedEndpoint[]> {
  const tables = allTables ?? (await registryTables(projectId))
  if (!allTables && tableName && !tables.includes(tableName)) tables.push(tableName)
  const names = generateDomainEndpoints(tableName, projectId, tables).map((ep) => ep.name)
  if (names.length === 0) return []
  const existing = await prisma.aiFunction.findMany({
    where: { projectId, name: { in: names } },
    select: { name: true, codeOrigin: true, triggerType: true, triggerTable: true, generatedCode: true },
  })
  return planAgainst(projectId, tableName, tables, new Map(existing.map((f) => [f.name, f])))
}

/** One endpoint's pin: its name and code sha256, and for a refresh the sha256 of the code it replaces. */
export function endpointPin(p: PlannedEndpoint): string {
  return p.effect === 'refresh' && p.replaces ? `${p.name}:${p.sha256}:${p.replaces.sha256}` : `${p.name}:${p.sha256}`
}

/** The endpoints a plan creates or rewrites, as an approval of them is pinned (endpointPin), sorted. */
export function endpointPins(planned: PlannedEndpoint[]): string[] {
  return planned.filter((p) => p.effect === 'create' || p.effect === 'refresh').map(endpointPin).sort()
}

/** An endpoint a merge registers when it creates `table`. */
export interface MergeEndpoint extends PlannedEndpoint {
  table: string
}

/**
 * What creating these tables, in this order, registers: each table's endpoints
 * as GENERATE_API registers them when CREATE_TABLE has just added the table to
 * the registry, with every table created before it in place and every endpoint
 * registered before it counted (an endpoint two new tables both generate is
 * created by the first and refreshed or left by the second). Table names as
 * CREATE_TABLE records them: lower case.
 *
 * The merge's card lists these, its approval is pinned to them
 * (mergeEndpointPins), and the CREATE_TABLE the merge replays for each table
 * refuses, registering nothing, when its own plan then is not the one pinned
 * (lib/ai/minimal-executor.ts executeGenerateAPI): what registers is what the
 * person read, or the merge stops and is restored.
 */
export async function planEndpointsForNewTables(projectId: string, created: string[]): Promise<MergeEndpoint[]> {
  const order = created.map((t) => t.toLowerCase().trim()).filter(Boolean)
  if (order.length === 0) return []
  // In the order CREATE_TABLE will read the registry: the existing tables,
  // then each new one as it is created (registryTables).
  const tables = await registryTables(projectId)
  const existing = await prisma.aiFunction.findMany({
    where: { projectId },
    select: { name: true, codeOrigin: true, triggerType: true, triggerTable: true, generatedCode: true },
  })
  const byName = new Map<string, ExistingFunction>(existing.map((f) => [f.name, f]))
  const out: MergeEndpoint[] = []
  for (const table of order) {
    if (!tables.includes(table)) tables.push(table)
    for (const p of planAgainst(projectId, table, tables, byName)) {
      out.push({ ...p, table })
      if (p.effect === 'create') {
        byName.set(p.name, { name: p.name, codeOrigin: 'generated', triggerType: 'manual', triggerTable: p.route, generatedCode: p.code })
      } else if (p.effect === 'refresh') {
        byName.set(p.name, { ...byName.get(p.name)!, generatedCode: p.code })
      }
    }
  }
  return out
}

/** A merge's endpoint pins: `<table>/<endpointPin>` for each endpoint it creates or rewrites, sorted. */
export function mergeEndpointPins(planned: MergeEndpoint[]): string[] {
  return planned.filter((p) => p.effect === 'create' || p.effect === 'refresh').map((p) => `${p.table}/${endpointPin(p)}`).sort()
}

/** The same pins by table, as each CREATE_TABLE the merge replays checks its own (an empty list pins "registers nothing"). */
export function endpointPinsByTable(created: string[], planned: MergeEndpoint[]): Record<string, string[]> {
  const byTable: Record<string, string[]> = {}
  for (const t of created) byTable[t.toLowerCase().trim()] = []
  for (const p of planned) {
    if (p.effect !== 'create' && p.effect !== 'refresh') continue
    ;(byTable[p.table] ??= []).push(endpointPin(p))
  }
  for (const t of Object.keys(byTable)) byTable[t].sort()
  return byTable
}

/**
 * The line a card lists for an endpoint registering it creates or rewrites:
 * its name, route method, the table it is generated for when one is named, and
 * the sha256 and size of its code; a refresh also names the code it replaces.
 */
export function endpointLine(p: PlannedEndpoint, table?: string): string {
  const what = p.effect === 'create'
    ? 'new'
    : `replaces the code production's ${p.name} runs now, sha256 ${p.replaces?.sha256 ?? '?'}`
  return `function ${p.name} (http ${p.method}${table ? `, generated for ${table}` : ''}, ${what}): code sha256 ${p.sha256}, ${p.bytes} bytes`
}

/**
 * Register the table's generated endpoints: create the ones that are not
 * there, and rewrite the code of the ones that are Backenly's own. A function
 * of the project's own that has one of their names (code an agent deployed,
 * another trigger or route) keeps its code, its trigger and whether it is on;
 * it used to be overwritten and switched on, so generate_api on a users table
 * replaced an agent's auth-reset-password, and turned back on a function a
 * person had switched off. A generated endpoint a person switched off stays
 * off. Returns the endpoints that are the generator's after it.
 */
export async function registerDomainEndpoints(
  projectId: string,
  tableName: string,
  allTables: string[],
): Promise<GeneratedEndpoint[]> {
  const endpoints = generateDomainEndpoints(tableName, projectId, allTables)
  const registered: GeneratedEndpoint[] = []
  for (const ep of endpoints) {
    try {
      const route = routeOf(projectId, ep)
      const existing = await prisma.aiFunction.findFirst({
        where: { projectId, name: ep.name },
        select: { id: true, codeOrigin: true, triggerType: true, triggerTable: true },
      })
      if (existing && !isOwnGenerated(existing, route)) continue
      // history: a table's generated endpoints follow the table (lib/changes/recovery.ts generatedEndpointsFollow)
      if (existing) {
        await prisma.aiFunction.update({ where: { id: existing.id }, data: { description: ep.description, generatedCode: ep.code } })
      } else {
        // history: a table's generated endpoints follow the table (lib/changes/recovery.ts generatedEndpointsFollow)
        await prisma.aiFunction.create({
          data: {
            projectId,
            name: ep.name,
            description: ep.description,
            generatedCode: ep.code,
            triggerType: 'manual',
            triggerTable: route,
            status: 'active',
          },
        })
      }
      registered.push(ep)
    } catch (err: any) {
      console.warn(`[DomainEndpoints] Could not register "${ep.name}":`, err?.message ?? err)
    }
  }
  return registered
}

/** A generated endpoint as it was when a restore removed it, enough to put back exactly that row. */
export interface RemovedEndpoint {
  id: string
  name: string
  description: string
  generatedCode: string
  codeOrigin: string
  triggerType: string
  triggerTable: string | null
  status: string
  lastRun: string | null
  lastError: string | null
  runCount: number
  createdAt: string
}

type AiFunctionRow = Awaited<ReturnType<typeof prisma.aiFunction.findMany>>[number]

/** Writes the rows a removal took, in the removal's own transaction. */
export type RecordRemoved = (rows: RemovedEndpoint[], tx: Prisma.TransactionClient) => Promise<void>

function asRemoved(r: AiFunctionRow): RemovedEndpoint {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    generatedCode: r.generatedCode,
    codeOrigin: r.codeOrigin,
    triggerType: r.triggerType,
    triggerTable: r.triggerTable,
    status: r.status,
    lastRun: r.lastRun?.toISOString() ?? null,
    lastError: r.lastError,
    runCount: r.runCount,
    createdAt: r.createdAt.toISOString(),
  }
}

/**
 * The endpoints generated for tables that are gone, as they are now.
 *
 * A name a remaining table also generates is not among them: the auth and
 * admin endpoints belong to every auth table. Nor is a row that is no longer
 * as GENERATE_API registered it: code an agent deployed over it (codeOrigin
 * 'agent'), or a different trigger or route.
 */
export async function generatedEndpointsOf(projectId: string, removed: string[], remaining: string[]): Promise<AiFunctionRow[]> {
  if (removed.length === 0) return []
  const allTables = [...new Set([...removed, ...remaining])]
  const stillGenerated = new Set(
    remaining.flatMap((t) => generateDomainEndpoints(t, projectId, allTables, { includeSchemaEndpoint: true }).map((ep) => ep.name)),
  )
  const routes = new Map<string, string>()
  for (const t of removed) {
    for (const ep of generateDomainEndpoints(t, projectId, allTables, { includeSchemaEndpoint: true })) {
      if (!stillGenerated.has(ep.name)) routes.set(ep.name, routeOf(projectId, ep))
    }
  }
  if (routes.size === 0) return []
  const rows = await prisma.aiFunction.findMany({
    where: { projectId, name: { in: [...routes.keys()] }, codeOrigin: 'generated', triggerType: 'manual' },
  })
  return rows.filter((r) => r.triggerTable === routes.get(r.name))
}

/**
 * Remove these rows, each only while it is still the code Backenly generated:
 * codeOrigin 'generated', its route, the same code. A row an agent deployed
 * over meanwhile keeps its code; a function's own runs touch only its
 * bookkeeping (runs, last run, last error), which does not count. `record` is
 * handed exactly the rows removed, as they were, in the same transaction: if
 * it cannot be written, nothing is removed.
 */
export async function deleteGeneratedEndpoints(projectId: string, rows: AiFunctionRow[], record?: RecordRemoved): Promise<RemovedEndpoint[]> {
  if (rows.length === 0) return []
  return prisma.$transaction(async (tx) => {
    const taken: RemovedEndpoint[] = []
    for (const r of rows) {
      const still = { id: r.id, projectId, codeOrigin: 'generated', triggerType: 'manual', triggerTable: r.triggerTable, generatedCode: r.generatedCode }
      const now = await tx.aiFunction.findFirst({ where: still })
      if (!now) continue
      // The same condition again, so a deploy committed after that read is not removed either.
      // history: a table's generated endpoints follow the table (lib/changes/recovery.ts generatedEndpointsFollow)
      const { count } = await tx.aiFunction.deleteMany({ where: still })
      if (count > 0) taken.push(asRemoved(now))
    }
    if (taken.length > 0 && record) await record(taken, tx)
    return taken
  })
}

/**
 * Remove the endpoints generated for tables that are gone, and return each row
 * as it was, so undoing the restore can put back exactly those rows: switched
 * off, rewritten or not (generatedEndpointsOf, deleteGeneratedEndpoints).
 */
export async function removeDomainEndpoints(
  projectId: string,
  removed: string[],
  remaining: string[],
  record?: RecordRemoved,
): Promise<RemovedEndpoint[]> {
  return deleteGeneratedEndpoints(projectId, await generatedEndpointsOf(projectId, removed, remaining), record)
}

/**
 * The generated endpoints of a table that was dropped, removed with it, as a
 * restore removes those of a table it takes away. Left behind, each was a
 * callable route over a table that was gone. Inside a change, the change's
 * record keeps each row as it was, so restoring the drop puts back exactly those
 * (lib/changes/recovery.ts generatedEndpointsFollow). Outside one the drop is
 * permanent, and so is this.
 */
export async function removeEndpointsOfDroppedTable(
  projectId: string,
  table: string,
  changeId: string | null,
): Promise<RemovedEndpoint[]> {
  const remaining = await registryTables(projectId)
  const record: RecordRemoved | undefined = changeId
    ? async (functions, tx) => {
        await tx.backendChangeEvent.create({
          data: { changeId, projectId, type: 'generated_endpoints_removed', data: { functions } as unknown as Prisma.InputJsonValue },
        })
      }
    : undefined
  return removeDomainEndpoints(projectId, [table], remaining, record)
}

/**
 * Put back endpoints a restore removed, exactly as it kept them. A name that
 * is in use again (someone made a function of that name since) is left alone.
 * Returns the names put back.
 */
export async function restoreDomainEndpoints(projectId: string, rows: RemovedEndpoint[]): Promise<string[]> {
  const back: string[] = []
  for (const r of rows) {
    try {
      if (await prisma.aiFunction.findFirst({ where: { projectId, name: r.name }, select: { id: true } })) continue
      const taken = await prisma.aiFunction.findUnique({ where: { id: r.id }, select: { id: true } })
      // history: a table's generated endpoints follow the table (lib/changes/recovery.ts generatedEndpointsFollow)
      await prisma.aiFunction.create({
        data: {
          ...(taken ? {} : { id: r.id }),
          projectId,
          name: r.name,
          description: r.description,
          generatedCode: r.generatedCode,
          codeOrigin: r.codeOrigin,
          triggerType: r.triggerType,
          triggerTable: r.triggerTable,
          status: r.status,
          lastRun: r.lastRun ? new Date(r.lastRun) : null,
          lastError: r.lastError,
          runCount: r.runCount,
          createdAt: new Date(r.createdAt),
        },
      })
      back.push(r.name)
    } catch (err: any) {
      console.warn(`[DomainEndpoints] Could not put back "${r.name}":`, err?.message ?? err)
    }
  }
  return back
}
