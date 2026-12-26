/**
 * Webhook System Library
 *
 * Delivers outbound webhooks with HMAC signing, persistent retry, and
 * dead-letter handling.  PRO plan feature.
 *
 * Retry schedule (5 attempts total):
 *   Attempt 1 — immediate (inline with the originating request)
 *   Attempt 2 — 5 s   (scheduled via retryFailedWebhooks cron)
 *   Attempt 3 — 30 s
 *   Attempt 4 — 5 min
 *   Attempt 5 — 30 min
 *   After attempt 5 — status=DEAD_LETTER, event emitted, notification created
 *
 * Key design decisions:
 *   - deliverWebhook()       → one attempt only, never sleeps, never blocks
 *   - retryFailedWebhooks()  → called from cron, handles scheduled retries
 *   - deliverSingleAttempt() → shared single-attempt helper used by both paths
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import crypto from 'crypto'
import { emit } from '@/lib/events/bus'
import { safeFetch, assertAllowedUrl, BlockedOutboundError } from '@/lib/security/outbound-guard'
import { BODIES_ON_THE_ROW, REGIONAL_BODY_RETENTION_DAYS, regionalBodiesFor, type RegionalBodies } from '@/lib/data-plane/regional-bodies'
import { WEBHOOK_EVENT_TYPES, isRowEventType, isWebhookEventType, type WebhookEventType } from './events'
import { claimFailureNotice, endFailureNotice } from './outage'

// ─── Retry schedule ───────────────────────────────────────────────────────────

/** ms to wait before attempt N (0-based index). Attempt 0 = immediate. */
const RETRY_DELAYS_MS = [0, 5_000, 30_000, 300_000, 1_800_000] as const
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length

/** How long a retry run holds a delivery it is sending; well past the send timeout. */
const RETRY_CLAIM_MS = 5 * 60 * 1000

// ─── Types ────────────────────────────────────────────────────────────────────

export type { WebhookEventType }
export { WEBHOOK_EVENT_TYPES, isWebhookEventType }

export interface WebhookPayload {
  event: WebhookEventType
  timestamp: string
  projectId: string
  data: Record<string, any>
}

export interface WebhookDeliveryResult {
  success: boolean
  statusCode?: number
  error?: string
  responseBody?: string
  /**
   * The egress guard refused the destination.
   *
   * Distinct from an ordinary failure because retrying cannot change the
   * answer: the URL resolves somewhere this deployment will not send traffic,
   * and it will still resolve there in thirty minutes. Retrying it four more
   * times would only bury the real message under identical ones.
   */
  blocked?: boolean
}

// ─── HMAC Signing ─────────────────────────────────────────────────────────────

/** Generate sha256=<hex> HMAC signature. */
export function generateWebhookSignature(payload: string, secret: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(payload).digest('hex')
}

/**
 * How old a timestamped delivery may be before a receiver should refuse it.
 * The same window the signature's own verifier applies.
 */
export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300

/**
 * The timestamped signature: HMAC-SHA256 over `<timestamp>.<delivery id>.<raw body>`,
 * sent as X-Webhook-Signature-V2 beside X-Webhook-Timestamp.
 *
 * Because the time and the delivery's id are signed with the body, a receiver
 * can refuse a stale delivery and drop a repeated id. X-Webhook-Signature,
 * over the body alone, is still sent for receivers that check it.
 */
