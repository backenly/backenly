'use client'

/**
 * Welcome, the introduction's first screen (round 3, DECISIONS-R3 R3; copy
 * round3-A §2, layout round3-C §2, motion round3-B §6).
 *
 *   Welcome to Backenly, the autonomous         ┌ [Example] Task tracker ──────────────────┐
 *   backend for coding agents.                  │ (Y) “Add projects and tasks to my task    │
 *   Your agent builds the                       │      tracker.”                            │
 *   backend. Backenly keeps                     │ (>) Your agent built projects and tasks … ✓│
 *   it healthy.                                 │ (Y) You approved it, and it went live    ✓│
 *   Ask your coding agent for an app and …      │ (▣) Backenly added a missing index …     ✓│
 *   Team Backenly  Write to us                  │ (>) Your agent asked to delete the notes  │
 *                                               │      field              ◆ Waiting on you  │
 *                                               └───────────────────────────────────────────┘
 *
 * One headline, a two-sentence note signed "Team Backenly" (the founder,
 * 2026-12-02: no names needed) with a way to write to us, and one picture:
 * the example's whole story as product records,
 * one row per actor, newest last. It is not a diagram. The next three screens
 * each open one part of it (rows 0-1 are Build, row 2 is Approve, rows 3-4 are
 * Check). Only the row that needs the person says its state in words; the
 * others are glyph shapes. Backenly's tile is the screen's only violet.
 *
 * The limits that round 2 listed here now sit beside the claim they limit,
 * on the screens that make it (regions and the Free pause on Create, the
 * restore window on Approve, when checks start on Check), in full view.
 *
 * Motion: the first time the threshold opens on Welcome, the headline, the
 * note and the picture settle in by CSS, 80 ms apart (B §6), then hold still
 * for good: the picture plays no scene, it is the promise the demos keep.
 * Coming back with Back, the screen's crossover is its only entrance.
 * Reduced motion: a 300 ms fade.
 */

import type { CSSProperties, ReactNode } from 'react'
import Link from 'next/link'
import { FOCUS } from '@/components/console/tokens'
import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { PlateFrame } from './how/Plate'
import { ExampleRow, ExampleRows } from './how/parts'
import { HEADLINE } from './type'

/** The settle (B §6): one rise per part, painted in the first frame, then still. */
const SETTLE_CSS = `
@keyframes introSettle{from{opacity:0;transform:translateY(var(--rise,8px))}to{opacity:1;transform:none}}
@keyframes introFade{from{opacity:0}to{opacity:1}}
.intro-settle{animation:introSettle var(--dur,600ms) cubic-bezier(.16,1,.3,1) var(--d,0ms) both}
@media (prefers-reduced-motion: reduce){.intro-settle{animation:introFade 300ms ease-out both}}
`

function Settle({
  on,
  rise,
  dur,
  delay,
  className = '',
  children,
}: {
  on: boolean
  rise: number
  dur: number
  delay: number
  className?: string
  children: ReactNode
}) {
  const style = on ? ({ '--rise': `${rise}px`, '--dur': `${dur}ms`, '--d': `${delay}ms` } as CSSProperties) : undefined
  return (
    <div className={`${on ? 'intro-settle' : ''} ${className}`} style={style}>
      {children}
    </div>
  )
}

export function WelcomeLetter({
  headingId,
  entrance,
}: {
  headingId: string
  /** The threshold opened on this screen: settle in once. */
  entrance: boolean
}) {
  return (
    <div className="grid gap-x-[48px] gap-y-[28px] lg:flex-1 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] lg:content-center lg:items-center">
      {entrance && <style>{SETTLE_CSS}</style>}
      <div className="min-w-0">
        <Settle on={entrance} rise={10} dur={600} delay={0}>
          <p className="text-[15px] leading-[24px] text-zinc-400 [text-wrap:pretty]">
            Welcome to Backenly, the autonomous backend for coding agents.
          </p>
          {/* Each sentence starts a line of its own, so no line ends on "backend. Backenly". */}
          <h1 id={headingId} tabIndex={-1} className={`mt-[10px] ${HEADLINE}`}>
            <span className="block">Your agent builds the backend.</span> <span className="block">Backenly keeps it healthy.</span>
          </h1>
        </Settle>
        <Settle on={entrance} rise={8} dur={560} delay={80}>
          <p className="mt-[20px] max-w-[42ch] text-[16px] leading-[26px] text-zinc-300 [text-wrap:pretty] sm:text-[17px] sm:leading-[27px]">
            Ask your coding agent for an app and it builds the database, sign-in and API here. Backenly checks it every
            minute, fixes what’s safe on its own and asks you before anything risky.
          </p>
          <p className="mt-[20px] flex flex-wrap items-baseline gap-x-[16px] gap-y-[4px] text-[15px] leading-[24px]">
            <span className="font-medium text-zinc-100">Team Backenly</span>
            {CLOUD_CONTROL_PLANE && (
              // A new tab, so the introduction keeps its place.
              <Link
                href="/app/support/new"
                target="_blank"
                rel="noopener noreferrer"
                className={`rounded-[3px] text-zinc-200 underline decoration-white/30 underline-offset-[3px] transition-colors duration-150 hover:text-white hover:decoration-white/70 ${FOCUS}`}
              >
                Write to us
                <span className="sr-only"> (opens in a new tab)</span>
              </Link>
            )}
          </p>
        </Settle>
      </div>

      <Settle on={entrance} rise={6} dur={600} delay={160} className="min-w-0">
        <StoryPlate />
      </Settle>
    </div>
  )
}

// ─── The picture ────────────────────────────────────────────────────────────

const SPOKEN =
  'Example, a task tracker. You asked your agent: add projects and tasks to my task tracker. Your agent built projects and tasks on a preview copy. You approved it, and it went live. Backenly added a missing index on its own. Your agent asked to delete the notes field: it is waiting on you.'

/**
 * The example's story on one plate, built from the demo plates' own parts
 * (how/Plate.tsx PlateFrame, how/parts.tsx ExampleRow), so Welcome's rows are
 * the same rows Build, Approve and Check then open one by one. Opaque, so
 * nothing in it sits on the light. It is a picture: drawn aria-hidden, the
 * story said once in its caption.
 */
function StoryPlate() {
  return (
    <figure>
      <figcaption className="sr-only">{SPOKEN}</figcaption>
      <div aria-hidden>
        <PlateFrame>
          <ExampleRows>
            {/* What the person asked: a message, not a record, so it has no state. */}
            <ExampleRow actor="you" message title="“Add projects and tasks to my task tracker.”" />
            <ExampleRow actor="agent" title="Your agent built projects and tasks on a preview copy" state="done" />
            <ExampleRow actor="you" title="You approved it, and it went live" state="done" />
            {/* Backenly's tile: the screen's only violet, where Backenly acts. */}
            <ExampleRow actor="backenly" title="Backenly added a missing index on its own" state="done" />
            <ExampleRow actor="agent" title="Your agent asked to delete the notes field" state="waiting" stateWord="Waiting on you" />
          </ExampleRows>
        </PlateFrame>
      </div>
    </figure>
  )
}
