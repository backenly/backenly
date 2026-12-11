/**
 * The /agents pages: how one coding agent connects to a Backenly project, and
 * what is particular to that agent. Each page carries only its own agent's
 * details; what every client shares (the tools, the approvals) lives on /mcp,
 * and each page links there.
 *
 * Every fact is a claim about the product, so the parts that can drift are
 * held to their source by tests/unit/agent-pages-conformance.spec.ts: the
 * commands against public/docs/agents/client-setup.md and the stdio package,
 * the Cursor blocks against the Connect page's own builders, the tool counts
 * against the catalog, the skill and rule files against the CLI that writes
 * them, and the error codes against the code that returns them.
 *
 * Strings with `backticks` render as inline code (withCode). FAQ answers are
 * plain text, because the FAQPage structured data repeats them verbatim.
 */

import { ADVERTISED_TOOL_COUNT, INSTALLS, MCP_ENDPOINT, READ_ONLY_TOOL_COUNT } from '@/app/mcp/data'

/** The last real edit to the agent pages' content, for the sitemap and the article dates. */
export const AGENTS_UPDATED = '2026-11-30'

/**
 * One page per coding agent Backenly documents a setup for
 * (public/docs/agents/client-setup.md). A host joins only once its setup is
 * written there and printed by the Connect page, so every block here has been
 * run against that host.
 */
export const AGENT_SLUGS = ['claude-code', 'cursor', 'codex', 'cline', 'antigravity'] as const
export type AgentSlug = (typeof AGENT_SLUGS)[number]

export type FaqItem = { q: string; a: string }
export type NextItem = { href: string; meta: string; title: string; body: string }
export type Cell = { title: string; body: string; code?: string }

/** What every agent page has, whatever its sections. */
export type AgentPageBase = {
  slug: AgentSlug
  name: string
  metaTitle: string
  metaDescription: string
  title: string
  lede: string
  faq: FaqItem[]
  next: NextItem[]
  close: { title: string; lede: string }
}

const installCode = (id: string) => {
  const install = INSTALLS.find((i) => i.id === id)
  if (!install) throw new Error(`app/mcp/data.ts has no install "${id}"`)
  return install.code
}

/**
 * The same-session fallback, three of the lines client-setup.md gives agents.
 * Both pages show it, because both hosts read MCP config only when a session
 * starts.
 */
export const CLI_FALLBACK = [
  'npx -y @backenly/cli@latest link --project <id> --key <scoped-key>',
  'npx -y @backenly/cli@latest call read_backend_state',
  'npx -y @backenly/cli@latest chat "add a likes counter to posts"',
].join('\n')

/** Every agent page links the others; this is the other four, for one page. */
const otherAgents = (self: AgentSlug): NextItem[] =>
  (
    [
      { slug: 'claude-code', meta: 'Claude Code', title: 'Backenly in Claude Code', body: 'Three ways to connect, and what to do before the tools load.' },
      { slug: 'cursor', meta: 'Cursor', title: 'Backenly in Cursor', body: 'The mcp.json block, and why it belongs in your user config.' },
      { slug: 'codex', meta: 'Codex', title: 'Backenly in Codex', body: 'One codex mcp add command, or a table in config.toml.' },
      { slug: 'cline', meta: 'Cline', title: 'Backenly in Cline', body: 'The cline_mcp_settings.json block, and the field Cursor does not need.' },
      { slug: 'antigravity', meta: 'Antigravity', title: 'Backenly in Antigravity', body: 'The mcp_config.json block, and why it names serverUrl.' },
    ] as const
  )
    .filter((a) => a.slug !== self)
    .map(({ slug, ...rest }) => ({ href: `/agents/${slug}`, ...rest }))

const NEXT_DOCS: NextItem[] = [
  { href: '/docs/connect', meta: 'Docs', title: 'Connect, step by step', body: 'Creating a key, every client’s setup, and how your app connects.' },
  { href: '/mcp', meta: 'MCP server', title: `The ${ADVERTISED_TOOL_COUNT} tools`, body: 'What each tool is for, and which actions wait for a person.' },
  { href: '/guides/safe-ai-database-changes', meta: 'Guide', title: 'Safe database changes with AI agents', body: 'How a schema change is checked, applied and recovered.' },
]

/* ── Claude Code ─────────────────────────────────────────────────────────── */

