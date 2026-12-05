/**
 * The Supabase-compatible client sends a single-value filter as PostgREST
 * reads it: the value after `eq.` as written, with quotes only inside in.(…).
 *
 * PostgREST takes everything after a single-value operator as the value, quote
 * marks included: a query-string filter is parsed with `pOpExpr pSingleVal`, and
 * `pSingleVal = toS <$> many anyChar` (PostgREST v14.15,
 * src/PostgREST/ApiRequest/QueryParams.hs). Double quotes are an escape only in
 * a list, `in.(…)` (`pListElement`, `pQuotedValue`), and in logic trees such as
 * `or=(…)`. The client quoted every value with a dot, comma, bracket, quote or
 * space, so `.eq('email', 'ana@example.com')` compared against the address in
 * quote marks and matched nothing, and `.eq('price', '19.99')` was refused as
 * not a number. postgrest-js sends these values as written too.
 *
 * Below, the client's requests are answered by a small stand-in that reads a
 * filter value the way PostgREST does (the rule above), over two rows.
 */

import { BackenlySupabaseCompat } from '@backenly/sdk/supabase'

interface Row { id: number; email: string; price: number; name: string }
const ROWS: Row[] = [
  { id: 1, email: 'ana@example.com', price: 19.99, name: 'Ceramic coffee mug' },
  { id: 2, email: 'ben@example.com', price: 5, name: 'Notebook (A5)' },
]

/** PostgREST's list value: `(a,"b,c")`, each element quoted with backslash escapes, or bare up to `,` or `)`. */
function listOf(text: string): string[] | null {
  if (!text.startsWith('(') || !text.endsWith(')')) return null
  const out: string[] = []
  let i = 1
  while (i < text.length - 1) {
    if (text[i] === '"') {
      let v = ''
      i++
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i++
        v += text[i++]
      }
      i++ // closing quote
      out.push(v)
    } else {
      let v = ''
      while (i < text.length - 1 && text[i] !== ',') v += text[i++]
      out.push(v)
    }
    if (text[i] === ',') i++
  }
  return out
}

/** One filter over one row, or a PostgREST-style refusal. */
function matches(row: Row, column: keyof Row, expr: string): boolean | { status: number; code: string; message: string } {
  let negate = false
  let rest = expr
  if (rest.startsWith('not.')) {
    negate = true
    rest = rest.slice(4)
  }
  const dot = rest.indexOf('.')
  const op = rest.slice(0, dot)
  const value = rest.slice(dot + 1) // everything after the operator, as PostgREST takes it
  const cell = row[column]
  const asCell = (v: string): string | number | { status: number; code: string; message: string } => {
    if (typeof cell !== 'number') return v
    const n = Number(v)
    return v.trim() !== '' && Number.isFinite(n) ? n : { status: 400, code: '22P02', message: `invalid input syntax for type numeric: "${v}"` }
  }
  let hit: boolean
  if (op === 'in') {
    const items = listOf(value)
    if (!items) return { status: 400, code: 'PGRST100', message: `failed to parse filter (in.${value})` }
    const typed = items.map(asCell)
    const bad = typed.find((t) => typeof t === 'object')
    if (bad) return bad as { status: number; code: string; message: string }
    hit = typed.includes(cell)
  } else if (op === 'ilike') {
    const pattern = new RegExp(`^${value.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i')
    hit = pattern.test(String(cell))
  } else {
    const v = asCell(value)
    if (typeof v === 'object') return v
    if (op === 'eq') hit = cell === v
    else if (op === 'neq') hit = cell !== v
    else if (op === 'gte') hit = (cell as number) >= (v as number)
    else if (op === 'lt') hit = (cell as number) < (v as number)
    else return { status: 400, code: 'PGRST100', message: `unknown operator ${op}` }
  }
  return negate ? !hit : hit
}

function postgrest(path: string): { status: number; body: unknown } {
  const qs = path.split('?')[1] ?? ''
  let rows: Row[] = [...ROWS]
  for (const pair of qs.split('&').filter(Boolean)) {
    const i = pair.indexOf('=')
    const key = decodeURIComponent(pair.slice(0, i))
    const expr = decodeURIComponent(pair.slice(i + 1))
    if (['select', 'order', 'limit', 'offset'].includes(key)) continue
    const kept: Row[] = []
    for (const row of rows) {
      const m = matches(row, key as keyof Row, expr)
      if (typeof m === 'object') return { status: m.status, body: { code: m.code, message: m.message, details: null, hint: null } }
      if (m) kept.push(row)
    }
    rows = kept
  }
  return { status: 200, body: rows }
}

function client() {
  const sent: string[] = []
  const backend = {
    getProjectId: () => 'proj-1',
    rawRequest: async (path: string) => {
      sent.push(path)
      const answer = postgrest(path)
      return {
        ok: answer.status < 400,
        status: answer.status,
        statusText: answer.status < 400 ? 'OK' : 'Bad Request',
        headers: { get: () => null },
        text: async () => JSON.stringify(answer.body),
      } as unknown as Response
    },
  }
  return { sb: new BackenlySupabaseCompat(backend as any), sent }
}

const ids = (data: unknown) => (data as Row[] | null)?.map((r) => r.id)

describe('single-value filters reach PostgREST as written', () => {
  it(".eq('email', <address>) matches the row with that address", async () => {
    const { sb, sent } = client()
    const { data, error } = await sb.from('products').select().eq('email', 'ana@example.com')
    expect(error).toBeNull()
    expect(ids(data)).toEqual([1])
    expect(decodeURIComponent(sent[0])).toContain('email=eq.ana@example.com')
  })

  it('a decimal written as text matches, and as a number too', async () => {
    const { sb } = client()
    expect(ids((await sb.from('products').select().eq('price', '19.99')).data)).toEqual([1])
    expect(ids((await sb.from('products').select().eq('price', 19.99)).data)).toEqual([1])
    expect(ids((await sb.from('products').select().gte('price', '5.0')).data)).toEqual([1, 2])
  })

  it('a pattern with spaces, and a value with brackets, are sent as written', async () => {
    const { sb } = client()
    expect(ids((await sb.from('products').select().ilike('name', '*coffee mug')).data)).toEqual([1])
    expect(ids((await sb.from('products').select().eq('name', 'Notebook (A5)')).data)).toEqual([2])
  })

  it('not() and filter() take the operand as written, as supabase-js does, so an in-list works', async () => {
    const { sb } = client()
    expect(ids((await sb.from('products').select().not('id', 'in', '(2,3)')).data)).toEqual([1])
    expect(ids((await sb.from('products').select().filter('id', 'in', '(1)')).data)).toEqual([1])
    expect(ids((await sb.from('products').select().not('email', 'eq', 'ana@example.com')).data)).toEqual([2])
  })

  it('a list still quotes an element with a comma or a bracket, so it stays one element', async () => {
    const { sb, sent } = client()
    expect(ids((await sb.from('products').select().in('name', ['Notebook (A5)', 'Pen, blue'])).data)).toEqual([2])
    expect(decodeURIComponent(sent[0])).toContain('name=in.("Notebook (A5)","Pen, blue")')
  })
})
