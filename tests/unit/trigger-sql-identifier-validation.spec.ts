/**
 * SQL identifier validation for database action triggers (#1159):
 *
 * createTrigger() and the SQL action executors (executeInsertRow,
 * executeUpdateRow, executeDeleteRows) must validate targetTable,
 * fieldMappings target columns, and staticFields keys against SAFE_IDENT
 * and quote them via quoteIdent so unescaped `"` breakouts cannot execute
 * arbitrary SQL as the platform DB role.
 */

const mockExecuteRawUnsafe = jest.fn(async () => 0)
const mockAppTriggerCreate = jest.fn(async ({ data }: any) => ({ id: 'trig-1', name: data.name }))
const mockAppTriggerFindMany = jest.fn()
const mockDeliveryLogCreate = jest.fn(async () => ({ id: 'log-1' }))
const mockDeliveryLogUpdate = jest.fn(async () => ({}))

jest.mock('@/lib/db', () => ({
  prisma: {
    appTrigger: {
      create: (...args: any[]) => mockAppTriggerCreate(...args),
      findMany: (...args: any[]) => mockAppTriggerFindMany(...args),
    },
    triggerDeliveryLog: {
      create: (...args: any[]) => mockDeliveryLogCreate(...args),
      update: (...args: any[]) => mockDeliveryLogUpdate(...args),
    },
  },
}))

jest.mock('@/lib/data-plane/regional', () => ({
  workspaceRawClient: jest.fn(async () => ({
    $executeRawUnsafe: (...args: any[]) => mockExecuteRawUnsafe(...args),
  })),
}))

jest.mock('@/lib/changes/ledger', () => ({
  governedChange: async (_projectId: string, _title: string, fn: () => Promise<any>) => fn(),
}))

import { createTrigger, fireTriggers, TriggerValidationError } from '@/lib/services/trigger-service'

const PROJECT_ID = '33333333-4444-4555-8666-777777777777'

