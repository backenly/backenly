'use client'

/**
 * The Overview of a project with nothing built yet: "Your first build", the
 * project's own first build as stage rows that move on server signals, ending
 * on its first real History row (onboarding decisions D8-D13, 2026-12-02).
 *
 *   Your first build                                      Then Backenly keeps it healthy
 *   ✓  Create the project      shop in Mumbai (ap-south-1)  ┌ ○ Autopilot  Starts as soon…┐
 *   ◐  Connect your agent                                   │ ┊ Check     Every minute    │
 *      Add Backenly to your agent: sign in, or a key…      │ ┊ Find      What broke      │
 *      ┌ AgentSetup: agents, command with the key ────────┐ │ ┊ Fix       The safe ones   │
 *      │ ◐ Waiting for Claude Code’s first call  [Test]   │ │ ┊ Re-check  Every fix       │
 *      └──────────────────────────────────────────────────┘ └─────────────────────────────┘
 *   ○  Then ask it to build                                 (FirstBuildLoop: beside the rows
 *   ○  Approve the merge                                     from 1280px, sticky; under them
 *   Your backend   (BackendStrip 'intro', full width)        below that)
 *
 * Connect uses AgentSetup as the Connect page does (#933): Claude Code leads
 * with the browser sign-in, so no key goes in its command; Local and Remote
 * carry a key, with Generate key. The page's own wait line stands in for the
 * panel's in both.
 *
 * The self-healing loop is on the page from the first frame (round3 R9, the
 * founder's "keep the loop"): idle in words until something is live, then the
 * same loop arms and draws its first real pass. At the end the four rows fold
 * into one line ("✓ Your first build  Connected, built and live."), the end
 * block shows the first History row, and Done hands the loop to Overview's own
 * Self-healing section, which is left off the page until then (one loop).
 *
 * An `ol` of rows with no outer panel (AgentSetup keeps its own: no card in a
 * card). Only the current row is open; a done row collapses to its done line.
 * Rows advance on what the server says, never on a Next button:
 *   Connect   the agent's first real call (mcp/usage recent[]), or a
 *             lastSeenAt later than this page's own Test connection, which
 *             alone stamps the key as used
 *   Build     its preview branch (GET /branches), until it asks for the merge
 *   Approve   the Review Queue's own card for that request (AgentRequestRow)
 *   End       the merge recorded: the first History row, Done
 * Self-hosted (or with protection off) there is no branch: Approve is hidden
 * and Build completes when something is built (/state hasContent).
 * A person may also let this one build go live without a merge, when they
 * create the project or in the Build row (lib/branches/first-build.ts): then
 * Approve is hidden here too, and the build's own record ends it. Every later
 * change goes through a branch and a merge.
 *
 * The Connect row never collapses while the pointer or focus is inside it (the
 * key is shown once); the other rows move on as the signals arrive, so the end
 * shows the moment the merge runs. When the row that closed had focus, focus moves to the new
 * row's heading, and a polite live region says what happened. Polling is
 * useFirstBuildSignals (D10). The spotlight tour this replaced is gone: the
 * rows teach in place.
 */

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { GitBranch } from 'lucide-react'
import { CopyButton, KitButton, Skeleton, StatusGlyph } from '@/components/inspector/kit'
import { Section } from '@/components/autonomy/rows'
import { EDGE, FOCUS, R_PANEL, T_SECTION, WELL } from '@/components/console/tokens'
import { IconWell } from '@/components/console/IconWell'
import { Time } from '@/components/console/Time'
import { AgentSetup } from '@/components/connect/AgentSetup'
import { signInWorksHere } from '@/components/connect/AgentInstallGuide'
import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { regionLabel } from '@/lib/regions'
import { useProjectRole } from '@/lib/hooks/useProjectRole'
import { useOnboardingStep } from '@/lib/hooks/useOnboardingStep'
import { useSettledReducedMotion } from '@/lib/hooks/useSettledReducedMotion'
import { useFirstBuildSignals, type FirstBuildSignals } from '@/lib/hooks/useFirstBuildSignals'
import { FIRST_BUILD_LABEL, FIRST_BUILD_NOTE } from '@/components/onboarding/intro/ProjectChapter'
import type { AgentApproval } from '@/components/ReviewQueuePanel'
import { BackendStrip } from './BackendStrip'
import { openRow, type RowId, type RowState, type StageId } from './FirstBuildStage'
import { Arrive, CallList, CheckedAgo, Fold, StageGlyph, StageRow, callTime } from './FirstBuildRow'
import { ApproveBody } from './FirstBuildApprove'
import { FirstBuildEnd, endHeading } from './FirstBuildEnd'
import { FirstBuildLoop } from './FirstBuildLoop'
import type { HealthData } from './WorkspaceHome'

