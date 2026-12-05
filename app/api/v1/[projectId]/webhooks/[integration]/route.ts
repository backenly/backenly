/**
 * WEBHOOK RECEIVER
 * ================
 * Receives inbound webhooks from Stripe, Resend, Twilio, etc.
 * Validates the signature, then fires matching AI functions.
 *
 * URL pattern: POST /api/v1/{projectId}/webhooks/{integration}
 *
 * Examples:
 *   POST /api/v1/proj_abc/webhooks/stripe   ← Stripe sends payment events here
 *   POST /api/v1/proj_abc/webhooks/resend   ← Email delivery events
 *   POST /api/v1/proj_abc/webhooks/twilio   ← Incoming messages and status callbacks
 *   POST /api/v1/proj_abc/webhooks/custom   ← Any arbitrary source
 *
 * Each provider is checked the way it signs (lib/integrations/inbound-signatures.ts):
 *   stripe   Stripe-Signature, with stripe_webhook_secret (whsec_…)
 *   resend   Svix: svix-id, svix-timestamp, svix-signature, with resend_webhook_secret (whsec_…)
 *   twilio   X-Twilio-Signature over the URL Twilio called and its form fields,
 *            with the auth token in the project's Twilio credential
 *   other    X-Webhook-Signature (or X-Hub-Signature-256, X-<name>-Signature):
 *            sha256= and the hex HMAC-SHA256 of the raw body, with <name>_webhook_secret
 *
 * AI functions with triggerType='on_webhook' and triggerTable matching the
 * integration name (e.g. 'stripe') will be fired with the validated payload.
 */

export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { getIntegrationKey } from '@/lib/services/integrationKeyStore'
import { executeAiFunction, FunctionEvent, type FunctionExecutionResult } from '@/lib/services/ai-functions/executor'
import { runnerRefusal } from '@/lib/services/ai-functions/reply'
import { RUNNABLE_FUNCTION_STATUS_FILTER } from '@/lib/services/ai-functions/status'
import { ERROR_TAXONOMY } from '@/lib/errors/taxonomy'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { applyStripeEvent, syncReply, type SyncOutcome } from '@/lib/integrations/stripe-sync'
import { safeEqual, twilioFormParams, verifySvix, verifyTwilio } from '@/lib/integrations/inbound-signatures'
import { signedUrlCandidates } from '@/lib/integrations/inbound-receiver'
import { twilioCredentialParts } from '@/lib/integrations/twilio-credential'

// ── Stripe signature validation ────────────────────────────────────────────────

// Stripe recommends rejecting events older than 5 minutes (300 seconds)
const STRIPE_TIMESTAMP_TOLERANCE_SECONDS = 300

async function validateStripeSignature(
  rawBody: string,
  sigHeader: string,
  webhookSecret: string
): Promise<{ valid: boolean; reason?: string }> {
  try {
    const parts = sigHeader.split(',').reduce((acc: Record<string, string>, part) => {
      const [k, v] = part.split('=')
      if (k && v !== undefined) acc[k] = v
      return acc
    }, {})

    const timestamp = parts['t']
    const signatures = sigHeader
      .split(',')
      .filter(p => p.startsWith('v1='))
      .map(p => p.slice(3))

    if (!timestamp || signatures.length === 0) {
      return { valid: false, reason: 'Missing timestamp or signature in header' }
    }

    // ── Replay protection: reject events older than tolerance window ───────────
    const eventTimestampSec = parseInt(timestamp, 10)
    if (isNaN(eventTimestampSec)) {
      return { valid: false, reason: 'Non-numeric timestamp in Stripe-Signature header' }
    }
    const nowSec = Math.floor(Date.now() / 1000)
    const ageSec = Math.abs(nowSec - eventTimestampSec)
    if (ageSec > STRIPE_TIMESTAMP_TOLERANCE_SECONDS) {
      return {
        valid: false,
        reason: `Webhook timestamp is ${ageSec}s old (tolerance: ${STRIPE_TIMESTAMP_TOLERANCE_SECONDS}s). Possible replay attack.`,
      }
    }

    const signedPayload = `${timestamp}.${rawBody}`
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(webhookSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signedPayload))
    const computed = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('')

    if (!signatures.some((signature) => safeEqual(signature, computed))) {
      return { valid: false, reason: 'HMAC signature mismatch' }
    }
    return { valid: true }
  } catch {
    return { valid: false, reason: 'Exception during signature validation' }
  }
}