export function generateTimestampedSignature(timestamp: number, deliveryId: string, payload: string, secret: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${deliveryId}.${payload}`).digest('hex')
}

/**
 * Verify a timestamped delivery: the signature over exactly these bytes, this
 * delivery id and this timestamp, and a timestamp within the tolerance of now.
 */
export function verifyTimestampedSignature(input: {
  payload: string
  deliveryId: string
  timestamp: string | number
  signature: string
  secret: string
  toleranceSeconds?: number
  now?: number
}): boolean {
  const ts = typeof input.timestamp === 'number' ? input.timestamp : Number.parseInt(String(input.timestamp), 10)
  if (!Number.isFinite(ts)) return false
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000)
  if (Math.abs(nowSeconds - ts) > (input.toleranceSeconds ?? WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS)) return false
  const provided = input.signature.startsWith('sha256=') ? input.signature.slice(7) : input.signature
  const expected = generateTimestampedSignature(ts, input.deliveryId, input.payload, input.secret).slice(7)
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))
  } catch {
    return false
  }
}

/** Constant-time signature comparison. */
export function verifyWebhookSignature(
  payload: string,
  signature: string,
  secret: string
): boolean {
  const provided = signature.startsWith('sha256=') ? signature.slice(7) : signature
  const expected = generateWebhookSignature(payload, secret).slice(7)
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))
  } catch {
    return false
  }
}

// ─── Single Attempt ───────────────────────────────────────────────────────────

/**
 * Perform ONE HTTP delivery attempt.
 * Does not retry, does not sleep, and writes the WebhookLog only on success.
 * Returns the raw result so the caller can decide what to do next.
 *
 * Timeout: 10 s per attempt (enough for a slow endpoint, but won't block long).
 *
 * `bodies` says where the receiver's answer is kept: on the row for a home
 * project, in the project's region otherwise (lib/data-plane/regional-bodies.ts).
 */
export async function deliverSingleAttempt(
  webhookId: string,
  targetUrl: string,
  secret: string,
  payload: WebhookPayload,
  logId: string,
  attemptNumber: number = 1,
  bodies: RegionalBodies = BODIES_ON_THE_ROW
): Promise<WebhookDeliveryResult> {
  const payloadString = JSON.stringify(payload)
  const signature = generateWebhookSignature(payloadString, secret)
  // Each attempt is signed at the time it is sent: a retry is a new attempt.
  const timestamp = Math.floor(Date.now() / 1000)
  const timedSignature = generateTimestampedSignature(timestamp, logId, payloadString, secret)

  try {
    // safeFetch, NOT fetch. This function used to call `fetch(targetUrl)` on a
    // URL the caller supplies, from the unsandboxed web process, and store up
    // to 1 KB of the reply. That is a server-side request forgery primitive
    // with a persistence layer attached: the reachable set included the
    // PostgREST data plane on loopback:3002, the runtime on :3001, the whole
    // VPC, and 169.254.169.254.
    //
    // The guard the function runtime already used covers all of it — scheme,
    // literal address, connect-time DNS (so a rebind cannot win the race),
    // every redirect hop re-validated, and a response size cap. Webhooks get
    // their own private-egress opt-in because "my webhook may reach the
    // container next to me" is the operator's decision to make, and is not the
    // same decision as "generated function code may reach my LAN".
    const response = await safeFetch(targetUrl, {
      method: 'POST',
      egressScope: 'webhook',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': signature,
        'X-Webhook-Timestamp': String(timestamp),
        'X-Webhook-Signature-V2': timedSignature,
        'X-Webhook-Event': payload.event,
        'X-Webhook-Attempt': String(attemptNumber),
        'X-Webhook-ID': webhookId,
        'X-Webhook-Delivery': logId,
        'User-Agent': 'Backenly-Webhook/1.0',
      },
      body: payloadString,
      timeoutMs: 10_000,
      // A receiver's body is diagnostic only. Anything past this is not going
      // to help an operator read an error message.
      maxBytes: 64 * 1024,
    })

    const responseBody = await response.text().catch(() => null)

    if (response.ok) {
      const answer = responseBody?.slice(0, 1000) ?? null
      await recordAttempt(
        logId,
        { status: 'SUCCESS', statusCode: response.status, attemptCount: attemptNumber, deliveredAt: new Date() },
        answer,
        bodies,
      )
      // The endpoint answers again: its outage, if one is open, is over (./outage.ts).
      await endFailureNotice(webhookId).catch((err: any) =>
        console.warn('[Webhooks] could not end the endpoint\'s failure notice', { webhookId, error: err?.message }),
      )
      return {
        success: true,
        statusCode: response.status,
        responseBody: responseBody?.slice(0, 1000) ?? undefined,
      }
    }

    return {
      success: false,
      statusCode: response.status,
      error: `HTTP ${response.status}`,
      responseBody: responseBody?.slice(0, 1000) ?? undefined,
    }
  } catch (err: any) {
    // A refused destination is a permanent configuration fault, not a transient
    // one. Reported distinctly so the operator reads "this URL is not allowed"
    // instead of watching five identical timeouts and guessing.
    if (err instanceof BlockedOutboundError) {
      return { success: false, error: `Destination refused: ${err.message}`, blocked: true }
    }
    return { success: false, error: err?.message ?? String(err) }
  }
}

// ─── Primary Delivery ─────────────────────────────────────────────────────────

/**
 * Attempt immediate delivery of a webhook (attempt #1).
 * If it fails, schedules the next retry without blocking the caller.
 *
 * This is the function called inline from row-mutation handlers.
 * It performs exactly ONE HTTP request and returns immediately on failure.
 */
export async function deliverWebhook(
  webhookId: string,
  targetUrl: string,
  secret: string,
  payload: WebhookPayload,
  logId: string,
  bodies: RegionalBodies = BODIES_ON_THE_ROW
): Promise<WebhookDeliveryResult> {
  const result = await deliverSingleAttempt(webhookId, targetUrl, secret, payload, logId, 1, bodies)

  if (result.success) return result

  // Schedule retry #2 (5 s from now) — subsequent retries handled by cron
  await _scheduleRetry(logId, result, 1, bodies)

  return result
}

// ─── Retry Scheduling ─────────────────────────────────────────────────────────

/**
 * Record the failure of attempt `attemptNumber` and either:
 *   - Schedule the next retry (if attemptNumber < MAX_ATTEMPTS)
 *   - Move to DEAD_LETTER and emit an event (if exhausted)
 */
async function _scheduleRetry(
  logId: string,
  lastResult: WebhookDeliveryResult,
  attemptNumber: number,
  bodies: RegionalBodies = BODIES_ON_THE_ROW
): Promise<void> {
  const nextAttempt = attemptNumber + 1
  // What the receiver answered stays with the body: on the row at home, in the
  // project's region otherwise.
  const answer = lastResult.responseBody?.slice(0, 1000) ?? null

  // A refused destination is terminal on the first attempt. FAILED rather than
  // DEAD_LETTER: dead-letter means "we tried and they never answered", and
  // raising that alarm for a URL we declined to dial would be describing the
  // wrong problem to whoever reads the notification.
  if (lastResult.blocked) {
    await prisma.webhookLog.update({
      where: { id: logId },
      data: {
        status: 'FAILED',
        attemptCount: attemptNumber,
        error: lastResult.error ?? 'Destination refused by the egress guard',
        statusCode: null,
        nextRetryAt: null,
      },
    })
    return
  }

  if (nextAttempt > MAX_ATTEMPTS) {
    // All retries exhausted → dead letter
    await recordAttempt(
      logId,
      {
        status: 'DEAD_LETTER',
        attemptCount: attemptNumber,
        error: lastResult.error ?? null,
        statusCode: lastResult.statusCode ?? null,
        nextRetryAt: null,
      },
      answer,
      bodies,
    )

    // Notify via event bus → creates a PlatformNotification for the project owner
    const log = await prisma.webhookLog.findUnique({
      where: { id: logId },
      include: { webhook: { select: { projectId: true, targetUrl: true } } },
    })

    if (log?.webhook) {
      // One notice, one email and one scan per outage, not per event: only the
      // delivery that starts the outage says so (./outage.ts). Should the claim
      // itself fail, the owner is told rather than not at all.
      const firstOfOutage = await claimFailureNotice(log.webhookId).catch((err: any) => {
        console.warn('[Webhooks] could not record the endpoint\'s failure notice', { webhookId: log.webhookId, error: err?.message })
        return true
      })
      emit('webhook.dead_letter', log.webhook.projectId, {
        webhookId: log.webhookId,
        logId,
        targetUrl: log.webhook.targetUrl,
        attempts: attemptNumber,
        error: lastResult.error,
        firstOfOutage,
      })
    }
  } else {
    const delayMs = RETRY_DELAYS_MS[nextAttempt - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]
    const nextRetryAt = new Date(Date.now() + delayMs)

    await recordAttempt(
      logId,
      {
        status: 'RETRYING',
        attemptCount: attemptNumber,
        error: lastResult.error ?? null,
        statusCode: lastResult.statusCode ?? null,
        nextRetryAt,
      },
      answer,
      bodies,
    )
  }
}

// ─── Cron: Retry Scheduled Webhooks ──────────────────────────────────────────

/**
 * Process all webhook logs in RETRYING state whose nextRetryAt has passed.
 * Called every minute by the system cron scheduler.
 *
 * Returns the number of logs processed (attempted, regardless of outcome).
 */
export async function retryFailedWebhooks(): Promise<number> {
  const now = new Date()

  // A PENDING row older than this had its first attempt interrupted (crash
  // or restart between creating the log and the fetch resolving). Its outbox
  // row is already gone, so nothing else will ever touch it: without this
  // sweep it sat PENDING forever — never retried, never dead-lettered.
  const STUCK_PENDING_MS = 10 * 60 * 1000

  const pending = await prisma.webhookLog.findMany({
    where: {
      OR: [
        { status: 'RETRYING', nextRetryAt: { lte: now } },
        { status: 'PENDING', createdAt: { lte: new Date(now.getTime() - STUCK_PENDING_MS) } },
      ],
      attemptCount: { lt: MAX_ATTEMPTS },
      // Pausing cancels these; this keeps one created by a drain that was
      // already in flight from being delivered before that cancellation lands.
      webhook: { project: { pausedAt: null } },
    },
    include: {
      webhook: {
        select: { id: true, projectId: true, targetUrl: true, secret: true, active: true },
      },
    },
  })

  if (pending.length === 0) return 0

  // One lookup of where each project's bodies are kept, for the whole pass.
  const bodiesByProject = new Map<string, Promise<RegionalBodies>>()
  const bodiesOf = (projectId: string): Promise<RegionalBodies> => {
    let bodies = bodiesByProject.get(projectId)
    if (!bodies) {
      bodies = regionalBodiesFor(projectId)
      bodiesByProject.set(projectId, bodies)
    }
    return bodies
  }

  await Promise.allSettled(
    pending.map(async (log) => {
      // Skip disabled webhooks (owner may have paused it)
      if (!log.webhook.active) {
        await prisma.webhookLog.update({
          where: { id: log.id },
          data: { status: 'FAILED', error: 'Webhook disabled — skipping retry' },
        })
        return
      }

      const bodies = await bodiesOf(log.webhook.projectId)
      let payload = log.payload as unknown as WebhookPayload | null
      if (payload === null) {
        // A regional project's event is kept in its region. When the region
        // cannot be read this tick, the delivery stays due and is tried again
        // on the next one: there is no other copy to send instead.
        let held: Awaited<ReturnType<RegionalBodies['get']>>
        try {
          held = await bodies.get('webhook', log.id)
        } catch (err: any) {
          console.warn(`[Webhooks] retry of ${log.id} waits: its region could not be read (${err?.message})`)
          return
        }
        if (!held) {
          await prisma.webhookLog.update({
            where: { id: log.id },
            data: {
              status: 'FAILED',
              error: `The event is no longer kept in the project's region (${REGIONAL_BODY_RETENTION_DAYS} days), so it cannot be retried`,
              nextRetryAt: null,
            },
          })
          return
        }
        payload = held.payload as WebhookPayload
      }

      const nextAttempt = log.attemptCount + 1

      // Take the delivery before sending it: a run beside this one may have
      // picked the same row, and its late failure must not overwrite a success.
      // Should this process die mid-send, the row is due again when the claim ends.
      const claim = await prisma.webhookLog.updateMany({
        where: { id: log.id, status: log.status, attemptCount: log.attemptCount, nextRetryAt: log.nextRetryAt },
        data: { status: 'RETRYING', nextRetryAt: new Date(Date.now() + RETRY_CLAIM_MS) },
      })
      if (claim.count === 0) return

      const result = await deliverSingleAttempt(
        log.webhookId,
        log.webhook.targetUrl,
        log.webhook.secret,
        payload,
        log.id,
        nextAttempt,
        bodies
      )

      if (!result.success) {
        await _scheduleRetry(log.id, result, nextAttempt, bodies)
      }
    })
  )

  console.log(`[Webhooks] Processed ${pending.length} scheduled webhook retry(ies)`)
  return pending.length
}

