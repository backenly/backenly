/**
 * What tools/list costs every session.
 *
 * Production QA (2026-11-09, report 99): tools/list was about 49 KB (~12k
 * tokens), sent to the model at the start of every session before the user
 * typed anything. Long prose that fetch_docs already serves, repeated
 * sentences and an argument only the brain's own model uses were cut from it
 * (#745, to 43.6 KB). Then each description was cut to what an agent needs to
 * call the tool correctly, with a pointer to the docs topic that has the rest
 * (tests/unit/mcp-tool-docs-topics.spec.ts): 29.3 KB, of which 25.7 KB is
 * what a host hands the model (name, description, input schema; titles and
 * annotations stay with the host). For comparison, measured the same way from
 * their published source on 2026-11-12: GitHub's default toolsets 53.7 KB,
 * Supabase's default 33.2 KB, Neon's recommended categories 81.0 KB, Stripe's
 * 22-tool local server 20.8 KB.
 *
 * The read-write budgets leave about 2% of room: a few arguments fit, a
 * paragraph does not. A tool or action added later says what an agent needs to
 * call it and leaves the rest to its docs topic. If it still does not fit,
 * raise the budget here by what the addition costs, where a reviewer sees it.
 *
 * Raised so far: storage's set_uploads action and create_bucket's uploads
 * argument (who may upload into a bucket), 267 bytes on a read-write key and
 * nothing on a read-only one, measured against main with every earlier
 * addition in (2026-11-17). Then readiness's rerun argument (a read reports
 * the latest run of the behavioral checks, which write test rows and sign a
 * test user up, unless asked to run them; the deploy docs say the rest): 119
 * bytes on every list, its description cut to one line (2026-12-02). Then
 * preview branches carrying row security and function code (field report P3):
 * set_rls's and functions deploy_code's branchId, a sentence on set_rls and
 * two on branch, 477 bytes on a read-write key and nothing on a read-only one,
 * the texts cut to the shortest that still says what runs where (2026-12-02).
 * Then the auth email policy's sessionLifetimeDays argument (how many days a
 * session lasts; the auth docs say the rest): 62 bytes on a read-write key's
 * list and 69 handed to the model, nothing on a read-only one (2026-12-02).
 * Then its allowSignUps argument (closed sign-up; the auth docs say the rest):
 * 91 bytes on a read-write key's list and 84 handed to the model, with no text
 * beyond the action that takes it (2026-12-02). Then sign-in by emailed code:
 * emailCodesEnabled and emailCodeMinutes the same way, the email_code template
 * kind and its {{code}} in the template brief: 194 bytes on a read-write key
 * (2026-12-02). Then which files a bucket takes: storage's set_file_rules
 * action and the allowedTypes and maxFileSizeMb arguments it shares with
 * create_bucket (production audit S2), 311 bytes on a read-write key's list
 * and 311 handed to the model, nothing on a read-only one (2026-12-05).
 * Then auth enable_teams's branchId (teams built on a preview
 * branch on a protected production, production audit 2026-12-05 M5), with no
 * text beyond the action that takes it: 64 bytes on a read-write key's list and
 * 64 handed to the model, nothing on a read-only one (2026-12-05).
 * Then auth's delete_user action (an agent deletes the test
 * accounts it made, once a person approves; the auth docs say the rest): its
 * name in the action list and its line in the description, "delete_user
 * (userId or email) [waits for approval]", 68 bytes on a read-write key's list
 * and 68 handed to the model, nothing on a read-only one (2026-12-05).
 * Then read_backend_state's conformance and sensors sections (the route's own
 * conformance and sensor-health reads, which no listed tool reached; Hack Hour
 * rehearsal 2026-12-10), the two names in its section enum and no other text:
 * 24 bytes on every list and 24 handed to the model, the read-only lists still
 * inside their budgets (2026-12-10).
 * Then a bucket the project's own SQL policies decide: `policies` in
 * set_policy's enum and one sentence on set_uploads's argument (the storage docs
 * say the rest), 93 bytes on a read-write key's list and 93 handed to the model,
 * nothing on a read-only one (2026-12-17).
 * Then apply_migration's one exception to BRANCH_REQUIRED, the first build a
 * person let go live (the connection's brief says the rest when it applies):
 * 43 bytes on a read-write key's list and 43 handed to the model, nothing on a
 * read-only one (2027-01-02).
 */
import { mcpTools } from '@/lib/mcp/protocol/remote-server'

const tools = (readOnly: boolean) => mcpTools(readOnly) as unknown as Array<{ name: string; description: string; inputSchema: unknown }>
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')

/** All of tools/list, as the server sends it. */
const wire = (readOnly: boolean) => bytes({ tools: tools(readOnly) })

/** What a host passes to the model for each tool. */
const model = (readOnly: boolean) =>
  bytes({ tools: tools(readOnly).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })

it('fits a read-write key’s tools/list in 31.81 KB', () => {
  expect(wire(false)).toBeLessThanOrEqual(31_813)
})

it('fits a read-only key’s tools/list in 12.62 KB', () => {
  expect(wire(true)).toBeLessThanOrEqual(12_619)
})

it('hands the model at most 28.21 KB of tool definitions on a read-write key, and 10.22 KB on a read-only one', () => {
  expect(model(false)).toBeLessThanOrEqual(28_213)
  expect(model(true)).toBeLessThanOrEqual(10_219)
})

it('offers no argument only the brain’s own model uses', () => {
  const connect = mcpTools(false).find((t: { name: string }) => t.name === 'connect') as unknown as { inputSchema: { properties: Record<string, unknown> } }
  expect(Object.keys(connect.inputSchema.properties)).not.toContain('force')
})