export type ClaudeCodePage = AgentPageBase & {
  installs: (Cell & { id: string; code: string })[]
  keyFree: string
  /** The command `npx @backenly/mcp-server init` prints for Claude Code. */
  keyFreeCommand: string
  session: {
    now: Cell & { code: string; note: string }
    next: Cell & { prompt: string }
  }
  context: Cell[]
  access: Cell[]
  /** The section headings, in page order; the page and its Markdown copy both read them. */
  headings: { install: string; conversation: string; context: string; access: string; faq: string }
}

const CLAUDE_KEY_FREE = 'claude mcp add backenly -- npx -y @backenly/mcp-server'

export const CLAUDE_CODE: ClaudeCodePage = {
  slug: 'claude-code',
  name: 'Claude Code',
  metaTitle: 'A Postgres database and backend for Claude Code',
  metaDescription:
    'Add Backenly to Claude Code with a key, a browser sign-in or the local package, and keep working before its MCP tools load. Destructive changes wait for you.',
  title: 'A Postgres backend for Claude Code',
  lede: 'Claude Code builds and runs a Backenly project over MCP: tables, row-level security, auth, storage and functions. One command connects it, and anything destructive waits for you.',

  headings: {
    install: 'Add it in one command. Then start a new session.',
    conversation: 'Tools arrive next session. The CLI works until then.',
    context: 'What Claude Code is told. By the server and the repo.',
    access: 'What the key reaches. Only what you allow.',
    faq: 'Questions about Claude Code',
  },

  installs: [
    {
      id: 'claude-code-remote',
      title: 'Remote, with a key',
      body: 'Nothing to install. The key comes from your project’s Connect page, under Agents, and travels in the `x-api-key` header.',
      code: installCode('claude-code-remote'),
    },
    {
      id: 'claude-code-oauth',
      title: 'Remote, with a browser sign-in',
      body: 'No key in the command. Run `/mcp`, pick `backenly` and choose Authenticate. On backenly.com you pick the project, and Read only is selected to start: choose Read and write to let Claude Code make changes.',
      code: installCode('claude-code-oauth'),
    },
    {
      id: 'claude-code-stdio',
      title: 'Local, over stdio',
      body: 'The `@backenly/mcp-server` package, on Node.js 20 or later. It serves the same tools and results as the remote endpoint, and checks the project id against the key when it starts.',
      code: installCode('claude-code-stdio'),
    },
  ],
  keyFree: `To keep the key out of the command, run \`npx @backenly/mcp-server init\` once. It checks the key and saves it to \`~/.backenly/mcp.json\`, readable only by you, and the command becomes \`${CLAUDE_KEY_FREE}\`.`,
  keyFreeCommand: CLAUDE_KEY_FREE,

  session: {
    now: {
      title: 'In this conversation',
      body: 'A server added mid-conversation is not in this conversation’s tool list, and retrying will not change that. Claude Code can call every Backenly tool from the shell instead, with the same key and the same approval rules.',
      code: CLI_FALLBACK,
      note: '`link` checks the key belongs to the project, stores it in `.backenly/config.json`, and adds `.backenly/` to `.gitignore`, creating the file when the repository has none.',
    },
    next: {
      title: 'In the next one',
      body: 'Run `/exit`, then `claude --continue`, or open a new tab in the VS Code extension. `/mcp` lists `backenly` once it is connected. Then ask for the backend’s state:',
      prompt: 'Call Backenly’s read_backend_state tool and tell me what exists in this project.',
    },
  },

  context: [
    {
      title: 'Instructions on connect',
      body: 'The server sends them when the connection opens, and Claude Code adds them to the agent’s context: read the backend’s state before changing anything, say which project it is connected to, and never put the `mcp_live_` key in app code.',
    },
    {
      title: 'The docs in one call',
      body: '`fetch_docs` returns Backenly’s agent guide in full: at most 40,000 characters, about 10,000 tokens, inside Claude Code’s default limit of 25,000 tokens on one tool result.',
    },
    {
      title: 'A skill in the repository',
      body: 'One command writes `.claude/skills/backenly/SKILL.md` from backenly.com/skill.md: which tool does what, the order that works, the error codes to branch on, and which key an app needs.',
      code: 'npx -y @backenly/cli@latest install-skill --agent claude',
    },
  ],

  access: [
    {
      title: 'One project per key',
      body: 'Every key and browser sign-in is bound to one project, so a leaked credential reaches that project and nothing else. `connect { action: "whoami" }` tells Claude Code which one it is on.',
    },
    {
      title: 'Read-only, if you choose',
      body: `A read-only key or sign-in sees ${READ_ONLY_TOOL_COUNT} tools instead of ${ADVERTISED_TOOL_COUNT}, and a write called anyway is refused with \`READ_ONLY_KEY\`. A person chooses it, and Claude Code cannot upgrade its own key.`,
    },
    {
      title: 'Not the key your app uses',
      body: 'The runtime API your app calls refuses an MCP key with `MCP_KEY_IN_APP`. Claude Code creates the app’s own publishable key with `connect { action: "create_api_key" }`.',
    },
    {
      title: 'Destructive actions wait for you',
      body: 'A `DROP TABLE` sent to `apply_migration` on its own is parked on the project’s Autonomy page until a person approves it, and so are deploying, rolling back and revoking a key. `TRUNCATE`, or a `DROP TABLE` inside a larger migration, is refused with `DESTRUCTIVE_REFUSED`.',
    },
  ],

  faq: [
    {
      q: 'Which of the three installs should I use?',
      a: 'The remote URL with a key is the shortest, with nothing to install. The browser sign-in puts no key in the command and starts read-only. The local package needs Node.js 20 or later and serves the same tools and results as the remote endpoint.',
    },
    {
      q: 'Claude Code does not show the Backenly tools. What is wrong?',
      a: 'Usually the server was added during the conversation: its tools arrive in the next one, and the CLI works until then. If /mcp lists backenly but calls fail, check the header. The key belongs in x-api-key; sent as Authorization: Bearer, it is read as a sign-in token and refused with INVALID_TOKEN. INVALID_KEY means the key was revoked or mistyped, so generate a new one on the Connect page.',
    },
    {
      q: 'Does it work with my existing PostgreSQL database?',
      a: 'No. Claude Code operates a Backenly project, on Backenly Cloud or your own self-hosted Backenly, and Backenly manages that project’s PostgreSQL schema. You can still connect to that database directly with a connection string, and export it with pg_dump.',
    },
    {
      q: 'Can Claude Code drop a table or delete my data?',
      a: 'Not on its own. A DROP TABLE sent to apply_migration on its own, or a request to drop or empty a table through backend_chat, is parked until a person approves it on the Autonomy page, and apply_migration refuses TRUNCATE or a DROP TABLE inside a larger migration. Row inserts, updates and deletes run as normal, and an update or delete needs a non-empty filter.',
    },
    {
      q: 'Claude Code changed something I did not want. Can I undo it?',
      a: 'Yes, from the project’s History: restore that one change, or everything back to a point. History covers the schema, auth, storage, functions, webhooks, environment variables, keys, integrations, allowed origins and allowed database addresses, and each restore is checked before it runs. Data your app wrote since is never rewound, and a restore that would affect it waits for your approval. Claude Code can ask for a restore, but only you can approve one.',
    },
    {
      q: 'Does it work with a self-hosted Backenly?',
      a: 'Yes. Use your instance’s /api/mcp as the remote URL, or add --endpoint with your instance’s address to the local command. Keys and projects come from your own dashboard.',
    },
  ],

  next: [...NEXT_DOCS, ...otherAgents('claude-code')],

  close: {
    // A no-break space keeps the product's name on one line of the close.
    title: 'Give Claude\u00a0Code a backend',
    lede: 'One free project, no credit card. Connect it in one command.',
  },
}

