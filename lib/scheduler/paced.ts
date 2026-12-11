/**
 * A per-minute fleet pass starts its projects across the minute, not at :00.
 *
 * The autonomy reconciler and the infrastructure scan (instrumentation.ts)
 * each run every minute in the web process that answers requests, and with the
 * contract sweep each started every project at :00, five at a time. Production
 * QA measured it with nothing else running (2026-12-02, 08:49-08:53 UTC, a
 * probe a second): in the first 15 s of every minute the data API answered in
 * 359 ms median and up to 2.4 s, against 84 ms in the rest of the minute,
 * /api/health/live, which reads no database, took up to 1.7 s, and switching
 * a function off over MCP took 9.5 s. Started together, the passes grow with
 * the fleet too: five at a time at about a second each, a few hundred projects
 * would keep them busy the whole minute.
 *
 * allSettledPaced gives each project its own start inside the first
 * `windowMs` of the pass, evenly spaced, in an order fixed by a hash of the
 * pass's name and the project. A project is still seen once a minute, at about
 * the same second each minute, and the passes interleave instead of piling up.
 * With more projects than the window spaces at `concurrency`, it runs as
 * allSettledBounded does (lib/scheduler/bounded.ts): `concurrency` at a time,
 * back to back.
 *
 * The projects a minute could not reach go first the next minute: each pass
 * starts its projects least recently started first, the hash breaking ties. In
 * a fixed order, a pass that could not start every project before its deadline
 * skipped the same ones every minute (about 275 projects at five at a time and
 * a second each), so the tail of the fleet was never repaired or scanned, and
 * only a log line said so. A pass that keeps up starts them in the same order
 * every minute, since the order they last started in is the hash order. A
 * project left unstarted for BEHIND_AFTER_MS is reported through `onBehind`.
 *
 * Per pass, across ticks:
 *   - at most `concurrency` runs at once, counting a slow run left from the
 *     tick before;
 *   - a project still running from an earlier tick is skipped, never run twice
 *     at once, and a run that is merely slow never holds the others back;
 *   - a tick that finds the previous one still starting its projects is
 *     skipped whole: the pass then runs as often as it can, never piling ticks
 *     up behind each other;
 *   - once this process no longer leads its region's scheduler, nothing more
 *     is started: the rest is the new leader's;
 *   - a minute stops starting projects by START_DEADLINE_MS, and a run that
 *     never ends gives its slot back after SLOT_TIMEOUT_MS, so hung runs cost
 *     their own projects, never the whole pass.
 *
 * The contract sweep paces its probes too, and re-checks at one moment any
 * failure it would file against a tenant, since its projects are no longer
 * probed together (runContractSweep, lib/services/workspace-observer.ts).
 *
 * The passes still run in the web process. Moving them to a process of their
 * own is the larger fix; this removes the spike until then.
 */

import { createHash } from 'crypto'

/**
 * How long a per-minute pass spreads its starts over: half the minute, so the
 * last project started has the other half to finish before the next tick.
 */
export const FLEET_PASS_WINDOW_MS = 30_000

/** A project not run this tick: still running from an earlier one, the pass is behind, or this process stopped leading. */
export interface PacedSkip {
  status: 'skipped'
}

export type PacedResult<R> = PromiseSettledResult<R> | PacedSkip

export interface PaceOptions<T> {
  /** The pass's name. It orders the starts and keys the pass's state across ticks. */
  pass: string
  /** The project an item is. */
  key: (item: T) => string
  /** Spread the starts over this long. Default FLEET_PASS_WINDOW_MS; 0 starts them as slots free. */
  windowMs?: number
  /** At most this many runs of the pass at once. Default 5, what each pass ran before. */
  concurrency?: number
  /** Whether this process still leads its region's scheduler. Once false, nothing more starts. */
  isLeader?: () => boolean
  /**
   * Stop starting projects this long after the call began: the rest are
   * skipped, and the next minute starts fresh. Default START_DEADLINE_MS.
   */
  startDeadlineMs?: number
  /**
   * A run still going after this long stops counting against the pass's limit,
   * so runs that never finish cannot stop the pass. Its project stays busy
   * (never run twice at once) until it really ends. Default SLOT_TIMEOUT_MS.
   */
  slotTimeoutMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /**
   * Called, at most once per BEHIND_REPORT_EVERY_MS for each pass, with the
   * projects this pass has not started for BEHIND_AFTER_MS, while this process
   * leads its scheduler: a pass that cannot keep up is said where an operator
   * looks, not only in a log line.
   */
  onBehind?: (report: PassBehind) => void
}

