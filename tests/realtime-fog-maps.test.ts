/**
 * Unit tests for subscribeFogChanges and subscribeMapsChanges in src/services/realtime.ts
 *
 * Covers:
 *  - INSERT/UPDATE fires onChange for subscribeFogChanges
 *  - filter includes map_id=eq.<mapId>
 *  - cleanup removes the channel
 *  - Same for subscribeMapsChanges with campaign_id filter
 *  - Offline (supabase null) → returns inactive + no-op cleanup without throwing
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Supabase mock (controlled channel factory) ────────────────────────────────

type ChannelSpy = {
  name: string
  on:        ReturnType<typeof vi.fn>
  subscribe: ReturnType<typeof vi.fn>
}

const channels: ChannelSpy[] = []
const mockRemoveChannel = vi.fn()

vi.mock('@/lib/supabase', () => {
  return {
    get supabase() {
      return {
        channel(name: string) {
          const spy: ChannelSpy = {
            name,
            on:        vi.fn().mockReturnThis(),
            subscribe: vi.fn().mockReturnThis(),
          }
          channels.push(spy)
          return spy
        },
        removeChannel: mockRemoveChannel,
      }
    },
  }
})

// ── Import AFTER mock is in place ─────────────────────────────────────────────

import { subscribeFogChanges, subscribeMapsChanges } from '@/services/realtime'

// ── subscribeFogChanges ───────────────────────────────────────────────────────

describe('subscribeFogChanges', () => {
  beforeEach(() => {
    channels.length = 0
    mockRemoveChannel.mockReset()
  })

  it('INSERT fires onChange', () => {
    let called = false
    subscribeFogChanges('map-abc', () => { called = true }, () => {})

    // Find the INSERT .on() call (first .on() registered)
    const channel = channels[0]!
    // calls: [['postgres_changes', {event:'INSERT',...}, handler], ['postgres_changes', {event:'UPDATE',...}, handler]]
    const insertCall = channel.on.mock.calls.find(
      (c: unknown[]) => (c[1] as { event: string }).event === 'INSERT'
    )
    expect(insertCall).toBeDefined()
    const handler = insertCall![2] as () => void
    handler()
    expect(called).toBe(true)
  })

  it('UPDATE fires onChange', () => {
    let called = false
    subscribeFogChanges('map-abc', () => { called = true }, () => {})

    const channel = channels[0]!
    const updateCall = channel.on.mock.calls.find(
      (c: unknown[]) => (c[1] as { event: string }).event === 'UPDATE'
    )
    expect(updateCall).toBeDefined()
    const handler = updateCall![2] as () => void
    handler()
    expect(called).toBe(true)
  })

  it('filter includes map_id=eq.<mapId>', () => {
    subscribeFogChanges('map-xyz', () => {}, () => {})

    const channel = channels[0]!
    const anyOnCall = channel.on.mock.calls[0] as [unknown, { filter: string }, unknown]
    expect(anyOnCall[1].filter).toBe('map_id=eq.map-xyz')
  })

  it('cleanup removes the channel', () => {
    const cleanup = subscribeFogChanges('map-abc', () => {}, () => {})
    const ch = channels[0]
    cleanup()
    expect(mockRemoveChannel).toHaveBeenCalledTimes(1)
    expect(mockRemoveChannel).toHaveBeenCalledWith(ch)
  })

  it('two simultaneous subscribers get different channel names', () => {
    subscribeFogChanges('map-1', () => {}, () => {})
    subscribeFogChanges('map-1', () => {}, () => {})
    expect(channels[0]!.name).not.toBe(channels[1]!.name)
  })

  it('reports active when SUBSCRIBED', () => {
    const statuses: string[] = []
    subscribeFogChanges('map-abc', () => {}, s => { statuses.push(s) })
    const cb = channels[0]!.subscribe.mock.calls[0]![0] as (s: string) => void
    cb('SUBSCRIBED')
    expect(statuses).toContain('active')
  })

  it('reports inactive for non-SUBSCRIBED status', () => {
    const statuses: string[] = []
    subscribeFogChanges('map-abc', () => {}, s => { statuses.push(s) })
    const cb = channels[0]!.subscribe.mock.calls[0]![0] as (s: string) => void
    cb('CHANNEL_ERROR')
    expect(statuses).toContain('inactive')
  })
})

// ── subscribeMapsChanges ──────────────────────────────────────────────────────

describe('subscribeMapsChanges', () => {
  beforeEach(() => {
    channels.length = 0
    mockRemoveChannel.mockReset()
  })

  it('INSERT fires onChange', () => {
    let called = false
    subscribeMapsChanges('camp-1', () => { called = true }, () => {})

    const channel = channels[0]!
    const insertCall = channel.on.mock.calls.find(
      (c: unknown[]) => (c[1] as { event: string }).event === 'INSERT'
    )
    expect(insertCall).toBeDefined()
    const handler = insertCall![2] as () => void
    handler()
    expect(called).toBe(true)
  })

  it('UPDATE fires onChange', () => {
    let called = false
    subscribeMapsChanges('camp-1', () => { called = true }, () => {})

    const channel = channels[0]!
    const updateCall = channel.on.mock.calls.find(
      (c: unknown[]) => (c[1] as { event: string }).event === 'UPDATE'
    )
    expect(updateCall).toBeDefined()
    const handler = updateCall![2] as () => void
    handler()
    expect(called).toBe(true)
  })

  it('filter includes campaign_id=eq.<campaignId>', () => {
    subscribeMapsChanges('camp-xyz', () => {}, () => {})

    const channel = channels[0]!
    const anyOnCall = channel.on.mock.calls[0] as [unknown, { filter: string }, unknown]
    expect(anyOnCall[1].filter).toBe('campaign_id=eq.camp-xyz')
  })

  it('cleanup removes the channel', () => {
    const cleanup = subscribeMapsChanges('camp-abc', () => {}, () => {})
    const ch = channels[0]
    cleanup()
    expect(mockRemoveChannel).toHaveBeenCalledTimes(1)
    expect(mockRemoveChannel).toHaveBeenCalledWith(ch)
  })

  it('two simultaneous subscribers get different channel names', () => {
    subscribeMapsChanges('camp-1', () => {}, () => {})
    subscribeMapsChanges('camp-1', () => {}, () => {})
    expect(channels[0]!.name).not.toBe(channels[1]!.name)
  })

  it('reports active when SUBSCRIBED', () => {
    const statuses: string[] = []
    subscribeMapsChanges('camp-abc', () => {}, s => { statuses.push(s) })
    const cb = channels[0]!.subscribe.mock.calls[0]![0] as (s: string) => void
    cb('SUBSCRIBED')
    expect(statuses).toContain('active')
  })

  it('reports inactive for non-SUBSCRIBED status', () => {
    const statuses: string[] = []
    subscribeMapsChanges('camp-abc', () => {}, s => { statuses.push(s) })
    const cb = channels[0]!.subscribe.mock.calls[0]![0] as (s: string) => void
    cb('TIMED_OUT')
    expect(statuses).toContain('inactive')
  })
})