/* ── Cursor ──────────────────────────────────────────────────────────────── */

export type CursorPage = AgentPageBase & {
  configs: (Cell & { id: 'remote' | 'local'; code: string })[]
  configNote: string
  placement: Cell[]
  rules: Cell & { code: string }
  fallback: Cell & { code: string; note: string }
  /** The section headings, in page order; the page and its Markdown copy both read them. */
  headings: { config: string; placement: string; context: string; faq: string }
}

/** The remote block, exactly as /mcp shows it. */
const CURSOR_REMOTE = installCode('cursor')

/**
 * The Connect page's local block (components/connect/AgentInstallGuide.tsx
 * stdioJson), placeholders in. The args are set in pairs, as the npm README
 * writes them, so the block reads inside a half-width cell.
 */
const CURSOR_LOCAL = `{
  "mcpServers": {
    "backenly": {
      "command": "npx",
      "args": [
        "-y", "@backenly/mcp-server",
        "--project", "<id>",
        "--key", "<scoped-key>"
      ]
    }
  }
}`

/** The block `npx @backenly/mcp-server init` prints once the key is saved (packages/mcp-server/src/init.ts). */
const CURSOR_KEY_FREE = `{
  "mcpServers": {
    "backenly": {
      "command": "npx",
      "args": ["-y", "@backenly/mcp-server"]
    }
  }
}`

