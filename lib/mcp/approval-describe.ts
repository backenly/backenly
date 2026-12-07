/**
 * WHAT A CALL WAITING FOR A PERSON WOULD DO, IN WORDS
 * ===================================================
 * One description per parked call, whichever door parked it: the brain's
 * approval gate (lib/ai/brain/agent.ts) and the MCP tool route's typed calls
 * (app/api/mcp/tool/route.ts). The typed door used to describe a call by its
 * tool and arguments ("Connect: revoke_api_key (keyId=ec1b…)"), so a person
 * approving a key revocation could not tell a throwaway key from the one the
 * live frontend uses. The card's title is built from this description
 * (lib/mcp/approval-title.ts).
 */

import { changeLabel } from '@/lib/changes/words'

/**
 * Describe a call the approval gate stopped, for the Review Queue request the
 * caller files from it (BlockedCall). Best-effort row count via the
 * workspace-table-stats kernel (cached COUNT — cheap).
 * Honesty rules baked in:
 *   • A dropped table or column is reversible because its data is not
 *     destroyed: inside a recorded change it moves into the change's vault and
 *     rolling the change back restores it (lib/changes/preserve.ts). Only while
 *     the ledger is on; without it the old answer, irreversible, is the true one.
 *   • Truncation deletes rows, which are data rather than schema, and nothing
 *     keeps them, so it stays irreversible.
 *   • A deleted function, schedule or trigger is reversible while the ledger is
 *     on: the change records it whole and restoring the change puts it back
 *     (lib/changes/resources/functions.ts, webhooks.ts). A trigger that signs
 *     its deliveries is the exception: its secret is not kept, so it does not
 *     come back. These read "Not auto-reversible" while the result said
 *     History can restore them (production QA, 2026-11-16).
 */
