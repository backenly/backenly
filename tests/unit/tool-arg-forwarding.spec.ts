/**
 * A DECLARED tool argument must survive every hop to the executor.
 *
 * ── The bug class this exists to kill ────────────────────────────────────────
 *
 * Three of the worst defects reported from a live MCP session were the same bug
 * wearing different clothes: a field was declared in the tool schema, accepted
 * from the agent, and then silently dropped between layers. Both sides
 * type-checked. Nothing failed. The tool reported success.
 *
 *   #4  `create_index` declared `unique`. The dispatch mapper did not forward it,
 *       so `CREATE UNIQUE INDEX ON profiles (user_id)` produced a NON-unique
 *       index and nothing stopped duplicate profiles per user.
 *   #5  The same mapper forwarded `columns`, but the executor read `columns[0]`.
 *       Two columns became one, so a composite unique index over
 *       `(user_a, user_b)` became a plain index on `user_a`.
 *   #2  The migration parser and the brain mapper both send a CHECK predicate as
 *       `expression`. `executeAddConstraint` read `constraintDefinition`, which
 *       was therefore always undefined, and fell through to a hardcoded
 *       `CHECK ("col" IS NOT NULL)`. The author's value domain was replaced by a
 *       different constraint entirely — and reported as applied.
 *
 * A schema-shape test cannot catch these; the shapes were right. What was wrong
 * was the WIRING. So this drives each mapper with a unique sentinel per declared
 * property and asserts every sentinel comes out the other side.
 *
 * The same bug runs the other way too. `create_trigger`'s mapper forwarded
 * `webhookUrl`, which its schema did not declare (#235). A model sends only what
 * it is offered, so the field was always undefined and every webhook trigger was
 * stored with no destination and reported as created. Starting from the declared
 * properties cannot see a field that is not among them, so each mapper also runs
 * with its arguments behind a proxy, and every property it reads must be declared.
 */

import { BRAIN_TOOLS, TOOL_TO_ACTION } from '@/lib/ai/brain/tools'

/** Declared property names for a tool, from its own JSON Schema. */
function declaredProps(toolName: string): string[] {
  const tool = BRAIN_TOOLS.find((t) => t.function?.name === toolName)
  if (!tool) throw new Error(`No such brain tool: ${toolName}`)
  const params = (tool.function?.parameters ?? {}) as { properties?: Record<string, unknown> }
  return Object.keys(params.properties ?? {})
}

/** A distinguishable value for each declared property, typed to match its schema. */
function sentinelArgs(toolName: string): Record<string, unknown> {
  const tool = BRAIN_TOOLS.find((t) => t.function?.name === toolName)!
  const params = (tool.function?.parameters ?? {}) as {
    properties?: Record<string, { type?: string; enum?: unknown[]; items?: { type?: string } }>
  }
  const out: Record<string, unknown> = {}
  for (const [key, spec] of Object.entries(params.properties ?? {})) {
    if (spec?.enum?.length) { out[key] = spec.enum[0]; continue }
    switch (spec?.type) {
      case 'boolean': out[key] = true; break
      case 'number':
      case 'integer': out[key] = 4242; break
      case 'array': out[key] = [`__${key}_a__`, `__${key}_b__`]; break
      // A distinctive STRING leaf, not `true`. Comparing object sentinels by
      // reference would report every object-typed field as dropped even when the
      // mapper forwards it, and `true` is too common to distinguish.
      case 'object': out[key] = { probe: `__${key}_leaf__` }; break
      default: out[key] = `__${key}__`
    }
  }
  return out
}

/** Every primitive value reachable in a params object, flattened. */
function flatten(value: unknown, acc: unknown[] = []): unknown[] {
  if (Array.isArray(value)) { for (const v of value) flatten(v, acc); return acc }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) flatten(v, acc)
    return acc
  }
  acc.push(value)
  return acc
}

/**
 * Tools whose mapper deliberately TRANSFORMS a declared field rather than passing
 * it through, so the sentinel legitimately does not appear verbatim.
 *
 * Each entry must name the reason. This list is the only escape from the
 * invariant, so an unexplained addition to it is the bug re-entering.
 */
