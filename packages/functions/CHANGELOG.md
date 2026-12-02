# Changelog

All notable changes to `@backenly/functions` are documented here. Follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] — Unreleased

First release. Before it, `npm view @backenly/functions` answered 404, so a route module written to the documented contract could not be typechecked or run before it was deployed. An agent tested four functions against a stand-in instead, and could not confirm what `verifyToken` returns.

### Added
- **The contract, as types.** `db`, `asService`, `verifyToken`, `isAdminRequest` and `createSession`, with `TokenClaims`, `Session` and `Db`, so `import { db, verifyToken } from '@backenly/functions'` typechecks with strict TypeScript. A deployed function never loads this package: Backenly's runtime hands it its own module.
- **`TokenClaims` is what Backenly signs:** `{ userId, email, projectId, role, jti, iat, exp }`. The caller's id is `userId`. There is no `sub` claim, and reading one is a type error.
- **A local runner, `@backenly/functions/local`.** `configure({ databaseUrl, schema, jwtSecret, adminKey?, projectId? })` runs the helpers against your own PostgreSQL. Each statement runs in a transaction that sets the session settings Backenly sets (`app.current_user_id`, `app.is_service_role`, `app.user_role`, and `request.jwt.claims` with `sub` as the caller's `userId`), with the schema first on the search_path. `signToken` signs a token as sign-in signs one, and `asCaller` sets who a call runs as.
- **Unconfigured, every helper throws one error**, saying the module runs inside Backenly and how to configure it for a local test.