// ─── Webhook Triggering ───────────────────────────────────────────────────────

/**
 * Trigger outbound webhooks for a project event.
 * Delivery is fire-and-forget — failures are logged and retried by cron.
 *
 * `eventKey` names the event for good, when it has a durable identity (a
 * captured row change: lib/webhooks/capture.ts). Each endpoint's delivery of it
 * then has one id, derived from the event and the endpoint, so an event handed
 * over again (a drain interrupted before it removed its rows) finds the log it
 * already has and is not logged or sent a second time: the retry ladder sends
 * it, under that id, which is the X-Webhook-Delivery receivers de-duplicate on.
 */
export async function triggerWebhooks(
  projectId: string,
  eventType: WebhookEventType,
  data: Record<string, any>,
  options: { eventKey?: string } = {},
): Promise<void> {
  // A row event goes to the endpoints that listen to its table: those that
  // name it, and those that name none (every table). A sign-up is no table's.
  const table = isRowEventType(eventType) && typeof data?.table === 'string' ? data.table : null
  const webhooks = await prisma.webhook.findMany({
    where: {
      projectId,
      eventType,
      active: true,
      ...(table ? { OR: [{ tables: { isEmpty: true } }, { tables: { has: table } }] } : {}),
    },
  })

  if (webhooks.length === 0) return

  const payload: WebhookPayload = {
    event: eventType,
    timestamp: new Date().toISOString(),
    projectId,
    data,
  }
  const bodies = await regionalBodiesFor(projectId)

  await Promise.all(
    webhooks.map(async (webhook) => {
      const eventKey = options.eventKey
      const log = eventKey
        ? await createLogOnce(webhook, eventType, payload, bodies, deliveryIdFor(projectId, eventKey, webhook.id))
        : await createLog(webhook, eventType, payload, bodies)
      // Logged by an earlier pass: the retry ladder sends it, under the same id.
      if (!log) return

      // Fire-and-forget: don't await delivery so the HTTP response isn't delayed
      deliverWebhook(webhook.id, webhook.targetUrl, webhook.secret, payload, log.id, bodies).catch(
        err => console.warn('[Webhooks] deliverWebhook error (non-fatal):', err?.message)
      )
    })
  )
}

