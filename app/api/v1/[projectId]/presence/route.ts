/**
 * Presence API
 *
 * Tracks which users are currently online within a project.
 * Works by maintaining a `_backenly_presence` table in the workspace schema.
 * A specialized NOTIFY trigger fires presence events (type: "presence") onto
 * the same SSE channel — SDK subscribers receive them automatically.
 *
 * GET    /api/v1/:projectId/presence           — list online users
 * POST   /api/v1/:projectId/presence           — join / heartbeat
 * DELETE /api/v1/:projectId/presence           — leave (explicit)
 *
 * TTL: 60 s — clients must heartbeat every ≤25 s to stay "online".
 * Stale records are pruned on every POST heartbeat call.
 */

import { NextRequest, NextResponse } from 'next/server'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { ensurePresenceTable } from '@/lib/realtime/presence-store'
import { clientIpFromHeaders } from '@/lib/security/client-ip'
import { countPresenceAddress, countPresenceWrite, presenceRefusal } from '@/lib/security/shared-key-rate'
import { regionErrorResponse } from '@/lib/api/v1/errors'
import { readJsonObject } from '@/lib/api/v1/json-body'
import { v1ApiMiddleware } from '@/lib/api/v1/middleware'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { presenceMetadataTooLarge } from '@/lib/realtime/presence-metadata'

export const dynamic = 'force-dynamic'

const PRESENCE_TTL_SECONDS = 60

/**
 * A presence call that failed on Backenly's side: logged, and answered with the
 * runtime's words (server/routes/presence.ts), never the error's own text,
 * which named the database's or the JSON parser's internals.
 */
function presenceFailure(step: string, message: string, projectId: string, err: unknown): NextResponse {
  console.error('[Presence] call failed', { step, projectId, error: (err as Error)?.message })
  return NextResponse.json({ error: message }, { status: 500 })
}

function schemaName(projectId: string) {
  return `workspace_${projectId}`
}

// ── Identity ──────────────────────────────────────────────────────────────────

/**
 * Who may act as `userId`? Presence names are identities, not labels: a row
 * here renders as "that user is online" in every subscribed client. The old
 * handlers took userId from the body unchecked, so any holder of the public
 * anon key could mark ANY user online with arbitrary metadata, or kick anyone
 * offline. The rule now matches the data plane's:
 *   - service-role key          → any userId (trusted server-side caller)
 *   - public key + X-User-Token → only the token's own userId
 *   - public key, no token      → refused, with the remedy named
 * Metadata stays client-supplied display data — bind the IDENTITY, and treat
 * the metadata as what the signed-in user chose to show.
 */
function presenceIdentityError(
  ctx: { endUserId: string | null; apiKey: { serviceRole: boolean } },
  userId: string,
): NextResponse | null {
  if (ctx.apiKey.serviceRole) return null
  if (ctx.endUserId) {
    if (ctx.endUserId === userId) return null
    return NextResponse.json(
      { error: 'The signed-in user may only announce or clear presence as themselves.', code: 'PRESENCE_IDENTITY_MISMATCH' },
      { status: 403 },
    )
  }
  return NextResponse.json(
    {
      error:
        "Presence identifies callers by their sign-in. Send the end user's X-User-Token " +
        'together with the public key, or use a service-role key for server-side presence.',
      code: 'PRESENCE_TOKEN_REQUIRED',
    },
    { status: 401 },
  )
}

/**
 * A presence write spends nothing of the key's limit, or a heartbeat every 25
 * seconds from every open tab would: it is counted per user instead, once the
 * caller may write as that user (lib/security/shared-key-rate.ts).
 */
async function presenceWindowFull(keyId: string, userId: string): Promise<NextResponse | null> {
  const decision = await countPresenceWrite(keyId, userId)
  if (decision.allowed) return null
  const refusal = presenceRefusal(decision, 'user')
  return NextResponse.json(refusal.body, { status: refusal.status, headers: refusal.headers })
}

/**
 * Presence writes from one address to one project, counted before the key is
 * looked up, in the window the runtime counts too: a flood of them, signed in
 * or not, stops here, and none spends the key's limit.
 */
async function presenceAddressFull(projectId: string, request: NextRequest): Promise<NextResponse | null> {
  const decision = await countPresenceAddress(projectId, clientIpFromHeaders(request))
  if (decision.allowed) return null
  const refusal = presenceRefusal(decision, 'address')
  return NextResponse.json(refusal.body, { status: refusal.status, headers: refusal.headers })
}

// ── Handlers ──────────────────────────────────────────────────────────────────

