export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { storageService } from '@/lib/services/storage'
import { withTenantIsolation, TenantIsolationError, requireProjectCapability } from '@/lib/tenant/isolation'
import { validateProjectOwnership } from '@/lib/tenant/isolation'
import { canAdministerProject, canWriteProject } from '@/lib/edition/guard'
import { prisma } from '@/lib/db'
import { runMutation, mutationHttpStatus } from '@/lib/ai/build-runtime/mutate'
import { isUploadRule, unknownRuleWords, uploadListOf, uploadRuleOf } from '@/lib/storage/upload-access'
import { checkUploadList, listCheckRefusal } from '@/lib/storage/upload-list'
import { columnsProblem, fileRuleColumns, rulesOf } from '@/lib/storage/file-rules'
import { ACCESS_POLICIES, policyAllowsPublic } from '@/lib/storage/access-policy'
import { enableStoragePolicies, storagePoliciesRefusal } from '@/lib/storage/sql-policies'

// GET /api/storage/buckets/[bucketId] — Get bucket info + stats
export async function GET(request: NextRequest, props: { params: Promise<{ bucketId: string }> }) {
  const params = await props.params;
  try {
    return await withTenantIsolation(request, async (projectId) => {
      const bucket = await storageService.getBucket(params.bucketId, projectId)
      if (!bucket) {
        return NextResponse.json({ error: 'Bucket not found' }, { status: 404 })
      }

      const bucketRecord = await prisma.storageBucket.findUnique({
        where:  { id: params.bucketId },
        select: { projectId: true },
      })
      if (bucketRecord) {
        await validateProjectOwnership(projectId, bucketRecord.projectId, 'Bucket')
      }

      const stats = await storageService.getBucketStats(params.bucketId, projectId)
      return NextResponse.json({ bucket, stats })
    })
  } catch (error: any) {
    if (error instanceof TenantIsolationError) {
      return NextResponse.json({ error: error.message }, { status: 403 })
    }
    console.error('Failed to get bucket:', error)
    return NextResponse.json({ error: error.message || 'Failed to get bucket' }, { status: 500 })
  }
}

// DELETE /api/storage/buckets/[bucketId] — Delete bucket (GOVERNED)
//
// Goes through runMutation() to enforce:
//   budget → lock → snapshot → execute → audit → trace → UI sync → release
//
// ADMIN and above: the bucket and its files do not come back, as with deleting
// a function or a webhook.
export async function DELETE(request: NextRequest, props: { params: Promise<{ bucketId: string }> }) {
  const params = await props.params;
  try {
    return await withTenantIsolation(request, async (projectId) => {
      await requireProjectCapability(request, canAdministerProject)
      // Ownership check BEFORE acquiring lock (read-only, safe)
      const bucketRecord = await prisma.storageBucket.findUnique({
        where:  { id: params.bucketId },
        select: { projectId: true, name: true },
      })
      if (!bucketRecord) {
        return NextResponse.json({ error: 'Bucket not found' }, { status: 404 })
      }
      await validateProjectOwnership(projectId, bucketRecord.projectId, 'Bucket')

      // Governed deletion
      const result = await runMutation(
        {
          projectId,
          kind:           'storage',
          action:         `delete_bucket_${bucketRecord.name}`,
          auditAction:    'STORAGE_DELETE_BUCKET',
          snapshotBefore: false,  // storage bucket deletions don't need schema snapshots
          // The console's own request: not paced like a change Backenly makes itself.
          byPerson:       true,
        },
        () => storageService.deleteBucket(params.bucketId, projectId),
      )

      if (!result.ok) {
        return NextResponse.json(
          { error: result.error ?? 'Failed to delete bucket' },
          { status: mutationHttpStatus(result) },
        )
      }

      return NextResponse.json({ success: true })
    })
  } catch (error: any) {
    if (error instanceof TenantIsolationError) {
      return NextResponse.json({ error: error.message }, { status: 403 })
    }
    console.error('Failed to delete bucket:', error)
    return NextResponse.json({ error: error.message || 'Failed to delete bucket' }, { status: 500 })
  }
}

