// Client-side API helpers for Projects

export interface Project {
  id: string
  name: string
  description?: string | null
  userId: string
  projectStatus?: 'PRIVATE' | 'DEPLOYING' | 'LIVE' | 'FAILED'
  /** Why the last publish failed; null once a publish succeeds. */
  deploymentError?: string | null
  deployedAt?: Date | string | null
  environment: 'development' | 'staging' | 'production'
  apiUrlDev?: string | null
  apiUrlStaging?: string | null
  apiUrlProd?: string | null
  storageUsed: number
  storageLimit: number // P0: Storage quota limit
  maxFileSize: number // P0: Max individual file size
  maxFilesPerBucket: number // P1: Max files per bucket limit
  createdAt: Date
  updatedAt: Date
  /** Set while the project is paused for inactivity. Never set on a self-hosted deployment. */
  pausedAt?: Date | string | null
  /** The Backenly Cloud region holding the project's data (lib/regions.ts). Null is the home region. */
  region?: string | null
  /** Whether that data is in its region's shared database or in one of its own (lib/projects/database-tenancy.ts). */
  databaseTenancy?: 'shared' | 'dedicated'
  /**
   * When the project was last really used: runtime traffic, an MCP call, a
   * dashboard write, opening its console (lib/projects/activity.ts). Stamped at
   * most once an hour, so it is "within the last hour" at its finest. Null
   * until it has been used.
   */
  lastActivityAt?: Date | string | null
  /**
   * The team that owns the project (Backenly Cloud), on the list and on the
   * single read. Null on a self-hosted deployment and for a project made before
   * teams existed.
   */
  organizationId?: string | null
  /**
   * The caller's authority here, on GET /api/projects/[id] only (the list does
   * not carry it): the role the server's own permission checks resolve, and
   * the two floors they hold work to (lib/edition/guard.ts). Read it through
   * useProjectRole (lib/hooks/useProjectRole.ts).
   */
  role?: 'OWNER' | 'ADMIN' | 'DEVELOPER' | 'VIEWER'
  /** DEVELOPER and above: ordinary changes. */
  canWrite?: boolean
  /** ADMIN and above: keys, deletes, approvals, anything that cannot be undone. */
  canAdminister?: boolean
  /**
   * Set when the project was moved in from another platform (components/migrate):
   * where it came from, when, what matched, and how many access rules still
   * wait for a person's approval.
   */
  importedFrom?: {
    source: 'supabase' | 'firebase' | 'postgres'
    at: string
    tables: number
    rows: number
    users?: number
    files?: number
    rulesPending: number
  } | null
  /**
   * `{origin}/api/v1/{id}` in the project's region (lib/data-plane/regional.ts
   * regionApiOrigin). Null when the server has no API address for that region.
   */
  apiBaseUrl?: string | null
  /** The REST API's base, {origin}/api/v2/{projectId}: a table is {restBaseUrl}/{table}. */
  restBaseUrl?: string | null
  metrics?: {
    totalFunctions: number
    totalTables: number
    totalWorkspaces: number
    storageUsed: number
  }
}

export interface CreateProjectData {
  name: string
  description?: string
  environment?: 'development' | 'staging' | 'production'
  apiUrlDev?: string
  apiUrlStaging?: string
  apiUrlProd?: string
  userId: string
}

export interface UpdateProjectData {
  name?: string
  description?: string | null
  environment?: 'development' | 'staging' | 'production'
  apiUrlDev?: string | null
  apiUrlStaging?: string | null
  apiUrlProd?: string | null
}

/** A refused or failed creation: the server's status and code, and a message worth showing when there is one. */
export class CreateProjectError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    /** The server's own sentence, or null when it gave none a person should read. */
    readonly said: string | null,
    readonly body: { error?: string; currentPlan?: string } = {},
  ) {
    super(said ?? 'Failed to create project')
    this.name = 'CreateProjectError'
  }
  /** The plan has no room: the page says the limit rather than an error. */
  get limit(): boolean {
    return this.status === 403 && (!this.code || this.code === 'PLAN_LIMIT_EXCEEDED')
  }
}

