/**
 * THE SECURITY AUDIT READS HOW A FUNCTION DECIDES WHO IS CALLING
 * ==============================================================
 *
 * A field report: readiness said "Security audit passed — score 100/100, 35
 * endpoints audited" while two functions, create-booking and
 * booking-transition, took the user from the request body whenever no token
 * was sent:
 *
 *     const effectiveUserId = callerId || user_id
 *
 * With the app's public project key, anyone created bookings as any renter
 * and accepted, declined or cancelled any booking. The auditor called every
 * function auth-enforced because /fn needs a project key, and the publishable
 * key ships to every browser that loads the app.
 *
 * These pin both halves of the fix, because a false positive here stops
 * someone's publish: the shapes that let the request choose who is acting are
 * caught, and correct code is not, including every template Backenly's own
 * builder writes, the generator's contract and the agent docs' examples.
 */

import fs from 'fs'
import path from 'path'
import { auditFunctionCaller, type AuditedFunction } from '@/lib/ai/build-runtime/function-caller-audit'
import { auditFunction, functionsLabel } from '@/lib/ai/build-runtime/security-auditor'
import { generateDomainEndpoints } from '@/lib/ai/build-runtime/domain-business-logic'
import { isRouteModuleFunction } from '@/lib/services/ai-functions/route-module-runner'

const route = (name: string, code: string): AuditedFunction => ({ name, code, triggerType: 'manual', routeModule: true })
const findings = (fn: AuditedFunction) => auditFunctionCaller(fn, `Function /${fn.name}`)
const blocking = (fn: AuditedFunction) => auditFunction(fn).filter((f) => f.severity === 'critical' || f.severity === 'high')
const identity = (fn: AuditedFunction) =>
  findings(fn).filter((f) => f.category === 'Caller Identity From Request' || f.category === 'Unverified Caller Identity')

const IMPORTS = `import { db, asService, verifyToken, isAdminRequest, createSession } from '@backenly/functions'\n`
const TOKEN = `
  const raw = request.headers.get('x-user-token') || request.headers.get('authorization') || ''
  const payload = verifyToken(raw.replace(/^Bearer /i, ''))
`

// ── The functions the report found, as near as it quotes them ────────────────

const CREATE_BOOKING = `import { asService, verifyToken } from '@backenly/functions'

export async function POST(request: Request, { params }: { params: { projectId: string } }) {
  try {
    const body = await request.json()
    const { item_id, start_date, end_date, user_id } = body
    const raw = request.headers.get('x-user-token') || request.headers.get('authorization') || ''
    const payload = raw ? verifyToken(raw.replace(/^Bearer /i, '')) : null
    const callerId = (payload as any)?.sub || (payload as any)?.userId
    const effectiveUserId = callerId || user_id
    if (!effectiveUserId) return Response.json({ error: 'user_id is required' }, { status: 400 })
    const booking = await asService(async (tx) => {
      const [row] = await tx.$queryRawUnsafe(
        \`INSERT INTO "workspace_\${params.projectId}"."bookings" (renter_id, item_id, start_date, end_date, status)
         VALUES ($1::uuid, $2::uuid, $3, $4, 'pending') RETURNING *\`,
        effectiveUserId, item_id, start_date, end_date,
      )
      return row
    })
    return Response.json(booking, { status: 201 })
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 400 })
  }
}`

const BOOKING_TRANSITION = `import { asService, verifyToken } from '@backenly/functions'

export async function POST(request: Request, { params }: { params: { projectId: string } }) {
  try {
    const { booking_id, action, user_id } = await request.json()
    let callerId: string | null = null
    const auth = request.headers.get('authorization')
    if (auth) {
      const claims = verifyToken(auth.replace('Bearer ', ''))
      if (claims) callerId = claims.sub ?? claims.userId
    }
    const effectiveUserId = callerId || user_id
    const result = await asService(async (tx) => {
      const [b] = await tx.$queryRawUnsafe(
        \`SELECT b.*, i.owner_id FROM "workspace_\${params.projectId}"."bookings" b
           JOIN "workspace_\${params.projectId}"."items" i ON i.id = b.item_id WHERE b.id = $1::uuid\`,
        booking_id,
      )
      if (!b) throw new Error('Booking not found')
      if ((action === 'accept' || action === 'decline') && b.owner_id !== effectiveUserId) throw new Error('Only the owner can do that')
      if (action === 'cancel' && b.renter_id !== effectiveUserId) throw new Error('Only the renter can cancel')
      await tx.$executeRawUnsafe(\`UPDATE "workspace_\${params.projectId}"."bookings" SET status = $1 WHERE id = $2::uuid\`, action, booking_id)
      return { ...b, status: action }
    })
    return Response.json(result)
  } catch (error: any) {
    return Response.json({ error: error.message }, { status: 500 })
  }
}`

