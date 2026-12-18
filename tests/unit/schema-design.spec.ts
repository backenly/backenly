/**
 * The schema-design rule set, proved without a database.
 *
 * These four judgements decide whether an owner is told their schema is wrong,
 * and every one of them is a claim about STATISTICS rather than about SQL. Two
 * things therefore have to hold and neither is checkable by reading the query:
 *
 *   1. the sign convention of `n_distinct` is decoded correctly (positive is an
 *      absolute count, negative is a fraction of the table). Reading -1 as "one
 *      distinct value" instead of "all values distinct" turns every primary key
 *      into an enum finding.
 *   2. a table the builder just created reports NOTHING, money included.
 *      `reltuples` is -1 until autovacuum analyses a table, so the row
 *      thresholds are also the evidence gate, and that is the property
 *      tests/probes/fresh-build-is-born-clean exists to protect at the
 *      whole-catalogue level.
 *
 * Since these findings reach people and agents, what they say and the statement
 * they hand over are tested too: the measurement, values only where they may be
 * quoted, and SQL that apply_migration accepts.
 */

import {
  classifyDesignDefects,
  distinctCount,
  everyValueOf,
  sampleMoney,
  MIN_ROWS_FOR_DESIGN_CLAIM,
  type ColumnStat,
} from '@/lib/autonomy/schema-design'
import { parseMigration } from '@/lib/mcp/migration-parser'
import { groupFindings } from '@/lib/core/finding-groups'
import { suggestedStatementOf } from '@/lib/core/fix-actions'

/** A column with everything correct, so each test varies exactly one thing. */
function col(over: Partial<ColumnStat> = {}): ColumnStat {
  return {
    tableName: 'orders',
    columnName: 'note',
    dataType: 'text',
    estRows: 5_000,
    notNull: false,
    nullFrac: 0.5,
    nDistinct: -0.5,
    hasFk: false,
    hasCheck: false,
    hasUnique: false,
    ...over,
  }
}

describe('distinctCount decodes the n_distinct sign convention', () => {
  it('reads a positive value as an absolute count', () => {
    expect(distinctCount(5, 10_000)).toBe(5)
  })

  it('reads -1 as every row distinct, not as one distinct value', () => {
    // The bug this pins: -1 means "n_distinct scales with the table", i.e. a
    // unique column. Treated as a literal 1 it would look like a constant.
    expect(distinctCount(-1, 10_000)).toBe(10_000)
  })

  it('reads a fraction as that share of the table', () => {
    expect(distinctCount(-0.5, 1_000)).toBe(500)
  })

  it('has no answer without a statistic', () => {
    expect(distinctCount(null, 1_000)).toBeNull()
    expect(distinctCount(0, 1_000)).toBeNull()
  })
})

describe('a backend with no statistics yet is reported clean', () => {
  it('says nothing about a table that has never been analysed', () => {
    // reltuples = -1 is what Postgres reports before the first ANALYZE, which is
    // the state of every table the builder just created.
    const fresh: ColumnStat[] = [
      col({ tableName: 'orders', columnName: 'user_id', estRows: -1, hasFk: true, nullFrac: 0 }),
      col({ tableName: 'users', columnName: 'email', estRows: -1, nullFrac: 0, nDistinct: -1 }),
      col({ tableName: 'orders', columnName: 'status', estRows: -1, nDistinct: 3 }),
    ]
    expect(classifyDesignDefects(fresh)).toEqual([])
  })

  it('says nothing about a table below the evidence threshold', () => {
    const tiny = col({
      columnName: 'user_id',
      hasFk: true,
      nullFrac: 0,
      estRows: MIN_ROWS_FOR_DESIGN_CLAIM - 1,
    })
    expect(classifyDesignDefects([tiny])).toEqual([])
  })
})

