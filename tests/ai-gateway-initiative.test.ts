/**
 * Tests for supabase/functions/ai-gateway/initiative.ts
 *
 * This file mirrors tests/initiative.test.ts (domain) but targets the
 * copy inside the Edge Function. The goal is to catch divergence between
 * src/domain/initiative.ts and supabase/functions/ai-gateway/initiative.ts.
 *
 * Covers:
 *  - sortCombatants: descending by initiative, stable on ties, non-mutating
 *  - startCombat: sets active, round=1, first combatant active, empty list
 *  - endCombat: clears active/activeCombatantId, resets round to 1
 *  - nextTurn: advances; wraps to first + round+1 at end; starts from first if no active; empty list
 *  - prevTurn: goes back; wraps to last + round-1 (min 1) at start; empty list
 *  - addCombatant: appends, does not change activeCombatantId
 *  - removeCombatant: removes and re-anchors active by id; null when last removed
 *  - setCombatantHp: sets hp on matching combatant only; non-mutating
 */

import { describe, it, expect } from 'vitest'

import {
  emptyTracker,
  sortCombatants,
  startCombat,
  endCombat,
  nextTurn,
  prevTurn,
  addCombatant,
  removeCombatant,
  setCombatantHp,
} from '../supabase/functions/ai-gateway/initiative'
import type { Combatant, InitiativeTracker } from '../supabase/functions/ai-gateway/initiative'

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeCombatant(overrides: Partial<Combatant> = {}): Combatant {
  return { id: 'c1', name: 'Fighter', initiative: 10, ...overrides }
}

function makeTracker(overrides: Partial<InitiativeTracker> = {}): InitiativeTracker {
  return { ...emptyTracker(), ...overrides }
}

// ── sortCombatants ────────────────────────────────────────────────────────────

describe('sortCombatants (ai-gateway)', () => {
  it('sorts descending by initiative', () => {
    const list = [
      makeCombatant({ id: 'a', initiative: 5 }),
      makeCombatant({ id: 'b', initiative: 20 }),
      makeCombatant({ id: 'c', initiative: 12 }),
    ]
    const sorted = sortCombatants(list)
    expect(sorted.map(c => c.id)).toEqual(['b', 'c', 'a'])
  })

  it('is stable: equal initiatives preserve insertion order', () => {
    const list = [
      makeCombatant({ id: 'first', initiative: 10 }),
      makeCombatant({ id: 'second', initiative: 10 }),
      makeCombatant({ id: 'third', initiative: 10 }),
    ]
    const sorted = sortCombatants(list)
    expect(sorted.map(c => c.id)).toEqual(['first', 'second', 'third'])
  })

  it('does not mutate the original list', () => {
    const list = [makeCombatant({ id: 'x', initiative: 1 }), makeCombatant({ id: 'y', initiative: 99 })]
    sortCombatants(list)
    expect(list[0]!.id).toBe('x')
  })
})

// ── startCombat ───────────────────────────────────────────────────────────────

describe('startCombat (ai-gateway)', () => {
  it('sets active=true and round=1', () => {
    const t = makeTracker({
      combatants: [makeCombatant({ id: 'a', initiative: 5 }), makeCombatant({ id: 'b', initiative: 15 })],
    })
    const result = startCombat(t)
    expect(result.active).toBe(true)
    expect(result.round).toBe(1)
  })

  it('sets activeCombatantId to the highest-initiative combatant', () => {
    const t = makeTracker({
      combatants: [makeCombatant({ id: 'low', initiative: 3 }), makeCombatant({ id: 'high', initiative: 18 })],
    })
    const result = startCombat(t)
    expect(result.activeCombatantId).toBe('high')
  })

  it('sets activeCombatantId to null when no combatants', () => {
    const result = startCombat(emptyTracker())
    expect(result.activeCombatantId).toBeNull()
  })
})

// ── endCombat ─────────────────────────────────────────────────────────────────

describe('endCombat (ai-gateway)', () => {
  it('clears active, activeCombatantId and resets round to 1', () => {
    const t = makeTracker({ active: true, activeCombatantId: 'c1', round: 5, combatants: [makeCombatant()] })
    const result = endCombat(t)
    expect(result.active).toBe(false)
    expect(result.activeCombatantId).toBeNull()
    expect(result.round).toBe(1)
  })
})

// ── nextTurn ──────────────────────────────────────────────────────────────────

describe('nextTurn (ai-gateway)', () => {
  const combatants = [
    makeCombatant({ id: 'a', initiative: 20 }),
    makeCombatant({ id: 'b', initiative: 10 }),
    makeCombatant({ id: 'c', initiative: 5 }),
  ]

  it('advances to the next combatant in sorted order', () => {
    const t = makeTracker({ combatants, activeCombatantId: 'a', round: 1 })
    const result = nextTurn(t)
    expect(result.activeCombatantId).toBe('b')
    expect(result.round).toBe(1)
  })

  it('wraps to first combatant and increments round at the end of the list', () => {
    const t = makeTracker({ combatants, activeCombatantId: 'c', round: 2 })
    const result = nextTurn(t)
    expect(result.activeCombatantId).toBe('a')
    expect(result.round).toBe(3)
  })

  it('starts at first (and increments round) when no activeCombatantId is set', () => {
    const t = makeTracker({ combatants, activeCombatantId: null, round: 1 })
    const result = nextTurn(t)
    expect(result.activeCombatantId).toBe('a')
    expect(result.round).toBe(2)
  })

  it('returns unchanged when combatants is empty', () => {
    const t = emptyTracker()
    expect(nextTurn(t)).toEqual(t)
  })
})

