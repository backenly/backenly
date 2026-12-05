/**
 * A FILE'S NAME IN AN HTTP HEADER
 * ===============================
 *
 * A file's name is the app's own words, in any script: `résumé.pdf`,
 * `日本.png`. Two places put it into a header, where only ASCII travels
 * safely.
 *
 * S3 user metadata is sent as `x-amz-meta-*` request headers. Node refuses a
 * header value with a character above U+00FF (ERR_INVALID_CHAR) and sends one
 * from U+0080 to U+00FF as a single Latin-1 byte, not the UTF-8 the request
 * was signed over, so S3 refuses the signature. Either way the upload failed
 * with a 500 for any name with an accent or another script (production audit,
 * 2026-12-05, S1). Amazon's guidance is US-ASCII for metadata sent over REST
 * (https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingMetadata.html).
 * The name is percent-encoded there, which every S3-compatible store keeps as
 * it is, and decodeURIComponent reads back.
 *
 * A download names the file it saves in Content-Disposition. RFC 6266 gives
 * a name in any script as `filename*` (RFC 8187: UTF-8, percent-encoded),
 * after a plain ASCII `filename` for clients that read only that one. The
 * percent-encoded name used to sit in `filename`, which browsers other than
 * Chrome save literally (`caf%C3%A9.png`).
 */

/**
 * The most bytes the encoded name may take in an object's metadata. S3 holds
 * all of an object's user metadata to 2 KB; the ids beside the name take
 * under 200 bytes. A longer name is left out: the database keeps it.
 */
const MAX_METADATA_NAME_BYTES = 1024

/** The file's name as S3 metadata takes it: percent-encoded, or undefined when it would not fit. */
export function metadataName(name: string): string | undefined {
  const encoded = encodeURIComponent(name)
  return encoded.length <= MAX_METADATA_NAME_BYTES ? encoded : undefined
}

/** RFC 8187's attr-char: what may stand unencoded in an ext-value. */
function rfc8187(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * Content-Disposition for downloading a file under its own name: its last
 * segment (a name's folders cannot be part of a saved file's name), as an
 * ASCII `filename` and, exactly, as `filename*`.
 */
export function attachmentDisposition(name: string): string {
  const base = name.split('/').filter(Boolean).pop() || 'download'
  // Printable ASCII only, without the characters a quoted-string or a
  // percent-decoding client would read as something else.
  const fallback = base.replace(/[^\x20-\x7e]|["\\%]/g, '_')
  return `attachment; filename="${fallback}"; filename*=UTF-8''${rfc8187(base)}`
}
