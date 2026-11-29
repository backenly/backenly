/**
 * Is this project allowed to serve its runtime API right now?
 *
 * One answer, read by the runtime's serving gate (server/lib/serving-gate.ts)
 * in front of EVERY `/api/v1/:projectId` and `/api/v2/:projectId` route.
 *
 * Two things stop a project serving: founder lockdown (`lockedDownAt`) and an
 * inactivity pause (`pausedAt`, set only by Backenly Cloud through
 * lib/projects/pause-lifecycle.ts). Both are refusals this module must never
 * lose to an error, so both get the fail-closed treatment below.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 *
 * Founder lockdown (`Project.lockedDownAt`) is described as sealing a project
 * completely, and until this module it did not. It was checked in exactly three
 * places: the Next-owned v1 middleware and the two bootstrap routes. The Express
 * runtime, which is what actually serves `/db/*`, `/v2/*`, end-user auth,
 * functions and realtime in production, never looked at it. A project locked
 * because it was compromised kept answering full CRUD to anyone holding a key.
 *
 * Adding the check to each router would have recreated the drift that caused
 * it: `v1AuthMiddleware`, `getProjectIdFromAuth`, the v2 handler, end-user auth
 * and OAuth each authenticate differently, and the next route would not know to
 * ask. So the question moves in front of all of them, and this is where it is
 * answered.
 *
 * ── Fail CLOSED, deliberately ───────────────────────────────────────────────
 *
 * Most gates on the hot path fail open (the quota kernel, the build lock), and
 * that is right for them: an outage should not block a user. This one guards an
 * EMERGENCY lockdown, and a database error must never be the thing that unseals
 * a sealed project. So, when the lookup fails:
 *
 *   cached locked      -> still locked (or paused), however stale. An error can
 *   or paused             only ever keep a project refused, never release it.
 *   cached serving     -> serving, but only within STALE_SERVING_GRACE_MS of
 *                         when that answer stopped being fresh. One dropped
 *                         query should not take a live app down.
 *   nothing to go on   -> `unavailable`, which the gate answers with 503.
 *
 * Refusing when there is no trustworthy answer costs nothing real: the data
 * plane reads the same database, so a request this lookup could not serve would
 * have failed a few milliseconds later anyway.
 *
 * ── Bounded, on purpose ─────────────────────────────────────────────────────
 *
 * The key is a project id taken straight from the URL, before authentication.
 * An unbounded map would let anyone grow this process's memory by requesting
 * random UUIDs. The cache is an LRU with a hard ceiling, and `not_found` answers
 * are cached too (briefly) so the same garbage id costs one query, not one per
 * request.
 *
 * ── Staleness ───────────────────────────────────────────────────────────────
 *
 * The runtime and the web app are separate processes. Lockdown is written by
 * the web app, so this cache cannot be invalidated across the process boundary;
 * FRESH_MS is the bound on how long a newly locked or paused project can keep
 * serving from a runtime that had just read it, and on how long a resumed one
 * keeps being refused.
 */
import { authorizingProjectWithAge } from '@/lib/auth-projection/read'
import { authMaxStalenessMs } from '@/lib/auth-projection/mode'
import { noteTenancyEpoch } from '@/lib/data-plane/regional'

export type ProjectServingState =
  | { kind: 'serving' }
  | { kind: 'not_found' }
  | { kind: 'locked'; reason: string | null }
  /**
   * Paused for inactivity (Backenly Cloud only; nothing public sets it). Holds
   * the same fail-closed guarantee as a lock: an error never resumes a project.
   */
  | { kind: 'paused'; pausedAt: Date; reason: string | null }
  /** The lookup failed and there was nothing trustworthy to fall back on. */
  | { kind: 'unavailable' }

type KnownState = Exclude<ProjectServingState, { kind: 'unavailable' }>

/** What a loader reports: null when no such project exists. */
export interface ServingRow {
  lockedDownAt: Date | null
  lockedDownReason: string | null
  pausedAt: Date | null
  pauseReason: string | null
  /**
   * How much longer this answer may be trusted, when it was already old as it
   * was read: one from a region's copy is as old as the copy's watermark. It is
   * cached no longer than that, so the copy's age and the cache's together
   * stay within the bound. Unset for an answer read at home, just now.
   */
  freshForMs?: number
}

export interface ServingStateReaderOptions {
  load: (projectId: string) => Promise<ServingRow | null>
  now?: () => number
  maxEntries?: number
  freshMs?: number
  notFoundFreshMs?: number
  staleServingGraceMs?: number
}

