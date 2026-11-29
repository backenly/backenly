/**
 * THE LIST A BUCKET'S UPLOADERS ARE LOOKED UP IN
 * ==============================================
 *
 * A bucket whose uploads are `listed:<table>.<column>` takes them only from the
 * signed-in end users who have a row in that table of the project, their id in
 * that column (lib/storage/upload-access.ts). This is the lookup, and the check
 * made when the rule is set.
 *
 * ── Asked as the project, not as the user ───────────────────────────────────
 *
 * The lookup runs with the service role's row-level security context
 * (queryWorkspaceAsOwner). The list is usually a table the app's users may not
 * read (who the admins are), and every workspace table has FORCE ROW LEVEL
 * SECURITY, so the same query asked as nobody finds no row and refuses every
 * admin. Only "has a row" or "has none" leaves here, and only about the user
 * who is uploading.
 *
 * ── A list that is not there ────────────────────────────────────────────────
 *
 * The table can be dropped, or the column renamed, after the rule was set. The
 * lookup then says `list_missing`, and the upload is refused in words that say
 * so: nobody is let in on a list that is not there. Any other failure (the
 * database could not be reached) is thrown, and the caller answers "try again"
 * instead of deciding either way.
 */

import { queryWorkspace, queryWorkspaceAsOwner, resolveWorkspaceSchema } from '@/lib/services/workspace-pool'
import { isListName, type UploadList } from './upload-access'

export type ListAnswer = 'listed' | 'not_listed' | 'list_missing'

const UNDEFINED_TABLE = '42P01'
const UNDEFINED_COLUMN = '42703'

/** Every workspace schema name the platform gives: letters, digits, `_` and `-`. */
const PLAIN_SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/

/**
 * `"schema"."table"` and `"column"` for the one statement that names them. All
 * three are plain names, checked here again, so quoting them is all it takes.
 */
function quotedList(schema: string, list: UploadList): { table: string; column: string } {
  if (!PLAIN_SCHEMA_NAME.test(schema) || !isListName(list.table) || !isListName(list.column)) {
    throw new Error('The upload list is not named with plain identifiers, so no query was sent.')
  }
  return { table: `"${schema}"."${list.table}"`, column: `"${list.column}"` }
}

/**
 * Whether this end user has a row in the list. The id is compared as text, so
 * a list that keeps it as uuid, as text or as the integer of an older users
 * table all match the same way.
 */
export async function isListedUploader(projectId: string, list: UploadList, endUserId: string): Promise<ListAnswer> {
  const q = quotedList(await resolveWorkspaceSchema(projectId), list)
  try {
    const rows = await queryWorkspaceAsOwner(
      projectId,
      `SELECT 1 AS listed FROM ${q.table} WHERE ${q.column}::text = $1 LIMIT 1`,
      [endUserId],
    )
    return rows.length > 0 ? 'listed' : 'not_listed'
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (code === UNDEFINED_TABLE || code === UNDEFINED_COLUMN) return 'list_missing'
    throw err
  }
}

export type ListCheck = { ok: true } | { ok: false; reason: 'no_table' | 'no_column' }

/**
 * Whether the project has the table and the column a rule is about to name,
 * read from its catalog. Asked when the rule is set, so a rule naming a list
 * that is not there is refused then, rather than refusing every upload later.
 */
export async function checkUploadList(projectId: string, list: UploadList): Promise<ListCheck> {
  const schema = await resolveWorkspaceSchema(projectId)
  const rows = await queryWorkspace<{ has_column: boolean }>(
    projectId,
    `SELECT EXISTS (
              SELECT 1 FROM pg_attribute a
               WHERE a.attrelid = c.oid AND a.attname = $3 AND a.attnum > 0 AND NOT a.attisdropped) AS has_column
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
    [schema, list.table, list.column],
  )
  if (rows.length === 0) return { ok: false, reason: 'no_table' }
  return rows[0].has_column === true ? { ok: true } : { ok: false, reason: 'no_column' }
}

/** What a rule naming a list that is not there is refused with, when it is set. */
export function listCheckRefusal(list: UploadList, reason: 'no_table' | 'no_column'): string {
  return reason === 'no_table'
    ? `This project has no table "${list.table}". Create it first, with a column that holds the id of each user who may upload, then set the rule again.`
    : `Table "${list.table}" has no column "${list.column}". Name the column that holds the id of each user who may upload, as listed:${list.table}.<column>.`
}
