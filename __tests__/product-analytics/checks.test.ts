/**
 * PRODUCT ANALYTICS: WHAT MAY LEAVE THE BROWSER (lib/product-analytics)
 * =====================================================================
 * The tracking plan is the privacy boundary: a call site can pass anything, and
 * only what the plan declares, held to its kind, is sent. These pin the pure
 * halves of that boundary:
 *
 *   - redact() takes out emails, URLs, quoted values, ids, tokens, long numbers
 *     and PostgreSQL's Key (column)=(value) detail, and keeps the message's shape;
 *   - each kind refuses what does not fit, and a required property that fails
 *     makes the event unsendable;
 *   - routes outside the marketing site are templates built from the router's
 *     params, so names in an address never leave, and without params they are
 *     clipped to the depth that is static;
 *   - failures are classified from codes and statuses, never from messages.
 */
import { EVENTS, TRAITS } from '@/lib/product-analytics/events'
import { checkProperties, checkValue, redact, MAX_TEXT } from '@/lib/product-analytics/sanitize'
import { describePath, isUntrackedPath, messageAllowedOn, routeTemplate } from '@/lib/product-analytics/surface'
import { failureOf, reasonForCode, reasonForStatus } from '@/lib/product-analytics/failure'

describe('redact', () => {
  it('removes email addresses and URLs, connection strings whole', () => {
    expect(redact('No account for jane.doe@example.com')).toBe('No account for [email]')
    expect(redact('Could not reach postgresql://user:password@localhost:5432/main')).toBe('Could not reach [url]')
    expect(redact('See https://backenly.com/reset?token=abc123')).toBe('See [url]')
  })

  it('removes quoted values but leaves apostrophes in words alone', () => {
    expect(redact(`Table 'customers' already exists`)).toBe('Table [value] already exists')
    expect(redact('Column "email" does not exist')).toBe('Column [value] does not exist')
    expect(redact("Can't connect, don't retry")).toBe("Can't connect, don't retry")
  })

  it("removes PostgreSQL's Key (column)=(value) detail, which quotes a row", () => {
    expect(redact('duplicate key value violates unique constraint. Key (name)=(Jane Smith) already exists.')).toBe(
      'duplicate key value violates unique constraint. Key (name)=([value]) already exists.',
    )
  })

  it('removes ids, tokens, IP addresses and long numbers', () => {
    expect(redact('Project 3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b not found')).toBe('Project [id] not found')
    expect(redact('Key tok_EXAMPLE9f8e7d6c5b4a3f2e is revoked')).toBe('Key [id] is revoked')
    expect(redact('Blocked 203.0.113.42 after 12345 attempts')).toBe('Blocked [ip] after [n] attempts')
  })

  it('removes a lone value after a colon', () => {
    expect(redact('Invalid table name: orders.')).toBe('Invalid table name: [value].')
  })

  it('keeps the message short', () => {
    expect(redact('word '.repeat(200)).length).toBeLessThanOrEqual(MAX_TEXT)
  })
})

describe('kinds', () => {
  it('holds each value to its kind', () => {
    expect(checkValue({ kind: 'enum', values: ['a', 'b'] }, 'a')).toBe('a')
    expect(checkValue({ kind: 'enum', values: ['a', 'b'] }, 'c')).toBeUndefined()
    expect(checkValue({ kind: 'id' }, 'cm3x9k2l80000abcd1234efgh')).toBe('cm3x9k2l80000abcd1234efgh')
    expect(checkValue({ kind: 'id' }, 'jane@example.com')).toBeUndefined()
    expect(checkValue({ kind: 'slug' }, 'Database')).toBe('database')
    expect(checkValue({ kind: 'slug' }, 'my table')).toBeUndefined()
    expect(checkValue({ kind: 'route' }, '/app/projects/[id]/database')).toBe('/app/projects/[id]/database')
    expect(checkValue({ kind: 'route' }, '/auth/reset?token=abc')).toBeUndefined()
    expect(checkValue({ kind: 'count' }, 2.6)).toBe(3)
    expect(checkValue({ kind: 'count' }, -1)).toBeUndefined()
    expect(checkValue({ kind: 'flag' }, 'true')).toBeUndefined()
    expect(checkValue({ kind: 'date' }, '2026-11-30')).toBe('2026-11-30')
    expect(checkValue({ kind: 'text' }, 'Hi jane@example.com')).toBe('Hi [email]')
  })

  it('sends only declared properties, and nothing when a required one fails', () => {
    expect(
      checkProperties(EVENTS['Project Created'], { project_id: 'cm3x9k2l80000abcd1234efgh', name: 'Acme payroll', region: 'ap-south-1' }),
    ).toEqual({ project_id: 'cm3x9k2l80000abcd1234efgh', region: 'ap-south-1' })
    expect(checkProperties(EVENTS['Project Created'], { project_id: 'Acme payroll' })).toBeNull()
    expect(checkProperties(EVENTS['Signup Failed'], { method: 'email', step: 'form', reason: 'nope' })).toBeNull()
  })

  it('has no event or trait that could carry a name or an email address', () => {
    const keys = [...Object.values(EVENTS).flatMap((spec) => Object.keys(spec)), ...Object.keys(TRAITS)]
    // email_verified is a yes/no flag; these are the names that would carry the thing itself.
    const personal =
      /^(email|email_address|phone|password|token|address|sql|query|value|name|first_name|last_name|full_name|user_name|display_name)$|_(email|password|token|phone)$/i
    for (const key of keys) expect(key).not.toMatch(personal)
  })

  it('checks a route in linear time, however long the non-match', () => {
    const started = Date.now()
    expect(checkValue({ kind: 'route' }, '/' + 'a'.repeat(190) + '?')).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(200)
  })
})