export async function describeApproval(
  projectId: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ tool: string; target: string; rowCount: number | null; reversible: boolean; confirmPhrase: string }> {
  const str = (k: string): string | null => {
    const v = args[k]
    return typeof v === 'string' && v.trim() ? v.trim() : null
  }
  const tableName = str('tableName') ?? str('table')
  const columnName = str('columnName') ?? str('column')
  const namedThing =
    str('bucketName') ?? str('fileName') ?? str('path') ?? str('name') ??
    str('provider') ?? str('email') ?? str('keyId') ?? str('id')

  // Live row count for table-shaped destruction — cached COUNT, never blocks long.
  let rowCount: number | null = null
  if (tableName && (tool === 'drop_table' || tool === 'truncate_table' || tool === 'drop_column')) {
    try {
      const { getTableStat } = await import('@/lib/services/workspace-table-stats')
      const stat = await getTableStat(projectId, tableName)
      rowCount = stat.rows
    } catch { rowCount = null }
  }

  const { ledgerEnabled } = await import('@/lib/changes/ledger')
  const kept = ledgerEnabled(projectId)

  switch (tool) {
    case 'drop_table':
      return {
        tool,
        target: `the \`${tableName ?? 'unknown'}\` table`,
        rowCount,
        reversible: kept, // its rows move into the change's vault
        confirmPhrase: `Confirm — drop the ${tableName ?? ''} table`.trim(),
      }
    case 'drop_sql_function': {
      // One of the project's own SQL functions (lib/sql-functions/execute.ts),
      // named with its argument types as the drop finds it. The change records
      // its definition, so restoring it puts the function back.
      const fn = str('signature') ?? `${str('name') ?? 'unknown'}(${Array.isArray(args.argTypes) ? args.argTypes.join(', ') : ''})`
      return {
        tool,
        target: `the database function \`${fn}\``,
        rowCount: null,
        reversible: kept,
        confirmPhrase: `Confirm — drop the function ${str('name') ?? ''}`.trim(),
      }
    }
    case 'truncate_table':
      return {
        tool,
        target: `all rows in \`${tableName ?? 'unknown'}\``,
        rowCount,
        reversible: false,
        confirmPhrase: `Confirm — delete all rows in ${tableName ?? 'the table'}`,
      }
    case 'drop_column':
      return {
        tool,
        target: `column \`${columnName ?? 'unknown'}\` on \`${tableName ?? 'unknown'}\``,
        rowCount,
        reversible: kept, // its values are copied into the change's vault first
        confirmPhrase: `Confirm — drop the ${columnName ?? ''} column`.trim(),
      }
    case 'revert_schema_change': {
      const change = await import('@/lib/db/prisma')
        .then(({ prisma }) => prisma.backendChange.findFirst({
          where: { id: String(args.changeId ?? ''), projectId },
          select: { seq: true, summary: true, title: true },
        }))
        .catch(() => null)
      return {
        tool,
        target: change ? `the state before change #${change.seq} (${changeLabel(change)})` : 'the state before a change',
        rowCount: null,
        // A restore keeps what it removes and is itself recorded: it can be reapplied.
        reversible: true,
        confirmPhrase: `Confirm — restore the state before change #${change?.seq ?? ''}`.trim(),
      }
    }
    case 'delete_bucket':
      return { tool, target: `the \`${namedThing ?? 'unknown'}\` bucket and every file in it`, rowCount: null, reversible: false, confirmPhrase: `Confirm — delete the ${namedThing ?? ''} bucket`.trim() }
    case 'delete_file': {
      // The file by its path and the bucket it is in, read as the executor
      // reads them (resolveStorageFile: `path`, or `fileName` from an older
      // call). The bucket's name came first in the shared lookup, so a call to
      // delete one file in product-photos read "the file `product-photos`"
      // (production audit, 2026-12-05).
      const bucket = str('bucketName')
      const path = str('path') ?? str('fileName')
      return {
        tool,
        target: path ? `the file \`${path}\`${bucket ? ` in bucket \`${bucket}\`` : ''}` : 'no file (the call names none)',
        rowCount: null,
        reversible: false,
        confirmPhrase: 'Confirm — delete the file',
      }
    }
    case 'disable_realtime': {
      if (tableName) {
        return { tool, target: `realtime on \`${tableName}\` (live subscribers disconnect)`, rowCount: null, reversible: true, confirmPhrase: 'Confirm — disable realtime' }
      }
      // Project-wide: the card must name the blast radius, not a bare word.
      let scope = 'realtime on every streaming table (live subscribers disconnect)'
      try {
        const { listTablesWithRealtimeTriggers } = await import('@/lib/services/realtimeTriggers')
        const streaming = await listTablesWithRealtimeTriggers(projectId)
        scope = streaming.length === 0
          ? 'realtime project-wide — no table is currently streaming, so nothing disconnects'
          : `realtime on EVERY streaming table (${streaming.length}: ${streaming.join(', ')}) — their live subscribers disconnect`
      } catch { /* keep the generic scope */ }
      return { tool, target: scope, rowCount: null, reversible: true, confirmPhrase: 'Confirm — disable realtime on every table' }
    }
    case 'trigger_deploy':
      return { tool, target: 'the backend as it is now, as a new published version', rowCount: null, reversible: true, confirmPhrase: 'Confirm — deploy to production' }
    case 'rollback_deploy': {
      const version = Number.isInteger(args.version) ? String(args.version) : str('version')
      return {
        tool,
        target: version ? `the backend as it was when v${version} was published (every change since undone)` : 'the backend as it was at an earlier published version',
        rowCount: null,
        // Each step is a restore, which keeps what it removes and can be reapplied.
        reversible: true,
        confirmPhrase: `Confirm — restore the backend to ${version ? `v${version}` : 'that version'}`,
      }
    }
    case 'revoke_api_key':
    case 'rotate_api_key': {
      // The key by its name and what it is for, so a person can tell the key a
      // live frontend uses from a throwaway one an agent made. The call names
      // it by id alone.
      const key = await describeKey(projectId, str('keyId') ?? str('id'))
      const effect = tool === 'revoke_api_key'
        ? 'every client using it stops working immediately'
        : 'the old key stops working immediately; the new one is shown once, to whoever approves'
      return {
        tool,
        target: `${key}: ${effect}`,
        rowCount: null,
        reversible: false,
        confirmPhrase: tool === 'revoke_api_key' ? 'Confirm — revoke the API key' : 'Confirm — rotate the API key',
      }
    }
    case 'delete_env_var': {
      // By its key, the one argument the tool takes and the executor reads. The
      // shared lookup never read `key`, so a call to delete QA_TMP read "the env
      // var `unknown`" (production audit, 2026-12-05).
      const key = str('key')
      let target = key ? `the env var \`${key}\` (functions reading it will fail)` : 'no env var (the call names none)'
      if (key) {
        try {
          const { prisma } = await import('@/lib/db/prisma')
          const found = await prisma.projectEnvVar.findUnique({ where: { projectId_key: { projectId, key } }, select: { id: true } })
          if (!found) target = `the env var \`${key}\` (no such env var in this project)`
        } catch { /* keep the key */ }
      }
      return { tool, target, rowCount: null, reversible: false, confirmPhrase: key ? `Confirm — delete the ${key} env var` : 'Confirm — delete the env var' }
    }
    case 'delete_trigger': {
      // The card names the trigger the person is approving. A call by id alone
      // read as `unknown`, so the deletion was approved unseen (WH-F15).
      const triggerId = str('triggerId')
      let label = triggerId ? `\`${triggerId}\`` : namedThing ? `\`${namedThing}\`` : null
      // Only a trigger known to keep no signing secret is said to come back.
      let signs = true
      if (triggerId) {
        try {
          const { prisma } = await import('@/lib/db')
          const found = await prisma.appTrigger.findFirst({ where: { id: triggerId, projectId }, select: { name: true, webhookSecret: true } })
          label = found ? `\`${found.name}\`` : `\`${triggerId}\` (no such trigger in this project)`
          signs = found ? Boolean(found.webhookSecret) : true
        } catch { /* keep the id */ }
      }
      return {
        tool,
        target: label ? `the trigger ${label}` : 'no trigger (the call names none)',
        rowCount: null,
        reversible: kept && !signs,
        confirmPhrase: 'Confirm — delete the trigger',
      }
    }
    case 'delete_ai_function':
    case 'delete_cron_job': {
      // The function or job the executor deletes, found as it finds it: by its
      // id first, then its name (lib/branches/live-change-request.ts
      // functionToDelete). The card used to name it by `name` alone, so a call
      // naming one function by id and another by name showed the second and
      // deleted the first. Recorded whole by the change, code and switch
      // included; its restore puts it back. A schedule is a function with a
      // cron trigger, recorded and restored the same way.
      const job = tool === 'delete_cron_job'
      const { functionDeleteTarget, functionToDelete } = await import('@/lib/branches/live-change-request')
      const found = await functionToDelete(projectId, tool, args).catch(() => null)
      const named = str(job ? 'jobId' : 'functionId') ?? str('name')
      // Why it waits, said on the card: it read only "the function `qa-page`"
      // (production audit, 2026-12-05).
      const why = found?.ok ? await whyDeleteWaits(projectId, tool, (found as { id: string }).id) : null
      const target = found?.ok
        ? `${functionDeleteTarget(tool, found as Extract<typeof found, { ok: true }>)}${why ? ` (${why})` : ''}`
        : named
          ? `the ${job ? 'scheduled job' : 'function'} \`${named}\` (${found ? (found as { summary: string }).summary.replace(/\.$/, '') : 'not looked up'})`
          : `no ${job ? 'scheduled job' : 'function'} (the call names none)`
      return {
        tool,
        target,
        rowCount: null,
        reversible: kept,
        confirmPhrase: job ? 'Confirm — delete the scheduled job' : 'Confirm — delete the function',
      }
    }
    case 'remove_integration_key': {
      // The provider the executor removes, resolved as it resolves it
      // (resolveProviderId: "Stripe" removes what "stripe" stored). The shared
      // lookup never read `integrationId`, so the card named no provider.
      const raw = str('integrationId')
      if (!raw) return { tool, target: 'no integration (the call names none)', rowCount: null, reversible: false, confirmPhrase: 'Confirm — disconnect the integration' }
      let provider = raw.toLowerCase()
      let effect = 'functions calling it will fail'
      try {
        const { resolveProviderId } = await import('@/lib/services/ai-functions/integration-registry')
        provider = resolveProviderId(raw) ?? provider
        const { prisma } = await import('@/lib/db/prisma')
        const stored = await prisma.projectIntegrationKey.count({ where: { projectId, integrationId: { startsWith: provider } } })
        if (stored === 0) effect = 'not connected in this project, so nothing would be removed'
      } catch { /* keep the id as sent */ }
      return { tool, target: `the ${provider} integration (${effect})`, rowCount: null, reversible: false, confirmPhrase: 'Confirm — disconnect the integration' }
    }
    case 'delete_webhook': {
      // The card names the endpoint the person is approving. The call carries
      // only an id, and a bare `delete_webhook` did not say which receiver
      // stops getting events.
      const webhookId = str('webhookId')
      let target = webhookId ? `the webhook \`${webhookId}\` and its delivery history` : 'no webhook (the call names none)'
      if (webhookId) {
        try {
          const { prisma } = await import('@/lib/db')
          const found = await prisma.webhook.findFirst({ where: { id: webhookId, projectId }, select: { eventType: true, targetUrl: true } })
          target = found
            ? `the webhook \`${webhookId}\` (${found.eventType} → ${found.targetUrl}) and its delivery history`
            : `the webhook \`${webhookId}\` (no such webhook in this project)`
        } catch { /* keep the id */ }
      }
      return {
        tool,
        target,
        rowCount: null,
        // Its signing secret goes with it: an endpoint created again signs with
        // a new one, which the receiver does not have.
        reversible: false,
        confirmPhrase: 'Confirm — delete the webhook',
      }
    }
    case 'block_end_user': {
      // The user the executor blocks: by email when the call gives one, else by
      // id (executeBlockUser). A call by id alone named nobody, so the user is
      // looked up and named by their email.
      const email = str('email')
      const userId = str('userId')
      let who = email
      if (!who && userId) {
        who = `with id \`${userId}\``
        try {
          const { executeWithUserContext } = await import('@/lib/services/workspace-rls')
          // Service-role read: the users table only shows each user their own row.
          const rows = await executeWithUserContext<{ email: string | null }>(
            projectId, '', true,
            `SELECT email FROM "workspace_${projectId}"."users" WHERE "id"::text = $1 LIMIT 1`,
            [userId],
          )
          who = rows[0]
            ? `${rows[0].email ?? 'with no email'} (id \`${userId}\`)`
            : `with id \`${userId}\` (no such user in this project)`
        } catch { /* keep the id */ }
      }
      return {
        tool,
        target: who ? `the end-user ${who} (they lose access immediately)` : 'no end-user (the call names none)',
        rowCount: null,
        reversible: true,
        confirmPhrase: 'Confirm — block the user',
      }
    }
    case 'delete_end_user': {
      // The account that goes, resolved as the delete resolves it
      // (lib/services/end-user-delete-target.ts), and named by its address: an
      // id alone does not tell the person whose account goes. The card named
      // the call's email while the delete took its userId first, so a call
      // naming two accounts was approved as one and deleted the other.
      let target: string
      try {
        const { resolveEndUserDeleteTarget } = await import('@/lib/services/end-user-delete-target')
        const found = await resolveEndUserDeleteTarget(projectId, { userId: args.userId, email: args.email })
        target = found.ok
          ? `the account of the end-user ${found.email ?? 'with no email'} (id \`${found.id}\`) (their sessions end, and the account cannot be put back)`
          : `no end-user, so approving it deletes nothing: ${found.reason}`
      } catch {
        // Not looked up now: both of the call's words, for the delete resolves them again and refuses two accounts.
        const userId = str('userId')
        const named = [str('email'), userId ? `id ${userId}` : null].filter(Boolean).join(', ')
        target = named
          ? `the account of the end-user the call names (${named}), not looked up now (their sessions end, and the account cannot be put back)`
          : 'no end-user (the call names none)'
      }
      return {
        tool,
        target,
        rowCount: null,
        reversible: false,
        confirmPhrase: 'Confirm — delete the user',
      }
    }
    case 'remove_permission':
      // The table whose rules go. The card said "a row-level security policy",
      // naming no table, though the call removes every rule on it and switches
      // its row security off (removePermissionPolicy, lib/services/workspace-rls.ts).
      return {
        tool,
        target: tableName
          ? `the row-security rules on \`${tableName}\` (row security is then off, so rows are no longer limited per user)`
          : 'no table (the call names none)',
        rowCount: null,
        reversible: true,
        confirmPhrase: 'Confirm — remove the permission',
      }
    case 'disconnect_frontend': {
      // The origin the executor disconnects, normalized as it normalizes it
      // (disconnectFrontend, lib/services/connectFrontend.ts). With no case of
      // its own the card read "Run disconnect_frontend on Connect:
      // disconnect_frontend (url=…)". Connected frontends are in History, so
      // restoring the change connects it again.
      const url = str('url')
      if (!url) return { tool, target: 'no frontend (the call names none)', rowCount: null, reversible: kept, confirmPhrase: 'Confirm — disconnect the frontend' }
      let target = `the frontend \`${url}\` (its browser requests start failing CORS at once)`
      try {
        const { normalizeOrigin } = await import('@/lib/services/connectFrontend')
        let origin: string | null = null
        try { origin = normalizeOrigin(url) } catch { /* not a URL */ }
        if (!origin) {
          target = `the frontend \`${url}\` (not a URL Backenly can read, so nothing would be disconnected)`
        } else {
          const { prisma } = await import('@/lib/db/prisma')
          const app = await prisma.connectedApp.findUnique({ where: { projectId_origin: { projectId, origin } }, select: { isActive: true } })
          target = app?.isActive
            ? `the frontend \`${origin}\` (its browser requests start failing CORS at once)`
            : `the frontend \`${origin}\` (not connected to this backend, so nothing would be disconnected)`
        }
      } catch { /* keep the URL as sent */ }
      return { tool, target, rowCount: null, reversible: kept, confirmPhrase: 'Confirm — disconnect the frontend' }
    }
    case 'disable_oauth_provider':
      return { tool, target: `${namedThing ?? 'an OAuth'} sign-in (end-users on this provider cannot log in)`, rowCount: null, reversible: true, confirmPhrase: 'Confirm — disable the provider' }
    case 'remove_auth_smtp': {
      // The card says where auth email goes once the settings are gone: through
      // the deployment's SMTP when its environment has one, and otherwise
      // nowhere (resolveProjectSmtp, lib/email/project-smtp.ts).
      const { readEnvSmtpCredentials } = await import('@/lib/email/smtp-transport')
      const after = readEnvSmtpCredentials()
        ? "go out through the deployment's SMTP instead"
        : 'stop: this deployment has no SMTP to fall back to'
      return {
        tool,
        target: `this project's SMTP settings (verification, password-reset and magic-link emails then ${after})`,
        rowCount: null,
        // The stored password is deleted with them, so putting them back means
        // entering it again.
        reversible: false,
        confirmPhrase: 'Confirm — remove the SMTP settings',
      }
    }
    // An agent's change to a protected production's access rules or function
    // code (lib/branches/protection.ts). The request's card is built from the
    // exact call when it is parked (lib/branches/live-change-request.ts); this
    // names it for the brain's own account of what it stopped.
    case 'set_rls':
    case 'add_rls':
      return { tool, target: `row security on \`${tableName ?? 'unknown'}\` in production`, rowCount: null, reversible: kept, confirmPhrase: 'Confirm — set the row security' }
    case 'deploy_function_code':
      return { tool, target: `new code for the function \`${namedThing ?? 'unknown'}\` in production`, rowCount: null, reversible: kept, confirmPhrase: 'Confirm — deploy the function' }
    case 'generate_function':
      return { tool, target: `a new function \`${namedThing ?? 'unknown'}\` in production, its code written by Backenly's model`, rowCount: null, reversible: kept, confirmPhrase: 'Confirm — create the function' }
    case 'create_cron_job':
      return { tool, target: `a job scheduled ${str('schedule') ?? 'on a schedule'} in production, its code written by Backenly's model`, rowCount: null, reversible: kept, confirmPhrase: 'Confirm — schedule the job' }
    case 'merge_branch':
    case 'discard_branch': {
      // The approval card is the only thing the human reads before a branch
      // reaches (or loses) production — a bare `merge_branch` target made them
      // approve blind. Resolve the branch name and statement count; if the
      // lookup fails the generic shape below still names the id.
      const branchId = str('branchId') ?? str('branch')
      let branchName: string | null = null
      let statementCount: number | null = null
      let stagedCount = 0
      if (branchId) {
        try {
          const { diffBranch } = await import('@/lib/branches/engine')
          const diff = await diffBranch(projectId, branchId)
          if (diff.ok) {
            branchName = diff.branch
            statementCount = diff.migrations.length
            stagedCount = (diff as { staged?: unknown[] }).staged?.length ?? 0
          }
        } catch { /* keep the id-based target */ }
      }
      const label = branchName ? `\`${branchName}\`` : `\`${branchId ?? 'unknown'}\``
      if (tool === 'merge_branch') {
        const staged = stagedCount ? ` and ${stagedCount} staged row-security or function step${stagedCount === 1 ? '' : 's'}` : ''
        const count = statementCount === null ? '' : ` (${statementCount} statement${statementCount === 1 ? '' : 's'}${staged} reach production)`
        return { tool, target: `merge of preview branch ${label} into production${count}`, rowCount: null, reversible: false, confirmPhrase: `Confirm — merge ${branchName ?? branchId ?? 'the branch'} into production`.trim() }
      }
      return { tool, target: `the preview branch ${label} and every unmerged change on it`, rowCount: null, reversible: false, confirmPhrase: `Confirm — discard ${branchName ?? branchId ?? 'the branch'}`.trim() }
    }
    default:
      return { tool, target: `\`${tool}\``, rowCount: null, reversible: false, confirmPhrase: `Confirm — run ${tool}` }
  }
}

