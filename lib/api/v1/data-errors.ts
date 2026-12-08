/**
 * What a v1 data request answers when it asked for something its table cannot
 * take: a value its column cannot read, a missing required value, a duplicate
 * of a unique one, a reference to a row that does not exist, a column or a
 * filter that is not there. Those are the caller's to correct, so they answer
 * 400 or 409 with the column and what it expects, the statuses the /db data
 * plane gives the same errors (lib/postgrest/translate.ts). Both servers
 * answered every one of them 500 "Failed to …".
 *
 * A write the table's row-level security or grants refuse (PostgreSQL 42501)
 * answers as /db and /api/v2 answer it (lib/postgrest/translate.ts): 401 with
 * how to sign in for a caller with no signed-in user, 403 for any other. It
 * answered 500 "Failed to insert data", and each one counted against the
 * project's error rate (production audit 2026-12-05, D5).
 *
 * Anything else is null: a fault on this side, answered as before.
 */

import { explainDbError, type QueryContext } from '@/lib/db/query-errors'
import { ANONYMOUS_REFUSAL } from '@/lib/postgrest/translate'
import { FilterError } from './where'

/** SQLSTATEs that mean the request asked for something its table cannot take. */
const REFUSED: Record<string, 400 | 409> = {
  '22P02': 400, // a value its column's type cannot read
  '22007': 400, // a malformed date or time
  '22008': 400, // a date or time out of range
  '22003': 400, // a number out of the column's range
  '22001': 400, // text longer than the column allows
  '42804': 400, // a value of another type than the column's
  '42703': 400, // no such column
  '23502': 400, // a required column left empty
  '23514': 400, // a value the column's check does not allow
  '23505': 409, // a duplicate of a unique value
  '23503': 409, // a reference to a row that does not exist
}

export interface DataRequestRefusal {
  status: 400 | 401 | 403 | 409
  code: 'VALIDATION_ERROR' | 'CONFLICT' | 'UNAUTHORIZED' | 'FORBIDDEN'
  message: string
  details?: { column?: string; expected?: string; example?: string }
}

/** Who made the request, as far as a refusal's status depends on it. */
export interface DataCaller {
  /** No service-role key and no signed-in end user. */
  anonymous: boolean
}

/** The words /db gives a refusal of a caller who is signed in or holds a server key. */
export const NOT_AUTHORIZED = 'Not authorized to perform this operation'

/**
 * @param context what was bound (TypedParams.context), so a refusal can name
 *                the column PostgreSQL left out.
 * @param caller  who asked, so a refusal by row-level security answers 401 or
 *                403. Unknown is answered 403: signing in is never offered as
 *                the fix unless the request was anonymous.
 */
export function refusedDataRequest(error: unknown, context?: QueryContext, caller?: DataCaller): DataRequestRefusal | null {
  if (error instanceof FilterError) {
    return {
      status: 400,
      code: 'VALIDATION_ERROR',
      message: error.message,
      ...(error.column ? { details: { column: error.column } } : {}),
    }
  }

  const { structured } = explainDbError(error, context)
  // PostgreSQL's own message names the table, possibly not the one the caller
  // asked for, so it is never passed on.
  if (structured.code === '42501') {
    return caller?.anonymous
      ? { status: 401, code: 'UNAUTHORIZED', message: ANONYMOUS_REFUSAL }
      : { status: 403, code: 'FORBIDDEN', message: NOT_AUTHORIZED }
  }
  const status = REFUSED[structured.code]
  if (!status) return null

  const details: DataRequestRefusal['details'] = {}
  if (structured.column) details.column = structured.column
  if (structured.expected) details.expected = structured.expected
  if (structured.example) details.example = structured.example
  return {
    status,
    code: status === 409 ? 'CONFLICT' : 'VALIDATION_ERROR',
    message: structured.message,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  }
}