// PATCH /api/storage/buckets/[bucketId] — Update bucket security settings (GOVERNED)
//
// DEVELOPER and above: who may read the bucket's files, and who may upload
// into it, are project configuration, as the project's other settings are.
export async function PATCH(request: NextRequest, props: { params: Promise<{ bucketId: string }> }) {
  const params = await props.params;
  try {
    return await withTenantIsolation(request, async (projectId) => {
      await requireProjectCapability(request, canWriteProject)
      const bucketRecord = await prisma.storageBucket.findUnique({
        where:  { id: params.bucketId },
        select: { projectId: true },
      })
      if (!bucketRecord) {
        return NextResponse.json({ error: 'Bucket not found' }, { status: 404 })
      }
      await validateProjectOwnership(projectId, bucketRecord.projectId, 'Bucket')

      const body = await request.json()
      const {
        blockExecutables,
        overwriteStrategy,
        isPublic,
        accessPolicy,
        uploads,
      } = body
      // Which files it takes. The console's File rules dialog sends the
      // rule as an agent gives it (allowedTypes, maxFileSizeMb); the raw
      // columns are still taken, now checked: a value of the wrong shape
      // reached the database and answered 500 (lib/storage/file-rules.ts).
      const raw = {
        allowedMimeTypes: body.allowedMimeTypes,
        allowedExtensions: body.allowedExtensions,
        maxFileSizeBytes: body.maxFileSizeBytes,
        blockExecutables,
      }
      const problem = columnsProblem(raw)
      if (problem) return NextResponse.json({ error: problem, code: 'INVALID_FILE_RULES' }, { status: 400 })
      const friendly = fileRuleColumns({ allowedTypes: body.allowedTypes, maxFileSizeMb: body.maxFileSizeMb })
      if ('error' in friendly) return NextResponse.json({ error: friendly.error, code: 'INVALID_FILE_RULES' }, { status: 400 })
      const allowedMimeTypes: string[] | undefined = friendly.columns.allowedMimeTypes ?? raw.allowedMimeTypes
      const allowedExtensions: string[] | undefined = friendly.columns.allowedExtensions ?? raw.allowedExtensions
      const maxFileSizeBytes: bigint | undefined =
        friendly.columns.maxFileSizeBytes ?? (raw.maxFileSizeBytes !== undefined ? BigInt(raw.maxFileSizeBytes) : undefined)

      const VALID_ACCESS_POLICIES: readonly string[] = ACCESS_POLICIES

      if (overwriteStrategy && !['auto_rename', 'version', 'deny', 'replace'].includes(overwriteStrategy)) {
        return NextResponse.json(
          { error: 'Invalid overwriteStrategy. Must be one of: auto_rename, version, deny, replace' },
          { status: 400 },
        )
      }
      if (accessPolicy && !VALID_ACCESS_POLICIES.includes(accessPolicy)) {
        return NextResponse.json(
          { error: `Invalid accessPolicy. Must be one of: ${VALID_ACCESS_POLICIES.join(', ')}` },
          { status: 400 },
        )
      }
      // Who may upload into it (lib/storage/upload-access.ts). A rule that
      // names a list is refused here when the project has no such table or
      // column, instead of refusing every upload afterwards.
      if (uploads !== undefined && !isUploadRule(uploads)) {
        return NextResponse.json({ error: unknownRuleWords(uploads), code: 'UNKNOWN_UPLOADS_RULE' }, { status: 400 })
      }
      const uploadList = uploadListOf(uploads)
      if (uploadList) {
        const check = await checkUploadList(projectId, uploadList)
        if (check.ok === false) {
          return NextResponse.json(
            { error: listCheckRefusal(uploadList, check.reason), code: 'UPLOAD_LIST_NOT_FOUND' },
            { status: 422 },
          )
        }
      }

      // The project's own policies: only where it writes its own security, and
      // only once its record of files and the question are in place
      // (lib/storage/sql-policies.ts). Refused before anything is changed.
      if (accessPolicy === 'policies' || uploads === 'policies') {
        try {
          await enableStoragePolicies(projectId)
        } catch (err) {
          const refused = storagePoliciesRefusal(err)
          if (!refused) throw err
          return NextResponse.json({ error: refused.message, code: refused.code }, { status: refused.status })
        }
      }

      const derivedIsPublic = accessPolicy ? policyAllowsPublic(accessPolicy) : isPublic

      // Governed update
      const result = await runMutation(
        {
          projectId,
          kind:        'storage',
          action:      'update_bucket_settings',
          auditAction: 'STORAGE_UPDATE_BUCKET',
          // The console's own request. It was refused "Cooldown active — wait
          // 85s before the next mutation" straight after a publish, and again a
          // minute after the person's own previous change.
          byPerson:    true,
        },
        async () => {
          return prisma.storageBucket.update({
            where: { id: params.bucketId },
            data: {
              ...(allowedMimeTypes   !== undefined && { allowedMimeTypes }),
              ...(allowedExtensions  !== undefined && { allowedExtensions }),
              ...(blockExecutables   !== undefined && { blockExecutables }),
              ...(maxFileSizeBytes   !== undefined && { maxFileSizeBytes }),
              ...(overwriteStrategy  !== undefined && { overwriteStrategy }),
              ...(derivedIsPublic    !== undefined && { isPublic: derivedIsPublic }),
              ...(accessPolicy       !== undefined && { accessPolicy }),
              ...(uploads            !== undefined && { uploadPolicy: uploads }),
            },
          })
        },
      )

      if (!result.ok) {
        return NextResponse.json(
          { error: result.error ?? 'Failed to update bucket' },
          { status: mutationHttpStatus(result) },
        )
      }

      const updatedBucket = result.data!
      return NextResponse.json({
        bucket: {
          id:               updatedBucket.id,
          name:             updatedBucket.name,
          isPublic:         updatedBucket.isPublic,
          accessPolicy:     updatedBucket.accessPolicy,
          allowedMimeTypes: updatedBucket.allowedMimeTypes,
          allowedExtensions:updatedBucket.allowedExtensions,
          blockExecutables: updatedBucket.blockExecutables,
          maxFileSizeBytes: updatedBucket.maxFileSizeBytes.toString(),
          overwriteStrategy:updatedBucket.overwriteStrategy,
          uploads:          uploadRuleOf(updatedBucket.uploadPolicy),
          rules:            rulesOf(updatedBucket),
        },
      })
    })
  } catch (error: any) {
    if (error instanceof TenantIsolationError) {
      return NextResponse.json({ error: error.message }, { status: 403 })
    }
    console.error('Failed to update bucket:', error)
    return NextResponse.json({ error: error.message || 'Failed to update bucket' }, { status: 500 })
  }
}
