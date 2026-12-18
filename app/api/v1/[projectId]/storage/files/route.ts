export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireCapability } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { storageService } from '@/lib/services/storage'
import { prisma } from '@/lib/db'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { readableFilesWhere } from '@/lib/storage/file-listing'
import { storagePolicyProblem, visibleFileIds } from '@/lib/storage/sql-policies'

/** The most files one page lists; a larger `limit` is read as this. */
const MAX_LIMIT = 1000
const DEFAULT_LIMIT = 100

/** A whole number written as one (no sign, no decimals), or null. */
function wholeNumber(raw: string | null): number | null {
  return raw !== null && /^\d{1,9}$/.test(raw.trim()) ? Number(raw.trim()) : null
}

/**
 * GET /v1/{projectId}/storage/files?bucket=&prefix=&limit=&offset=
 *
 * The stored files of one bucket that the caller may read, newest first.
 * `prefix`: the start of the name, exactly (case and all), such as a folder
 * `photos/`. `limit`: 1 to 1000 (100 when absent; more is read as 1000).
 * `offset`: 0 or more. `meta.total` is how many files match, across pages.
 * Uploads that were never finished are not listed (lib/storage/file-listing.ts).
 */
async function handleGET(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) {
      return middleware.response
    }

    const { context } = middleware

    const permissionCheck = requirePermission(context, ['read', 'admin'])
    if (permissionCheck) {
      return permissionCheck
    }

    const capabilityCheck = requireCapability(context, request.nextUrl.pathname)
    if (capabilityCheck) {
      return capabilityCheck
    }

    const searchParams = request.nextUrl.searchParams
    const bucket = searchParams.get('bucket')
    const prefix = searchParams.get('prefix') || undefined
    // Whole numbers only: `offset=-1` answered 500 and `limit=0` or `limit=abc`
    // silently listed 100.
    const askedLimit = searchParams.has('limit') ? wholeNumber(searchParams.get('limit')) : DEFAULT_LIMIT
    if (askedLimit === null || askedLimit < 1) {
      return createErrorResponse(ErrorCodes.VALIDATION_ERROR, `limit must be a whole number from 1 to ${MAX_LIMIT}.`, 400)
    }
    const limit = Math.min(askedLimit, MAX_LIMIT)
    const offset = searchParams.has('offset') ? wholeNumber(searchParams.get('offset')) : 0
    if (offset === null) {
      return createErrorResponse(ErrorCodes.VALIDATION_ERROR, 'offset must be a whole number, 0 or more.', 400)
    }

    if (!bucket) {
      return createErrorResponse(
        ErrorCodes.BAD_REQUEST,
        'Bucket parameter is required',
        400
      )
    }

    // Validate bucket exists
    const bucketRecord = await prisma.storageBucket.findFirst({
      where: {
        projectId: context.projectId,
        name: bucket,
      },
    })

    if (!bucketRecord) {
      return createErrorResponse(
        ErrorCodes.NOT_FOUND,
        `Bucket '${bucket}' not found in this project`,
        404
      )
    }

    // Per-row policy, with the one decision function every serving path is
    // supposed to call. This listing used to return EVERY file in a private or
    // owner_only bucket to any read key — carrying a working signed URL per
    // row — so "private" governed the download route while the list route
    // handed out both the names and the links. The rule is applied in the
    // query (readableFilesWhere, the listing form of mayRead), so a page is
    // full and the total counts what this caller may see.
    const { mayRead, normalisePolicy } = await import('@/lib/storage/access-policy')
    const reader = context.endUserId
      ? { kind: 'endUser' as const, userId: context.endUserId }
      : context.apiKey.serviceRole || context.apiKey.role === 'admin'
        ? { kind: 'operator' as const, userId: context.apiKey.userId }
        : { kind: 'anonymous' as const }
    // Where the project's own policies decide, the page and the count are the
    // database's, read as this caller: what their SELECT policy shows
    // (lib/storage/sql-policies.ts). Links are minted one file at a time, below
    // and in files/{id}, so none is embedded here.
    if (normalisePolicy(bucketRecord.accessPolicy) === 'policies' && reader.kind !== 'operator') {
      const { ids, total } = await visibleFileIds(context.projectId, context, bucketRecord.id, { prefix, limit, offset })
      const listed = ids.length > 0
        ? await storageService.listFiles(bucketRecord.id, context.projectId, { limit: ids.length, offset: 0, readable: { id: { in: ids } } })
        : []
      const byId = new Map(listed.map((file) => [file.id, file]))
      return createSuccessResponse(
        ids.filter((id) => byId.has(id)).map((id) => {
          const file = byId.get(id)!
          return { id: file.id, name: file.name, url: null, size: Number(file.size), contentType: file.mimeType, isPublic: false, bucket: file.bucket, createdAt: file.createdAt }
        }),
        { limit, page: Math.floor(offset / limit), total, hasMore: offset + ids.length < total },
      )
    }

    const readable = readableFilesWhere(bucketRecord.accessPolicy, reader)
    if (!readable) {
      return createSuccessResponse([], { limit, page: Math.floor(offset / limit), total: 0, hasMore: false })
    }

    const filter = { prefix, readable }
    const [files, total] = await Promise.all([
      storageService.listFiles(bucketRecord.id, context.projectId, { limit, offset, ...filter }),
      storageService.countFiles(bucketRecord.id, context.projectId, filter),
    ])

    const visible = files.filter((file) =>
      mayRead(
        { bucketPolicy: bucketRecord.accessPolicy, fileIsPublic: file.isPublic, uploadedBy: file.uploadedBy },
        reader
      ).allowed
    )

    return createSuccessResponse(
      visible.map(file => ({
        id: file.id,
        name: file.name,
        // A working link is embedded only when the object is publicly readable
        // anyway. A reader allowed by ownership mints a link through the
        // download / signed-url endpoints, which re-check the policy.
        url: mayRead(
          { bucketPolicy: bucketRecord.accessPolicy, fileIsPublic: file.isPublic, uploadedBy: file.uploadedBy },
          { kind: 'anonymous' }
        ).allowed
          ? file.url
          : null,
        size: Number(file.size),
        contentType: file.mimeType,
        isPublic: file.isPublic,
        bucket: file.bucket,
        createdAt: file.createdAt,
      })),
      {
        limit,
        page: Math.floor(offset / limit),
        total,
        hasMore: offset + files.length < total,
      }
    )
  } catch (error: any) {
    const problem = storagePolicyProblem(error)
    if (problem) return createErrorResponse(problem.code, problem.message, problem.status)
    console.error('Storage list files error:', error)
    return createErrorResponse(
      ErrorCodes.INTERNAL_ERROR,
      'Failed to list files',
      500
    )
  }
}

export const GET = recordedV1(handleGET)