describe('the functions the report found', () => {
  it.each([
    ['create-booking', CREATE_BOOKING],
    ['booking-transition', BOOKING_TRANSITION],
  ])('%s is a critical finding that names the fallback', (name, code) => {
    const fn = route(name, code)
    expect(identity(fn)).toEqual([
      expect.objectContaining({
        severity: 'critical',
        category: 'Caller Identity From Request',
        location: `Function /${name}`,
        evidence: 'const effectiveUserId = callerId || user_id;',
      }),
    ])
    expect(identity(fn)[0].description).toMatch(/project's API key is no proof of a user/)
    expect(identity(fn)[0].recommendation).toMatch(/verifyToken/)
  })

  it('and the raw database error each returns is a low advisory beside it (R4)', () => {
    for (const code of [CREATE_BOOKING, BOOKING_TRANSITION]) {
      expect(findings(route('f', code)).filter((f) => f.severity === 'low')).toEqual([
        expect.objectContaining({ category: 'Raw Error Text Returned' }),
      ])
    }
  })

  it('are told apart from route modules the way the runner tells them', () => {
    expect(isRouteModuleFunction(CREATE_BOOKING)).toBe(true)
    expect(isRouteModuleFunction(BOOKING_TRANSITION)).toBe(true)
  })
})

// ── Every way of letting the request choose ──────────────────────────────────

const critical: Array<[string, string]> = [
  ['a ?? chain', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  const uid = payload?.sub ?? payload?.userId ?? body.user_id
  await db.$executeRawUnsafe('INSERT INTO bookings (renter_id) VALUES ($1)', uid)
  return Response.json({ ok: true })
}`],
  ['the request first', `export async function POST(request) {${TOKEN}
  const { owner_id } = await request.json()
  const owner = owner_id || payload?.sub
  await asService((tx) => tx.$queryRawUnsafe('SELECT * FROM items WHERE owner_id = $1', owner))
  return Response.json({})
}`],
  ['a ternary', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  const uid = payload ? payload.sub : body.user_id
  if (body.item_owner !== uid) return Response.json({ error: 'no' }, { status: 403 })
  return Response.json({})
}`],
  ['a reassignment', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  let uid = body.user_id
  if (payload) uid = payload.sub
  await db.$executeRawUnsafe('DELETE FROM bookings WHERE renter_id = $1', uid)
  return Response.json({})
}`],
  ['inline, as the argument', `export async function POST(request) {${TOKEN}
  const { user_id, item_id } = await request.json()
  await db.$executeRawUnsafe('INSERT INTO likes (user_id, item_id) VALUES ($1, $2)', payload?.sub || user_id, item_id)
  return Response.json({})
}`],
  ['the query string, read as the service role', `export async function GET(request) {${TOKEN}
  const url = new URL(request.url)
  const uid = payload?.sub || url.searchParams.get('user_id')
  const rows = await asService((tx) => tx.$queryRawUnsafe('SELECT * FROM messages WHERE recipient_id = $1', uid))
  return Response.json(rows)
}`],
  ['a header, signed in', `export async function POST(request) {${TOKEN}
  const uid = payload?.sub || request.headers.get('x-user-id')
  return Response.json(await createSession(uid))
}`],
  ['route params, which carry the query string', `export async function POST(request, { params }) {${TOKEN}
  const uid = payload?.sub || params.userId
  await db.$executeRawUnsafe('UPDATE profiles SET bio = $1 WHERE user_id = $2', 'x', uid)
  return Response.json({})
}`],
]

const high: Array<[string, string]> = [
  ['a body user id written', `export async function POST(request) {
  const { user_id, item_id } = await request.json()
  await db.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id)
  return Response.json({})
}`],
  ['a body user id as the ownership check', `export async function POST(request) {
  const { booking_id, owner_id } = await request.json()
  const [b] = await db.$queryRawUnsafe('SELECT * FROM bookings WHERE id = $1', booking_id)
  if (b.owner_id !== owner_id) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await asService((tx) => tx.$executeRawUnsafe('UPDATE bookings SET status = $1 WHERE id = $2', 'accepted', booking_id))
  return Response.json({})
}`],
  ['the project key taken for a login', `export async function POST(request) {
  if (!request.headers.get('x-api-key')) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const { user_id } = await request.json()
  await asService((tx) => tx.$executeRawUnsafe('UPDATE wallets SET balance = balance + 100 WHERE user_id = $1', user_id))
  return Response.json({})
}`],
  ['spread from an array', `export async function POST(request) {
  const body = await request.json()
  const values = [body.renterId, body.item_id]
  await db.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', ...values)
  return Response.json({})
}`],
  ['an x-user-id header', `export async function POST(request) {
  const uid = request.headers.get('x-user-id')
  await db.$executeRawUnsafe(\`UPDATE profiles SET bio = $1 WHERE user_id = $2\`, 'x', uid)
  return Response.json({})
}`],
  ['a tagged template', `export async function POST(request) {
  const { userId } = await request.json()
  await db.$executeRaw\`DELETE FROM carts WHERE user_id = \${userId}\`
  return Response.json({})
}`],
  ['SQL held in a local', `export async function POST(request) {
  const { owner_id, title } = await request.json()
  const sql = 'INSERT INTO notes (owner_id, title) VALUES ($1, $2)'
  await db.$executeRawUnsafe(sql, owner_id, title)
  return Response.json({})
}`],
  ['an alias of an alias', `export async function POST(request) {
  const body = await request.json()
  const author = body.author_id
  const who = author
  await db.$executeRawUnsafe('INSERT INTO posts (author_id) VALUES ($1)', who)
  return Response.json({})
}`],
]

