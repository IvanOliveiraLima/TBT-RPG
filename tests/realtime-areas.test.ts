/**
 * Unit tests for subscribeAreaChanges in src/services/realtime.ts
 *
 * Covers:
 *  - INSERT/UPDATE fire { kind: 'upsert', id }, DELETE fires { kind: 'delete', id }
 *  - table is campaign_map_areas and filter includes map_id=eq.<mapId>
 *  - cleanup removes the channel; simultaneous subscribers get unique topics
 *  - status reporting (active on SUBSCRIBED, inactive otherwise)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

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

import { subscribeAreaChanges, type AreaChangeEvent } from '@/services/realtime'

function handlerFor(event: string) {
  const call = channels[0]!.on.mock.calls.find(
    (c: unknown[]) => (c[1] as { event: string }).event === event,
  )
  expect(call).toBeDefined()
  return call![2] as (payload: unknown) => void
}

describe('subscribeAreaChanges', () => {
  beforeEach(() => {
    channels.length = 0
    mockRemoveChannel.mockReset()
  })

  it('INSERT fires upsert with the new area id', () => {
    const events: AreaChangeEvent[] = []
    subscribeAreaChanges('map-abc', e => events.push(e), () => {})
    handlerFor('INSERT')({ new: { id: 'area-1' } })
    expect(events).toEqual([{ kind: 'upsert', id: 'area-1' }])
  })

  it('UPDATE fires upsert with the area id', () => {
    const events: AreaChangeEvent[] = []
    subscribeAreaChanges('map-abc', e => events.push(e), () => {})
    handlerFor('UPDATE')({ new: { id: 'area-2' } })
    expect(events).toEqual([{ kind: 'upsert', id: 'area-2' }])
  })

  it('DELETE fires delete with old.id (REPLICA IDENTITY FULL)', () => {
    const events: AreaChangeEvent[] = []
    subscribeAreaChanges('map-abc', e => events.push(e), () => {})
    handlerFor('DELETE')({ old: { id: 'area-3', map_id: 'map-abc' } })
    expect(events).toEqual([{ kind: 'delete', id: 'area-3' }])
  })

  it('subscribes to campaign_map_areas filtered by map_id', () => {
    subscribeAreaChanges('map-xyz', () => {}, () => {})
    for (const call of channels[0]!.on.mock.calls) {
      const opts = call[1] as { table: string; filter: string }
      expect(opts.table).toBe('campaign_map_areas')
      expect(opts.filter).toBe('map_id=eq.map-xyz')
    }
    expect(channels[0]!.on).toHaveBeenCalledTimes(3)
  })

  it('cleanup removes the channel', () => {
    const cleanup = subscribeAreaChanges('map-abc', () => {}, () => {})
    cleanup()
    expect(mockRemoveChannel).toHaveBeenCalledTimes(1)
    expect(mockRemoveChannel).toHaveBeenCalledWith(channels[0])
  })

  it('two simultaneous subscribers get different channel names', () => {
    subscribeAreaChanges('map-1', () => {}, () => {})
    subscribeAreaChanges('map-1', () => {}, () => {})
    expect(channels[0]!.name).not.toBe(channels[1]!.name)
  })

  it('reports active when SUBSCRIBED and inactive otherwise', () => {
    const statuses: string[] = []
    subscribeAreaChanges('map-abc', () => {}, s => { statuses.push(s) })
    const cb = channels[0]!.subscribe.mock.calls[0]![0] as (s: string) => void
    cb('SUBSCRIBED')
    cb('CHANNEL_ERROR')
    expect(statuses).toEqual(['active', 'inactive'])
  })
})