/** Concrete enough to show what one ask builds: tables, auth and a rule (approved in #531). */
export const FIRST_REQUEST =
  "Build the backend for a task tracker: projects, tasks with a status and a due date, and email sign-in. Only a task's owner can edit it."

/**
 * Said with the request when its build may go live: an agent reads Backenly's
 * instructions when its session starts, which may be before the person said so.
 */
export const FIRST_REQUEST_LIVE = "I have let this project's first build go live, so apply the migration without a branch."

/** The request to send, full width, one click to copy. Prose, so Geist. */
function RequestBlock({ live }: { live: boolean }) {
  const request = live ? `${FIRST_REQUEST} ${FIRST_REQUEST_LIVE}` : FIRST_REQUEST
  return (
    <div className={`flex items-start gap-[12px] ${R_PANEL} border ${EDGE} ${WELL} py-[12px] pl-[16px] pr-[8px]`}>
      <p className="min-w-0 flex-1 py-[3px] text-[13.5px] leading-[21px] text-zinc-100 [text-wrap:pretty]">{request}</p>
      <CopyButton value={request} label="Copy" showLabel />
    </div>
  )
}

const LEAD = 'text-[13.5px] leading-[21px] text-zinc-300 [text-wrap:pretty]'
const NOTE = 'text-[12.5px] leading-[18px] text-faint [text-wrap:pretty] [&_code]:font-mono [&_code]:text-[12px] [&_code]:text-zinc-300'

export interface WorkspaceSetupProps {
  projectId: string
  /** For "Create the project": the name and region it was made with. */
  projectName?: string | null
  region?: string | null
  /** GET /state: something is built on production (direct builds complete on it). */
  hasContent?: boolean
  /** The end block is showing: the live Overview goes under it. */
  onEnd?: () => void
  /** Done: the setup goes, the live Overview stays (and takes over the loop, with its last read). */
  onDone?: (health: HealthData | null) => void
}

export function WorkspaceSetup({ projectId, projectName = null, region = null, hasContent = false, onEnd, onDone }: WorkspaceSetupProps) {
  const role = useProjectRole(projectId)
  // A role that could not be read is not a "no": offer the setup, and a refusal says so in the server's words.
  const mayConnect = role.canAdminister || role.error
  const signals = useFirstBuildSignals(projectId, { mayConnect, roleKnown: !role.loading, hasContent })
  // The skeleton is for the first draw only: once the rows are up they stay (the key is shown once).
  const [drawn, setDrawn] = useState(false)
  if (signals.ready && !drawn) setDrawn(true)

  if (!drawn) {
    return (
      <div aria-busy="true" aria-label="Loading" className="space-y-[36px]">
        <section>
          <h2 className={`${T_SECTION} mb-[6px]`}>Your first build</h2>
          <div className="space-y-[12px]">
            {['w-[150px]', 'w-[160px]', 'w-[130px]', 'w-[146px]'].map((w) => (
              <div key={w} className="flex min-h-[48px] items-center gap-[12px]">
                <span className="flex w-[20px] justify-center">
                  <Skeleton className="h-[12px] w-[12px] !rounded-full" />
                </span>
                <Skeleton className={`h-[13px] ${w}`} />
              </div>
            ))}
          </div>
        </section>
      </div>
    )
  }

  return (
    <FirstBuild
      projectId={projectId}
      projectName={projectName}
      region={region}
      mayConnect={mayConnect}
      signals={signals}
      onEnd={onEnd}
      onDone={onDone}
    />
  )
}

// ── The rows ──────────────────────────────────────────────────────────────────

const ROW_IDS: RowId[] = ['create', 'connect', 'build', 'approve']