/** POST /api/projects, as every create form sends it. Returns the new project's id. */
export async function requestProject(input: {
  name: string
  userId: string
  organizationId?: string | null
  region?: string | null
  /** The person let the agent's first build go live without a merge (lib/branches/first-build.ts). */
  authorizeFirstBuild?: boolean
}): Promise<string> {
  const response = await fetch('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      name: input.name,
      userId: input.userId,
      ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      ...(input.region ? { region: input.region } : {}),
      ...(input.authorizeFirstBuild ? { authorizeFirstBuild: true } : {}),
    }),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    // A refusal, and a region that is not open, come with a sentence worth showing.
    const said = response.status === 403 ? body.error || 'You cannot create projects here.' : response.status === 400 && body.code ? body.error ?? null : null
    throw new CreateProjectError(response.status, body.code, said, body)
  }
  const id = body.project?.id || body.data?.id || body.id
  if (!id) throw new CreateProjectError(response.status, undefined, null, body)
  return id
}

// Memory cache for project lists, one entry per organization filter, so one
// team's list can never be served for another's.
const listCache = new Map<string, { data: Project[]; time: number }>()
const PROJECTS_CACHE_TTL = 30000 // 30 seconds

const projectCache = new Map<string, { data: Project; time: number }>()
const PROJECT_CACHE_TTL = 30000 // 30 seconds
// The shell (useProjectRole) and the page under it ask for the same project as
// the page mounts: the second ask joins the first request instead of sending
// its own.
const projectInFlight = new Map<string, Promise<Project>>()

/**
 * Forget kept answers, so the next read asks the server: one project's, or
 * with no id every one (the lists too). After a change these reads would
 * otherwise serve stale for 30 s, and tests share this module across cases.
 */
export function forgetProjectReads(id?: string): void {
  if (id) {
    projectCache.delete(id)
    projectInFlight.delete(id)
    return
  }
  listCache.clear()
  projectCache.clear()
  projectInFlight.clear()
}

export async function getProjects(userId?: string, options: { orgId?: string | null } = {}): Promise<Project[]> {
  const now = Date.now()
  const key = options.orgId ?? ''
  const cached = listCache.get(key)
  if (cached && (now - cached.time < PROJECTS_CACHE_TTL)) {
    return cached.data
  }

  const params = new URLSearchParams()
  if (userId) params.set('userId', userId)
  if (options.orgId) params.set('orgId', options.orgId)
  const query = params.toString()
  const response = await fetch(query ? `/api/projects?${query}` : '/api/projects', { credentials: 'include' })
  const data = await response.json()
  if (!data.success) throw new Error(data.error || 'Failed to fetch projects')

  listCache.set(key, { data: data.data, time: now })
  return data.data
}

export async function getProject(id: string): Promise<Project> {
  const now = Date.now()
  const cached = projectCache.get(id)
  if (cached && (now - cached.time < PROJECT_CACHE_TTL)) {
    return cached.data
  }
  const pending = projectInFlight.get(id)
  if (pending) return pending

  const request = (async () => {
    const response = await fetch(`/api/projects/${id}`, { credentials: 'include' })
    const data = await response.json()
    if (!data.success) throw new Error(data.error || 'Failed to fetch project')
    projectCache.set(id, { data: data.data, time: Date.now() })
    return data.data as Project
  })()
  projectInFlight.set(id, request)
  try {
    return await request
  } finally {
    if (projectInFlight.get(id) === request) projectInFlight.delete(id)
  }
}

export async function createProject(projectData: CreateProjectData): Promise<Project> {
  const response = await fetch('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(projectData),
  })
  const data = await response.json()
  if (!data.success) throw new Error(data.error || 'Failed to create project')
  return data.data
}

/**
 * Said on `window` when a project's own fields change in this tab (a rename in
 * Settings), with the project as the route answered it. The top bar stays
 * mounted across a project's pages and reads its project once, so it listens
 * for this rather than showing the old name until a reload.
 */
