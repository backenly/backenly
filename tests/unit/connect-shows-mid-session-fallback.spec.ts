/**
 * The Connect page says what a session that is already open does until its
 * Backenly tools load, beside every install command.
 *
 * Production, 2026-12-01: the server was added in a running Claude Code
 * session, whose tool list never changes, and the agent wrote its own client
 * before finding the CLI fallback, which only client-setup.md described and
 * which an agent without the tools cannot fetch_docs. The commands are held
 * here to the ones that doc gives, with --url only for a dashboard that is not
 * Backenly Cloud's (the CLI's default).
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { KEY_PLACEHOLDER, midSessionCommands } from '@/components/connect/AgentInstallGuide'

const doc = readFileSync(join(process.cwd(), 'public/docs/agents/client-setup.md'), 'utf8')
const setup = readFileSync(join(process.cwd(), 'components/connect/AgentSetup.tsx'), 'utf8')
const PROJECT = 'fb0ccc54-385e-4a30-8330-1c212530b0db'

describe('the mid-session fallback the Connect page shows', () => {
  const original = process.env.NEXT_PUBLIC_APP_URL
  afterEach(() => {
    if (original === undefined) delete process.env.NEXT_PUBLIC_APP_URL
    else process.env.NEXT_PUBLIC_APP_URL = original
  })

  it('is the documented link and call, for this project', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://backenly.com'
    const { link, call, doc: url } = midSessionCommands(PROJECT)
    expect(link).toBe(`npx -y @backenly/cli@latest link --project ${PROJECT} --key ${KEY_PLACEHOLDER}`)
    expect(call).toBe('npx -y @backenly/cli@latest call read_backend_state')
    expect(url).toBe('https://backenly.com/docs/agents/client-setup.md')
    // The same commands the doc gives.
    expect(doc).toContain('npx -y @backenly/cli@latest link --project <id> --key <scoped-key>')
    expect(doc).toContain(call)
  })

  it('points the CLI at a self-hosted dashboard, which the CLI does not default to', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://backend.example.test'
    expect(midSessionCommands(PROJECT).link).toBe(
      `npx -y @backenly/cli@latest link --project ${PROJECT} --key ${KEY_PLACEHOLDER} --url https://backend.example.test`,
    )
  })

  it('is shown in both places the install command is', () => {
    // The setup panel tells it the browser sign-in is chosen: then the line says the CLI takes a key.
    // Each carries the key the panel generated, once there is one (session-line-shows-generated-key.spec.tsx).
    expect(setup.match(/<MidSessionLine projectId=\{projectId\}(?: signIn=\{signIn\})? rawKey=\{key(?:\?\.rawKey \?\? null|\.rawKey)\} \/>/g)?.length).toBe(2)
  })
})