export const CURSOR: CursorPage = {
  slug: 'cursor',
  name: 'Cursor',
  metaTitle: 'Cursor MCP setup for a Postgres backend',
  metaDescription:
    'The mcp.json block that connects Cursor to a Backenly project over MCP, why it belongs in your user config, and the rule file that teaches the agent Backenly.',
  title: 'Connect Cursor to Backenly',
  lede: 'Cursor’s agent reaches Backenly through one block in mcp.json. It then builds and runs a Backenly project: tables, auth, storage and functions, with anything destructive held for you.',

  headings: {
    config: 'One block in mcp.json. In your user config.',
    placement: 'Where the key lives. Out of the repository.',
    context: 'Teach the agent Backenly. Even before the tools load.',
    faq: 'Questions about Cursor',
  },

  configs: [
    {
      id: 'remote',
      title: 'Remote',
      body: 'Nothing to install. Cursor infers the transport from the `url`, so the block needs no `type` field.',
      code: CURSOR_REMOTE,
    },
    {
      id: 'local',
      title: 'Local, over stdio',
      body: 'Runs the `@backenly/mcp-server` package through npx, on Node.js 20 or later. On a self-hosted Backenly, the args end with `--endpoint` and your instance’s address.',
      code: CURSOR_LOCAL,
    },
  ],
  configNote:
    'Save the file, then reload the Cursor window. Your project’s Connect page, under Agents, prints both blocks with the project id and key filled in.',

  placement: [
    {
      title: '~/.cursor/mcp.json',
      body: 'Where the block goes. Your user config sits outside every repository, so the key is never committed beside the app.',
    },
    {
      title: '.cursor/mcp.json in the project',
      body: 'Committed with the repository, next to the code the agent writes. An agent building a frontend once shipped its own MCP key in the bundle. The runtime API now refuses one with `MCP_KEY_IN_APP`; a key kept out of the repository never gets that far.',
    },
    {
      title: 'No key in either file',
      body: 'Run `npx @backenly/mcp-server init` once. It checks the key and saves it to `~/.backenly/mcp.json`, readable only by you. The local block then carries no key, so it can sit in a file you commit.',
      code: CURSOR_KEY_FREE,
    },
  ],

  rules: {
    title: 'A rule in .cursor/rules',
    body: 'One command writes `.cursor/rules/backenly.mdc`, marked `alwaysApply: true`. Its body is backenly.com/skill.md, the guide Backenly writes for agents: which tool to use for what, the error codes to branch on, and which key an app needs.',
    code: 'npx -y @backenly/cli@latest install-skill --agent cursor',
  },
  fallback: {
    title: 'Before the tools load',
    body: 'Cursor reads mcp.json when a session starts. Until the Backenly tools appear, the agent can run every one of them from the terminal, with the same key and the same approval rules.',
    code: CLI_FALLBACK,
    note: '`link` keeps the key in `.backenly/config.json` and adds `.backenly/` to `.gitignore`, creating the file when the repository has none.',
  },

  faq: [
    {
      q: 'Does the remote block need "type": "streamableHttp"?',
      a: 'Not in Cursor, which infers the transport from the url. Cline takes the same block but needs "type": "streamableHttp" in its remote entry; without it, Cline falls back to SSE and the endpoint answers 405.',
    },
    {
      q: 'Can I give Cursor read-only access?',
      a: `Yes. Choose read-only when you create the key on the Connect page. A read-only key sees ${READ_ONLY_TOOL_COUNT} tools instead of ${ADVERTISED_TOOL_COUNT}, and a write called anyway is refused with READ_ONLY_KEY before it runs. The agent cannot upgrade its own key.`,
    },
    {
      q: 'Can the agent work across several projects?',
      a: 'One key reaches one project, so a leaked key exposes that project and nothing else. The connect tool’s whoami action tells the agent which project and key it is acting as. Projects are created in the dashboard, not by the agent.',
    },
    {
      q: 'Does it work with my existing PostgreSQL database?',
      a: 'No. The MCP server operates a Backenly project, hosted on Backenly Cloud or on your own Backenly install, with a PostgreSQL schema that Backenly manages. You can still reach that database directly with a connection string from the Connect page, and export it with pg_dump.',
    },
    {
      q: 'What can the agent not do without me?',
      a: 'Anything destructive or irreversible. Dropping or emptying a table, dropping a column, deleting files or functions, deploying, rolling back and revoking keys are parked on the project’s Autonomy page until a person approves them, even when the agent sends the drop as SQL. The agent can request and poll with check_approval; it cannot approve.',
    },
    {
      q: 'Can I undo something the agent changed?',
      a: 'Yes, from the project’s History: restore that one change, or everything back to a point. History covers the schema, auth, storage, functions, webhooks, environment variables, keys, integrations, allowed origins and allowed database addresses, and each restore is checked before it runs. Data your app wrote since is never rewound, and a restore that would affect it waits for your approval. The agent can ask for a restore, but only you can approve one.',
    },
  ],

  next: [...NEXT_DOCS, ...otherAgents('cursor')],

  close: {
    title: 'Try it from Cursor',
    lede: 'One free project, no credit card. The Connect page prints your mcp.json block.',
  },
}

