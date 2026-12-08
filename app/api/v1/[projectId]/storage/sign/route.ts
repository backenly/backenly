export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requireCapability } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, ErrorCodes } from '@/lib/api/v1/errors'
import { prisma } from '@/lib/db'
import { storageService } from '@/lib/services/storage'
import { isStorageUnavailable } from '@/lib/storage/errors'
import { storedFileName, withFileNames } from '@/lib/storage/file-names'
import { linkLifetime } from '@/lib/storage/link-lifetime'
import { recordedV1 } from '@/lib/traffic/recorded-v1'

/** The most files one call signs. */
const MAX_FILES = 100

/** A row that is no stored file yet, or never became one. */
const NOT_STORED = new Set(['pending', 'uploading', 'aborted', 'failed', 'conflict'])

/**
 * POST /v1/{projectId}/storage/sign   { fileIds?: string[], bucket?, paths?: string[], expiresIn? }
 *
 * Links to many files at once, as Supabase's createSignedUrls: after the
 * app's server has checked who may see them, for example a submission's
 * photos for its reviewer for 60 seconds. Files by id, or by name in one
 * bucket; up to 100 a call. `expiresIn`: 10 to 604800 seconds, an hour when
 * absent (lib/storage/link-lifetime.ts).
 *
 * A service-role key only: it signs any file of the project, whatever its
 * bucket's rule, so it is the server's to call. A public key is refused, and
 * the key check already refuses a service-role key sent from a browser.
 *
 * Answer: { data: [{ fileId, path, signedUrl, expiresAt } | { fileId?, path?, error }] },
 * `expiresAt` null for a public file, whose address does not expire,
 * in the order asked, one entry for each id or name.
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) return middleware.response
    const { context } = middleware

    if (!context.apiKey.serviceRole) {
      return createErrorResponse(
        ErrorCodes.FORBIDDEN,
        'Signing links in a batch takes a service-role key, sent from your server: it signs any file of the project.',
        403,
      )
    }
    const capabilityCheck = requireCapability(context, request.nextUrl.pathname)
    if (capabilityCheck) return capabilityCheck

    let body: any
    try {
      body = await request.json()
    } catch {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Request body must be JSON.', 400)
    }
    const fileIds: string[] = Array.isArray(body?.fileIds) ? body.fileIds.filter((v: unknown) => typeof v === 'string') : []
    const paths: string[] = Array.isArray(body?.paths) ? body.paths.filter((v: unknown) => typeof v === 'string') : []
    if (fileIds.length === 0 && paths.length === 0) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, 'Send "fileIds", or "bucket" and "paths".', 400)
    }
    if (fileIds.length + paths.length > MAX_FILES) {
      return createErrorResponse(ErrorCodes.BAD_REQUEST, `At most ${MAX_FILES} files a call.`, 400)
    }
    const lifetime = linkLifetime(body?.expiresIn, true)
    if ('error' in lifetime) return createErrorResponse(ErrorCodes.BAD_REQUEST, lifetime.error, 400)

    const stored = (row: { metadata: unknown }) => !NOT_STORED.has(String((row.metadata as { status?: unknown } | null)?.status ?? ''))

    // By id: the project's own live files.
    const byId = new Map<string, { id: string; name: string }>()
    if (fileIds.length > 0) {
      const rows = await prisma.storageFile.findMany({
        where: { id: { in: fileIds }, projectId: context.projectId, deletedAt: null },
        select: { id: true, name: true, metadata: true },
      })
      for (const row of await withFileNames(context.projectId, rows.filter(stored).map((r) => ({ id: r.id, name: r.name })))) {
        byId.set(row.id, row)
      }
    }

    // By name, in one bucket.
    const byPath = new Map<string, { id: string; name: string }>()
    if (paths.length > 0) {
      const bucketName = typeof body?.bucket === 'string' ? body.bucket : ''
      if (!bucketName) return createErrorResponse(ErrorCodes.BAD_REQUEST, '"bucket" is required with "paths".', 400)
      const bucket = await prisma.storageBucket.findFirst({ where: { projectId: context.projectId, name: bucketName }, select: { id: true } })
      if (bucket) {
        const storedNames = new Map<string, string>()
        for (const p of paths) {
          storedNames.set(await storedFileName(context.projectId, p), p)
          // A name is kept without leading slashes (lib/storage/object-name.ts),
          // so a path asked with one still finds its file.
          const bare = p.replace(/^\/+/, '')
          if (bare && bare !== p) {
            const key = await storedFileName(context.projectId, bare)
            if (!storedNames.has(key)) storedNames.set(key, p)
          }
        }
        const rows = await prisma.storageFile.findMany({
          where: { bucketId: bucket.id, projectId: context.projectId, deletedAt: null, name: { in: [...storedNames.keys()] } },
          select: { id: true, name: true, metadata: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        })
        for (const row of rows.filter(stored)) {
          const asked = storedNames.get(row.name)
          // The newest file under a name, where an older bucket rule let two share it.
          if (asked && !byPath.has(asked)) byPath.set(asked, { id: row.id, name: asked })
        }
      }
    }

    // Each link with its own end, from the code that signs it: null for a
    // public file's address, which does not expire (one time for the whole
    // batch gave public files an expiresAt).
    const sign = async (file: { id: string; name: string }) => {
      const link = await storageService.getFileLink(file.id, context.projectId, lifetime.seconds)
      return { fileId: file.id, path: file.name, signedUrl: link.url, expiresAt: link.expiresAt ? link.expiresAt.toISOString() : null }
    }
    const data = [
      ...(await Promise.all(fileIds.map(async (id) => (byId.has(id) ? sign(byId.get(id)!) : { fileId: id, error: 'File not found' })))),
      ...(await Promise.all(paths.map(async (p) => (byPath.has(p) ? sign(byPath.get(p)!) : { path: p, error: 'File not found' })))),
    ]
    return createSuccessResponse(data)
  } catch (error: any) {
    if (isStorageUnavailable(error)) {
      console.error('Storage sign: storage unavailable:', error.cause ?? error.message)
      return createErrorResponse(ErrorCodes.SERVICE_UNAVAILABLE, 'Storage is currently unavailable', 503)
    }
    console.error('Storage sign error:', error)
    return createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to sign links', 500)
  }
}

export const POST = recordedV1(handlePOST)
