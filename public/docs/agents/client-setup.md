# Connecting a client

Index: https://backenly.com/llms.txt

A scoped key comes from **project → Connect → Agents → Generate**. It is bound to one project and revocable.

## MCP

MCP hosts read their server configuration when a session starts, so register Backenly in a terminal **before** you start the conversation.

Claude Code, local (the npm package over stdio):

```
claude mcp add backenly -- npx -y @backenly/mcp-server --project <id> --key <scoped-key>
```

Claude Code, remote (Streamable HTTP, nothing to install):

```
claude mcp add --transport http backenly https://backenly.com/api/mcp --header "x-api-key: <scoped-key>"
```

Remote with a browser sign-in instead of a key: add the URL with no header, run `/mcp`, pick `backenly` and choose Authenticate. You approve the connection on backenly.com and choose the project there. Read only is selected to start; choose Read and write to let the agent make changes.

```
claude mcp add --transport http backenly https://backenly.com/api/mcp
```

Codex:

```
codex mcp add backenly -- npx -y @backenly/mcp-server --project <id> --key <scoped-key>
```

Codex remote takes the key only through `~/.codex/config.toml`: a `[mcp_servers.backenly]` table with `url = "https://backenly.com/api/mcp"` and `http_headers = { "x-api-key" = "<scoped-key>" }`.