/* ── Codex, Cline and Antigravity ────────────────────────────────────────── */

/**
 * A host set up from one command or one block in a config file: Codex, Cline
 * and Antigravity. Each block is the one the Connect page prints
 * (components/connect/AgentInstallGuide.tsx) or /mcp shows (app/mcp/data.ts),
 * with placeholders in; tests/unit/agent-pages-conformance.spec.ts holds them
 * to those.
 */
export type ConfigAgentPage = AgentPageBase & {
  headings: { config: string; context: string; faq: string }
  configs: (Cell & { id: 'remote' | 'local'; code: string; language: 'bash' | 'json' | 'toml'; file?: string })[]
  configNote: string
  /** What the agent learns about Backenly, from the server and from the guide. */
  teach: Cell[]
  fallback: Cell & { code: string; note: string }
}

/** The stdio block Cursor, Cline and Antigravity share (the Connect page's stdioJson), placeholders in. */
const STDIO_JSON = CURSOR_LOCAL

const KEY_FREE_INIT = 'npx @backenly/mcp-server init'

/** What every config-file host is told, by the server and by the agent guide. */
const TEACH: Cell[] = [
  {
    title: 'Instructions on connect',
    body: 'The server sends them when the connection opens: read the backend’s state before changing anything, say which project it is connected to, and never put the `mcp_live_` key in app code.',
  },
  {
    title: 'The docs in one call',
    body: '`fetch_docs` returns Backenly’s agent guide in full, at most 40,000 characters, or one topic of it, such as `fetch_docs { topic: "database" }`.',
  },
  {
    title: 'The agent guide',
    body: 'backenly.com/skill.md is the guide Backenly writes for agents: which tool does what, the order that works, the error codes to branch on, and which key an app needs. Point the agent at it, or keep a copy in the repository.',
  },
]

const fallbackFor = (name: string): ConfigAgentPage['fallback'] => ({
  title: 'Before the tools load',
  body: `${name} reads its MCP servers when a session starts. Until the Backenly tools appear, the agent can run every one of them from the terminal, with the same key and the same approval rules.`,
  code: CLI_FALLBACK,
  note: '`link` keeps the key in `.backenly/config.json` and adds `.backenly/` to `.gitignore`, creating the file when the repository has none.',
})

/** The answers that hold for every host, as the Cursor page words them. */
const SHARED_FAQ = {
  readOnly: (name: string): FaqItem => ({
    q: `Can I give ${name} read-only access?`,
    a: `Yes. Choose read-only when you create the key on the Connect page. A read-only key sees ${READ_ONLY_TOOL_COUNT} tools instead of ${ADVERTISED_TOOL_COUNT}, and a write called anyway is refused with READ_ONLY_KEY before it runs. The agent cannot upgrade its own key.`,
  }),
  existingPostgres: CURSOR.faq.find((f) => /existing PostgreSQL database/.test(f.q))!,
  destructive: CURSOR.faq.find((f) => /without me/.test(f.q))!,
  undo: CURSOR.faq.find((f) => /undo/i.test(f.q))!,
}

