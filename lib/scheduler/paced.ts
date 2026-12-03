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
 * Per pass, across ticks:
 *   - at most `concurrency` runs at once, counting a slow run left from the
 *     tick before;
 *   - a project still running from an earlier tick is skipped, never run twice
 *     at once, and a run that is merely slow never holds the others back;
 *   - a tick that finds the previous one still starting its projects is
 *     skipped whole: the pass then runs as often as it can, never piling ticks
 *     up behind each other;
 *   - once this process no longer leads its region's scheduler, nothing more
 *     is started: the rest is the new leader's.
 *
 * Not for the contract sweep: it compares projects probed at the same moment
 * to tell a platform fault from a tenant's, which spreading would break.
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
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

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
}

const passes = new Map<string, PassState>()

function stateOf(pass: string): PassState {
  let s = passes.get(pass)
  if (!s) {
    s = { busy: new Set(), active: 0, waiting: [], starting: false }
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
  const state = stateOf(options.pass)
  const results: PacedResult<R>[] = new Array(items.length)

  // The last tick is still starting its projects: this pass is behind.
  if (state.starting) {
    for (let i = 0; i < items.length; i++) results[i] = { status: 'skipped' }
    return results
  }

  const order = pacedOrder(items, options.pass, options.key)
  const spacing = items.length > 0 ? windowMs / items.length : 0
  const start = now()
  const runs: Promise<void>[] = []

  state.starting = true
  try {
    for (let n = 0; n < order.length; n++) {
      const index = order[n]
      const item = items[index]

      const wait = start + n * spacing - now()
      if (wait > 0) await sleep(wait)
      while (state.active >= concurrency) await new Promise<void>((resolve) => state.waiting.push(resolve))

      if (!isLeader()) {
        for (let m = n; m < order.length; m++) results[order[m]] = { status: 'skipped' }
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
      runs.push(
        (async () => {
          try {
            results[index] = { status: 'fulfilled', value: await fn(item) }
          } catch (reason) {
            results[index] = { status: 'rejected', reason }
          } finally {
            state.busy.delete(key)
            state.active--
            state.waiting.shift()?.()
          }
        })(),
      )
    }
  } finally {
    state.starting = false
  }

  await Promise.all(runs)
  return results
}

/** The keys of the items a paced pass skipped, for its log line. */
export function skippedKeys<T, R>(items: readonly T[], results: PacedResult<R>[], key: (item: T) => string): string[] {
  return items.filter((_, i) => results[i]?.status === 'skipped').map(key)
}
