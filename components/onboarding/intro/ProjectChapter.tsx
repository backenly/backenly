'use client'

/**
 * Create, the introduction's last screen (round 3, DECISIONS-R3 R8; copy
 * round3-A §2, layout round3-C §4, motion round3-B §6): the first project's
 * name and region, beside the road ahead.
 *
 *   Name your first project.                 ┌ Next, on your project page ─────────────────┐
 *   A project is the backend for one app.    │ ◐ Create the project                        │
 *   Project name  [my-app                 ]  │   This step                                 │
 *   Organization  [Acme                   ]  │ ○ Connect your agent                        │
 *   Region        [Mumbai         ap-south-1]│   Run this, then approve it in your browser │
 *   Free includes 1 project. It pauses …     │   [claude mcp add … backenly …/api/mcp]     │
 *   ☐ Let the first build go live            │ ○ Ask it to build                           │
 *   Already on Supabase, …? Import it        │ ○ Approve the merge  (or: It goes live)     │
 *                                            │   Then Backenly keeps it healthy, …         │
 *                                            └─────────────────────────────────────────────┘
 *
 * Organization is asked only of an account that has none yet, already filled
 * in, so a first project takes one screen (the Cloud overlay's /app/start
 * draws this chapter on its own page). "Let the first build go live" is the
 * person's yes to one migration on the empty project (lib/branches/
 * first-build.ts); it is never ticked for them.
 *
 * The road ahead is Overview's own "Your first build" rows, in their row
 * style, so the next action is visible before the project exists: the person
 * sees the connect command, the same one that page leads with, and the first
 * request before they create. It is a
 * map, so it does not move, with one exception: on a created project (201),
 * "Create the project" turns ◐ → ✓ as the page navigates, never before it.
 * It has no copy button: the next page has it, where the command can be run.
 *
 * Regions: only the ones that are open, as this deployment serves them (GET
 * /api/regions). One open region is a read-only field ("Mumbai  ap-south-1");
 * several are a radio list of those. Regions that are not open are not shown
 * or named at all (the founder, 2026-12-02: saying which are closed is
 * unnecessary).
 *
 * The rail's primary is this form's submit button (`form=`), so the screen
 * has one Create project. At the plan's limit the form gives way to the limit,
 * with Upgrade to Pro in the rail; below admin, who can create is said
 * instead, with Open projects. Importing is one quiet line (founder rule 5).
 */