describe('money_as_float', () => {
  it('says nothing about a price column until its table has data', () => {
    // The type is wrong at zero rows too, but a finding states what the data
    // shows, and a table still being built shows nothing yet.
    expect(
      classifyDesignDefects([col({ columnName: 'price', dataType: 'double precision', estRows: -1 })]),
    ).toEqual([])
    expect(
      classifyDesignDefects([
        col({ columnName: 'price', dataType: 'double precision', estRows: MIN_ROWS_FOR_DESIGN_CLAIM - 1 }),
      ]),
    ).toEqual([])
  })

  it('flags a price stored in double precision once the table has data', () => {
    const d = classifyDesignDefects([col({ columnName: 'price', dataType: 'double precision' })])
    expect(d).toHaveLength(1)
    expect(d[0].kind).toBe('money_as_float')
    expect(d[0].sql).toBe('ALTER TABLE "orders" ALTER COLUMN "price" TYPE numeric(12,2);')
  })

  it('does not flag a rate or a percentage of an amount', () => {
    for (const columnName of ['tax_rate', 'discount_percent', 'fee_pct', 'revenue_share']) {
      expect(classifyDesignDefects([col({ columnName, dataType: 'double precision' })])).toEqual([])
    }
  })

  it('flags real as well as double precision', () => {
    const d = classifyDesignDefects([col({ columnName: 'total_amount', dataType: 'real' })])
    expect(d[0]?.kind).toBe('money_as_float')
  })

  it('leaves numeric alone, which is the correct type', () => {
    expect(
      classifyDesignDefects([col({ columnName: 'price', dataType: 'numeric(12,2)' })]),
    ).toEqual([])
  })

  it('does not flag a non-money float', () => {
    // `latitude` is genuinely floating point. Matching on type alone would file
    // a migration against every scientific column in the database.
    expect(
      classifyDesignDefects([col({ columnName: 'latitude', dataType: 'double precision' })]),
    ).toEqual([])
  })

  // Values as Postgres prints them in pg_stats, from the Hack Hour shop: order
  // totals summed in floating point beside amounts that came out whole.
  const drifted = col({
    columnName: 'total',
    dataType: 'double precision',
    estRows: 240,
    commonValues: ['25', '27.299999999999997', '12.7'],
    histogramValues: ['2.3', '38.099999999999994', '6.8999999999999995', '49.9'],
  })

  it('counts the sampled values that already carry floating-point error', () => {
    expect(sampleMoney(drifted)).toMatchObject({ sampled: 7, withFloatError: 3, scale: 2, wholeDigits: 10 })
    const [d] = classifyDesignDefects([drifted], { quoteValues: true })
    expect(d.problem).toContain(
      '3 of the 7 values Postgres sampled from this column carry floating-point error, ' +
        'such as 27.299999999999997 where 27.30 was meant.',
    )
    expect(d.evidence).toMatchObject({ sampledValues: 7, valuesWithFloatError: 3, scale: 2 })
    expect(d.sql).toBe('ALTER TABLE "orders" ALTER COLUMN "total" TYPE numeric(12,2);')
  })

  it('names no value from the data where values may not be quoted', () => {
    const [d] = classifyDesignDefects([drifted])
    expect(d.problem).toContain('3 of the 7 values Postgres sampled from this column carry floating-point error.')
    expect(d.problem).not.toContain('27.29')
    expect(d.problem).not.toContain('such as')
  })

  it('says the general case when every sampled amount came out whole', () => {
    const [d] = classifyDesignDefects([
      col({ columnName: 'unit_price', dataType: 'double precision', commonValues: ['18.9', '3.1', '25'] }),
    ], { quoteValues: true })
    expect(d.problem).toContain('Values like 0.1 cannot be represented exactly')
    expect(d.evidence).toMatchObject({ sampledValues: 3, valuesWithFloatError: 0 })
  })

  it('keeps the decimal places the amounts use, rather than rounding them to cents', () => {
    // numeric(12,2) would turn a price per token of 0.0045 into 0.00.
    const [d] = classifyDesignDefects([
      col({ columnName: 'price', dataType: 'double precision', commonValues: ['0.0045', '0.0105', '0.01'] }),
    ])
    expect(d.sql).toBe('ALTER TABLE "orders" ALTER COLUMN "price" TYPE numeric(14,4);')
    expect(d.problem).toContain('Some amounts here use 4 decimal places, so the migration keeps 4.')
    // 0.1 + 0.0045 drifted, but 4 places is still what it holds.
    expect(sampleMoney(col({ commonValues: ['0.10450000000000001'] }))).toMatchObject({ withFloatError: 1, scale: 4 })
  })

  it('makes room for amounts past ten billion', () => {
    const [d] = classifyDesignDefects([
      col({ columnName: 'balance', dataType: 'double precision', histogramValues: ['12', '123456789012.5'] }),
    ])
    expect(d.sql).toBe('ALTER TABLE "orders" ALTER COLUMN "balance" TYPE numeric(14,2);')
  })
})

