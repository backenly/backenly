// A route module written as public/docs/agents/functions.md and Backenly's own
// builder write one, using everything '@backenly/functions' gives it.
// test/package.test.mjs typechecks it as a project that installed the package.
import { db, asService, verifyToken, isAdminRequest, createSession } from '@backenly/functions'

export async function POST(request: Request) {
  const { title } = await request.json()
  const rows = await db.$queryRawUnsafe('SELECT id FROM posts WHERE title = $1', title)
  return Response.json({ rows })
}

export async function GET(request: Request, { params }: { params: { projectId: string } }) {
  const raw = request.headers.get('x-user-token') || request.headers.get('authorization') || ''
  const payload = verifyToken(raw.replace(/^Bearer /i, ''))
  if (!payload) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  const userId: string | number = payload.userId
  const mine = await db.$queryRaw<{ id: number; body: string }[]>`SELECT id, body FROM notes WHERE owner = ${String(userId)}`
  const [{ n }] = await db.$queryRawUnsafe<{ n: bigint }[]>('SELECT count(*) AS n FROM notes')
  return Response.json({
    projectId: params.projectId,
    notes: mine.map((note) => note.body),
    count: Number(n),
    email: payload.email,
    role: payload.role,
    expires: new Date(payload.exp * 1000).toISOString(),
  })
}

export async function PUT(request: Request) {
  if (!isAdminRequest(request)) return Response.json({ error: 'Forbidden' }, { status: 403 })
  const changed: number = await db.$executeRawUnsafe('UPDATE notes SET body = $1 WHERE id = $2', 'edited', 1)
  const order = await asService(async (tx) => {
    const [product] = await tx.$queryRawUnsafe('SELECT id, stock FROM products WHERE id = $1 FOR UPDATE', 'p1')
    await tx.$executeRaw`UPDATE products SET stock = stock - 1 WHERE id = ${product.id}`
    return { productId: String(product.id) }
  })
  const inserted = await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('INSERT INTO notes (body) VALUES ($1)', 'first')
    return tx.$queryRawUnsafe('SELECT id FROM notes ORDER BY id DESC LIMIT 1')
  })
  return Response.json({ changed, productId: order.productId, inserted: inserted.length })
}

export async function PATCH(request: Request) {
  const { userId } = (await request.json()) as { userId: string }
  const { token, user } = await createSession(userId)
  const name: string | null = user.name
  return Response.json({ token, id: user.id, email: user.email, name, role: user.role })
}