/** A pass that has not started some of its projects for BEHIND_AFTER_MS. */
export interface PassBehind {
  pass: string
  /** The projects not started for BEHIND_AFTER_MS. */
  keys: string[]
  /** How many projects the pass was given. */
  total: number
  /** The longest any of them has waited, in ms. */
  longestWaitMs: number
}

/** A project a pass has not started for this long is reported (onBehind). */
export const BEHIND_AFTER_MS = 5 * 60_000

/** How often a pass that stays behind is reported again. */
export const BEHIND_REPORT_EVERY_MS = 10 * 60_000

/** A minute stops starting projects before the next one is due. */
export const START_DEADLINE_MS = 55_000

/** How long a run may hold one of the pass's slots. */
export const SLOT_TIMEOUT_MS = 120_000

/** One pass's state, shared by its ticks. */
interface PassState {
  /** The projects running now. */
  busy: Set<string>
  /** How many runs are going. */
  active: number
  /** A tick waiting for a run to end before it starts its next project. */
  waiting: Array<() => void>
  /** Whether a tick is still starting its projects. */
  starting: boolean
  /** When each project last started in this pass. */
  lastStarted: Map<string, number>
  /** When this process first saw each project in this pass. */
  firstSeen: Map<string, number>
  /** When the pass was last reported behind. */
  lastBehindReport: number
}

const passes = new Map<string, PassState>()

function stateOf(pass: string): PassState {
  let s = passes.get(pass)
  if (!s) {
    s = { busy: new Set(), active: 0, waiting: [], starting: false, lastStarted: new Map(), firstSeen: new Map(), lastBehindReport: -Infinity }
    passes.set(pass, s)
  }
  return s
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    // Never what keeps a stopping process alive.
    setTimeout(resolve, ms).unref?.()
  })

/**
 * Wait until a run frees a slot (true) or `ms` passes (false). A wait that
 * times out leaves the queue, so a later wake-up is never spent on it.
 */
function slotFreed(state: PassState, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const wake = () => {
      if (timer) clearTimeout(timer)
      resolve(true)
    }
    state.waiting.push(wake)
    timer = setTimeout(() => {
      const at = state.waiting.indexOf(wake)
      if (at >= 0) state.waiting.splice(at, 1)
      resolve(false)
    }, Math.max(0, ms))
    timer.unref?.()
  })
}

/**
 * The order a pass starts `items` in, as indexes into `items`: by a hash of the
 * pass's name and each item's key, so it holds from one minute to the next and
 * differs from pass to pass.
 */
export function pacedOrder<T>(items: readonly T[], pass: string, key: (item: T) => string): number[] {
  return items
    .map((item, index) => ({ index, rank: createHash('sha256').update(`${pass}\n${key(item)}`).digest('hex') }))
    .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.index - b.index))
    .map((x) => x.index)
}

/**
 * `order` (indexes into `keys`) re-ordered least recently started first:
 * never started, then the oldest start. Stable, so equal starts keep `order`.
 */
export function leastRecentlyStarted(order: readonly number[], keys: readonly string[], lastStarted: ReadonlyMap<string, number>): number[] {
  const at = (i: number) => lastStarted.get(keys[i]) ?? -Infinity
  return order
    .map((index, rank) => ({ index, rank }))
    .sort((a, b) => at(a.index) - at(b.index) || a.rank - b.rank)
    .map((x) => x.index)
}

/**
 * Promise.allSettled over `items`, each started at its own moment in the
 * window, under the pass's limits above. Results are in the order of `items`;
 * a skipped item answers { status: 'skipped' }. One failure never stops the
 * rest, and a synchronous throw from `fn` is a rejection.
 */
