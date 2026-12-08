/**
 * A per-minute fleet pass starts its projects across the minute
 * (lib/scheduler/paced.ts), not all at :00.
 *
 * Production QA (2026-12-02, nothing else running): in the first 15 s of every
 * minute the data API answered in 359 ms median and up to 2.4 s, against 84 ms
 * in the rest of the minute, while the reconciler, the infrastructure scan and
 * the contract sweep each started every project at :00 in the web process.
 * The contract sweep keeps its probes together (it compares projects probed
 * at the same moment) and runs at second 40 instead.
 */
import { BEHIND_AFTER_MS, FLEET_PASS_WINDOW_MS, allSettledPaced, pacedOrder, skippedKeys, type PassBehind } from '@/lib/scheduler/paced'

const tick = () => new Promise((resolve) => setTimeout(resolve, 1))
const id = (s: string) => s
const fleet = Array.from({ length: 12 }, (_, i) => `project-${i}`)

/** A clock that moves only when the pass sleeps. */
function fakeClock() {
  let t = 0
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms
    },
  }
}

describe('allSettledPaced', () => {
  it('starts each project at its own moment, evenly across the window', async () => {
    const clock = fakeClock()
    const startedAt: number[] = []
    const items = ['a', 'b', 'c', 'd', 'e', 'f']
    await allSettledPaced(items, async () => { startedAt.push(clock.now()) }, {
      pass: 'spread',
      key: id,
      windowMs: 30_000,
      ...clock,
    })
    expect(startedAt).toEqual([0, 5_000, 10_000, 15_000, 20_000, 25_000])
  })

  it('spreads a pass over half the minute by default, leaving the rest for the last runs', () => {
    expect(FLEET_PASS_WINDOW_MS).toBe(30_000)
  })

  it('keeps each project at the same place from minute to minute, and gives each pass its own order', () => {
    const reconciler = pacedOrder(fleet, 'autonomy-reconciler', id)
    expect(pacedOrder(fleet, 'autonomy-reconciler', id)).toEqual(reconciler)
    expect(pacedOrder([...fleet].reverse(), 'autonomy-reconciler', id).map((i) => fleet.length - 1 - i)).toEqual(reconciler)
    expect(pacedOrder(fleet, 'infra-intelligence', id)).not.toEqual(reconciler)
    expect([...reconciler].sort((a, b) => a - b)).toEqual(fleet.map((_, i) => i))
  })

  it('answers exactly as Promise.allSettled does, in the order of the items', async () => {
    const items = [5, 1, 4, 2, 3, 0, 6]
    const fn = async (n: number) => {
      for (let i = 0; i < n; i++) await tick()
      if (n % 3 === 0) throw new Error(`no ${n}`)
      return n * 10
    }
    const paced = await allSettledPaced(items, fn, { pass: 'as-allsettled', key: String, windowMs: 0 })
    expect(paced).toEqual(await Promise.allSettled(items.map(fn)))
  })

  it('records a synchronous throw as a rejection and carries on', async () => {
    const results = await allSettledPaced([1, 2], ((n: number) => {
      if (n === 1) throw new Error('at once')
      return Promise.resolve(n)
    }) as (n: number) => Promise<number>, { pass: 'sync-throw', key: String, windowMs: 0 })
    expect(results).toEqual([
      { status: 'rejected', reason: new Error('at once') },
      { status: 'fulfilled', value: 2 },
    ])
  })

  it('runs no more than five at once when the window cannot space them, as the old loop did', async () => {
    let running = 0
    let most = 0
    const items = Array.from({ length: 13 }, (_, i) => i)
    await allSettledPaced(items, async (i) => {
      running++
      most = Math.max(most, running)
      for (let k = 0; k < (i % 4) + 1; k++) await tick()
      running--
    }, { pass: 'bounded', key: String, windowMs: 0 })
    expect(most).toBe(5)
  })

  it('skips a project still running from an earlier tick of the same pass, never running it twice at once', async () => {
    let release!: () => void
    const slow = new Promise<void>((resolve) => { release = resolve })
    const calls: string[] = []
    const run = async (key: string) => {
      calls.push(key)
      if (key === 'x') await slow
      return key
    }
    const earlier = allSettledPaced(['x'], run, { pass: 'overlap', key: id, windowMs: 0 })
    await tick()

    const next = await allSettledPaced(['x', 'y'], run, { pass: 'overlap', key: id, windowMs: 0 })
    expect(next).toEqual([{ status: 'skipped' }, { status: 'fulfilled', value: 'y' }])
    // Another pass is not held back by this one.
    expect(await allSettledPaced(['x'], async (k) => k, { pass: 'other-pass', key: id, windowMs: 0 })).toEqual([
      { status: 'fulfilled', value: 'x' },
    ])

    release()
    expect(await earlier).toEqual([{ status: 'fulfilled', value: 'x' }])
    expect(await allSettledPaced(['x'], run, { pass: 'overlap', key: id, windowMs: 0 })).toEqual([
      { status: 'fulfilled', value: 'x' },
    ])
    expect(calls).toEqual(['x', 'y', 'x'])
  })

  it('starts nothing more once this process stops leading', async () => {
    const clock = fakeClock()
    let leading = true
    const ran: string[] = []
    const results = await allSettledPaced(fleet, async (key) => {
      ran.push(key)
      if (ran.length === 2) leading = false
      return key
    }, { pass: 'leader', key: id, windowMs: 30_000, isLeader: () => leading, ...clock })
    expect(ran).toHaveLength(2)
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2)
    expect(results.filter((r) => r.status === 'skipped')).toHaveLength(fleet.length - 2)
  })

  it('skips a whole minute that finds the last one still starting its projects, so passes never pile up', async () => {
    let wake!: () => void
    const ran: string[] = []
    // The first minute is still waiting for its second project's moment.
    const first = allSettledPaced(['a', 'b'], async (k) => { ran.push(k); return k }, {
      pass: 'behind',
      key: id,
      windowMs: 30_000,
      now: () => 0,
      sleep: () => new Promise<void>((resolve) => { wake = resolve }),
    })
    await tick()
    const second = await allSettledPaced(['a', 'b'], async (k) => { ran.push(`late-${k}`); return k }, { pass: 'behind', key: id, windowMs: 0 })
    expect(second).toEqual([{ status: 'skipped' }, { status: 'skipped' }])
    wake()
    expect((await first).every((r) => r.status === 'fulfilled')).toBe(true)
    expect(ran.sort()).toEqual(['a', 'b'])
    // Once the first has started everything, the next minute runs.
    expect(await allSettledPaced(['a'], async (k) => k, { pass: 'behind', key: id, windowMs: 0 })).toEqual([
      { status: 'fulfilled', value: 'a' },
    ])
  })

  it('counts a slow run left from the minute before against the pass\'s limit', async () => {
    let release!: () => void
    const slow = new Promise<void>((resolve) => { release = resolve })
    const order: string[] = []
    const earlier = allSettledPaced(['x'], async (k) => { order.push(`start-${k}`); await slow; order.push(`end-${k}`); return k }, {
      pass: 'limit',
      key: id,
      windowMs: 0,
      concurrency: 1,
    })
    await tick()
    const next = allSettledPaced(['y'], async (k) => { order.push(`start-${k}`); return k }, { pass: 'limit', key: id, windowMs: 0, concurrency: 1 })
    await tick()
    expect(order).toEqual(['start-x'])
    release()
    await earlier
    expect(await next).toEqual([{ status: 'fulfilled', value: 'y' }])
    expect(order).toEqual(['start-x', 'end-x', 'start-y'])
  })

  it('names the projects it skipped, for the pass\'s log line', () => {
    expect(skippedKeys(['a', 'b', 'c'], [{ status: 'fulfilled', value: 1 }, { status: 'skipped' }, { status: 'skipped' }], id)).toEqual(['b', 'c'])
  })

  it('gives back the slot of a run that never ends, and still answers the minute', async () => {
    const never = new Promise<string>(() => {})
    const results = await allSettledPaced(['hung', 'next'], async (k) => (k === 'hung' ? never : k), {
      pass: 'hung',
      key: id,
      windowMs: 0,
      concurrency: 1,
      slotTimeoutMs: 20,
    })
    const byKey = Object.fromEntries(['hung', 'next'].map((k, i) => [k, results[i]]))
    expect(byKey.next).toEqual({ status: 'fulfilled', value: 'next' })
    expect(byKey.hung).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'still running after 0 s' }) })
    // Still running: never started twice, while other projects are not held back.
    expect(await allSettledPaced(['hung', 'other'], async (k) => k, { pass: 'hung', key: id, windowMs: 0, concurrency: 1 })).toEqual([
      { status: 'skipped' },
      { status: 'fulfilled', value: 'other' },
    ])
  })

  it('skips the rest of a minute that gets no slot before its deadline, and lets the next minute try', async () => {
    const never = new Promise<string>(() => {})
    void allSettledPaced(['stuck'], async () => never, { pass: 'deadline', key: id, windowMs: 0, concurrency: 1 })
    await tick()
    const late = await allSettledPaced(['a', 'b'], async (k) => k, { pass: 'deadline', key: id, windowMs: 0, concurrency: 1, startDeadlineMs: 20 })
    expect(late).toEqual([{ status: 'skipped' }, { status: 'skipped' }])
    // Not left "starting": the next minute is not skipped whole for it.
    const next = await allSettledPaced(['a'], async (k) => k, { pass: 'deadline', key: id, windowMs: 0, concurrency: 1, startDeadlineMs: 20 })
    expect(next).toEqual([{ status: 'skipped' }])
    expect(await allSettledPaced(['a'], async (k) => k, { pass: 'deadline', key: id, windowMs: 0, concurrency: 2 })).toEqual([
      { status: 'fulfilled', value: 'a' },
    ])
  })

  it('answers an empty list with an empty list', async () => {
    expect(await allSettledPaced([], async () => 1, { pass: 'empty', key: String })).toEqual([])
  })
})

