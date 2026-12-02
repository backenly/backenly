'use client'

/**
 * The threshold's bottom rail: where you are, in words, and the buttons that
 * move you (round 3, DECISIONS-R3 R1; round3-C §1).
 *
 *   Welcome   Build   Approve   Check   Create              Back   Skip intro   [Continue]
 *             ─────
 *
 * The five screens are progress, not buttons, so no label appears twice on
 * the screen: the current one is zinc-50 medium on a 1.5px white underline (the
 * agent tabs' mark, AgentSetup), a done one zinc-300, one still to come
 * zinc-400, which the visitors could read where round 2's faint grey failed.
 * 14/20, 24px apart. No numbers in circles, no segments. Under 640px wide,
 * the current word and "2 of 5"; under 360px, "2 of 5" alone.
 *
 * The words never move between screens: each reserves the width of its
 * medium-weight self, so the weight change cannot shift its neighbours.
 * Colour and underline change in 150 ms; the rail itself never moves (D18).
 */

import type { ReactNode } from 'react'
import { STEP_WORDS, type IntroStep } from './steps'

export function IntroRail({
  steps,
  current,
  children,
}: {
  steps: readonly IntroStep[]
  current: IntroStep
  /** The buttons, right-aligned: Back, Skip intro, the primary. */
  children: ReactNode
}) {
  const at = Math.max(0, steps.indexOf(current))
  return (
    <div className="flex-shrink-0 border-t border-white/[0.06] px-[16px] md:px-[48px]">
      {/* The same measure as the screen above it, so the words start on its left edge. */}
      <div className="mx-auto flex h-[64px] w-full max-w-[1240px] items-center gap-[12px]">
        <nav aria-label="Steps" className="flex min-w-0 flex-1 items-center gap-[12px]">
          <ol className="flex min-w-0 items-center gap-[24px] overflow-hidden max-[359px]:hidden">
            {steps.map((step, i) => {
              const state = i === at ? 'current' : i < at ? 'done' : 'next'
              const word = STEP_WORDS[step]
              return (
                <li
                  key={step}
                  aria-current={state === 'current' ? 'step' : undefined}
                  className={`relative flex-shrink-0 py-[6px] text-[14px] leading-[20px] transition-colors duration-150 ease-out ${
                    state === 'current' ? 'text-zinc-50' : `hidden sm:block ${state === 'done' ? 'text-zinc-300' : 'text-zinc-400'}`
                  }`}
                >
                  {/* The medium-weight copy holds the width, so a word turning current never nudges the rest. */}
                  <span className="inline-grid">
                    <span aria-hidden className="invisible col-start-1 row-start-1 font-medium">
                      {word}
                    </span>
                    <span className={`col-start-1 row-start-1 ${state === 'current' ? 'font-medium' : ''}`}>{word}</span>
                  </span>
                  {state === 'done' && <span className="sr-only">, done</span>}
                  <span
                    aria-hidden
                    className={`absolute inset-x-0 bottom-0 h-[1.5px] rounded-full bg-white transition-opacity duration-150 ease-out ${
                      state === 'current' ? 'opacity-100' : 'opacity-0'
                    }`}
                  />
                </li>
              )
            })}
          </ol>
          <span className="flex-shrink-0 text-[14px] tabular-nums leading-[20px] text-zinc-400 sm:hidden">
            {at + 1} of {steps.length}
          </span>
        </nav>
        <div className="flex flex-shrink-0 items-center gap-[4px] sm:gap-[8px]">{children}</div>
      </div>
    </div>
  )
}
