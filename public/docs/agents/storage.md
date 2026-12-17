# Storage

Index: https://backenly.com/llms.txt

Buckets and files, with per-project quotas and content-type validation. Every bucket carries one enforced access policy — `public_read`, `cdn_cacheable`, `private` (the default), `owner_only` (each object readable only by the end user who uploaded it) or, on a project whose security its own migrations manage, `policies` (its own row-level security decides, see Storage policies in SQL) — set with `set_policy`; `set_public` is the two-state shorthand. Self-hosters can use local disk or any S3-compatible provider.

## Actions

<!-- generated:actions:storage by scripts/generate-agent-docs.ts from lib/mcp/domains.ts; do not edit -->
Call as `storage { action: "<action>", … }`.

| Action | What it does | Needs | Read-only key | Approval |
| --- | --- | --- | --- | --- |
| `create_bucket` | a new bucket, private unless isPublic; only your server uploads into it unless uploads is signed_in or listed:<table>.<column> | `bucketName` | no | no |
| `set_public` | make a bucket public or private (shorthand for the public_read / private policies) | `bucketName`, `isPublic` | no | no |
| `set_policy` | set the enforced access policy: public_read, cdn_cacheable, private, owner_only or policies (your SQL policies on storage_objects) | `bucketName`, `policy` | no | no |
| `set_uploads` | who may upload into a bucket: signed_in (any signed-in user of the app), listed:<table>.<column> (only the users with a row in that table, such as listed:admins.user_id), server_only (only your server, with a service-role key) or policies (your SQL policies on storage_objects) | `bucketName`, `uploads` | no | no |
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
- `policies`, on a project whose security its own migrations manage: its own policies on `storage_objects` decide each upload and each delete (see Storage policies in SQL).

Under every other rule a user changes only the files they uploaded. Who may read the files is the access policy above, set separately.

An upload that names no bucket, as the SDK's `backend.storage.upload(file)` does unless told, goes to a bucket named `default`. The first such upload creates it: private, `signed_in` uploads, and files up to 10 MB of `.jpg .jpeg .png .gif .webp .pdf .txt .csv`. It is a bucket like any other: `list_buckets` shows it, and `set_uploads`, `set_policy`, `set_file_rules` and the console change it.

## Which files a bucket takes

A bucket made without saying takes files up to 10 MB of `.jpg .jpeg .png .gif .webp .pdf .txt .csv`. Set other rules when you create it, or later with `storage { action: "set_file_rules", bucketName, allowedTypes, maxFileSizeMb }`. `allowedTypes` are MIME types, `image/*` for a family and `[]` for any type; setting them also empties the bucket's list of extensions, so the types decide. `maxFileSizeMb` is up to 2048; a file sent through `/storage/upload` carries at most 100 MB whatever the bucket allows, and larger files go as multipart or signed uploads. Executable files are refused whatever the rules say, and so is a file whose extension claims another type. `list_buckets` shows each bucket's rules. A file over its bucket's size is answered 413 `FILE_TOO_LARGE`; a full storage quota, which is the plan's, 413 `PLAN_LIMIT_EXCEEDED`.

## Files

`signed_url` gives a time-limited download link for one file in a private bucket. Deleting a file or a bucket waits for a human; a deleted bucket takes everything in it.

From the app, `GET /api/v1/{projectId}/storage/files?bucket=<name>` lists the bucket's stored files the caller may read, newest first. `prefix` is the start of the name, exactly (a folder: `prefix=photos/`); `limit` is 1 to 1000 (100 when absent, more is read as 1000) and `offset` 0 or more, and anything else is answered 400; `meta.total` counts every match across pages. An upload that was never finished is not listed, here or by `list_files`.

## Storage policies in SQL

On a project whose security its own migrations manage (Settings, Security), row-level security it writes on `storage_objects` can decide a bucket's reads, its uploads and deletes, or both: `storage { action: "set_policy", bucketName: "photos", policy: "policies" }` and `storage { action: "set_uploads", bucketName: "photos", uploads: "policies" }`. Until it has a policy, no user can do either. The app's server (a service-role key) and the project's team are not asked.

| What the app does | What is asked on `storage_objects` |
| --- | --- |
| reads a file, gets its link, lists the bucket | `SELECT` |
| uploads a file | `INSERT`, on the row the upload would make |
| uploads over a file, in a bucket that replaces files of the same name | `INSERT`, then `UPDATE` and `SELECT` on the file it replaces, changed to what it becomes: its new `size`, `mime_type`, `checksum_sha256` and `uploaded_by` |
| deletes a file | `DELETE` and `SELECT` |

```sql
CREATE POLICY "Own folder" ON storage_objects FOR INSERT TO authenticated
  WITH CHECK (bucket_name = 'photos' AND (storage.foldername(path))[1] = auth.uid()::text);
CREATE POLICY "Own files" ON storage_objects FOR SELECT TO authenticated
  USING (bucket_name = 'photos' AND uploaded_by = auth.uid()::text);
```

