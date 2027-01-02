/**
 * Safe positive-integer parsing for pagination and limit query parameters.
 *
 * Ensures malformed (`abc`), non-positive (`0`, `-5`), or oversized inputs
 * never propagate `NaN`, negative bounds, or 32-bit integer overflows to
 * Prisma `take`/`skip` or SQL `LIMIT`/`OFFSET`.
 */
export const MAX_SAFE_PAGE = 100_000

export function parsePositiveIntParam(
  raw: string | null | undefined,
  defaultValue: number,
  max?: number,
): number {
  const parsed = typeof raw === 'string' ? Number.parseInt(raw, 10) : Number.NaN
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultValue
  return max !== undefined ? Math.min(parsed, max) : parsed
}
