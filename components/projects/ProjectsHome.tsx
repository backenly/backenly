'use client'

/**
 * The projects page, shared by both editions.
 *
 * Single-tenant renders it at /app with no organization: every project the
 * account can reach, which there is one of. Backenly Cloud renders it at
 * /app/org/[orgId] for one organization: that team's projects, created inside
 * that team, and only by the people allowed to (owners and admins).
 *
 * Rebuilt 2026-11-16 (console team pages, designers/DECISIONS.md §3): a grid
 * of project cards (ProjectList: the founder's call the same evening, after
 * one project shown as a row across the whole page looked unfinished), the
 * header's one fact ("1 of 1" when a plan limit is reached, else the count),
 * and live state filled in after the cards are on screen: what waits on you,
 * when the self-healing loop last checked, whether your agent has connected
 * (GET /api/projects/status). A list that fails to load says so in a panel,
 * with Retry; it never turns into the first-project screen.
 *
 * Starting (onboarding, 2026-12-02, round 3): on Backenly Cloud, an owner or
 * admin of an organization with no projects, room on the plan and the first
 * run not yet answered gets the introduction, a full-viewport layer over this
 * page (components/onboarding/intro/IntroFlow): Welcome, Build, Approve,
 * Check, then Create, where the first project is created. `?intro=welcome|
 * build|approve|check|create` (and the older `project`, for Create) opens it
 * for anyone (Help > Introduction, ⌘K, the empty page's "Read the
 * introduction"); for people who already have a project its last Continue is
 * Back to projects. With no projects, the page itself is
 * centred and pictured (FirstRun), with the one New project. New project is
 * the form with the same quiet import link. A project being moved in says
 * "Importing" on its card until it is done (GET /api/import?orgId=).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { AlertTriangle, Building2, Database, Plus, Search, X } from 'lucide-react'
import { DeleteRefusedError, deleteProject, type Project, type Reauthentication } from '@/lib/api/projects'
import { SignInAgain } from '@/components/console/SignInAgain'
import { RecentlyDeleted } from './RecentlyDeleted'
import { OrgShell } from '@/components/shell/OrgShell'
import {
  INPUT_BASE,
  KitButton,
  KitButtonLink,
  KitConfirmDialog,
  KitModal,
  KitNote,
  PageHeader,
  Skeleton,
} from '@/components/inspector/kit'
import { FOCUS, PAGE_GUTTER, PAGE_WIDTH } from '@/components/console/tokens'
import { FirstRun } from '@/components/console/FirstRun'
import { EmptyLine, Row, RowList, ROW_TEXT, ROW_TITLE } from '@/components/autonomy/rows'
import { CLOUD_CONTROL_PLANE } from '@cloud/control-plane'
import { FREE_INCLUDED, PRO_PRICE } from '@/lib/pricing/plan-rows'
import type { CloudRegionId } from '@/lib/regions'
import { sharedRead } from '@/lib/client/shared-read'
import { track } from '@/lib/product-analytics/client'
import { failureOf } from '@/lib/product-analytics/failure'
import { MovedNotice } from '@/components/migrate/MovedNotice'
import { useOrgImports } from '@/components/onboarding/useOrgImports'
import { useStartChoice } from '@/components/onboarding/useStartChoice'
import { IntroFlow } from '@/components/onboarding/intro/IntroFlow'
import { ImportLine } from '@/components/onboarding/intro/ImportLine'
import { useIntro } from '@/components/onboarding/intro/useIntro'
import type { ProjectVariant } from '@/components/onboarding/intro/ProjectChapter'
import { importPath, isRunning } from '@/lib/import/client'
import type { ImportSourceId } from '@/lib/import/contract'
import { ProjectCard, ProjectGrid, ProjectsPanel, SkeletonCards } from './ProjectList'
import { NewProjectDialog } from './NewProjectDialog'
import { useLiveStatus, useNow } from './useLiveStatus'

type UserProfile = { id: string; name?: string; email?: string }

/** The organization whose projects these are, and the caller's role in it. */
export interface ProjectsHomeOrg {
  id: string
  name: string
  role: string
}

