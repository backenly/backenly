export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireCapability } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { storageService } from '@/lib/services/storage'
import { prisma } from '@/lib/db'
import { isStorageUnavailable } from '@/lib/storage/errors'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { withFileName } from '@/lib/storage/file-names'
import { linkLifetime } from '@/lib/storage/link-lifetime'
import { uploadRuleOf } from '@/lib/storage/upload-access'
import { decideRead, policyAllows, storagePolicyProblem } from '@/lib/storage/sql-policies'
import { STORED_FILES } from '@/lib/storage/file-listing'

/**
 * GET /v1/{projectId}/storage/files/{fileId}[?expiresIn=seconds]
 * Get file metadata, and a link to the file. A private file's link lasts an
 * hour, or `expiresIn` seconds: 10 to 604800, longer than the hour only for a
 * server key or the file's uploader (lib/storage/link-lifetime.ts).
 */
async function handleGET(
  request: NextRequest,
  props: { params: Promise<{ projectId: string; fileId: string }> }
) {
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

    // Metadata comes from the ROW, never from the object. This used to call
    // storageService.getFile — a full GetObject / fs.readFile into memory —
    // just to report `buffer.length`, on the endpoint the SDK's getUrl hits
    // before every download. A 2 GB object cost 2 GB of server memory per
    // metadata request.
    const row = await prisma.storageFile.findFirst({
      where: { id: params.fileId, projectId: context.projectId, deletedAt: null, AND: [STORED_FILES] },
      select: {
        name: true,
        path: true,
        size: true,
        mimeType: true,
        isPublic: true,
        uploadedBy: true,
        bucket: { select: { accessPolicy: true } },
      },
    })

    // The same per-object decision the download route makes. Without it, any
    // read key resolved any file id in a private or owner_only bucket to its
    // metadata and a working URL. Denied reads answer 404, not 403: a file id
    // must not become an existence oracle.
    // A bucket the project's own policies decide asks them, as this caller.
    const reader = context.endUserId
      ? { kind: 'endUser' as const, userId: context.endUserId }
      : context.apiKey.serviceRole || context.apiKey.role === 'admin'
        ? { kind: 'operator' as const, userId: context.apiKey.userId }
        : { kind: 'anonymous' as const }
    const decision = row
      ? await decideRead(
          context.projectId,
          { id: params.fileId, bucketPolicy: row.bucket.accessPolicy, fileIsPublic: row.isPublic, uploadedBy: row.uploadedBy },
          reader,
          context,
        )
      : { allowed: false }
    if (!row || !decision.allowed) {
      return createErrorResponse(ErrorCodes.NOT_FOUND, 'File not found', 404)
    }

    // ?expiresIn=: how long a private file's link lasts (lib/storage/link-lifetime.ts).
    // Longer than the default only for the project's server or the file's uploader.
    const mayExtend =
      context.apiKey.serviceRole || context.apiKey.role === 'admin' || (!!context.endUserId && row.uploadedBy === context.endUserId)
    const lifetime = linkLifetime(request.nextUrl.searchParams.get('expiresIn'), mayExtend)
    if ('error' in lifetime) return createErrorResponse(ErrorCodes.BAD_REQUEST, lifetime.error, 400)

    // The link, and when it stops working, from the code that signs it: a
    // link that does not expire says so by having no expiresAt. Reading
    // `row.isPublic` alone gave a file still flagged public in a bucket made
    // private since no expiresAt, though its link expires.
    const link = await storageService.getFileLink(params.fileId, context.projectId, lifetime.seconds)

    return createSuccessResponse({
      id: params.fileId,
      path: row.path,
      url: link.url,
      ...(link.expiresAt ? { expiresAt: link.expiresAt.toISOString() } : {}),
      size: Number(row.size),
      contentType: row.mimeType,
      // A regional project's name is kept in its region (lib/storage/file-names.ts).
      name: (await withFileName(context.projectId, { id: params.fileId, name: row.name })).name,
    })
  } catch (error: any) {
    if (isStorageUnavailable(error)) {
      // The file record exists; its bytes are unreachable. Reporting 404 here
      // would tell an API consumer the object had been deleted.
      console.error('Storage get file: storage unavailable:', error.cause ?? error.message)
      return createErrorResponse(
        ErrorCodes.SERVICE_UNAVAILABLE,
        'Storage is currently unavailable',
        503
      )
    }
    const problem = storagePolicyProblem(error)
    if (problem) return createErrorResponse(problem.code, problem.message, problem.status)
    console.error('Storage get file error:', error)
    return createErrorResponse(
      ErrorCodes.INTERNAL_ERROR,
      'Failed to get file',
      500
    )
  }
}

/**
 * DELETE /v1/{projectId}/storage/files/{fileId}
 * Delete file
 */
async function handleDELETE(
  request: NextRequest,
  props: { params: Promise<{ projectId: string; fileId: string }> }
) {
  const params = await props.params;
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) {
      return middleware.response
    }

    const { context } = middleware

    const permissionCheck = requirePermission(context, ['write', 'admin'])
    if (permissionCheck) {
      return permissionCheck
    }

    const capabilityCheck = requireCapability(context, request.nextUrl.pathname)
    if (capabilityCheck) {
      return capabilityCheck
    }

    // Deleting is held to ownership or operator authority. 'write' permission
    // alone let any publishable key — "safe in a browser" — delete any file in
    // the project by id. Where the project's own policies decide what goes into
    // the bucket, they decide what leaves it too: a DELETE policy on
    // storage_objects, for a signed-in user.
    {
      const { prisma } = await import('@/lib/db/prisma')
      const row = await prisma.storageFile.findFirst({
        where: { id: params.fileId, projectId: context.projectId, deletedAt: null },
        select: { uploadedBy: true, bucket: { select: { name: true, uploadPolicy: true } } },
      })
      if (!row) {
        return createErrorResponse(ErrorCodes.NOT_FOUND, 'File not found', 404)
      }
      const operatorGrade = context.apiKey.serviceRole || context.apiKey.role === 'admin'
      if (!operatorGrade && uploadRuleOf(row.bucket.uploadPolicy) === 'policies') {
        const answer = context.endUserId ? await policyAllows(context.projectId, context, 'delete', { id: params.fileId }) : { allowed: false }
        if (!answer.allowed) {
          return createErrorResponse(
            ErrorCodes.FORBIDDEN,
            answer.said ?? 'The policies on storage_objects do not let this user delete this file.',
            403
          )
        }
        await storageService.deleteFile(params.fileId, context.projectId)
        return createSuccessResponse({ deleted: true, id: params.fileId })
      }
      const isUploader = context.endUserId !== null && row.uploadedBy === context.endUserId
      if (!operatorGrade && !isUploader) {
        return createErrorResponse(
          ErrorCodes.FORBIDDEN,
          'Only the end user who uploaded this file, or a server-side service key, may delete it.',
          403
        )
      }
    }

    await storageService.deleteFile(params.fileId, context.projectId)

    return createSuccessResponse({
      deleted: true,
      id: params.fileId,
    })
  } catch (error: any) {
    const problem = storagePolicyProblem(error)
    if (problem) return createErrorResponse(problem.code, problem.message, problem.status)
    console.error('Storage delete file error:', error)
    return createErrorResponse(
      ErrorCodes.INTERNAL_ERROR,
      'Failed to delete file',
      500
    )
  }
}

export const GET = recordedV1(handleGET)
export const DELETE = recordedV1(handleDELETE)