const TRANSFORMS: Record<string, Record<string, string>> = {
  enable_teams: {
    // Read before the executor: with a branchId the call is built on that
    // preview branch (lib/branches/teams-branch.ts) and never reaches ENABLE_TEAMS.
    branchId: 'handled by dispatchTool before the executor',
  },
  add_rls: {
    // Brain-side policy names are MAPPED onto executor template names
    // (owner_read_write → own_rows, participants → party_rows). The value is
    // meant to change; that translation is the point of the field.
    policy: 'translated to the executor template vocabulary',
  },
  create_trigger: {
    on: 'folded into a generated trigger name and the AppTrigger event field',
    kind: 'selects the actionType and the field mappings',
    tableName: 'becomes sourceTable and part of the generated name',
  },
  set_rls: {
    // Not an executor parameter: dispatchTool reads it before the mapper runs,
    // and a call that carries one is staged on that preview branch
    // (lib/branches/staged-steps.ts), never mapped to this executor action.
    branchId: 'read by dispatchTool, which stages the call on that preview branch instead',
  },
  generate_function: {
    trigger: 'selects the function shape (http vs event-driven)',
    // The two branches take disjoint fields, and that is correct: `method` is
    // meaningless for an event-driven function and `table` is meaningless for an
    // HTTP one. Verified against the mapper — the event branch does forward
    // `table` as `triggerTable`, and the http branch does forward `method`.
    table: 'only forwarded on the event branch, as triggerTable',
    method: 'only forwarded on the http branch',
  },
}

describe('declared tool arguments reach the executor', () => {
  const mapped = Object.keys(TOOL_TO_ACTION).filter((name) =>
    BRAIN_TOOLS.some((t) => t.function?.name === name),
  )

  it('covers a meaningful share of the mutation surface', () => {
    // Guards the test itself: if the mapper table is renamed or the export
    // breaks, this fails loudly instead of the suite passing over zero tools.
    expect(mapped.length).toBeGreaterThan(15)
  })

  for (const toolName of mapped) {
    it(`${toolName} forwards every declared property`, () => {
      const args = sentinelArgs(toolName)
      const action = TOOL_TO_ACTION[toolName](args)
      const present = new Set(flatten(action.params).map((v) => String(v)))

      const dropped: string[] = []
      for (const key of declaredProps(toolName)) {
        if (TRANSFORMS[toolName]?.[key]) continue
        // Compare LEAF values, so an object or array sentinel is checked by what
        // it contains rather than by identity.
        const leaves = flatten(args[key])
        const arrived = leaves.every((v) => present.has(String(v)))
        if (!arrived) dropped.push(key)
      }

      expect({ tool: toolName, dropped }).toEqual({ tool: toolName, dropped: [] })
    })
  }
})

/**
 * Tools whose mapper deliberately reads a property its schema does not declare.
 *
 * The same rule as TRANSFORMS: each entry names its reason, and an unexplained
 * addition is the bug re-entering.
 */
const UNDECLARED_READS: Record<string, Record<string, string>> = {
  // Backenly's pins on a call it parked or staged for a person on a protected
  // production (lib/branches/live-change-request.ts): never offered to a
  // caller, and refused over MCP as arguments these tools do not take.
  add_rls: {
    approvedPolicyPlan: 'the plan a named template resolved to on the card a person approved; the installer refuses another',
  },
  generate_api: {
    approvedEndpoints: 'the endpoints, by name and code sha256, on the card a person approved; the executor refuses others',
  },
  create_table: {
    approvedEndpoints: 'the endpoints a merge a person approved listed for this table, set when the merge replays it; the executor registers those or none',
  },
  add_column: {
    // The executor's own flat shape. Callers that know the executor still send
    // it through this door (tests/integration/db-doors-agree.spec.ts does), and
    // it is read only when the declared `column` object does not carry the
    // value, so a caller following the schema never needs it.
    columnName: 'fallback behind column.name for the flat { columnName, columnType } shape',
    columnType: 'fallback behind column.type for the same shape',
  },
}

