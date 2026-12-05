export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission, requireCapability } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, handleValidationError, ErrorCodes, regionErrorResponse, dataRefusalResponse } from '@/lib/api/v1/errors'
import { legacyDataRefusal, unforcedTableRefusal } from '@/lib/api/v1/customer-managed-data'
import { insertSchema } from '@/lib/api/v1/schemas'
import { typedParams } from '@/lib/api/v1/typed-params'
import { validateRequestBody } from '@/lib/validation/schemas'
import { prisma } from '@/lib/db'
import type { QueryContext } from '@/lib/db/query-errors'
import type { DataCaller } from '@/lib/api/v1/data-errors'
import { columnTypes } from '@/lib/mcp/runtime-db'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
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

    const validation = await validateRequestBody(insertSchema, request)
    if (!validation.success) {
      return handleValidationError((validation as { success: false; error: string; status: number }).error as any)
    }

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

    // Build INSERT from data object
    const rows = Array.isArray(data) ? data : [data]
    const inserted: any[] = []
    // Each value is cast to its column's type (lib/api/v1/typed-params.ts).
    const types = await columnTypes(context.projectId, schemaName, tableName)

    for (const row of rows) {
      // Validate row fields against live table schema (types, lengths, required columns)
      const fieldValidation = await validateInsertPayload(context.projectId, tableName, row)
      if (!fieldValidation.success) {
        const failure = fieldValidation as import('@/lib/services/workspace-validator').ValidationFailure
        return createErrorResponse(
          ErrorCodes.VALIDATION_ERROR,
          failure.error,
          422,
          { fields: failure.fields }
        )
      }

      const cols = Object.keys(row).filter(c => /^[a-z_][a-z0-9_]*$/i.test(c))
      if (cols.length === 0) continue

      const colList = cols.map(c => `"${c}"`).join(', ')
      const bound = typedParams(types)
      refusal = bound.context(tableName)
      const placeholders = cols.map(c => bound.bind(c, row[c])).join(', ')

      const sql = `INSERT INTO "${schemaName}"."${tableName}" (${colList}) VALUES (${placeholders}) RETURNING *`
      const result = await executeWithUserContext(
        context.projectId,
        context.endUserId ?? '',
        context.apiKey.serviceRole,
        sql,
        bound.values,
        context.endUserRole ?? 'user',
        context.endUserClaims ?? null,
      )
      if (result[0]) inserted.push(result[0])
    }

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
