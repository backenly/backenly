/**
 * The SQL a project may send to make, open and drop its own functions, read by
 * PostgreSQL's own parser (libpg-query, lib/mcp/read-query-ast.ts), never by a
 * regular expression.
 *
 *   CREATE [OR REPLACE] FUNCTION name(args) RETURNS … LANGUAGE sql|plpgsql
 *     [IMMUTABLE|STABLE|VOLATILE] [STRICT|CALLED ON NULL INPUT]
 *     [PARALLEL …] [COST n] [ROWS n] AS $$ … $$
 *   GRANT|REVOKE EXECUTE ON FUNCTION name[(types)] TO|FROM anon|authenticated|service_role
 *   DROP FUNCTION [IF EXISTS] name[(types)]
 *
 * Everything else about a function is Backenly's to write, so it is refused
 * when an agent writes it, each with what to send instead:
 *   - a schema-qualified name or type: functions live in the project's schema;
 *   - a name Backenly's own functions use (backenly_, bkn_, pgrst_, `_`),
 *     checked here, or a built-in function's name, checked against the
 *     database when it runs (lib/sql-functions/execute.ts);
 *   - SECURITY DEFINER or INVOKER, and any SET clause: every function runs as
 *     its project's function role, with search_path pinned to the project's
 *     schema and pg_temp (scripts/sql/sql-functions.sql);
 *   - a language other than sql and plpgsql; LEAKPROOF, SUPPORT, TRANSFORM and
 *     WINDOW; a parameter default, which runs as the caller rather than as the
 *     function; a body written as BEGIN ATOMIC or RETURN instead of AS $$ … $$;
 *   - a procedure: /rpc calls functions;
 *   - an empty body, or one over 64 KB.
 *
 * The body itself is not inspected: what it can reach is decided by the role
 * it runs as, not by reading it. The statement that runs is rebuilt from what
 * was read (createFunctionSql), so the schema, SECURITY DEFINER and the
 * search_path are written by Backenly, and the body sits inside a dollar quote
 * whose tag it does not contain.
 */

import { RESERVED_FUNCTION_PREFIXES } from '@/lib/postgrest/rpc'

/** The longest function body accepted, in bytes. */
export const MAX_FUNCTION_BODY_BYTES = 64 * 1024

/** A function name the app can call at /rpc/{name}: lowercase, as an unquoted identifier is. */
const FUNCTION_NAME = /^[a-z][a-z0-9_]{0,62}$/

export interface FunctionRefusal {
  ok: false
  code: string
  error: string
  hint: string
}

export interface FunctionSpec {
  name: string
  replace: boolean
  /** Each parameter as SQL, in order: `p_slot uuid`, `OUT ok boolean`. */
  params: string[]
  /** The types that identify the function: those of its IN, INOUT and VARIADIC parameters. */
  identityTypes: string[]
  /** The RETURNS clause, or '' when OUT parameters say what it returns. */
  returns: string
  language: 'sql' | 'plpgsql'
  /** Volatility, strictness, PARALLEL, COST and ROWS, as SQL. */
  attributes: string[]
  body: string
}

export interface FunctionGrant {
  name: string
  /** The argument types named, or null when the statement named the function alone. */
  argTypes: string[] | null
  allow: boolean
  roles: Array<'anon' | 'authenticated' | 'service_role' | 'public'>
}

export interface FunctionDrop {
  name: string
  argTypes: string[] | null
  ifExists: boolean
}

const refuse = (code: string, error: string, hint: string): FunctionRefusal => ({ ok: false, code, error, hint })

class Refused extends Error {
  constructor(readonly refusal: FunctionRefusal) {
    super(refusal.error)
  }
}

