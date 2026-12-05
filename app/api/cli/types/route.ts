export const dynamic = 'force-dynamic'

/**
 * GET /api/cli/types?format=dts|client|openapi — code-generation surface for
 * @backenly/cli (`backenly types`, `backenly openapi`, `backenly diff`).
 *
 * Auth: x-api-key scoped key (same guard as /api/mcp/*). This is the key-authed
 * sibling of /api/typegen, which requires a platform-JWT dashboard session the
 * CLI does not have. Both delegate to the same lib/typegen generators, so the
 * dashboard download and the CLI artifact can never drift.
 *
 *   format=dts     → backenly.types.ts source (text/plain)
 *   format=client  → backenly.client.ts typed client (text/plain)
 *   format=openapi → OpenAPI 3.0 spec (application/json)
 *   format=openapi&branch=<id> → that preview branch's data API instead
 *
 * Every response carries X-Backenly-Schema-Hash, a hash of the schema itself
 * (lib/typegen/schema-hash.ts): the same while the schema is unchanged, in
 * every format. It was taken over the generated text, which carries the time
 * it was generated, so it changed on every call. `backenly diff` compares the
 * generated text itself, without its generated-at line.
 */

import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db/prisma'
import { mcpGuard, recordMcpCall } from '@/lib/mcp/guard'
import { readWorkspaceSchema } from '@/lib/typegen/schema-reader'
import { generateTypes } from '@/lib/typegen/type-generator'
import { schemaHash as hashOfSchema } from '@/lib/typegen/schema-hash'
import { generateTypedClient } from '@/lib/typegen/client-generator'
import { generateOpenApiSpec } from '@/lib/typegen/openapi-generator'
import { projectApiOrigin } from '@/lib/data-plane/regional'

const ENDPOINT = '/api/cli/types'

export async function GET(request: NextRequest) {
  const startedAt = Date.now()
  const guard = await mcpGuard(request)
  if (guard.response) return guard.response
  const auth = guard.auth!

  const format = request.nextUrl.searchParams.get('format') ?? 'dts'
  if (!['dts', 'client', 'openapi'].includes(format)) {
    return NextResponse.json(
      { ok: false, error: `Unknown format '${format}' — use dts, client, or openapi`, code: 'VALIDATION_ERROR' },
      { status: 400 },
    )
  }

  // A preview branch's spec: what a key bound to it may call (the data API),
  // read from the branch's own schema. Resolved on this key's project and only
  // while active, so another project's branch id describes nothing.
  const branchId = request.nextUrl.searchParams.get('branch')
  if (format === 'openapi' && branchId) {
    const branch = await prisma.workspaceBranch.findFirst({
      where: { id: branchId, projectId: auth.projectId, status: 'active' },
      select: { name: true, schemaName: true },
    })
    if (!branch) {
      return NextResponse.json(
        { ok: false, error: 'No active preview branch with that id on this project.', code: 'BRANCH_NOT_FOUND' },
        { status: 404 },
      )
    }
    const { generateOpenApiSpec: generateCatalogSpec } = await import('@/lib/services/openapi-generator')
    const { resolvePublicBaseUrl } = await import('@/lib/services/public-url')
    const spec = await generateCatalogSpec(auth.projectId, resolvePublicBaseUrl(request), branch)
    recordMcpCall(
      { keyId: auth.keyId, projectId: auth.projectId, userId: auth.userId, endpoint: ENDPOINT, startedAt },
      { statusCode: 200, mutation: false, summary: `format=openapi branch=${branch.name}` },
    )
    return NextResponse.json(spec, { status: 200 })
  }

  // Where the generated code calls: the project's own API address, its
  // region's for a project outside the home region.
  const apiOrigin = async () =>
    projectApiOrigin(auth.projectId, (await import('@/lib/services/public-url')).resolvePublicBaseUrl(request))

  try {
    const schema = await readWorkspaceSchema(auth.projectId)
    const types = generateTypes(schema)
    const schemaHash = hashOfSchema(schema)

    const baseHeaders = {
      'X-Backenly-Generated': schema.generatedAt,
      'X-Backenly-Schema-Hash': schemaHash,
    }

    let res: NextResponse
    if (format === 'dts') {
      res = new NextResponse(types.source, {
        status: 200,
        headers: { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
      })
    } else if (format === 'client') {
      const client = generateTypedClient(schema, types, { projectId: auth.projectId, apiUrl: await apiOrigin() })
      res = new NextResponse(client.source, {
        status: 200,
        headers: { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
      })
    } else {
      const project = await prisma.project.findUnique({
        where: { id: auth.projectId },
        select: { name: true },
      })
      const spec = generateOpenApiSpec(schema, {
        title: project?.name ? `${project.name} API` : 'Backenly Project API',
        serverUrl: `${await apiOrigin()}/api/v1/${auth.projectId}`,
      })
      res = NextResponse.json(spec, { status: 200, headers: baseHeaders })
    }

    recordMcpCall(
      { keyId: auth.keyId, projectId: auth.projectId, userId: auth.userId, endpoint: ENDPOINT, startedAt },
      { statusCode: 200, mutation: false, summary: `format=${format}` },
    )
    return res
  } catch (error: any) {
    recordMcpCall(
      { keyId: auth.keyId, projectId: auth.projectId, userId: auth.userId, endpoint: ENDPOINT, startedAt },
      { statusCode: 500, mutation: false, error: error?.message },
    )
    return NextResponse.json(
      { ok: false, error: 'Type generation failed', code: 'INTERNAL_ERROR' },
      { status: 500 },
    )
  }
}