describe('trigger-service SQL identifier validation (#1159)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('createTrigger rejects injected identifiers', () => {
    it('rejects SQL breakout in targetTable', async () => {
      await expect(
        createTrigger(PROJECT_ID, {
          name: 'bad-table',
          sourceTable: 'events',
          event: 'insert',
          actionType: 'insert_row',
          targetTable: 'notes" (id) VALUES (1); --',
          staticFields: { title: 'hi' },
        }),
      ).rejects.toThrow(TriggerValidationError)
      expect(mockAppTriggerCreate).not.toHaveBeenCalled()
    })

    it('rejects SQL breakout in staticFields keys', async () => {
      await expect(
        createTrigger(PROJECT_ID, {
          name: 'bad-static-col',
          sourceTable: 'events',
          event: 'insert',
          actionType: 'update_row',
          targetTable: 'notes',
          fieldMappings: { note_id: 'id' },
          staticFields: {
            'body" = (SELECT email FROM public."User" LIMIT 1) WHERE "id" <> $1 --': 'noop',
          },
        }),
      ).rejects.toThrow(TriggerValidationError)
      expect(mockAppTriggerCreate).not.toHaveBeenCalled()
    })

    it('rejects SQL breakout in fieldMappings target columns', async () => {
      await expect(
        createTrigger(PROJECT_ID, {
          name: 'bad-mapping-col',
          sourceTable: 'events',
          event: 'insert',
          actionType: 'delete_rows',
          targetTable: 'notes',
          fieldMappings: { note_id: 'id" = $1 OR 1=1 --' },
        }),
      ).rejects.toThrow(TriggerValidationError)
      expect(mockAppTriggerCreate).not.toHaveBeenCalled()
    })

    it('accepts valid identifiers', async () => {
      const created = await createTrigger(PROJECT_ID, {
        name: 'valid-trigger',
        sourceTable: 'events',
        event: 'insert',
        actionType: 'update_row',
        targetTable: 'notes',
        fieldMappings: { note_id: 'id' },
        staticFields: { status: 'processed' },
      })
      expect(created).toEqual({ id: 'trig-1', name: 'valid-trigger' })
      expect(mockAppTriggerCreate).toHaveBeenCalledTimes(1)
    })

    it.each([undefined, null, ''])('accepts a webhook trigger with targetTable %p, since it writes to no table', async (targetTable) => {
      await createTrigger(PROJECT_ID, {
        name: 'hook',
        sourceTable: 'events',
        event: 'insert',
        actionType: 'webhook',
        webhookUrl: 'https://example.com/hook',
        targetTable: targetTable as any,
      })
      expect(mockAppTriggerCreate).toHaveBeenCalledTimes(1)
    })

    it.each([null, ''])('rejects a row action with targetTable %p', async (targetTable) => {
      await expect(
        createTrigger(PROJECT_ID, {
          name: 'no-table',
          sourceTable: 'events',
          event: 'insert',
          actionType: 'insert_row',
          targetTable: targetTable as any,
          staticFields: { title: 'hi' },
        }),
      ).rejects.toThrow(TriggerValidationError)
      expect(mockAppTriggerCreate).not.toHaveBeenCalled()
    })
  })

  describe('fireTriggers blocks pre-existing injected AppTrigger rows at execution time', () => {
    it.each([
      {
        actionType: 'insert_row',
        targetTable: 'notes" VALUES (1); --',
        fieldMappings: { id: 'note_id' },
        staticFields: { status: 'ok' },
      },
      {
        actionType: 'update_row',
        targetTable: 'notes',
        fieldMappings: { id: 'id' },
        staticFields: { 'body" = (SELECT 1) --': 'x' },
      },
      {
        actionType: 'delete_rows',
        targetTable: 'notes',
        fieldMappings: { id: 'id" = $1 OR 1=1 --' },
        staticFields: null,
      },
    ])('refuses $actionType without calling $executeRawUnsafe', async (badTrigger) => {
      mockAppTriggerFindMany.mockResolvedValue([
        {
          id: 'trig-bad',
          projectId: PROJECT_ID,
          name: 'preexisting-bad',
          sourceTable: 'events',
          event: 'insert',
          enabled: true,
          conditions: null,
          ...badTrigger,
          webhookUrl: null,
        },
      ])

      const results = await fireTriggers(PROJECT_ID, {
        type: 'insert',
        table: 'events',
        data: { id: 'row-1' },
      })

      expect(results).toHaveLength(1)
      expect(results[0].success).toBe(false)
      expect(results[0].error).toMatch(/Invalid .* identifier/)
      expect(mockExecuteRawUnsafe).not.toHaveBeenCalled()
    })

    it('executes valid update_row trigger with quoted identifiers', async () => {
      mockAppTriggerFindMany.mockResolvedValue([
        {
          id: 'trig-ok',
          projectId: PROJECT_ID,
          name: 'valid-update',
          sourceTable: 'events',
          event: 'insert',
          enabled: true,
          conditions: null,
          actionType: 'update_row',
          targetTable: 'notes',
          fieldMappings: { note_id: 'id' },
          staticFields: { status: 'done' },
          webhookUrl: null,
        },
      ])

      const results = await fireTriggers(PROJECT_ID, {
        type: 'insert',
        table: 'events',
        data: { note_id: 'n-1' },
      })

      expect(results[0].success).toBe(true)
      expect(mockExecuteRawUnsafe).toHaveBeenCalledTimes(1)
      const [sql, ...params] = mockExecuteRawUnsafe.mock.calls[0]
      expect(sql).toContain(`UPDATE "workspace_${PROJECT_ID}"."notes"`)
      expect(sql).toContain(`SET "status" = $1`)
      expect(sql).toContain(`WHERE "id" = $2`)
      expect(params).toEqual(['done', 'n-1'])
    })
  })
})