/**
 * A delivery's log row, with its payload where the project's data is kept: on
 * the row at home; in the project's region otherwise, written first and under
 * the row's id, so the row never exists without it (lib/data-plane/regional-bodies.ts).
 */
async function createLog(
  webhook: { id: string; secret: string },
  eventType: string,
  payload: WebhookPayload,
  bodies: RegionalBodies,
  id: string = crypto.randomUUID(),
) {
  await bodies.set('webhook', id, { payload })
  return prisma.webhookLog.create({
    data: {
      id,
      webhookId: webhook.id,
      eventType,
      payload: bodies.region ? Prisma.DbNull : (payload as any),
      signature: generateWebhookSignature(JSON.stringify(payload), webhook.secret),
    },
  })
}

/**
 * The log for a delivery whose id is derived (deliveryIdFor), or null when that
 * delivery is already logged: by an earlier pass over the same event, or by a
 * pass running beside this one. Nothing is written for a delivery already
 * logged, so the payload its retries send stays the one it was logged with.
 */
async function createLogOnce(
  webhook: { id: string; secret: string },
  eventType: string,
  payload: WebhookPayload,
  bodies: RegionalBodies,
  id: string,
) {
  if (await prisma.webhookLog.findUnique({ where: { id }, select: { id: true } })) return null
  try {
    return await createLog(webhook, eventType, payload, bodies, id)
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null
    throw err
  }
}

