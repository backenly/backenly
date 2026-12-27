# End-user auth

Index: https://backenly.com/llms.txt

Authentication for the **end-users of the app you are building**. It is completely separate from Backenly's own accounts: its own users table in the project's schema, and JWTs signed with a per-project secret. Email and password, magic links, OAuth, access and refresh tokens, password reset, email verification, account lockout and session revocation.

## Actions

<!-- generated:actions:auth by scripts/generate-agent-docs.ts from lib/mcp/domains.ts; do not edit -->
Call as `auth { action: "<action>", … }`.

| Action | What it does | Needs | Read-only key | Approval |
| --- | --- | --- | --- | --- |
| `enable` | turn on email + password sign-up with JWT sessions | nothing | no | no |
| `add_oauth_provider` | Google, GitHub, Discord or Facebook sign-in, with the provider's clientId and clientSecret | `provider` | no | no |
| `remove_oauth_provider` | turn a sign-in provider off | `provider` | no | waits for a human |
| `list_users` | the end-users who have signed up | nothing | yes | no |
| `reset_password` | send a password reset to one user (userId or email) | nothing | no | no |
| `block_user` | stop one user from signing in | `userId or email` | no | waits for a human |
| `unblock_user` | let a blocked user sign in again | `userId or email` | no | no |
| `delete_user` | delete one user's account | `userId or email` | no | waits for a human |
| `enable_teams` | organizations with members and roles; with branchId, built on that preview branch for its merge | nothing | no | no |
| `email_settings` | how verification and password-reset emails are sent, whether the last test worked, the templates, and the sign-in email policy | nothing | yes | no |
| `set_email_policy` | the app name and URL auth emails link to, whether sign-in requires a verified email (needs a working sender first), whether magic links are on (off until turned on; needs the app URL), whether six-digit email codes are on (off until turned on; needs a working sender) and how many minutes one lasts, whether anyone may sign up, and how many days a session lasts | nothing | no | no |
| `set_smtp` | the SMTP server auth emails are sent through (the password is stored encrypted and never returned) | `host`, `port`, `username`, `fromAddress` | no | no |
| `test_smtp` | send one real test email and record whether it arrived at the server | `to` | no | no |
| `remove_smtp` | remove the SMTP settings | nothing | no | waits for a human |
| `set_email_template` | the app's own verification, password_reset, magic_link or email_code email; a link email must include {{ctaUrl}}, the email_code email {{code}} | `kind`, `subject`, `bodyHtml` | no | no |
| `reset_email_template` | go back to the default for one of them | `kind` | no | no |
<!-- end generated -->

`add_oauth_provider` takes the provider's own `clientId` and `clientSecret`; the secret is stored encrypted. `set_smtp` stores the password encrypted and never returns it; `test_smtp` sends one real email and records whether the server accepted it. A template set with `set_email_template` must include `{{ctaUrl}}`, the link the email exists to deliver. `set_email_policy { sessionLifetimeDays }` sets how many days a session lasts however often it is refreshed (1 to 365, `0` for no limit), for sessions started from then on; with none set a session has no limit, or 30 days on a project whose security is managed by its own migrations.

The end users' `users` table is Backenly's, not part of your schema: `create_table` refuses the name, and the REST API never serves it. `enable` creates it, or the first sign-up does, on production whether or not production is protected, and each is recorded in History as a governed change.

## Endpoints

Relative to `https://backenly.com/api/v1/{projectId}`, with `x-api-key: <project key>`:

| Method | Path | Body / notes |
| --- | --- | --- |
| POST | `/auth/signup` | `{ email, password, name? }` returns `{ data: { user, token } }`. While sign-in requires a verified email (`set_email_policy { requireEmailVerification: true }`) the account is created with no session: 201 `{ data: { user, token: null, emailVerificationRequired: true, message } }`, and the user signs in after verifying from the emailed link. While sign-up is closed (`set_email_policy { allowSignUps: false }`) it answers 403 `SIGNUP_CLOSED` for every address |
| POST | `/auth/signin` | `{ email, password }` returns `{ data: { user, token } }` |
| POST | `/auth/refresh-token` | current token as `Authorization: Bearer <token>` (or `{ token }`) returns `{ data: { token, user } }` — there is no separate refresh token. The new token keeps the session, `amr` and `auth_time`; the one it replaces stops working 30 seconds later, so always keep the newest. Accepts a session up to 7 days past the token's expiry, never past the session's own limit: the one the project sets in its session settings, none when it sets none, and 30 days on a project whose security is managed by its own migrations unless it sets another. A signed-out session, a realtime ticket or a token with no expiry answers 401 and is never renewed. While sign-in requires a verified email, an unverified account's session answers 403 with `details.reason: EMAIL_NOT_VERIFIED`, as sign-in does |
| POST | `/auth/logout` | current token as `X-User-Token`, `Authorization: Bearer <token>` or `{ token }`, optional `{ scope }`: `local` (default) signs out this session, `others` every other session of the user, `global` all of them; `others` and `global` also end the user's tokens issued before sessions, and need a token that works now (an expired, signed-out or replaced one answers 401). Revokes refresh too. 200 means signed out (also when it already was, or the token is no session of this project). Any other answer means the session still works: 400 for an unknown scope, 401 `UNAUTHORIZED` when no token was sent, 401 with a code for a token of the other environment (a branch token on production, or the reverse), 422 `SIGN_OUT_UNSUPPORTED` for a token with no session id, and 503 `SIGN_OUT_FAILED` (or a region code) when the revocation could not be recorded, so call it again |
| GET | `/auth/sessions` | current token as `Authorization: Bearer <token>` (or `X-User-Token`) returns `{ data: { sessions } }`: the user's live sessions, newest first, each with `amr`, `authTime`, `refreshedAt`, `notAfter` (null for a session with no limit), `userAgent`, `ip`, and `current` on this one |
| DELETE | `/auth/sessions/{sessionId}` | current token as `Authorization: Bearer <token>` (or `X-User-Token`); signs out one of the user's own sessions (another device's, or this one). 404 when the user has no live session with that id |
| GET | `/auth/me` | current token as `Authorization: Bearer <token>` (or `X-User-Token`) returns the signed-in user, `{ data: { user: { id, email, name, role } } }`, as the account is now. A revoked token answers 401, a suspended account 403 |
| POST | `/auth/forgot-password` | `{ email }`, always 200 (no account enumeration) |
| POST | `/auth/reset-password` | `{ token, password }` |
| GET | `/auth/{provider}?redirect_to=…` | OAuth start; redirects back to `redirect_to` with `?token=…&user_id=…`. A person signs in to the account their provider identity is linked to; otherwise only an address the provider verified finds or creates one. With neither, or while sign-in requires a verified email and the account's address is not verified, the callback answers 403 `EMAIL_NOT_VERIFIED`. A GitHub App needs read access to email addresses. An address the provider verified counts as verified here: if the account was recorded as unverified, its password and sessions stop working, and its owner sets a password with `/auth/forgot-password` |
| POST | `/auth/magic-link` | `{ email, redirectTo? }` emails a one-time sign-in link. The link opens a page with a Sign in button, so opening it (as mail scanners do) uses nothing up; pressing it signs the user in and sends them to `redirectTo`, or to the app's `appUrl` without one, with the session as `#backenly_token=…`. `redirectTo` must be on the `appUrl`'s origin or a connected frontend (`connect { "action": "connect_frontend" }`); any other answers 400 `REDIRECT_NOT_ALLOWED`. Answers 403 until magic links are turned on with `set_email_policy { magicLinksEnabled: true }`, which needs `appUrl`. One link a minute and five an hour reach one address |
| POST | `/auth/otp` | `{ email, createUser? }` emails a six-digit sign-in code, with a link for the device the email is read on once the app has an App URL (without one the email carries the code alone). Always the same 200, whether or not the address has an account; 429 with `Retry-After` past one a minute or five an hour per address, or twenty an hour from one client. `createUser` (default true) creates an account for a new address at verification, and is ignored while sign-up is closed. Answers 403 until codes are turned on with `set_email_policy { emailCodesEnabled: true }` |
| POST | `/auth/otp/verify` | `{ email, code }` (`token` is accepted for `code`) returns `{ data: { token, user } }`, a session whose `amr` method is `otp`. Every failure (unknown address, wrong code, expired, used, or five wrong tries) is the same 400 `INVALID_CODE`. A code lasts 10 minutes unless the project sets 5 to 15 (`emailCodeMinutes`), works once, and a new request replaces it; using the email's link uses the code up too |
| POST | `/auth/verify-email` | `{ token }` |
| POST | `/auth/resend-verification` | `{ email }` emails the verification link again while sign-in requires a verified email. Always the same 200, whether or not the address has an account; with verification off it says so and sends nothing. People who signed up while verification was off count as verified, and so does everyone who has an account when it is turned on |