function FirstBuild({
  projectId,
  projectName,
  region,
  mayConnect,
  signals: s,
  onEnd,
  onDone,
}: {
  projectId: string
  projectName: string | null
  region: string | null
  mayConnect: boolean
  signals: FirstBuildSignals
  onEnd?: () => void
  onDone?: (health: HealthData | null) => void
}) {
  const reduce = useSettledReducedMotion()
  const plan = s.plan
  const target = openRow(plan.current)
  useOnboardingStep(plan.current === 'end' ? 'live' : plan.current, projectId)

  // ── Which row is open: the current one, unless the one before still holds the pointer or focus ──
  const [shown, setShown] = useState<RowId | null>(target)
  const [release, setRelease] = useState(0)
  const rowEls = useRef<Partial<Record<RowId, HTMLLIElement | null>>>({})
  const headings = useRef<Partial<Record<RowId | 'end', HTMLHeadingElement | null>>>({})
  const pointerIn = useRef<RowId | null>(null)
  const lastFocus = useRef<RowId | null>(null)
  const focusNext = useRef<RowId | 'end' | null>(null)

  useEffect(() => {
    if (target === shown) return
    // Only the Connect row waits for the person: its key is shown once, so it stays open while the
    // pointer or focus is in it. Every other row moves on with the product, so approving the merge
    // shows its end at once, wherever the pointer rests.
    if (shown === 'connect') {
      const el = rowEls.current[shown]
      const active = typeof document === 'undefined' ? null : document.activeElement
      if (el && active && el.contains(active)) return
      if (pointerIn.current === shown) return
    }
    // Focus was in the row that closed (or went nowhere when its button went): take it to the new heading.
    const active = document.activeElement
    const inClosing = shown !== null && !!active && active !== document.body && !!rowEls.current[shown]?.contains(active)
    const lost = shown !== null && (inClosing || (lastFocus.current === shown && (!active || active === document.body)))
    focusNext.current = lost ? (target ?? 'end') : null
    // The row waited for the pointer and focus, which only the DOM knows.
    setShown(target)
  }, [target, shown, release])

  const endShown = shown === null && plan.current === 'end'

  useEffect(() => {
    const next = focusNext.current
    if (!next) return
    focusNext.current = null
    headings.current[next]?.focus()
  }, [shown, endShown])

  useEffect(() => {
    if (endShown) onEnd?.()
  }, [endShown, onEnd])

  // ── What changed, said once (one polite region, rendered empty first) ──
  const [said, setSaid] = useState('')
  const seen = useRef<{ current: StageId; branch: string | null } | null>(null)
  const endSaid = useRef(false)
  const tables = endTables(s)
  const endKnown = s.changeRead || (s.mode !== 'direct' && s.branchTables !== null && s.branchTables.length > 0)
  const tableCount = tables.length
  const branchName = plan.branch?.status === 'active' ? plan.branch.name : null
  const current = plan.current
  const mergeState = plan.merge.state
  const mode = s.mode
  useEffect(() => {
    const was = seen.current
    seen.current = { current, branch: branchName }
    if (!was) {
      // Arriving at the end is not news.
      if (current === 'end') endSaid.current = true
      return
    }
    let line = ''
    if (current === 'end' && !endSaid.current) {
      // Said once the tables are read, so the count is the real one.
      if (!endKnown) return
      endSaid.current = true
      line = mode === 'branch' ? `Merged. ${tableCount} ${tableCount === 1 ? 'table is' : 'tables are'} live.` : endHeading(tableCount)
    } else if (was.current !== 'approve' && current === 'approve' && mergeState === 'pending') {
      line = 'Merge waiting for your approval.'
    } else if (!was.branch && branchName) {
      line = `Branch ${branchName} created.`
    } else if (was.current === 'connect' && current !== 'connect') {
      line = 'Agent connected.'
    }
    // Said after the change it describes has rendered.
    if (line) setSaid(line)
  }, [current, mergeState, branchName, mode, tableCount, endKnown])

  // The loop's first pass, seen while the page is open: the peak, said once.
  const [passSaid, setPassSaid] = useState<string | null>(null)
  if (s.firstPassAt && s.firstPassAt !== passSaid) {
    setPassSaid(s.firstPassAt)
    setSaid('Backenly ran its first check.')
  }

  // A fact present when the page first drew renders settled; only what arrives while it is watched moves.
  const [firstStage] = useState<StageId>(plan.current)
  const [drawnAt] = useState(() => Date.now())
  const arrivedLater = (iso: string | null | undefined) => !!iso && Date.parse(iso) > drawnAt

  const rowState = (id: RowId): RowState => plan.rows[id]
  const hold = (id: RowId) => ({
    rowRef: (el: HTMLLIElement | null) => {
      rowEls.current[id] = el
    },
    headingRef: (el: HTMLHeadingElement | null) => {
      headings.current[id] = el
    },
    onPointerEnter: () => {
      pointerIn.current = id
    },
    onPointerLeave: () => {
      if (pointerIn.current === id) pointerIn.current = null
      setRelease((n) => n + 1)
    },
    onFocusInside: () => {
      lastFocus.current = id
    },
    onFocusLeave: () => {
      if (lastFocus.current === id) lastFocus.current = null
      setRelease((n) => n + 1)
    },
  })

  const agentName = s.agentLabel ?? 'Your agent'

  const rows: Record<RowId, { title: ReactNode; facts?: ReactNode; body?: ReactNode }> = {
    create: {
      title: 'Create the project',
      facts: projectName ? (CLOUD_CONTROL_PLANE ? `${projectName} in ${regionLabel(region)}` : `${projectName}, self-hosted`) : null,
    },
    connect: {
      title: 'Connect your agent',
      facts:
        rowState('connect') === 'done' && s.connected ? (
          <>
            {agentName} is connected.{s.lastSeenAt ? <> <Time iso={s.lastSeenAt} prefix="Last call" />.</> : null}
          </>
        ) : rowState('connect') === 'blocked' ? (
          'Only an owner or admin can make keys for this project.'
        ) : null,
      body: mayConnect ? <ConnectBody projectId={projectId} s={s} /> : null,
    },
    build: {
      title: plan.current === 'connect' ? 'Then ask it to build' : 'Ask it to build',
      facts:
        rowState('build') === 'done' && plan.branch ? (
          <BranchDone name={plan.branch.name} tables={s.branchTables ?? (plan.current === 'end' && tables.length > 0 ? tables : null)} />
        ) : null,
      body: <BuildBody s={s} mayAllow={mayConnect} reduce={reduce} arrivedLater={arrivedLater} />,
    },
    approve: {
      title: 'Approve the merge',
      facts: rowState('approve') === 'done' && s.mergedAt ? <Time iso={s.mergedAt} prefix="Merged" /> : null,
      body: (
        <ApproveBody
          projectId={projectId}
          merge={plan.merge.state}
          ask={approvalOf(s.approvals, plan.merge.ask?.id)}
          others={plan.others.map((o) => approvalOf(s.approvals, o.id)).filter((a): a is AgentApproval => !!a)}
          mayDecide={mayConnect}
          onMerged={s.mergeRan}
          onDecided={s.reloadRequests}
        />
      ),
    },
  }

  return (
    <div className="space-y-[36px]">
      {/* From 1280px the loop stands beside the stages, sticky, so it is in view on a 13" laptop from the first
          frame and comes alive where the person is already looking; below that it follows them (round3-C §5). */}
      <div className="grid grid-cols-1 gap-y-[36px] xl:grid-cols-[minmax(0,1fr)_280px] xl:grid-rows-[auto_1fr] xl:items-start xl:gap-x-[32px] xl:gap-y-0">
        <section aria-labelledby="first-build" className="min-w-0 xl:col-start-1 xl:row-start-1">
          {endShown ? (
            // The four done rows fold into one line (round3-A §3).
            <div className="grid min-h-[48px] grid-cols-[20px_minmax(0,1fr)] items-center gap-x-[12px] gap-y-[2px] py-[6px] sm:grid-cols-[20px_minmax(0,1fr)_auto]">
              <StageGlyph state="done" />
              <h2 id="first-build" className={T_SECTION}>
                Your first build
              </h2>
              <p className="col-start-2 text-[12.5px] leading-[18px] text-faint sm:col-start-3 sm:text-right">Connected, built and live.</p>
            </div>
          ) : (
            <h2 id="first-build" className={`${T_SECTION} mb-[6px]`}>
              Your first build
            </h2>
          )}
          <Fold open={!endShown}>
            <ol className="flex flex-col gap-[12px]">
              {ROW_IDS.map((id) => {
                const state = rowState(id)
                if (state === 'hidden') return null
                const r = rows[id]
                return (
                  <StageRow key={id} id={`first-build-${id}`} state={state} title={r.title} facts={r.facts} open={shown === id} {...hold(id)}>
                    {r.body}
                  </StageRow>
                )
              })}
            </ol>
          </Fold>
          <p role="status" aria-live="polite" className="sr-only">
            {said}
          </p>
          {endShown && (
            <FirstBuildEnd
              projectId={projectId}
              tables={tables}
              change={s.change}
              changeRead={s.changeRead}
              headingRef={(el) => {
                headings.current.end = el
              }}
              reduce={reduce || firstStage === 'end'}
              known={endKnown}
            />
          )}
        </section>
        <FirstBuildLoop
          projectId={projectId}
          live={s.live}
          health={s.health}
          firstPassAt={s.firstPassAt}
          reduce={reduce}
          className="xl:sticky xl:top-[64px] xl:col-start-2 xl:row-span-2 xl:row-start-1"
        />
        {endShown && (
          <div className="-mt-[12px] xl:col-start-1 xl:row-start-2 xl:mt-[20px]">
            <KitButton variant="primary" onClick={() => onDone?.(s.health)}>
              Done
            </KitButton>
          </div>
        )}
      </div>
      {!endShown && (
        <Section id="setup-backend" title="Your backend">
          <BackendStrip projectId={projectId} mode="intro" />
        </Section>
      )}
    </div>
  )
}