/** Fixed namespace of the delivery ids deliveryIdFor derives. Never change it: ids already sent would change. */
const DELIVERY_ID_NAMESPACE = Buffer.from('6f1d2c9e4b7a4e0c8d3f5a2b1c0e9d87', 'hex')

/**
 * One delivery id per event and endpoint: an RFC 4122 name-based (version 5)
 * UUID of the project, the event's key and the endpoint. An identifier, not a
 * secret: it is sent in X-Webhook-Delivery with every attempt.
 */
export function deliveryIdFor(projectId: string, eventKey: string, webhookId: string): string {
  const bytes = crypto
    .createHash('sha1')
    .update(DELIVERY_ID_NAMESPACE)
    .update(`${projectId}\n${eventKey}\n${webhookId}`, 'utf8')
    .digest()
    .subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * How a delivery attempt ended, with the receiver's answer where the project's
 * data is kept. In the region, the answer is written first, as the payload is
 * in createLog, so a row that says how the attempt ended has its answer: written
 * after the row, it was missing from a listing read in between. When the region
 * refuses the answer, the row is still written and the refusal is thrown after
 * it, as it was when the row went first.
 */
async function recordAttempt(
  logId: string,
  outcome: Omit<Prisma.WebhookLogUpdateInput, 'responseBody'>,
  answer: string | null,
  bodies: RegionalBodies,
): Promise<void> {
  const refusal = bodies.region
    ? await bodies.set('webhook', logId, { responseBody: answer }).then(
        () => null,
        (error: unknown) => ({ error }),
      )
    : null
  await prisma.webhookLog.update({
    where: { id: logId },
    data: { ...outcome, responseBody: bodies.region ? null : answer },
  })
  if (refusal) throw refusal.error
}

// ─── Webhook Management ───────────────────────────────────────────────────────

/**
 * Reject a destination before it is ever stored.
 *
 * Validating at write time is a usability control, not the security boundary:
 * it tells the operator their URL is unusable while they are looking at the
 * form, instead of leaving them to discover it in a delivery log. The boundary
 * is `safeFetch` at delivery time, because a hostname that is public today can
 * point at 169.254.169.254 tomorrow and nothing re-validates a stored row.
 *
 * Both layers are required. Neither is redundant.
 */
export function assertDeliverableUrl(targetUrl: string): void {
  assertAllowedUrl(targetUrl, 'webhook')
}

/** Each write below is one governed change, in the project's history (lib/changes/resources/webhooks.ts). */
const governed = async <T>(projectId: string, title: string, fn: () => Promise<T>) => (await import('@/lib/changes/ledger')).governedChange(projectId, title, fn)

/** A table list an endpoint cannot have: not a list, a table this project lacks, or tables on a sign-up event. */
export class WebhookTablesError extends Error {
  constructor(
    message: string,
    readonly code: 'INVALID_ARGUMENT' | 'UNKNOWN_TABLE' | 'TABLES_NOT_APPLICABLE',
  ) {
    super(message)
    this.name = 'WebhookTablesError'
  }
}

/**
 * The tables an endpoint receives row events for, checked: a list of this
 * project's tables that can carry row events (empty means every table), and
 * only for a row event. A name the project does not have is refused rather
 * than stored, so a typo cannot quietly mean "never".
 */
export async function webhookTables(projectId: string, eventType: string, tables: unknown): Promise<string[]> {
  if (tables === undefined || tables === null) return []
  if (!Array.isArray(tables) || !tables.every((t) => typeof t === 'string' && t.trim().length > 0)) {
    throw new WebhookTablesError('tables must be a list of table names.', 'INVALID_ARGUMENT')
  }
  const named = [...new Set(tables.map((t: string) => t.trim()))]
  if (named.length === 0) return []
  if (!isRowEventType(eventType)) {
    throw new WebhookTablesError(
      `${eventType} comes from sign-ups, not from a table, so it can't be limited to tables. Leave tables out.`,
      'TABLES_NOT_APPLICABLE',
    )
  }
  const { capturableTables } = await import('./capture')
  const known = new Set(await capturableTables(projectId))
  const unknown = named.filter((t) => !known.has(t))
  if (unknown.length > 0) {
    throw new WebhookTablesError(
      `This project has no table ${unknown.map((t) => `"${t}"`).join(', ')} that sends row events` +
        (known.size > 0 ? `. Tables it can name: ${[...known].join(', ')}.` : '. It has no tables yet.'),
      'UNKNOWN_TABLE',
    )
  }
  return named
}

export async function createWebhook(
  projectId: string,
  eventType: WebhookEventType,
  targetUrl: string,
  tables?: unknown,
) {
  assertDeliverableUrl(targetUrl)
  const only = await webhookTables(projectId, eventType, tables)
  return governed(projectId, `Create a webhook for ${eventType}`, () =>
    prisma.webhook.create({
      data: { projectId, eventType, targetUrl, tables: only, secret: crypto.randomBytes(32).toString('hex') },
    }))
}

export async function getProjectWebhooks(projectId: string) {
  return prisma.webhook.findMany({
    where: { projectId },
    include: { _count: { select: { logs: true } } },
    orderBy: { createdAt: 'desc' },
  })
}

/**
 * One webhook, or null — scoped by project, never by id alone.
 *
 * `findUnique({ where: { id } })` is the shape that produced this program's
 * cross-tenant findings: a child id is not proof of ownership, and a route
 * that authorizes a project and then looks a child up without it has checked
 * nothing. The projectId is in the WHERE clause so the query cannot return
 * another tenant's row even if a caller gets the authorization wrong.
 */
export async function getWebhook(projectId: string, webhookId: string) {
  return prisma.webhook.findFirst({
    where: { id: webhookId, projectId },
    include: { _count: { select: { logs: true } } },
  })
}

/** Hard ceiling on a page of delivery history. */
const MAX_LOG_PAGE = 200

/**
 * Delivery history for one webhook, scoped by project.
 *
 * `limit` is clamped rather than trusted: the previous route passed
 * `parseInt(searchParams.get('limit'))` straight through, so `?limit=abc` sent
 * Prisma a NaN and `?limit=9999999` asked Postgres for every row this project
 * had ever delivered.
 */
export async function getWebhookLogs(projectId: string, webhookId: string, limit = 50) {
  const take = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), MAX_LOG_PAGE) : 50
  const rows = await prisma.webhookLog.findMany({
    where: { webhookId, webhook: { projectId } },
    orderBy: { createdAt: 'desc' },
    take,
  })

  // A regional project's payloads and answers are read from its region, for
  // whoever asked; they are not copied back to the platform row.
  const bodies = await regionalBodiesFor(projectId)
  if (!bodies.region) return rows
  const held = await bodies.getMany('webhook', rows.filter((row) => row.payload === null).map((row) => row.id))
  return rows.map((row) => {
    const body = held.get(row.id)
    return body ? { ...row, payload: body.payload as Prisma.JsonValue, responseBody: body.responseBody } : row
  })
}

