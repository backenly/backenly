export const dynamic = 'force-dynamic'

import { NextRequest } from 'next/server'
import { v1ApiMiddleware, requirePermission } from '@/lib/api/v1/middleware'
import { createErrorResponse, createSuccessResponse, ErrorCodes, regionErrorResponse } from '@/lib/api/v1/errors'
import { legacyDataRefusal, unforcedTablesRefusal } from '@/lib/api/v1/customer-managed-data'
import { workspaceRawClient } from '@/lib/data-plane/regional'
import { executeWithUserContext } from '@/lib/services/workspace-rls'
import { recordedV1 } from '@/lib/traffic/recorded-v1'

/**
 * GET /v1/{projectId}/stats/summary
 * ───────────────────────────────────
 * Returns aggregated backend statistics for the project dashboard, from the
 * project's `products` and `orders` tables when they exist.
 *
 * Response shape (null when the table, or the column a figure needs, is missing):
 * {
 *   totalProducts:     number | null,
 *   totalOrders:       number | null,
 *   totalRevenue:      number | null,   // SUM of total/total_amount/amount on orders
 *   pendingOrders:     number | null,   // status = 'pending'
 *   lowStockProducts:  number | null,   // stock/stock_quantity < lowStockThreshold
 *   recentOrders:      object[],        // newest first by "createdAt" or created_at; empty without either
 * }
 *
 * Every figure is read as the caller, the way /database/query reads: a
 * service-role key counts every row, a signed-in user what the table's rules
 * let them see, and the publishable key alone what those rules give anyone.
 * It read with no identity at all, so rules that give each user their own
 * orders counted none, even for a service-role key; it sorted by created_at,
 * which tables Backenly creates do not have ("createdAt"); and it turned every
 * failure into a zero (production audit 2026-12-05, D14). The columns are now
 * read from the catalog first, so nothing is queried that is not there.
 *
 * Query params:
 *   ?lowStockThreshold=10   (default: 10)
 *   ?recentLimit=5          (default: 5, max 20)
 */

/** PostgreSQL types a total or a stock count can be summed or compared as numbers in. */
const NUMERIC_TYPES = new Set(['smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision'])

async function handleGET(request: NextRequest, props: { params: Promise<{ projectId: string }> }) {
  const params = await props.params;
  try {
    const middleware = await v1ApiMiddleware(request, params)
    if (middleware.response) return middleware.response
    const { context } = middleware
    // A project whose security its migrations manage: service-role keys only (lib/api/v1/customer-managed-data.ts).
    const ownRules = await legacyDataRefusal(context.projectId, !!context.apiKey?.serviceRole)
    if (ownRules) return createErrorResponse(ownRules.code, ownRules.message, ownRules.status)
    // These tables are read and written as their owner: refused where row-level security is on but not forced.
    const unforced = await unforcedTablesRefusal(context.projectId, !!context.apiKey?.serviceRole, ['products', 'orders'])
    if (unforced) return createErrorResponse(unforced.code, unforced.message, unforced.status)

    const permissionCheck = requirePermission(context, ['read', 'admin'])
    if (permissionCheck) return permissionCheck

    const schemaName = `workspace_${context.projectId}`
    const sp = request.nextUrl.searchParams
    const lowStockThreshold = Math.max(1, parseInt(sp.get('lowStockThreshold') ?? '10', 10) || 10)
    const recentLimit = Math.min(20, Math.max(1, parseInt(sp.get('recentLimit') ?? '5', 10) || 5))

    // The project's database, in its region. An unreachable region is a 503
    // (regionErrorResponse), never "no products, orders or revenue".
    const db = await workspaceRawClient(context.projectId)

    // Which of the two tables exist, and the type of each column, from the catalog.
    const columnRows = await db.$queryRawUnsafe<Array<{ table_name: string; column_name: string; data_type: string }>>(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
       WHERE table_schema = $1 AND table_name IN ('products', 'orders')`,
      schemaName,
    )
    const columns = new Map<string, Map<string, string>>()
    for (const row of columnRows) {
      if (!columns.has(row.table_name)) columns.set(row.table_name, new Map())
      columns.get(row.table_name)!.set(row.column_name, row.data_type)
    }
    const numeric = (table: Map<string, string>, names: string[]) =>
      names.find((name) => NUMERIC_TYPES.has(table.get(name) ?? '')) ?? null

    const read = <T>(sql: string) =>
      executeWithUserContext<T>(
        context.projectId,
        context.endUserId ?? '',
        context.apiKey.serviceRole,
        sql,
        [],
        context.endUserRole ?? 'user',
        context.endUserClaims ?? null,
      )

    const stats: Record<string, any> = {}

    // ── Products ────────────────────────────────────────────────────────────────
    const products = columns.get('products')
    if (products) {
      const stockCol = numeric(products, ['stock', 'stock_quantity'])
      const [row] = await read<{ total: number; low_stock: number | null }>(
        stockCol
          ? `SELECT COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE "${stockCol}" < ${lowStockThreshold})::int AS low_stock
             FROM "${schemaName}"."products"`
          : `SELECT COUNT(*)::int AS total, NULL::int AS low_stock FROM "${schemaName}"."products"`,
      )
      stats.totalProducts = row.total
      stats.lowStockProducts = row.low_stock
    } else {
      stats.totalProducts = null
      stats.lowStockProducts = null
    }

    // ── Orders ──────────────────────────────────────────────────────────────────
    const orders = columns.get('orders')
    if (orders) {
      const totalCol = numeric(orders, ['total', 'total_amount', 'amount'])
      const hasStatus = orders.has('status')
      const timeCol = orders.has('createdAt') ? 'createdAt' : orders.has('created_at') ? 'created_at' : null

      const [row] = await read<{ total_count: number; pending_count: number | null; revenue: string | null }>(
        `SELECT
           COUNT(*)::int AS total_count,
           ${hasStatus ? `COUNT(*) FILTER (WHERE "status"::text = 'pending')::int` : 'NULL::int'} AS pending_count,
           ${totalCol ? `COALESCE(SUM("${totalCol}"), 0)::numeric` : 'NULL::numeric'} AS revenue
         FROM "${schemaName}"."orders"`,
      )
      stats.totalOrders = row.total_count
      stats.pendingOrders = row.pending_count
      stats.totalRevenue = row.revenue === null ? null : parseFloat(String(row.revenue))
      stats.recentOrders = timeCol
        ? await read<any>(
            `SELECT * FROM "${schemaName}"."orders"
             ORDER BY "${timeCol}" DESC NULLS LAST
             LIMIT ${recentLimit}`,
          )
        : []
    } else {
      stats.totalOrders = null
      stats.pendingOrders = null
      stats.totalRevenue = null
      stats.recentOrders = []
    }

    return createSuccessResponse(stats)
  } catch (err: any) {
    console.error('[stats/summary GET]', err?.message)
    return regionErrorResponse(err) ?? createErrorResponse(ErrorCodes.INTERNAL_ERROR, 'Failed to fetch stats', 500)
  }
}

export const GET = recordedV1(handleGET)
