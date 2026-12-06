/**
 * Install the change ledger's guard triggers in a test database.
 *
 * `prisma db push` builds test databases from the schema and knows nothing of
 * triggers, so a suite that relies on the guard (status edges, write-once
 * evidence, append-only events, immutable attribution) installs exactly what
 * the migrations install: the section between their BEGIN and END markers,
 * read from the files themselves so the test cannot drift from what ships.
 * The ledger's migration installs the guard and a later one may replace part
 * of it (20261203120000_merge_authorship keeps a merge's authorship), so every
 * migration's section is run, oldest first, as a migrated database ran them.
 *
 * Multi-statement, so it goes over a plain pg client (Prisma prepares one
 * statement at a time). Serialised by an advisory lock, because suites run in
 * parallel and two concurrent CREATE OR REPLACE FUNCTION on one function fail.
 */

import fs from 'fs'
import path from 'path'
import { Client } from 'pg'

const CANONICAL = 'prisma/migrations-canonical'
const INSTALLED_BY = '20261018120000_backend_change_ledger'
const BEGIN = '-- BEGIN backend change guard'
const END = '-- END backend change guard'

export function changeLedgerGuardSql(): string {
  const dir = path.join(process.cwd(), CANONICAL)
  const sections: Array<{ id: string; sql: string }> = []
  for (const id of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, id, 'migration.sql')
    if (!fs.existsSync(file)) continue
    const sql = fs.readFileSync(file, 'utf8')
    const start = sql.indexOf(BEGIN)
    const end = sql.indexOf(END)
    if (start < 0 && end < 0) continue
    if (start < 0 || end < start) throw new Error(`${CANONICAL}/${id} has a malformed backend change guard section`)
    sections.push({ id, sql: sql.slice(start, end) })
  }
  if (sections[0]?.id !== INSTALLED_BY) throw new Error(`${CANONICAL}/${INSTALLED_BY} has no backend change guard section`)
  return sections.map((s) => s.sql).join('\n')
}

export async function installChangeLedgerGuard(): Promise<void> {
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    await client.query(`SELECT pg_advisory_lock(hashtext('backenly-test:change-ledger-guard'))`)
    try {
      await client.query(changeLedgerGuardSql())
    } finally {
      await client.query(`SELECT pg_advisory_unlock(hashtext('backenly-test:change-ledger-guard'))`)
    }
  } finally {
    await client.end()
  }
}