/**
 * Change a webhook's destination or event.
 *
 * Returns null when the webhook does not belong to this project, which the
 * route turns into the same 404 a missing one gets.
 */
export async function updateWebhook(
  projectId: string,
  webhookId: string,
  changes: { eventType?: WebhookEventType; targetUrl?: string; active?: boolean; tables?: unknown }
) {
  if (changes.targetUrl !== undefined) assertDeliverableUrl(changes.targetUrl)

  const existing = await prisma.webhook.findFirst({
    where: { id: webhookId, projectId },
    select: { id: true, eventType: true, tables: true },
  })
  if (!existing) return null

  const { tables, ...rest } = changes
  const eventType = rest.eventType ?? existing.eventType
  const data: { eventType?: WebhookEventType; targetUrl?: string; active?: boolean; tables?: string[] } = { ...rest }
  if (tables !== undefined) data.tables = await webhookTables(projectId, eventType, tables)
  // Moving to a sign-up event drops a table list it cannot use.
  else if (!isRowEventType(eventType) && existing.tables.length > 0) data.tables = []

  return governed(projectId, 'Change a webhook', () => prisma.webhook.update({ where: { id: webhookId }, data }))
}

/**
 * Issue a new signing secret and return it once.
 *
 * There is no read-back anywhere else: the list route never returns `secret`,
 * and neither does this module's `getWebhook`. An operator who loses it
 * rotates rather than retrieves, which means a leaked dashboard response can
 * never be replayed into a forged signature.
 */