/**
 * Where the organization itself stands. The Cloud page knows the id from the
 * URL before it knows the name and the caller's role, so the list can load
 * while the organization does, behind one skeleton.
 */
export type ProjectsHomeOrgStatus = 'ready' | 'loading' | 'missing' | 'failed'

// Keyed by organization, so switching teams never flashes the last team's list.
const cachedProjects = new Map<string, Project[]>()
const cachedOrgs = new Map<string, ProjectsHomeOrg>()
let cachedCurrentUser: UserProfile | null = null

/** Search earns its place once there is something to search through. */
const SEARCH_THRESHOLD = 6

/** Pro's monthly price, from the plan facts the Billing page compares (lib/pricing/plan-rows.ts). */
const PRO_MONTHLY = '$' + (PRO_PRICE.monthlyCents / 100).toLocaleString('en-US')

const PLAN_NAMES: Record<string, string> = { SANDBOX: 'Free', FREE: 'Free', BUILDER: 'Pro', SCALE: 'Enterprise' }

/** Owners and admins create and delete projects; developers build in them, so they may rename one. */
function permissionsOf(org: ProjectsHomeOrg | null) {
  if (!org) return { create: CLOUD_CONTROL_PLANE, rename: true, remove: true }
  const admin = org.role === 'OWNER' || org.role === 'ADMIN'
  return { create: CLOUD_CONTROL_PLANE && admin, rename: admin || org.role === 'DEVELOPER', remove: admin }
}

/** The signed-in person, and whether the session was refused (401) rather than unread. */
async function readCurrentUser(): Promise<{ user: UserProfile | null; signedOut: boolean }> {
  try {
    const response = await sharedRead<{ user?: UserProfile }>('/api/auth/me')
    return { user: response.ok ? response.data?.user ?? null : null, signedOut: response.status === 401 }
  } catch {
    return { user: null, signedOut: false }
  }
}

/** Most recently used first; never used last, in the order the server gave. */
function byLastUsed(projects: Project[]): Project[] {
  const at = (p: Project) => (p.lastActivityAt ? new Date(p.lastActivityAt).getTime() : -Infinity)
  return projects
    .map((project, i) => ({ project, i }))
    .sort((a, b) => at(b.project) - at(a.project) || a.i - b.i)
    .map(({ project }) => project)
}