/** GET — list users online right now */
async function handleGET(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  const auth = await v1ApiMiddleware(request, params)
  if (auth.response) return auth.response

  const { projectId } = params
  const schema = schemaName(projectId)

  try {
    // The project's database, in its region, whose trigger NOTIFYs the channel
    // its listeners hear (lib/realtime/listener-hub.ts).
    const db = await workspaceRawClient(projectId)
    await ensurePresenceTable(db, projectId)

    const users = await db.$queryRawUnsafe<
      Array<{ userId: string; metadata: any; joinedAt: Date; lastSeen: Date }>
    >(
      `SELECT "userId", "metadata", "joinedAt", "lastSeen"
       FROM   "${schema}"."_backenly_presence"
       WHERE  "lastSeen" > now() - interval '${PRESENCE_TTL_SECONDS} seconds'
       ORDER  BY "joinedAt" ASC`
    )

    return NextResponse.json({ users })
  } catch (err: any) {
    return regionErrorResponse(err) ?? presenceFailure('lookup', 'Presence lookup failed', projectId, err)
  }
}

/** POST — join or heartbeat (upsert lastSeen) */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  const addressFull = await presenceAddressFull(params.projectId, request)
  if (addressFull) return addressFull
  const auth = await v1ApiMiddleware(request, params, { countRequest: false })
  if (auth.response) return auth.response

  const { projectId } = params
  const schema = schemaName(projectId)

  // A body that is not a JSON object is the caller's to fix (lib/api/v1/json-body.ts).
  const read = await readJsonObject(request)
  if ('response' in read) return read.response
  const { userId, metadata = {} } = read.body

  try {
    if (!userId || typeof userId !== 'string') {
      return NextResponse.json({ error: 'userId is required' }, { status: 400 })
    }
    if (userId.length > 255) {
      return NextResponse.json({ error: 'userId too long (max 255)' }, { status: 400 })
    }
    // Refused here, not by pg_notify in the trigger, where it failed the upsert with a 500.
    const tooLarge = presenceMetadataTooLarge(metadata)
    if (tooLarge) return NextResponse.json(tooLarge.body, { status: tooLarge.status })

    const identityError = presenceIdentityError(auth.context, userId)
    if (identityError) return identityError
    const windowFull = await presenceWindowFull(auth.context.apiKey.id, userId)
    if (windowFull) return windowFull

    // The project's database, in its region, whose trigger NOTIFYs the channel
    // its listeners hear (lib/realtime/listener-hub.ts).
    const db = await workspaceRawClient(projectId)
    await ensurePresenceTable(db, projectId)

    // Upsert: insert on first join, update lastSeen (and metadata) on heartbeat
    await db.$executeRawUnsafe(
      `INSERT INTO "${schema}"."_backenly_presence" ("userId", "metadata", "lastSeen")
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT ("userId") DO UPDATE
         SET "lastSeen" = now(),
             "metadata" = EXCLUDED."metadata"`,
      userId,
      JSON.stringify(metadata)
    )

    // Prune stale entries on every heartbeat (cheap — uses indexed lastSeen)
    await db.$executeRawUnsafe(
      `DELETE FROM "${schema}"."_backenly_presence"
       WHERE "lastSeen" < now() - interval '${PRESENCE_TTL_SECONDS} seconds'`
    )

    return NextResponse.json({ success: true })
  } catch (err: any) {
    return regionErrorResponse(err) ?? presenceFailure('update', 'Presence update failed', projectId, err)
  }
}

/** DELETE — explicit leave */
async function handleDELETE(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  const addressFull = await presenceAddressFull(params.projectId, request)
  if (addressFull) return addressFull
  const auth = await v1ApiMiddleware(request, params, { countRequest: false })
  if (auth.response) return auth.response

  const { projectId } = params
  const schema = schemaName(projectId)

  try {
    // Support both JSON body and query param (fetch keepalive can't always send body)
    let userId: string | null = request.nextUrl.searchParams.get('userId')
    if (!userId) {
      // Optional here, so a body that is not a JSON object reads as no body.
      const body: unknown = await request.json().catch(() => null)
      const named = body && typeof body === 'object' ? (body as { userId?: unknown }).userId : undefined
      userId = typeof named === 'string' && named ? named : null
    }

    if (!userId) {
      return NextResponse.json({ error: 'userId is required' }, { status: 400 })
    }

    const identityError = presenceIdentityError(auth.context, userId)
    if (identityError) return identityError
    const windowFull = await presenceWindowFull(auth.context.apiKey.id, userId)
    if (windowFull) return windowFull

    // The project's database, in its region, whose trigger NOTIFYs the channel
    // its listeners hear (lib/realtime/listener-hub.ts).
    const db = await workspaceRawClient(projectId)
    await ensurePresenceTable(db, projectId)

    await db.$executeRawUnsafe(
      `DELETE FROM "${schema}"."_backenly_presence" WHERE "userId" = $1`,
      userId
    )

    return NextResponse.json({ success: true })
  } catch (err: any) {
    return regionErrorResponse(err) ?? presenceFailure('delete', 'Presence delete failed', projectId, err)
  }
}

export const GET = recordedV1(handleGET)
export const POST = recordedV1(handlePOST)
export const DELETE = recordedV1(handleDELETE)