export const CODEX: ConfigAgentPage = {
  slug: 'codex',
  name: 'Codex',
  metaTitle: 'Codex MCP setup for a Postgres backend',
  metaDescription:
    'Connect Codex to a Backenly Postgres backend over MCP with one codex mcp add command or a config.toml table. Anything destructive waits for your approval.',
  title: 'A Postgres backend for Codex',
  lede: 'Codex builds and runs a Backenly project over MCP: tables, row-level security, auth, storage and functions. One command connects it, and anything destructive waits for you.',
  headings: {
    config: 'One command, or one table in config.toml.',
    context: 'Teach the agent Backenly. Even before the tools load.',
    faq: 'Questions about Codex',
  },
  configs: [
    {
      id: 'local',
      title: 'Local, over stdio',
      body: 'Registers the `@backenly/mcp-server` package with Codex, on Node.js 20 or later. Run it in a terminal, then relaunch Codex.',
      code: installCode('codex'),
      language: 'bash',
    },
    {
      id: 'remote',
      title: 'Remote, in config.toml',
      body: 'Nothing to install. `codex mcp add` has no flag for a header, so the key goes in `~/.codex/config.toml` under `http_headers`, and Codex infers HTTP from the `url`. Relaunch Codex after saving; if the server is not picked up, add `[beta] rmcp = true`.',
      code: `[mcp_servers.backenly]\nurl = "${MCP_ENDPOINT}"\nhttp_headers = { "x-api-key" = "<scoped-key>" }`,
      language: 'toml',
      file: '~/.codex/config.toml',
    },
  ],
  configNote: `Your project’s Connect page, under Agents, prints both with the project id and key filled in. To keep the key out of the command, run \`${KEY_FREE_INIT}\` once: it saves the key to \`~/.backenly/mcp.json\`, readable only by you, and the command becomes \`codex mcp add backenly -- npx -y @backenly/mcp-server\`.`,
  teach: TEACH,
  fallback: fallbackFor('Codex'),
  faq: [
    {
      q: 'Why does the remote setup need config.toml?',
      a: 'Backenly’s endpoint reads the key from the x-api-key header, and codex mcp add has no flag for a header. So the remote form is a [mcp_servers.backenly] table in ~/.codex/config.toml with the key under http_headers. The local command needs no file edit.',
    },
    SHARED_FAQ.readOnly('Codex'),
    SHARED_FAQ.existingPostgres,
    SHARED_FAQ.destructive,
    SHARED_FAQ.undo,
    {
      q: 'Does it work with a self-hosted Backenly?',
      a: 'Yes. Add --endpoint with your instance’s address to the local command, or use your instance’s /api/mcp as the url in config.toml. Keys and projects come from your own dashboard.',
    },
  ],
  next: [...NEXT_DOCS, ...otherAgents('codex')],
  close: { title: 'Give Codex a backend', lede: 'One free project, no credit card. Connect it in one command.' },
}

export const CLINE: ConfigAgentPage = {
  slug: 'cline',
  name: 'Cline',
  metaTitle: 'Cline MCP setup for a Postgres backend',
  metaDescription:
    'The cline_mcp_settings.json block that connects Cline to a Backenly Postgres backend over MCP, and the one field it needs that Cursor does not.',
  title: 'Connect Cline to Backenly',
  lede: 'Cline reaches Backenly through one block in cline_mcp_settings.json. It then builds and runs a Backenly project: tables, auth, storage and functions, with anything destructive held for you.',
  headings: {
    config: 'One block in cline_mcp_settings.json.',
    context: 'Teach the agent Backenly. Even before the tools load.',
    faq: 'Questions about Cline',
  },
  configs: [
    {
      id: 'remote',
      title: 'Remote',
      body: 'Nothing to install. The entry must set `"type": "streamableHttp"`: without it Cline falls back to SSE, and the endpoint answers 405.',
      code: installCode('cline'),
      language: 'json',
      file: 'cline_mcp_settings.json',
    },
    {
      id: 'local',
      title: 'Local, over stdio',
      body: 'Runs the `@backenly/mcp-server` package through npx, on Node.js 20 or later, in the same block Cursor takes. On a self-hosted Backenly, the args end with `--endpoint` and your instance’s address.',
      code: STDIO_JSON,
      language: 'json',
      file: 'cline_mcp_settings.json',
    },
  ],
  configNote: `MCP hosts read their server configuration when a session starts, so save the file before you start the conversation. To keep the key out of the file, run \`${KEY_FREE_INIT}\` once: it saves the key to \`~/.backenly/mcp.json\`, readable only by you, and the local block then needs no \`--project\` or \`--key\`.`,
  teach: TEACH,
  fallback: fallbackFor('Cline'),
  faq: [
    {
      q: 'Why does Cline need "type": "streamableHttp" when Cursor does not?',
      a: 'Cursor infers the transport from the url. Cline does not: without the type field it connects over SSE, and Backenly’s endpoint answers 405. The local block over stdio needs no type field in either host.',
    },
    SHARED_FAQ.readOnly('Cline'),
    SHARED_FAQ.existingPostgres,
    SHARED_FAQ.destructive,
    SHARED_FAQ.undo,
    {
      q: 'Does it work with a self-hosted Backenly?',
      a: 'Yes. Use your instance’s /api/mcp as the url, or end the local block’s args with --endpoint and your instance’s address. Keys and projects come from your own dashboard.',
    },
  ],
  next: [...NEXT_DOCS, ...otherAgents('cline')],
  close: { title: 'Give Cline a backend', lede: 'One free project, no credit card. Paste one block and start a new task.' },
}