export function ProjectsHome({
  org = null,
  orgStatus = 'ready',
  onRetryOrg,
}: {
  org?: ProjectsHomeOrg | null
  orgStatus?: ProjectsHomeOrgStatus
  onRetryOrg?: () => void
}) {
  const router = useRouter()
  const orgId = org?.id ?? null
  const cacheKey = orgId ?? ''
  // The organization as last seen, so a return visit renders at once.
  const orgMeta: ProjectsHomeOrg | null = orgStatus === 'ready' ? org : orgId ? cachedOrgs.get(orgId) ?? null : null
  // Nothing is offered until the caller's role in the organization is known.
  const may = orgId && !orgMeta ? { create: false, rename: false, remove: false } : permissionsOf(orgMeta)
  const loginRedirect = `/auth/login?redirect=${encodeURIComponent(orgId ? `/app/org/${orgId}` : '/app')}`
  const billingHref = orgId ? `/app/org/${orgId}/billing` : '/app/billing'

  const [projects, setProjects] = useState<Project[] | null>(() => cachedProjects.get(cacheKey) ?? null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [user, setUser] = useState<UserProfile | null>(() => cachedCurrentUser)

  const [searchQuery, setSearchQuery] = useState('')
  const [showNew, setShowNew] = useState(false)
  const [creating, setCreating] = useState(false)
  // The introduction's project exists and the page is on its way to it (its road ahead ticks "Create the project").
  const [introCreated, setIntroCreated] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [showLimit, setShowLimit] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  // Set when the server asks for a sign-in from the last ten minutes first.
  const [deleteReauth, setDeleteReauth] = useState<Reauthentication | null>(null)
  // Moves when a project is deleted here, so Recently deleted reads its list again.
  const [deletedVersion, setDeletedVersion] = useState(0)
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [renameError, setRenameError] = useState<{ id: string; message: string } | null>(null)
  const renameBusy = useRef(false)

  // Whether a project can be created here, asked before the form opens (GET
  // /api/projects/can-create), and, when the plan is full, how full: the
  // header says "1 of 1" before anyone clicks. Null until known.
  const [creation, setCreation] = useState<{ allowed: boolean; error?: string; code?: string; currentPlan?: string } | null>(null)
  const [limit, setLimit] = useState<{ used: number; max: number } | null>(null)
  const [creationSettled, setCreationSettled] = useState(false)
  const [creationAsked, setCreationAsked] = useState(0)

  useEffect(() => {
    if (orgStatus === 'ready' && org) cachedOrgs.set(org.id, org)
  }, [orgStatus, org])

  // The signed-in person, for creating; asked alongside the list, not before
  // it. Only a refused session signs out: a failed read is not one.
  useEffect(() => {
    let cancelled = false
    readCurrentUser().then(({ user: me, signedOut }) => {
      if (cancelled) return
      if (signedOut) {
        router.push(loginRedirect)
        return
      }
      if (me) {
        cachedCurrentUser = me
        setUser(me)
      }
    })
    return () => {
      cancelled = true
    }
  }, [router, loginRedirect])

  // The list. Its access rule and organization scoping are the server's
  // (GET /api/projects); a failure is said, never shown as "no projects".
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const res = await fetch(orgId ? `/api/projects?orgId=${encodeURIComponent(orgId)}` : '/api/projects', {
          credentials: 'include',
          cache: 'no-store',
        })
        if (res.status === 401) {
          router.push(loginRedirect)
          return
        }
        const body = await res.json().catch(() => null)
        if (cancelled) return
        if (!res.ok || !body?.success || !Array.isArray(body.data)) throw new Error('list')
        cachedProjects.set(cacheKey, body.data)
        setProjects(body.data)
        setLoadFailed(false)
      } catch {
        if (!cancelled) setLoadFailed(true)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [router, orgId, cacheKey, loginRedirect, attempt])

  useEffect(() => {
    if (!may.create) return
    let cancelled = false
    const ask = async () => {
      try {
        const res = await fetch(
          orgId ? `/api/projects/can-create?orgId=${encodeURIComponent(orgId)}` : '/api/projects/can-create',
          { credentials: 'include' },
        )
        const answer = res.ok ? await res.json() : null
        if (cancelled) return
        setCreation(answer)
        const full = answer?.allowed === false && (!answer.code || answer.code === 'PLAN_LIMIT_EXCEEDED')
        if (full) {
          // How full, in the plan's own numbers (GET /api/billing/usage).
          const usage = await fetch(
            orgId ? `/api/billing/usage?orgId=${encodeURIComponent(orgId)}` : '/api/billing/usage',
            { credentials: 'include' },
          )
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
          if (cancelled) return
          const used = Number(usage?.projectsUsed)
          const max = Number(usage?.maxProjects)
          setLimit(usage?.maxProjects != null && Number.isFinite(used) && Number.isFinite(max) && max > 0 ? { used, max } : null)
        } else {
          setLimit(null)
        }
      } catch {
        if (!cancelled) setCreation(null)
      } finally {
        if (!cancelled) setCreationSettled(true)
      }
    }
    ask()
    return () => {
      cancelled = true
    }
  }, [may.create, orgId, creationAsked])

  const loading = (projects === null && !loadFailed) || (orgStatus === 'loading' && !orgMeta)
  // The organization's imports (owners and admins on Cloud): which projects
  // are being moved in, and whether importing is offered here at all. When
  // one ends, the list is read again to show what arrived.
  const readListAgain = useCallback(() => setAttempt((n) => n + 1), [])
  const imports = useOrgImports(orgId, !!orgId && may.create, readListAgain)

  // Most recently used first. A project being moved in comes before them all,
  // then one whose import failed in the last day: that is what is happening
  // now, and a project an import created has no "last used" to sort by yet.
  const listed = useMemo(() => {
    if (!projects) return []
    const ordered = byLastUsed(projects)
    const rank = (p: Project) => {
      const job = imports.byProject.get(p.id)
      return !job ? 2 : isRunning(job) ? 0 : job.status === 'failed' ? 1 : 2
    }
    return ordered.map((p, i) => ({ p, i, r: rank(p) })).sort((a, b) => a.r - b.r || a.i - b.i).map(({ p }) => p)
  }, [projects, imports.byProject])
  const listFailed = loadFailed && !projects
  const showList = !loading && !listFailed && orgStatus !== 'missing' && orgStatus !== 'failed'
  const hasProjects = listed.length > 0
  const live = useLiveStatus(orgId, showList && hasProjects)
  const now = useNow(10_000)

  const query = searchQuery.trim().toLowerCase()
  const visible = query ? listed.filter((project) => project.name.toLowerCase().includes(query)) : listed
  const showSearch = listed.length >= SEARCH_THRESHOLD
  const region = CLOUD_CONTROL_PLANE
  const atLimit = creation?.allowed === false && (!creation.code || creation.code === 'PLAN_LIMIT_EXCEEDED')
  // Only Free limits projects (Pro has no limit; Enterprise is by contract). The
  // Free rule that counts across organizations names no plan, so no plan named
  // reads as Free too.
  const onFree = !creation?.currentPlan || PLAN_NAMES[creation.currentPlan] === 'Free'
  // That rule can be full while this organization is not: then the server's
  // own sentence says where the project is.
  const fullElsewhere = !!limit && limit.used < limit.max && !!creation?.error
  // Free's limit as this organization's plan row states it, else as Free is sold.
  const freeProjects = limit?.max ?? FREE_INCLUDED.projects
  // A full plan in words, the same in the limit dialog and in the introduction.
  const limitTitle = onFree
    ? `Free includes ${freeProjects.toLocaleString('en-US')} project${freeProjects === 1 ? '' : 's'}`
    : 'Project limit reached'
  const limitSentence =
    onFree && !fullElsewhere
      ? `Pro has no project limit, for ${PRO_MONTHLY} a month.`
      : creation?.error ?? 'This plan has no room for another project.'

  // The header's one fact, said once it is settled: "1 of 1" at a plan's
  // limit, else the count.
  const fact =
    !showList || (may.create && !creationSettled)
      ? null
      : atLimit && limit && limit.used >= limit.max
        ? `${limit.used.toLocaleString('en-US')} of ${limit.max.toLocaleString('en-US')}`
        : hasProjects
          ? listed.length.toLocaleString('en-US')
          : null

  // Importing is offered where the import API answers; it is one quiet line in both dialogs.
  const importHref = orgId && may.create && imports.available === true ? importPath(orgId) : null

  // The first run: an owner or admin, a team with no projects, room on the
  // plan, and never answered before (the `start-choice` record). It opens the
  // introduction, which ends on creating the first project (IntroFlow).
  const firstRun = useStartChoice(!!orgId && may.create && showList && !hasProjects && creationSettled && !atLimit)
  // The introduction: the first run, or `?intro=` for anyone in an organization on Cloud.
  const intro = useIntro({
    enabled: CLOUD_CONTROL_PLANE && !!orgId && orgStatus !== 'missing' && orgStatus !== 'failed',
    firstRun,
  })
  // While the introduction covers the page, the page behind it is out of reach and
  // out of sight: inert for keyboards and screen readers, hidden so nothing under the
  // opaque layer is laid out against it. The cookie card is outside this page and
  // stays usable (IntroFlow keeps Tab in the layer and the card).
  const pageRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (pageRef.current) pageRef.current.inert = intro.open
  }, [intro.open])
  // What Your project offers: the form; the limit, said before it is filled in;
  // or, below admin, who can create. While the role is unknown, the form.
  const introVariant: ProjectVariant = may.create ? (atLimit ? 'limit' : 'create') : orgMeta ? 'member' : 'create'

  // The introduction and New project create the same way: the project, then
  // straight into it. `placement` is where it started, for analytics.
  const createAndOpen = async (
    name: string,
    chosen: CloudRegionId | null,
    done: () => void,
    placement: 'first-run' | 'projects',
  ) => {
    setCreating(true)
    setCreateError(null)
    track('Project Create Started', { placement })
    try {
      const id = await createProject(name, chosen)
      if (id) {
        track('Project Created', { project_id: id, ...(chosen ? { region: chosen } : {}) })
        cachedProjects.delete(cacheKey)
        done()
        router.push(`/app/projects/${id}`)
      }
    } catch (err) {
      track('Project Create Failed', failureOf(err))
      const message = err instanceof Error && err.message !== 'Failed to create project' ? err.message : null
      setCreateError(message ?? 'The project could not be created. Try again in a moment.')
    } finally {
      setCreating(false)
    }
  }

  const openNew = () => {
    // A plan limit is said before the form, not after it is filled in.
    if (atLimit) {
      track('Project Create Failed', { reason: 'limit_reached', code: 'PLAN_LIMIT_EXCEEDED' })
      setShowLimit(true)
      return
    }
    setCreateError(null)
    setShowNew(true)
  }

  // /app/org/[id]?new=1 (the project switcher's New project) opens the same
  // flow once it is known whether the plan has room (never during the first,
  // server-matching render: creation is unsettled then), then drops the flag.
  const [newAnswered, setNewAnswered] = useState(false)
  if (!newAnswered && may.create && creationSettled && typeof window !== 'undefined') {
    if (new URLSearchParams(window.location.search).get('new') === '1') {
      setNewAnswered(true)
      if (atLimit) {
        setShowLimit(true)
      } else {
        setCreateError(null)
        setShowNew(true)
      }
    }
  }
  useEffect(() => {
    if (!newAnswered) return
    const params = new URLSearchParams(window.location.search)
    if (params.get('new') !== '1') return
    params.delete('new')
    const rest = params.toString()
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${rest ? `?${rest}` : ''}`)
  }, [newAnswered])

  // Creates the project, then opens it. Building happens through the person's
  // coding agent over MCP (Connect) once it is open.
  const createProject = async (name: string, chosenRegion: CloudRegionId | null): Promise<string | null> => {
    const read = user ? { user, signedOut: false } : await readCurrentUser()
    if (read.signedOut) {
      router.push(loginRedirect)
      return null
    }
    const me = read.user
    if (!me) throw new Error('Failed to create project')
    const response = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        name,
        userId: me.id,
        ...(orgId ? { organizationId: orgId } : {}),
        ...(chosenRegion ? { region: chosenRegion } : {}),
      }),
    })
    if (response.status === 401) {
      router.push(loginRedirect)
      return null
    }
    if (response.status === 403) {
      const refusal = await response.json().catch(() => ({}))
      if (!refusal.code || refusal.code === 'PLAN_LIMIT_EXCEEDED') {
        // The plan filled up since the page asked: say so the same way.
        track('Project Create Failed', { reason: 'limit_reached', code: 'PLAN_LIMIT_EXCEEDED' })
        setCreation({ allowed: false, code: 'PLAN_LIMIT_EXCEEDED', error: refusal.error, currentPlan: refusal.currentPlan })
        setCreationAsked((n) => n + 1)
        setShowNew(false)
        // In the introduction, Your project turns into the limit in place; elsewhere, the limit dialog.
        if (!intro.open) setShowLimit(true)
        return null
      }
      // status and code ride along for analytics (lib/product-analytics/failure.ts); the message is unchanged.
      throw Object.assign(new Error(refusal.error || 'You cannot create projects here.'), {
        status: response.status,
        code: refusal.code,
      })
    }
    if (!response.ok) {
      // A region that is not open is refused with a sentence worth showing.
      const failure = await response.json().catch(() => ({}))
      throw Object.assign(
        new Error(response.status === 400 && failure.code && failure.error ? failure.error : 'Failed to create project'),
        { status: response.status, code: failure.code },
      )
    }
    const data = await response.json()
    return data.project?.id || data.data?.id || data.id || null
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleteBusy(true)
    setDeleteError(null)
    setDeleteReauth(null)
    try {
      // The name the person typed; the dialog does not confirm until it matches.
      await deleteProject(deleteTarget.id, deleteTarget.name)
      setProjects((prev) => {
        const next = (prev ?? []).filter((project) => project.id !== deleteTarget.id)
        cachedProjects.set(cacheKey, next)
        return next
      })
      setDeleteTarget(null)
      setDeletedVersion((n) => n + 1)
      // A delete can free a place on the plan.
      setCreationAsked((n) => n + 1)
    } catch (err) {
      if (err instanceof DeleteRefusedError && err.code === 'REAUTH_REQUIRED' && err.reauth) setDeleteReauth(err.reauth)
      else setDeleteError('The project could not be deleted. Try again.')
    } finally {
      setDeleteBusy(false)
    }
  }

  const submitRename = async () => {
    if (!renaming || renameBusy.current) return
    const { id, value } = renaming
    const trimmed = value.trim()
    const current = listed.find((p) => p.id === id)
    setRenaming(null)
    if (!trimmed || !current || trimmed === current.name) return
    renameBusy.current = true
    try {
      const res = await fetch(`/api/projects/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ name: trimmed }),
      })
      if (!res.ok) {
        const refusal = await res.json().catch(() => ({}))
        throw new Error(res.status === 403 ? 'You cannot rename this project.' : refusal.error || '')
      }
      setProjects((prev) => {
        const next = (prev ?? []).map((project) => (project.id === id ? { ...project, name: trimmed } : project))
        cachedProjects.set(cacheKey, next)
        return next
      })
    } catch (err) {
      const said = err instanceof Error && err.message ? err.message : null
      setRenameError({ id, message: said ?? `Could not rename it to “${trimmed}”. Try again.` })
    } finally {
      renameBusy.current = false
    }
  }

  // ── Header ──────────────────────────────────────────────────────────────────
  // While there are no projects, New project is on the page itself, once (D14):
  // the header does not repeat it.
  const headerNew = may.create && (hasProjects || listFailed)
  // "Read the introduction": a real link to `?intro=welcome`, opened in place.
  const readIntro = (
    <a
      href="?intro=welcome"
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
        e.preventDefault()
        intro.go('welcome')
      }}
      className={`inline-flex h-[32px] items-center rounded-[7px] px-3 text-[13px] font-medium text-zinc-300 transition-colors duration-150 hover:bg-white/[0.05] hover:text-zinc-100 ${FOCUS}`}
    >
      Read the introduction
    </a>
  )
  const header = (
    <PageHeader
      flush
      title="Projects"
      meta={fact ? <span className="text-[13px] tabular-nums text-faint">{fact}</span> : undefined}
      actions={
        loading ? (
          // The button's place, held while it is not yet known whether this
          // person may create here, or whether there is a list for it to head:
          // nothing moves, and nothing appears only to go, when it lands.
          (orgStatus === 'loading' && !orgMeta && CLOUD_CONTROL_PLANE) || may.create ? (
            <Skeleton className="h-[36px] w-[132px] rounded-[7px]" />
          ) : undefined
        ) : (showList || listFailed) && (headerNew || showSearch) ? (
          <>
            {showSearch && (
              <div className="relative min-w-0 flex-1 sm:w-[240px] sm:flex-none">
                <Search
                  aria-hidden
                  className="pointer-events-none absolute left-[11px] top-1/2 h-[14px] w-[14px] -translate-y-1/2 text-zinc-500"
                  strokeWidth={2}
                />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search projects"
                  aria-label="Search projects"
                  className={`${INPUT_BASE} h-[36px] pl-[32px] pr-[34px] [&::-webkit-search-cancel-button]:hidden`}
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear search"
                    className={`absolute right-[6px] top-1/2 flex h-[24px] w-[24px] -translate-y-1/2 items-center justify-center rounded-[5px] text-zinc-500 hover:text-zinc-200 ${FOCUS}`}
                  >
                    <X className="h-[14px] w-[14px]" />
                  </button>
                )}
              </div>
            )}
            {headerNew && (
              <KitButton variant="primary" size="lg" icon={Plus} onClick={openNew}>
                New project
              </KitButton>
            )}
          </>
        ) : undefined
      }
    />
  )

  // ── Body ────────────────────────────────────────────────────────────────────
  let body: React.ReactNode
  if (orgStatus === 'missing' || orgStatus === 'failed') {
    body = (
      <ProjectsPanel>
        <RowList>
          {orgStatus === 'failed' ? (
            <Row
              icon={AlertTriangle}
              tone="danger"
              title={<p className={ROW_TITLE}>Could not load this organization. Try again.</p>}
              actions={onRetryOrg ? <KitButton onClick={onRetryOrg}>Retry</KitButton> : undefined}
            >
              <p className={`${ROW_TEXT} !text-faint`}>Your projects keep running.</p>
            </Row>
          ) : (
            <Row
              icon={Building2}
              title={<p className={ROW_TITLE}>Organization not found</p>}
              actions={<KitButtonLink href="/app/organizations">All organizations</KitButtonLink>}
            >
              <p className={ROW_TEXT}>It does not exist, or you are not a member of it.</p>
            </Row>
          )}
        </RowList>
      </ProjectsPanel>
    )
  } else if (loading) {
    body = <SkeletonCards />
  } else if (listFailed) {
    body = (
      <ProjectsPanel>
        <RowList>
          <Row
            icon={AlertTriangle}
            tone="danger"
            title={<p className={ROW_TITLE}>Could not load projects. Try again.</p>}
            actions={
              <KitButton
                onClick={() => {
                  setLoadFailed(false)
                  setAttempt((n) => n + 1)
                }}
              >
                Retry
              </KitButton>
            }
          >
            <p className={`${ROW_TEXT} !text-faint`}>Your projects keep running.</p>
          </Row>
        </RowList>
      </ProjectsPanel>
    )
  } else if (!hasProjects) {
    // Centred and pictured, as every empty build page is (founder rule 6;
    // onboarding D14): the cards it turns into, in outline, then the one way on.
    body = CLOUD_CONTROL_PLANE ? (
      <FirstRun
        picture="projects"
        title="No projects yet"
        sentence={
          may.create
            ? 'A project is the backend for one app: Postgres, auth, storage, functions and an API your coding agent builds.'
            : 'Ask an owner or admin to create one.'
        }
        className="sm:min-h-[min(560px,calc(100dvh-220px))]"
        actions={
          <>
            {may.create && (
              <KitButton variant="primary" icon={Plus} onClick={openNew}>
                New project
              </KitButton>
            )}
            {orgId && readIntro}
          </>
        }
        footer={importHref ? <ImportLine href={importHref} className="justify-center" /> : undefined}
      />
    ) : (
      <ProjectsPanel>
        <EmptyLine icon={Database}>
          No project yet. Run <code className="font-mono text-[12px] text-zinc-300">npm run bootstrap</code> on the
          server, then reload this page.
        </EmptyLine>
      </ProjectsPanel>
    )
  } else {
    body = (
      <>
        <MovedNotice projects={listed} />
        {visible.length === 0 ? (
          <ProjectsPanel>
            <EmptyLine icon={Search}>No project name contains “{searchQuery.trim()}”.</EmptyLine>
          </ProjectsPanel>
        ) : (
            <ProjectGrid>
              {visible.map((project) => {
                const job = imports.byProject.get(project.id) ?? null
                return (
                <ProjectCard
                  key={project.id}
                  project={project}
                  job={job}
                  jobHref={job && orgId ? importPath(orgId, { job: job.jobId }) : null}
                  live={live.byId?.get(project.id)}
                  liveSettled={live.settled}
                  now={now}
                  region={region}
                  actions={{
                    canRename: may.rename,
                    canDelete: may.remove,
                    onStartRename: () => {
                      setRenameError(null)
                      setRenaming({ id: project.id, value: project.name })
                    },
                    onDelete: () => {
                      setDeleteError(null)
                      setDeleteReauth(null)
                      setDeleteTarget({ id: project.id, name: project.name })
                    },
                  }}
                  rename={
                    renaming?.id === project.id
                      ? {
                          value: renaming.value,
                          onChange: (value) => setRenaming({ id: project.id, value }),
                          onSubmit: submitRename,
                          onCancel: () => setRenaming(null),
                        }
                      : null
                  }
                  renameError={renameError?.id === project.id ? renameError.message : null}
                />
                )
              })}
            </ProjectGrid>
        )}
      </>
    )
  }

  return (
    <OrgShell>
      <div ref={pageRef} aria-hidden={intro.open || undefined} className={`${PAGE_WIDTH} ${PAGE_GUTTER} pb-16 ${intro.open ? 'invisible' : ''}`}>
        {header}
        {body}
        <RecentlyDeleted
          orgId={orgId ?? null}
          canRestore={may.remove}
          refreshKey={deletedVersion}
          onRestored={() => {
            readListAgain()
            // A restore takes a place on the plan back.
            setCreationAsked((n) => n + 1)
          }}
        />
      </div>

      {may.create && (
        <NewProjectDialog
          open={showNew}
          creating={creating}
          error={createError}
          orgName={orgMeta?.name ?? null}
          importHref={importHref}
          onClose={() => {
            if (creating) return
            setShowNew(false)
            setCreateError(null)
          }}
          onCreate={({ name, region: chosen }) => void createAndOpen(name, chosen, () => setShowNew(false), 'projects')}
        />
      )}

      <IntroFlow
        open={intro.open}
        step={intro.step}
        mode={intro.mode}
        orgName={orgMeta?.name || null}
        withCreate={!hasProjects}
        onStep={intro.go}
        onClose={() => {
          if (creating) return
          setCreateError(null)
          intro.close()
        }}
        project={{
          variant: introVariant,
          creating,
          created: introCreated,
          error: intro.open ? createError : null,
          importHref,
          limit: { title: limitTitle, sentence: limitSentence },
          upgrade: { label: onFree ? 'Upgrade to Pro' : 'Billing', href: billingHref },
          freeProjects: onFree ? freeProjects : null,
          onCreate: ({ name, region: chosen }) =>
            void createAndOpen(
              name,
              chosen,
              () => {
                // Ticks as the page leaves for the project, never before (round3-B §6).
                setIntroCreated(true)
                if (firstRun.ask) firstRun.answer()
              },
              'first-run'
            ),
        }}
      />

      <KitConfirmDialog
        open={!!deleteTarget}
        onCancel={() => {
          if (!deleteBusy) {
            setDeleteTarget(null)
            setDeleteError(null)
            setDeleteReauth(null)
          }
        }}
        onConfirm={confirmDelete}
        title={`Delete ${deleteTarget?.name ?? 'this project'}?`}
        description="Its API stops answering at once. You can restore it from Recently deleted for 7 days; then its database, tables, end users, files and change history are removed for good."
        confirmLabel="Delete project"
        danger
        busy={deleteBusy}
        requireText={deleteTarget?.name}
      >
        {deleteError && (
          <KitNote icon={AlertTriangle} tone="danger">
            {deleteError}
          </KitNote>
        )}
        {deleteReauth && <SignInAgain reauth={deleteReauth} onSignedIn={() => void confirmDelete()} />}
      </KitConfirmDialog>

      {/* A full plan, said before the form */}
      <KitModal
        open={showLimit}
        onClose={() => setShowLimit(false)}
        width="max-w-[420px]"
        title={limitTitle}
        description={limitSentence}
        footer={
          <>
            <KitButton variant="ghost" onClick={() => setShowLimit(false)}>
              Not now
            </KitButton>
            {onFree ? (
              <KitButtonLink href={billingHref} variant="primary">
                Upgrade to Pro
              </KitButtonLink>
            ) : (
              <KitButtonLink href={billingHref}>Billing</KitButtonLink>
            )}
          </>
        }
      />
    </OrgShell>
  )
}