// ── Generic HMAC validation (for custom integrations) ──────────────────────────

async function validateHmacSignature(
  rawBody: string,
  sigHeader: string,
  secret: string
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody))
    const computed = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('')
    const received = sigHeader.replace(/^sha256=/, '')
    return safeEqual(computed, received)
  } catch {
    return false
  }
}

async function handlePOST(
  request: NextRequest,
  props: { params: Promise<{ projectId: string; integration: string }> }
) {
  const params = await props.params;
  const { projectId, integration } = params
  const integrationLower = integration.toLowerCase()

  // Read raw body (needed for signature validation)
  const rawBody = await request.text()

  // Twilio sends a form, signed over the URL it called, and expects TwiML back.
  if (integrationLower === 'twilio') return handleTwilio(request, projectId, rawBody)

  let payload: Record<string, any>

  try {
    payload = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  // ── Validate project exists ────────────────────────────────────────────────
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true },
  })
  if (!project) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 })
  }

  // ── Integration-specific signature validation ──────────────────────────────
  // Security policy:
  //   Stripe: webhook secret is required; missing secret is a hard reject.
  //   Generic: webhook secret is required; missing secret is a hard reject.
  //   When a secret is configured, signatures must be valid.
  //
  // Rationale: inbound webhooks can mutate project state through AI functions,
  // so unsigned delivery is fail-closed by default.

  if (integrationLower === 'stripe') {
    const webhookSecret = await getIntegrationKey(projectId, 'stripe_webhook_secret').catch(() => null)

    if (!webhookSecret) {
      console.warn(`[Webhook] Stripe webhook rejected — no webhook secret configured for project ${projectId}`)
      return NextResponse.json(
        { error: 'Stripe webhook secret is not configured for this project. Add it in integration settings.' },
        { status: 401 }
      )
    }

    const sigHeader = request.headers.get('stripe-signature') || ''
    if (!sigHeader) {
      return NextResponse.json({ error: 'Missing Stripe-Signature header' }, { status: 401 })
    }

    const { valid: signatureValid, reason: sigReason } = await validateStripeSignature(rawBody, sigHeader, webhookSecret)
    if (!signatureValid) {
      const taxonomy = ERROR_TAXONOMY.WEBHOOK_VERIFY_FAILURE
      console.warn(
        `[Webhook][${taxonomy.code}] Stripe signature rejected for project ${projectId}: ${sigReason}. ` +
        taxonomy.operatorGuidance
      )
      return NextResponse.json(
        {
          error: 'Invalid webhook signature',
          reason: sigReason,
          errorCode: taxonomy.code,
          operatorGuidance: taxonomy.operatorGuidance,
        },
        { status: 401 }
      )
    }
  } else if (integrationLower === 'resend') {
    // Resend signs with Svix: the endpoint's whsec_ secret over id.timestamp.body.
    const webhookSecret = await getIntegrationKey(projectId, 'resend_webhook_secret').catch(() => null)
    if (!webhookSecret) {
      return NextResponse.json(
        {
          error:
            'Resend webhook signing secret is not configured for this project. Connect Resend with webhookSecret, ' +
            'the signing secret (whsec_…) of this endpoint in the Resend dashboard, before accepting webhooks.',
        },
        { status: 401 }
      )
    }
    const header = (name: string) => request.headers.get(`svix-${name}`) ?? request.headers.get(`webhook-${name}`)
    const checked = verifySvix(rawBody, { id: header('id'), timestamp: header('timestamp'), signature: header('signature') }, webhookSecret)
    // This tsconfig does not narrow on a boolean discriminant.
    if ('reason' in checked) {
      return signatureRefused(projectId, integrationLower, checked.reason)
    }
  } else {
    // Generic HMAC validation for other integrations
    const webhookSecret = await getIntegrationKey(projectId, `${integrationLower}_webhook_secret`).catch(() => null)

    if (webhookSecret) {
      // Secret is configured — validate the signature; reject if missing or wrong
      const sigHeader =
        request.headers.get('x-webhook-signature') ||
        request.headers.get('x-hub-signature-256') ||
        request.headers.get(`x-${integrationLower}-signature`) || ''

      if (!sigHeader) {
        return NextResponse.json(
          { error: `Missing webhook signature header for ${integration} integration` },
          { status: 401 }
        )
      }

      const signatureValid = await validateHmacSignature(rawBody, sigHeader, webhookSecret)
      if (!signatureValid) {
        const taxonomy = ERROR_TAXONOMY.WEBHOOK_VERIFY_FAILURE
        console.warn(
          `[Webhook][${taxonomy.code}] Invalid HMAC signature for ${integrationLower} on project ${projectId}. ` +
          taxonomy.operatorGuidance
        )
        return NextResponse.json(
          {
            error: 'Invalid webhook signature',
            errorCode: taxonomy.code,
            operatorGuidance: taxonomy.operatorGuidance,
          },
          { status: 401 }
        )
      }
    } else {
      return NextResponse.json(
        { error: `${integration} webhook secret is not configured for this project. Add ${integrationLower}_webhook_secret before accepting webhooks.` },
        { status: 401 }
      )
    }
  }

  // ── Build event payload ────────────────────────────────────────────────────
  const event: FunctionEvent = {
    type: 'webhook',
    table: integrationLower, // used as the "trigger table" filter
    data: payload,
  }

  // Add integration-specific event type field to the data
  if (integrationLower === 'stripe' && payload.type) {
    event.data = { ...payload, _event_type: payload.type }
  }

  // ── Stripe: deterministic business logic for standard events ──────────────
  // These run regardless of whether AI functions are configured, providing
  // reliable workspace-table updates for the most important Stripe events.
  // What could not be applied is in the project's logs, in payment_events and
  // in this reply (lib/integrations/stripe-sync.ts). The reply stays 200: a
  // redelivery would meet the same tables, and functions it fired have run.
  let sync: ReturnType<typeof syncReply> | undefined
  if (integrationLower === 'stripe' && payload.type) {
    const outcome = await handleStripeBusinessLogic(projectId, payload).catch((err) => {
      console.error(`[Webhook] Stripe business logic error for project ${projectId}:`, err)
      return undefined
    })
    if (outcome) sync = syncReply(outcome)
  }

  // ── Find and fire matching AI functions ───────────────────────────────────
  const fired = await fireWebhookFunctions(projectId, integrationLower, event)
  if (fired.length === 0) {
    // No functions registered — still return 200 so the provider doesn't retry
    return NextResponse.json({ received: true, functionsTriggered: 0, ...(sync ? { sync } : {}) })
  }
  return firedAnswer(fired, sync)
}

