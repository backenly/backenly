'use client'

/**
 * The self-healing loop on Overview, drawn as an instrument instead of a
 * poster. Four stages on one hairline, and a return path back to the start:
 *
 *      ●──────────────●──────────────●──────────────●
 *    Check          Find            Fix          Re-check
 *    27 checks      1 open          2 in 30 days  2 of 2
 *   ╰──────────────────── Every minute ─────────────────────╯
 *
 * The motion is telemetry, not theatre. Once a minute, aligned to the loop's
 * real last pass, one violet trace draws from Check to Re-check, lighting each
 * stage as it reaches it, then returns along the lower path and fades. Nothing
 * else moves: no comet circling a border, no glow, no pulsing tiles. A stale
 * loop, a loop that is off, a hidden tab and reduced motion all hold still.
 * Below 560px the same loop stands upright.
 *
 * Added for onboarding (round 3, R10), all optional, so Overview draws exactly
 * as before:
 *   size="hero"   the introduction's Check screen: bigger nodes, 15px labels,
 *                 20px values, a deeper return path (96 when the window is
 *                 under 700px tall).
 *   pass="once"   one pass when `animate` turns true, then nothing: no minute
 *                 beat, so an example never loops (WCAG 2.2.2).
 *   onLight       told when the trace lights a stage (and when it returns to
 *                 Check), so what hangs on the loop lands on the trace itself.
 *   idle          nothing is live yet, so nothing is watched: the approved
 *                 words on dashed nodes (IDLE_STAGES), and it holds still. Its
 *                 caption goes: Check's own word is already "Every minute".
 *   (armed)       a stage that turns from dashed to solid while on screen
 *                 (idle → watched) fades its solid ring in over the dashed one
 *                 (260 ms) and its new word in (120 ms). Instant under reduced
 *                 motion; nothing else changes markup.
 *   passKey       the opening pass for this key and lastPassAt is drawn once a
 *                 page: a remount does not draw it again.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { LOOP_PERIOD_MS, loopFraction, reducedMotion } from '@/components/console/LoopMark'

export interface LoopStage {
  key: string
  label: string
  value: ReactNode
  /** Needs a person: the value is white. */
  attention?: boolean
  /** Not running here (a deployment that doesn't apply repairs): dashed node, grey value. */
  dim?: boolean
}

/** The four stages, in order. */
export const LOOP_LABELS = ['Check', 'Find', 'Fix', 'Re-check'] as const
/** What each stage does, in the approved words (WelcomeDialog.tsx, 2026-11-16): shown before anything has run. */
export const LOOP_WORDS = ['Every minute', 'What broke', 'The safe ones', 'Every fix'] as const
const LOOP_KEYS = ['check', 'find', 'fix', 'recheck'] as const

/** The loop before anything is live: the approved words on dashed nodes. */
export const IDLE_STAGES: LoopStage[] = LOOP_LABELS.map((label, i) => ({ key: LOOP_KEYS[i], label, value: LOOP_WORDS[i], dim: true }))

export type LoopSize = 'default' | 'hero'
export type LoopPass = 'loop' | 'once'

/** Opening passes already drawn, by `passKey` and lastPassAt (a remount does not draw one twice). */
const drawn = new Set<string>()

const VIOLET = '#a78bfa'
const HEAD = '#ddd6fe'
const SURFACE = '#0f1012'
const NODE_STROKE = 'rgba(255,255,255,0.34)'
const LIT = '#fafafa'
const LABEL = '#a1a1aa'
const LABEL_LIT = '#f4f4f5'

/** The armed moment (round3-B §7): a dashed ring turning solid, and the stage's new word. */
const ARM_MS = 260
const ARM_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)'
const WORD_MS = 120

const FWD_MS = 1500
const BACK_MS = 1100
const FADE_MS = 700
const LIT_MS = 900

interface Geo {
  w: number
  h: number
  vertical: boolean
  nodes: Array<{ x: number; y: number }>
  forward: string
  back: string
  caption: { x: number; y: number } | null
}