A policy written for a supabase-js app changes these names:

| There | Here |
| --- | --- |
| `storage.objects` | `storage_objects` |
| `bucket_id = 'photos'` | `bucket_name = 'photos'` |
| `name` | `path` |
| `owner`, `owner_id` | `uploaded_by`, which is text: `uploaded_by = auth.uid()::text` |
| `metadata ->> 'size'`, `metadata ->> 'mimetype'` | `size`, `mime_type` |
| `storage.foldername(name)`, `storage.filename(name)`, `storage.extension(name)` | the same functions, given `path` |

How it behaves:

- A policy is asked as the caller, through the project's own REST data plane, so `auth.uid()`, `auth.jwt()` and `backenly_session_is_live()` answer in it as in any other. A table it reads needs a `SELECT` grant for the caller's role, or a `SECURITY DEFINER` function around it.
- An upload is tried in the database and taken back, so the project's own triggers and constraints on `storage_objects` are asked too, and nothing they do then is kept. The file is stored after, and its row written once, by Backenly: a trigger that needs the user reads `NEW.uploaded_by`, because `auth.uid()` is null for that write.
- A file is stored under the name the policy was asked about. One that is taken is refused, 409 `CONFLICT` with `details.reason` `FILE_EXISTS`, never numbered as in other buckets. In a bucket that replaces files of the same name, `/storage/upload` replaces it and a signed or multipart upload is still refused.
- It is asked about the row the file will have. On `/storage/upload` that is the file as it is stored, after any image processing, with its SHA-256. On the other paths it is asked again at each step: before a link to upload with is signed and at `confirm-upload`; at the start of a multipart upload, at each part, and at the end. `size` and `mime_type` are by then what was really sent, not what was declared, and a reservation that ran out meanwhile is refused.
- A link to upload with works until it ends, 15 minutes after it is signed, also once the file is confirmed, for a file of the same size. Sign it with `checksumSha256` to hold it to the same bytes.
- A refused upload or delete answers 403 (`UPLOADS_NOT_ALLOWED`, `FORBIDDEN`), and a refused read 404. `RAISE EXCEPTION 'Reserve this upload first'` in a function the policy calls answers those words. A policy that fails refuses in PostgreSQL's words, such as `permission denied for table members` or `invalid input syntax for type uuid` with the value left out: 403 `STORAGE_POLICY_FAILED` for a read or a list. When the database cannot be asked, nothing is allowed: 503 `STORAGE_POLICY_UNAVAILABLE`.
- An upload's answer has a link to the file (`url`) only when the uploader's `SELECT` policy shows it to them, and null otherwise, so a bucket can take files its users do not see again.
- A signed link was the question when it was made. Whoever holds it reads the file until it ends.
- Uploads and deletes still take a signed-in user. A policy for `anon` opens reads to visitors.
- Setting a bucket to `policies` needs `storage_objects` to itself for a moment. While a dump or a long query keeps it busy, nothing changes and the answer is 409 `STORAGE_OBJECTS_IN_USE`: try again in a minute.
- It grants `storage_objects` to `authenticated`, and `SELECT` on it to `anon`, once: revoke what your policies do not need. Neither may change its rows directly, since storing and deleting files does that, and the REST API does not serve it, by its name or through a table that references it. A policy on another table, a view or a function of yours reads it as its caller may. A deleted file's row stays, with `deleted_at` set, until the file is removed for good.
- The policies are the project's own, from its own migrations. They are not in History, so restoring the state before a change leaves them as they are.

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

A project whose security its own migrations manage also keeps a record of every file in its own schema, `storage_objects` (`id`, `bucket_id`, `bucket_name`, `path`, `size`, `mime_type`, `checksum_sha256`, `etag`, `version`, `uploaded_by`, `created_at`, `updated_at`, `deleted_at`, `metadata`), written before an upload reports success, updated on delete and restore, removed with the file, and reconciled with Backenly's own records by the daily storage sweep. It has row-level security on and is closed to the API roles until the project grants it to them. From the moment a bucket is set to `policies`, the REST API does not serve it, whatever was granted (see Storage policies in SQL). The project's owner role, which owns the functions you create over the read-write connection, may read it and lock a row (`SELECT … FOR UPDATE` in a `SECURITY DEFINER` function that publishes a file) and change a row's `metadata`. Backenly marks its table with the comment `backenly:storage_objects`. If your schema already has a table of that name of your own, Backenly never writes to it or reconciles it, and keeps no record until you rename it; your table appears in the change history like any other.

Patterns:

- **Guarded uploads**: set the bucket's uploads to `server_only`. The app's own function or RPC checks whatever it must (a reservation, a live session), then asks for `/storage/signed-upload` with `exact: true` and the exact name, and hands the link to the client.
- **Short review links**: the server checks the reviewer may see a submission, then signs its files with `/storage/sign` and `expiresIn: 60`.