/**
 * A pass that cannot start every project in its minute.
 *
 * Production fleets past about 275 projects (five at a time, about a second
 * each, a 55-second deadline) left the same projects unstarted every minute in
 * a fixed order: the tail of the fleet was never repaired or scanned, and only
 * a log line said so. The minute's runs below take simulated time on a clock
 * that moves only when the pass sleeps or a run finishes.
 */
describe('a pass with more projects than a minute can start', () => {
  function minuteClock() {
    let t = 0
    return {
      now: () => t,
      sleep: async (ms: number) => { t += ms },
      /** A run that takes `ms` of the clock once the loop has moved on. */
      run: (ms: number) => async () => { await new Promise((r) => setImmediate(r)); t += ms },
      at: (ms: number) => { t = ms },
    }
  }
  const fleetOf = (n: number) => Array.from({ length: n }, (_, i) => `p${String(i).padStart(4, '0')}`)

  it('reaches every project within two minutes, starting the ones a minute missed first', async () => {
    const clock = minuteClock()
    const fleet = fleetOf(300)
    const started = new Set<string>()
    const minute = async (k: number) => {
      clock.at(k * 60_000)
      const results = await allSettledPaced(fleet, async (p) => { started.add(p); await clock.run(200)() }, {
        pass: 'behind-two-minutes', key: id, concurrency: 5, now: clock.now, sleep: clock.sleep,
      })
      return skippedKeys(fleet, results, id)
    }
    const firstSkipped = await minute(0)
    expect(firstSkipped.length).toBeGreaterThan(0)
    expect(started.size).toBe(300 - firstSkipped.length)

    const secondSkipped = await minute(1)
    expect(started.size).toBe(300)
    // What the first minute could not reach was started in the second.
    expect(secondSkipped.filter((p) => firstSkipped.includes(p))).toEqual([])
  })

  it('starts a pass that keeps up in the same order every minute', async () => {
    const clock = minuteClock()
    const items = ['a', 'b', 'c', 'd', 'e', 'f']
    const orders: string[][] = []
    for (let k = 0; k < 3; k++) {
      clock.at(k * 60_000)
      const order: string[] = []
      await allSettledPaced(items, async (p) => { order.push(p) }, { pass: 'keeps-up', key: id, now: clock.now, sleep: clock.sleep })
      orders.push(order)
    }
    const hashed = pacedOrder(items, 'keeps-up', id).map((i) => items[i])
    expect(orders).toEqual([hashed, hashed, hashed])
  })

  it('reports the projects it has not started for five minutes, once in ten', async () => {
    const clock = minuteClock()
    const fleet = fleetOf(400)
    const reports: PassBehind[] = []
    for (let k = 0; k < 9; k++) {
      clock.at(k * 60_000)
      await allSettledPaced(fleet, clock.run(1_000), {
        pass: 'behind-report', key: id, concurrency: 5, now: clock.now, sleep: clock.sleep,
        onBehind: (r) => reports.push(r),
      })
    }
    expect(reports).toHaveLength(1)
    expect(reports[0].pass).toBe('behind-report')
    expect(reports[0].total).toBe(400)
    expect(reports[0].keys.length).toBeGreaterThan(0)
    expect(reports[0].longestWaitMs).toBeGreaterThan(BEHIND_AFTER_MS)
  })

  it('reports nothing while it keeps up, or once it no longer leads', async () => {
    const clock = minuteClock()
    const reports: PassBehind[] = []
    for (let k = 0; k < 7; k++) {
      clock.at(k * 60_000)
      await allSettledPaced(fleetOf(20), clock.run(100), {
        pass: 'keeps-up-quietly', key: id, now: clock.now, sleep: clock.sleep, onBehind: (r) => reports.push(r),
      })
    }
    for (let k = 0; k < 7; k++) {
      clock.at(k * 60_000)
      await allSettledPaced(fleetOf(20), clock.run(100), {
        pass: 'not-leading', key: id, now: clock.now, sleep: clock.sleep, isLeader: () => false, onBehind: (r) => reports.push(r),
      })
    }
    expect(reports).toEqual([])
  })
})
