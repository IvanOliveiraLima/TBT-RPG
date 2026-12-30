/**
 * Tests for supabase/functions/ai-gateway/labels.ts
 *
 * Verifies that autoNumberLabel mirrors the behaviour of the same function
 * in CampaignMapViewer.tsx exactly.
 */
import { describe, it, expect } from 'vitest'
import { autoNumberLabel } from '../supabase/functions/ai-gateway/labels'

type Token = { id: string; label: string }

describe('autoNumberLabel', () => {
  // ── Empty base ───────────────────────────────────────────────────────────────
  it('returns base unchanged when base is empty', () => {
    expect(autoNumberLabel('', [])).toEqual({ renamedId: null, renamedLabel: null, newLabel: '' })
  })

  it('returns base unchanged when base is whitespace-only', () => {
    expect(autoNumberLabel('   ', [])).toEqual({ renamedId: null, renamedLabel: null, newLabel: '   ' })
  })

  // ── First placement (no family on map) ───────────────────────────────────────
  it('first placement: no existing tokens → no rename, label is base', () => {
    expect(autoNumberLabel('Goblin', [])).toEqual({
      renamedId: null, renamedLabel: null, newLabel: 'Goblin',
    })
  })

  it('first placement: other-family tokens on map → no rename, label is base', () => {
    const existing: Token[] = [{ id: 'a', label: 'Dragon' }, { id: 'b', label: 'Zombie 1' }]
    expect(autoNumberLabel('Goblin', existing)).toEqual({
      renamedId: null, renamedLabel: null, newLabel: 'Goblin',
    })
  })

  // ── Second placement (pure collision) ────────────────────────────────────────
  it('second placement: existing pure "Goblin" → rename to "Goblin 1", new is "Goblin 2"', () => {
    const existing: Token[] = [{ id: 'tok-1', label: 'Goblin' }]
    expect(autoNumberLabel('Goblin', existing)).toEqual({
      renamedId: 'tok-1', renamedLabel: 'Goblin 1', newLabel: 'Goblin 2',
    })
  })

  it('pure collision with existing "Goblin 1" too → next skips 1, gives "Goblin 2"', () => {
    // family: "Goblin" (pure) + "Goblin 1" (numbered)
    // usedNums = {1 (reserved) + 1 (from family)} → {1}; next = 2
    const existing: Token[] = [
      { id: 'tok-p', label: 'Goblin' },
      { id: 'tok-1', label: 'Goblin 1' },
    ]
    expect(autoNumberLabel('Goblin', existing)).toEqual({
      renamedId: 'tok-p', renamedLabel: 'Goblin 1', newLabel: 'Goblin 2',
    })
  })

  it('pure collision with "Goblin 1" and "Goblin 2" → new is "Goblin 3"', () => {
    const existing: Token[] = [
      { id: 'tok-p', label: 'Goblin' },
      { id: 'tok-1', label: 'Goblin 1' },
      { id: 'tok-2', label: 'Goblin 2' },
    ]
    expect(autoNumberLabel('Goblin', existing)).toEqual({
      renamedId: 'tok-p', renamedLabel: 'Goblin 1', newLabel: 'Goblin 3',
    })
  })

  it('pure collision with gap: "Goblin" + "Goblin 3" → new is "Goblin 2" (fills gap)', () => {
    // usedNums = {1 (reserved), 3}; next = 2 (not in usedNums)
    const existing: Token[] = [
      { id: 'tok-p', label: 'Goblin' },
      { id: 'tok-3', label: 'Goblin 3' },
    ]
    expect(autoNumberLabel('Goblin', existing)).toEqual({
      renamedId: 'tok-p', renamedLabel: 'Goblin 1', newLabel: 'Goblin 2',
    })
  })

  // ── Third+ placement (all numbered, no pure) ─────────────────────────────────
  it('third placement: "Goblin 1" + "Goblin 2" → no rename, new is "Goblin 3"', () => {
    const existing: Token[] = [
      { id: 'tok-1', label: 'Goblin 1' },
      { id: 'tok-2', label: 'Goblin 2' },
    ]
    expect(autoNumberLabel('Goblin', existing)).toEqual({
      renamedId: null, renamedLabel: null, newLabel: 'Goblin 3',
    })
  })

  it('no pure, only "Goblin 3" → no rename, new is "Goblin 4" (maxNum+1, not 1)', () => {
    const existing: Token[] = [{ id: 'tok-3', label: 'Goblin 3' }]
    expect(autoNumberLabel('Goblin', existing)).toEqual({
      renamedId: null, renamedLabel: null, newLabel: 'Goblin 4',
    })
  })

  // ── Case-insensitive family matching ─────────────────────────────────────────
  it('family match is case-insensitive', () => {
    const existing: Token[] = [{ id: 'tok-1', label: 'goblin' }]
    expect(autoNumberLabel('Goblin', existing)).toEqual({
      renamedId: 'tok-1', renamedLabel: 'Goblin 1', newLabel: 'Goblin 2',
    })
  })

  // ── Special regex characters in label ────────────────────────────────────────
  it('handles regex-special characters in base (e.g. "Bat (Small)")', () => {
    const existing: Token[] = [{ id: 'tok-1', label: 'Bat (Small)' }]
    expect(autoNumberLabel('Bat (Small)', existing)).toEqual({
      renamedId: 'tok-1', renamedLabel: 'Bat (Small) 1', newLabel: 'Bat (Small) 2',
    })
  })

  // ── Trim normalisation ────────────────────────────────────────────────────────
  it('trims the base before comparing', () => {
    const existing: Token[] = [{ id: 'tok-1', label: 'Goblin' }]
    expect(autoNumberLabel('  Goblin  ', existing)).toEqual({
      renamedId: 'tok-1', renamedLabel: 'Goblin 1', newLabel: 'Goblin 2',
    })
  })
})
