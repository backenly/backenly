# Changelog

All notable changes to `@backenly/functions` are documented here. Follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] — 2026-12-07

First release. Before it, `npm view @backenly/functions` answered 404, so a route module written to the documented contract could not be typechecked or run before it was deployed. An agent tested four functions against a stand-in instead, and could not confirm what `verifyToken` returns.

### Added
- **The contract, as types.** `db`, `asService`, `verifyToken`, `isAdminRequest` and `createSession`, with `TokenClaims`, `SessionClaims`, `Session` and `Db`, so `import { db, verifyToken } from '@backenly/functions'` typechecks with strict TypeScript. A deployed function never loads this package: Backenly's runtime hands it its own module.
- **`TokenClaims` is what Backenly signs into a session's token:** `{ userId, email, projectId, role, jti, sub, session_id, amr, aal, auth_time, iat, exp }`. The caller's id is `userId`, in every token Backenly signs. `sub` (the same id as a string) and the session's claims are optional in the types, because a token from before sessions has none of them, so reading `sub` as though it were always there is a type error.
- **A local runner, `@backenly/functions/local`.** `configure({ databaseUrl, schema, jwtSecret, adminKey?, projectId? })` runs the helpers against your own PostgreSQL. Each statement runs in a transaction that sets the session settings Backenly sets (`app.current_user_id`, `app.is_service_role`, `app.user_role`, and `request.jwt.claims` with `sub` as the caller's `userId` and, for a signed-in end user, their address, session and token times), with the schema first on the search_path. `signToken` signs a session's token as sign-in signs one (`method` sets how the user signed in), `createSession` signs one with the method `custom` as Backenly does, and `asCaller` sets who a call runs as. A local run records no session, so it cannot be signed out.
- **`verifyToken` answers as Backenly's does:** a token without a project claim on its signature alone, and one that names the project only when it is one of its end users' sessions (not another project's, a realtime ticket, a preview branch's, or one whose session claims are malformed). Deployed, that session must also be live, which a local run cannot check.
- **Unconfigured, every helper throws one error**, saying the module runs inside Backenly and how to configure it for a local test.
