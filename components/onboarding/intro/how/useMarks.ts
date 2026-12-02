'use client'

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useSettledReducedMotion } from '@/lib/hooks/useSettledReducedMotion'

/**
 * A scene's timeline, played once: the latest of its `marks` (ms) that has
 * passed, -1 before it starts and Infinity once it has finished. Adapted from
 * the landing's usePlayOnce (components/landing-v8/autonomy/play.ts), which it
 * does not import, so the landing's chunks stay as they are.
 *
 * Where play.ts starts a figure when half of it scrolls into view, a scene
 * here starts when its screen opens: `delay` ms after the component mounts
 * (360 by default, once the screen's own 320 ms enter has landed). With
 * `auto: false` nothing starts until `play()` is called, for a scene a person
 * starts themselves (the example's Approve & run).
 *
 * The finished frame, never a replay, for:
 *   - the server and the hydrating render (a step opened by a link shows its
 *     end state at once, as play.ts does for a figure already in view);
 *   - reduced motion;
 *   - a scene this page has already shown (`id`): coming back to a step shows
 *     where it ended, so nothing a person has seen ever plays backwards.
 * Nothing loops (WCAG 2.2.2).
 *
 *   const { t, at } = useMarks([0, 380, 900], { id: 'how:build' })
 *   <li style={{ opacity: at(380) ? 1 : 0 }}>…
 */

export const BEFORE = -1
export const DONE = Number.POSITIVE_INFINITY
/** When a screen's scene starts: after its 320 ms enter has landed (round3-B §2; was 240 in round 2). */
export const SCENE_DELAY_MS = 360

/** Scenes this page has shown, by id. Kept for the page's life, so a step shows its last frame on return. */
const shown = new Set<string>()

const subscribeNever = () => () => {}
/**
 * True on a mount after hydration, false on the server and while hydrating.
 * useSyncExternalStore reads the server snapshot during hydration only, so a
 * component mounted later (a step opened by Continue) sees `true` on its
 * first render.
 */
export function useMountedAfterHydration(): boolean {
  return useSyncExternalStore(subscribeNever, () => true, () => false)
}

export interface Marks {
  /** The latest mark that has passed: -1 before the start, Infinity when finished. */
  t: number
  /** Whether mark `m` has passed. */
  at: (m: number) => boolean
  /** Plays the timeline from 0 now (for `auto: false`; also restarts an automatic one). */
  play: () => void
  /** Back to before the start, with every timer cleared. */
  reset: () => void
  /** Straight to the finished frame. */
  finish: () => void
  /** Reduced motion: show end states with opacity only. */
  quiet: boolean
}

export function useMarks(
  marks: readonly number[],
  {
    id,
    auto = true,
    delay = SCENE_DELAY_MS,
    finished = false,
  }: {
    id?: string
    auto?: boolean
    delay?: number
    /** Start on the finished frame (a manual scene whose cause happened before this mount). */
    finished?: boolean
  } = {},
): Marks {
  const quiet = useSettledReducedMotion()
  const fresh = useMountedAfterHydration()
  const [t, setT] = useState<number>(() => {
    if (finished) return DONE
    if (!auto) return BEFORE
    return fresh && !quiet && !(id && shown.has(id)) ? BEFORE : DONE
  })
  const timers = useRef<number[]>([])
  const last = marks.length ? marks[marks.length - 1] : 0

  const clear = useCallback(() => {
    timers.current.forEach((n) => window.clearTimeout(n))
    timers.current = []
  }, [])

  const run = useCallback(
    (wait: number) => {
      clear()
      if (id) shown.add(id)
      const at = (ms: number, v: number) => timers.current.push(window.setTimeout(() => setT(v), ms))
      at(wait, 0)
      for (const m of marks) if (m > 0) at(wait + m, m)
      at(wait + last + 60, DONE)
    },
    [clear, id, marks, last],
  )

  // An automatic scene starts once, on mount. Leaving mid-play counts as seen.
  useEffect(() => {
    if (!auto) return
    if (t === BEFORE) run(delay)
    else if (id) shown.add(id)
    return clear
    // Mount only: a scene never restarts because a prop changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const play = useCallback(() => {
    if (quiet) {
      clear()
      if (id) shown.add(id)
      setT(DONE)
      return
    }
    setT(BEFORE)
    run(0)
  }, [clear, id, quiet, run])

  const reset = useCallback(() => {
    clear()
    setT(BEFORE)
  }, [clear])

  const finish = useCallback(() => {
    clear()
    setT(DONE)
  }, [clear])

  const now = quiet && auto ? DONE : t
  return { t: now, at: (m: number) => now >= m, play, reset, finish, quiet }
}
