/**
 * WHAT A FILE'S NAME MAY BE
 * =========================
 *
 * A stored file is found by its name in its bucket: the folders and file name
 * the app gave it, separated by "/" (storage_files.name). Each upload path
 * used to decide on its own what that name was. The form upload stored any
 * string, `../../photo.png` included; the signed and multipart uploads
 * replaced every character outside A-Z, a-z, 0-9, ".", "_" and "-" with "_"
 * and dropped the folder, so `qa/u1` + `my photo é.png` became
 * `my_photo__.png`, which a listing of `qa/` never found (production audit,
 * 2026-12-05, S3 and S7).
 *
 * One rule now, for every path. A name is kept exactly as given, in any
 * script, except that leading slashes are dropped (as `exact` names always
 * were). It is refused (400 INVALID_OBJECT_NAME) when it could not be read
 * back as the folders and name it seems to be: an empty name or folder, a "."
 * or ".." folder, a backslash, a control character, or a character that
 * reorders how text is shown. Supabase Storage refuses backslashes and control
 * characters too (`VALID_OBJECT_KEY` in supabase/storage src/storage/limits.ts);
 * unlike it, a name here may be in any script.
 *
 * The bytes never go to a key made from the name: every storage key has a
 * random part of its own, and a key carries at most the name's extension,
 * read from its last part (storageKeyExtension).
 *
 * An `exact` upload keeps its stricter rule (exactObjectName in
 * lib/storage/object-claims.ts): a name an app derives from the content.
 */
import { UploadRejectedError } from '@/lib/storage/upload-policy'

/** The longest name, in characters, as `exact` names have always been held to. */
export const MAX_OBJECT_NAME_LENGTH = 1024

/** C0 and C1 control characters, DEL, and the bidirectional embedding, override and isolate controls. */
const UNREADABLE = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/

/**
 * The name a file is stored under, or why it cannot be one. Leading slashes
 * are dropped; nothing else is changed.
 */
export function objectName(raw: unknown): string | UploadRejectedError {
  const name = typeof raw === 'string' ? raw.replace(/^\/+/, '') : ''
  const refuse = (why: string) =>
    new UploadRejectedError(
      'INVALID_OBJECT_NAME',
      `${why} A file name is folders and a name separated by "/": no empty, "." or ".." part, no backslash, ` +
        `no control characters, at most ${MAX_OBJECT_NAME_LENGTH.toLocaleString('en-US')} characters.`,
    )
  if (!name) return refuse('The file name is empty.')
  if (name.length > MAX_OBJECT_NAME_LENGTH) return refuse(`The file name is ${name.length.toLocaleString('en-US')} characters long.`)
  if (name.includes('\\')) return refuse('The file name has a backslash.')
  if (UNREADABLE.test(name)) return refuse('The file name has a control character.')
  const parts = name.split('/')
  if (parts.some((p) => p === '')) return refuse('The file name has an empty folder, or ends with "/".')
  if (parts.some((p) => p === '.' || p === '..')) return refuse('The file name has a "." or ".." folder.')
  return name
}

/** The file name without its folders. */
export function baseNameOf(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1)
}

/**
 * `name` with `suffix` added before its extension, folders kept: a name an
 * upload takes when another file holds `name` (`photos/me.png` →
 * `photos/me_1.png`). The extension is read from the last part only, and its
 * case is kept.
 */
export function nameWithSuffix(name: string, suffix: string): string {
  const base = baseNameOf(name)
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot) : ''
  return `${name.slice(0, name.length - ext.length)}${suffix}${ext}`
}

/**
 * The extension a storage key may carry for this name: from its last part,
 * lower-case, letters and digits only, or none. The folders of a name never
 * reach a key.
 */
export function storageKeyExtension(name: string): string {
  const base = baseNameOf(name)
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return ''
  const ext = base.slice(dot).toLowerCase()
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ''
}

/** A file name as a storage key's last part takes it: A-Z, a-z, 0-9, ".", "_" and "-" only. */
export function storageKeyName(name: string): string {
  return baseNameOf(name).replace(/[^a-zA-Z0-9._-]/g, '_') || 'file'
}