/**
 * Why deleting this function or schedule waits for a person, in words for its
 * card (lib/mcp/domains.ts approvalNeededFor). A schedule always waits: its
 * runs stop. A function waits on a protected production, or when it ran in the
 * last IDLE_DAYS days (lib/services/ai-functions/delete-rule.ts). Null when
 * neither can be read: the card says nothing rather than guess.
 */
async function whyDeleteWaits(projectId: string, tool: 'delete_ai_function' | 'delete_cron_job', id: string): Promise<string | null> {
  if (tool === 'delete_cron_job') return 'its scheduled runs stop'
  try {
    const { isProductionProtected } = await import('@/lib/branches/protection')
    if (await isProductionProtected(projectId)) return 'production is protected, so deleting a function it runs waits for a person'
    const { prisma } = await import('@/lib/db/prisma')
    const { IDLE_DAYS } = await import('@/lib/services/ai-functions/delete-rule')
    const fn = await prisma.aiFunction.findFirst({ where: { id, projectId }, select: { status: true, lastRun: true } })
    if (fn?.status === 'active' && fn.lastRun && Date.now() - fn.lastRun.getTime() < IDLE_DAYS * 86_400_000) {
      return `it ran ${ago(fn.lastRun)}, so something may still call it: a function that ran in the last ${IDLE_DAYS} days waits for a person`
    }
  } catch { /* say nothing rather than guess */ }
  return null
}