function geometry(w: number, size: LoopSize = 'default', short = false): Geo {
  const hero = size === 'hero'
  if (w >= 560) {
    const y = hero ? 12 : 9
    const xs = [0, 1, 2, 3].map((i) => (w * (2 * i + 1)) / 8)
    const e = Math.min(64, xs[0] - 8)
    const xL = xs[0] - e
    const xR = xs[3] + e
    const ry = hero && !short ? 120 : 96
    const r = 12
    return {
      w,
      h: ry + 2,
      vertical: false,
      nodes: xs.map((x) => ({ x, y })),
      forward: `M ${xs[0]} ${y} H ${xs[3]}`,
      back:
        `M ${xs[3]} ${y} H ${xR - r} A ${r} ${r} 0 0 1 ${xR} ${y + r} V ${ry - r} A ${r} ${r} 0 0 1 ${xR - r} ${ry} ` +
        `H ${xL + r} A ${r} ${r} 0 0 1 ${xL} ${ry - r} V ${y + r} A ${r} ${r} 0 0 1 ${xL + r} ${y} H ${xs[0]}`,
      caption: { x: w / 2, y: ry },
    }
  }
  const x = hero ? 30 : 27
  const ys = [0, 1, 2, 3].map((i) => (hero ? 15 + i * 60 : 13 + i * 50))
  const xL = hero ? 10 : 9
  const r = hero ? 9 : 8
  return {
    w,
    h: ys[3] + (hero ? 17 : 13),
    vertical: true,
    nodes: ys.map((y) => ({ x, y })),
    forward: `M ${x} ${ys[0]} V ${ys[3]}`,
    back: `M ${x} ${ys[3]} H ${xL + r} A ${r} ${r} 0 0 1 ${xL} ${ys[3] - r} V ${ys[0] + r} A ${r} ${r} 0 0 1 ${xL + r} ${ys[0]} H ${x}`,
    caption: null,
  }
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
const easeOutIn = (t: number) => -(Math.cos(Math.PI * t) - 1) / 2

export function SelfHealingLoop({
  stages: given = IDLE_STAGES,
  lastPassAt,
  animate,
  size = 'default',
  pass = 'loop',
  onLight,
  idle = false,
  passKey,
}: {
  /** Exactly four: Check, Find, Fix, Re-check. Left out, the idle words. */
  stages?: LoopStage[]
  lastPassAt: string | null
  /** Off, stale or not yet run: the loop is drawn but holds still. With pass="once": the moment to run its one pass. */
  animate: boolean
  /** 'hero' for the introduction's Check screen; Overview uses the default. */
  size?: LoopSize
  /** 'loop' (default): one pass a minute on the loop's own beat. 'once': one pass when `animate` turns true. */
  pass?: LoopPass
  /** The trace has lit stage 0..3; `returned` is its way back into Check at the end of a pass. */
  onLight?: (stage: number, returned: boolean) => void
  /** Nothing is live, so nothing is watched yet: the approved words on dashed nodes, holding still. */
  idle?: boolean
  /** Draw the opening pass for this key and lastPassAt once a page (a remount does not draw it again). */
  passKey?: string
}) {
  const stages = idle ? IDLE_STAGES : given
  const hero = size === 'hero'
  const box = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(0)
  // The hero's return path is shallower in a short window (under 700px tall).
  const [short, setShort] = useState(false)
  const geo = w > 0 ? geometry(w, size, short) : null
  // Which stages just turned from dashed to solid (the armed moment): told apart during render,
  // drawn for ARM_MS with a solid ring fading in over the dashed one, then back to the one ring.
  const dims = [0, 1, 2, 3].map((i) => !!stages[i]?.dim)
  const [seenDims, setSeenDims] = useState(dims)
  const [arming, setArming] = useState([false, false, false, false])
  if (dims.some((d, i) => d !== seenDims[i])) {
    setSeenDims(dims)
    const flips = dims.map((d, i) => seenDims[i] && !d)
    if (flips.some(Boolean) && !reducedMotion()) setArming((a) => a.map((x, i) => x || flips[i]))
  }
  const ringEls = useRef<Array<SVGCircleElement | null>>([])
  const valueEls = useRef<Array<HTMLSpanElement | null>>([])
  useLayoutEffect(() => {
    if (!arming.some(Boolean)) return
    arming.forEach((on, i) => {
      if (!on) return
      ringEls.current[i]?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: ARM_MS, easing: ARM_EASE })
      valueEls.current[i]?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: WORD_MS, easing: 'ease-out' })
    })
    const id = window.setTimeout(() => setArming([false, false, false, false]), ARM_MS + 20)
    return () => window.clearTimeout(id)
  }, [arming])

  // The latest onLight, read by the pass without restarting it.
  const lightCb = useRef(onLight)
  useEffect(() => {
    lightCb.current = onLight
  }, [onLight])

  useEffect(() => {
    if (!hero || typeof window.matchMedia !== 'function') return
    const q = window.matchMedia('(max-height: 699px)')
    const read = () => setShort(q.matches)
    read()
    q.addEventListener?.('change', read)
    return () => q.removeEventListener?.('change', read)
  }, [hero])

  const fwd = useRef<SVGPathElement>(null)
  const back = useRef<SVGPathElement>(null)
  const trace = useRef<SVGGElement>(null)
  const head = useRef<SVGCircleElement>(null)
  const nodeEls = useRef<Array<SVGCircleElement | null>>([])
  const labelEls = useRef<Array<HTMLSpanElement | null>>([])
  const raf = useRef(0)
  const running = useRef(false)
  const visible = useRef(true)
  const unlight = useRef<number[]>([])

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    setW(Math.round(el.getBoundingClientRect().width))
    // Both observers are optional: without them the loop keeps its first width and always counts as on screen.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(([entry]) => setW(Math.round(entry.contentRect.width)))
    ro?.observe(el)
    const io =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(([entry]) => {
            visible.current = entry.isIntersecting
          })
    io?.observe(el)
    return () => {
      ro?.disconnect()
      io?.disconnect()
    }
  }, [])

  const light = useCallback((i: number, returned = false) => {
    const node = nodeEls.current[i]
    const label = labelEls.current[i]
    lightCb.current?.(i, returned)
    if (node) {
      node.style.fill = LIT
      node.style.stroke = LIT
    }
    if (label) label.style.color = LABEL_LIT
    unlight.current.push(
      window.setTimeout(() => {
        if (node) {
          node.style.fill = ''
          node.style.stroke = ''
        }
        if (label) label.style.color = ''
      }, LIT_MS),
    )
  }, [])

  const runPass = useCallback(() => {
    const f = fwd.current
    const b = back.current
    const g = trace.current
    const h = head.current
    if (running.current || !f || !b || !g || !h || typeof f.getTotalLength !== 'function') return
    running.current = true
    const fl = f.getTotalLength()
    const bl = b.getTotalLength()
    const lit = [false, false, false, false]
    let closed = false
    const place = (p: DOMPoint) => {
      h.setAttribute('cx', String(p.x))
      h.setAttribute('cy', String(p.y))
    }
    f.style.strokeDashoffset = '1'
    b.style.strokeDashoffset = '1'
    g.style.opacity = '1'
    const t0 = performance.now()
    const step = (t: number) => {
      const e = t - t0
      if (e < FWD_MS) {
        const p = easeInOut(e / FWD_MS)
        f.style.strokeDashoffset = String(1 - p)
        place(f.getPointAtLength(p * fl))
        for (let i = 0; i < 4; i++) {
          if (!lit[i] && p >= i / 3 - 0.002) {
            lit[i] = true
            light(i)
          }
        }
      } else if (e < FWD_MS + BACK_MS) {
        f.style.strokeDashoffset = '0'
        const q = easeOutIn((e - FWD_MS) / BACK_MS)
        b.style.strokeDashoffset = String(1 - q)
        place(b.getPointAtLength(q * bl))
        if (!closed && q > 0.995) {
          closed = true
          light(0, true)
        }
      } else if (e < FWD_MS + BACK_MS + FADE_MS) {
        if (!closed) {
          closed = true
          light(0, true)
        }
        b.style.strokeDashoffset = '0'
        g.style.opacity = String(1 - (e - FWD_MS - BACK_MS) / FADE_MS)
      } else {
        g.style.opacity = '0'
        f.style.strokeDashoffset = '1'
        b.style.strokeDashoffset = '1'
        running.current = false
        return
      }
      raf.current = requestAnimationFrame(step)
    }
    raf.current = requestAnimationFrame(step)
  }, [light])

  // One pass when the page opens, then one each minute on the loop's own beat.
  useEffect(() => {
    if (pass !== 'loop' || idle || !animate || !geo || reducedMotion()) return
    const due = () => (1 - loopFraction(lastPassAt)) * LOOP_PERIOD_MS
    let beat = 0
    const schedule = () => {
      beat = window.setTimeout(() => {
        if (visible.current && !document.hidden) runPass()
        schedule()
      }, Math.max(250, due()))
    }
    const opening = passKey ? `${passKey}|${lastPassAt ?? ''}` : null
    const intro =
      due() > 4000 && !(opening && drawn.has(opening))
        ? window.setTimeout(() => {
            if (!visible.current) return
            if (opening) drawn.add(opening)
            runPass()
          }, 700)
        : 0
    schedule()
    return () => {
      window.clearTimeout(beat)
      window.clearTimeout(intro)
      cancelAnimationFrame(raf.current)
      unlight.current.forEach((t) => window.clearTimeout(t))
      unlight.current = []
      running.current = false
    }
    // geo changes on resize; the beat only needs to know that one exists.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animate, lastPassAt, runPass, geo === null, pass, idle, passKey])

  // pass="once": exactly one pass when `animate` turns true. Leaving mid-pass puts the loop back at rest.
  useEffect(() => {
    if (pass !== 'once' || idle || !animate || !geo || reducedMotion()) return
    const g = trace.current
    const f = fwd.current
    const b = back.current
    const nodes = nodeEls.current
    const labels = labelEls.current
    runPass()
    return () => {
      cancelAnimationFrame(raf.current)
      unlight.current.forEach((t) => window.clearTimeout(t))
      unlight.current = []
      running.current = false
      if (g) g.style.opacity = '0'
      if (f) f.style.strokeDashoffset = '1'
      if (b) b.style.strokeDashoffset = '1'
      nodes.forEach((n) => {
        if (n) {
          n.style.fill = ''
          n.style.stroke = ''
        }
      })
      labels.forEach((l) => {
        if (l) l.style.color = ''
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pass, idle, animate, runPass, geo === null])

  return (
    <figure ref={box} aria-label="Self-healing loop" className="relative m-0 w-full" style={{ height: geo ? geo.h : hero ? 122 : 98 }}>
      <figcaption className="sr-only">
        {idle
          ? 'Once something is live, Backenly checks this backend every minute, finds what is wrong, fixes what is safe and re-checks the fix.'
          : 'Every minute Backenly checks this backend, finds what is wrong, fixes what is safe and re-checks the fix.'}
      </figcaption>
      {geo && (
        <>
          <svg aria-hidden width={geo.w} height={geo.h} className="absolute inset-0 overflow-visible" fill="none">
            <path d={geo.back} stroke="rgba(255,255,255,0.075)" strokeWidth={1} />
            <path d={geo.forward} stroke="rgba(255,255,255,0.14)" strokeWidth={1} />
            <g ref={trace} style={{ opacity: 0 }}>
              <path ref={back} d={geo.back} stroke={VIOLET} strokeWidth={hero ? 2 : 1.5} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1} />
              <path ref={fwd} d={geo.forward} stroke={VIOLET} strokeWidth={hero ? 2 : 1.5} strokeLinecap="round" pathLength={1} strokeDasharray="1 1" strokeDashoffset={1} />
              <circle ref={head} r={hero ? 3 : 2.5} fill={HEAD} cx={geo.nodes[0].x} cy={geo.nodes[0].y} />
            </g>
            {geo.nodes.map((n, i) =>
              arming[i] ? (
                <g key={stages[i]?.key ?? i}>
                  <circle cx={n.x} cy={n.y} r={hero ? 5 : 4} fill={SURFACE} stroke={NODE_STROKE} strokeWidth={1.25} strokeDasharray="2 2" />
                  <circle
                    ref={(el) => {
                      nodeEls.current[i] = el
                      ringEls.current[i] = el
                    }}
                    cx={n.x}
                    cy={n.y}
                    r={hero ? 5 : 4}
                    fill={SURFACE}
                    stroke={NODE_STROKE}
                    strokeWidth={1.25}
                    style={{ transition: 'fill 260ms ease, stroke 260ms ease' }}
                  />
                </g>
              ) : (
                <circle
                  key={stages[i]?.key ?? i}
                  ref={(el) => {
                    nodeEls.current[i] = el
                  }}
                  cx={n.x}
                  cy={n.y}
                  r={hero ? 5 : 4}
                  fill={SURFACE}
                  stroke={NODE_STROKE}
                  strokeWidth={1.25}
                  strokeDasharray={stages[i]?.dim ? '2 2' : undefined}
                  style={{ transition: 'fill 260ms ease, stroke 260ms ease' }}
                />
              ),
            )}
          </svg>
          {stages.slice(0, 4).map((s, i) => {
            const n = geo.nodes[i]
            const value = (
              <span
                ref={(el) => {
                  valueEls.current[i] = el
                }}
                className={`tabular-nums ${
                  // A dim value read zinc-500 (4.0:1); faint is the console's floor for words (tokens.ts rule 5).
                  s.attention ? 'font-medium text-zinc-50' : s.dim ? 'text-faint' : hero ? 'text-zinc-100' : 'text-zinc-200'
                }`}
              >
                {s.value}
              </span>
            )
            const label = (
              <span
                ref={(el) => {
                  labelEls.current[i] = el
                }}
                style={{ color: LABEL, transition: 'color 260ms ease' }}
              >
                {s.label}
              </span>
            )
            if (hero) {
              return geo.vertical ? (
                <div
                  key={s.key}
                  className="absolute left-[56px] right-0 flex items-baseline gap-[12px] text-[15px] leading-[22px]"
                  style={{ top: n.y - 12 }}
                >
                  <span className="w-[96px] flex-shrink-0">{label}</span>
                  <span className="min-w-0 truncate text-[16px] leading-[24px]">{value}</span>
                </div>
              ) : (
                <div
                  key={s.key}
                  className="absolute flex -translate-x-1/2 flex-col items-center text-center"
                  style={{ left: n.x, top: 30, width: Math.max(120, geo.w / 4 - 16) }}
                >
                  <span className="text-[15px] leading-[22px]">{label}</span>
                  <span className="mt-[3px] max-w-full truncate text-[20px] leading-[28px] tracking-[-0.015em]">{value}</span>
                </div>
              )
            }
            return geo.vertical ? (
              <div
                key={s.key}
                className="absolute left-[48px] right-0 flex items-baseline gap-[12px] text-[13px] leading-[20px]"
                style={{ top: n.y - 10 }}
              >
                <span className="w-[72px] flex-shrink-0">{label}</span>
                <span className="min-w-0 truncate text-[14px]">{value}</span>
              </div>
            ) : (
              <div
                key={s.key}
                className="absolute flex -translate-x-1/2 flex-col items-center text-center"
                style={{ left: n.x, top: 24, width: Math.max(96, geo.w / 4 - 12) }}
              >
                <span className="text-[12.5px] leading-[18px]">{label}</span>
                <span className="mt-[3px] max-w-full truncate text-[15px] leading-[22px] tracking-[-0.01em]">{value}</span>
              </div>
            )
          })}
          {geo.caption && !idle && (
            <span
              aria-hidden
              className={
                hero
                  ? 'absolute -translate-x-1/2 -translate-y-1/2 bg-[#0f1012] px-[12px] text-[14px] leading-[20px] text-zinc-400'
                  : 'absolute -translate-x-1/2 -translate-y-1/2 bg-[#0f1012] px-[10px] text-[11.5px] leading-[16px] text-faint'
              }
              style={{ left: geo.caption.x, top: geo.caption.y }}
            >
              Every minute
            </span>
          )}
        </>
      )}
    </figure>
  )
}