describe('letting the request choose who is acting', () => {
  it.each(critical)('falling back to the request: %s', (_label, code) => {
    expect(identity(route('f', IMPORTS + code)).map((f) => f.severity)).toEqual(['critical'])
  })

  it.each(high)('checking no token at all: %s', (_label, code) => {
    expect(identity(route('f', IMPORTS + code)).map((f) => f.severity)).toEqual(['high'])
  })

  it('both stop a publish: readiness blocks on critical and high', () => {
    expect(blocking(route('f', IMPORTS + critical[0][1]))).toHaveLength(1)
    expect(blocking(route('f', IMPORTS + high[0][1]))).toHaveLength(1)
  })
})

// ── Correct code ─────────────────────────────────────────────────────────────

const correct: Array<[string, string]> = [
  ['a token required, 401 without one', `export async function POST(request) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const { item_id } = await request.json()
  await db.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', payload.sub, item_id)
  return Response.json({}, { status: 201 })
}`],
  ['a body user id compared with the verified one', `export async function POST(request) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const { user_id, item_id } = await request.json()
  if (user_id && user_id !== payload.sub) return Response.json({ error: 'Forbidden' }, { status: 403 })
  const renterId = user_id ?? payload.sub
  await db.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', renterId, item_id)
  return Response.json({})
}`],
  ['a body user id that is whom the action is for', `export async function POST(request) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const { user_id } = await request.json()
  await db.$executeRawUnsafe('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2)', payload.sub, user_id)
  return Response.json({})
}`],
  ['the admin choosing whom it is for', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  const ownerId = isAdminRequest(request) ? body.owner_id : payload?.sub
  await db.$executeRawUnsafe('INSERT INTO items (owner_id) VALUES ($1)', ownerId)
  return Response.json({})
}`],
  ['a function only the admin may call', `export async function POST(request) {
  if (!isAdminRequest(request)) return Response.json({ error: 'Forbidden' }, { status: 403 })
  const { user_id } = await request.json()
  await asService((tx) => tx.$executeRawUnsafe('UPDATE users SET plan = $1 WHERE id = $2', 'pro', user_id))
  return Response.json({})
}`],
  ['a public listing filtered by ?owner=, read with the caller’s own access', `export async function GET(request) {${TOKEN}
  const { searchParams } = new URL(request.url)
  const owner = payload?.sub || searchParams.get('owner')
  const rows = await db.$queryRawUnsafe('SELECT * FROM listings WHERE owner_id = $1', owner)
  return Response.json(rows)
}`],
  ['a public profile read by ?user_id=', `export async function GET(request) {
  const userId = new URL(request.url).searchParams.get('user_id')
  const rows = await db.$queryRawUnsafe('SELECT name, avatar FROM profiles WHERE user_id = $1', userId)
  return Response.json(rows)
}`],
  ['a display name, not an id, from either', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  const name = payload?.name || body.name
  await db.$executeRawUnsafe('INSERT INTO messages (name) VALUES ($1)', name)
  return Response.json({})
}`],
  ['either, asked only as a condition', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  if (!(payload?.sub || body.user_id)) return Response.json({ error: 'Who is this for?' }, { status: 400 })
  await db.$executeRawUnsafe('INSERT INTO pings (user_id) VALUES ($1)', payload?.sub)
  return Response.json({})
}`],
  ['a required field checked against undefined', `export async function POST(request) {
  const { user_id } = await request.json()
  if (user_id === undefined) return Response.json({ error: 'user_id is required' }, { status: 400 })
  return Response.json({ ok: true })
}`],
  ['a signed webhook', `import crypto from 'crypto'
