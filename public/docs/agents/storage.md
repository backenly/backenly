# Storage

Index: https://backenly.com/llms.txt

Buckets and files, with per-project quotas and content-type validation. Every bucket carries one enforced access policy — `public_read`, `cdn_cacheable`, `private` (the default) or `owner_only` (each object readable only by the end user who uploaded it) — set with `set_policy`; `set_public` is the two-state shorthand. Self-hosters can use local disk or any S3-compatible provider.

## Actions

<!-- generated:actions:storage by scripts/generate-agent-docs.ts from lib/mcp/domains.ts; do not edit -->
Call as `storage { action: "<action>", … }`.

| Action | What it does | Needs | Read-only key | Approval |
| --- | --- | --- | --- | --- |
| `create_bucket` | a new bucket, private unless isPublic; only your server uploads into it unless uploads is signed_in or listed:<table>.<column> | `bucketName` | no | no |
| `set_public` | make a bucket public or private (shorthand for the public_read / private policies) | `bucketName`, `isPublic` | no | no |
| `set_policy` | set the enforced access policy: public_read, cdn_cacheable, private or owner_only | `bucketName`, `policy` | no | no |
| `set_uploads` | who may upload into a bucket: signed_in (any signed-in user of the app), listed:<table>.<column> (only the users with a row in that table, such as listed:admins.user_id) or server_only (only your server, with a service-role key) | `bucketName`, `uploads` | no | no |
| `set_file_rules` | which files a bucket takes: allowedTypes and maxFileSizeMb | `bucketName` | no | no |
| `list_buckets` | every bucket with its visibility and who may upload | nothing | yes | no |
| `list_files` | the files in one bucket | `bucketName` | yes | no |
| `signed_url` | a time-limited download link for one file | `bucketName`, `path` | yes | no |
| `delete_file` | remove one file | `bucketName`, `path` | no | waits for a human |
| `delete_bucket` | remove a bucket and everything in it | `bucketName` | no | waits for a human |
<!-- end generated -->

Uploads happen from the app, through the SDK (`backend.storage.upload(file)`) or the runtime API, not from an agent tool.

## Who may upload

A bucket says who may upload into it, and a service-role key may under every rule:

- `server_only` (what a bucket you create takes, unless you ask for another rule): only your server, with a service-role key. The project's team can still upload from the console.
- `signed_in`: any signed-in user of the app. For what users send, such as profile photos and attachments.
- `listed:<table>.<column>`: only the signed-in users who have a row in that table of the project, their id in that column. For what some users publish from the app itself, such as admins adding product photos: `storage { action: "set_uploads", bucketName: "product-photos", uploads: "listed:admins.user_id" }`. The table and column must exist when the rule is set. The user is looked up at every upload, so removing their row stops their next one. The list is only as closed as its table: give that table row-level security that keeps the app's users from adding a row for themselves. Anyone else is answered 403 `UPLOADS_LISTED_ONLY`, and 403 `UPLOADS_LIST_MISSING` if the table or column has since been dropped or renamed.

Under every rule a user changes only the files they uploaded. Who may read the files is the access policy above, set separately.

An upload that names no bucket, as the SDK's `backend.storage.upload(file)` does unless told, goes to a bucket named `default`. The first such upload creates it: private, `signed_in` uploads, and files up to 10 MB of `.jpg .jpeg .png .gif .webp .pdf .txt .csv`. It is a bucket like any other: `list_buckets` shows it, and `set_uploads`, `set_policy`, `set_file_rules` and the console change it.

## Which files a bucket takes

A bucket made without saying takes files up to 10 MB of `.jpg .jpeg .png .gif .webp .pdf .txt .csv`. Set other rules when you create it, or later with `storage { action: "set_file_rules", bucketName, allowedTypes, maxFileSizeMb }`. `allowedTypes` are MIME types, `image/*` for a family and `[]` for any type; setting them also empties the bucket's list of extensions, so the types decide. `maxFileSizeMb` is up to 2048; a file sent through `/storage/upload` carries at most 100 MB whatever the bucket allows, and larger files go as multipart or signed uploads. Executable files are refused whatever the rules say, and so is a file whose extension claims another type. `list_buckets` shows each bucket's rules. A file over its bucket's size is answered 413 `FILE_TOO_LARGE`; a full storage quota, which is the plan's, 413 `PLAN_LIMIT_EXCEEDED`.

## Files

`signed_url` gives a time-limited download link for one file in a private bucket. Deleting a file or a bucket waits for a human; a deleted bucket takes everything in it.

