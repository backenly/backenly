'use client'

/**
 * Check (round 3, R7): the real self-healing loop, the one Overview shows,
 * playing one example pass. The only place in the introduction where violet
 * appears, because it is the one place Backenly itself acts.
 *
 *   ◔ Autopilot   Checking every minute → Checked just now
 *        ●───────────────●───────────────●───────────────●
 *      Check            Find            Fix           Re-check
 *    Every minute    What broke    The safe ones     Every fix      → 27 checks · 1 found · 1 applied · Confirmed
 *   ╰──────────────────────────── Every minute ─────────────────────────────╯
 *   ▣  Added a missing index to tasks          │ ›_ Delete the notes field from tasks
 *      Backenly, on its own   ✓ Applied        │    Asked by your agent   Drop column notes…
 *                                              │    It would delete the notes…  ◆ Waiting on you
 *   Backenly never changes sign-in, deletes data or makes a change it can’t undo on its own.
 *   Checks start once something is live, like your first tables. They pause after 30 days…
 *
 * The values start as the loop's approved words and turn into this pass's
 * results as the trace reaches each stage (onLight, so they land on the trace
 * itself). Backenly's safe fix lands as Fix lights and reads "Checked again:
 * fixed" once Re-check does. The agent's request lands after the pass and on
 * no stage: the loop did not find it, and a deletion waits for a person at
 * every setting (FACTS §5). The header's LoopMark stays still: `running` would
 * loop forever (round 2 D7). Reduced motion, the server and a return visit
 * show how it ended.
 */

import { useCallback, useEffect, useState } from 'react'
import { TextWithCode } from '@/components/inspector/kit'
import { LoopMark } from '@/components/console/LoopMark'
import { SelfHealingLoop, LOOP_LABELS, type LoopStage } from '@/components/workspace/SelfHealingLoop'
import { CHECK } from './example'
import { ExampleRow, ExampleRows } from './parts'
import { rise, Swap, T } from './Plate'
import { DONE, useMarks } from './useMarks'

const KEYS = ['check', 'find', 'fix', 'recheck'] as const
/** The pass starts 400 ms after the screen lands (round3-B §2): the scene's own 360, plus 40. */
const PASS_AT = 40
/** A safety net: if the pass never ran (a hidden tab), show how it ends. */
const MARKS = [PASS_AT, 4400] as const

/**
 * Where the scene is: 0 before the pass; 1-4 as the trace lights Check, Find,
 * Fix and Re-check; 5 back at Check; 6 the agent's request has landed.
 */
const FINAL = 6

export function CheckPlate() {
  const { t, quiet } = useMarks(MARKS, { id: 'how:check' })
  const [lit, setStep] = useState(0)
  // Finished (a return, reduced motion, the server, or the safety net): the end frame.
  const step = t === DONE ? FINAL : lit

  const onLight = useCallback((stage: number, returned: boolean) => {
    setStep((s) => Math.max(s, returned ? 5 : stage + 1))
  }, [])

  // The agent's request lands 400 ms after the pass is back at Check.
  useEffect(() => {
    if (lit !== 5) return
    const id = window.setTimeout(() => setStep(FINAL), 400)
    return () => window.clearTimeout(id)
  }, [lit])

  const stages: LoopStage[] = LOOP_LABELS.map((label, i) => ({
    key: KEYS[i],
    label,
    value: <Swap from={CHECK.before[i]} to={CHECK.after[i]} on={step >= i + 1} />,
  }))

  return (
    <div className="flex flex-1 flex-col">
      {/* The loop, under Overview's own Autopilot line. */}
      <div className="flex flex-1 flex-col justify-center px-[16px] pb-[16px] pt-[16px] md:px-[24px] md:pb-[14px] md:pt-[16px] md:[@media(max-height:699px)]:pb-[8px] md:[@media(max-height:699px)]:pt-[12px]">
        <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px]">
          <span className={`inline-flex items-center gap-[10px] ${T.title}`}>
            <LoopMark state="still" size={16} />
            {CHECK.autopilot}
          </span>
          <span className={`${T.meta} tabular-nums`}>
            <Swap from={CHECK.checking} to={CHECK.checked} on={step >= 5} />
          </span>
        </div>
        <div className="mt-[16px] md:mt-[12px] md:[@media(max-height:699px)]:mt-[10px]">
          <SelfHealingLoop size="hero" pass="once" stages={stages} lastPassAt={null} animate={!quiet && t >= PASS_AT && t !== DONE} onLight={onLight} />
        </div>
      </div>

      {/* What the pass did, and what it left for you. */}
      <ExampleRows className="grid border-t border-white/[0.06] lg:grid-cols-2 lg:divide-x lg:divide-y-0">
        <ExampleRow
          actor="backenly"
          title={CHECK.fix.title}
          meta={<span>{CHECK.fix.who}</span>}
          state="done"
          stateWord={<Swap from={CHECK.fix.applied} to={CHECK.fix.rechecked} on={step >= 4} ms={200} />}
          className={`md:[@media(max-height:699px)]:py-[10px] ${rise(step >= 3)}`}
        />
        <ExampleRow
          actor="agent"
          title={CHECK.held.title}
          meta={
            <>
              <span>{CHECK.held.who}</span>
              <span className="[overflow-wrap:anywhere]">
                <TextWithCode text={CHECK.held.label} codeClassName="text-[14px] text-zinc-300" />
              </span>
            </>
          }
          state="waiting"
          stateWord={CHECK.held.waiting}
          className={`md:[@media(max-height:699px)]:py-[10px] ${rise(step >= FINAL)}`}
        >
          <p className={`mt-[4px] ${T.meta} text-zinc-300 md:[@media(max-height:699px)]:mt-[2px]`}>{CHECK.held.why}</p>
        </ExampleRow>
      </ExampleRows>

      {/* What Backenly never does alone, and when the checks run. */}
      <div className={`border-t border-white/[0.06] px-[16px] py-[12px] md:px-[24px] md:py-[10px] md:[@media(max-height:699px)]:py-[6px] ${T.meta}`}>
        <p>{CHECK.never}</p>
        <p>{CHECK.limit}</p>
      </div>
    </div>
  )
}