const stop = (code: string, error: string, hint: string): never => {
  throw new Refused(refuse(code, error, hint))
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/** One statement's parse tree, or a refusal in PostgreSQL's words. */
async function parseOne(sql: string): Promise<Record<string, any>> {
  if (sql.indexOf('\u0000') !== -1) stop('BAD_STATEMENT', 'The statement contains a NUL character.', 'Remove it and send the statement again.')
  const { parseSql } = await import('@/lib/mcp/read-query-ast')
  let tree: any
  try {
    tree = await parseSql(sql)
  } catch (err) {
    stop('BAD_STATEMENT', `PostgreSQL could not read the statement: ${err instanceof Error ? err.message : String(err)}.`, 'Check the statement against CREATE FUNCTION in the PostgreSQL docs.')
  }
  const stmts = Array.isArray(tree?.stmts) ? tree.stmts : []
  if (stmts.length !== 1) stop('BAD_STATEMENT', 'Send one statement at a time here.', 'Split the statements with semicolons.')
  return stmts[0].stmt ?? {}
}

const sval = (node: any): string | null => (typeof node?.String?.sval === 'string' ? node.String.sval : null)

/** A function's own name: one part, lowercase, not one of Backenly's. */
function functionName(parts: any[], what: string): string {
  const names = (parts ?? []).map(sval)
  if (names.length !== 1 || names[0] === null) {
    stop('QUALIFIED_FUNCTION_NAME', `${what} names a function in another schema.`, 'Write the function\'s name alone, e.g. reserve_slot: functions live in this project\'s schema.')
  }
  const name = names[0] as string
  if (!FUNCTION_NAME.test(name)) {
    stop('BAD_FUNCTION_NAME', `"${name.slice(0, 80)}" is not a name the app can call at /rpc/{name}.`, 'Use lowercase letters, digits and underscores, starting with a letter, as an unquoted name.')
  }
  if (RESERVED_FUNCTION_PREFIXES.some((p) => name.startsWith(p))) {
    stop('RESERVED_FUNCTION_NAME', `"${name}" starts like Backenly's own functions in this schema.`, 'Name the function without a backenly_, bkn_, pgrst_ or leading underscore prefix.')
  }
  return name
}

/** A type as SQL: unqualified, or a built-in (pg_catalog), with its modifiers and array bounds. */
function typeSql(t: any): string {
  if (!t || !Array.isArray(t.names)) stop('BAD_STATEMENT', 'A parameter or the result has no type.', 'Give every parameter and the result a type.')
  if (t.pct_type) stop('TYPE_REFERENCE', 'A %TYPE reference names a column\'s type indirectly.', 'Write the type itself, e.g. uuid or text.')
  const names = t.names.map(sval)
  if (names.some((n: string | null) => n === null) || names.length > 2 || (names.length === 2 && names[0] !== 'pg_catalog')) {
    stop('QUALIFIED_TYPE', `The type ${names.filter(Boolean).join('.')} is named through another schema.`, 'Write type names unqualified: a table\'s row type is its name, e.g. SETOF orders.')
  }
  const base = names.length === 2 ? `pg_catalog.${quoteIdent(names[1])}` : quoteIdent(names[0])
  const mods = Array.isArray(t.typmods) ? t.typmods : []
  if (mods.length > 0 && names[names.length - 1] === 'interval') {
    stop('UNSUPPORTED_TYPE', 'An interval with fields or precision is not accepted here.', 'Use interval without a modifier.')
  }
  const modValues = mods.map((m: any) => m?.A_Const?.ival?.ival ?? (m?.A_Const?.ival && Object.keys(m.A_Const.ival).length === 0 ? 0 : null))
  if (modValues.some((v: unknown) => typeof v !== 'number')) {
    stop('UNSUPPORTED_TYPE', 'A type modifier that is not a number is not accepted here.', 'Use numbers, e.g. numeric(10,2) or varchar(80).')
  }
  const arrays = Array.isArray(t.arrayBounds) ? t.arrayBounds.length : 0
  return `${base}${modValues.length ? `(${modValues.join(', ')})` : ''}${'[]'.repeat(arrays)}`
}

const MODES: Record<string, string> = {
  FUNC_PARAM_DEFAULT: '',
  FUNC_PARAM_IN: 'IN ',
  FUNC_PARAM_OUT: 'OUT ',
  FUNC_PARAM_INOUT: 'INOUT ',
  FUNC_PARAM_VARIADIC: 'VARIADIC ',
}

function numberOf(node: any): string | null {
  if (typeof node?.Integer?.ival === 'number') return String(node.Integer.ival)
  if (node?.Integer && Object.keys(node.Integer).length === 0) return '0'
  if (typeof node?.Float?.fval === 'string' && /^[0-9.]+$/.test(node.Float.fval)) return node.Float.fval
  return null
}

/** Read and check a CREATE FUNCTION statement. */
export async function readCreateFunction(sql: string): Promise<{ ok: true; spec: FunctionSpec } | FunctionRefusal> {
  try {
    const stmt = await parseOne(sql)
    const c = stmt.CreateFunctionStmt
    if (!c) stop('BAD_STATEMENT', 'This is not a CREATE FUNCTION statement.', 'Send CREATE [OR REPLACE] FUNCTION name(args) RETURNS … LANGUAGE sql|plpgsql AS $$ … $$.')
    if (c.is_procedure) {
      stop('PROCEDURE_NOT_SUPPORTED', 'Procedures are not supported: the app calls functions at /rpc/{name}.', 'Write it as CREATE FUNCTION … RETURNS void.')
    }
    const name = functionName(c.funcname, 'CREATE FUNCTION')
    if (c.sql_body) {
      stop('FUNCTION_BODY_FORM', 'A body written as BEGIN ATOMIC … END or RETURN … is not accepted here.', 'Write the body as AS $$ … $$ with LANGUAGE sql or plpgsql.')
    }

    const params: string[] = []
    const identityTypes: string[] = []
    const tableColumns: string[] = []
    let hasOut = false
    for (const node of c.parameters ?? []) {
      const p = node.FunctionParameter ?? {}
      if (p.defexpr) {
        stop('PARAMETER_DEFAULT', `Parameter ${p.name ?? ''} has a default, which would run as the caller rather than as the function.`.replace('  ', ' '), 'Leave defaults out and pass every argument; a function can use COALESCE on a NULL argument instead.')
      }
      const type = typeSql(p.argType)
      const pname = typeof p.name === 'string' && p.name ? quoteIdent(p.name) : ''
      if (p.mode === 'FUNC_PARAM_TABLE') {
        if (!pname) stop('BAD_STATEMENT', 'A RETURNS TABLE column has no name.', 'Name every column, e.g. RETURNS TABLE (id uuid, title text).')
        tableColumns.push(`${pname} ${type}`)
        continue
      }
      const mode = MODES[p.mode as string]
      if (mode === undefined) stop('BAD_STATEMENT', 'A parameter has a mode that is not accepted here.', 'Use IN, OUT, INOUT or VARIADIC.')
      params.push(`${mode}${pname ? `${pname} ` : ''}${type}`)
      if (p.mode === 'FUNC_PARAM_OUT') hasOut = true
      else identityTypes.push(type)
    }

    let returns = ''
    if (tableColumns.length > 0) returns = `RETURNS TABLE (${tableColumns.join(', ')})`
    else if (c.returnType) returns = `RETURNS ${c.returnType.setof ? 'SETOF ' : ''}${typeSql(c.returnType)}`
    else if (!hasOut) stop('BAD_STATEMENT', 'The function says nothing about what it returns.', 'Add RETURNS, e.g. RETURNS void or RETURNS SETOF orders.')

    let language: 'sql' | 'plpgsql' | null = null
    let body: string | null = null
    const attributes: string[] = []
    for (const node of c.options ?? []) {
      const d = node.DefElem ?? {}
      const arg = d.arg
      switch (d.defname) {
        case 'language': {
          const lang = (sval(arg) ?? '').toLowerCase()
          if (lang !== 'sql' && lang !== 'plpgsql') {
            stop('UNSUPPORTED_LANGUAGE', `LANGUAGE ${lang || '?'} is not accepted: functions are written in sql or plpgsql.`, 'Use LANGUAGE sql or LANGUAGE plpgsql.')
          }
          language = lang as 'sql' | 'plpgsql'
          break
        }
        case 'as': {
          const items = arg?.List?.items ?? []
          if (items.length !== 1 || sval(items[0]) === null) {
            stop('FUNCTION_BODY_FORM', 'AS takes one body here.', 'Write the body as AS $$ … $$.')
          }
          body = sval(items[0])
          break
        }
        case 'volatility': {
          const v = (sval(arg) ?? '').toUpperCase()
          if (!['IMMUTABLE', 'STABLE', 'VOLATILE'].includes(v)) stop('BAD_STATEMENT', `Volatility ${v} is not accepted.`, 'Use IMMUTABLE, STABLE or VOLATILE.')
          attributes.push(v)
          break
        }
        case 'strict':
          attributes.push(arg?.Boolean?.boolval ? 'STRICT' : 'CALLED ON NULL INPUT')
          break
        case 'parallel': {
          const v = (sval(arg) ?? '').toUpperCase()
          if (!['SAFE', 'RESTRICTED', 'UNSAFE'].includes(v)) stop('BAD_STATEMENT', `PARALLEL ${v} is not accepted.`, 'Use PARALLEL SAFE, RESTRICTED or UNSAFE.')
          attributes.push(`PARALLEL ${v}`)
          break
        }
        case 'cost':
        case 'rows': {
          const n = numberOf(arg)
          if (n === null) stop('BAD_STATEMENT', `${String(d.defname).toUpperCase()} needs a number.`, `e.g. ${String(d.defname).toUpperCase()} 100.`)
          attributes.push(`${String(d.defname).toUpperCase()} ${n}`)
          break
        }
        case 'leakproof':
          if (arg?.Boolean?.boolval) stop('FUNCTION_CLAUSE_REFUSED', 'LEAKPROOF is not accepted.', 'Leave LEAKPROOF out.')
          break
        case 'security':
          stop('FUNCTION_SECURITY_CLAUSE', 'SECURITY DEFINER and SECURITY INVOKER are Backenly\'s to set.', 'Leave the clause out: every function runs as this project\'s function role, and the caller\'s row rules apply to what it reads and writes.')
          break
        case 'set':
          stop('FUNCTION_SET_CLAUSE', 'A SET clause is Backenly\'s to write.', 'Leave it out: Backenly sets search_path to this project\'s schema and pg_temp, so write table names unqualified.')
          break
        case 'support':
        case 'transform':
        case 'window':
          stop('FUNCTION_CLAUSE_REFUSED', `${String(d.defname).toUpperCase()} is not accepted.`, `Leave ${String(d.defname).toUpperCase()} out.`)
          break
        default:
          stop('FUNCTION_CLAUSE_REFUSED', `The clause ${String(d.defname ?? '?').toUpperCase()} is not accepted.`, 'Use LANGUAGE, IMMUTABLE/STABLE/VOLATILE, STRICT, PARALLEL, COST, ROWS and AS $$ … $$.')
      }
    }
    if (!language) stop('LANGUAGE_REQUIRED', 'The function names no language.', 'Add LANGUAGE sql or LANGUAGE plpgsql.')
    if (body === null || !(body as string).trim()) stop('EMPTY_FUNCTION_BODY', 'The function has no body.', 'Write the body as AS $$ … $$.')
    if (Buffer.byteLength(body as string, 'utf8') > MAX_FUNCTION_BODY_BYTES) {
      stop('FUNCTION_BODY_TOO_LARGE', `The body is over ${MAX_FUNCTION_BODY_BYTES / 1024} KB.`, 'Split the work into smaller functions.')
    }
    return {
      ok: true,
      spec: { name, replace: c.replace === true, params, identityTypes, returns, language: language as 'sql' | 'plpgsql', attributes, body: body as string },
    }
  } catch (err) {
    if (err instanceof Refused) return err.refusal
    throw err
  }
}

/** A dollar-quote tag the body does not contain. */
function dollarTag(body: string): string {
  for (let i = 0; ; i++) {
    const tag = `$bkn${i === 0 ? '' : i}$`
    if (!body.includes(tag)) return tag
  }
}

/**
 * The statement that creates the function in `schema`: what was read, with the
 * schema, SECURITY DEFINER and the pinned search_path written by Backenly.
 */
export function createFunctionSql(spec: FunctionSpec, schema: string): string {
  const tag = dollarTag(spec.body)
  return (
    `CREATE ${spec.replace ? 'OR REPLACE ' : ''}FUNCTION ${quoteIdent(schema)}.${quoteIdent(spec.name)}(${spec.params.join(', ')})` +
    (spec.returns ? ` ${spec.returns}` : '') +
    ` LANGUAGE ${spec.language}` +
    spec.attributes.map((a) => ` ${a}`).join('') +
    ` SECURITY DEFINER SET search_path = ${quoteIdent(schema)}, pg_temp AS ${tag}${spec.body}${tag}`
  )
}

/** The function an ObjectWithArgs names: its name, and its argument types when the statement gave them. */
function namedFunction(o: any, what: string): { name: string; argTypes: string[] | null } {
  const name = functionName(o?.objname, what)
  if (o?.args_unspecified) return { name, argTypes: null }
  return { name, argTypes: (o?.objargs ?? []).map((t: any) => typeSql(t.TypeName ?? t)) }
}

const REST_ROLES = new Set(['anon', 'authenticated', 'service_role'])

/** Read and check a GRANT or REVOKE EXECUTE ON FUNCTION statement. */
export async function readFunctionGrant(sql: string): Promise<{ ok: true; grant: FunctionGrant } | FunctionRefusal> {
  try {
    const g = (await parseOne(sql)).GrantStmt
    if (!g || g.objtype !== 'OBJECT_FUNCTION') stop('BAD_STATEMENT', 'Only GRANT and REVOKE EXECUTE ON FUNCTION are accepted here.', 'e.g. GRANT EXECUTE ON FUNCTION reserve_slot(uuid) TO anon.')
    if (g.targtype !== 'ACL_TARGET_OBJECT') stop('BAD_STATEMENT', 'ALL FUNCTIONS IN SCHEMA is not accepted.', 'Name one function per statement.')
    const privs = (g.privileges ?? []).map((p: any) => p?.AccessPriv?.priv_name)
    if (privs.length !== 1 || privs[0] !== 'execute') stop('BAD_STATEMENT', 'Only EXECUTE is given or taken on a function.', 'e.g. GRANT EXECUTE ON FUNCTION reserve_slot(uuid) TO anon.')
    if (g.grant_option) stop('BAD_STATEMENT', 'WITH GRANT OPTION is not accepted.', 'Leave it out.')
    if (g.behavior === 'DROP_CASCADE') stop('BAD_STATEMENT', 'CASCADE is not accepted.', 'Leave it out.')
    const objects = g.objects ?? []
    if (objects.length !== 1) stop('BAD_STATEMENT', 'Name one function per statement.', 'Send one GRANT or REVOKE for each function.')
    const fn = namedFunction(objects[0].ObjectWithArgs, g.is_grant ? 'GRANT' : 'REVOKE')
    const roles: FunctionGrant['roles'] = []
    for (const r of g.grantees ?? []) {
      const spec = r.RoleSpec ?? {}
      if (spec.roletype === 'ROLESPEC_PUBLIC') {
        if (g.is_grant) stop('GRANT_TO_PUBLIC', 'EXECUTE is not granted to PUBLIC: it would include signed-out callers without naming them.', 'Grant it by name: TO anon for signed-out callers, TO authenticated for signed-in users.')
        roles.push('public')
      } else if (spec.roletype === 'ROLESPEC_CSTRING' && REST_ROLES.has(spec.rolename)) {
        roles.push(spec.rolename)
      } else {
        stop('BAD_GRANTEE', `EXECUTE is given only to the app's roles, not to ${spec.rolename ?? 'that role'}.`, 'Use anon, authenticated or service_role.')
      }
    }
    return { ok: true, grant: { ...fn, allow: g.is_grant === true, roles } }
  } catch (err) {
    if (err instanceof Refused) return err.refusal
    throw err
  }
}

/** Read and check a DROP FUNCTION statement. */
export async function readFunctionDrop(sql: string): Promise<{ ok: true; drop: FunctionDrop } | FunctionRefusal> {
  try {
    const d = (await parseOne(sql)).DropStmt
    if (!d || d.removeType !== 'OBJECT_FUNCTION') stop('BAD_STATEMENT', 'This is not a DROP FUNCTION statement.', 'e.g. DROP FUNCTION reserve_slot(uuid).')
    if (d.behavior === 'DROP_CASCADE') stop('BAD_STATEMENT', 'CASCADE is not accepted.', 'Drop what depends on the function first.')
    const objects = d.objects ?? []
    if (objects.length !== 1) stop('BAD_STATEMENT', 'Drop one function per statement.', 'Each drop waits for a person\'s approval on its own.')
    return { ok: true, drop: { ...namedFunction(objects[0].ObjectWithArgs, 'DROP FUNCTION'), ifExists: d.missing_ok === true } }
  } catch (err) {
    if (err instanceof Refused) return err.refusal
    throw err
  }
}

/** Whether `sql` is exactly one DROP FUNCTION statement. */
export function isLoneFunctionDrop(statements: string[]): boolean {
  return statements.length === 1 && /^\s*drop\s+function\b/i.test(statements[0])
}