import { useEffect, useId, type ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'
import { KitInput, KitNote, StatusGlyph } from '@/components/inspector/kit'
import { FOCUS, FOCUS_INSET } from '@/components/console/tokens'
import { useRegionsAsServed } from '@/components/projects/NewProjectDialog'
import type { CloudRegionId } from '@/lib/regions'
import { AGENTS, KEY_PLACEHOLDER, transportsOf, variantOf } from '@/components/connect/AgentInstallGuide'
import { ImportLine } from './ImportLine'
import { HEADLINE, SENTENCE } from './type'

export type ProjectVariant = 'create' | 'limit' | 'member'

export interface ProjectChapterProps {
  headingId: string
  /** The form's id: the rail's Create project submits it. */
  formId: string
  variant: ProjectVariant
  name: string
  onName: (name: string) => void
  region: CloudRegionId
  onRegion: (region: CloudRegionId) => void
  creating: boolean
  /** The project exists and the page is on its way to it: "Create the project" is done. */
  created: boolean
  error: string | null
  onSubmit: () => void
  importHref: string | null
  orgName: string | null
  /** The plan's limit, in the page's words: "Free includes 1 project" and what Pro changes. */
  limit: { title: string; sentence: string }
  /** On Free: how many projects it includes, said with the pause beside the form. Null on other plans. */
  freeProjects: number | null
  /** The plan in the page's own words (a startup pass and its date), in place of the line about Free. */
  planNote?: string | null
  /** For an account with no organization yet: the one this project will be in. */
  organization?: { name: string; onName: (name: string) => void } | null
  /** Letting the agent's first build go live without a merge; absent where production is not protected. */
  firstBuild?: { allowed: boolean; onAllowed: (allowed: boolean) => void } | null
  /** The form's own buttons, on a page with no rail. */
  actions?: ReactNode
}

/** The yes to a first build without a merge, in the same words here and on the project page. */
export const FIRST_BUILD_LABEL = 'Let my agent put the first build live'
export const FIRST_BUILD_NOTE =
  'Once, while the project is empty. It is still checked, recorded in History and can be rolled back. After that, changes wait for your approval.'

const LABEL = 'block text-[14px] font-medium leading-[20px] text-zinc-100'
const NOTE = 'text-[14px] leading-[20px] text-zinc-400 [text-wrap:pretty]'

export function ProjectChapter(props: ProjectChapterProps) {
  const { headingId, variant, orgName, limit, created } = props
  // One heading whatever the variant, so focus stays on it when the plan's or
  // the role's answer arrives after the screen does.
  const heading =
    variant === 'create'
      ? 'Name your first project.'
      : variant === 'limit'
        ? limit.title
        : orgName
          ? `Only owners and admins create projects in ${orgName}.`
          : 'Only owners and admins create projects here.'
  const sentence =
    variant === 'create'
      ? 'A project is the backend for one app. You can rename it later.'
      : variant === 'limit'
        ? limit.sentence
        : 'Ask one of them to create it.'
  // Below admin, the road ahead is not this person's to walk (keys are an admin's), so it is not drawn.
  const road = variant !== 'member'
  return (
    // Alone, the statement sits in the middle of the canvas rather than at the top of an empty one.
    <div className={`grid gap-x-[48px] gap-y-[32px] ${road ? 'lg:grid-cols-2' : 'max-w-[760px] flex-1 content-center pb-[48px]'}`}>
      <div className="min-w-0">
        <h1 id={headingId} tabIndex={-1} className={HEADLINE}>
          {heading}
        </h1>
        <p className={SENTENCE}>{sentence}</p>
        {variant === 'create' && <CreateForm {...props} />}
      </div>

      {road && <RoadAhead created={created} goesLive={props.firstBuild?.allowed === true} />}
    </div>
  )
}

function CreateForm({
  formId,
  name,
  onName,
  region,
  onRegion,
  creating,
  error,
  onSubmit,
  importHref,
  freeProjects,
  planNote = null,
  organization = null,
  firstBuild = null,
  actions = null,
}: ProjectChapterProps) {
  const nameId = useId()
  const orgId = useId()
  const orgHintId = useId()
  const firstBuildId = useId()
  const regionLabelId = useId()
  const regionHintId = useId()
  // Only the regions this deployment serves as open; the others are not shown.
  const open = useRegionsAsServed().filter((r) => r.open)
  const only = open.length === 1 ? open[0] : null

  // The choice is always an open region: the only one, or the first while none is picked.
  const first = open[0]?.id ?? null
  const picked = open.some((r) => r.id === region)
  useEffect(() => {
    if (first && !picked) onRegion(first)
  }, [first, picked, onRegion])

  return (
    <>
      <form
        id={formId}
        className="mt-[24px] space-y-[20px] [@media(max-height:699px)]:mt-[16px]"
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit()
        }}
      >
        <div>
          <label htmlFor={nameId} className={LABEL}>
            Project name
          </label>
          <KitInput
            id={nameId}
            className="mt-[8px] !h-[40px] !text-[16px] sm:!text-[15px]"
            value={name}
            onChange={(e) => onName(e.target.value)}
            placeholder="my-app"
            maxLength={100}
            disabled={creating}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        {organization && (
          <div>
            <label htmlFor={orgId} className={LABEL}>
              Organization
            </label>
            <p id={orgHintId} className={`mt-[2px] ${NOTE}`}>
              Holds your projects and your team. You can rename it later.
            </p>
            <KitInput
              id={orgId}
              aria-describedby={orgHintId}
              className="mt-[8px] !h-[40px] !text-[16px] sm:!text-[15px]"
              value={organization.name}
              onChange={(e) => organization.onName(e.target.value)}
              maxLength={80}
              disabled={creating}
              autoComplete="organization"
            />
          </div>
        )}
        <div>
          <p id={regionLabelId} className={LABEL}>
            Region
          </p>
          <p id={regionHintId} className={`mt-[2px] ${NOTE}`}>
            Where its database and API run.
          </p>
          <div className="mt-[10px]">
            {only ? (
              // The one open region, said as a field rather than a choice of one.
              <div
                role="group"
                aria-labelledby={regionLabelId}
                aria-describedby={regionHintId}
                className="flex h-[40px] min-w-0 items-center gap-[12px] rounded-[7px] border border-white/[0.08] bg-[#08090a] px-[12px]"
              >
                <span className="truncate text-[15px] font-medium leading-[22px] text-zinc-100">{only.city}</span>
                <code className="ml-auto flex-shrink-0 font-mono text-[13px] leading-[20px] text-zinc-400">{only.id}</code>
              </div>
            ) : (
              // Several open: a choice between them, and only them. Native radios, so Tab
              // reaches the group and the arrow keys move between the regions.
              <div
                role="radiogroup"
                aria-labelledby={regionLabelId}
                aria-describedby={regionHintId}
                className="divide-y divide-white/[0.06] overflow-hidden rounded-[7px] border border-white/[0.08] bg-[#08090a]"
              >
                {open.map((r) => {
                  const selected = r.id === region
                  return (
                    <label
                      key={r.id}
                      className={`flex min-h-[40px] cursor-pointer items-center gap-[12px] px-[12px] py-[8px] transition-colors duration-150 hover:bg-white/[0.03] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-white/70 ${
                        selected ? 'bg-white/[0.04]' : ''
                      }`}
                    >
                      <input
                        type="radio"
                        name="intro-project-region"
                        value={r.id}
                        checked={selected}
                        disabled={creating}
                        onChange={() => onRegion(r.id)}
                        className={`sr-only ${FOCUS_INSET}`}
                      />
                      <span
                        aria-hidden
                        className={`flex h-[16px] w-[16px] flex-shrink-0 items-center justify-center rounded-full border transition-colors duration-150 ${
                          selected ? 'border-white' : 'border-white/25'
                        }`}
                      >
                        {selected && <span className="h-[8px] w-[8px] rounded-full bg-white" />}
                      </span>
                      <span className="truncate text-[15px] font-medium leading-[22px] text-zinc-100">{r.city}</span>
                      <code className="ml-auto flex-shrink-0 font-mono text-[13px] leading-[20px] text-zinc-400">{r.id}</code>
                    </label>
                  )
                })}
              </div>
            )}
          </div>
          {planNote ? (
            <p className={`mt-[8px] ${NOTE}`}>{planNote}</p>
          ) : freeProjects !== null ? (
            <p className={`mt-[8px] ${NOTE}`}>
              Free includes {freeProjects.toLocaleString('en-US')} project{freeProjects === 1 ? '' : 's'}. It pauses after 14
              days without use.
            </p>
          ) : null}
        </div>

        {firstBuild && (
          <label htmlFor={firstBuildId} className="flex cursor-pointer items-start gap-[12px]">
            <input
              id={firstBuildId}
              type="checkbox"
              checked={firstBuild.allowed}
              disabled={creating}
              onChange={(e) => firstBuild.onAllowed(e.target.checked)}
              className={`mt-[3px] h-[16px] w-[16px] flex-shrink-0 accent-white ${FOCUS}`}
            />
            <span className="min-w-0">
              <span className={LABEL}>{FIRST_BUILD_LABEL}</span>
              <span className={`mt-[2px] block ${NOTE}`}>{FIRST_BUILD_NOTE}</span>
            </span>
          </label>
        )}

        {error && (
          <KitNote icon={AlertTriangle} tone="danger">
            {error}
          </KitNote>
        )}
        {actions}
      </form>

      {importHref && <ImportLine href={importHref} large className="mt-[20px]" />}
    </>
  )
}