export async function POST(req) {
  const sig = req.headers.get('stripe-signature') ?? ''
  const raw = await req.text()
  const expected = crypto.createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET).update(raw).digest('hex')
  if (sig !== expected) return Response.json({ error: 'bad signature' }, { status: 400 })
  const event = JSON.parse(raw)
  const user_id = event.data.object.metadata.user_id
  await asService((tx) => tx.$executeRawUnsafe('UPDATE subscriptions SET status = $1 WHERE user_id = $2', 'active', user_id))
  return Response.json({ ok: true })
}`],
  ['a shared secret from the environment', `export async function POST(request) {
  if (request.headers.get('x-cron-secret') !== process.env.CRON_SECRET) return Response.json({ error: 'no' }, { status: 401 })
  const { user_id } = await request.json()
  await asService((tx) => tx.$executeRawUnsafe('UPDATE users SET plan = $1 WHERE id = $2', 'pro', user_id))
  return Response.json({})
}`],
  ['phone verification signing the user in', `export async function POST(request) {
  const { userId, code } = await request.json()
  const [row] = await asService((tx) => tx.$queryRawUnsafe('SELECT code_hash FROM phone_codes WHERE user_id = $1', userId))
  if (!row || row.code_hash !== code) return Response.json({ error: 'Wrong code' }, { status: 401 })
  await asService((tx) => tx.$executeRawUnsafe('DELETE FROM phone_codes WHERE user_id = $1', userId))
  return Response.json(await createSession(userId))
}`],
  // Review of #931: these were flagged high or critical, and stopped a publish.
  ['a public listing filtered in code by a route param, with the caller’s own access', `export async function GET(request, { params }) {
  const rows = await db.$queryRawUnsafe('SELECT * FROM posts ORDER BY created_at DESC')
  return Response.json(rows.filter((r) => r.author_id === params.userId).map((r) => ({ id: r.id, title: r.title })))
}`],
  ['an admin claim of the verified token choosing whom it is for', `export async function POST(request) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await request.json()
  const target = payload.role === 'admin' ? body.user_id : payload.userId
  await asService((tx) => tx.$executeRawUnsafe('UPDATE profiles SET verified = true WHERE user_id = $1', target))
  return Response.json({})
}`],
  ['an admin claim letting a named user in, in an if', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  let target = payload?.userId
  if (payload?.role === 'admin' && body.user_id) {
    target = body.user_id
  }
  await asService((tx) => tx.$executeRawUnsafe('UPDATE profiles SET verified = true WHERE user_id = $1', target))
  return Response.json({})
}`],
  ['a flag claim, negated, keeping the caller', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  const target = !payload?.isAdmin ? payload?.sub : body.user_id
  await db.$executeRawUnsafe('DELETE FROM sessions WHERE user_id = $1', target)
  return Response.json({})
}`],
  // A check counts for the handler that has it and the module's own functions that handler calls.
  ['a helper that verifies the token, called by the handler', `function requireUser(request) {
  const raw = request.headers.get('authorization') || ''
  const payload = verifyToken(raw.replace(/^Bearer /i, ''))
  if (!payload) throw new Error('Unauthorized')
  return payload
}
export async function POST(request) {
  const me = requireUser(request)
  const { user_id, item_id } = await request.json()
  if (user_id !== me.sub) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
  return Response.json({})
}`],
  ['a handler wrapped in a function that verifies the token', `function withUser(handler) {
  return async (request) => {
    const raw = request.headers.get('authorization') || ''
    const payload = verifyToken(raw.replace(/^Bearer /i, ''))
    if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    return handler(request, payload)
  }
}
export const POST = withUser(async (request, me) => {
  const { owner_id, title } = await request.json()
  if (owner_id !== me.sub) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO notes (owner_id, title) VALUES ($1, $2)', owner_id, title))
  return Response.json({})
})`],
  // Review of #932: each handler is read with every top-level declaration it refers to, not only the ones it calls by name.
  ['a guard that is an object method', `const auth = {
  user(request) {${TOKEN}
    if (!payload) throw new Error('Unauthorized')
    return payload
  },
}
export async function POST(request) {
  const me = auth.user(request)
  const { user_id, item_id } = await request.json()
  if (user_id !== me.userId) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
  return Response.json({})
}`],
  ['a guard a factory made', `function guard(header) {
  return (request) => {
    const payload = verifyToken((request.headers.get(header) || '').replace(/^Bearer /i, ''))
    if (!payload) throw new Error('Unauthorized')
    return payload
  }
}
const requireUser = guard('authorization')
export async function POST(request) {
  const me = requireUser(request)
  const { user_id, item_id } = await request.json()
  if (user_id !== me.userId) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
  return Response.json({})
}`],
  ['a guard handed on by reference', `async function authenticate(request) {${TOKEN}
  if (!payload) throw new Error('Unauthorized')
  return payload
}
async function run(request, steps, fn) {
  let user = null
  for (const step of steps) user = await step(request)
  return fn(user)
}
export async function POST(request) {
  return run(request, [authenticate], async (me) => {
    const { user_id, item_id } = await request.json()
    if (user_id !== me.userId) return Response.json({ error: 'Forbidden' }, { status: 403 })
    await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
    return Response.json({})
  })
}`],
  ['the admin key checked in an object method', `const gate = {
  admin(request) { if (!isAdminRequest(request)) throw new Error('Forbidden') },
}
export async function POST(request) {${TOKEN}
  gate.admin(request)
  const body = await request.json()
  const uid = payload?.userId || body.user_id
  await asService((tx) => tx.$executeRawUnsafe('UPDATE users SET plan = $1 WHERE id = $2', 'pro', uid))
  return Response.json({})
}`],
  ['a public GET beside a verified PATCH that names its own owner_id', `export async function GET(request, { params }) {
  const [item] = await db.$queryRawUnsafe('SELECT * FROM items WHERE id = $1', params.id)
  const owner_id = item.owner_id
  const [owner] = await asService((tx) => tx.$queryRawUnsafe('SELECT name, avatar FROM profiles WHERE user_id = $1', owner_id))
  return Response.json({ ...item, owner })
}
export async function PATCH(request, { params }) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const { owner_id, title } = await request.json()
  if (owner_id !== payload.userId) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await db.$executeRawUnsafe('UPDATE items SET title = $1 WHERE id = $2', title, params.id)
  return Response.json({})
}`],
  ['a public GET filtering in code beside a verified POST that uses asService', `export async function GET(request) {
  const user_id = new URL(request.url).searchParams.get('user_id')
  const rows = await db.$queryRawUnsafe('SELECT * FROM posts WHERE published')
  return Response.json(rows.filter((r) => r.author_id === user_id))
}
export async function POST(request) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const { title } = await request.json()
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO posts (author_id, title) VALUES ($1, $2)', payload.userId, title))
  return Response.json({}, { status: 201 })
}`],
  // Review of #932's units: a top-level const ends its own statement, and every name a statement binds is followed.
  ['a public GET reading a top-level const beside the user it filters by', `const SORTS = { newest: 'newest', oldest: 'oldest' }
