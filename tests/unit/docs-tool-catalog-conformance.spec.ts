/**
 * The public docs must describe the tools that actually exist.
 *
 * ── Why this is a test and not a copy edit ───────────────────────────────────
 *
 * `public/llms.txt` is the file agents fetch to learn Backenly's vocabulary — via
 * `fetch_docs`, and directly, because the install snippet points at it. It had
 * drifted badly enough to send a real session down the wrong path (defect #19):
 *
 *   - It documented `create_table`, `add_column`, `create_index`, `add_rls`,
 *     `create_trigger`, `list_tables`, `get_backend_metadata`, `get_metrics` and
 *     `db_query` as the advertised surface. The 26→1 consolidation had removed
 *     all of them from the manifest.
 *   - It never mentioned `apply_migration`, `read_backend_state`, `branch`,
 *     `create_api_key`, `set_env_var` or `adopt_external_schema` — six of the
 *     twenty tools a host actually receives, including the only write door for
 *     schema changes.
 *   - It named `add_rls` as the way to set a policy. That is still dispatchable,
 *     but it is not advertised, so an agent reading the docs looked for a tool it
 *     could not see and concluded RLS was unreachable.
 *
 * A copy edit fixes today's drift and nothing else. This asserts the invariant,
 * so the next change to the catalog fails here instead of in a customer's
 * session six weeks later.
 */

import fs from 'fs'
import path from 'path'
import { buildCatalog, buildDispatchable, STATE_SECTIONS } from '@/lib/mcp/catalog'
import { DOCS_MAX_CHARS } from '@/lib/mcp/docs-limit'
import { DOMAIN_TOOLS } from '@/lib/mcp/domains'

// A domain tool's actions (`set_public`, `list_users`, …) are vocabulary the
// docs must be free to name. Read from the domain table, so an action that is
// renamed or removed makes a stale mention fail instead of passing silently.
const DOMAIN_ACTIONS = new Set(DOMAIN_TOOLS.flatMap((d) => Object.keys(d.actions)))
import { BRAIN_TOOLS } from '@/lib/ai/brain/tools'
import { UPLOAD_KINDS } from '@/lib/storage/upload-access'

// The docs are an index (llms.txt) and one file per topic (public/docs/agents,
// see lib/mcp/agent-docs.ts), plus the agent skill. Claims about the advertised
// surface are made in the index; every name anywhere in them must be real.
const PUBLIC = path.join(process.cwd(), 'public')
const LLMS_TXT = fs.readFileSync(path.join(PUBLIC, 'llms.txt'), 'utf8')
const DOC_FILES: Array<[string, string]> = [
  ['llms.txt', LLMS_TXT],
  ['skill.md', fs.readFileSync(path.join(PUBLIC, 'skill.md'), 'utf8')],
  ...fs.readdirSync(path.join(PUBLIC, 'docs', 'agents')).map(
    (f) => [`docs/agents/${f}`, fs.readFileSync(path.join(PUBLIC, 'docs', 'agents', f), 'utf8')] as [string, string],
  ),
]
const ALL_DOCS = DOC_FILES.map(([, text]) => text).join('\n\n')

/** Tool names the docs mention inside backticks. */
function mentionedTools(text = ALL_DOCS): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(/`([a-z][a-z0-9_]{2,})`/g)) out.add(m[1])
  return out
}