Cursor and Antigravity take JSON, and the Connect page prints the exact block for each with the key filled in: `~/.cursor/mcp.json` for Cursor (the user config, not the project's, so the key is never committed beside the app); for Antigravity, the `mcp_config.json` that Agent panel ⋯ → MCP Servers → Manage MCP Servers → View raw config opens. Antigravity's remote entry names the endpoint `serverUrl`, not `url`; restart Antigravity after editing the file.

Cline takes the same `mcpServers` block as Cursor, in `cline_mcp_settings.json`. Its remote entry must set `"type": "streamableHttp"`, or it falls back to SSE and the endpoint answers 405.

The remote endpoint and the stdio package serve the same tools, instructions and results.

## When the tools are not in this conversation

If you registered the server during the current conversation, its tools are not in this conversation's tool list, and retrying will not change that. Do not stop and ask your human to restart: every Backenly tool is callable now from the shell, through the same handlers, with the same key and the same governance.

```
npx -y @backenly/cli@latest link --project <id> --key <scoped-key>
npx -y @backenly/cli@latest tools
npx -y @backenly/cli@latest call read_backend_state
npx -y @backenly/cli@latest call read_backend_state section=schema
npx -y @backenly/cli@latest call apply_migration sql="CREATE TABLE posts (title text NOT NULL)"
npx -y @backenly/cli@latest chat "add a likes counter to posts"
```

`link` stores the key in `.backenly/config.json` and adds `.backenly/` to `.gitignore`. Arguments to `call` are `key=value` pairs; values that are JSON (numbers, objects, `true`) are parsed as JSON. For nested JSON use `--args-file args.json`, or `--args -` to read it from stdin: PowerShell strips the inner quotes from inline JSON, and the CLI refuses a value it can tell was mangled. The exit code is 1 whenever Backenly reports `ok: false`.

The MCP tools are there in the next conversation. `/mcp` lists `backenly` when it worked.

Do not start the MCP server yourself over a stdio bridge, and do not call Backenly's HTTP API with curl to imitate the tools. The CLI is the supported path.

## CLI

`npx -y @backenly/cli@latest <command>`, zero dependencies:

- `link --project <id> --key <key>`: store the key for this repository (gitignored)
- `status`, `schema`: project overview, tables and foreign keys
- `types [--client]`, `openapi`: generated types, typed client, OpenAPI spec
- `diff`: exits 1 when committed types drift from the live schema, for CI
- `logs [--status 5xx] [--follow]`: request logs
- `query "select …"`: read-only SQL
- `tools`, `call <tool> [key=value …]`, `chat "<request>"`: every MCP tool, from the shell
- `install-skill`: write the agent skill into `.claude/skills` and `.cursor/rules`

## The runtime API your app calls

The base is `https://backenly.com/api/v1/{projectId}`.

Two headers, and they are not interchangeable:

- `x-api-key: <project key>` identifies the **project**. Required on every request. Do not send the project key as `Authorization: Bearer`: the data API reads that header as an end-user JWT, and a project key is not one, so the request fails with 401.
- `X-User-Token: <end-user JWT>` identifies the **end-user**; it is what row-level security reads. Without it the request is anonymous and RLS-protected rows come back empty rather than erroring. A token that has expired answers 401 `USER_TOKEN_EXPIRED`, and one that is not a session of this project 401 `INVALID_USER_TOKEN`: refresh it or sign the user in again, or send no token to read signed out.

The project key is not the MCP key this page set up. Create the app's own with `connect { action: "create_api_key", description: "web app" }`: publishable (`proj_live_…`), safe in a browser and bound by row-level security. A server-only service-role key (`svc_live_…`) is created by a person in Settings → API keys → New key → Admin; an agent asking for one is refused with `SERVICE_KEY_REQUIRES_HUMAN`. The runtime refuses an MCP key from anywhere (`MCP_KEY_IN_APP`) and a service-role key from a browser (`SERVICE_ROLE_IN_BROWSER`). Without an end-user's `X-User-Token` a publishable key only reads, so an app with no sign-in writes through a Backenly function or its own server.

Data:

- `https://backenly.com/api/v2/{projectId}/{table}` is the REST API, in PostgREST's grammar: `?price=gte.100`, `?or=(a.eq.1,b.eq.2)`, `?order=createdAt.desc`, `?limit=20&offset=40`, embedded resources such as `?select=*,author(*)`, and a total with `Prefer: count=exact`. A `PATCH` or `DELETE` names its rows with a filter or `/{id}`; one with neither is refused with 400 `21000` ("DELETE requires a WHERE clause"), and changes nothing.
- `/db/{table}` is deprecated, kept for existing apps; every answer carries a `Deprecation` header and a `Link` to the same table on `/api/v2`. Its `GET` filters by equality only (`?status=paid`) and takes `sort` with `order` (`asc` or `desc`), `limit` (50 by default, at most 1000), `offset`, `page` (counting from 1), `cursor` (the previous page's `pagination.nextCursor`; a list with no `sort` is in `id` order), `select` (a list of columns), `count=exact` (counts `pagination.total`) and `include_deleted=true`. It has no search parameter: search with `/api/v2`'s `ilike` or `fts` operators. `pagination.hasMore` always says whether more rows follow. It also takes `POST` (create), `GET /db/{table}/{id}`, `PATCH /db/{table}/{id}` (`PUT` is accepted as the same update) and `DELETE /db/{table}/{id}`.

REST endpoints are automatic: a table is live at `/api/v2/{projectId}/<table>` (and at the deprecated `/db/<table>`) the moment it exists. The end-user auth endpoints are in `auth`; the realtime transport is in `realtime`.

## SDK

```bash
npm install @backenly/sdk
```

```ts
import { createClient } from "@backenly/sdk"
const backend = createClient({ projectId, apiKey })

await backend.auth.signUp({ email, password })
await backend.posts.create({ title: "Hello" })
await backend.posts.list({ where: { published: true }, limit: 20 })
await backend.from("posts").select().search("title", "launch")
await backend.storage.upload(file)
backend.posts.subscribe((event) => { /* event.type, event.data, event.old */ })
await backend.rpc("reserve_slot", { p_slot_id: id })       // a PostgreSQL function, once RPC is on
await backend.auth.requestEmailCode({ email })               // then auth.verifyEmailCode({ email, code })
await admin.auth.admin.createUser({ email, role: "staff" })  // a service-role key, from your server
```

`list()` takes `where`, `limit`, `offset`, `orderBy`, `order` and `include`, and throws for any other option. The query builder (`backend.from("posts").select()`) filters with `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `in`, `isNull`, `isNotNull` and `search(column, term)`; `backend.posts.count(where)` counts rows. A supabase-js compatible entry point is `@backenly/sdk/supabase`. For a plain HTML page with no build step there are bundles at `https://backenly.com/backenly-sdk.js` and `https://backenly.com/backenly-sdk.esm.js`.