export async function GET(request) {
  const url = new URL(request.url)
  const userId = url.searchParams.get('userId')
  const sort = url.searchParams.get('sort')
  const order = sort === SORTS.oldest ? 'ASC' : 'DESC'
  const rows = await db.$queryRawUnsafe('SELECT * FROM posts WHERE author_id = $1 ORDER BY created_at ' + order, userId)
  return Response.json(rows)
}`],
  ['a guard taken from a factory by destructuring', `function makeAuth() {
  return {
    requireUser(request) {${TOKEN}
      if (!payload) throw new Error('Unauthorized')
      return payload
    },
  }
}
const { requireUser } = makeAuth()
export async function POST(request) {
  const me = requireUser(request)
  const { user_id, item_id } = await request.json()
  if (user_id !== me.userId) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
  return Response.json({})
}`],
  ['a guard declared second in one statement', `function guard(header) {
  return (request) => {
    const payload = verifyToken((request.headers.get(header) || '').replace(/^Bearer /i, ''))
    if (!payload) throw new Error('Unauthorized')
    return payload
  }
}
const HEADER = 'authorization', requireUser = guard(HEADER)
export async function POST(request) {
  const me = requireUser(request)
  const { user_id, item_id } = await request.json()
  if (user_id !== me.userId) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
  return Response.json({})
}`],
  ['a guard reached only through a spread', `async function authenticate(request) {${TOKEN}
  if (!payload) throw new Error('Unauthorized')
  return payload
}
const steps = [authenticate]
async function run(request, fn, ...checks) {
  let user = null
  for (const c of checks) user = await c(request)
  return fn(user)
}
export async function POST(request) {
  return run(request, async (me) => {
    const { user_id, item_id } = await request.json()
    if (user_id !== me.userId) return Response.json({ error: 'Forbidden' }, { status: 403 })
    await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
    return Response.json({})
  }, ...steps)
}`],
  ['every method handed to one function that verifies the token', `async function handle(request) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const { user_id } = await request.json()
  if (user_id !== payload.sub) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO pings (user_id) VALUES ($1)', user_id))
  return Response.json({})
}
export const POST = (request) => handle(request)
export const PUT = (request) => handle(request)`],
]

// The same shapes one step over: each still lets a request without a token choose.
const stillCaught: Array<[string, 'critical' | 'high', string]> = [
  ['the route param filter in code that can do more than its caller', 'high', `export async function GET(request, { params }) {
  const rows = await asService((tx) => tx.$queryRawUnsafe('SELECT * FROM messages'))
  return Response.json(rows.filter((r) => r.recipient_id === params.userId))
}`],
  ['a check made with some, which decides', 'high', `export async function POST(request) {
  const { user_id, booking_id } = await request.json()
  const owners = await db.$queryRawUnsafe('SELECT owner_id FROM items')
  if (!owners.some((o) => o.owner_id === user_id)) return Response.json({ error: 'Forbidden' }, { status: 403 })
  await asService((tx) => tx.$executeRawUnsafe('UPDATE bookings SET status = $1 WHERE id = $2', 'accepted', booking_id))
  return Response.json({})
}`],
  ['the request on the branch a missing token takes', 'critical', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  const target = payload?.role === 'admin' ? payload.userId : body.user_id
  await asService((tx) => tx.$executeRawUnsafe('UPDATE profiles SET verified = true WHERE user_id = $1', target))
  return Response.json({})
}`],
  ['a claim compared with undefined, which a missing token passes', 'critical', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  const target = payload?.role === undefined ? body.user_id : payload.userId
  await asService((tx) => tx.$executeRawUnsafe('UPDATE profiles SET verified = true WHERE user_id = $1', target))
  return Response.json({})
}`],
  ['a negated flag claim letting the request in', 'critical', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  let target = payload?.sub
  if (!payload?.isAdmin) target = body.user_id
  await asService((tx) => tx.$executeRawUnsafe('DELETE FROM sessions WHERE user_id = $1', target))
  return Response.json({})
}`],
  ['any token at all letting the request name the user', 'critical', `export async function POST(request) {${TOKEN}
  const body = await request.json()
  const target = payload ? body.user_id : payload?.sub
  await asService((tx) => tx.$executeRawUnsafe('UPDATE profiles SET verified = true WHERE user_id = $1', target))
  return Response.json({})
}`],
  // Review of #931: read module-wide, the neighbour's check excused these.
  ['a POST taking the user from the body beside a GET that verifies a token', 'high', `export async function GET(request) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const rows = await db.$queryRawUnsafe('SELECT * FROM bookings WHERE renter_id = $1', payload.sub)
  return Response.json(rows)
}
export async function POST(request) {
  const { user_id, item_id } = await request.json()
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
  return Response.json({}, { status: 201 })
}`],
  ['a POST falling back to the body beside a DELETE only the admin may call', 'critical', `export async function DELETE(request) {
  if (!isAdminRequest(request)) return Response.json({ error: 'Forbidden' }, { status: 403 })
  const { user_id } = await request.json()
  await asService((tx) => tx.$executeRawUnsafe('DELETE FROM profiles WHERE user_id = $1', user_id))
  return Response.json({})
}
export async function POST(request) {${TOKEN}
  const body = await request.json()
  const uid = payload?.sub || body.user_id
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id) VALUES ($1)', uid))
  return Response.json({})
}`],
  ['a reassignment beside a handler that consults the admin key', 'critical', `export async function PATCH(request) {
  const body = await request.json()
  const ownerId = isAdminRequest(request) ? body.owner_id : null
  await asService((tx) => tx.$executeRawUnsafe('UPDATE items SET owner_id = $1 WHERE id = $2', ownerId, body.id))
  return Response.json({})
}
export async function POST(request) {${TOKEN}
  const body = await request.json()
  let uid = body.user_id
  if (payload) uid = payload.sub
  await asService((tx) => tx.$executeRawUnsafe('DELETE FROM bookings WHERE renter_id = $1', uid))
  return Response.json({})
}`],
  // Review of #932: handlers exported by name in a list are handlers too.
  ['export { create as POST } beside a GET that verifies a token', 'high', `export async function GET(request) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  return Response.json([])
}
async function create(request) {
  const { user_id, item_id } = await request.json()
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
  return Response.json({})
}
export { create as POST }`],
  ['function POST, then export { POST }, beside a GET that verifies a token', 'high', `export async function GET(request) {${TOKEN}
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  return Response.json([])
}
async function POST(request) {
  const { user_id, item_id } = await request.json()
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
  return Response.json({})
}
export { POST }`],
  // Review of #932's units: what read module-wide caught, read per handler must too.
  ['a body user id into a write whose SQL is a top-level const', 'high', `const INSERT_BOOKING = 'INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)'
export async function POST(request) {
  const { user_id, item_id } = await request.json()
  await db.$executeRawUnsafe(INSERT_BOOKING, user_id, item_id)
  return Response.json({}, { status: 201 })
}`],
  ['a method exported from an object the audit cannot see as code', 'high', `export async function GET() {
  return Response.json([])
}
const handlers = {
  POST: async (request) => {
    const { user_id, item_id } = await request.json()
    await asService((tx) => tx.$executeRawUnsafe('INSERT INTO bookings (renter_id, item_id) VALUES ($1, $2)', user_id, item_id))
    return Response.json({})
  },
}
export const { POST } = handlers`],
  ['a module-level let set from the query in one handler and written as the service role in another', 'high', `let lastUser = null
export async function GET(request) {
  lastUser = new URL(request.url).searchParams.get('user_id')
  return Response.json({})
}
export async function POST(request) {
  await asService((tx) => tx.$executeRawUnsafe('INSERT INTO visits (user_id) VALUES ($1)', lastUser))
  return Response.json({})
}`],
]

