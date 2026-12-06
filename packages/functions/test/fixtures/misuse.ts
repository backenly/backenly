// Each export below is a mistake the types must refuse. test/package.test.mjs
// expects exactly these three errors, one per line.
import { db, verifyToken } from '@backenly/functions'

const payload = verifyToken('token')
export const sub: string = payload!.sub
export const unchecked = verifyToken('token').userId
export const batched = db.$transaction([db.$queryRawUnsafe('SELECT 1')])
