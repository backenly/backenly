import { prisma } from '@/lib/db'
import { isStoredFileRow } from '@/lib/storage/file-listing'
import { markStorageObjectDeleted } from '@/lib/storage/object-metadata'

export interface SoftDeletedFile {
  deleted: boolean
  name: string
  path: string
}

/**
 * Soft-delete a storage file and decrement Project.storageUsed at most once.
 *
 * Claiming `deletedAt: null` inside the transaction prevents repeated, duplicate-bulk,
 * bucket-cascade, or concurrent delete requests from subtracting `file.size` from
 * `Project.storageUsed` multiple times.
 */
export async function softDeleteStorageFile(
  fileId: string,
  projectId: string,
  deletedBy?: string,
): Promise<SoftDeletedFile> {
  if (!projectId) {
    throw new Error('Project ID is required for tenant isolation')
  }

  const file = await prisma.storageFile.findUnique({
    where: { id: fileId },
    select: { projectId: true, name: true, path: true },
  })

  if (!file) {
    throw new Error('File not found')
  }

  if (file.projectId !== projectId) {
    throw new Error('File does not belong to this project')
  }

  const deleted = await prisma.$transaction(async (tx) => {
    const claimed = await tx.storageFile.updateMany({
      where: { id: fileId, projectId, deletedAt: null },
      data: {
        deletedAt: new Date(),
        deletedBy: deletedBy || null,
      },
    })

    if (claimed.count === 0) {
      return false
    }

    // Read once the row is claimed: an upload confirmed since the look above is
    // a stored file now, at the size storage reported.
    const row = await tx.storageFile.findUniqueOrThrow({
      where: { id: fileId },
      select: { size: true, metadata: true },
    })
    if (isStoredFileRow(row.metadata)) {
      const updated = await tx.project.update({
        where: { id: projectId },
        data: {
          storageUsed: {
            decrement: row.size,
          },
        },
        select: { storageUsed: true },
      })

      if (updated.storageUsed < BigInt(0)) {
        await tx.project.update({
          where: { id: projectId },
          data: { storageUsed: BigInt(0) },
        })
      }
    }

    return true
  })

  if (deleted) {
    await markStorageObjectDeleted(projectId, fileId)
  }

  return { deleted, name: file.name, path: file.path }
}

/**
 * Deduplicate fileIds and soft-delete each file once within its project.
 */
export async function softDeleteStorageFiles(
  fileIds: string[],
  projectId: string,
  deleteOne: (fileId: string, projectId: string) => Promise<unknown>,
): Promise<void> {
  if (!projectId) {
    throw new Error('Project ID is required for tenant isolation')
  }

  const uniqueIds = [...new Set(fileIds)]
  await Promise.all(uniqueIds.map((id) => deleteOne(id, projectId)))
}