/**
 * "the API key “Storefront” (proj_live_3fa2…, a browser key, last used 2 hours
 * ago)": an API key of this project as a person knows it. A key that is not
 * the project's is said to be so, and its id kept.
 */
async function describeKey(projectId: string, keyId: string | null): Promise<string> {
  if (!keyId) return 'an API key (the call names none)'
  try {
    const { prisma } = await import('@/lib/db/prisma')
    const key = await prisma.apiKey.findFirst({
      where: { id: keyId, projectId },
      select: { name: true, keyPrefix: true, keyType: true, serviceRole: true, scope: true, lastUsed: true },
    })
    if (!key) return `the API key \`${keyId}\` (no such key in this project)`
    const kind =
      key.scope === 'mcp' ? 'an agent key'
      : key.serviceRole ? 'a server key'
      : key.keyType === 'public' ? 'a browser key'
      : 'a key'
    const used = key.lastUsed ? `last used ${ago(key.lastUsed)}` : 'never used'
    const prefix = key.keyPrefix ? `${key.keyPrefix}…, ` : ''
    return `the API key “${key.name}” (${prefix}${kind}, ${used})`
  } catch {
    return `the API key \`${keyId}\``
  }
}

/** "4 minutes ago", "2 hours ago", "3 days ago". */
function ago(when: Date, now: Date = new Date()): string {
  const s = Math.max(0, Math.round((now.getTime() - when.getTime()) / 1000))
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'} ago`
  if (s < 60) return 'just now'
  if (s < 3600) return unit(Math.floor(s / 60), 'minute')
  if (s < 86_400) return unit(Math.floor(s / 3600), 'hour')
  return unit(Math.floor(s / 86_400), 'day')
}
