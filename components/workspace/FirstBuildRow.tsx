'use client'

/**
 * The parts of Overview's first build (WorkspaceSetup.tsx): one stage row, its
 * glyph, a ticking "Checked 3 s ago", and the agent's calls as they arrive.
 *
 *   ✓  Create the project                           shop in Mumbai (ap-south-1)
 *   ◐  Connect your agent
 *      (body: open only while this is the current row)
 *   ○  Ask it to build
 *
 * Header: grid 20px | title | facts, 48px tall (round2-C §4). The facts wrap
 * under the title on a phone. The body opens and closes with grid rows (0fr ↔
 * 1fr, 240 ms E-OUT, the opening one 80 ms behind the closing one) and is
 * inert while closed, so nothing in it can be reached. Glyphs crossfade (200
 * ms), numbers swap, never roll (round2-B §4).
 */

import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { StatusGlyph, type GlyphState } from '@/components/inspector/kit'
import { formatTime } from '@/components/console/format'
import type { RowState, UsageCall } from './FirstBuildStage'

/** E-OUT, the console's entrance curve (tailwind.config.ts). */
export const E_OUT = [0.16, 1, 0.3, 1] as const

const GLYPH: Record<Exclude<RowState, 'hidden'>, { state: GlyphState; label: string }> = {
  done: { state: 'done', label: 'Done' },
  current: { state: 'busy', label: 'In progress' },
  waiting: { state: 'waiting', label: 'Waiting on you' },
  upcoming: { state: 'idle', label: 'Not yet' },
  blocked: { state: 'idle', label: 'Not yet' },
}

const TITLE: Record<Exclude<RowState, 'hidden'>, string> = {
  done: 'text-zinc-300',
  current: 'text-zinc-50',
  waiting: 'text-zinc-50',
  upcoming: 'text-zinc-400',
  blocked: 'text-zinc-400',
}

/** The state's shape, crossfading when it changes. */
export function StageGlyph({ state }: { state: Exclude<RowState, 'hidden'> }) {
  const g = GLYPH[state]
  return (
    <span className="relative flex h-[20px] w-[20px] items-center justify-center">
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span
          key={g.state}
          className="flex"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, ease: E_OUT }}
        >
          <StatusGlyph state={g.state} label={g.label} />
        </motion.span>
      </AnimatePresence>
    </span>
  )
}

export function StageRow({
  id,
  state,
  title,
  facts,
  open,
  rowRef,
  headingRef,
  onPointerEnter,
  onPointerLeave,
  onFocusInside,
  onFocusLeave,
  children,
}: {
  id: string
  state: Exclude<RowState, 'hidden'>
  title: ReactNode
  /** The done line, or what the row waits on. */
  facts?: ReactNode
  open: boolean
  rowRef?: Ref<HTMLLIElement>
  headingRef?: Ref<HTMLHeadingElement>
  onPointerEnter?: () => void
  onPointerLeave?: () => void
  onFocusInside?: () => void
  onFocusLeave?: () => void
  children?: ReactNode
}) {
  const body = useRef<HTMLDivElement>(null)
  // A closed body stays in the page while it closes, and nothing in it can be reached.
  useEffect(() => {
    if (body.current) body.current.inert = !open
  }, [open])
  // Kept once opened, so it has something to close over.
  const [opened, setOpened] = useState(open)
  if (open && !opened) setOpened(true)

  return (
    <li
      ref={rowRef}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onFocus={onFocusInside}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onFocusLeave?.()
      }}
    >
      <div className="grid min-h-[48px] grid-cols-[20px_minmax(0,1fr)] items-center gap-x-[12px] gap-y-[2px] py-[6px] sm:grid-cols-[20px_minmax(0,1fr)_auto]">
        <StageGlyph state={state} />
        <h3
          id={`${id}-title`}
          ref={headingRef}
          tabIndex={-1}
          className={`min-w-0 rounded-[4px] text-[14px] font-medium leading-[20px] tracking-[-0.006em] outline-none transition-colors duration-200 ${TITLE[state]}`}
        >
          {title}
        </h3>
        {facts ? (
          <p className="col-start-2 min-w-0 text-[12.5px] leading-[18px] text-faint [overflow-wrap:anywhere] sm:col-start-3 sm:max-w-[520px] sm:text-right [&_code]:font-mono [&_code]:text-[12px] [&_code]:text-zinc-300">
            {facts}
          </p>
        ) : null}
      </div>
      {opened && children ? (
        <div
          ref={body}
          className={`grid transition-[grid-template-rows] duration-[240ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
            open ? 'grid-rows-[1fr] delay-[80ms]' : 'grid-rows-[0fr]'
          }`}
        >
          <div className="min-h-0 overflow-hidden">
            <div
              className={`pb-[16px] pt-[4px] transition-opacity sm:pl-[32px] ${
                open ? 'opacity-100 delay-[120ms] duration-200 motion-reduce:delay-0 motion-reduce:duration-[120ms]' : 'opacity-0 duration-[160ms] motion-reduce:duration-[120ms]'
              }`}
            >
              {children}
            </div>
          </div>
        </div>
      ) : null}
    </li>
  )
}