export const ANTIGRAVITY: ConfigAgentPage = {
  slug: 'antigravity',
  name: 'Antigravity',
  metaTitle: 'Antigravity MCP setup for a Postgres backend',
  metaDescription:
    'The mcp_config.json block that connects Antigravity to a Backenly Postgres backend over MCP, and why its remote entry names serverUrl, not url.',
  title: 'Connect Antigravity to Backenly',
  lede: 'Antigravity’s agent reaches Backenly through one block in mcp_config.json. It then builds and runs a Backenly project: tables, auth, storage and functions, with anything destructive held for you.',
  headings: {
    config: 'One block in mcp_config.json. Then restart.',
    context: 'Teach the agent Backenly. Even before the tools load.',
    faq: 'Questions about Antigravity',
  },
  configs: [
    {
      id: 'remote',
      title: 'Remote',
      body: 'Nothing to install. Antigravity names the endpoint `serverUrl`, not `url`, so a block copied from Cursor never connects.',
      code: `{\n  "mcpServers": {\n    "backenly": {\n      "serverUrl": "${MCP_ENDPOINT}",\n      "headers": {\n        "x-api-key": "<scoped-key>"\n      }\n    }\n  }\n}`,
      language: 'json',
      file: 'mcp_config.json',
    },
    {
      id: 'local',
      title: 'Local, over stdio',
      body: 'Runs the `@backenly/mcp-server` package through npx, on Node.js 20 or later. On a self-hosted Backenly, the args end with `--endpoint` and your instance’s address.',
      code: STDIO_JSON,
      language: 'json',
      file: 'mcp_config.json',
    },
  ],
  configNote:
    'Open the file from the Agent panel: ⋯ → MCP Servers → Manage MCP Servers → View raw config. Save it, then restart Antigravity. Your project’s Connect page, under Agents, prints both blocks with the project id and key filled in.',
  teach: TEACH,
  fallback: fallbackFor('Antigravity'),
  faq: [
    {
      q: 'Why serverUrl and not url?',
      a: 'Antigravity’s config has no url field for a remote server: it reads serverUrl. A block written for Cursor, with url, never connects in Antigravity. The local block over stdio is the same in both.',
    },
    SHARED_FAQ.readOnly('Antigravity'),
    SHARED_FAQ.existingPostgres,
    SHARED_FAQ.destructive,
    SHARED_FAQ.undo,
    {
      q: 'Does it work with a self-hosted Backenly?',
      a: 'Yes. Use your instance’s /api/mcp as the serverUrl, or end the local block’s args with --endpoint and your instance’s address. Keys and projects come from your own dashboard.',
    },
  ],
  next: [...NEXT_DOCS, ...otherAgents('antigravity')],
  close: { title: 'Give Antigravity a backend', lede: 'One free project, no credit card. Paste one block and restart.' },
}

export const CONFIG_AGENTS = { codex: CODEX, cline: CLINE, antigravity: ANTIGRAVITY } as const

export const AGENTS: Record<AgentSlug, AgentPageBase> = {
  'claude-code': CLAUDE_CODE,
  cursor: CURSOR,
  codex: CODEX,
  cline: CLINE,
  antigravity: ANTIGRAVITY,
}

export { MCP_ENDPOINT }