export interface ServingStateReader {
  get(projectId: string): Promise<ProjectServingState>
  /** Drop one project's cached answer, for a writer in the same process. */
  invalidate(projectId: string): void
  size(): number
}

export const FRESH_MS = 15_000
export const NOT_FOUND_FRESH_MS = 5_000
export const STALE_SERVING_GRACE_MS = 60_000
export const MAX_ENTRIES = 10_000

interface Entry {
  state: KnownState
  freshUntil: number
}

function toState(row: ServingRow | null): KnownState {
  if (!row) return { kind: 'not_found' }
  // A lock outranks a pause: it is the operator sealing a compromised project,
  // and resuming must not be the thing that appears to lift it.
  if (row.lockedDownAt) return { kind: 'locked', reason: row.lockedDownReason }
  if (row.pausedAt) return { kind: 'paused', pausedAt: row.pausedAt, reason: row.pauseReason }
  return { kind: 'serving' }
}

/**
 * Build a reader around any loader.
 *
 * Exported so the failure policy can be exercised with a loader that throws on
 * demand. The product uses the single instance below, whose loader is Prisma.
 */
export function createServingStateReader(options: ServingStateReaderOptions): ServingStateReader {
  const now = options.now ?? Date.now
  const maxEntries = options.maxEntries ?? MAX_ENTRIES
  const freshMs = options.freshMs ?? FRESH_MS
  const notFoundFreshMs = options.notFoundFreshMs ?? NOT_FOUND_FRESH_MS
  const staleServingGraceMs = options.staleServingGraceMs ?? STALE_SERVING_GRACE_MS

  // A Map iterates in insertion order, so re-inserting on every hit makes the
  // first key the least recently used one. That is the whole LRU.
  const entries = new Map<string, Entry>()

  function remember(projectId: string, entry: Entry): void {
    entries.delete(projectId)
    entries.set(projectId, entry)
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  async function get(projectId: string): Promise<ProjectServingState> {
    const cached = entries.get(projectId)
    const at = now()

    if (cached && cached.freshUntil > at) {
      remember(projectId, cached)
      return cached.state
    }

    try {
      const row = await options.load(projectId)
      const state = toState(row)
      const fresh = Math.max(0, Math.min(freshMs, row?.freshForMs ?? freshMs))
      remember(projectId, {
        state,
        freshUntil: at + (state.kind === 'not_found' ? notFoundFreshMs : fresh),
      })
      return state
    } catch (err: any) {
      console.error(
        `[ServingState] Could not read project ${projectId}; failing closed:`,
        err?.message ?? err,
      )
      if (cached?.state.kind === 'locked' || cached?.state.kind === 'paused') return cached.state
      if (cached?.state.kind === 'serving' && at - cached.freshUntil <= staleServingGraceMs) {
        return cached.state
      }
      return { kind: 'unavailable' }
    }
  }

  return {
    get,
    invalidate: projectId => {
      entries.delete(projectId)
    },
    size: () => entries.size,
  }
}

// The region's copy while it is fresh, home otherwise (lib/auth-projection/read.ts).
// Any answer is cached only for what is left of the bound after its own age: the
// copy's watermark age, or 0 when home answered. So a lock or pause reaches every
// request within the bound however it was read, in a region running below 15 s
// (staging, 10) as at home (the 15 s ceiling, which is FRESH_MS). When neither can
// answer the loader throws, and the reader fails closed as above.
export function withStalenessBound<T extends object>(
  answer: { row: T | null; ageMs: number },
  boundMs: number = authMaxStalenessMs(),
): (T & { freshForMs: number }) | null {
  return answer.row ? { ...answer.row, freshForMs: boundMs - answer.ageMs } : null
}

// The same read tells this process where the project's data is now: a row read
// at home carries Project.tenancyEpoch, and a project whose data moved to a
// database of its own (lib/data-plane/tenancy-migration.ts) is never resolved
// to its old one again here after this read (lib/data-plane/regional.ts). So
// every door learns of a move within FRESH_MS, as it learns of the pause that
// covers it.
const reader = createServingStateReader({
  load: async projectId => {
    const answer = await authorizingProjectWithAge(projectId)
    const epoch = answer.row?.tenancyEpoch
    if (typeof epoch === 'number') noteTenancyEpoch(projectId, epoch)
    return withStalenessBound(answer)
  },
})

export function getProjectServingState(projectId: string): Promise<ProjectServingState> {
  return reader.get(projectId)
}

export function invalidateProjectServingState(projectId: string): void {
  reader.invalidate(projectId)
}

// ── The paused answer, one contract for every door ───────────────────────────
//
// The runtime gate, the Next-owned v1 middleware, MCP and the storage download
// route all refuse a paused project, and a client must see the same body, code
// and status from each (pausedAnswer). The message says the API is paused and nothing more: a public file
// served straight from a CDN is not stopped by a pause, so this must not
// suggest the project's files went offline or became private.

export const PAUSED_CODE = 'PROJECT_PAUSED'

export const PAUSED_MESSAGE =
  'This project is paused because it has not been used recently. ' +
  'Its owner can resume it from the dashboard.'

/**
 * The pause a deletion sets (lib/projects/deletion.ts): the project is kept for
 * seven days and then removed for good. Every door refuses it as it refuses any
 * paused project, with its own code and status (pausedAnswer below).
 */
export const DELETED_PAUSE_REASON = 'deleted'

/**
 * What a deleted project's API answers with: PROJECT_DELETED and 410 Gone.
 *
 * It answered as any pause does, 503 PROJECT_PAUSED, with words saying it was
 * deleted (production QA, 2026-11-27). A 503 says "try again later", so a
 * client kept retrying a project that no retry brings back, and the code named
 * a pause the owner could not resume. The console already calls this
 * PROJECT_DELETED (app/api/projects/[id]/route.ts). An inactivity pause stays
 * 503 PROJECT_PAUSED: that one ends when its owner resumes it.
 */
export const DELETED_CODE = 'PROJECT_DELETED'
export const DELETED_STATUS = 410
export const PAUSED_STATUS = 503

/** The code and HTTP status a paused project is refused with, by why it is paused. */
export function pausedAnswer(reason: string | null | undefined): { code: string; status: number } {
  return reason === DELETED_PAUSE_REASON
    ? { code: DELETED_CODE, status: DELETED_STATUS }
    : { code: PAUSED_CODE, status: PAUSED_STATUS }
}

export const DELETED_MESSAGE =
  'This project was deleted. Its owner can restore it from the dashboard until it is removed for good, 7 days after it was deleted.'

/**
 * The pause a move to a database of its own sets for its few minutes
 * (lib/data-plane/tenancy-migration.ts): every door answers 503 PROJECT_PAUSED,
 * as for an inactivity pause, and the project serves again by itself when the
 * move ends.
 */
export const MIGRATING_PAUSE_REASON = 'migrating'

export const MIGRATING_MESSAGE =
  'This project is being moved to a database of its own and is back in a few minutes. Nothing needs to be done.'

/** The message for a paused project, by why it is paused. */
export function pausedMessage(reason: string | null | undefined): string {
  if (reason === MIGRATING_PAUSE_REASON) return MIGRATING_MESSAGE
  return reason === DELETED_PAUSE_REASON ? DELETED_MESSAGE : PAUSED_MESSAGE
}

/** Where an owner resumes it, relative to the dashboard origin. */
export function resumePath(projectId: string): string {
  return `/app/projects/${projectId}`
}

export function pausedDetails(
  projectId: string,
  state: { pausedAt: Date; reason: string | null },
): Record<string, string | null> {
  const origin = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/$/, '')
  const deleted = state.reason === DELETED_PAUSE_REASON
  // A deleted project is restored from the Projects page; its own page is gone.
  const path = deleted ? '/app' : resumePath(projectId)
  // Absolute only when this process knows the dashboard's origin. A guessed
  // host would send a self-hoster's users to somebody else's site.
  const resumeUrl = origin ? `${origin}${path}` : null
  return {
    pausedAt: state.pausedAt.toISOString(),
    reason: state.reason,
    resumePath: path,
    resumeUrl,
    // `hint` and `fixUrl` are the fields the SDK's BackenlyError already turns
    // into a console banner, so a developer sees why every call is failing and
    // where to fix it without opening the network tab.
    hint: deleted
      ? 'This project was deleted, so every API call is refused. Its owner can restore it from the Projects page of the ' +
        'Backenly dashboard until it is removed for good, 7 days after it was deleted.'
      : state.reason === MIGRATING_PAUSE_REASON
        ? 'This project is being moved to a database of its own, so every API call is refused for a few minutes. ' +
          'It serves again by itself when the move ends.'
        : 'This project is paused, so every API call is refused until it is resumed. ' +
          'Its owner can resume it from the Backenly dashboard.',
    fixUrl: resumeUrl,
  }
}
