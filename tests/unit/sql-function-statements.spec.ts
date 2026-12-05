/**
 * The SQL a project may send to make, open and drop its own functions, read by
 * PostgreSQL's own parser (lib/sql-functions/statements.ts), and how
 * apply_migration routes it (lib/mcp/migration-parser.ts).
 */

import { parseMigration, MigrationParseError } from '@/lib/mcp/migration-parser'
import {
  createFunctionSql,
  MAX_FUNCTION_BODY_BYTES,
  readCreateFunction,
  readFunctionDrop,
  readFunctionGrant,
} from '@/lib/sql-functions/statements'

const SCHEMA = 'workspace_00000000-0000-4000-8000-000000000001'

async function spec(sql: string) {
  const r = await readCreateFunction(sql)
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`)
  return r.spec
}

async function refusedCode(sql: string): Promise<string> {
  const r = await readCreateFunction(sql)
  return r.ok ? 'accepted' : r.code
}

describe('CREATE FUNCTION, accepted', () => {
  it('is rebuilt in the project\'s schema as SECURITY DEFINER with search_path pinned to it and pg_temp', async () => {
    const s = await spec(`CREATE OR REPLACE FUNCTION item_titles(p_owner uuid) RETURNS SETOF text LANGUAGE sql STABLE AS $$ SELECT title FROM items WHERE owner_id = p_owner $$`)
    expect(s).toMatchObject({ name: 'item_titles', replace: true, language: 'sql', identityTypes: ['"uuid"'] })
    expect(createFunctionSql(s, SCHEMA)).toBe(
      `CREATE OR REPLACE FUNCTION "${SCHEMA}"."item_titles"("p_owner" "uuid") RETURNS SETOF "text" LANGUAGE sql STABLE ` +
      `SECURITY DEFINER SET search_path = "${SCHEMA}", pg_temp AS $bkn$ SELECT title FROM items WHERE owner_id = p_owner $bkn$`,
    )
  })

  it('keeps OUT parameters, RETURNS TABLE, type modifiers, arrays and the attributes it was sent', async () => {
    const out = await spec(`CREATE FUNCTION stats(OUT n integer, OUT total numeric(10,2)) LANGUAGE plpgsql STRICT PARALLEL SAFE COST 5 AS $$ BEGIN n := 1; total := 2; END $$`)
    expect(out.returns).toBe('')
    expect(out.params).toEqual(['OUT "n" pg_catalog."int4"', 'OUT "total" pg_catalog."numeric"(10, 2)'])
    expect(out.attributes).toEqual(['STRICT', 'PARALLEL SAFE', 'COST 5'])
    const table = await spec(`CREATE FUNCTION tags_of(p_id uuid) RETURNS TABLE (tag text, names text[]) LANGUAGE sql AS $$ SELECT 'a', ARRAY['b'] $$`)
    expect(table.returns).toBe('RETURNS TABLE ("tag" "text", "names" "text"[])')
    expect(table.identityTypes).toEqual(['"uuid"'])
  })

  it('quotes a body that contains its usual dollar tag with another one', async () => {
    const s = await spec(`CREATE FUNCTION odd() RETURNS text LANGUAGE sql AS $x$ SELECT '$bkn$' $x$`)
    expect(createFunctionSql(s, SCHEMA)).toContain(`AS $bkn1$ SELECT '$bkn$' $bkn1$`)
  })
})

describe('CREATE FUNCTION, refused with a code saying what to send', () => {
  it.each([
    ['a schema-qualified name', `CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`, 'QUALIFIED_FUNCTION_NAME'],
    ['a name Backenly\'s own functions use', `CREATE FUNCTION backenly_x() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`, 'RESERVED_FUNCTION_NAME'],
    ['a leading underscore', `CREATE FUNCTION _x() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`, 'BAD_FUNCTION_NAME'],
    ['a quoted mixed-case name', `CREATE FUNCTION "MyFn"() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`, 'BAD_FUNCTION_NAME'],
    ['SECURITY DEFINER', `CREATE FUNCTION f() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$`, 'FUNCTION_SECURITY_CLAUSE'],
    ['SECURITY INVOKER', `CREATE FUNCTION f() RETURNS int LANGUAGE sql SECURITY INVOKER AS $$ SELECT 1 $$`, 'FUNCTION_SECURITY_CLAUSE'],
    ['a SET clause', `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path = public AS $$ SELECT 1 $$`, 'FUNCTION_SET_CLAUSE'],
    ['SET ROLE as a clause', `CREATE FUNCTION f() RETURNS int LANGUAGE sql SET role = service_role AS $$ SELECT 1 $$`, 'FUNCTION_SET_CLAUSE'],
    ['LANGUAGE c', `CREATE FUNCTION f() RETURNS int LANGUAGE c AS 'lib', 'sym'`, 'UNSUPPORTED_LANGUAGE'],
    ['an untrusted language', `CREATE FUNCTION f() RETURNS int LANGUAGE plpython3u AS $$ return 1 $$`, 'UNSUPPORTED_LANGUAGE'],
    ['LEAKPROOF', `CREATE FUNCTION f() RETURNS int LANGUAGE sql LEAKPROOF AS $$ SELECT 1 $$`, 'FUNCTION_CLAUSE_REFUSED'],
    ['SUPPORT', `CREATE FUNCTION f() RETURNS int LANGUAGE sql SUPPORT my_support AS $$ SELECT 1 $$`, 'FUNCTION_CLAUSE_REFUSED'],
    ['WINDOW', `CREATE FUNCTION f() RETURNS int LANGUAGE sql WINDOW AS $$ SELECT 1 $$`, 'FUNCTION_CLAUSE_REFUSED'],
    ['TRANSFORM', `CREATE FUNCTION f() RETURNS int LANGUAGE sql TRANSFORM FOR TYPE int AS $$ SELECT 1 $$`, 'FUNCTION_CLAUSE_REFUSED'],
    ['a procedure', `CREATE PROCEDURE p() LANGUAGE sql AS $$ SELECT 1 $$`, 'PROCEDURE_NOT_SUPPORTED'],
    ['a BEGIN ATOMIC body', `CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END`, 'FUNCTION_BODY_FORM'],
    ['a parameter default', `CREATE FUNCTION f(x int DEFAULT 1) RETURNS int LANGUAGE sql AS $$ SELECT x $$`, 'PARAMETER_DEFAULT'],
    ['no language', `CREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$`, 'LANGUAGE_REQUIRED'],
    ['an empty body', `CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$   $$`, 'EMPTY_FUNCTION_BODY'],
    ['a type in another schema', `CREATE FUNCTION f(x other.thing) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`, 'QUALIFIED_TYPE'],
    ['a %TYPE reference', `CREATE FUNCTION f(x items.id%TYPE) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$`, 'TYPE_REFERENCE'],
    ['two statements', `CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$; SELECT 1`, 'BAD_STATEMENT'],
  ])('%s', async (_what, sql, code) => {
    expect(await refusedCode(sql)).toBe(code)
  })

  it('refuses a body over 64 KB', async () => {
    const body = `SELECT 1 -- ${'x'.repeat(MAX_FUNCTION_BODY_BYTES)}\n`
    expect(await refusedCode(`CREATE FUNCTION big() RETURNS int LANGUAGE sql AS $$ ${body} $$`)).toBe('FUNCTION_BODY_TOO_LARGE')
  })
})

describe('GRANT and REVOKE EXECUTE ON FUNCTION', () => {
  it('opens a function to a REST role by name, with or without its argument types', async () => {
    expect(await readFunctionGrant(`GRANT EXECUTE ON FUNCTION item_titles(uuid) TO anon`)).toEqual({
      ok: true, grant: { name: 'item_titles', argTypes: ['"uuid"'], allow: true, roles: ['anon'] },
    })
    expect(await readFunctionGrant(`REVOKE EXECUTE ON FUNCTION item_titles FROM PUBLIC, anon`)).toEqual({
      ok: true, grant: { name: 'item_titles', argTypes: null, allow: false, roles: ['public', 'anon'] },
    })
  })

  it.each([
    ['PUBLIC as a grantee', `GRANT EXECUTE ON FUNCTION f() TO PUBLIC`, 'GRANT_TO_PUBLIC'],
    ['another role', `GRANT EXECUTE ON FUNCTION f() TO postgres`, 'BAD_GRANTEE'],
    ['every function in a schema', `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon`, 'BAD_STATEMENT'],
    ['a grant option', `GRANT EXECUTE ON FUNCTION f() TO anon WITH GRANT OPTION`, 'BAD_STATEMENT'],
    ['another schema\'s function', `GRANT EXECUTE ON FUNCTION other.f() TO anon`, 'QUALIFIED_FUNCTION_NAME'],
  ])('refuses %s', async (_what, sql, code) => {
    const r = await readFunctionGrant(sql)
    expect(r.ok ? 'accepted' : r.code).toBe(code)
  })
})

describe('DROP FUNCTION', () => {
  it('names one of the project\'s functions', async () => {
    expect(await readFunctionDrop(`DROP FUNCTION IF EXISTS item_titles(uuid)`)).toEqual({
      ok: true, drop: { name: 'item_titles', argTypes: ['"uuid"'], ifExists: true },
    })
  })

  it.each([
    ['CASCADE', `DROP FUNCTION f() CASCADE`, 'BAD_STATEMENT'],
    ['two functions', `DROP FUNCTION f(), g()`, 'BAD_STATEMENT'],
    ['another schema\'s function', `DROP FUNCTION public.f()`, 'QUALIFIED_FUNCTION_NAME'],
  ])('refuses %s', async (_what, sql, code) => {
    const r = await readFunctionDrop(sql)
    expect(r.ok ? 'accepted' : r.code).toBe(code)
  })
})

describe('apply_migration\'s parser', () => {
  it('routes CREATE FUNCTION and GRANT/REVOKE EXECUTE to their typed actions, statement as sent', () => {
    const planned = parseMigration(
      `CREATE TABLE notes (body text);
       CREATE FUNCTION note_count() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM notes $$;
       GRANT EXECUTE ON FUNCTION note_count() TO anon;`,
    )
    expect(planned.map((p) => p.tool)).toEqual(['create_table', 'create_sql_function', 'set_function_grants'])
    expect(planned[1].args.sql).toContain('CREATE FUNCTION note_count()')
  })

  it('refuses CREATE PROCEDURE, saying to write a function', () => {
    expect(() => parseMigration(`CREATE PROCEDURE p() LANGUAGE sql AS $$ SELECT 1 $$`)).toThrow(MigrationParseError)
    try {
      parseMigration(`CREATE PROCEDURE p() LANGUAGE sql AS $$ SELECT 1 $$`)
    } catch (err) {
      expect((err as MigrationParseError).code).toBe('PROCEDURE_NOT_SUPPORTED')
    }
  })

  it('sends a DROP FUNCTION among other statements to be sent alone, for a person\'s approval', () => {
    try {
      parseMigration(`CREATE TABLE a (x text); DROP FUNCTION note_count()`)
      throw new Error('accepted')
    } catch (err) {
      expect((err as MigrationParseError).hint).toContain('DROP FUNCTION <name>(<argument types>) to apply_migration on its own')
    }
  })
})