describe('correct code is not flagged', () => {
  it.each(correct)('%s', (_label, code) => {
    expect(identity(route('f', IMPORTS + code))).toEqual([])
    expect(blocking(route('f', IMPORTS + code))).toEqual([])
  })

  it.each(stillCaught)('while one step over still is: %s', (_label, severity, code) => {
    expect(identity(route('f', IMPORTS + code)).map((f) => f.severity)).toEqual([severity])
  })

  it('a sandbox body: its ctx.db runs as the caller, so the identity checks do not apply', () => {
    const body = `const uid = event.data.user_id
await ctx.db.insert('bookings', { renter_id: uid, item_id: event.data.item_id })
return { ok: true }`
    expect(isRouteModuleFunction(body)).toBe(false)
    expect(findings({ name: 'f', code: body, triggerType: 'manual', routeModule: false })).toEqual([])
  })

  it('a function no request can call (a row trigger) draws nothing from these checks', () => {
    expect(findings({ name: 'f', code: IMPORTS + critical[0][1], triggerType: 'on_db_insert', routeModule: true })).toEqual([])
  })
})

// ── Backenly's own code ──────────────────────────────────────────────────────

describe("every template Backenly's own builder writes", () => {
  const KINDS = ['users', 'jobs', 'credits', 'subscriptions', 'projects', 'payments', 'audit_logs', 'orders', 'sales', 'sellers', 'products', 'inventory', 'transactions']
  const templates = new Map<string, string>()
  for (const t of KINDS) {
    for (const ep of generateDomainEndpoints(t, '00000000-0000-4000-8000-000000000000', KINDS, { includeSchemaEndpoint: true })) {
      templates.set(ep.name, ep.code)
    }
  }

  it('is a route module the audit reads, and there are dozens of them', () => {
    expect(templates.size).toBeGreaterThan(30)
    for (const code of templates.values()) expect(isRouteModuleFunction(code)).toBe(true)
  })

  it('draws no identity finding and nothing that stops a publish', () => {
    const drawn = [...templates].flatMap(([name, code]) => auditFunction(route(name, code)))
    expect(drawn.filter((f) => f.severity !== 'low')).toEqual([])
    expect(new Set(drawn.map((f) => f.category))).toEqual(new Set(['Raw Error Text Returned']))
  })
})