export async function allSettledPaced<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
  options: PaceOptions<T>,
): Promise<PacedResult<R>[]> {
  const windowMs = Math.max(0, options.windowMs ?? FLEET_PASS_WINDOW_MS)
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 5) || 1)
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? realSleep
  const isLeader = options.isLeader ?? (() => true)
  const startDeadlineMs = Math.max(0, options.startDeadlineMs ?? START_DEADLINE_MS)
  const slotTimeoutMs = Math.max(0, options.slotTimeoutMs ?? SLOT_TIMEOUT_MS)
  const state = stateOf(options.pass)
  const results: PacedResult<R>[] = new Array(items.length)

  // The last tick is still starting its projects: this pass is behind.
  if (state.starting) {
    for (let i = 0; i < items.length; i++) results[i] = { status: 'skipped' }
    return results
  }

  const keys = items.map(options.key)
  const start = now()
  // Forget projects the pass no longer has, and note when each new one arrived.
  const present = new Set(keys)
  for (const k of [...state.lastStarted.keys()]) if (!present.has(k)) state.lastStarted.delete(k)
  for (const k of [...state.firstSeen.keys()]) if (!present.has(k)) state.firstSeen.delete(k)
  for (const k of keys) if (!state.firstSeen.has(k)) state.firstSeen.set(k, start)
  const order = leastRecentlyStarted(pacedOrder(items, options.pass, options.key), keys, state.lastStarted)
  const spacing = items.length > 0 ? windowMs / items.length : 0
  const runs: Promise<void>[] = []
  // Set once this call has answered: a run that ends later leaves the answer alone.
  let answered = false

  const skipFrom = (n: number) => {
    for (let m = n; m < order.length; m++) results[order[m]] = { status: 'skipped' }
  }

  state.starting = true
  try {
    for (let n = 0; n < order.length; n++) {
      const index = order[n]
      const item = items[index]

      const wait = start + n * spacing - now()
      if (wait > 0) await sleep(wait)
      let late = false
      while (state.active >= concurrency) {
        const left = start + startDeadlineMs - now()
        if (left <= 0 || !(await slotFreed(state, left))) {
          late = true
          break
        }
      }
      // Too late for this minute, or no longer this process's work.
      if (late || !isLeader()) {
        skipFrom(n)
        break
      }
      // No await between this check and the add, so two ticks of one pass can
      // never both start the same project.
      const key = options.key(item)
      if (state.busy.has(key)) {
        results[index] = { status: 'skipped' }
        continue
      }
      state.busy.add(key)
      state.active++
      state.lastStarted.set(key, now())
      // The slot is given back once: when the run ends, or when it has held
      // the slot for slotTimeoutMs, whichever is first. This call waits for
      // the same moment, so a run that never ends cannot hold it either.
      let freed!: () => void
      runs.push(new Promise<void>((resolve) => { freed = resolve }))
      let held = true
      const giveBack = () => {
        if (!held) return
        held = false
        state.active--
        state.waiting.shift()?.()
        freed()
      }
      const overtime = setTimeout(giveBack, slotTimeoutMs)
      overtime.unref?.()
      void (async () => {
        let outcome: PromiseSettledResult<R>
        try {
          outcome = { status: 'fulfilled', value: await fn(item) }
        } catch (reason) {
          outcome = { status: 'rejected', reason }
        }
        clearTimeout(overtime)
        state.busy.delete(key)
        if (!answered) results[index] = outcome
        giveBack()
      })()
    }
  } finally {
    state.starting = false
  }

  await Promise.all(runs)
  answered = true
  reportIfBehind(state, options, keys, now(), isLeader)
  // A run that outlived its slot is reported as still running; when it ends,
  // its project is free for a later minute.
  for (let i = 0; i < results.length; i++) {
    if (!results[i]) {
      results[i] = { status: 'rejected', reason: new Error(`still running after ${Math.round(slotTimeoutMs / 1000)} s`) }
    }
  }
  return results
}

/** Tell `onBehind` about the projects this pass has left unstarted for BEHIND_AFTER_MS. */
function reportIfBehind<T>(state: PassState, options: PaceOptions<T>, keys: string[], at: number, isLeader: () => boolean): void {
  if (!options.onBehind || !isLeader()) return
  if (at - state.lastBehindReport < BEHIND_REPORT_EVERY_MS) return
  let longestWaitMs = 0
  const behind = keys.filter((k) => {
    const wait = at - (state.lastStarted.get(k) ?? state.firstSeen.get(k) ?? at)
    if (wait > longestWaitMs) longestWaitMs = wait
    return wait > BEHIND_AFTER_MS
  })
  if (behind.length === 0) return
  state.lastBehindReport = at
  try {
    options.onBehind({ pass: options.pass, keys: behind, total: keys.length, longestWaitMs })
  } catch {
    /* a report must never break the pass */
  }
}

/**
 * The operator's report of a pass that has fallen behind: the platform-fault
 * channel (an error line and one Sentry issue per pass), since a project the
 * pass cannot reach is the platform's problem, never its owner's.
 */
export function reportPassBehind(report: PassBehind): void {
  void import('@/lib/autonomy/platform-faults')
    .then(({ reportPlatformFault }) =>
      reportPlatformFault({
        kind: 'fleet_pass_behind',
        surface: report.pass,
        projectIds: report.keys,
        detail:
          `${report.pass} has not started ${report.keys.length} of ${report.total} projects for more than ` +
          `${Math.round(BEHIND_AFTER_MS / 60_000)} minutes (the longest ${Math.round(report.longestWaitMs / 60_000)} minutes): ` +
          'the fleet is larger than one minute of this pass can cover',
      }),
    )
    .catch(() => {})
}

/** The keys of the items a paced pass skipped, for its log line. */
export function skippedKeys<T, R>(items: readonly T[], results: PacedResult<R>[], key: (item: T) => string): string[] {
  return items.filter((_, i) => results[i]?.status === 'skipped').map(key)
}