Send the access token as `X-User-Token` on data requests; that is what row-level security reads. `/auth/me` says who is signed in; the signup/signin/refresh responses carry the `user` object too, and the token's claims carry `userId`. `users` is never served through `/db/users`.

Every sign-in starts a session. Its token carries, beside `userId`, `email`, `role` and `jti`: `sub` (the user's id), `session_id` (stable across refreshes), `amr` (how the user signed in, `[{ method, timestamp }]`, method `password`, `otp` for an emailed link or code, `oauth`, `recovery` for a password reset, or `custom` for a function's `createSession`), `aal` (`aal1`) and `auth_time` (when they signed in, in seconds; a refresh never moves it). A token of a signed-out, ended or replaced session is refused: data requests answer 401 `SESSION_NOT_VALID`, and a function's `verifyToken` returns null. An expired token answers 401 `USER_TOKEN_EXPIRED` (refresh it with `/auth/refresh-token`, which the SDK does once on its own), and a token that is not one of this project's sessions answers 401 `INVALID_USER_TOKEN` (the SDK then forgets it and sends the request again signed out); both carry `WWW-Authenticate: Bearer error="invalid_token"`. A request with no token is a signed-out visitor, as before. A function call passes a token Backenly cannot read to the function, which may check tokens of its own. Blocking a user ends all their sessions. A token issued before sessions works until it expires, except on a project whose security is managed by its own migrations, which refuses it.