function approvalOf(list: AgentApproval[], id: string | undefined): AgentApproval | null {
  return id ? list.find((a) => a.id === id) ?? null : null
}

/** The tables the build put on production: the branch's, else what the first change touched when it touched only the database. */
function endTables(s: FirstBuildSignals): string[] {
  if (s.branchTables && s.branchTables.length > 0) return s.branchTables
  const c = s.change
  if (c && c.resources.length > 0 && c.resources.every((r) => r === 'database')) return c.touched
  return s.branchTables ?? []
}

/** "Branch `task-tracker`: 2 new tables" (the count once read). */
function BranchDone({ name, tables }: { name: string; tables: string[] | null }) {
  return (
    <>
      Branch <code>{name}</code>
      {tables && tables.length > 0 ? `: ${tables.length} new ${tables.length === 1 ? 'table' : 'tables'}` : ''}
    </>
  )
}

// ── Connect your agent ────────────────────────────────────────────────────────

function ConnectBody({ projectId, s }: { projectId: string; s: FirstBuildSignals }) {
  const whose = s.keyLabel ?? s.earlierKey?.label ?? null
  // The page watches for the first call itself; the line appears once there is a key (or a copied sign-in) to watch.
  const waitLine = s.hasKey ? <WaitLine s={s} whose={whose} /> : null
  return (
    <div className="space-y-[12px]">
      <p className={LEAD}>
        {/* AgentSetup leads Claude Code with the browser sign-in where it can finish (#933); elsewhere every agent takes a key. */}
        {signInWorksHere()
          ? 'Add Backenly to your agent. Claude Code signs in through your browser; other agents use a key you make here.'
          : 'Make a key for this project, then add Backenly to your agent.'}
      </p>
      <p className={`${NOTE} sm:hidden`}>Run this on the computer your agent runs on.</p>
      <AgentSetup
        projectId={projectId}
        onKeyCreated={(key) => s.keyMade(key.label)}
        // A sign-in has no key: copying its command starts the same watch, for that agent's first call.
        onSignInCopied={(name) => s.keyMade(name)}
        onTested={s.testPassed}
        waitLine={waitLine}
        earlierKey={s.earlierKey}
      />
    </div>
  )
}