/**
 * Every argument a mapper reads, over each shape that sends it down a different
 * branch: every declared property set, each other enum value in turn (kind or
 * trigger picks the branch), and no arguments at all, so a fallback behind a
 * declared field runs too.
 */
function argumentsRead(toolName: string): string[] {
  const tool = BRAIN_TOOLS.find((t) => t.function?.name === toolName)!
  const props = ((tool.function?.parameters ?? {}) as { properties?: Record<string, { enum?: unknown[] }> }).properties ?? {}
  const full = sentinelArgs(toolName)
  const shapes: Record<string, unknown>[] = [full, {}]
  for (const [key, spec] of Object.entries(props)) {
    for (const value of spec?.enum?.slice(1) ?? []) shapes.push({ ...full, [key]: value })
  }

  const read = new Set<string>()
  // An inherited method (toString, hasOwnProperty) is not an argument.
  const note = (key: string | symbol) => {
    if (typeof key === 'string' && !(key in Object.prototype)) read.add(key)
  }
  for (const shape of shapes) {
    TOOL_TO_ACTION[toolName](new Proxy(shape, {
      get(target, key, receiver) {
        note(key)
        return Reflect.get(target, key, receiver)
      },
      has(target, key) {
        note(key)
        return Reflect.has(target, key)
      },
    }))
  }
  return [...read]
}

describe('a mapper reads only the arguments its schema declares (#235)', () => {
  const mapped = Object.keys(TOOL_TO_ACTION).filter((name) =>
    BRAIN_TOOLS.some((t) => t.function?.name === name),
  )

  for (const toolName of mapped) {
    it(`${toolName} reads no undeclared property`, () => {
      const declared = new Set(declaredProps(toolName))
      const undeclared = argumentsRead(toolName).filter(
        (key) => !declared.has(key) && !UNDECLARED_READS[toolName]?.[key],
      )
      expect({ tool: toolName, undeclared }).toEqual({ tool: toolName, undeclared: [] })
    })
  }
})