export const PROJECT_CHANGED_EVENT = 'backenly:project-changed'

/** Keep what the caches hold in step with a changed project, then say it changed. */
function noteProjectChanged(project: Project): void {
  const kept = projectCache.get(project.id)
  if (kept) projectCache.set(project.id, { data: { ...kept.data, ...project }, time: kept.time })
  for (const [key, entry] of listCache) {
    if (!entry.data.some((p) => p.id === project.id)) continue
    listCache.set(key, { data: entry.data.map((p) => (p.id === project.id ? { ...p, ...project } : p)), time: entry.time })
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<Project>(PROJECT_CHANGED_EVENT, { detail: project }))
  }
}

export async function updateProject(id: string, projectData: UpdateProjectData): Promise<Project> {
  const response = await fetch(`/api/projects/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(projectData),
  })
  const data = await response.json()
  if (!data.success) throw new Error(data.error || 'Failed to update project')
  noteProjectChanged(data.data as Project)
  return data.data
}

/** How the signed-in account can sign in again (lib/auth/recent-sign-in.ts). */
export interface Reauthentication {
  email: string | null
  password: boolean
  provider: 'google' | 'github' | null
}

/**
 * A deletion the server refused, with its code: `REAUTH_REQUIRED` carries how
 * the person can sign in again; `CONFIRMATION_REQUIRED` means the name sent was
 * not the project's.
 */
export class DeleteRefusedError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
    readonly reauth: Reauthentication | null = null,
  ) {
    super(message)
    this.name = 'DeleteRefusedError'
  }
}

/**
 * Delete a project. `confirm` is its name, as the person typed it: the server
 * refuses any other, and refuses a session signed in more than ten minutes ago
 * (DeleteRefusedError with code REAUTH_REQUIRED).
 */
export async function deleteProject(id: string, confirm: string): Promise<void> {
  const response = await fetch(`/api/projects/${id}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok || !data.success) {
    throw new DeleteRefusedError(data.error || 'Failed to delete project', typeof data.code === 'string' ? data.code : null, data.reauth ?? null)
  }

  // Invalidate cache
  listCache.clear()
  projectCache.delete(id)
}

/** Who writes a project's access rules (lib/security/security-mode.ts). */
export type SecurityMode = 'managed' | 'customer'

export interface SecurityModeState {
  mode: SecurityMode
  /** Whether the project's database says the same; null when it cannot say. */
  databaseAgrees: boolean | null
  /**
   * Whether the project's database can take customer-managed security; false
   * until it has taken the release that adds it, null when it cannot be asked.
   */
  available?: boolean | null
}

export async function getSecurityModeSetting(id: string): Promise<SecurityModeState> {
  const response = await fetch(`/api/projects/${id}/security-mode`)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || 'Could not read who manages this project’s security.')
  return data as SecurityModeState
}

/** Whether the project's PostgreSQL functions may be called over HTTP (lib/postgrest/rpc.ts). */
export interface RpcSettingState {
  enabled: boolean
  customerManaged: boolean
  /** On when switched on, and always for a customer-managed project. */
  effective: boolean
}

export async function getRpcSetting(id: string): Promise<RpcSettingState> {
  const response = await fetch(`/api/projects/${id}/rpc`)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || 'Could not read whether database functions can be called.')
  return data as RpcSettingState
}

export async function setRpcSetting(id: string, enabled: boolean): Promise<RpcSettingState> {
  const response = await fetch(`/api/projects/${id}/rpc`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || 'Could not change whether database functions can be called.')
  return data as RpcSettingState
}

/** `confirm` is required to switch back to Backenly-managed security (the server says why). */
export async function setSecurityModeSetting(
  id: string,
  mode: SecurityMode,
  confirm = false,
): Promise<{ mode: SecurityMode; changed: boolean }> {
  const response = await fetch(`/api/projects/${id}/security-mode`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, confirm }),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || 'Could not change who manages this project’s security.')
  return data
}