describe('nullable_fk', () => {
  it('flags an optional foreign key the data says is mandatory', () => {
    const d = classifyDesignDefects([
      col({ columnName: 'user_id', hasFk: true, notNull: false, nullFrac: 0, estRows: 12_000 }),
    ])
    expect(d).toHaveLength(1)
    expect(d[0].kind).toBe('nullable_fk')
    expect(d[0].sql).toContain('SET NOT NULL')
  })

  it('stays quiet when the column genuinely is sometimes null', () => {
    expect(
      classifyDesignDefects([
        col({ columnName: 'user_id', hasFk: true, nullFrac: 0.02 }),
      ]),
    ).toEqual([])
  })

  it('stays quiet when the column is already NOT NULL', () => {
    expect(
      classifyDesignDefects([
        col({ columnName: 'user_id', hasFk: true, notNull: true, nullFrac: 0 }),
      ]),
    ).toEqual([])
  })

  it('ignores a bare *_id with no FK, which another probe owns', () => {
    // detectFkColumnsMissingConstraints reports that. Reporting it here too
    // would bill one mistake to the owner twice.
    expect(
      classifyDesignDefects([col({ columnName: 'user_id', hasFk: false, nullFrac: 0 })]),
    ).toEqual([])
  })
})

describe('missing_unique', () => {
  it('flags an email column that is already fully distinct', () => {
    const d = classifyDesignDefects([
      col({ tableName: 'customers', columnName: 'email', nullFrac: 0, nDistinct: -1, estRows: 8_000 }),
    ])
    expect(d).toHaveLength(1)
    expect(d[0].kind).toBe('missing_unique')
    expect(d[0].sql).toBe('CREATE UNIQUE INDEX CONCURRENTLY "uq_customers_email" ON "customers" ("email");')
  })

  it('stays quiet once a unique index exists', () => {
    expect(
      classifyDesignDefects([
        col({ columnName: 'email', nullFrac: 0, nDistinct: -1, hasUnique: true }),
      ]),
    ).toEqual([])
  })

  it('stays quiet when values repeat', () => {
    // -0.4 means 40% distinct, so duplicates already exist and a UNIQUE index
    // would fail. Proposing it would be worse than silence.
    expect(
      classifyDesignDefects([col({ columnName: 'email', nullFrac: 0, nDistinct: -0.4 })]),
    ).toEqual([])
  })

  it('does not invent uniqueness for an unnamed column', () => {
    // Plenty of columns happen to be all-distinct without uniqueness being
    // intended, and a wrong UNIQUE breaks writes.
    expect(
      classifyDesignDefects([col({ columnName: 'description', nullFrac: 0, nDistinct: -1 })]),
    ).toEqual([])
  })
})

describe('unconstrained_enum', () => {
  it('flags a status column holding a handful of repeated values', () => {
    const d = classifyDesignDefects([
      col({ columnName: 'status', dataType: 'text', nDistinct: 4, estRows: 20_000 }),
    ])
    expect(d).toHaveLength(1)
    expect(d[0].kind).toBe('unconstrained_enum')
    expect(d[0].sql).toContain('CHECK')
  })

  it('handles varchar as well as text', () => {
    const d = classifyDesignDefects([
      col({ columnName: 'role', dataType: 'character varying(32)', nDistinct: 3 }),
    ])
    expect(d[0]?.kind).toBe('unconstrained_enum')
  })

  it('stays quiet when a CHECK constraint already exists', () => {
    expect(
      classifyDesignDefects([
        col({ columnName: 'status', dataType: 'text', nDistinct: 4, hasCheck: true }),
      ]),
    ).toEqual([])
  })

  it('stays quiet for an FK, whose values are constrained by the parent table', () => {
    // nullFrac is deliberately non-zero: an FK with nullFrac 0 is a genuine
    // nullable_fk defect, so leaving it at 0 here would test the wrong rule and
    // pass for the wrong reason.
    expect(
      classifyDesignDefects([
        col({ columnName: 'type', dataType: 'text', nDistinct: 4, hasFk: true, nullFrac: 0.1 }),
      ]),
    ).toEqual([])
  })

  it('stays quiet when the value set is too wide to be an enum', () => {
    expect(
      classifyDesignDefects([col({ columnName: 'type', dataType: 'text', nDistinct: 40 })]),
    ).toEqual([])
  })

  it('stays quiet for a single-value column, which is unused rather than an enum', () => {
    expect(
      classifyDesignDefects([col({ columnName: 'status', dataType: 'text', nDistinct: 1 })]),
    ).toEqual([])
  })

  // orders.status in the Hack Hour shop, as pg_stats has it.
  const status = col({
    columnName: 'status',
    dataType: 'text',
    estRows: 240,
    nullFrac: 0,
    nDistinct: 5,
    commonValues: ['delivered', 'shipped', 'paid', 'pending', 'cancelled'],
    commonFreqs: [0.3125, 0.254, 0.229, 0.125, 0.0795],
  })

  it('lists the values in use when the statistics hold every one of them', () => {
    expect(everyValueOf(status)).toEqual(['cancelled', 'delivered', 'paid', 'pending', 'shipped'])
    const [d] = classifyDesignDefects([status], { quoteValues: true })
    expect(d.sql).toBe(
      '-- The values in use today. Add any other value your app writes before you run it.\n' +
        `ALTER TABLE "orders" ADD CONSTRAINT "ck_orders_status" ` +
        `CHECK ("status" IN ('cancelled', 'delivered', 'paid', 'pending', 'shipped'));`,
    )
  })

  it('leaves the list to the owner when the statistics miss a value', () => {
    // ANALYZE estimated six values but listed five: a CHECK of five would refuse
    // the rows holding the sixth.
    expect(everyValueOf({ ...status, nDistinct: 6 })).toBeNull()
    expect(everyValueOf({ ...status, commonFreqs: [0.3, 0.25, 0.2, 0.1, 0.05] })).toBeNull()
    const [d] = classifyDesignDefects([{ ...status, nDistinct: 6 }], { quoteValues: true })
    expect(d.sql).toContain(`('value_a', 'value_b')`)
    expect(d.sql).toContain('-- SELECT "status", count(*) FROM "orders" GROUP BY 1;')
  })

  it('names no value from the data where values may not be quoted', () => {
    const [d] = classifyDesignDefects([status])
    expect(d.sql).toContain(`('value_a', 'value_b')`)
    expect(d.sql).not.toContain('delivered')
  })
})