/**
 * Content that folds away when it is done (the four rows, at the end): grid
 * rows 1fr → 0fr with its opacity, 240 ms E-OUT, and inert once folded. A
 * fold that is already closed when it first draws does not move.
 */
export function Fold({ open, children }: { open: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.inert = !open
  }, [open])
  return (
    <div
      ref={ref}
      className={`grid transition-[grid-template-rows,opacity] duration-[240ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
        open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
      }`}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  )
}

/** Seconds since a moment, rewritten every second while the tab is in view: "Checked 3 s ago". */
export function useSecondsSince(at: number | null): number | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (at === null) return
    const timer = setInterval(() => {
      if (!document.hidden) setNow(Date.now())
    }, 1000)
    return () => clearInterval(timer)
  }, [at])
  return at === null ? null : Math.max(0, Math.floor((now - at) / 1000))
}

/** "Checked 3 s ago", from the page's own last read. */
export function CheckedAgo({ at }: { at: number | null }) {
  const s = useSecondsSince(at)
  if (s === null) return null
  return <span className="tabular-nums text-faint">Checked {s < 60 ? `${s} s` : `${Math.floor(s / 60)} min`} ago</span>
}

/** A call's moment, to the second: calls come seconds apart. */
export function callTime(iso: string): string {
  return formatTime(iso, 'clockSeconds')
}

/**
 * The agent's latest calls, the newest appended at the end. A call that
 * arrives while the page is open rises in (4 px, 240 ms); the ones already
 * there do not move.
 */
export function CallList({ calls, reduce }: { calls: UsageCall[]; reduce: boolean }) {
  return (
    <ul className="mt-[6px] space-y-[2px]">
      <AnimatePresence initial={false}>
        {calls.map((c) => (
          <motion.li
            key={c.id}
            initial={{ opacity: 0, y: reduce ? 0 : 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, transition: { duration: 0.16 } }}
            transition={{ duration: 0.24, ease: E_OUT }}
            className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-x-[12px] text-[12.5px] leading-[20px]"
          >
            <time dateTime={c.timestamp} className="tabular-nums text-faint">
              {callTime(c.timestamp)}
            </time>
            <code className="min-w-0 font-mono text-[12px] text-zinc-300 [overflow-wrap:anywhere]">{c.tool}</code>
          </motion.li>
        ))}
      </AnimatePresence>
    </ul>
  )
}

/**
 * One fact that arrives while the page is open: rises 4 px with its opacity
 * (240 ms E-OUT). `quiet` for a fact that was there when the page drew:
 * returning renders settled.
 */
export function Arrive({ children, reduce, quiet = false, className = '' }: { children: ReactNode; reduce: boolean; quiet?: boolean; className?: string }) {
  return (
    <motion.div
      initial={quiet ? false : { opacity: 0, y: reduce ? 0 : 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.24, ease: E_OUT }}
      className={className}
    >
      {children}
    </motion.div>
  )
}