export async function rotateWebhookSecret(projectId: string, webhookId: string) {
  const existing = await prisma.webhook.findFirst({
    where: { id: webhookId, projectId },
    select: { id: true },
  })
  if (!existing) return null

  const secret = crypto.randomBytes(32).toString('hex')
  await governed(projectId, "Rotate a webhook's signing secret", () => prisma.webhook.update({ where: { id: webhookId }, data: { secret } }))
  return { secret }
}

/**
 * Deliver a test event to one webhook, now, and report what happened.
 *
 * This performs a REAL request through the same `deliverSingleAttempt` every
 * production delivery uses, and writes a REAL WebhookLog. It is not a
 * simulation and it does not fabricate a history row: an operator who clicks
 * "Send test" and sees SUCCESS has learned that their endpoint is reachable,
 * that their secret verifies, and that their receiver returned 2xx — which is
 * the only reason to offer the button.
 *
 * One attempt, no retry ladder: the operator is standing there watching, and a
 * test that quietly succeeds on attempt four thirty minutes later answers a
 * question nobody asked.
 */
export async function sendTestDelivery(projectId: string, webhookId: string) {
  const webhook = await prisma.webhook.findFirst({ where: { id: webhookId, projectId } })
  if (!webhook) return null

  const payload: WebhookPayload = {
    event: webhook.eventType as WebhookEventType,
    timestamp: new Date().toISOString(),
    projectId,
    data: {
      test: true,
      message: 'Test delivery from Backenly. No project data is included.',
    },
  }

  return deliverOnceAndRecord(webhook, payload, await regionalBodiesFor(projectId))
}

