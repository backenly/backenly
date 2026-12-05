export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireCapability } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, handleValidationError, ErrorCodes, regionErrorResponse, dataRefusalResponse } from '@/lib/api/v1/errors'
import { legacyDataRefusal, unforcedTableRefusal } from '@/lib/api/v1/customer-managed-data'
import { insertSchema } from '@/lib/api/v1/schemas'
import { executeInsertPlan, insertPlan, oversizedRequest } from '@/lib/api/v1/insert-rows'
import { validateRequest } from '@/lib/validation/schemas'
import { describeIssues } from '@/lib/validation/plain-issues'
import { prisma } from '@/lib/db'
import type { QueryContext } from '@/lib/db/query-errors'
import type { DataCaller } from '@/lib/api/v1/data-errors'
import { columnTypes } from '@/lib/mcp/runtime-db'
import { validateInsertPayload } from '@/lib/services/workspace-validator'
import { recordedV1 } from '@/lib/traffic/recorded-v1'
import { projectRestriction, restrictionDetails, restrictionMessage } from '@/lib/usage/restrictions'

/**
 * POST /v1/{projectId}/database/insert
 * Insert data into the project's workspace schema table
 */
async function handlePOST(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  // What was bound, so a refusal can name its column (lib/api/v1/data-errors.ts).
  let refusal: QueryContext | undefined
  // Who asked, so a write the table's rules refuse answers 401 or 403.
  let caller: DataCaller | undefined
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) {
      return middleware.response
    }

    const { context } = middleware
    caller = { anonymous: !context.apiKey.serviceRole && !context.endUserId }
    // A project whose security its migrations manage: service-role keys only (lib/api/v1/customer-managed-data.ts).
    const ownRules = await legacyDataRefusal(context.projectId, !!context.apiKey?.serviceRole)
    if (ownRules) return createErrorResponse(ownRules.code, ownRules.message, ownRules.status)

    const permissionCheck = requirePermission(context, ['write', 'admin'])
    if (permissionCheck) {
      return permissionCheck
    }

    const capabilityCheck = requireCapability(context, request.nextUrl.pathname)
    if (capabilityCheck) {
      return capabilityCheck
    }

    // Past the database grace period the data API is read-only (lib/usage/restrictions.ts).
    const restriction = await projectRestriction(params.projectId, 'db_bytes')
    if (restriction.restricted) {
      return createErrorResponse(
        ErrorCodes.PLAN_LIMIT_EXCEEDED,
        restrictionMessage('db_bytes', restriction),
        403,
        restrictionDetails('db_bytes', restriction),
      )
    }

    // Read once: the size check runs before zod walks the rows (lib/api/v1/insert-rows.ts).
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return handleValidationError('Invalid JSON in request body')
    }
    const tooLarge = oversizedRequest(body)
    if (tooLarge) return createErrorResponse('PAYLOAD_TOO_LARGE', tooLarge, 413)
    const validation = validateRequest(insertSchema, body)
    if ('error' in validation) return handleValidationError(describeIssues(validation.error).message)

    const { table, data } = validation.data
    const tableName = table.toLowerCase()
    const schemaName = `workspace_${context.projectId}`

    const tableRecord = await prisma.table.findFirst({
      where: { projectId: context.projectId, name: tableName },
    })
    if (!tableRecord) {
      return createErrorResponse(ErrorCodes.NOT_FOUND, `Table '${table}' not found in this project`, 404)
    }
    // Row-level security on but not forced: its policies would not apply here (lib/api/v1/customer-managed-data.ts).
    const unforced = await unforcedTableRefusal(context.projectId, !!context.apiKey?.serviceRole, tableName)
    if (unforced) return createErrorResponse(unforced.code, unforced.message, unforced.status)

    // One row, or several inserted together: all of them or none (lib/api/v1/insert-rows.ts).
    const several = Array.isArray(data)
    const rows: Array<Record<string, any>> = several ? data : [data]
    const inserted: any[] = []
    // Each value is cast to its column's type (lib/api/v1/typed-params.ts).
    const types = await columnTypes(context.projectId, schemaName, tableName)

    // Every row is checked against the live table schema (types, lengths,
    // required columns) before any is written.
    for (const [i, row] of rows.entries()) {
      const fieldValidation = await validateInsertPayload(context.projectId, tableName, row)
      if (!fieldValidation.success) {
        const failure = fieldValidation as import('@/lib/services/workspace-validator').ValidationFailure
        return createErrorResponse(
          ErrorCodes.VALIDATION_ERROR,
          several ? `Row ${i + 1} of ${rows.length}: ${failure.error}` : failure.error,
          422,
          several ? { row: i, fields: failure.fields } : { fields: failure.fields },
        )
      }
    }

    const plan = insertPlan(schemaName, tableName, rows, types)
    refusal = plan.context
    inserted.push(...(await executeInsertPlan(context.projectId, {
      userId: context.endUserId ?? '',
      isServiceRole: context.apiKey.serviceRole,
      userRole: context.endUserRole ?? 'user',
      endUser: context.endUserClaims ?? null,
    }, plan)))

    // Fire event triggers + AI functions + activity log + notifications (non-blocking)
    if (inserted.length > 0) {
      const { fireTriggers } = await import('@/lib/services/trigger-service')
      const { triggerActivityAndNotification } = await import('@/lib/ai/activity-log-engine')
      const actorId = context.apiKey?.userId
      for (const row of inserted) {
        fireTriggers(context.projectId, { type: 'insert', table: tableName, data: row }).catch(
          (err: any) => console.warn('[Triggers] fire failed (non-fatal):', err?.message)
        )
        triggerActivityAndNotification(context.projectId, 'created', tableName, String(row.id || ''), actorId, row).catch(() => {})

        // Platform notification: job directly inserted with terminal status
        const isJobTable = /_jobs?$/.test(tableName)
        if (isJobTable && row.status && row.user_id) {
          const { notifyJobCompleted, notifyJobFailed } = await import('@/lib/notifications/platform')
          if (row.status === 'completed') {
            notifyJobCompleted(row.user_id, context.projectId, tableName, String(row.id), row.output_url).catch(() => {})
          } else if (row.status === 'failed') {
            notifyJobFailed(row.user_id, context.projectId, tableName, String(row.id), row.error_message).catch(() => {})
          }
        }
      }
    }

    return createSuccessResponse({ data: inserted.length === 1 ? inserted[0] : inserted })
  } catch (error: any) {
    const refused = dataRefusalResponse(error, refusal, caller)
    if (refused) return refused
    console.error('Database insert error:', error)
    return regionErrorResponse(error) ?? createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to insert data', 500)
  }
}

export const POST = recordedV1(handlePOST)