/**
 * Fire the functions whose trigger is on_webhook for this integration, or,
 * when there are none, those on_webhook for any integration (triggerTable
 * null), in parallel. Empty when there is none of either.
 */
async function fireWebhookFunctions(
  projectId: string,
  integration: string,
  event: FunctionEvent,
): Promise<PromiseSettledResult<FunctionExecutionResult>[]> {
  // Match functions with triggerType='on_webhook' and triggerTable=integration
  const functions = await prisma.aiFunction.findMany({
    where: {
      projectId,
      status: RUNNABLE_FUNCTION_STATUS_FILTER,
      triggerType: 'on_webhook',
      triggerTable: integration,
    },
    select: { id: true, name: true },
  })
  const targets = functions.length > 0
    ? functions
    // Also check for wildcard webhook functions (triggerTable = null)
    : await prisma.aiFunction.findMany({
        where: {
          projectId,
          status: RUNNABLE_FUNCTION_STATUS_FILTER,
          triggerType: 'on_webhook',
          triggerTable: null,
        },
        select: { id: true, name: true },
      })
  if (targets.length === 0) {
    console.log(`[Webhook] No active on_webhook functions for ${integration} on project ${projectId}`)
    return []
  }
  // Execute matching functions in parallel (non-blocking from caller's perspective)
  const fired = await Promise.allSettled(targets.map(fn => executeAiFunction(fn.id, projectId, event)))
  if (functions.length > 0) {
    console.log(`[Webhook] Fired ${functions.length} function(s) for ${integration} webhook on project ${projectId}`)
  }
  return fired
}

/**
 * When the function runner turned every fired function away (no free slot, or
 * no isolation here), none ran: a 503 has the provider deliver the event again
 * later, as Stripe and the others do for any non-2xx. Nothing runs twice: no
 * function ran, and the Stripe sync does not apply an event payment_events
 * already holds. Null when any function ran, so the event was delivered.
 */
