/**
 * Every surface says how a function reads its secrets the way the runtime
 * hands them over: process.env.NAME in an HTTP function (a route module) and
 * ctx.env.NAME in a function on any other trigger (a sandbox body).
 *
 * Production, 2026-12-01: the Deploy page said "Functions read secrets as
 * ctx.env.NAME" while all four functions of the feature under test were HTTP
 * functions, which read process.env. The console's code reader looked for
 * ctx.env only, so an HTTP function whose secret was never set was never said
 * to need one, and Secrets never listed it among a secret's readers.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { envAccessor, envReads } from '@/components/functions/model'
import { isRouteModuleFunction } from '@/lib/services/ai-functions/route-module-shape'
import { isRouteModuleFunction as runtimeRule } from '@/lib/services/ai-functions/route-module-runner'
import { BRAIN_TOOLS } from '@/lib/ai/brain/tools'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

const ROUTE_MODULE = `
import { db, verifyToken } from '@backenly/functions'
export async function POST(req) {
  const stripe = process.env.STRIPE_SECRET_KEY
  const hook = process.env['STRIPE_WEBHOOK_SECRET']
  const { RESEND_API_KEY, MAIL_FROM: from } = process.env
  if (process.env.NODE_ENV === 'production') console.log('live')
  return Response.json({ ok: !!stripe && !!hook && !!RESEND_API_KEY && !!from })
}
`

const SANDBOX_BODY = `
const key = ctx.env.SENDGRID_API_KEY
const { SLACK_WEBHOOK_URL } = ctx.env
await ctx.http.post(ctx.env['SLACK_WEBHOOK_URL'], { text: 'new order ' + ctx.data.id })
return { sent: !!key }
`

describe("the console reads a function's secrets by the runtime's own rule", () => {
  it('is the same rule the runtime runs code by', () => {
    for (const code of [ROUTE_MODULE, SANDBOX_BODY, 'export async function GET() {}', '', null]) {
      expect(isRouteModuleFunction(code)).toBe(runtimeRule(code))
    }
  })

  it('finds what an HTTP function reads on process.env, without NODE_ENV, which the runtime supplies', () => {
    expect(envReads(ROUTE_MODULE)).toEqual(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'RESEND_API_KEY', 'MAIL_FROM'])
    expect(envAccessor(ROUTE_MODULE)).toBe('process.env')
  })

  it('finds what a function on any other trigger reads on ctx.env', () => {
    expect(envReads(SANDBOX_BODY)).toEqual(['SENDGRID_API_KEY', 'SLACK_WEBHOOK_URL'])
    expect(envAccessor(SANDBOX_BODY)).toBe('ctx.env')
  })

  it('does not take one contract for the other: process.env in a sandbox body and ctx.env in a route module give a function nothing', () => {
    expect(envReads('const k = process.env.STRIPE_SECRET_KEY\nreturn { k }')).toEqual([])
    expect(envReads('export async function GET() { return Response.json({ k: ctx.env.STRIPE_SECRET_KEY }) }')).toEqual([])
  })
})

describe('every surface that says how secrets are read names both', () => {
  const surfaces = {
    'Deploy page': 'app/app/projects/[id]/deploy/page.tsx',
    'Secrets panel': 'components/inspector/EnvVarsPanel.tsx',
  }
  for (const [name, path] of Object.entries(surfaces)) {
    it(`${name}`, () => {
      const source = read(path)
      expect(source).toContain('process.env.NAME')
      expect(source).toContain('ctx.env.NAME')
      expect(source).not.toMatch(/Functions read (secrets|them) as <code[^>]*>ctx\.env\.NAME/)
    })
  }

  it('the tools that save and delete a secret', () => {
    for (const tool of ['set_env_var', 'delete_env_var']) {
      const description = BRAIN_TOOLS.find((t) => t.function.name === tool)?.function.description ?? ''
      expect({ tool, both: description.includes('process.env.<KEY>') && description.includes('ctx.env.<KEY>') }).toEqual({ tool, both: true })
    }
  })
})