// ── prevTurn ──────────────────────────────────────────────────────────────────

describe('prevTurn (ai-gateway)', () => {
  const combatants = [
    makeCombatant({ id: 'a', initiative: 20 }),
    makeCombatant({ id: 'b', initiative: 10 }),
    makeCombatant({ id: 'c', initiative: 5 }),
  ]

  it('goes back to the previous combatant in sorted order', () => {
    const t = makeTracker({ combatants, activeCombatantId: 'b', round: 2 })
    const result = prevTurn(t)
    expect(result.activeCombatantId).toBe('a')
    expect(result.round).toBe(2)
  })

  it('wraps to last and decrements round when at the first combatant', () => {
    const t = makeTracker({ combatants, activeCombatantId: 'a', round: 3 })
    const result = prevTurn(t)
    expect(result.activeCombatantId).toBe('c')
    expect(result.round).toBe(2)
  })

  it('does not decrement round below 1', () => {
    const t = makeTracker({ combatants, activeCombatantId: 'a', round: 1 })
    const result = prevTurn(t)
    expect(result.round).toBe(1)
  })

  it('returns unchanged when combatants is empty', () => {
    const t = emptyTracker()
    expect(prevTurn(t)).toEqual(t)
  })
})

// ── addCombatant ──────────────────────────────────────────────────────────────

describe('addCombatant (ai-gateway)', () => {
  it('appends the combatant to the list', () => {
    const t = makeTracker({ combatants: [makeCombatant({ id: 'a' })] })
    const result = addCombatant(t, makeCombatant({ id: 'b' }))
    expect(result.combatants.map(c => c.id)).toEqual(['a', 'b'])
  })

  it('does not change activeCombatantId', () => {
    const t = makeTracker({ combatants: [makeCombatant({ id: 'a' })], activeCombatantId: 'a' })
    const result = addCombatant(t, makeCombatant({ id: 'b' }))
    expect(result.activeCombatantId).toBe('a')
  })
})

// ── removeCombatant ───────────────────────────────────────────────────────────

describe('removeCombatant (ai-gateway)', () => {
  it('removes a non-active combatant without changing active', () => {
    const combatants = [
      makeCombatant({ id: 'a', initiative: 20 }),
      makeCombatant({ id: 'b', initiative: 10 }),
    ]
    const t = makeTracker({ combatants, activeCombatantId: 'a' })
    const result = removeCombatant(t, 'b')
    expect(result.combatants.map(c => c.id)).toEqual(['a'])
    expect(result.activeCombatantId).toBe('a')
  })

  it('anchors to next combatant in sorted order when removing the active one (middle)', () => {
    const combatants = [
      makeCombatant({ id: 'a', initiative: 20 }),
      makeCombatant({ id: 'b', initiative: 10 }),
      makeCombatant({ id: 'c', initiative: 5 }),
    ]
    const t = makeTracker({ combatants, activeCombatantId: 'b' })
    const result = removeCombatant(t, 'b')
    expect(result.activeCombatantId).toBe('c')
  })

  it('anchors to first when removing the last active combatant', () => {
    const combatants = [
      makeCombatant({ id: 'a', initiative: 20 }),
      makeCombatant({ id: 'b', initiative: 10 }),
      makeCombatant({ id: 'c', initiative: 5 }),
    ]
    const t = makeTracker({ combatants, activeCombatantId: 'c' })
    const result = removeCombatant(t, 'c')
    // 'c' was last → wraps to first of remaining sorted (a)
    expect(result.activeCombatantId).toBe('a')
  })

  it('sets activeCombatantId to null when last combatant is removed', () => {
    const t = makeTracker({ combatants: [makeCombatant({ id: 'only' })], activeCombatantId: 'only' })
    const result = removeCombatant(t, 'only')
    expect(result.combatants).toHaveLength(0)
    expect(result.activeCombatantId).toBeNull()
  })
})

// ── setCombatantHp ────────────────────────────────────────────────────────────

describe('setCombatantHp (ai-gateway)', () => {
  it('sets hp on the matching combatant', () => {
    const t = makeTracker({ combatants: [makeCombatant({ id: 'a' })] })
    const result = setCombatantHp(t, 'a', { current: 12, max: 20 })
    expect(result.combatants[0]!.hp).toEqual({ current: 12, max: 20 })
  })

  it('does not affect other combatants', () => {
    const t = makeTracker({
      combatants: [
        makeCombatant({ id: 'a' }),
        makeCombatant({ id: 'b' }),
      ],
    })
    const result = setCombatantHp(t, 'a', { current: 5, max: 10 })
    expect(result.combatants[1]!.hp).toBeUndefined()
  })

  it('does not mutate the original tracker', () => {
    const t = makeTracker({ combatants: [makeCombatant({ id: 'a' })] })
    setCombatantHp(t, 'a', { current: 3, max: 10 })
    expect(t.combatants[0]!.hp).toBeUndefined()
  })
})
