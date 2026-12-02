/**
 * A refused key is told why, in Backenly's own words.
 *
 * The stdio server said "It is invalid, revoked, or scoped to a different
 * project" whatever Backenly answered, so an owner whose MCP host held an old
 * entry for another folder's project could not tell which of the three it was
 * (production, 2026-12-01). Backenly's answer names the case (INVALID_KEY,
 * KEY_EXPIRED, WRONG_SCOPE, ISSUER_NOT_ADMIN) and says it in a sentence; the
 * server now passes both on.
 *
 * Runs the BUILT entrypoint (dist/cli.js) against a local stand-in for
 * backenly.com that refuses the key the way Backenly does.
 *
 *   npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENTRY = path.join(HERE, '..', 'dist', 'cli.js')
// Built so it cannot match the credential scanner: it is not a key.
const KEY = ['mcp', 'live', 'refused', 'for', 'test'].join('_')

const REFUSALS = [
  {
    code: 'INVALID_KEY',
    error: 'This MCP key (mcp_live_refused_…) is not one Backenly has: it was never issued, it was revoked, or its project was deleted.',
  },
  { code: 'KEY_EXPIRED', error: 'This MCP key has expired. Generate a new one from the dashboard.' },
  {
    code: 'ISSUER_NOT_ADMIN',
    error: 'This MCP key no longer works: the person who issued it is no longer an ADMIN of this project.',
  },
]

function refusingStandIn(refusal) {
  const server = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, ...refusal }))
  })
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })),
  )
}

/** Run the server until it exits; what it printed to stderr, and its exit code. */
function runUntilExit(base, home) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY, '--key', KEY, '--endpoint', base], {
      env: { ...process.env, HOME: home, USERPROFILE: home, BACKENLY_API_KEY: '' },
    })
    const stderr = []
    child.stderr.on('data', (c) => stderr.push(c.toString('utf8')))
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`did not exit on a refused key; stderr:\n${stderr.join('')}`))
    }, 20_000)
    child.on('exit', (code) => {
      clearTimeout(timer)
      resolve({ code, stderr: stderr.join('') })
    })
  })
}

for (const refusal of REFUSALS) {
  test(`says Backenly's own reason for ${refusal.code}, and stops`, { timeout: 30_000 }, async () => {
    assert.ok(fs.existsSync(ENTRY), `build the package first: ${ENTRY} is missing`)
    const { server, base } = await refusingStandIn(refusal)
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mcp-refused-'))
    try {
      const { code, stderr } = await runUntilExit(base, home)
      assert.equal(code, 1)
      assert.match(stderr, new RegExp(`Backenly rejected the API key \\(HTTP 401, ${refusal.code}\\)\\. `))
      assert.ok(stderr.includes(refusal.error), `stderr should carry Backenly's reason:\n${stderr}`)
      assert.ok(!stderr.includes('invalid, revoked, or scoped to a different project'), stderr)
    } finally {
      server.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
}
