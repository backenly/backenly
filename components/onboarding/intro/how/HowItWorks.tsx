'use client'

/**
 * The introduction's three demo screens (round 3, R1 and R5-R7): Build,
 * Approve and Check, each one plate of the console's own parts with an
 * example task tracker. There are no tabs any more: each screen has its own
 * headline and sentence, which the threshold renders above this from
 * HOW_COPY, and this renders the plate for the screen's beat.
 *
 *   Your agent builds on a preview copy.                 ← the threshold (HOW_COPY)
 *   Ask it for a feature and it builds on a copy…
 *   ┌ [Example] Task tracker ─────────────────────────── ⑂ Branches ┐
 *   │ (the beat's plate)                                             │  ← this
 *   └────────────────────────────────────────────────────────────────┘
 *
 * One frame carries across the three screens: keep this mounted from Build to
 * Check (round3-B §2) and only what is inside it crossfades (200 ms, no
 * movement); the page name in its head swaps in place. It fills the height
 * its parent leaves when the parent is a flex column (round3-C: 1168×432 at
 * 1280×720), and is as tall as its content on a phone.
 *
 * Build and Check play once, 360 ms after they open; Approve waits for the
 * person. Each keeps its finished frame on return, on the server and under
 * reduced motion. Nothing here gates the rail's Continue.
 */

import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Bot, GitBranch, LayoutDashboard } from 'lucide-react'
import { useSettledReducedMotion } from '@/lib/hooks/useSettledReducedMotion'
import { ApprovePlate } from './ApprovePlate'
import { BuildPlate } from './BuildPlate'
import { CheckPlate } from './CheckPlate'
import { E_OUT, PlateFrame, type PlatePage } from './Plate'
import type { HowBeat } from './beats'

export { HOW_BEATS, isHowBeat, type HowBeat } from './beats'
export { HOW_COPY } from './example'
export { useMarks } from './useMarks'
export { ExampleRow, ExampleRows, ExampleState, type ExampleActor } from './parts'
export { ExampleChip, PlateFrame, T as PLATE_TYPE } from './Plate'

/** The console page each plate is taken from, with its sidebar icon (ProjectSidebar.tsx). */
const PAGES: readonly PlatePage[] = [
  { id: 'build', label: 'Branches', icon: GitBranch },
  { id: 'approve', label: 'Autonomy', icon: Bot },
  { id: 'check', label: 'Overview', icon: LayoutDashboard },
]

export function HowItWorks({
  beat,
  className = '',
}: {
  beat: HowBeat
  /** Kept for callers from round 2; there are no tabs to move between now. */
  onBeat?: (b: HowBeat) => void
  className?: string
}) {
  const quiet = useSettledReducedMotion()
  const [said, setSaid] = useState('')
  const swap = { duration: quiet ? 0.15 : 0.2, ease: E_OUT }

  return (
    <div className={`flex min-w-0 flex-1 flex-col ${className}`}>
      <PlateFrame pages={PAGES} current={beat} className="flex-1 md:max-h-[600px]">
        {/* At least 360px tall with its head from md up; it fills whatever more the screen leaves. */}
        <div className="relative grid flex-1 md:min-h-[306px]">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.div
              key={beat}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={swap}
              className="flex min-w-0 flex-col"
            >
              {beat === 'build' ? <BuildPlate /> : beat === 'approve' ? <ApprovePlate announce={setSaid} /> : <CheckPlate />}
            </motion.div>
          </AnimatePresence>
        </div>
      </PlateFrame>
      {/* One polite region, there before anything is said in it: the example approval's result. */}
      <p role="status" className="sr-only">
        {beat === 'approve' ? said : ''}
      </p>
    </div>
  )
}