/** ◐ Waiting for Claude Code’s first call · Checked 3 s ago, then the help and the stop (D8, D10). */
function WaitLine({ s, whose }: { s: FirstBuildSignals; whose: string | null }) {
  if (s.connected) {
    // The row is about to close (it waits while the pointer or focus is in it).
    return (
      <p role="status" className="flex min-w-0 items-center gap-[8px] text-[13px] leading-[20px] text-zinc-100">
        <StatusGlyph state="done" label="Connected" />
        <span className="min-w-0">
          {s.agentLabel ?? whose ?? 'Your agent'} is connected.{s.lastSeenAt ? <> <Time iso={s.lastSeenAt} prefix="Last call" />.</> : null}
        </span>
      </p>
    )
  }
  if (s.watch.stopped) {
    return (
      <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[6px] text-[13px] leading-[20px]">
        <span role="status" className="flex min-w-0 items-center gap-[8px] text-zinc-300">
          <StatusGlyph state="idle" label="Stopped" />
          Stopped checking after 10 minutes.
        </span>
        <KitButton size="sm" onClick={s.checkAgain}>
          Check again
        </KitButton>
      </div>
    )
  }
  return (
    <div className="space-y-[6px] text-[13px] leading-[20px]">
      <p className="flex min-w-0 flex-wrap items-center gap-x-[12px] gap-y-[2px]">
        <span role="status" className="flex min-w-0 items-center gap-[8px] text-zinc-100">
          <StatusGlyph state="busy" label="Waiting" />
          Waiting for {whose ?? 'your agent'}’s first call
        </span>
        <span className="text-[12.5px] leading-[18px]">
          <CheckedAgo at={s.watch.checkedAt} />
        </span>
      </p>
      {s.watch.help && (
        <div className="flex flex-wrap items-center gap-x-[12px] gap-y-[6px] pl-[20px]">
          <p className="min-w-0 text-[12.5px] leading-[18px] text-zinc-400">
            No call yet. Agents load MCP servers when a session starts: start a new one, then check again.
          </p>
          <KitButton size="sm" onClick={s.checkAgain}>
            Check again
          </KitButton>
        </div>
      )}
    </div>
  )
}

