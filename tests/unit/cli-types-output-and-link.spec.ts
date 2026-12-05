/**
 * `backenly types`, `backenly openapi` and `backenly link`: where their output goes.
 *
 * The SDK README told people to run `npx @backenly/cli types > src/backenly.types.ts`.
 * The CLI wrote the types to ./backenly.types.ts and printed its status line on
 * stdout, so the redirect produced a file holding only "✔ backenly.types.ts
 * (schema hash …)" (production audit 2026-12-05, W5). Status lines now go to
 * stderr, `--out -` prints the output, and a stdout redirected to a file gets
 * the output too. A pipe is not a file, so a run from an agent or CI without
 * --out still writes the default file.
 *
 * `link` said it gitignores .backenly/, and did so only when a .gitignore
 * already existed.
 *
 * The real CLI runs as a child process against a local server.
 */

jest.setTimeout(60_000)

import http from 'http'
import { AddressInfo } from 'net'
import { execFile, spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

const CLI = path.join(__dirname, '..', '..', 'packages', 'cli', 'bin', 'backenly.mjs')
const KEY = 'mcp_live_test_key'
const PROJECT = '6b1f3c2e-0d4a-4c8e-9a51-2f7d1e0b9c33'
const DTS = 'export interface Database {\n  posts: { Row: { id: string; title: string } }\n}\n'
const CLIENT = "import type { Database } from './backenly.types'\nexport const client = null\n"
const SPEC = { openapi: '3.0.3', info: { title: 'Shop', version: '1' }, paths: {} }

let server: http.Server
let base = ''

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://cli.test')
    if (url.pathname === '/api/cli/overview') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        project: { id: PROJECT, name: 'Shop' },
        schema: { tableCount: 1 },
        counts: { endpoints: 5, functions: 0 },
      }))
      return
    }
    if (url.pathname === '/api/cli/types') {
      const format = url.searchParams.get('format')
      if (format === 'openapi') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(SPEC))
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain', 'x-backenly-schema-hash': 'h123' })
      res.end(format === 'client' ? CLIENT : DTS)
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => new Promise<void>((r) => server.close(() => r())))

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'backenly-cli-'))
const env = { ...process.env, BACKENLY_API_KEY: '', BACKENLY_API_URL: '' }

/** The CLI with stdout and stderr as pipes, as an agent or CI runs it. */
function piped(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args, '--key', KEY, '--url', base], { cwd, env }, (err, stdout, stderr) =>
      resolve({ code: err ? (err as any).code ?? 1 : 0, stdout, stderr }))
  })
}

/** The CLI with stdout redirected to a file, as `backenly types > file` runs it. */
function redirected(args: string[], cwd: string, file: string): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const fd = fs.openSync(file, 'w')
    const child = spawn(process.execPath, [CLI, ...args, '--key', KEY, '--url', base], { cwd, env, stdio: ['ignore', fd, 'pipe'] })
    let stderr = ''
    child.stderr!.on('data', (c) => (stderr += c))
    child.on('close', (code) => {
      fs.closeSync(fd)
      resolve({ code: code ?? 1, stderr })
    })
  })
}

describe('backenly types', () => {
  it('writes only the types into a file stdout is redirected to', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'src-backenly.types.ts')
    const r = await redirected(['types'], dir, file)
    expect(r.code).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toBe(DTS)
    expect(fs.existsSync(path.join(dir, 'backenly.types.ts'))).toBe(false)
    expect(r.stderr).toContain('Types written to stdout (schema hash h123)')
  })

  it('writes ./backenly.types.ts when stdout is a pipe, and says so on stderr only', async () => {
    const dir = tempDir()
    const r = await piped(['types'], dir)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(fs.readFileSync(path.join(dir, 'backenly.types.ts'), 'utf8')).toBe(DTS)
    expect(r.stderr).toContain('backenly.types.ts (schema hash h123)')
  })

  it('prints the types with --out -, and writes no file', async () => {
    const dir = tempDir()
    const r = await piped(['types', '--out', '-'], dir)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(DTS)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('writes the file --out names, and the typed client beside the working directory', async () => {
    const dir = tempDir()
    fs.mkdirSync(path.join(dir, 'src'))
    const r = await piped(['types', '--client', '--out', 'src/backenly.types.ts'], dir)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(fs.readFileSync(path.join(dir, 'src', 'backenly.types.ts'), 'utf8')).toBe(DTS)
    expect(fs.readFileSync(path.join(dir, 'backenly.client.ts'), 'utf8')).toBe(CLIENT)
  })
})

describe('backenly openapi', () => {
  it('writes only the spec into a file stdout is redirected to', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'spec.json')
    const r = await redirected(['openapi'], dir, file)
    expect(r.code).toBe(0)
    expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(SPEC, null, 2) + '\n')
    expect(fs.existsSync(path.join(dir, 'backenly.openapi.json'))).toBe(false)
  })
})

describe('backenly link', () => {
  it('creates .gitignore with .backenly/ when the directory has none', async () => {
    const dir = tempDir()
    const r = await piped(['link', '--project', PROJECT], dir)
    expect(r.code).toBe(0)
    expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8').split('\n')).toContain('.backenly/')
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.backenly', 'config.json'), 'utf8'))).toMatchObject({ projectId: PROJECT })
  })

  it('adds .backenly/ to an existing .gitignore once, keeping what it had', async () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n')
    expect((await piped(['link', '--project', PROJECT], dir)).code).toBe(0)
    expect((await piped(['link', '--project', PROJECT], dir)).code).toBe(0)
    const lines = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8').split('\n')
    expect(lines[0]).toBe('node_modules/')
    expect(lines.filter((l) => l === '.backenly/')).toHaveLength(1)
  })
})