describe('routes and surfaces', () => {
  const id = 'cm3x9k2l80000abcd1234efgh'

  it('rebuilds a console route from the router params, names included', () => {
    expect(routeTemplate(`/app/projects/${id}/database/customers`, { id, table: 'customers' })).toBe(
      '/app/projects/[id]/database/[table]',
    )
    expect(routeTemplate('/docs/a/b', { slug: ['a', 'b'] })).toBe('/docs/[slug]')
  })

  it('describes a project page with its section and project id', () => {
    expect(describePath(`/app/projects/${id}/database/customers`, { id, table: 'customers' })).toEqual({
      surface: 'console',
      section: 'database',
      route: '/app/projects/[id]/database/[table]',
      projectId: id,
    })
    expect(describePath(`/app/projects/${id}`, { id }).section).toBe('overview')
  })

  it('clips a route to its static depth when the params are not known', () => {
    expect(describePath(`/app/projects/${id}/database/customers`).route).toBe('/app/projects/[id]/database')
    expect(describePath('/auth/verify/123456').route).toBe('/auth/verify')
  })

  it('keeps marketing paths, names auth pages, and leaves the founder console alone', () => {
    expect(describePath('/guides/supabase-migration')).toEqual({ surface: 'marketing', section: 'guides', route: '/guides/supabase-migration' })
    expect(describePath('/')).toEqual({ surface: 'marketing', section: 'home', route: '/' })
    expect(describePath('/auth/signup')).toMatchObject({ surface: 'auth', section: 'signup' })
    expect(describePath('/mcp/authorize').surface).toBe('agent_authorize')
    expect(isUntrackedPath('/admin')).toBe(true)
    expect(isUntrackedPath('/admin/users/abc')).toBe(true)
    expect(isUntrackedPath('/administrator')).toBe(false)
  })

  it("sends an error's words only where they cannot quote a customer's data", () => {
    expect(messageAllowedOn({ surface: 'auth', section: 'login' })).toBe(true)
    expect(messageAllowedOn({ surface: 'console', section: 'connect' })).toBe(true)
    expect(messageAllowedOn({ surface: 'console', section: 'database' })).toBe(false)
    expect(messageAllowedOn({ surface: 'console', section: 'functions' })).toBe(false)
    expect(messageAllowedOn({ surface: 'console', section: 'auth' })).toBe(false)
    expect(messageAllowedOn({ surface: 'other', section: 'share' })).toBe(false)
  })
})

describe('failures', () => {
  it('classifies from the code, then the status, never the message', () => {
    expect(reasonForCode('TOTP_REQUIRED')).toBe('needs_second_factor')
    expect(reasonForCode('PLAN_LIMIT_EXCEEDED')).toBe('limit_reached')
    expect(reasonForCode('rate_limited')).toBe('rate_limited')
    expect(reasonForStatus(409)).toBe('already_exists')
    expect(failureOf(Object.assign(new Error('Table x exists'), { status: 409 }))).toEqual({ reason: 'already_exists' })
    expect(failureOf(Object.assign(new Error('nope'), { code: 'EMAIL_TAKEN' }))).toEqual({ reason: 'already_exists', code: 'EMAIL_TAKEN' })
    expect(failureOf(new TypeError('Failed to fetch'))).toEqual({ reason: 'network' })
    expect(failureOf(new Error('jane@example.com is not allowed'))).toEqual({ reason: 'unknown' })
  })
})