describe("the generator's contract", () => {
  let contract = ''
  beforeAll(async () => {
    contract = (await import('@/lib/ai/function-generator')).__ROUTE_MODULE_CONTRACT
  })

  // Each snippet is checked against the contract first, so the fixtures
  // follow the contract rather than a copy of it.
  const AUTH_GATE = [
    "const raw = request.headers.get('x-user-token') || request.headers.get('authorization') || ''",
    "const payload = verifyToken(raw.replace(/^Bearer /i, ''))",
    "if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })",
  ]
  const ADMIN_GATE = "if (!isAdminRequest(request)) return Response.json({ error: 'Forbidden' }, { status: 403 })"
  const SESSION = 'const { token, user } = await createSession(userId)'
  const RAW_ERROR = 'Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 })'

  it('holds the snippets these fixtures are made of', () => {
    for (const line of [...AUTH_GATE, ADMIN_GATE, SESSION, RAW_ERROR]) expect(contract).toContain(line)
  })

  // A Backenly session's claims are { userId, email, projectId, role } (lib/auth/end-user-session.ts):
  // there is no sub. Code that reads payload.sub gets undefined, and `payload.sub || body.user_id`
  // then takes the user from the body on every call, token or not.
  it('names the claim that holds the caller, and says there is no sub', () => {
    expect(contract).toContain("the caller's id is payload.userId. There is NO payload.sub.")
    expect(contract).toContain('never as a fallback')
  })

  // Review of #936: the rule is for auth-gated handlers. The contract's own sign-in and admin endpoints
  // name a user from the request by design, and a sentence without exceptions would gate them shut.
  it('keeps the rule to auth-gated handlers and names its two exceptions', () => {
    expect(contract).toContain('In an auth-gated handler, take the acting user from payload.userId only')
    expect(contract).toContain('an ADMIN-ONLY endpoint names the user it acts on, and a sign-in names the user it signs in')
    expect(contract).toContain('String(payload.userId)')
  })

  it('an auth-gated module made from it draws no identity finding', () => {
    const code = `${IMPORTS}export async function POST(request: Request, { params }: { params: { projectId: string } }) {
  ${AUTH_GATE.join('\n  ')}
  const { title } = await request.json()
  const rows = await db.$queryRawUnsafe(\`INSERT INTO "workspace_\${params.projectId}"."posts" (title, user_id) VALUES ($1, $2) RETURNING *\`, title, payload.userId)
  return Response.json(rows[0], { status: 201 })
}`
    expect(identity(route('f', code))).toEqual([])
  })

  it('an admin module that takes the user it acts on from the body draws none', () => {
    const code = `${IMPORTS}export async function POST(request: Request) {
  ${ADMIN_GATE}
  const { userId } = await request.json()
  await db.$executeRawUnsafe('UPDATE users SET role = $1 WHERE id = $2', 'admin', userId)
  return Response.json({ ok: true })
}`
    expect(identity(route('f', code))).toEqual([])
  })

  it('a sign-in after its own proof draws none', () => {
    const code = `${IMPORTS}export async function POST(request: Request) {
  const { userId, otp } = await request.json()
  const [row] = await db.$queryRawUnsafe('SELECT otp FROM otps WHERE user_id = $1', userId)
  if (!row || row.otp !== otp) return Response.json({ error: 'Wrong code' }, { status: 401 })
  ${SESSION}
  return Response.json({ token, user })
}`
    expect(identity(route('f', code))).toEqual([])
  })

  it('its "surface real errors" line is the one thing that draws an advisory: the raw-error finding, low', () => {
    const code = `${IMPORTS}export async function GET(request: Request) {
  try {
    const rows = await db.$queryRawUnsafe('SELECT 1')
    return Response.json(rows)
  } catch (err) {
    return ${RAW_ERROR}
  }
}`
    expect(auditFunction(route('f', code))).toEqual([
      expect.objectContaining({ severity: 'low', category: 'Raw Error Text Returned' }),
    ])
  })
})