// ─── The road ahead ─────────────────────────────────────────────────────────

// Tighter in a short window (under 700px tall), so the road ahead fits a 13" laptop at 1280×650.
const ROW = 'grid grid-cols-[20px_minmax(0,1fr)] gap-x-[14px] px-[16px] py-[12px] sm:px-[24px] [@media(max-height:699px)]:py-[8px]'
const ROW_TITLE = 'text-[16px] font-medium leading-[24px]'
const ROW_NOTE = 'mt-[2px] text-[14px] leading-[20px] text-zinc-400 [text-wrap:pretty]'

/** A row's glyph, in a 24px line box so it sits on the title's line. */
function RowGlyph({ state, label }: { state: 'busy' | 'done' | 'idle'; label: string }) {
  return (
    <span className="flex h-[24px] items-center justify-center">
      <StatusGlyph state={state} label={label} className="[&_svg]:h-[14px] [&_svg]:w-[14px]" />
    </span>
  )
}

/**
 * Overview's own next steps (WorkspaceSetup's stage rows: Connect your agent,
 * Ask it to build, Approve the merge), shown before the project exists. The
 * command is the one that page leads with (AgentInstallGuide), so a person
 * meets one way to connect, not two: it said `npx … init` here and `claude mcp
 * add` there. The request is the first one Overview offers to copy
 * (WorkspaceSetup FIRST_REQUEST).
 */
