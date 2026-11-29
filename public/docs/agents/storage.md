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
| `list_buckets` | every bucket with its visibility and who may upload | nothing | yes | no |
| `list_files` | the files in one bucket | `bucketName` | yes | no |
| `signed_url` | a time-limited download link for one file | `bucketName`, `path` | yes | no |
| `delete_file` | remove one file | `bucketName`, `path` | no | waits for a human |
| `delete_bucket` | remove a bucket and everything in it | `bucketName` | no | waits for a human |
<!-- end generated -->

Uploads happen from the app, through the SDK (`backend.storage.upload(file)`) or the runtime API, not from an agent tool.

## Who may upload

A bucket says who may upload into it, and a service-role key may under every rule:

- `server_only` (what a new bucket takes): only your server, with a service-role key. The project's team can still upload from the console.
- `signed_in`: any signed-in user of the app. For what users send, such as profile photos and attachments.
- `listed:<table>.<column>`: only the signed-in users who have a row in that table of the project, their id in that column. For what some users publish from the app itself, such as admins adding product photos: `storage { action: "set_uploads", bucketName: "product-photos", uploads: "listed:admins.user_id" }`. The table and column must exist when the rule is set. The user is looked up at every upload, so removing their row stops their next one. The list is only as closed as its table: give that table row-level security that keeps the app's users from adding a row for themselves. Anyone else is answered 403 `UPLOADS_LISTED_ONLY`, and 403 `UPLOADS_LIST_MISSING` if the table or column has since been dropped or renamed.

Under every rule a user changes only the files they uploaded. Who may read the files is the access policy above, set separately.

## Files

`signed_url` gives a time-limited download link for one file in a private bucket. Deleting a file or a bucket waits for a human; a deleted bucket takes everything in it.
