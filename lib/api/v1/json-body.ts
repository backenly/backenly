/**
 * A v1 request's JSON body, read so that a body that is not JSON is the
 * caller's to fix, never a server error.
 *
 * The runtime's express.json() refuses a malformed body before any route runs,
 * and server/app.ts answers it 400 "The request body is not valid JSON." The
 * Next copies of broadcast and presence read the body inside their catch-all,
 * so a malformed one answered 500, and presence sent the JSON parser's own
 * message back. They answer what the runtime answers now.
 */

import { NextResponse } from 'next/server'

export const BODY_NOT_JSON = 'The request body is not valid JSON.'
export const BODY_NOT_OBJECT = 'The request body must be a JSON object.'

/** The body as a JSON object, or the 400 to answer instead. */
export async function readJsonObject(
  request: Request,
): Promise<{ body: Record<string, unknown> } | { response: NextResponse }> {
  let parsed: unknown
  try {
    parsed = await request.json()
  } catch {
    return { response: NextResponse.json({ error: BODY_NOT_JSON, code: 'BAD_REQUEST' }, { status: 400 }) }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { response: NextResponse.json({ error: BODY_NOT_OBJECT, code: 'BAD_REQUEST' }, { status: 400 }) }
  }
  return { body: parsed as Record<string, unknown> }
}