describe('the specific fields whose loss was reported', () => {
  it('#4 create_index forwards unique', () => {
    const params = TOOL_TO_ACTION.create_index({
      tableName: 'profiles', columns: ['user_id'], unique: true,
    }).params as Record<string, unknown>
    expect(params.unique).toBe(true)
  })

  it('#5 create_index forwards EVERY column, not just the first', () => {
    const params = TOOL_TO_ACTION.create_index({
      tableName: 'conversations', columns: ['user_a', 'user_b'], unique: true,
    }).params as Record<string, unknown>
    expect(params.columns).toEqual(['user_a', 'user_b'])
  })

  it('#2 add_constraint forwards the CHECK predicate as `expression`', () => {
    const params = TOOL_TO_ACTION.add_constraint({
      tableName: 'connections',
      columnName: 'status',
      constraintType: 'check',
      expression: "status IN ('pending','accepted','declined')",
    }).params as Record<string, unknown>
    // The executor reads `expression`. When this was dropped, the value domain
    // was replaced by `CHECK (status IS NOT NULL)` and reported as applied.
    expect(params.expression).toBe("status IN ('pending','accepted','declined')")
  })

  it('#2 add_constraint forwards an explicit constraintName', () => {
    // Without this the name defaults to one derived from the column alone, which
    // collides with every other constraint on that column — and the collision was
    // then swallowed as "✅ Constraint already exists".
    const params = TOOL_TO_ACTION.add_constraint({
      tableName: 'connections',
      constraintType: 'check',
      expression: 'requester_id <> addressee_id',
      columns: ['requester_id', 'addressee_id'],
      constraintName: 'connections_no_self',
    }).params as Record<string, unknown>
    expect(params.constraintName).toBe('connections_no_self')
    expect(params.columns).toEqual(['requester_id', 'addressee_id'])
  })

  it('#3 add_rls carries a custom predicate through instead of discarding it', () => {
    const params = TOOL_TO_ACTION.add_rls({
      tableName: 'profiles',
      policy: 'custom',
      using: "is_public OR user_id::text = backenly_jwt_claim('sub')",
    }).params as Record<string, unknown>
    expect(params.template).toBe('custom')
    expect(params.using).toBe("is_public OR user_id::text = backenly_jwt_claim('sub')")
  })

  it('#3 add_rls does NOT silently rewrite an unrecognised policy to auto', () => {
    // Collapsing an unknown name to `auto` is what made three requests to replace
    // a policy report success while changing nothing. The name is passed through
    // so the executor refuses it and lists the real templates.
    const params = TOOL_TO_ACTION.add_rls({
      tableName: 'messages', policy: 'participant_of_conversation',
    }).params as Record<string, unknown>
    expect(params.template).toBe('participant_of_conversation')
  })

  it('#3 add_rls still resolves an OMITTED policy to auto', () => {
    // Omission genuinely means "you decide" and must keep working — the fix
    // distinguishes "unspecified" from "unrecognised", it does not remove `auto`.
    const params = TOOL_TO_ACTION.add_rls({ tableName: 'posts' }).params as Record<string, unknown>
    expect(params.template).toBe('auto')
  })

  it('#12 add_rls forwards partyColumns for a two-party table', () => {
    const params = TOOL_TO_ACTION.add_rls({
      tableName: 'connections',
      policy: 'participants',
      partyColumns: ['requester_id', 'addressee_id'],
    }).params as Record<string, unknown>
    expect(params.template).toBe('party_rows')
    expect(params.partyColumns).toEqual(['requester_id', 'addressee_id'])
  })

  // ── P0-1/P0-2: per-command rules are the whole request, not a decoration ────
  //
  // If `commands` were dropped here the executor would see only `using` — which
  // is exactly the shape that broadcast one predicate onto all four commands and
  // produced a DELETE policy any authenticated caller satisfied. This is the same
  // bug class as #4/#5/#2 above: declared, accepted, silently discarded.
  it('P0-1 add_rls forwards a full per-command rule set intact', () => {
    const commands = {
      select: "(is_public AND NOT is_flagged) OR user_id::text = backenly_jwt_claim('sub')",
      insert: "user_id::text = backenly_jwt_claim('sub')",
      update: "user_id::text = backenly_jwt_claim('sub')",
      delete: "user_id::text = backenly_jwt_claim('sub')",
    }
    const params = TOOL_TO_ACTION.add_rls({
      tableName: 'profiles',
      policy: 'custom',
      commands,
    }).params as Record<string, unknown>
    expect(params.template).toBe('custom')
    expect(params.commands).toEqual(commands)
  })

  // A SCOPED edit is defined by which commands are ABSENT. Forwarding a
  // helpfully-completed four-command set would silently rewrite the two the
  // caller said to leave alone — the P0-2 failure exactly.
  it('P0-2 add_rls forwards a PARTIAL command set without completing it', () => {
    const params = TOOL_TO_ACTION.add_rls({
      tableName: 'profiles',
      policy: 'custom',
      commands: { update: 'owner', delete: 'owner' },
    }).params as Record<string, unknown>
    expect(Object.keys(params.commands as object).sort()).toEqual(['delete', 'update'])
  })

  it('P0-1 add_rls omits `commands` entirely when it was not given', () => {
    const params = TOOL_TO_ACTION.add_rls({
      tableName: 'profiles',
      policy: 'custom',
      using: 'owner',
    }).params as Record<string, unknown>
    expect('commands' in params).toBe(false)
  })

  // A non-object `commands` must not reach the resolver as one.
  it('P0-1 add_rls ignores a malformed commands value rather than forwarding it', () => {
    for (const bad of [['select'], 'select', 42, null]) {
      const params = TOOL_TO_ACTION.add_rls({
        tableName: 'profiles',
        policy: 'custom',
        using: 'owner',
        commands: bad,
      }).params as Record<string, unknown>
      expect('commands' in params).toBe(false)
    }
  })
})