From the app, `GET /api/v1/{projectId}/storage/files?bucket=<name>` lists the bucket's stored files the caller may read, newest first. `prefix` is the start of the name, exactly (a folder: `prefix=photos/`); `limit` is 1 to 1000 (100 when absent, more is read as 1000) and `offset` 0 or more, and anything else is answered 400; `meta.total` counts every match across pages. An upload that was never finished is not listed, here or by `list_files`.

## Links, names and records from the app's server

Relative to `https://backenly.com/api/v1/{projectId}`:

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/storage/files/{fileId}?expiresIn=60` | the file and a link to it; a private file's link lasts `expiresIn` seconds (10 to 604800, an hour when absent) and the answer says when it ends (`expiresAt`). Longer than an hour only for a service-role key or the file's uploader; anyone may ask for a shorter one. Files kept on the server's own disk get the whole range; on S3 storage, Backenly Cloud included, a link lasts at most 24 hours. On Backenly Cloud a project in the home region gets a CDN link for the time asked, and a project kept in another region an S3 link, which also ends when the server credentials that signed it expire, if that is sooner, as any S3 link signed by an IAM role does. `expiresAt` is when the link really ends; a public file's address has none |
| POST | `/storage/sign` | `{ fileIds }` or `{ bucket, paths }`, with `expiresIn`: up to 100 links at once, each `{ fileId, path, signedUrl, expiresAt }` or `{ …, error }`. `paths` are file names, as every upload answers them in `name`. A service-role key only |
| POST | `/storage/upload` | form fields `file`, `bucket`, `path`; with `exact=true` the file is stored under exactly `path` (folders with `/`) and refused 409 (`code` `CONFLICT`, `details.reason` `FILE_EXISTS`) if another file holds that name or is being uploaded to it, never renamed or replaced. Without it, a name another file holds gets a number (`photo_1.png`). The answer's `name` is the name the file got; its `path` is the storage key. Header `x-amz-checksum-sha256` (base64) is checked against the bytes; every upload records the SHA-256 of what it stored |
| POST | `/storage/signed-upload` | `{ filename, contentType, contentLength, bucket, path?, exact?, checksumSha256? }`: with `exact`, the name (`path` + `/` + `filename`) is claimed when the link is made, so a second signer for it gets 409 at once. With `checksumSha256`, the PUT must send it as `x-amz-checksum-sha256` (listed in the answer's `headers`) and S3 refuses other bytes. Then `POST /storage/confirm-upload { fileId }`, which checks the object is there, records its size, ETag and SHA-256, and refuses (409, removing the object) an upload whose claim ran out while another took the name |
| POST | `/storage/upload-multipart?action=initiate` | `{ …, exact? }`: the same claim for a multipart upload, held until it completes or is aborted (a day at most). Each part is `PUT ?action=upload&uploadId=…&partNumber=N&totalParts=T`, at most 10 MiB; on S3 every part but the last must be at least 5 MiB, and a smaller one is refused 400 `PART_TOO_SMALL`. Then `POST ?action=complete&uploadId=…&totalParts=T` with `{ parts: [{ partNumber, etag }] }` |

A bucket whose overwrite rule is `deny` treats every upload as `exact`, on every one of these paths.

A file's name is kept as sent, in any script, with folders separated by `/`: `path` on `/storage/upload`, `path` + `/` + `filename` on `/storage/signed-upload`, `filename` on a multipart upload. Leading slashes are dropped. A name with an empty, `.` or `..` part, a backslash or a control character is refused with 400 (`details.reason` `INVALID_OBJECT_NAME`).

A project whose security its own migrations manage also keeps a record of every file in its own schema, `storage_objects` (`id`, `bucket_id`, `bucket_name`, `path`, `size`, `mime_type`, `checksum_sha256`, `etag`, `version`, `uploaded_by`, `created_at`, `updated_at`, `deleted_at`, `metadata`), written before an upload reports success, updated on delete and restore, removed with the file, and reconciled with Backenly's own records by the daily storage sweep. It has row-level security on and is closed to the API roles; the project's owner role, which owns the functions you create over the read-write connection, may read it and lock a row (`SELECT … FOR UPDATE` in a `SECURITY DEFINER` function that publishes a file) and change a row's `metadata`. Backenly marks its table with the comment `backenly:storage_objects`. If your schema already has a table of that name of your own, Backenly never writes to it or reconciles it, and keeps no record until you rename it; your table appears in the change history like any other.

Patterns:

- **Guarded uploads**: set the bucket's uploads to `server_only`. The app's own function or RPC checks whatever it must (a reservation, a live session), then asks for `/storage/signed-upload` with `exact: true` and the exact name, and hands the link to the client.
- **Short review links**: the server checks the reviewer may see a submission, then signs its files with `/storage/sign` and `expiresIn: 60`.