describe('the agent docs describe the real MCP surface', () => {
  const advertised = buildCatalog().map((t) => t.name)
  const dispatchable = new Set(buildDispatchable().map((t) => t.name))
  /**
   * Every tool name that really exists.
   *
   * The union of three sets, because no single one is complete:
   *   - BRAIN_TOOLS         — the brain's own vocabulary, including the destructive
   *                           tools `buildDispatchable` filters out.
   *   - buildDispatchable() — plus the SYNTHETIC MCP tools that have no brain
   *                           entry at all (backend_chat, apply_migration,
   *                           db_insert/update/delete, check_approval, fetch_docs).
   * Using either alone would flag half the real surface as invented.
   */
  const realTools = new Set<string>([
    ...BRAIN_TOOLS.map((t) => t.function?.name).filter((n): n is string => !!n),
    ...dispatchable,
  ])

  it('names every advertised tool in the index', () => {
    const mentioned = mentionedTools(LLMS_TXT)
    const missing = advertised.filter((name) => !mentioned.has(name))
    expect(missing).toEqual([])
  })

  it('states the advertised tool count correctly', () => {
    // The count is load-bearing copy: it is the justification for the allowlist.
    // A stale number undermines the paragraph it appears in.
    expect(LLMS_TXT).toMatch(new RegExp(`\\*\\*${advertised.length}\\*\\* tools are advertised`))
  })

  it('does not present a non-existent tool as callable', () => {
    // Every backticked snake_case token that LOOKS like a tool must correspond to
    // a real brain tool. Anything else is a tool the docs invented — which is the
    // failure that sent a session hunting for `add_rls` in a manifest that no
    // longer advertised it, and for `get_backend_metadata`, which the brain's own
    // response also referenced.
    //
    // `buildDispatchable` is not the right denominator on its own: it filters out
    // every destructive tool, and the docs legitimately NAME those to explain the
    // approval path. The real question is "does this tool exist in the brain?".
    const KNOWN_NON_TOOLS = new Set([
      // Identifiers that share the snake_case shape but are not tools: column
      // names, policy templates, function triggers, CLI binaries, SQL.
      'api_key', 'x_api_key', 'user_id', 'author_id', 'owner_id', 'created_by',
      'requester_id', 'addressee_id', 'user_a', 'user_b', 'sender_id',
      'recipient_id', 'organization_id', 'conversation_id', 'deleted_at',
      'created_at', 'updated_at', 'password_hash', 'jwt_secret', 'service_role',
      'not_null', 'group_by', 'on_delete', 'row_level_security',
      'owner_read_write', 'owned_via_parent', 'public_read', 'org_members',
      'admin_only', 'all_access', 'party_rows', 'own_rows', 'related_rows',
      'http_headers', 'search_path', 'gen_random_uuid', 'backenly_jwt_claim',
      'anon_key', 'project_id', 'pg_dump', 'pg_policies',
      'on_signup', 'on_insert', 'on_update', 'on_delete_row', 'on_webhook',
      'backenly_types', 'service_key', 'x_backenly_key', 'redirect_to',
      // Key prefixes: what a preview branch's keys start with.
      'proj_preview_', 'svc_preview_',
      // An end user's token claims, as SQL reads them (lib/auth/end-user-sessions.ts).
      'session_id', 'auth_time', 'user_role',
      // Supabase's field names the admin users API accepts beside its own.
      'user_metadata', 'email_confirm',
      // Prefixes of Backenly's own functions, which /rpc refuses (lib/postgrest/rpc.ts).
      'backenly_', 'bkn_', 'pgrst_',
      // A customer-managed project's file records and their columns (lib/storage/object-metadata.ts).
      'storage_objects', 'bucket_id', 'bucket_name', 'mime_type', 'checksum_sha256', 'uploaded_by',
    ])
    // The RLS template names come from the add_rls enum itself, so documenting
    // a new template never needs this list edited, and a template that is
    // removed from the enum becomes a failure here instead of a stale doc.
    const addRls = BRAIN_TOOLS.find((t) => t.function?.name === 'add_rls')
    const rlsTemplates = new Set<string>(
      ((addRls?.function?.parameters as any)?.properties?.policy?.enum ?? []) as string[],
    )
    // Bucket access policy names, likewise from the set_bucket_policy enum.
    const setBucketPolicy = BRAIN_TOOLS.find((t) => t.function?.name === 'set_bucket_policy')
    const accessPolicies = new Set<string>(
      ((setBucketPolicy?.function?.parameters as any)?.properties?.policy?.enum ?? []) as string[],
    )
    // Who may upload into a bucket, from the rule's own module: signed_in,
    // server_only and policies are words the docs name. The other rule,
    // listed:<table>.<column>, names a table of the project, so the tool's
    // argument is no longer an enum and there is no one word of it to look for.
    const uploadRules = new Set<string>(UPLOAD_KINDS.filter((kind) => kind !== 'listed'))
    expect([...uploadRules].sort()).toEqual(['policies', 'server_only', 'signed_in'])
    // The tool still says all four, where an agent reads what the argument takes.
    const setBucketUploads = BRAIN_TOOLS.find((t) => t.function?.name === 'set_bucket_uploads')
    const uploadsArg = (setBucketUploads?.function?.parameters as any)?.properties?.uploads
    expect(uploadsArg?.enum).toBeUndefined()
    for (const rule of ['signed_in', 'listed:<table>.<column>', 'server_only', 'policies']) expect(uploadsArg?.description).toContain(rule)
    const suspicious = [...mentionedTools()].filter(
      (name) =>
        name.includes('_') &&
        !realTools.has(name) &&
        !KNOWN_NON_TOOLS.has(name) &&
        !rlsTemplates.has(name) &&
        !accessPolicies.has(name) &&
        !uploadRules.has(name) &&
        !DOMAIN_ACTIONS.has(name),
    )
    expect(suspicious).toEqual([])
  })

  it('every tool the docs name is dispatchable OR explained as retired/destructive', () => {
    const named = [...mentionedTools()].filter((n) => realTools.has(n))
    // A tool that is real but neither advertised nor explained is the worst case:
    // an agent reads it, cannot see it in tools/list, and has no way to know it is
    // still callable.
    const unexplained = named.filter(
      (name) =>
        !dispatchable.has(name) &&
        !DOMAIN_ACTIONS.has(name) &&
        !new RegExp(`Older tool names[\\s\\S]{0,1200}\`${name}\``).test(LLMS_TXT) &&
        !new RegExp(`\`${name}\`[\\s\\S]{0,400}backend_chat`).test(ALL_DOCS),
    )
    expect(unexplained).toEqual([])
  })

  it('does not claim add_rls is advertised, since it is not', () => {
    // It IS dispatchable, and it is the tool an agent needs for a custom policy —
    // so the doc must route to it through backend_chat rather than imply the host
    // will offer it directly.
    expect(dispatchable.has('add_rls')).toBe(true)
    expect(advertised).not.toContain('add_rls')
    expect(ALL_DOCS).toMatch(/add_rls[\s\S]{0,200}backend_chat|backend_chat[\s\S]{0,200}add_rls/)
  })

  it('documents the party/participants template, which owner-only RLS cannot express', () => {
    expect(ALL_DOCS).toMatch(/participants/)
    expect(ALL_DOCS).toMatch(/custom/)
  })

  it('explains that REST endpoints need no generation step', () => {
    // An agent that believes a table needs generate_api to be reachable ships a
    // schema it thinks is unusable, or burns a call per table proving otherwise.
    expect(ALL_DOCS).toMatch(/REST endpoints are automatic/i)
  })

  it('distinguishes a failed approval from a partial one', () => {
    expect(ALL_DOCS).toMatch(/partial/)
  })

  it.each(DOC_FILES.map(([file, text]) => [file, text.length] as const))(
    '%s fits in one fetch_docs response, so it is never served truncated',
    (_file, length) => {
      expect(length).toBeLessThanOrEqual(DOCS_MAX_CHARS)
    },
  )

  it('names every read_backend_state section it can dispatch, in the index', () => {
    const missing = Object.keys(STATE_SECTIONS).filter((s) => !LLMS_TXT.includes(`\`${s}\``))
    expect(missing).toEqual([])
  })

  it('never teaches the project key as a Bearer token, which the runtime rejects', () => {
    expect(ALL_DOCS).not.toMatch(/Authorization: Bearer <(?:apiKey|project key|scoped-key|key)>/)
    expect(LLMS_TXT).toMatch(/x-api-key: <project key>/)
  })
})
