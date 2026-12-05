/**
 * Broadcast API
 *
 * Sends an ephemeral event to all connected SSE clients for a project.
 * Nothing is written to the database: the project's database sends the event
 * on the project's realtime channel (notifyProjectChannel in
 * lib/realtime/channels.ts), whose name this route never holds. NOTIFY,
 * unlike LISTEN, works through connection pooling.
 *
 * POST /api/v1/:projectId/broadcast
 * Body: { channel: string, payload?: object }
 *
 * All SSE subscribers receive:
 *   { type: "broadcast", channel: "typing", payload: {...}, timestamp: 1234567890 }
 *
 * SDK usage:
 *   backend.broadcast("typing", { userId: "u1", room: "general" })
 *   backend.onBroadcast("typing", (payload) => showTyping(payload.userId))
 */

import { NextRequest, NextResponse } from 'next/server'
import { notifyProjectChannel } from '@/lib/realtime/channels'
import { regionErrorResponse } from '@/lib/api/v1/errors'
import { readJsonObject } from '@/lib/api/v1/json-body'
import { v1ApiMiddleware } from '@/lib/api/v1/middleware'
import { recordedV1 } from '@/lib/traffic/recorded-v1'

export const dynamic = 'force-dynamic'

// Max payload size to stay safely within pg_notify's 8 000-byte limit
const MAX_PAYLOAD_BYTES = 6_000

// Channel names: alphanumeric, hyphens, underscores — no SQL injection surface
const CHANNEL_RE = /^[a-zA-Z0-9_-]{1,64}$/

async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  const auth = await v1ApiMiddleware(request, params)
  if (auth.response) return auth.response

  const { projectId } = params

  // A body that is not a JSON object is the caller's to fix (lib/api/v1/json-body.ts).
  const read = await readJsonObject(request)
  if ('response' in read) return read.response
  const { channel, payload = {} } = read.body

  try {
    if (!channel || typeof channel !== 'string') {
      return NextResponse.json({ error: 'channel is required' }, { status: 400 })
    }
    if (!CHANNEL_RE.test(channel)) {
      return NextResponse.json(
        { error: 'channel must be 1–64 alphanumeric characters (hyphens and underscores allowed)' },
        { status: 400 }
      )
    }

    const notifyPayload = JSON.stringify({
      type: 'broadcast',
      channel,
      payload,
      timestamp: Date.now() / 1000,
    })

    if (Buffer.byteLength(notifyPayload, 'utf8') > MAX_PAYLOAD_BYTES) {
      return NextResponse.json(
        { error: 'payload too large (max ~6 KB)' },
        { status: 413 }
      )
    }

    // On the project's database, in its region: only listeners on that
    // database hear it, and that is where the listener hub LISTENs for it.
    // A project no stream has been opened for has nobody to hear it.
    await notifyProjectChannel(projectId, notifyPayload)

    return NextResponse.json({ success: true })
  } catch (err: any) {
    const regionRefusal = regionErrorResponse(err)
    if (regionRefusal) return regionRefusal
    console.error('[Broadcast] NOTIFY failed', { projectId, error: err?.message })
    return NextResponse.json({ error: 'Broadcast failed' }, { status: 500 })
  }
}

export const POST = recordedV1(handlePOST)