/** Why a delivery cannot be sent again, or null when it can. */
export function replayRefusal(status: string, active: boolean): string | null {
  if (!active) return 'the webhook is disabled; enable it first'
  if (status === 'SUCCESS') return 'it was delivered; sending it again would deliver the event twice'
  if (status === 'PENDING' || status === 'RETRYING') return 'it is still being retried'
  if (status === 'CANCELLED') {
    return 'it was withdrawn when the project was paused, so sending it now would fire a stale event'
  }
  return null
}

/**
 * Send a failed delivery again: the original payload, signed with the
 * webhook's current secret, as ONE new attempt with its own log row.
 *
 * Only FAILED and DEAD_LETTER deliveries qualify (replayRefusal). The original
 * row is left as it was, so the history still says what happened the first
 * time; the new row says what happened now.
 *
 * `webhookId`, when given, must be the delivery's own endpoint: the console's
 * route names both ids in its path, and a delivery of another endpoint (or
 * another project) is then the same "not found" a missing id gets.
 */
export async function redeliverWebhookLog(projectId: string, logId: string, webhookId?: string) {
  const original = await prisma.webhookLog.findFirst({
    where: { id: logId, ...(webhookId ? { webhookId } : {}), webhook: { projectId } },
    include: { webhook: true },
  })
  if (!original) return null

  const refusal = replayRefusal(original.status, original.webhook.active)
  if (refusal) return { refused: refusal, status: original.status }

  const bodies = await regionalBodiesFor(projectId)
  let payload = original.payload as unknown as WebhookPayload | null
  if (payload === null) {
    const held = await bodies.get('webhook', original.id)
    if (!held) {
      return {
        refused: `the event is no longer kept in the project's region (${REGIONAL_BODY_RETENTION_DAYS} days)`,
        status: original.status,
      }
    }
    payload = held.payload as WebhookPayload
  }

  const result = await deliverOnceAndRecord(original.webhook, payload, bodies)
  return { replayOf: original.id, ...result }
}

/**
 * One attempt, recorded honestly: a REAL WebhookLog row, and a failure written
 * as FAILED rather than left looking like a delivery still in progress.
 */
async function deliverOnceAndRecord(
  webhook: { id: string; eventType: string; targetUrl: string; secret: string },
  payload: WebhookPayload,
  bodies: RegionalBodies,
) {
  const log = await createLog(webhook, webhook.eventType, payload, bodies)

  const result = await deliverSingleAttempt(
    webhook.id,
    webhook.targetUrl,
    webhook.secret,
    payload,
    log.id,
    1,
    bodies,
  )

  // deliverSingleAttempt only writes the log on success, so a failed attempt
  // would otherwise sit at PENDING for ever and read as "still trying".
  if (!result.success) {
    const answer = result.responseBody?.slice(0, 1000) ?? null
    await recordAttempt(
      log.id,
      {
        status: 'FAILED',
        attemptCount: 1,
        error: result.error ?? null,
        statusCode: result.statusCode ?? null,
        nextRetryAt: null,
      },
      answer,
      bodies,
    )
  }

  return { logId: log.id, ...result }
}

export async function deleteWebhook(webhookId: string, projectId: string) {
  return governed(projectId, 'Delete a webhook', () => prisma.webhook.deleteMany({ where: { id: webhookId, projectId } }))
}

export async function toggleWebhook(webhookId: string, projectId: string, active: boolean) {
  return governed(projectId, active ? 'Turn a webhook on' : 'Turn a webhook off', () =>
    prisma.webhook.updateMany({ where: { id: webhookId, projectId }, data: { active } }))
}