// ── Ask it to build ───────────────────────────────────────────────────────────

/** The one yes that lets this build go live without a merge, here for a person who did not say it when they created the project. */
function AllowFirstBuild({ s }: { s: FirstBuildSignals }) {
  const id = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = async (allowed: boolean) => {
    setBusy(true)
    setError(await s.allowFirstBuild(allowed))
    setBusy(false)
  }
  return (
    <div className="space-y-[6px]">
      <label htmlFor={id} className="flex cursor-pointer items-start gap-[12px]">
        <input
          id={id}
          type="checkbox"
          checked={s.grant === 'authorized'}
          disabled={busy}
          onChange={(e) => void set(e.target.checked)}
          className={`mt-[3px] h-[16px] w-[16px] flex-shrink-0 accent-white ${FOCUS}`}
        />
        <span className="min-w-0">
          <span className="block text-[13.5px] leading-[21px] text-zinc-100">{FIRST_BUILD_LABEL}</span>
          <span className={`block ${NOTE}`}>{FIRST_BUILD_NOTE}</span>
        </span>
      </label>
      {error && (
        <p role="alert" className="text-[12.5px] leading-[18px] text-red-300">
          {error}
        </p>
      )}
    </div>
  )
}

function BuildBody({
  s,
  mayAllow,
  reduce,
  arrivedLater,
}: {
  s: FirstBuildSignals
  mayAllow: boolean
  reduce: boolean
  arrivedLater: (iso: string | null | undefined) => boolean
}) {
  const branch = s.plan.branch?.status === 'active' ? s.plan.branch : null
  const offered = mayAllow && !branch && (s.grant === 'offered' || s.grant === 'authorized')
  return (
    <div className="space-y-[12px]">
      <p className={LEAD}>Send this to your agent, or ask for your own app.</p>
      <RequestBlock live={s.mode === 'first'} />
      <p className={NOTE}>
        {s.mode === 'branch'
          ? 'Your agent builds on a preview copy (a branch). Your live backend stays as it is until you approve.'
          : s.mode === 'first'
            ? 'This build goes live as your agent makes it. The next change waits for your approval.'
            : 'Your agent builds straight onto this project.'}
      </p>
      {offered && <AllowFirstBuild s={s} />}
      {s.firstCall && (
        <Arrive reduce={reduce} quiet={!arrivedLater(s.firstCall.timestamp)} className="space-y-[2px]">
          <p className="text-[13px] leading-[20px] text-zinc-100 [&_code]:font-mono [&_code]:text-[12px] [&_code]:text-zinc-50">
            First call: <code>{s.firstCall.tool}</code>, <time dateTime={s.firstCall.timestamp} className="tabular-nums">{callTime(s.firstCall.timestamp)}</time>.
          </p>
          {s.latest.length > 0 && (
            <div className="pt-[6px]">
              <p className="text-[12.5px] leading-[18px] text-faint">Latest calls</p>
              <CallList calls={s.latest} reduce={reduce} />
            </div>
          )}
        </Arrive>
      )}
      {branch && (
        <Arrive reduce={reduce} quiet={!arrivedLater(branch.createdAt)} className="flex items-start gap-[12px] pt-[2px]">
          <IconWell icon={GitBranch} className="-mt-[3.5px]" />
          <p className="min-w-0 text-[13px] leading-[20px] text-zinc-300 [&_code]:font-mono [&_code]:text-[12px] [&_code]:text-zinc-50">
            Branch <code>{branch.name}</code> created <Time iso={branch.createdAt} />. Waiting for your agent to ask for the merge.
          </p>
        </Arrive>
      )}
      {!branch && s.noBranchHelp && s.mode === 'branch' && <p className={NOTE}>Nothing yet. If your agent asked you a question, answer it there.</p>}
    </div>
  )
}
