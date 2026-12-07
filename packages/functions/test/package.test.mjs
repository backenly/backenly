/**
 * The package as a project that installed it sees it.
 *
 * A route module written as the docs write one, and a test written against
 * '@backenly/functions/local', typecheck with strict TypeScript under each
 * moduleResolution a project uses; the mistakes the field report was exposed
 * to (reading `sub` as though every token had it, using a token unchecked) do
 * not. Both entry points are one
 * module whether a project imports or requires them, so configure() from
 * '/local' is what the main entry runs on.
 *
 * Each project is a temporary directory holding a copy of what npm installs
 * (package.json and dist), never a link back into this checkout.
 *
 *   npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE = path.join(HERE, '..')
const TSC = path.join(PACKAGE, 'node_modules', 'typescript', 'bin', 'tsc')
const TYPE_ROOTS = path.join(PACKAGE, 'node_modules', '@types')

/** A project with the built package installed in node_modules, and the named fixtures in it. */
function project(fixtures, compilerOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backenly-functions-'))
  const installed = path.join(dir, 'node_modules', '@backenly', 'functions')
  fs.mkdirSync(installed, { recursive: true })
  fs.copyFileSync(path.join(PACKAGE, 'package.json'), path.join(installed, 'package.json'))
  fs.cpSync(path.join(PACKAGE, 'dist'), path.join(installed, 'dist'), { recursive: true })
  for (const name of fixtures) fs.copyFileSync(path.join(HERE, 'fixtures', name), path.join(dir, name))
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        types: ['node'],
        typeRoots: [TYPE_ROOTS],
        ...compilerOptions,
      },
      files: fixtures,
    }),
  )
  return dir
}

function tsc(dir) {
  const run = spawnSync(process.execPath, [TSC, '-p', dir, '--pretty', 'false'], { encoding: 'utf8' })
  return { status: run.status, output: `${run.stdout ?? ''}${run.stderr ?? ''}` }
}

function withProject(fixtures, compilerOptions, check) {
  const dir = project(fixtures, compilerOptions)
  try {
    check(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const RESOLUTIONS = [
  ['node16', { module: 'node16', moduleResolution: 'node16' }],
  ['bundler', { module: 'esnext', moduleResolution: 'bundler' }],
  ['node10', { module: 'commonjs', moduleResolution: 'node10' }],
]

for (const [name, options] of RESOLUTIONS) {
  test(`a route module and its local test typecheck, strict, with moduleResolution ${name}`, () => {
    withProject(['route.ts', 'local-usage.ts'], options, (dir) => {
      const { status, output } = tsc(dir)
      assert.equal(status, 0, output)
    })
  })
}

test('the types refuse sub read as always there, a token used unchecked and the array form of $transaction', () => {
  withProject(['misuse.ts'], RESOLUTIONS[0][1], (dir) => {
    const { status, output } = tsc(dir)
    assert.notEqual(status, 0, 'misuse.ts typechecked')
    const errors = output.split('\n').filter((line) => /error TS\d+/.test(line))
    assert.deepEqual(
      errors.map((line) => Number(line.match(/misuse\.ts\((\d+),/)?.[1])),
      [6, 7, 8],
      output,
    )
    // sub is a session token's; a token from before sessions has none, and userId is in every token.
    assert.match(errors[0], /Type 'string \| undefined' is not assignable to type 'string'/)
    assert.match(errors[1], /possibly 'null'/)
    assert.match(errors[2], /error TS2345/)
  })
})

test('import and require reach one module, so configure() from /local is what the main entry runs on', () => {
  withProject([], {}, (dir) => {
    fs.writeFileSync(
      path.join(dir, 'check.mjs'),
      [
        "import { createRequire } from 'node:module'",
        "import { db, verifyToken } from '@backenly/functions'",
        "import { configure, signToken } from '@backenly/functions/local'",
        'const require = createRequire(import.meta.url)',
        "const cjs = require('@backenly/functions')",
        "const cjsLocal = require('@backenly/functions/local')",
        "configure({ databaseUrl: 'postgresql://localhost:1/never', schema: 'app', jwtSecret: 'a-local-secret' })",
        "if (verifyToken(signToken({ userId: 'u1' }))?.userId !== 'u1') throw new Error('import: /local configured another module')",
        "if (cjs.verifyToken(cjsLocal.signToken({ userId: 'u2' }))?.userId !== 'u2') throw new Error('require: /local configured another module')",
        "if (cjs.db !== db) throw new Error('import and require loaded two copies')",
        "console.log('one module')",
      ].join('\n'),
    )
    // The package's own dependency (jsonwebtoken) from this checkout's install, as npm would have put it beside it.
    const run = spawnSync(process.execPath, ['check.mjs'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, NODE_PATH: path.join(PACKAGE, 'node_modules') },
    })
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`)
    assert.equal(run.stdout.trim(), 'one module')
  })
})