describe('the examples in the agent docs (public/docs/agents/functions.md)', () => {
  const doc = fs.readFileSync(path.join(process.cwd(), 'public/docs/agents/functions.md'), 'utf8')
  const blocks = [...doc.matchAll(/```(ts|js)\r?\n([\s\S]*?)```/g)].map((b) => ({ lang: b[1], code: b[2] }))

  it('are a route module and a sandbox body', () => {
    expect(blocks.map((b) => isRouteModuleFunction(b.code))).toEqual([true, false])
  })

  it('draw no finding at all', () => {
    for (const b of blocks) {
      const fn: AuditedFunction = { name: 'doc', code: b.code, triggerType: 'manual', routeModule: isRouteModuleFunction(b.code) }
      expect(auditFunction(fn)).toEqual([])
    }
  })
})

// ── The raw error advisory ───────────────────────────────────────────────────

describe('returning the error’s own text', () => {
  const catching = (ret: string) => `${IMPORTS}export async function POST(request) {
  try {
    await db.$executeRawUnsafe('INSERT INTO t (a) VALUES ($1)', 1)
    return Response.json({ ok: true })
  } catch (e) {
    ${ret}
  }
}`

  it.each([
    "return Response.json({ error: e.message }, { status: 400 })",
    "return Response.json({ error: 'Booking failed', detail: e?.message }, { status: 500 })",
    'return Response.json({ error: String(e) }, { status: 500 })',
    'return new Response(`failed: ${e}`, { status: 500 })',
  ])('is a low advisory: %s', (ret) => {
    expect(findings(route('f', catching(ret)))).toEqual([
      expect.objectContaining({ severity: 'low', category: 'Raw Error Text Returned' }),
    ])
  })

  it.each([
    "return Response.json({ error: 'Could not save the booking' }, { status: 500 })",
    "console.error(e)\n    return Response.json({ error: 'Could not save the booking', code: e.code }, { status: 500 })",
  ])('is not flagged when the answer is the function’s own words: %s', (ret) => {
    expect(findings(route('f', catching(ret)))).toEqual([])
  })

  it('in a sandbox body as well', () => {
    const body = `try {\n  await ctx.db.insert('t', { a: 1 })\n} catch (err) {\n  return { error: err.message }\n}`
    expect(findings({ name: 'f', code: body, triggerType: 'manual', routeModule: false })).toEqual([
      expect.objectContaining({ severity: 'low' }),
    ])
  })
})

describe('the audit counts what it reads', () => {
  it('says functions, which are what it audits', () => {
    expect(functionsLabel(1)).toBe('1 function')
    expect(functionsLabel(35)).toBe('35 functions')
  })
})