In SQL (policies, functions, RPC) the same claims are in `request.jwt.claims` at every door: the REST API (`/api/v1` and `/api/v2`), the `/database` routes, a function's queries and a realtime stream's row checks (through a ticket without `email`, since a ticket travels in a URL): `sub`, `email`, `role` (`authenticated`, `anon` or `service_role`), `user_role` (the user's own role), `session_id`, `amr`, `aal` and `auth_time`. Every schema with sessions has helpers beside `backenly_jwt_claim(text)`: `backenly_jwt()` returns all claims as jsonb, `backenly_auth_time()` the sign-in time as timestamptz, and `backenly_session_is_live()` is true only while the caller's session is signed in, within its limit and their own (false, never an error, otherwise). For example, `WITH CHECK (owner_id::text = backenly_jwt_claim('sub') AND backenly_session_is_live())` refuses a write from a signed-out session, and `backenly_auth_time() > now() - interval '15 minutes'` asks for a recent sign-in. In a database of the project's own, `auth.uid()`, `auth.jwt()`, `auth.role()` and `auth.email()` read the same claims, and `auth.users` and `auth.sessions` are read-only views (see database.md).

Ending a session (sign-out, `revokeSession`, the admin API, blocking its user) takes effect on its next request, whichever server takes it. An open realtime stream is checked every 25 seconds, and ends with `SESSION_NOT_VALID`.

OAuth `redirect_to` only redirects to a **connected frontend origin** — connect it first with `connect { "action": "connect_frontend", "url": "…" }`. An unconnected origin never receives a token: the OAuth start refuses with `REDIRECT_NOT_ALLOWED` so the failure is visible on your screen, not after the provider round-trip.

### Closed sign-up and the admin users API

With `set_email_policy { allowSignUps: false }` (or the Auth page's "Allow new sign-ups" switch), nobody can create an account from outside: `/auth/signup` answers 403 `SIGNUP_CLOSED` whatever the address, an email link asked for an address with no account answers the usual 200 and sends nothing, and an OAuth sign-in by an identity with no account is refused. People who already have an account sign in as before. The app's server creates accounts with a **service-role key**; a public key, or a service-role key sent from a browser, is refused (403):

| Method | Path | Body / notes |
| --- | --- | --- |
| POST | `/auth/admin/users` | `{ email, password?, name?, role?, emailVerified?, blocked?, metadata? }` returns 201 `{ data: { user } }`. With no password the account signs in by emailed link, or sets one through `/auth/forgot-password`. 409 when the address has an account. Runs on-sign-up functions and `auth.user.created` webhooks like a sign-up |
| GET | `/auth/admin/users?page=1&perPage=50&email=` | `{ data: { users, page, perPage, total } }`, newest first, at most 200 a page; `email` finds one address |
| GET | `/auth/admin/users/{userId}` | `{ data: { user } }`, 404 when there is no such user |
| PATCH | `/auth/admin/users/{userId}` | any of `{ email, password, name, role, emailVerified, blocked, metadata }`; `blocked: true` also ends all their sessions, as does a new `password`, `email` or `role` (the same value sent again ends none), so the user signs in again with what changed; `metadata` is merged into what is kept (a key sent as `null` is removed). 500 `SESSIONS_NOT_ENDED` when the change was saved but the sign-out failed: sign them out with the sessions DELETE below |
| DELETE | `/auth/admin/users/{userId}` | deletes the account and ends its sessions. 409 when rows of your tables still reference the user; delete those first, or block the user instead |
| GET | `/auth/admin/users/{userId}/sessions` | `{ data: { sessions } }`, their live sessions |
| DELETE | `/auth/admin/users/{userId}/sessions` | signs them out everywhere: `{ data: { revoked } }` |

A `user` is `{ id, email, name, role, emailVerified, blocked, provider, metadata, createdAt, updatedAt, lastSignInAt }`; `metadata` is a JSON object of your own, at most 16 KB (`user_metadata` and `email_confirm` are accepted as other names for `metadata` and `emailVerified`); `emailVerified` is null for a project that has never tracked verification, and the password is never returned. A preview branch's service-role key manages the branch's users.

## Teams

`enable_teams` adds organizations, their members and their invitations as tables of the project, held to membership by row-level security. An owner or admin writes an invitation through the data API, with their own id as its inviter and a token they made, and emails the invitee a link carrying the token. Make the token with a cryptographic random generator, `crypto.randomBytes(16).toString('hex')` in Node or `crypto.getRandomValues` in a browser: 32 to 512 characters of A-Z, a-z, 0-9, - and _. It must be random, never a value someone could guess, because the server checks a token's length and characters and cannot check that. Only its SHA-256 is stored, so the link is the one place the token itself exists. The invitee, signed in with the address it was sent to, accepts it:

| Method | Path | Body / notes |
| --- | --- | --- |
| POST | `/orgs/accept-invite` | `{ token }`, with the invitee's access token as `X-User-Token`; adds them to the organization with the invitation's role |

An invitation never changes once written: to re-send one, delete it and write a new one. When a project made before these rules gets them, the invitations it still had pending are withdrawn; send those again.
