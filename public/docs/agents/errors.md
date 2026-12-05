# Errors

Index: https://backenly.com/llms.txt

Every tool and route answers failures as JSON: `{ ok: false, error, code }`, often with `hint`, and over MCP also as `structuredContent` with a second text block saying what the fields mean for your next step. Every error from the app-facing `/api/v1` API also carries a top-level `code` and `message`, beside whatever else its body says, and `/api/v2` answers in PostgREST's shape, `{ code, message, details, hint }`. Branch on `code`, not on the message.

| Code | Meaning | What to do |
| --- | --- | --- |
| `RATE_LIMITED` | Too many calls | Wait for `retry-after`, then retry |
| `PLAN_LIMIT_EXCEEDED` | The plan's limit is reached | Tell your human; do not retry in a loop |
| `FILE_TOO_LARGE` | A file is larger than its bucket takes, or than one upload carries (413) | Raise the bucket's limit with `storage` `set_file_rules`, or send a large file as a multipart or signed upload |
| `AI_CREDITS_EXHAUSTED` | No AI credits left | Only Backenly's own model spends credits: `backend_chat`, `functions` `create` and `schedule`, and the functions `integrations` `connect` wires (the key is still stored). Every other tool still works |
| `AI_UNAVAILABLE` | `backend_chat` could not reach an AI model: none is configured, the provider is out of quota, or a monthly AI spending limit is reached | Do not retry. Anything listed in `applied` landed before it stopped; do the rest with the typed tools, which need no AI, and tell your human |
| `EMBEDDINGS_UNAVAILABLE` | Vector search was asked for on a deployment with no embedding model configured | Tell your human; nothing was searched or enabled |
| `EMBEDDING_MODEL_MISMATCH` | A table's stored vectors were made with a different model or size than the deployment embeds with now | Do not retry; the vectors need to be made again with the current model |
| `READ_ONLY_KEY` | This key may only read | Ask your human for a read-write key |
| `SERVICE_KEY_REQUIRES_HUMAN` | `create_api_key` was asked for a service-role key, which bypasses row-level security | Ask your human to create an Admin key in Settings → API keys and put it in the server's environment, not this conversation |
| `DESTRUCTIVE_NEEDS_APPROVAL` | A destructive tool was called directly | Use the section tool's action, which parks it for approval (`autonomy`) |
| `INVALID_KEY` / `NO_AUTH` | The key is missing, wrong or revoked | Ask your human for a new key from Connect → Agents |
| `PROJECT_PAUSED` | The project is paused (503) | Your human resumes it in the dashboard |
| `PROJECT_DELETED` | The project was deleted (410). It is kept for 7 days, then removed for good | Do not retry. Your human can restore it from the Projects page until then |
| `PRESENCE_METADATA_TOO_LARGE` | Presence metadata is over 4 KB as JSON (413) | Keep it to small display fields, such as a name or an avatar URL, and send it again |
| `UNKNOWN_ACTION` | A section tool got an action it does not have | The response lists `supported` |
| `UNKNOWN_PARAMS` | An argument the tool does not take | The response lists `unsupported` and `supported` |
| `UNSUPPORTED_PARAMS` | An argument asking for work the tool cannot do (`select`, `groupBy`, `join` on a row tool) | Use the tool the `hint` names, usually `run_query` |
| `BAD_BODY` / `INVALID_ARGUMENT` | An argument has the wrong shape, or a required one is missing | Fix the argument the message names |
| `NOT_FOUND` / `PROJECT_NOT_FOUND` | The thing does not exist in this project, or this key may not see it | List what exists, then retry |
| `FUNCTION_FAILED` | A function threw or timed out when invoked | Read the error and `functions` `logs`; the code was not changed |
| `FUNCTION_INACTIVE` | The function is switched off | Turn it on with `functions` `set_active` first |
| `INVALID_CODE` / `SECRET_IN_CODE` / `CODE_TOO_LARGE` | `functions` `deploy_code` refused the source | Fix what the summary names; nothing was stored |
| `BRANCH_INACTIVE` | The key is bound to a branch that was merged or discarded | Use a key for an active branch or the main schema |
| `BRANCH_SURFACE_UNAVAILABLE` | A branch-bound key called an endpoint that is not branch-scoped (functions, storage, realtime, the emailed auth flows), which would have served production | Use the branch key only on `/db`, `/api/v2` and auth sign-up, sign-in, refresh and logout; use a main key for the rest |
| `PRODUCTION_TOKEN_ON_BRANCH` | A production end-user token was sent with a preview key | Sign the user up or in with the preview key and use the token that returns |
| `BRANCH_TOKEN_ON_MAIN` / `BRANCH_TOKEN_MISMATCH` | An end-user token issued on a branch was sent to production, or to another branch | Send it with the key of the branch that issued it |
| `API_KEY_PROJECT_MISMATCH` | A preview key of one project was sent to another project's auth endpoint | Use a key of the project in the URL |
| `CONFLICTING_API_KEYS` | The request carried two different API keys (for example one in `apikey` and another in `Authorization: Bearer`), so which one it acts as was ambiguous | Send exactly one key; the same key in two places is fine |
| `MCP_KEY_IN_APP` | An app sent an MCP key to the runtime API, which serves only project keys | Give the app a project key from `connect` `create_api_key`; if the MCP key was committed or shipped, ask your human to revoke it in Connect → Agents |
| `SIGN_OUT_FAILED` | `/auth/logout` could not record the session's revocation (503), so the session still works. An unreachable region answers 503 with its own code | Call `/auth/logout` again; the session is signed out once it answers 200 |
| `SIGN_OUT_UNSUPPORTED` | `/auth/logout` got a token with no session id (`jti`), which cannot be revoked (422): it works until it expires | Sign the user in again: every session sign-in issues can be signed out |
| `PRESENCE_TOKEN_REQUIRED` | Presence was announced or cleared with the public key and no signed-in user (401) | Sign the user in, then `presence.join` with the `user.id` sign-in returned |
| `PRESENCE_IDENTITY_MISMATCH` | A signed-in user announced or cleared presence as someone else (403) | Pass the signed-in user's own `user.id`, not a username, an email or a made-up id |
| `SERVICE_ROLE_IN_BROWSER` | A service-role key was sent from a browser, where it would expose every row | Use a publishable key in browser code and keep the service-role key on a server |
| `BRANCH_REQUIRED` | Production is protected, so a schema change sent as `apply_migration` or a typed schema tool was refused on main. `backend_chat` builds on a branch itself instead | `branch` `create`, then `apply_migration { sql, branchId }`, then `branch` `merge` |
| `SQL_FUNCTIONS_UNAVAILABLE` | `apply_migration` was sent a `CREATE FUNCTION` or a `GRANT`/`REVOKE EXECUTE`, and this project's database does not have the support for its own SQL functions yet. Nothing was applied | Write the logic as a Backenly function: `functions` `deploy_code` |
| `RUN_INTERRUPTED` | A `backend_chat` request stopped because Backenly restarted while it ran | What is in `applied` landed. Send `backend_chat { "message": "continue" }` to finish it |
| `MERGE_CONFLICT` | Production changed a table the branch's migrations touch or its staged rules set since the branch was cut, or changed a function staged on it since it was staged | Create a fresh branch and apply the change there |
| `TABLE_ON_UNMERGED_BRANCH` | A rule (`set_rls`, `add_rls`) sent without a `branchId` names a table, or an `EXISTS` reads one, that is only on a branch not merged yet. Without a `branchId`, rules are set on production's tables | Send the same `set_rls` again with the `branchId` it names: the rule is staged on that branch and its merge brings it to production. Or `branch` `merge` first and, once `check_approval` says it executed, send the same call again |
| `MERGE_STALE` | The branch's statements, the row security and functions staged on it, or the endpoints Backenly generates for the tables it creates, changed after the merge was approved, so the approved merge did not run | Ask for the merge again with `branch` `merge`, so a person reads what would actually run |
| `MERGE_REQUESTED` | A rule or function was sent to a branch whose merge is waiting for a person; that merge runs only what was approved | Once the request is decided, stage it on a new branch, or ask for the merge again if it was rejected |
| `REQUEST_TOO_LONG` | A request would list more than one card can put in front of a person | Split it: a branch holding part of the change merges on its own |
| `PRODUCTION_CHANGED` | An approved `deploy_code` found production's function running other code than when it was asked for, so nothing was deployed | Ask for the deploy again, so a person reads it against production as it is |
| `RULES_CHANGED_SINCE_APPROVAL` | An approved `add_rls` template, or one a merge carried, would now install other rules than its card listed, because the table changed; nothing was installed | Ask for it again (or for a new merge), so a person reads what it would install now |
| `BRANCH_TOO_OLD` | The branch was cut before Backenly recorded what a branch changes, so it cannot carry staged rules or functions, nor, on a protected production, create the tables it added, whose row security Backenly would infer without a card listing it | Create a new branch and make the change there |
| `ENDPOINTS_CHANGED_SINCE_APPROVAL` | The endpoints Backenly would generate for a table are not the ones an approved `generate_api` or merge listed, because the project changed; nothing was registered, and a merge stops and is restored | Ask for it again (or for a new merge), so a person reads the code it would register now |
| `ALREADY_EXISTS` | `functions` `create` names a function that exists; an agent's create never replaces one | Pick another name, or replace its code with `deploy_code` |

Database errors name the column, the expected type and the value received. A result with `partial` means some changes landed before the run stopped: read state before replaying anything. A result with `next` did not finish the request and names the call that carries it on, usually `backend_chat { "message": "continue" }`: make that call rather than replaying or rephrasing the request. A call that waits for a person is not an error: it answers `ok: true` with `status: "awaiting_approval"` and an `approval` id to poll with `check_approval`. On a protected production that is how `set_rls`, `functions` `deploy_code`, `create`, `schedule`, `set_active` and `delete` answer without a `branchId`; `set_rls` and `deploy_code` with one stage on that branch instead. Such a call is first checked as approving would run it: an argument of the wrong kind (a list where a string goes), a trigger, method, schedule or name the call would refuse or change, or a table production does not have, is refused at once with `INVALID_ARGUMENT`, `TABLE_NOT_FOUND` or `ALREADY_EXISTS`, and nothing waits. A `backend_chat` answer with `status: "running"` is not an error: the request keeps running, and `backend_chat { "message": "status" }` (or `check_approval` with its `run.id`) returns its result.