function refusedAnswer(
  fired: PromiseSettledResult<FunctionExecutionResult>[],
  sync: ReturnType<typeof syncReply> | undefined,
): NextResponse | null {
  const refusals = fired.map((f) => (f.status === 'fulfilled' ? runnerRefusal(f.value) : null))
  const first = refusals[0]
  if (!first || !refusals.every((r) => r !== null)) return null
  const headers: Record<string, string> = first.retryAfter ? { 'Retry-After': String(first.retryAfter) } : {}
  return NextResponse.json(
    { received: false, error: first.error, code: first.code, ...(sync ? { sync } : {}) },
    { status: first.status, headers },
  )
}

/** The answer once the matching functions were fired (see refusedAnswer). */
function firedAnswer(
  fired: PromiseSettledResult<FunctionExecutionResult>[],
  sync: ReturnType<typeof syncReply> | undefined,
): NextResponse {
  return refusedAnswer(fired, sync)
    ?? NextResponse.json({ received: true, functionsTriggered: fired.length, ...(sync ? { sync } : {}) })
}

/** A signature that did not verify: 401, with why, logged under the verify-failure code. */
function signatureRefused(projectId: string, integration: string, reason: string): NextResponse {
  const taxonomy = ERROR_TAXONOMY.WEBHOOK_VERIFY_FAILURE
  console.warn(
    `[Webhook][${taxonomy.code}] Signature rejected for ${integration} on project ${projectId}: ${reason}. ` +
    taxonomy.operatorGuidance
  )
  return NextResponse.json(
    {
      error: 'Invalid webhook signature',
      reason,
      errorCode: taxonomy.code,
      operatorGuidance: taxonomy.operatorGuidance,
    },
    { status: 401 }
  )
}

// ── Twilio ────────────────────────────────────────────────────────────────────

/**
 * "Received, nothing to send back": an empty TwiML document. Twilio's docs give
 * it for an incoming message received without a reply, and for a status
 * callback (https://www.twilio.com/docs/usage/webhooks/messaging-webhooks,
 * https://www.twilio.com/docs/messaging/twiml). Twilio reads a reply as TwiML
 * by its content type: JSON draws a warning in the Twilio Console, and plain
 * text is sent back to the sender as a message.
 */
const TWIML_RECEIVED = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>'

/**
 * A Twilio request: incoming messages and calls, and status callbacks, as a
 * form (or JSON with bodySHA256 in the URL), signed with the auth token over
 * the URL Twilio called. That URL is the project's public receiver; this
 * request reached the route at an internal address, so the URL is rebuilt from
 * the public origins (signedUrlCandidates). Twilio's signature has no time in
 * it, so a function should treat MessageSid (CallSid for calls) as the
 * request's identity.
 */
async function handleTwilio(request: NextRequest, projectId: string, rawBody: string): Promise<NextResponse> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
  if (!project) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 })
  }

  // Twilio signs with the account's auth token, which the project's Twilio credential holds.
  const credential = await getIntegrationKey(projectId, 'twilio').catch(() => null)
  const authToken = twilioCredentialParts(credential)?.authToken
  if (!authToken) {
    return NextResponse.json(
      {
        error:
          'Twilio is not connected for this project, so its requests cannot be checked. Connect Twilio ' +
          '(accountSid:authToken:fromNumber) before pointing a Twilio webhook here.',
      },
      { status: 401 }
    )
  }

  const signature = request.headers.get('x-twilio-signature')
  if (!signature) {
    return NextResponse.json({ error: 'Missing X-Twilio-Signature header' }, { status: 401 })
  }

  const checked = verifyTwilio({ signature, urls: await signedUrlCandidates(request, projectId), rawBody, authToken })
  if ('reason' in checked) return signatureRefused(projectId, 'twilio', checked.reason)

  let data: Record<string, any>
  if (checked.json) {
    try {
      data = JSON.parse(rawBody)
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
  } else {
    data = twilioFormParams(rawBody)
  }

  const fired = await fireWebhookFunctions(projectId, 'twilio', { type: 'webhook', table: 'twilio', data })
  return refusedAnswer(fired, undefined)
    ?? new NextResponse(TWIML_RECEIVED, { status: 200, headers: { 'Content-Type': 'text/xml; charset=utf-8' } })
}

// ── Stripe business logic ─────────────────────────────────────────────────────
// Standard Stripe events applied to the project's own tables, as those tables
// are: lib/integrations/stripe-sync.ts. This runs in addition to (not instead
// of) any AI-function webhook handlers.

export async function handleStripeBusinessLogic(projectId: string, payload: Record<string, any>): Promise<SyncOutcome> {
  return applyStripeEvent(projectId, payload)
}

export const POST = recordedV1(handlePOST)