function RoadAhead({ created, goesLive }: { created: boolean; goesLive: boolean }) {
  const titleId = useId()
  const lead = AGENTS[0]
  const transport = transportsOf(lead)[0]
  const signIn = transport === 'browser'
  // With no sign-in here the command carries a key, which is made on the next page.
  const command = signIn ? variantOf(lead, transport).build('', KEY_PLACEHOLDER) : 'npx @backenly/mcp-server init'
  return (
    <section aria-labelledby={titleId} className="min-w-0 self-start overflow-hidden rounded-[10px] border border-white/[0.08] bg-[#0f1012]">
      <h2
        id={titleId}
        className="flex h-[48px] items-center border-b border-white/[0.06] px-[16px] text-[15px] font-medium leading-[22px] text-zinc-100 sm:h-[52px] sm:px-[24px] [@media(max-height:699px)]:!h-[44px]"
      >
        Next, on your project page
      </h2>
      <ol>
        <li className={ROW}>
          {/* ◐ → ✓ as the page leaves for the project (crossfade 200, B §6). */}
          <span className="grid [&>*]:[grid-area:1/1]">
            <span className={`transition-opacity duration-200 ease-out ${created ? 'opacity-0' : 'opacity-100'}`} aria-hidden={created}>
              <RowGlyph state="busy" label="In progress" />
            </span>
            <span className={`transition-opacity duration-200 ease-out ${created ? 'opacity-100' : 'opacity-0'}`} aria-hidden={!created}>
              <RowGlyph state="done" label="Done" />
            </span>
          </span>
          <div className="min-w-0">
            <p className={`${ROW_TITLE} text-zinc-50`}>Create the project</p>
            <p className={ROW_NOTE}>This step</p>
          </div>
        </li>
        <li className={`${ROW} border-t border-white/[0.06]`}>
          <RowGlyph state="idle" label="Not yet" />
          <div className="min-w-0">
            <p className={`${ROW_TITLE} text-zinc-200`}>Connect your agent</p>
            <p className={ROW_NOTE}>
              {signIn
                ? 'In Claude Code, run this and approve it in your browser.'
                : 'Make a key, then run this. It asks for the key and prints the line to add to your agent.'}
            </p>
            <code className="mt-[10px] block rounded-[7px] border border-white/[0.08] bg-[#08090a] px-[14px] py-[10px] font-mono text-[14px] leading-[22px] text-zinc-200 [overflow-wrap:anywhere]">
              {command}
            </code>
            <p className={`${ROW_NOTE} !mt-[8px]`}>
              {signIn
                ? 'Cursor, Codex and any other agent that supports MCP connect with a key from the same page.'
                : 'Works with Claude Code, Cursor, Codex and any agent that supports MCP.'}
            </p>
          </div>
        </li>
        <li className={`${ROW} border-t border-white/[0.06]`}>
          <RowGlyph state="idle" label="Not yet" />
          <div className="min-w-0">
            <p className={`${ROW_TITLE} text-zinc-200`}>Ask it to build</p>
            <p className={ROW_NOTE}>
              Send it a first request. One is ready to copy: “Build the backend for a task tracker: projects, tasks with a
              status…”
            </p>
          </div>
        </li>
        <li className={`${ROW} border-t border-white/[0.06]`}>
          <RowGlyph state="idle" label="Not yet" />
          <div className="min-w-0">
            <p className={`${ROW_TITLE} text-zinc-200`}>{goesLive ? 'Send it a first request' : 'Approve the merge'}</p>
            <p className={ROW_NOTE}>
              {goesLive ? 'The build goes live by itself. Your API address and a test request are on the page.' : 'Read what it will change, then make it live.'}
            </p>
          </div>
        </li>
      </ol>
      {/* The closing line: no glyph, on the rows' text edge. */}
      <p className="border-t border-white/[0.06] py-[14px] pl-[50px] pr-[16px] text-[15px] leading-[24px] text-zinc-300 sm:pl-[58px] sm:pr-[24px] [@media(max-height:699px)]:py-[10px]">
        Then Backenly keeps it healthy, every minute.
      </p>
    </section>
  )
}