describe('sync_column: the derived-column primitive forwards its whole shape', () => {
  // P2-15. Every field is load-bearing: drop `via` and the trigger links nothing,
  // drop `sourceColumn` and a "latest" aggregate has no column to aggregate.
  it('carries every field through to SYNC_COLUMN', () => {
    const action = TOOL_TO_ACTION.sync_column({
      sourceTable: 'messages',
      targetTable: 'conversations',
      targetColumn: 'last_message_at',
      via: 'conversation_id',
      compute: 'latest',
      sourceColumn: 'created_at',
    })
    expect(action.action).toBe('SYNC_COLUMN')
    expect(action.params).toEqual({
      sourceTable: 'messages',
      targetTable: 'conversations',
      targetColumn: 'last_message_at',
      via: 'conversation_id',
      compute: 'latest',
      sourceColumn: 'created_at',
    })
  })

  it('omits sourceColumn for a count, which aggregates rows rather than a value', () => {
    const params = TOOL_TO_ACTION.sync_column({
      sourceTable: 'comments',
      targetTable: 'posts',
      targetColumn: 'comment_count',
      via: 'post_id',
      compute: 'count',
    }).params as Record<string, unknown>
    expect('sourceColumn' in params).toBe(false)
    expect(params.compute).toBe('count')
  })
})

// ── v0.3.1 session: the fields whose loss was reported this round ────────────

describe('composite UNIQUE survives the whole path (#4)', () => {
  it('add_constraint forwards EVERY column of a composite unique, not just the first', () => {
    const a = TOOL_TO_ACTION['add_constraint']({
      tableName: 'conversations',
      constraintType: 'unique',
      columns: ['user_a', 'user_b'],
    })
    expect(a.params.columns).toEqual(['user_a', 'user_b'])
    // columnName is legitimately absent: the uniqueness is over the PAIR. The
    // executor guard used to refuse exactly this shape as "applies to one
    // column", which is how UNIQUE(user_a, user_b) went missing with no error.
    expect(a.params.constraintType).toBe('unique')
  })

  it('declares `columns` as the composite door in its own schema', () => {
    const tool = BRAIN_TOOLS.find((t) => t.function?.name === 'add_constraint')!
    const desc = tool.function.description as string
    // An agent only knows to send `columns` if the description says so.
    expect(desc).toMatch(/composite UNIQUE/i)
    expect(desc).toContain('columns')
  })
})

describe('set_rls forwards per-command SQL verbatim (P0-1/P0-2/P0-3)', () => {
  const P = "sender_id::text = backenly_jwt_claim('sub')"
  const EXISTS =
    "EXISTS (SELECT 1 FROM conversations p WHERE p.id = messages.conversation_id AND (p.user_a::text = backenly_jwt_claim('sub') OR p.user_b::text = backenly_jwt_claim('sub')))"

  it('carries a cross-table EXISTS predicate through untouched', () => {
    const a = TOOL_TO_ACTION['set_rls']({ tableName: 'messages', select: { using: EXISTS } })
    expect(a.params.commands.select.using).toBe(EXISTS)
  })

  it('keeps a narrowing AND conjunct instead of dropping it', () => {
    const narrowed = `${EXISTS} AND ${P}`
    const a = TOOL_TO_ACTION['set_rls']({ tableName: 'messages', insert: { check: narrowed } })
    expect(a.params.commands.insert.check).toBe(narrowed)
    expect(a.params.commands.insert.check).toContain(' AND ')
  })

  it('sends ONLY the named commands, so an unnamed one cannot be rewritten', () => {
    const a = TOOL_TO_ACTION['set_rls']({
      tableName: 'messages',
      update: { using: P },
      delete: { using: P },
    })
    expect(Object.keys(a.params.commands).sort()).toEqual(['delete', 'update'])
    expect('select' in a.params.commands).toBe(false)
  })

  it('always requests the custom engine path, never a template', () => {
    const a = TOOL_TO_ACTION['set_rls']({ tableName: 't', select: { using: P } })
    expect(a.params.template).toBe('custom')
  })
})