describe("Backenly's own tables", () => {
  it('are left alone: their shape is Backenly\'s to answer for', () => {
    // users.role and organization_members.role hold a few values on purpose; one
    // address may be invited to several teams.
    expect(
      classifyDesignDefects([
        col({ tableName: 'users', columnName: 'role', nDistinct: 3 }),
        col({ tableName: 'organization_members', columnName: 'role', nDistinct: 3 }),
        col({ tableName: 'organization_invitations', columnName: 'email', nullFrac: 0, nDistinct: -1 }),
      ]),
    ).toEqual([])
  })
})

describe('the statement a finding hands over', () => {
  const findings = classifyDesignDefects(
    [
      col({ tableName: 'orders', columnName: 'total', dataType: 'double precision' }),
      col({ tableName: 'orders', columnName: 'customer_id', hasFk: true, nullFrac: 0 }),
      col({ tableName: 'customers', columnName: 'email', nullFrac: 0, nDistinct: -1 }),
      col({ tableName: 'orders', columnName: 'status', nDistinct: 2, nullFrac: 0, commonValues: ['paid', "it's late"], commonFreqs: [0.5, 0.5] }),
      col({ tableName: 'orders', columnName: 'kind', nDistinct: 3 }),
    ],
    { quoteValues: true },
  )

  it('is one apply_migration accepts, for every kind', () => {
    expect(findings.map((f) => f.kind)).toEqual([
      'money_as_float', 'nullable_fk', 'missing_unique', 'unconstrained_enum', 'unconstrained_enum',
    ])
    for (const f of findings) {
      expect(() => parseMigration(f.sql)).not.toThrow()
      expect(parseMigration(f.sql).length).toBeGreaterThan(0)
    }
  })

  it('reaches the queue as code under the hint, not run into the sentence', () => {
    const d = findings[0]
    const details = { reason: d.problem, location: `${d.kind}:orders.total`, kind: d.kind, tableName: 'orders', columnName: 'total', sql: d.sql }
    const [g] = groupFindings([{ id: 'f1', type: 'schema_design_defect', severity: 'warning', details }])
    expect(g.actionable).toBe(false)
    expect(g.manualSql).toBe(d.sql)
    expect(g.manualHint).toContain(d.problem)
    expect(g.manualHint).toMatch(/ask your coding agent to run this with apply_migration:$/)
    expect(g.manualHint).not.toContain('ALTER TABLE')
  })

  it("is never another finding's details.sql, which is not always a fix", () => {
    // behavioural_regression carries the slow statement itself.
    expect(suggestedStatementOf('behavioural_regression', { sql: 'SELECT * FROM orders' })).toBeNull()
    expect(suggestedStatementOf('schema_design_defect', { sql: '  ' })).toBeNull()
  })
})

describe('finding identity', () => {
  it('keys on the defect kind so one column can carry two independently', () => {
    // A table-scoped or column-scoped key would let fixing the first defect
    // withdraw the finding for the second.
    const d = classifyDesignDefects([
      col({ tableName: 'orders', columnName: 'price', dataType: 'double precision' }),
      col({ tableName: 'orders', columnName: 'user_id', hasFk: true, nullFrac: 0 }),
    ])
    expect(d.map(x => `${x.kind}:${x.tableName}.${x.columnName}`)).toEqual([
      'money_as_float:orders.price',
      'nullable_fk:orders.user_id',
    ])
  })
})
