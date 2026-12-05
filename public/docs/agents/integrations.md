# Integrations

Index: https://backenly.com/llms.txt

Third-party providers a project's functions call, with the keys kept server side. Each has a card on the Integrations page, where a person can paste its key. Five have a topic of their own: [stripe](https://backenly.com/docs/agents/stripe.md), [resend](https://backenly.com/docs/agents/resend.md), [openai](https://backenly.com/docs/agents/openai.md), [anthropic](https://backenly.com/docs/agents/anthropic.md) and [posthog](https://backenly.com/docs/agents/posthog.md). The others are SendGrid, Twilio, OneSignal, Replicate, Runway and Stability.

## Actions

<!-- generated:actions:integrations by scripts/generate-agent-docs.ts from lib/mcp/domains.ts; do not edit -->
Call as `integrations { action: "<action>", … }`.

| Action | What it does | Needs | Read-only key | Approval |
| --- | --- | --- | --- | --- |
| `list` | connected providers, masked keys and verification state | nothing | yes | no |
| `capabilities` | the exact ctx.integrations methods each provider gives a function, and the webhook receiver of Stripe, Resend and Twilio | nothing | yes | no |
| `verify` | ask the provider again whether the stored key works | `integrationId` | no | no |
| `connect` | store a provider key (Stripe and Resend also take webhookSecret, OneSignal also takes appId, Resend/SendGrid also takes fromEmail) and wire the first functions, which Backenly's model writes | `integrationId` | no | no |
| `disconnect` | remove a provider key | `integrationId` | no | waits for a human |
| `send_push` | a push notification through the connected OneSignal app | `message` | no | no |
<!-- end generated -->

`capabilities` is the authority for what a function can call: the exact `ctx.integrations.<id>` methods for each provider, and for Stripe, Resend and Twilio the webhook receiver URL and how it checks requests (with whether the signing secret is stored, for Stripe and Resend). It never returns a key.

## Connecting a key

Either the human pastes it on the Integrations page, which keeps it out of the conversation, or the agent passes it:

```
integrations { action: "connect", integrationId: "stripe", apiKey: "sk_test_…", webhookSecret: "whsec_…" }
integrations { action: "connect", integrationId: "onesignal", apiKey: "<REST API Key>", appId: "<App ID>" }
integrations { action: "connect", integrationId: "twilio", accountSid: "AC…", authToken: "<auth token>", fromNumber: "+15550001111" }
```

OneSignal needs both values (Settings → Keys & IDs on onesignal.com); `send_push` refuses until both are stored and names what is missing. Twilio needs three values from the Twilio Console: the Account SID, the auth token, and the number SMS is sent from, as `accountSid`, `authToken` and `fromNumber` (or one `apiKey` of the form `AC…:auth-token:+15550001111`). A value without all three is refused, because a function cannot send SMS without them. Unknown integration ids are refused with the list of providers the runtime serves — a stored key under an id nothing looks up is a credential that exists and does nothing. Email is sent through Resend or SendGrid, so its key is connected as `resend` or `sendgrid`; `integrationId: "email"` stores a Resend (`re_…`) or SendGrid (`SG.…`) key as that provider and refuses any other.

From the shell: `npx -y @backenly/cli@latest call integrations action=connect integrationId=stripe apiKey=sk_test_…`.

Inbound webhooks reach `on_webhook` functions through the receiver `capabilities` names, and each provider's are checked the way it signs them. Stripe and Resend: with the endpoint's signing secret, passed as `webhookSecret` (`whsec_…`); until it is stored their events are refused. Twilio: with the auth token in its credential, so it takes no `webhookSecret`; set the receiver as the number's webhook (HTTP POST). Twilio's signature carries no time, so a function should treat `MessageSid` (`CallSid` for calls) as the request's identity and skip one it has already handled.

The key is checked with the provider before it is stored: Stripe, Resend, OpenAI, Anthropic and Twilio are asked directly, and a key the provider rejects is refused rather than filed. PostHog project keys and webhook signing secrets cannot be checked by an API call and are stored as unverifiable, never reported as verified. `verify` asks the provider again about a stored key and records the answer. Backenly never invents a credential.

Storing a key from an agent also builds the first functions for that provider (each provider's topic says which). Backenly's model writes them, which draws AI credits. With none left the key is still stored, and the receipt lists each function under "Not wired" with the reason (`data.notWired`); connect again later to wire them. On a project whose production is protected, an agent's connect stores the key and wires nothing, Stripe's columns included: that code would reach production without a person reading it. The receipt says so (`data.wiringHeld`) and names each function it would have made with the trigger it would run on (`data.heldWiring`). A person makes them on the Functions page (New function), the only place Stripe's delivery trigger is offered; an agent can ask for the others with `functions` `create`, which waits for approval. Stripe's columns are a schema change, made with `apply_migration` and a `branchId`. Connecting from the dashboard stores the key only. Anything beyond that is built by asking for it, with `functions` `deploy_code` for code you write or `backend_chat` for an outcome you describe.

## Using a provider in a function

In a sandbox function (any trigger other than http), a connected provider is `ctx.integrations.<id>`, and the key never appears in code or logs. Only the methods `capabilities` lists exist. Most providers also have `request(method, path, body?, headers?)`, a signed call to the provider's own API; the email helper, PostHog and Twilio do not. `ctx.integrations.isConnected(name)` says whether a provider is connected.

A `request` path is relative to the provider's API base, such as `https://api.openai.com/v1`, and a path that repeats the base's version, as the provider's docs write it (`/v1/chat/completions`), is sent once. An object body is sent as JSON, except to Stripe, which takes it form-encoded, and Stability, which takes it as `multipart/form-data` and answers in JSON. A `Content-Type` header of `application/x-www-form-urlencoded` or `multipart/form-data` chooses that encoding for any provider. A multipart file field is `{ base64, filename?, contentType? }`, or `{ data, filename?, contentType? }` with text or bytes as `data`.

Do not write a key into function code: `deploy_code` refuses it, and stored code is readable by anyone who can read the project.
