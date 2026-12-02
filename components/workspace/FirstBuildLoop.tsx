'use client'

/**
 * The self-healing loop on a new project's Overview: the last part of "Your
 * first build", on the page from the first frame (onboarding R9, 2026-12-02;
 * the founder's call of 2026-11-16, "keep the loop, removing it was wrong").
 *
 * One loop, one element, three honest states (round3-A §3):
 *
 *   idle       nothing live yet: the loop does not watch this project
 *              (lib/projects/backend-presence.ts), so it says when it starts,
 *              in the approved words, on dashed nodes, and holds still
 *                Then Backenly keeps it healthy
 *                ○ Autopilot   Starts as soon as something is live, like your first tables.
 *                Every minute   What broke   The safe ones   Every fix
 *   starting   something is live (the merge ran, or /state hasContent), no
 *              pass yet: Overview's own values, "First check within a minute."
 *   running    the first real pass (/health lastReconciledAt): the real
 *              numbers, one violet trace a minute aligned to the real pass
 *
 * The peak (round3-B §7): when the merge lands the nodes turn solid (armed,
 * 360 ms after the end shows), and when this page sees the first real pass the
 * loop draws it, each stage's number arriving as the trace reaches its node.
 * Values and words are WorkspaceHome's own (loopView), so after Done its
 * Self-healing section shows the same loop with the same values, once.
 */

import { useEffect, useState, type ComponentProps } from 'react'
import { useNow } from '@/components/console/Time'
import { T_SECTION } from '@/components/console/tokens'
import { Panel } from '@/components/autonomy/rows'
import { useAutonomyStatus } from '@/lib/hooks/useAutonomyStatus'
import { SelfHealingLoop, type LoopStage } from './SelfHealingLoop'
import { LoopHead, loopView, type HealthData } from './WorkspaceHome'
import { loopPhase } from './FirstBuildStage'

/** After the end shows, the loop arms (nodes turn solid) this much later: it joins the peak after the History row lands. */
const ARM_AFTER_MS = 360
/** SelfHealingLoop draws its first pass this long after it starts to animate, and lights the stages about here (round3-B §5). */
const PASS_AFTER_MS = 700
const LIGHT_AT_MS = [0, 655, 845, 1380]
/** If the trace is not drawn (off screen), the numbers still arrive, on these timers. */
const LIGHT_SLACK_MS = 80

export function FirstBuildLoop({
  projectId,
  live,
  health,
  firstPassAt,
  reduce,
  className = '',
}: {
  projectId: string
  /** Something is live: the loop watches this project. */
  live: boolean
  /** GET /health once something is live; null before. */
  health: HealthData | null
  /** The first pass, when this page saw it happen. */
  firstPassAt: string | null
  reduce: boolean
  className?: string
}) {
  const now = useNow()
  // The level and the fixes, as Overview reads them: only once there is a loop to describe.
  const { status: autonomy } = useAutonomyStatus(live ? projectId : null)

  // Armed: a moment after something goes live while the page is open; at once when it already was.
  const [armedFor, setArmedFor] = useState<boolean>(live)
  useEffect(() => {
    if (!live || armedFor) return
    const t = window.setTimeout(() => setArmedFor(true), reduce ? 0 : ARM_AFTER_MS)
    return () => window.clearTimeout(t)
  }, [live, armedFor, reduce])
  const armed = live && armedFor

  // The first pass this page saw: its numbers arrive stage by stage, as the trace lights each node.
  const [revealKey, setRevealKey] = useState<string | null>(null)
  const [revealed, setRevealed] = useState(4)
  if (firstPassAt && firstPassAt !== revealKey) {
    setRevealKey(firstPassAt)
    setRevealed(reduce ? 4 : 0)
  }
  useEffect(() => {
    if (!revealKey) return
    const timers = LIGHT_AT_MS.map((at, i) =>
      window.setTimeout(() => setRevealed((r) => Math.max(r, i + 1)), PASS_AFTER_MS + at + LIGHT_SLACK_MS),
    )
    return () => timers.forEach((t) => window.clearTimeout(t))
  }, [revealKey])
  // The trace has reached a stage: its number arrives with it (not on the way back into Check).
  const onLight = (stage: number, returned: boolean) => {
    if (!returned) setRevealed((r) => Math.max(r, stage + 1))
  }

  const phase = armed ? loopPhase(true, health?.lastReconciledAt) : 'idle'
  let mode = 'Autopilot'
  let facts: ComponentProps<typeof LoopHead>['facts'] = ['Starts as soon as something is live, like your first tables.']
  let stages: LoopStage[] | undefined
  let mark: ComponentProps<typeof LoopHead>['mark'] = 'off'
  let lastPassAt: string | null = null
  let animate = false
  if (phase !== 'idle') {
    const base: HealthData = health ?? { lastReconciledAt: null }
    const first = (
      <span key="first" className="text-zinc-300">
        First check within a minute.
      </span>
    )
    const startingView = loopView({ ...base, lastReconciledAt: null }, autonomy, now, first)
    const view = phase === 'running' ? loopView(base, autonomy, now, first) : startingView
    // While the first pass is drawn, each stage keeps its starting value until the trace reaches it.
    const drawing = phase === 'running' && revealed < 4
    mode = view.mode
    facts = drawing && revealed === 0 ? startingView.facts : view.facts
    stages = drawing ? view.stages.map((s, i) => (i < revealed ? s : startingView.stages[i])) : view.stages
    mark = drawing && revealed === 0 ? 'still' : view.markState
    lastPassAt = view.last
    animate = view.animate
  }

  return (
    <section aria-labelledby="first-build-loop" className={`min-w-0 ${className}`}>
      <h2 id="first-build-loop" className={`${T_SECTION} mb-2.5`}>
        {phase === 'idle' ? 'Then Backenly keeps it healthy' : 'Backenly keeps it healthy'}
      </h2>
      <Panel>
        {/* In the side column the facts take their own line, so the first pass never moves the loop. */}
        <LoopHead mark={mark} lastPassAt={lastPassAt} mode={mode} facts={facts} factsClassName="xl:basis-full" />
        <div className="px-[20px] pb-[16px] pt-[22px]">
          {/* passKey: the pass this page drew is not drawn again when Overview's own loop takes over after Done. */}
          <SelfHealingLoop
            idle={phase === 'idle'}
            stages={stages}
            lastPassAt={lastPassAt}
            animate={animate}
            onLight={onLight}
            passKey={projectId}
          />
        </div>
      </Panel>
      {phase !== 'idle' && <p className="mt-[10px] text-[13px] leading-[20px] text-zinc-400">Anything risky it finds waits for you in the inbox.</p>}
    </section>
  )
}
