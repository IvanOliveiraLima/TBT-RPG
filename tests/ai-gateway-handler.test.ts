/**
 * Tests for supabase/functions/ai-gateway/handler.ts
 *
 * handler.ts has zero Deno-specific imports — only Web APIs (Request, Response,
 * URL, crypto.subtle) which Vitest provides via jsdom. The DbClient is injected
 * as a mock, so no Supabase connection is needed.
 */
import { describe, it, expect, vi } from 'vitest'
import { handleRequest, sha256hex } from '../supabase/functions/ai-gateway/handler'
import type { DbClient, RpcResult } from '../supabase/functions/ai-gateway/handler'

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeDb(overrides?: Partial<DbClient>): DbClient {
  return {
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
    storage: {
      from: vi.fn().mockReturnValue({
        copy: vi.fn().mockResolvedValue({ error: null }),
        list: vi.fn().mockResolvedValue({ data: [], error: null }),
        download: vi.fn().mockResolvedValue({ data: null, error: null }),
        upload: vi.fn().mockResolvedValue({ error: null }),
        remove: vi.fn().mockResolvedValue({ error: null }),
      }),
    },
    ...overrides,
  }
}

function makeRequest(
  path: string,
  method = 'GET',
  headers: Record<string, string> = {},
  body?: string,
): Request {
  return new Request(`https://example.supabase.co/functions/v1/ai-gateway${path}`, {
    method,
    headers,
    body,
  })
}

function withToken(token: string): Record<string, string> {
  return { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }
}

const VALID_TOKEN = 'tbt_ValidToken1234567890'

// ── sha256hex ─────────────────────────────────────────────────────────────────

describe('sha256hex', () => {
  it('returns a 64-char hex string', async () => {
    const hash = await sha256hex('tbt_sometoken')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is deterministic', async () => {
    const a = await sha256hex('tbt_x')
    const b = await sha256hex('tbt_x')
    expect(a).toBe(b)
  })

  it('differs for different inputs', async () => {
    const a = await sha256hex('tbt_a')
    const b = await sha256hex('tbt_b')
    expect(a).not.toBe(b)
  })
})

// ── /health ───────────────────────────────────────────────────────────────────

describe('GET /health', () => {
  it('returns 200 with ok:true without auth', async () => {
    const req = makeRequest('/health')
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean; service: string }
    expect(body.ok).toBe(true)
    expect(body.service).toBe('ai-gateway')
  })

  it('no auth required — missing Authorization still returns 200', async () => {
    const req = makeRequest('/health')
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
  })
})

// ── Auth ──────────────────────────────────────────────────────────────────────

describe('Auth', () => {
  it('returns 401 when Authorization header is missing', async () => {
    const req = makeRequest('/mcp', 'POST', { 'Content-Type': 'application/json' }, '{}')
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(401)
  })

  it('returns 401 when token does not start with tbt_', async () => {
    const req = makeRequest('/mcp', 'POST',
      { 'Authorization': 'Bearer notavalidtoken', 'Content-Type': 'application/json' },
      '{}',
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(401)
  })

  it('returns 404 for unknown route with valid token', async () => {
    const req = makeRequest('/unknown', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(404)
  })
})

// ── MCP /mcp ──────────────────────────────────────────────────────────────────

describe('POST /mcp — JSON-RPC methods', () => {
  it('returns 405 for non-POST', async () => {
    const req = makeRequest('/mcp', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(405)
  })

  it('returns 400 for invalid JSON body', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN), 'not json')
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(400)
  })

  it('initialize returns protocolVersion and serverInfo', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { result: { protocolVersion: string; serverInfo: { name: string } } }
    // No version proposed → latest supported
    expect(body.result.protocolVersion).toBe('2025-11-25')
    expect(body.result.serverInfo.name).toBe('TBT-RPG AI Gateway')
  })

  it('initialize echoes a supported protocolVersion proposed by the client', async () => {
    for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
        JSON.stringify({ jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: version }, id: 1 }),
      )
      const res = await handleRequest(req, makeDb())
      expect(res.status).toBe(200)
      const body = await res.json() as { result: { protocolVersion: string } }
      expect(body.result.protocolVersion).toBe(version)
    }
  })

  it('initialize falls back to latest supported for an unknown protocolVersion', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '1999-01-01' }, id: 1 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { result: { protocolVersion: string } }
    expect(body.result.protocolVersion).toBe('2025-11-25')
  })

  it('notifications/initialized is accepted with 202 and no body', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(202)
    expect(await res.text()).toBe('')
  })

  it('ping returns empty result', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 2 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { result: unknown }
    expect(body.result).toEqual({})
  })

  it('tools/list returns all 26 tools (6 read + 20 write)', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 3 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { result: { tools: { name: string }[] } }
    const names = body.result.tools.map((t: { name: string }) => t.name)
    // read tools
    expect(names).toContain('get_campaign')
    expect(names).toContain('list_maps')
    expect(names).toContain('get_map')
    expect(names).toContain('get_combat')
    expect(names).toContain('list_characters')
    // map/token write tools
    expect(names).toContain('create_token')
    expect(names).toContain('move_token')
    expect(names).toContain('update_token')
    expect(names).toContain('delete_token')
    expect(names).toContain('publish_map')
    expect(names).toContain('set_fog')
    // combat write tools (Fatia 3)
    expect(names).toContain('start_combat')
    expect(names).toContain('end_combat')
    expect(names).toContain('next_turn')
    expect(names).toContain('prev_turn')
    expect(names).toContain('add_combatant')
    expect(names).toContain('remove_combatant')
    expect(names).toContain('set_combatant_hp')
    // preset tools (Fatia 4)
    expect(names).toContain('list_presets')
    expect(names).toContain('place_preset')
    expect(names).toContain('place_character')
    expect(names).toContain('upload_token_image')
    // map area write tools
    expect(names).toContain('create_area')
    expect(names).toContain('update_area')
    expect(names).toContain('delete_area')
    expect(names).toContain('clear_areas')
    expect(names).toContain('create_map')
    expect(names).toHaveLength(27)
  })

  it('tools/call get_campaign calls ai_get_campaign RPC', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { name: 'My Campaign' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_campaign', arguments: {} }, id: 4 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_get_campaign', expect.objectContaining({ p_token_hash: expect.any(String) }))
  })

  it('tools/call list_maps calls ai_list_maps RPC', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: [], error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'list_maps', arguments: {} }, id: 5 }),
    )
    await handleRequest(req, db)
    expect(mockRpc).toHaveBeenCalledWith('ai_list_maps', expect.objectContaining({ p_token_hash: expect.any(String) }))
  })

  it('tools/call get_map calls ai_get_map RPC with map_id', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { id: 'map-1' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_map', arguments: { map_id: 'map-1' } }, id: 6 }),
    )
    await handleRequest(req, db)
    expect(mockRpc).toHaveBeenCalledWith('ai_get_map', expect.objectContaining({
      p_token_hash: expect.any(String),
      p_map_id: 'map-1',
    }))
  })

  it('tools/call get_map sets JSON-RPC error code 400 when map_id missing', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_map', arguments: {} }, id: 7 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('tools/call get_combat calls ai_get_combat RPC', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { round: 1 }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_combat', arguments: {} }, id: 8 }),
    )
    await handleRequest(req, db)
    expect(mockRpc).toHaveBeenCalledWith('ai_get_combat', expect.objectContaining({ p_token_hash: expect.any(String) }))
  })

  it('tools/call list_characters calls ai_list_characters RPC', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: [], error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'list_characters', arguments: {} }, id: 9 }),
    )
    await handleRequest(req, db)
    expect(mockRpc).toHaveBeenCalledWith('ai_list_characters', expect.objectContaining({ p_token_hash: expect.any(String) }))
  })

  it('tools/call publish_map calls ai_publish_map RPC', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { id: 'map-1', published: true }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'publish_map', arguments: { map_id: 'map-1', published: true } }, id: 20 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_publish_map', expect.objectContaining({
      p_token_hash: expect.any(String),
      p_map_id:     'map-1',
      p_published:  true,
    }))
  })

  it('tools/call publish_map sets error 400 when map_id missing', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'publish_map', arguments: { published: true } }, id: 21 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('tools/call publish_map sets error 400 when published is not a boolean', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'publish_map', arguments: { map_id: 'map-1', published: 'yes' } }, id: 22 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('tools/call set_fog calls ai_set_fog RPC', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { mapId: 'map-1', enabled: true, revealedCount: 0 }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'set_fog', arguments: { map_id: 'map-1', enabled: true, reveal: 'none' } }, id: 23 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_fog', expect.objectContaining({
      p_token_hash: expect.any(String),
      p_map_id:     'map-1',
      p_enabled:    true,
      p_reveal:     'none',
    }))
  })

  it('tools/call set_fog without optional fields omits them from RPC args', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { mapId: 'map-1', enabled: false, revealedCount: 0 }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'set_fog', arguments: { map_id: 'map-1' } }, id: 24 }),
    )
    await handleRequest(req, db)
    const rpcArgs = (mockRpc.mock.calls[0] as [string, Record<string, unknown>])[1]
    expect(rpcArgs).not.toHaveProperty('p_enabled')
    expect(rpcArgs).not.toHaveProperty('p_reveal')
  })

  it('tools/call set_fog sets error 400 when map_id missing', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'set_fog', arguments: {} }, id: 25 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('tools/call set_fog sets error 400 when reveal is invalid', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'set_fog', arguments: { map_id: 'map-1', reveal: 'partial' } }, id: 26 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  // ── Combat tools (Fatia 3) ─────────────────────────────────────────────────

  it('tools/call start_combat reads tracker then calls ai_set_initiative', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [{ id: 'c1', name: 'Goblin', initiative: 14 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)   // ai_get_combat
      .mockResolvedValueOnce({ data: { ...tracker, active: true, activeCombatantId: 'c1' }, error: null } as RpcResult) // ai_set_initiative
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'start_combat', arguments: {} }, id: 30 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_get_combat', expect.objectContaining({ p_token_hash: expect.any(String) }))
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({
      p_token_hash: expect.any(String),
      p_op:         'start_combat',
      p_tracker:    expect.objectContaining({ active: true }),
    }))
  })

  it('tools/call end_combat reads tracker then calls ai_set_initiative', async () => {
    const tracker = { active: true, round: 3, activeCombatantId: 'c1', combatants: [{ id: 'c1', name: 'Goblin', initiative: 14 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: { ...tracker, active: false, activeCombatantId: null, round: 1 }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'end_combat', arguments: {} }, id: 31 }),
    )
    await handleRequest(req, db)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({
      p_op:     'end_combat',
      p_tracker: expect.objectContaining({ active: false }),
    }))
  })

  it('tools/call next_turn reads tracker then calls ai_set_initiative', async () => {
    const tracker = { active: true, round: 1, activeCombatantId: 'c1', combatants: [{ id: 'c1', name: 'A', initiative: 20 }, { id: 'c2', name: 'B', initiative: 10 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: { ...tracker, activeCombatantId: 'c2' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'next_turn', arguments: {} }, id: 32 }),
    )
    await handleRequest(req, db)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'next_turn' }))
  })

  it('tools/call prev_turn reads tracker then calls ai_set_initiative', async () => {
    const tracker = { active: true, round: 2, activeCombatantId: 'c2', combatants: [{ id: 'c1', name: 'A', initiative: 20 }, { id: 'c2', name: 'B', initiative: 10 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: { ...tracker, activeCombatantId: 'c1' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'prev_turn', arguments: {} }, id: 33 }),
    )
    await handleRequest(req, db)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'prev_turn' }))
  })

  it('tools/call add_combatant calls ai_get_combat then ai_set_initiative', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'add_combatant', arguments: { name: 'Goblin', initiative: 14, hp_current: 7 } }, id: 34 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    const setCall = mockRpc.mock.calls.find(c => c[0] === 'ai_set_initiative')
    expect(setCall).toBeDefined()
    const setArgs = setCall![1] as Record<string, unknown>
    expect(setArgs['p_op']).toBe('add_combatant')
    const tracker2 = setArgs['p_tracker'] as { combatants: { name: string; initiative: number; hp?: { current: number; max: number } }[] }
    expect(tracker2.combatants).toHaveLength(1)
    expect(tracker2.combatants[0]!.name).toBe('Goblin')
    expect(tracker2.combatants[0]!.initiative).toBe(14)
    expect(tracker2.combatants[0]!.hp).toEqual({ current: 7, max: 7 })
  })

  it('tools/call add_combatant sets error 400 when name is missing', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'add_combatant', arguments: { initiative: 14 } }, id: 35 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('tools/call add_combatant sets error 400 when initiative is missing', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'add_combatant', arguments: { name: 'Goblin' } }, id: 36 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('tools/call add_combatant uses hp_max separately when provided', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'add_combatant', arguments: { name: 'Troll', initiative: 10, hp_current: 50, hp_max: 84 } }, id: 37 }),
    )
    await handleRequest(req, db)
    const setCall = mockRpc.mock.calls.find(c => c[0] === 'ai_set_initiative')!
    const p = (setCall[1] as Record<string, unknown>)['p_tracker'] as { combatants: { hp?: { current: number; max: number } }[] }
    expect(p.combatants[0]!.hp).toEqual({ current: 50, max: 84 })
  })

  it('tools/call remove_combatant calls ai_set_initiative with p_op=remove_combatant', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [{ id: 'c1', name: 'Goblin', initiative: 14 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: { ...tracker, combatants: [] }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'remove_combatant', arguments: { combatant_id: 'c1' } }, id: 38 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'remove_combatant' }))
  })

  it('tools/call remove_combatant sets error 404 when combatant not found', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [{ id: 'c1', name: 'Goblin', initiative: 14 }] }
    const mockRpc = vi.fn().mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'remove_combatant', arguments: { combatant_id: 'nonexistent' } }, id: 39 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(404)
  })

  it('tools/call remove_combatant sets error 400 when combatant_id missing', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'remove_combatant', arguments: {} }, id: 40 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('tools/call set_combatant_hp calls ai_set_initiative with updated hp', async () => {
    const tracker = { active: true, round: 1, activeCombatantId: 'c1', combatants: [{ id: 'c1', name: 'Goblin', initiative: 14, hp: { current: 7, max: 7 } }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'set_combatant_hp', arguments: { combatant_id: 'c1', current: 4 } }, id: 41 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    const setCall = mockRpc.mock.calls.find(c => c[0] === 'ai_set_initiative')!
    const p = (setCall[1] as Record<string, unknown>)['p_tracker'] as { combatants: { hp?: { current: number; max: number } }[] }
    expect(p.combatants[0]!.hp).toEqual({ current: 4, max: 7 })
  })

  it('tools/call set_combatant_hp uses max from args when provided', async () => {
    const tracker = { active: true, round: 1, activeCombatantId: 'c1', combatants: [{ id: 'c1', name: 'Goblin', initiative: 14, hp: { current: 7, max: 7 } }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'set_combatant_hp', arguments: { combatant_id: 'c1', current: 10, max: 20 } }, id: 42 }),
    )
    await handleRequest(req, db)
    const setCall = mockRpc.mock.calls.find(c => c[0] === 'ai_set_initiative')!
    const p = (setCall[1] as Record<string, unknown>)['p_tracker'] as { combatants: { hp?: { current: number; max: number } }[] }
    expect(p.combatants[0]!.hp).toEqual({ current: 10, max: 20 })
  })

  it('tools/call set_combatant_hp sets error 404 when combatant not found', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [] }
    const mockRpc = vi.fn().mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'set_combatant_hp', arguments: { combatant_id: 'x', current: 5 } }, id: 43 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(404)
  })

  it('tools/call set_combatant_hp sets error 400 when current is missing', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'set_combatant_hp', arguments: { combatant_id: 'c1' } }, id: 44 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('tools/call unknown tool sets JSON-RPC error code 404', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'unknown_tool', arguments: {} }, id: 10 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(404)
  })

  it('unknown method returns -32601 error', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'nonexistent', id: 11 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)  // JSON-RPC errors return 200 with error field
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(-32601)
  })

  it('tools/call with no name returns -32602 error', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { arguments: {} }, id: 12 }),
    )
    const res = await handleRequest(req, makeDb())
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(-32602)
  })

  it('tools/call result wraps data in content array', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { name: 'Camp' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_campaign', arguments: {} }, id: 4 }),
    )
    const res = await handleRequest(req, db)
    const body = await res.json() as { result: { content: { type: string; text: string }[] } }
    expect(body.result.content[0]?.type).toBe('text')
    expect(body.result.content[0]?.text).toContain('Camp')
  })

  it('DB error TBT_UNAUTHORIZED sets JSON-RPC error code 401', async () => {
    // MCP always returns HTTP 200; the status code lives in the JSON-RPC error body.
    const mockRpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'TBT_UNAUTHORIZED' } } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_campaign', arguments: {} }, id: 1 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(401)
  })

  it('DB error TBT_RATE_LIMITED sets JSON-RPC error code 429', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'TBT_RATE_LIMITED' } } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'get_campaign', arguments: {} }, id: 1 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(429)
  })
})

// ── Input validation (color / HP) ─────────────────────────────────────────────

describe('input validation — hex color and HP', () => {
  async function callTool(name: string, args: Record<string, unknown>, db = makeDb()) {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 99 }),
    )
    const res = await handleRequest(req, db)
    const body = await res.json() as { error?: { code: number; message: string } }
    return { res, body }
  }

  it('create_token rejects a non-hex color before calling the RPC', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: {}, error: null } as RpcResult)
    const { body } = await callTool('create_token',
      { map_id: 'map-1', x: 10, y: 10, color: 'not-a-color' }, makeDb({ rpc: mockRpc }))
    expect(body.error?.code).toBe(400)
    expect(body.error?.message).toContain('TBT_VALIDATION')
    expect(mockRpc).not.toHaveBeenCalledWith('ai_create_token', expect.anything())
  })

  it('create_token rejects negative, zero and non-integer hp_max', async () => {
    for (const hp_max of [-5, 0, 7.5, '7']) {
      const { body } = await callTool('create_token', { map_id: 'map-1', x: 10, y: 10, hp_max })
      expect(body.error?.code).toBe(400)
      expect(body.error?.message).toContain('TBT_VALIDATION')
    }
  })

  it('create_token accepts short and long hex colors with valid hp_max', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { id: 'tok-1' }, error: null } as RpcResult)
    for (const color of ['#abc', '#A1B2C3']) {
      const { body } = await callTool('create_token',
        { map_id: 'map-1', x: 10, y: 10, color, hp_max: 10 }, makeDb({ rpc: mockRpc }))
      expect(body.error).toBeUndefined()
    }
    expect(mockRpc).toHaveBeenCalledWith('ai_create_token',
      expect.objectContaining({ p_color: '#A1B2C3', p_hp_max: 10 }))
  })

  it('update_token rejects invalid patch.color and patch.hpMax', async () => {
    for (const patch of [{ color: 'red' }, { hpMax: -1 }, { hpMax: 0 }, { hpMax: 2.5 }]) {
      const { body } = await callTool('update_token', { token_id: 'tok-1', patch })
      expect(body.error?.code).toBe(400)
      expect(body.error?.message).toContain('TBT_VALIDATION')
    }
  })

  it('update_token still accepts patch.hpMax null (clears stored HP)', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { id: 'tok-1', hpMax: null }, error: null } as RpcResult)
    const { body } = await callTool('update_token',
      { token_id: 'tok-1', patch: { hpMax: null } }, makeDb({ rpc: mockRpc }))
    expect(body.error).toBeUndefined()
    expect(mockRpc).toHaveBeenCalledWith('ai_update_token', expect.anything())
  })

  it('add_combatant rejects negative or non-integer HP', async () => {
    for (const args of [
      { name: 'Goblin', initiative: 14, hp_current: -1 },
      { name: 'Goblin', initiative: 14, hp_current: 7, hp_max: -7 },
      { name: 'Goblin', initiative: 14, hp_current: 7, hp_max: 0 },
      { name: 'Goblin', initiative: 14, hp_current: '7' },
      { name: 'Goblin', initiative: 14, hp_current: 0 },
    ]) {
      const { body } = await callTool('add_combatant', args)
      expect(body.error?.code).toBe(400)
      expect(body.error?.message).toContain('TBT_VALIDATION')
    }
  })

  it('add_combatant accepts hp_current 0 with an explicit hp_max', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const { body } = await callTool('add_combatant',
      { name: 'Goblin', initiative: 14, hp_current: 0, hp_max: 7 }, makeDb({ rpc: mockRpc }))
    expect(body.error).toBeUndefined()
    const setCall = mockRpc.mock.calls.find(c => c[0] === 'ai_set_initiative')!
    const p = (setCall[1] as Record<string, unknown>)['p_tracker'] as { combatants: { hp?: { current: number; max: number } }[] }
    expect(p.combatants[0]!.hp).toEqual({ current: 0, max: 7 })
  })

  it('set_combatant_hp rejects negative or non-integer current/max', async () => {
    for (const args of [
      { combatant_id: 'c1', current: -1 },
      { combatant_id: 'c1', current: 4.5 },
      { combatant_id: 'c1', current: 4, max: 0 },
      { combatant_id: 'c1', current: 4, max: -10 },
      { combatant_id: 'c1', current: '4' },
    ]) {
      const { body } = await callTool('set_combatant_hp', args)
      expect(body.error?.code).toBe(400)
      expect(body.error?.message).toContain('TBT_VALIDATION')
    }
  })

  it('set_combatant_hp accepts current 0 keeping the stored max', async () => {
    const tracker = { active: true, round: 1, activeCombatantId: 'c1', combatants: [{ id: 'c1', name: 'Goblin', initiative: 14, hp: { current: 7, max: 7 } }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const { body } = await callTool('set_combatant_hp',
      { combatant_id: 'c1', current: 0 }, makeDb({ rpc: mockRpc }))
    expect(body.error).toBeUndefined()
    const setCall = mockRpc.mock.calls.find(c => c[0] === 'ai_set_initiative')!
    const p = (setCall[1] as Record<string, unknown>)['p_tracker'] as { combatants: { hp?: { current: number; max: number } }[] }
    expect(p.combatants[0]!.hp).toEqual({ current: 0, max: 7 })
  })
})

// ── REST /v1/ ─────────────────────────────────────────────────────────────────

describe('REST /v1/', () => {
  it('GET /v1/campaign calls get_campaign tool', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { name: 'Camp' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/campaign', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_get_campaign', expect.objectContaining({ p_token_hash: expect.any(String) }))
  })

  it('GET /v1/maps calls list_maps tool', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: [], error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/maps', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_list_maps', expect.any(Object))
  })

  it('GET /v1/maps/:id calls get_map tool', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { id: 'map-5' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/maps/map-5', 'GET', withToken(VALID_TOKEN))
    await handleRequest(req, db)
    expect(mockRpc).toHaveBeenCalledWith('ai_get_map', expect.objectContaining({ p_map_id: 'map-5' }))
  })

  it('GET /v1/combat calls get_combat tool', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { round: 2 }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/combat', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_get_combat', expect.any(Object))
  })

  it('GET /v1/characters calls list_characters tool', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: [], error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/characters', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_list_characters', expect.any(Object))
  })

  it('GET /v1/unknown returns 404', async () => {
    const req = makeRequest('/v1/unknown', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(404)
  })

  it('POST /v1/campaign returns 405', async () => {
    const req = makeRequest('/v1/campaign', 'POST', withToken(VALID_TOKEN), '{}')
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(405)
  })

  it('REST result wrapped in {data:...}', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { name: 'Camp' }, error: null } as RpcResult)
    const req = makeRequest('/v1/campaign', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, makeDb({ rpc: mockRpc }))
    const body = await res.json() as { data: { name: string } }
    expect(body.data).toEqual({ name: 'Camp' })
  })

  it('REST maps TBT_FORBIDDEN to 403', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: null, error: { message: 'TBT_FORBIDDEN' } } as RpcResult)
    const req = makeRequest('/v1/campaign', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, makeDb({ rpc: mockRpc }))
    expect(res.status).toBe(403)
  })

  it('POST /v1/maps/:id/publish calls publish_map tool', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { id: 'map-5', published: true }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/maps/map-5/publish', 'POST', withToken(VALID_TOKEN), JSON.stringify({ published: true }))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_publish_map', expect.objectContaining({
      p_map_id:    'map-5',
      p_published: true,
    }))
  })

  it('POST /v1/maps/:id/fog calls set_fog tool', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: { mapId: 'map-5', enabled: true, revealedCount: 0 }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/maps/map-5/fog', 'POST', withToken(VALID_TOKEN), JSON.stringify({ enabled: true, reveal: 'none' }))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_fog', expect.objectContaining({
      p_map_id:  'map-5',
      p_enabled: true,
      p_reveal:  'none',
    }))
  })

  // ── Combat REST routes (Fatia 3) ───────────────────────────────────────────

  it('POST /v1/combat/start calls start_combat tool', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [{ id: 'c1', name: 'Goblin', initiative: 14 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: { ...tracker, active: true, activeCombatantId: 'c1' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/combat/start', 'POST', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'start_combat' }))
  })

  it('POST /v1/combat/end calls end_combat tool', async () => {
    const tracker = { active: true, round: 3, activeCombatantId: 'c1', combatants: [{ id: 'c1', name: 'Goblin', initiative: 14 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: { ...tracker, active: false, activeCombatantId: null, round: 1 }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/combat/end', 'POST', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'end_combat' }))
  })

  it('POST /v1/combat/next-turn calls next_turn tool', async () => {
    const tracker = { active: true, round: 1, activeCombatantId: 'c1', combatants: [{ id: 'c1', name: 'A', initiative: 20 }, { id: 'c2', name: 'B', initiative: 10 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: { ...tracker, activeCombatantId: 'c2' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/combat/next-turn', 'POST', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'next_turn' }))
  })

  it('POST /v1/combat/prev-turn calls prev_turn tool', async () => {
    const tracker = { active: true, round: 2, activeCombatantId: 'c2', combatants: [{ id: 'c1', name: 'A', initiative: 20 }, { id: 'c2', name: 'B', initiative: 10 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: { ...tracker, activeCombatantId: 'c1' }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/combat/prev-turn', 'POST', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'prev_turn' }))
  })

  it('POST /v1/combat/combatants calls add_combatant tool', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/combat/combatants', 'POST', withToken(VALID_TOKEN), JSON.stringify({ name: 'Goblin', initiative: 14 }))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'add_combatant' }))
  })

  it('DELETE /v1/combat/combatants/:id calls remove_combatant tool', async () => {
    const tracker = { active: false, round: 1, activeCombatantId: null, combatants: [{ id: 'c1', name: 'Goblin', initiative: 14 }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: { ...tracker, combatants: [] }, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/combat/combatants/c1', 'DELETE', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'remove_combatant' }))
  })

  it('PATCH /v1/combat/combatants/:id/hp calls set_combatant_hp tool', async () => {
    const tracker = { active: true, round: 1, activeCombatantId: 'c1', combatants: [{ id: 'c1', name: 'Goblin', initiative: 14, hp: { current: 7, max: 7 } }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
      .mockResolvedValueOnce({ data: tracker, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/combat/combatants/c1/hp', 'PATCH', withToken(VALID_TOKEN), JSON.stringify({ current: 4 }))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_set_initiative', expect.objectContaining({ p_op: 'set_combatant_hp' }))
  })
})

// ── Preset tools (Fatia 4) ────────────────────────────────────────────────────

describe('list_presets tool', () => {
  it('MCP list_presets calls ai_list_presets RPC', async () => {
    const presets = [{ id: 'pr-1', label: 'Goblin', color: '#c0392b', size: 1, hasImage: true, defaultHp: 7 }]
    const mockRpc = vi.fn().mockResolvedValue({ data: presets, error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'list_presets', arguments: {} }, id: 1 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_list_presets', expect.objectContaining({ p_token_hash: expect.any(String) }))
  })

  it('REST GET /v1/presets calls ai_list_presets', async () => {
    const mockRpc = vi.fn().mockResolvedValue({ data: [], error: null } as RpcResult)
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/presets', 'GET', withToken(VALID_TOKEN))
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_list_presets', expect.any(Object))
  })
})

describe('place_preset tool', () => {
  const PRESET = {
    id: 'pr-1',
    campaignId: 'camp-1',
    label: 'Goblin',
    color: '#c0392b',
    size: 1,
    imagePath: 'camp-1/presets/pr-1.png',
    defaultHp: 7,
  }
  const EMPTY_MAP = { tokens: [], areas: [], markers: [] }
  const TOKEN_RESULT = { id: 'tok-new', label: 'Goblin', color: '#c0392b', size: 1 }

  it('orchestrates get_preset → get_map → create_token → storage.copy → set_token_image when preset has image (no existing)', async () => {
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: PRESET,       error: null } as RpcResult) // ai_get_preset
      .mockResolvedValueOnce({ data: EMPTY_MAP,    error: null } as RpcResult) // ai_get_map (no existing)
      .mockResolvedValueOnce({ data: TOKEN_RESULT, error: null } as RpcResult) // ai_create_token
      .mockResolvedValueOnce({ data: { id: 'tok-new', imagePath: 'camp-1/tokens/tok-new.png' }, error: null } as RpcResult) // ai_set_token_image
    const mockCopy = vi.fn().mockResolvedValue({ error: null })
    const db = makeDb({
      rpc: mockRpc,
      storage: { from: vi.fn().mockReturnValue({ copy: mockCopy }) },
    })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_preset', arguments: { map_id: 'map-1', preset_id: 'pr-1', x: 100, y: 200 } }, id: 2 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)

    // Step 1: get_preset
    expect(mockRpc).toHaveBeenNthCalledWith(1, 'ai_get_preset', expect.objectContaining({ p_preset_id: 'pr-1' }))
    // Step 2: get_map for auto-numbering
    expect(mockRpc).toHaveBeenNthCalledWith(2, 'ai_get_map', expect.objectContaining({ p_map_id: 'map-1' }))
    // Step 3: create_token with preset attributes (first placement → label unchanged)
    expect(mockRpc).toHaveBeenNthCalledWith(3, 'ai_create_token', expect.objectContaining({
      p_map_id: 'map-1', p_x: 100, p_y: 200, p_label: 'Goblin', p_color: '#c0392b', p_size: 1, p_hp_max: 7,
    }))
    // Step 4: storage copy
    expect(mockCopy).toHaveBeenCalledWith('camp-1/presets/pr-1.png', 'camp-1/tokens/tok-new.png')
    // Step 5: set_token_image
    expect(mockRpc).toHaveBeenNthCalledWith(4, 'ai_set_token_image', expect.objectContaining({
      p_token_id: 'tok-new', p_image_path: 'camp-1/tokens/tok-new.png',
    }))
  })

  it('skips copy and set_token_image when preset has no image', async () => {
    const presetNoImage = { ...PRESET, imagePath: null }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: presetNoImage, error: null } as RpcResult) // ai_get_preset
      .mockResolvedValueOnce({ data: EMPTY_MAP,     error: null } as RpcResult) // ai_get_map
      .mockResolvedValueOnce({ data: TOKEN_RESULT,  error: null } as RpcResult) // ai_create_token
    const mockCopy = vi.fn()
    const db = makeDb({
      rpc: mockRpc,
      storage: { from: vi.fn().mockReturnValue({ copy: mockCopy }) },
    })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_preset', arguments: { map_id: 'map-1', preset_id: 'pr-1', x: 0, y: 0 } }, id: 3 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockCopy).not.toHaveBeenCalled()
    // 3 RPC calls: get_preset + get_map + create_token (no set_token_image)
    expect(mockRpc).toHaveBeenCalledTimes(3)
  })

  // ── Auto-numbering ───────────────────────────────────────────────────────────

  it('second placement: renames existing "Goblin" → "Goblin 1" and creates "Goblin 2"', async () => {
    const existingToken = { id: 'tok-existing', label: 'Goblin', x: 50, y: 50 }
    const mapWithGoblin = { tokens: [existingToken] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: { ...PRESET, imagePath: null }, error: null } as RpcResult) // ai_get_preset
      .mockResolvedValueOnce({ data: mapWithGoblin, error: null } as RpcResult) // ai_get_map
      .mockResolvedValueOnce({ data: { id: 'tok-existing', label: 'Goblin 1' }, error: null } as RpcResult) // ai_update_token (rename)
      .mockResolvedValueOnce({ data: { id: 'tok-new', label: 'Goblin 2' }, error: null } as RpcResult) // ai_create_token
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_preset', arguments: { map_id: 'map-1', preset_id: 'pr-1', x: 0, y: 0 } }, id: 4 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)

    // Rename call: existing "Goblin" → "Goblin 1"
    expect(mockRpc).toHaveBeenNthCalledWith(3, 'ai_update_token', expect.objectContaining({
      p_token_id: 'tok-existing', p_patch: { label: 'Goblin 1' },
    }))
    // Create token with label "Goblin 2"
    expect(mockRpc).toHaveBeenNthCalledWith(4, 'ai_create_token', expect.objectContaining({
      p_label: 'Goblin 2',
    }))
  })

  it('third placement: "Goblin 1" + "Goblin 2" on map → no rename, creates "Goblin 3"', async () => {
    const mapWith12 = { tokens: [
      { id: 'tok-1', label: 'Goblin 1' },
      { id: 'tok-2', label: 'Goblin 2' },
    ] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: { ...PRESET, imagePath: null }, error: null } as RpcResult) // ai_get_preset
      .mockResolvedValueOnce({ data: mapWith12,                     error: null } as RpcResult) // ai_get_map
      .mockResolvedValueOnce({ data: { id: 'tok-new', label: 'Goblin 3' }, error: null } as RpcResult) // ai_create_token
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_preset', arguments: { map_id: 'map-1', preset_id: 'pr-1', x: 0, y: 0 } }, id: 5 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    // No ai_update_token call
    expect(mockRpc).toHaveBeenCalledTimes(3)
    expect(mockRpc).toHaveBeenNthCalledWith(3, 'ai_create_token', expect.objectContaining({
      p_label: 'Goblin 3',
    }))
  })

  // ── Validation ───────────────────────────────────────────────────────────────

  it('returns 400 when map_id is missing', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_preset', arguments: { preset_id: 'pr-1', x: 0, y: 0 } }, id: 6 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('returns 400 when preset_id is missing', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_preset', arguments: { map_id: 'map-1', x: 0, y: 0 } }, id: 7 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('returns 400 when x is not a number', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_preset', arguments: { map_id: 'map-1', preset_id: 'pr-1', x: 'bad', y: 0 } }, id: 8 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(400)
  })

  it('REST POST /v1/presets/:id/place calls place_preset', async () => {
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: { ...PRESET, imagePath: null }, error: null } as RpcResult) // ai_get_preset
      .mockResolvedValueOnce({ data: EMPTY_MAP,                      error: null } as RpcResult) // ai_get_map
      .mockResolvedValueOnce({ data: TOKEN_RESULT, error: null } as RpcResult)                   // ai_create_token
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/presets/pr-1/place', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ map_id: 'map-1', x: 10, y: 20 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_get_preset', expect.objectContaining({ p_preset_id: 'pr-1' }))
    expect(mockRpc).toHaveBeenCalledWith('ai_create_token', expect.objectContaining({ p_map_id: 'map-1' }))
  })

  it('propagates TBT_FORBIDDEN when preset belongs to another campaign', async () => {
    const mockRpc = vi.fn().mockResolvedValueOnce({
      data: null,
      error: { message: 'TBT_FORBIDDEN: preset not in this campaign' },
    } as RpcResult)
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_preset', arguments: { map_id: 'map-1', preset_id: 'pr-other', x: 0, y: 0 } }, id: 9 }),
    )
    const res = await handleRequest(req, makeDb({ rpc: mockRpc }))
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number } }
    expect(body.error.code).toBe(403)
  })
})

describe('place_character tool', () => {
  const CHARACTER = {
    characterId: 'char-1',
    campaignId: 'camp-1',
    characterName: 'Erebus',
    summary: 'Aasimar — Bruxo 6',
    ownerUserId: 'user-9',
  }
  const EMPTY_MAP = { tokens: [], areas: [], markers: [] }
  const TOKEN_RESULT = { id: 'tok-new', label: 'Erebus', characterId: 'char-1', color: '#C0392B', size: 1 }

  function placeCharacterReq(args: Record<string, unknown>): Request {
    return makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_character', arguments: args }, id: 2 }),
    )
  }

  it('orchestrates get_character → get_map → portrait download → create_token → upload → set_token_image', async () => {
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: CHARACTER,    error: null } as RpcResult) // ai_get_character
      .mockResolvedValueOnce({ data: EMPTY_MAP,    error: null } as RpcResult) // ai_get_map
      .mockResolvedValueOnce({ data: { ...TOKEN_RESULT }, error: null } as RpcResult) // ai_create_token
      .mockResolvedValueOnce({ data: { id: 'tok-new', imagePath: 'camp-1/tokens/tok-new.webp' }, error: null } as RpcResult) // ai_set_token_image
    const portraitBlob = new Blob(['fake-image'], { type: 'image/webp' })
    const mockList = vi.fn().mockResolvedValue({
      data: [{ name: 'symbol.png' }, { name: 'character.webp' }],
      error: null,
    })
    const mockDownload = vi.fn().mockResolvedValue({ data: portraitBlob, error: null })
    const mockUpload = vi.fn().mockResolvedValue({ error: null })
    const buckets: Record<string, unknown> = {
      'character-images': { list: mockList, download: mockDownload },
      'campaign-maps': { upload: mockUpload },
    }
    const db = makeDb({
      rpc: mockRpc,
      storage: { from: vi.fn((bucket: string) => buckets[bucket]) },
    })
    const res = await handleRequest(
      placeCharacterReq({ map_id: 'map-1', character_id: 'char-1', x: 100, y: 200 }),
      db,
    )
    expect(res.status).toBe(200)
    const body = await res.json() as { result: { content: Array<{ text: string }> } }
    const token = JSON.parse(body.result.content[0].text) as Record<string, unknown>
    expect(token['imagePath']).toBe('camp-1/tokens/tok-new.webp')

    expect(mockRpc).toHaveBeenNthCalledWith(1, 'ai_get_character', expect.objectContaining({ p_character_id: 'char-1' }))
    expect(mockRpc).toHaveBeenNthCalledWith(2, 'ai_get_map', expect.objectContaining({ p_map_id: 'map-1' }))
    // Portrait lookup uses the character owner's folder; only character.* counts
    expect(mockList).toHaveBeenCalledWith('user-9/char-1')
    expect(mockDownload).toHaveBeenCalledWith('user-9/char-1/character.webp')
    // Token is linked and labelled with the character's name
    expect(mockRpc).toHaveBeenNthCalledWith(3, 'ai_create_token', expect.objectContaining({
      p_map_id: 'map-1', p_x: 100, p_y: 200, p_label: 'Erebus', p_character_id: 'char-1',
    }))
    expect(mockUpload).toHaveBeenCalledWith(
      'camp-1/tokens/tok-new.webp',
      portraitBlob,
      expect.objectContaining({ contentType: 'image/webp', upsert: true }),
    )
    expect(mockRpc).toHaveBeenNthCalledWith(4, 'ai_set_token_image', expect.objectContaining({
      p_token_id: 'tok-new', p_image_path: 'camp-1/tokens/tok-new.webp',
    }))
  })

  it('places a name-only token when the character has no portrait', async () => {
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: CHARACTER,    error: null } as RpcResult) // ai_get_character
      .mockResolvedValueOnce({ data: EMPTY_MAP,    error: null } as RpcResult) // ai_get_map
      .mockResolvedValueOnce({ data: { ...TOKEN_RESULT }, error: null } as RpcResult) // ai_create_token
    const mockDownload = vi.fn()
    const mockUpload = vi.fn()
    const buckets: Record<string, unknown> = {
      'character-images': {
        list: vi.fn().mockResolvedValue({ data: [{ name: 'symbol.png' }], error: null }),
        download: mockDownload,
      },
      'campaign-maps': { upload: mockUpload },
    }
    const db = makeDb({
      rpc: mockRpc,
      storage: { from: vi.fn((bucket: string) => buckets[bucket]) },
    })
    const res = await handleRequest(
      placeCharacterReq({ map_id: 'map-1', character_id: 'char-1', x: 0, y: 0, color: '#2c6830', size: 2 }),
      db,
    )
    expect(res.status).toBe(200)
    const body = await res.json() as { result: { content: Array<{ text: string }> } }
    const token = JSON.parse(body.result.content[0].text) as Record<string, unknown>
    expect(token['label']).toBe('Erebus')
    expect(token['imagePath']).toBeUndefined()
    expect(mockDownload).not.toHaveBeenCalled()
    expect(mockUpload).not.toHaveBeenCalled()
    // 3 RPC calls: get_character + get_map + create_token (no set_token_image)
    expect(mockRpc).toHaveBeenCalledTimes(3)
    expect(mockRpc).toHaveBeenNthCalledWith(3, 'ai_create_token', expect.objectContaining({
      p_label: 'Erebus', p_character_id: 'char-1', p_color: '#2c6830', p_size: 2,
    }))
  })

  it('propagates TBT_NOT_FOUND when the character is not linked to the campaign', async () => {
    const mockRpc = vi.fn().mockResolvedValueOnce({
      data: null,
      error: { message: 'TBT_NOT_FOUND: character not linked to this campaign' },
    } as RpcResult)
    const res = await handleRequest(
      placeCharacterReq({ map_id: 'map-1', character_id: 'char-other', x: 0, y: 0 }),
      makeDb({ rpc: mockRpc }),
    )
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number; message: string } }
    expect(body.error.code).toBe(404)
    expect(body.error.message).toContain('not linked')
    expect(mockRpc).not.toHaveBeenCalledWith('ai_create_token', expect.anything())
  })

  it('rejects with TBT_VALIDATION when the character already has a token on the map', async () => {
    const mapWithCharacter = { tokens: [{ id: 'tok-existing', label: 'Erebus', characterId: 'char-1' }] }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: CHARACTER,        error: null } as RpcResult) // ai_get_character
      .mockResolvedValueOnce({ data: mapWithCharacter, error: null } as RpcResult) // ai_get_map
    const res = await handleRequest(
      placeCharacterReq({ map_id: 'map-1', character_id: 'char-1', x: 0, y: 0 }),
      makeDb({ rpc: mockRpc }),
    )
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { code: number; message: string } }
    expect(body.error.code).toBe(400)
    expect(body.error.message).toContain('already has a token')
    expect(body.error.message).toContain('tok-existing')
    // No token created (the extra RPC is the rejected-call audit line)
    expect(mockRpc).not.toHaveBeenCalledWith('ai_create_token', expect.anything())
  })

  it('validates args before any RPC: missing ids, non-number position, bad color, bad size', async () => {
    const cases: Array<Record<string, unknown>> = [
      { character_id: 'char-1', x: 0, y: 0 },
      { map_id: 'map-1', x: 0, y: 0 },
      { map_id: 'map-1', character_id: 'char-1', x: 'bad', y: 0 },
      { map_id: 'map-1', character_id: 'char-1', x: 0, y: 0, color: 'not-a-color' },
      { map_id: 'map-1', character_id: 'char-1', x: 0, y: 0, size: 6 },
      { map_id: 'map-1', character_id: 'char-1', x: 0, y: 0, size: 1.5 },
    ]
    for (const args of cases) {
      const mockRpc = vi.fn()
      const res = await handleRequest(placeCharacterReq(args), makeDb({ rpc: mockRpc }))
      expect(res.status).toBe(200)
      const body = await res.json() as { error: { code: number } }
      expect(body.error.code).toBe(400)
      expect(mockRpc).not.toHaveBeenCalledWith('ai_get_character', expect.anything())
    }
  })

  it('REST POST /v1/characters/:id/place calls place_character', async () => {
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: CHARACTER,    error: null } as RpcResult) // ai_get_character
      .mockResolvedValueOnce({ data: EMPTY_MAP,    error: null } as RpcResult) // ai_get_map
      .mockResolvedValueOnce({ data: { ...TOKEN_RESULT }, error: null } as RpcResult) // ai_create_token
    const db = makeDb({ rpc: mockRpc })
    const req = makeRequest('/v1/characters/char-1/place', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ map_id: 'map-1', x: 10, y: 20 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    expect(mockRpc).toHaveBeenCalledWith('ai_get_character', expect.objectContaining({ p_character_id: 'char-1' }))
    expect(mockRpc).toHaveBeenCalledWith('ai_create_token', expect.objectContaining({
      p_map_id: 'map-1', p_label: 'Erebus', p_character_id: 'char-1',
    }))
  })
})

describe('delete_token image cleanup', () => {
  function deleteTokenReq(tokenId = 'tok-1'): Request {
    return makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'delete_token', arguments: { token_id: tokenId } }, id: 9 }),
    )
  }

  it('removes the token image from campaign-maps and reports imageRemoved', async () => {
    const mockRpc = vi.fn().mockResolvedValue({
      data: { deleted: true, id: 'tok-1', imagePath: 'camp-1/tokens/tok-1.png' }, error: null,
    } as RpcResult)
    const mockRemove = vi.fn().mockResolvedValue({ error: null })
    const mockFrom = vi.fn().mockReturnValue({ remove: mockRemove })
    const res = await handleRequest(deleteTokenReq(), makeDb({ rpc: mockRpc, storage: { from: mockFrom } }))
    expect(res.status).toBe(200)
    const body = await res.json() as { result: { content: Array<{ text: string }> } }
    const result = JSON.parse(body.result.content[0].text) as Record<string, unknown>
    expect(result).toMatchObject({
      deleted: true, id: 'tok-1', imagePath: 'camp-1/tokens/tok-1.png', imageRemoved: true,
    })
    expect(result.imageRemovalError).toBeUndefined()
    expect(mockFrom).toHaveBeenCalledWith('campaign-maps')
    expect(mockRemove).toHaveBeenCalledWith(['camp-1/tokens/tok-1.png'])
  })

  it('token without image: no storage call, imageRemoved false without error', async () => {
    const mockRpc = vi.fn().mockResolvedValue({
      data: { deleted: true, id: 'tok-1', imagePath: null }, error: null,
    } as RpcResult)
    const mockFrom = vi.fn()
    const res = await handleRequest(deleteTokenReq(), makeDb({ rpc: mockRpc, storage: { from: mockFrom } }))
    expect(res.status).toBe(200)
    const body = await res.json() as { result: { content: Array<{ text: string }> } }
    const result = JSON.parse(body.result.content[0].text) as Record<string, unknown>
    expect(result).toMatchObject({ deleted: true, id: 'tok-1', imagePath: null, imageRemoved: false })
    expect(result.imageRemovalError).toBeUndefined()
    expect(mockFrom).not.toHaveBeenCalled()
  })

  it('removal failure: token stays deleted, failure is reported not hidden', async () => {
    const mockRpc = vi.fn().mockResolvedValue({
      data: { deleted: true, id: 'tok-1', imagePath: 'camp-1/tokens/tok-1.png' }, error: null,
    } as RpcResult)
    const mockRemove = vi.fn().mockResolvedValue({ error: { message: 'storage unavailable' } })
    const db = makeDb({ rpc: mockRpc, storage: { from: vi.fn().mockReturnValue({ remove: mockRemove }) } })
    const res = await handleRequest(deleteTokenReq(), db)
    expect(res.status).toBe(200)
    const body = await res.json() as { result: { content: Array<{ text: string }> } }
    const result = JSON.parse(body.result.content[0].text) as Record<string, unknown>
    expect(result).toMatchObject({
      deleted: true, id: 'tok-1', imagePath: 'camp-1/tokens/tok-1.png',
      imageRemoved: false, imageRemovalError: 'storage unavailable',
    })
  })

  it('RPC errors propagate unchanged and storage is not touched', async () => {
    for (const message of ['TBT_NOT_FOUND: token not found', 'TBT_FORBIDDEN: token not in this campaign']) {
      const mockRpc = vi.fn().mockResolvedValue({ data: null, error: { message } } as RpcResult)
      const mockFrom = vi.fn()
      const res = await handleRequest(deleteTokenReq(), makeDb({ rpc: mockRpc, storage: { from: mockFrom } }))
      expect(res.status).toBe(200)
      const body = await res.json() as { error: { code: number; message: string } }
      expect(body.error.message).toContain(message)
      expect(mockFrom).not.toHaveBeenCalled()
    }
  })

  it('place_preset: copied image is removed if ai_set_token_image fails', async () => {
    const preset = {
      id: 'pr-1', campaignId: 'camp-1', label: 'Goblin', color: '#c0392b',
      size: 1, imagePath: 'camp-1/presets/pr-1.png', defaultHp: 7,
    }
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: preset, error: null } as RpcResult) // ai_get_preset
      .mockResolvedValueOnce({ data: { tokens: [] }, error: null } as RpcResult) // ai_get_map
      .mockResolvedValueOnce({ data: { id: 'tok-new', label: 'Goblin' }, error: null } as RpcResult) // ai_create_token
      .mockResolvedValueOnce({ data: null, error: { message: 'TBT_INTERNAL: boom' } } as RpcResult) // ai_set_token_image
    const mockRemove = vi.fn().mockResolvedValue({ error: null })
    const bucket = {
      copy: vi.fn().mockResolvedValue({ error: null }),
      remove: mockRemove,
    }
    const db = makeDb({ rpc: mockRpc, storage: { from: vi.fn().mockReturnValue(bucket) } })
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'place_preset', arguments: { map_id: 'map-1', preset_id: 'pr-1', x: 0, y: 0 } }, id: 10 }),
    )
    const res = await handleRequest(req, db)
    expect(res.status).toBe(200)
    const body = await res.json() as { error: { message: string } }
    expect(body.error.message).toContain('boom')
    expect(mockRemove).toHaveBeenCalledWith(['camp-1/tokens/tok-new.png'])
  })
})

describe('upload_token_image tool', () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
  const JPG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
  const WEBP_BYTES = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ])
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
  const PNG_B64 = b64(PNG_BYTES)

  function uploadReq(args: Record<string, unknown>): Request {
    return makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'upload_token_image', arguments: args }, id: 11 }),
    )
  }

  function bucketMocks() {
    const upload = vi.fn().mockResolvedValue({ error: null })
    const remove = vi.fn().mockResolvedValue({ error: null })
    const from = vi.fn().mockReturnValue({ upload, remove })
    return { upload, remove, from }
  }

  function rpcOk(previousImagePath: string | null = null) {
    return vi.fn()
      .mockResolvedValueOnce({
        data: { id: 'tok-1', mapId: 'map-1', campaignId: 'camp-1', imagePath: previousImagePath },
        error: null,
      } as RpcResult) // ai_get_token_for_image
      .mockResolvedValueOnce({
        data: {
          id: 'tok-1', imagePath: 'camp-1/tokens/tok-1.png',
          previousImagePath, campaignId: 'camp-1',
        },
        error: null,
      } as RpcResult) // ai_set_token_image
  }

  async function resultOf(res: Response): Promise<Record<string, unknown>> {
    const body = await res.json() as { result: { content: Array<{ text: string }> } }
    return JSON.parse(body.result.content[0].text) as Record<string, unknown>
  }

  it('uploads a raw base64 PNG, sets the image and reports no previous image', async () => {
    const mockRpc = rpcOk()
    const { upload, remove, from } = bucketMocks()
    const res = await handleRequest(
      uploadReq({ token_id: 'tok-1', image_base64: PNG_B64, content_type: 'image/png' }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    expect(res.status).toBe(200)
    expect(await resultOf(res)).toMatchObject({
      id: 'tok-1', imagePath: 'camp-1/tokens/tok-1.png',
      previousImagePath: null, previousImageRemoved: false,
    })
    expect(mockRpc).toHaveBeenNthCalledWith(1, 'ai_get_token_for_image',
      expect.objectContaining({ p_token_id: 'tok-1' }))
    expect(from).toHaveBeenCalledWith('campaign-maps')
    expect(upload).toHaveBeenCalledWith('camp-1/tokens/tok-1.png', expect.any(Blob),
      { contentType: 'image/png', upsert: true })
    const blob = upload.mock.calls[0][1] as Blob
    expect(blob.type).toBe('image/png')
    expect(blob.size).toBe(PNG_BYTES.length)
    expect(mockRpc).toHaveBeenNthCalledWith(2, 'ai_set_token_image',
      expect.objectContaining({ p_token_id: 'tok-1', p_image_path: 'camp-1/tokens/tok-1.png' }))
    expect(remove).not.toHaveBeenCalled()
  })

  it('accepts a data URL without content_type (jpeg and webp extensions)', async () => {
    for (const [bytes, mime, ext] of [
      [JPG_BYTES, 'image/jpeg', 'jpg'],
      [WEBP_BYTES, 'image/webp', 'webp'],
    ] as const) {
      const mockRpc = vi.fn()
        .mockResolvedValueOnce({
          data: { id: 'tok-1', mapId: 'map-1', campaignId: 'camp-1', imagePath: null }, error: null,
        } as RpcResult)
        .mockResolvedValueOnce({
          data: { id: 'tok-1', imagePath: `camp-1/tokens/tok-1.${ext}`, previousImagePath: null, campaignId: 'camp-1' },
          error: null,
        } as RpcResult)
      const { upload, from } = bucketMocks()
      const res = await handleRequest(
        uploadReq({ token_id: 'tok-1', image_base64: `data:${mime};base64,${b64(bytes)}` }),
        makeDb({ rpc: mockRpc, storage: { from } }),
      )
      expect(res.status).toBe(200)
      expect(await resultOf(res)).toMatchObject({ imagePath: `camp-1/tokens/tok-1.${ext}` })
      expect(upload).toHaveBeenCalledWith(`camp-1/tokens/tok-1.${ext}`, expect.any(Blob),
        { contentType: mime, upsert: true })
    }
  })

  it('rejects invalid input before any RPC or storage call', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ image_base64: PNG_B64, content_type: 'image/png' }, 'token_id required'],
      [{ token_id: 'tok-1', content_type: 'image/png' }, 'image_base64 required'],
      [{ token_id: 'tok-1', image_base64: '', content_type: 'image/png' }, 'image_base64 required'],
      [{ token_id: 'tok-1', image_base64: PNG_B64 }, 'content_type required'],
      [{ token_id: 'tok-1', image_base64: PNG_B64, content_type: 'image/gif' }, 'content_type must be'],
      [{ token_id: 'tok-1', image_base64: `data:image/gif;base64,${PNG_B64}` }, 'image type must be'],
      [{ token_id: 'tok-1', image_base64: `data:image/png,${PNG_B64}` }, 'must be base64-encoded'],
      [{ token_id: 'tok-1', image_base64: `data:image/png;base64,${PNG_B64}`, content_type: 'image/jpeg' }, 'does not match'],
      [{ token_id: 'tok-1', image_base64: '!!!not-base64!!!', content_type: 'image/png' }, 'not valid base64'],
      [{ token_id: 'tok-1', image_base64: 'https://example.com/token.png', content_type: 'image/png' }, 'not valid base64'],
    ]
    for (const [args, message] of cases) {
      const mockRpc = vi.fn()
      const { from } = bucketMocks()
      const res = await handleRequest(uploadReq(args), makeDb({ rpc: mockRpc, storage: { from } }))
      expect(res.status).toBe(200)
      const body = await res.json() as { error: { code: number; message: string } }
      expect(body.error.code).toBe(400)
      expect(body.error.message).toContain('TBT_VALIDATION')
      expect(body.error.message).toContain(message)
      expect(mockRpc).not.toHaveBeenCalledWith('ai_get_token_for_image', expect.anything())
      expect(from).not.toHaveBeenCalled()
    }
  })

  it('rejects magic bytes that do not match the declared type', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      // PNG bytes declared as jpeg
      [{ token_id: 'tok-1', image_base64: PNG_B64, content_type: 'image/jpeg' }, 'bytes are image/png'],
      // Not an image at all
      [{ token_id: 'tok-1', image_base64: b64(new TextEncoder().encode('hello world!')), content_type: 'image/png' }, 'do not match'],
    ]
    for (const [args, message] of cases) {
      const mockRpc = vi.fn()
      const { from } = bucketMocks()
      const res = await handleRequest(uploadReq(args), makeDb({ rpc: mockRpc, storage: { from } }))
      const body = await res.json() as { error: { code: number; message: string } }
      expect(body.error.code).toBe(400)
      expect(body.error.message).toContain(message)
      expect(from).not.toHaveBeenCalled()
    }
  })

  it('rejects images above the 2 MiB decoded limit', async () => {
    const big = new Uint8Array(2 * 1024 * 1024 + 1)
    big.set(PNG_BYTES)
    const mockRpc = vi.fn()
    const { from } = bucketMocks()
    const res = await handleRequest(
      uploadReq({ token_id: 'tok-1', image_base64: b64(big), content_type: 'image/png' }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    const body = await res.json() as { error: { code: number; message: string } }
    expect(body.error.code).toBe(400)
    expect(body.error.message).toContain('2 MiB')
    expect(from).not.toHaveBeenCalled()
  })

  it('replacing with a different extension removes the previous object', async () => {
    const mockRpc = rpcOk('camp-1/tokens/tok-1.jpg')
    const { remove, from } = bucketMocks()
    const res = await handleRequest(
      uploadReq({ token_id: 'tok-1', image_base64: PNG_B64, content_type: 'image/png' }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    expect(await resultOf(res)).toMatchObject({
      id: 'tok-1', imagePath: 'camp-1/tokens/tok-1.png',
      previousImagePath: 'camp-1/tokens/tok-1.jpg', previousImageRemoved: true,
    })
    expect(remove).toHaveBeenCalledWith(['camp-1/tokens/tok-1.jpg'])
  })

  it('previous removal failure is reported, not hidden', async () => {
    const mockRpc = rpcOk('camp-1/tokens/tok-1.jpg')
    const { remove, from } = bucketMocks()
    remove.mockResolvedValue({ error: { message: 'storage unavailable' } })
    const res = await handleRequest(
      uploadReq({ token_id: 'tok-1', image_base64: PNG_B64, content_type: 'image/png' }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    expect(await resultOf(res)).toMatchObject({
      imagePath: 'camp-1/tokens/tok-1.png',
      previousImagePath: 'camp-1/tokens/tok-1.jpg',
      previousImageRemoved: false,
      previousImageRemovalError: 'storage unavailable',
    })
  })

  it('same-extension replacement overwrites in place and removes nothing', async () => {
    const mockRpc = rpcOk('camp-1/tokens/tok-1.png')
    const { upload, remove, from } = bucketMocks()
    const res = await handleRequest(
      uploadReq({ token_id: 'tok-1', image_base64: PNG_B64, content_type: 'image/png' }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    expect(await resultOf(res)).toMatchObject({
      imagePath: 'camp-1/tokens/tok-1.png',
      previousImagePath: 'camp-1/tokens/tok-1.png', previousImageRemoved: false,
    })
    expect(upload).toHaveBeenCalledWith('camp-1/tokens/tok-1.png', expect.any(Blob),
      { contentType: 'image/png', upsert: true })
    expect(remove).not.toHaveBeenCalled()
  })

  it('ai_set_token_image failure removes the newly uploaded object', async () => {
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({
        data: { id: 'tok-1', mapId: 'map-1', campaignId: 'camp-1', imagePath: null }, error: null,
      } as RpcResult)
      .mockResolvedValueOnce({ data: null, error: { message: 'TBT_INTERNAL: boom' } } as RpcResult)
    const { remove, from } = bucketMocks()
    const res = await handleRequest(
      uploadReq({ token_id: 'tok-1', image_base64: PNG_B64, content_type: 'image/png' }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    const body = await res.json() as { error: { message: string } }
    expect(body.error.message).toContain('boom')
    expect(remove).toHaveBeenCalledWith(['camp-1/tokens/tok-1.png'])
  })

  it('invalid token (not found / other campaign / read-only) never reaches storage', async () => {
    for (const message of [
      'TBT_NOT_FOUND: token not found',
      'TBT_FORBIDDEN: token not in this campaign',
      'TBT_FORBIDDEN_SCOPE: write scope required',
    ]) {
      const mockRpc = vi.fn().mockResolvedValue({ data: null, error: { message } } as RpcResult)
      const { from } = bucketMocks()
      const res = await handleRequest(
        uploadReq({ token_id: 'tok-1', image_base64: PNG_B64, content_type: 'image/png' }),
        makeDb({ rpc: mockRpc, storage: { from } }),
      )
      const body = await res.json() as { error: { message: string } }
      expect(body.error.message).toContain(message)
      expect(from).not.toHaveBeenCalled()
    }
  })

  it('REST POST /v1/tokens/:id/image calls upload_token_image', async () => {
    const mockRpc = rpcOk()
    const { upload, from } = bucketMocks()
    const req = makeRequest('/v1/tokens/tok-1/image', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ image_base64: `data:image/png;base64,${PNG_B64}` }),
    )
    const res = await handleRequest(req, makeDb({ rpc: mockRpc, storage: { from } }))
    expect(res.status).toBe(200)
    const body = await res.json() as { data: Record<string, unknown> }
    expect(body.data).toMatchObject({ id: 'tok-1', imagePath: 'camp-1/tokens/tok-1.png' })
    expect(mockRpc).toHaveBeenCalledWith('ai_get_token_for_image',
      expect.objectContaining({ p_token_id: 'tok-1' }))
    expect(upload).toHaveBeenCalled()
  })
})

// ── Map areas (create/update/delete/clear) ────────────────────────────────────

describe('map area tools', () => {
  function areaReq(name: string, args: Record<string, unknown>): Request {
    return makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args }, id: 12 }),
    )
  }

  async function bodyOf(res: Response): Promise<Record<string, unknown>> {
    return await res.json() as Record<string, unknown>
  }

  async function resultOf(res: Response): Promise<Record<string, unknown>> {
    const body = await res.json() as { result: { content: Array<{ text: string }> } }
    return JSON.parse(body.result.content[0].text) as Record<string, unknown>
  }

  it('create_area creates each shape and forwards geometry to ai_create_area', async () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [
        { map_id: 'map-1', shape: 'circle', x: 100, y: 120, radius: 40 },
        { p_shape: 'circle', p_x2: null, p_y2: null, p_color: null },
      ],
      [
        { map_id: 'map-1', shape: 'square', x: 100, y: 120, radius: 40, color: '#22D3EE' },
        { p_shape: 'square', p_x2: null, p_y2: null, p_color: '#22D3EE' },
      ],
      [
        { map_id: 'map-1', shape: 'line', x: 10, y: 20, radius: 90, x2: 100, y2: 20 },
        { p_shape: 'line', p_x2: 100, p_y2: 20 },
      ],
      [
        { map_id: 'map-1', shape: 'cone', x: 10, y: 20, radius: 60, x2: 70, y2: 20 },
        { p_shape: 'cone', p_x2: 70, p_y2: 20 },
      ],
    ]
    for (const [args, expectedRpc] of cases) {
      const area = {
        id: 'area-1', mapId: 'map-1', shape: args['shape'],
        x: args['x'], y: args['y'], radius: args['radius'],
        x2: args['x2'] ?? null, y2: args['y2'] ?? null,
        color: args['color'] ?? '#E0562D',
      }
      const mockRpc = vi.fn().mockResolvedValue({ data: area, error: null } as RpcResult)
      const res = await handleRequest(areaReq('create_area', args), makeDb({ rpc: mockRpc }))
      expect(res.status).toBe(200)
      expect(await resultOf(res)).toEqual(area)
      expect(mockRpc).toHaveBeenCalledWith('ai_create_area', expect.objectContaining({
        p_map_id: 'map-1', p_x: args['x'], p_y: args['y'], p_radius: args['radius'], ...expectedRpc,
      }))
    }
  })

  it('create_area rejects invalid input before any RPC', async () => {
    const invalid: Array<[Record<string, unknown>, string]> = [
      [{ map_id: 'map-1', shape: 'triangle', x: 1, y: 1, radius: 10 }, 'shape must be'],
      [{ map_id: 'map-1', shape: 'circle', x: 1, y: 1, radius: 0 }, 'radius must be > 0'],
      [{ map_id: 'map-1', shape: 'circle', x: 1, y: 1, radius: -5 }, 'radius must be > 0'],
      [{ map_id: 'map-1', shape: 'circle', x: '1', y: 1, radius: 10 }, 'x must be a finite number'],
      [{ map_id: 'map-1', shape: 'cone', x: 1, y: 1, radius: 10 }, 'x2 must be a finite number'],
      [{ map_id: 'map-1', shape: 'line', x: 1, y: 1, radius: 10, x2: 50 }, 'y2 must be a finite number'],
      [{ map_id: 'map-1', shape: 'circle', x: 1, y: 1, radius: 10, x2: 50, y2: 50 }, 'x2/y2 only apply to line/cone'],
      [{ map_id: 'map-1', shape: 'square', x: 1, y: 1, radius: 10, color: 'orange' }, 'color must be a hex color'],
      [{ shape: 'circle', x: 1, y: 1, radius: 10 }, 'map_id required'],
    ]
    for (const [args, message] of invalid) {
      const mockRpc = vi.fn().mockResolvedValue({ data: null, error: null } as RpcResult)
      const res = await handleRequest(areaReq('create_area', args), makeDb({ rpc: mockRpc }))
      const body = await bodyOf(res) as { error: { message: string } }
      expect(body.error.message).toContain('TBT_VALIDATION')
      expect(body.error.message).toContain(message)
      // Only the best-effort rejected-audit call may happen, never the write RPC.
      expect(mockRpc).not.toHaveBeenCalledWith('ai_create_area', expect.anything())
    }
  })

  it('create_area surfaces RPC bounds errors (out of bounds / radius over diagonal)', async () => {
    for (const message of [
      'TBT_VALIDATION: position out of bounds',
      'TBT_VALIDATION: tip out of bounds',
      'TBT_VALIDATION: radius must not exceed the map diagonal',
      'TBT_FORBIDDEN: map not in this campaign',
    ]) {
      const mockRpc = vi.fn().mockResolvedValue({ data: null, error: { message } } as RpcResult)
      const res = await handleRequest(
        areaReq('create_area', { map_id: 'map-1', shape: 'circle', x: 9999, y: 1, radius: 10 }),
        makeDb({ rpc: mockRpc }),
      )
      const body = await bodyOf(res) as { error: { message: string } }
      expect(body.error.message).toContain(message)
    }
  })

  it('update_area forwards a partial patch to ai_update_area', async () => {
    const updated = {
      id: 'area-1', mapId: 'map-1', shape: 'cone', x: 10, y: 20,
      radius: 80, x2: 90, y2: 20, color: '#E0562D',
    }
    const mockRpc = vi.fn().mockResolvedValue({ data: updated, error: null } as RpcResult)
    const res = await handleRequest(
      areaReq('update_area', { area_id: 'area-1', patch: { radius: 80, x2: 90 } }),
      makeDb({ rpc: mockRpc }),
    )
    expect(res.status).toBe(200)
    expect(await resultOf(res)).toEqual(updated)
    expect(mockRpc).toHaveBeenCalledWith('ai_update_area', expect.objectContaining({
      p_area_id: 'area-1', p_patch: { radius: 80, x2: 90 },
    }))
  })

  it('update_area rejects shape changes, unknown keys and invalid values before any RPC', async () => {
    const invalid: Array<[Record<string, unknown>, string]> = [
      [{ area_id: 'area-1', patch: { shape: 'square' } }, 'shape cannot be changed'],
      [{ area_id: 'area-1', patch: { label: 'x' } }, 'unknown patch field'],
      [{ area_id: 'area-1', patch: {} }, 'patch must not be empty'],
      [{ area_id: 'area-1', patch: { radius: 0 } }, 'radius must be > 0'],
      [{ area_id: 'area-1', patch: { x: 'left' } }, 'x must be a finite number'],
      [{ area_id: 'area-1', patch: { color: 'not-a-color' } }, 'color must be a hex color'],
      [{ patch: { x: 1 } }, 'area_id required'],
    ]
    for (const [args, message] of invalid) {
      const mockRpc = vi.fn().mockResolvedValue({ data: null, error: null } as RpcResult)
      const res = await handleRequest(areaReq('update_area', args), makeDb({ rpc: mockRpc }))
      const body = await bodyOf(res) as { error: { message: string } }
      expect(body.error.message).toContain(message)
      expect(mockRpc).not.toHaveBeenCalledWith('ai_update_area', expect.anything())
    }
  })

  it('update_area passes x2: null through so the RPC can reject clearing a cone tip', async () => {
    const mockRpc = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'TBT_VALIDATION: x2/y2 (tip) required for line/cone' },
    } as RpcResult)
    const res = await handleRequest(
      areaReq('update_area', { area_id: 'area-1', patch: { x2: null } }),
      makeDb({ rpc: mockRpc }),
    )
    expect(mockRpc).toHaveBeenCalledWith('ai_update_area', expect.objectContaining({
      p_patch: { x2: null },
    }))
    const body = await bodyOf(res) as { error: { message: string } }
    expect(body.error.message).toContain('tip) required for line/cone')
  })

  it('delete_area and clear_areas call their RPCs and return counts', async () => {
    const deleteRpc = vi.fn().mockResolvedValue({
      data: { deleted: true, id: 'area-1', mapId: 'map-1' }, error: null,
    } as RpcResult)
    const delRes = await handleRequest(
      areaReq('delete_area', { area_id: 'area-1' }), makeDb({ rpc: deleteRpc }),
    )
    expect(await resultOf(delRes)).toEqual({ deleted: true, id: 'area-1', mapId: 'map-1' })
    expect(deleteRpc).toHaveBeenCalledWith('ai_delete_area',
      expect.objectContaining({ p_area_id: 'area-1' }))

    const clearRpc = vi.fn().mockResolvedValue({
      data: { mapId: 'map-1', deletedCount: 3 }, error: null,
    } as RpcResult)
    const clearRes = await handleRequest(
      areaReq('clear_areas', { map_id: 'map-1' }), makeDb({ rpc: clearRpc }),
    )
    expect(await resultOf(clearRes)).toEqual({ mapId: 'map-1', deletedCount: 3 })
    expect(clearRpc).toHaveBeenCalledWith('ai_clear_areas',
      expect.objectContaining({ p_map_id: 'map-1' }))
  })

  it('area tools surface other-campaign and not-found RPC errors', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['update_area', { area_id: 'area-x', patch: { x: 1 } }, 'TBT_FORBIDDEN: area not in this campaign'],
      ['delete_area', { area_id: 'area-x' }, 'TBT_FORBIDDEN: area not in this campaign'],
      ['delete_area', { area_id: 'missing' }, 'TBT_NOT_FOUND: area not found'],
      ['clear_areas', { map_id: 'map-x' }, 'TBT_FORBIDDEN: map not in this campaign'],
    ]
    for (const [tool, args, message] of cases) {
      const mockRpc = vi.fn().mockResolvedValue({ data: null, error: { message } } as RpcResult)
      const res = await handleRequest(areaReq(tool, args), makeDb({ rpc: mockRpc }))
      const body = await bodyOf(res) as { error: { message: string } }
      expect(body.error.message).toContain(message)
    }
  })

  it('REST routes map to the area tools', async () => {
    const created = {
      id: 'area-1', mapId: 'map-1', shape: 'circle', x: 1, y: 2,
      radius: 30, x2: null, y2: null, color: '#E0562D',
    }
    const createRpc = vi.fn().mockResolvedValue({ data: created, error: null } as RpcResult)
    const createRes = await handleRequest(
      makeRequest('/v1/maps/map-1/areas', 'POST', withToken(VALID_TOKEN),
        JSON.stringify({ shape: 'circle', x: 1, y: 2, radius: 30 })),
      makeDb({ rpc: createRpc }),
    )
    expect(createRes.status).toBe(200)
    expect(((await createRes.json()) as { data: unknown }).data).toEqual(created)
    expect(createRpc).toHaveBeenCalledWith('ai_create_area',
      expect.objectContaining({ p_map_id: 'map-1', p_shape: 'circle' }))

    const patchRpc = vi.fn().mockResolvedValue({ data: { ...created, radius: 45 }, error: null } as RpcResult)
    const patchRes = await handleRequest(
      makeRequest('/v1/areas/area-1', 'PATCH', withToken(VALID_TOKEN),
        JSON.stringify({ radius: 45 })),
      makeDb({ rpc: patchRpc }),
    )
    expect(patchRes.status).toBe(200)
    expect(patchRpc).toHaveBeenCalledWith('ai_update_area',
      expect.objectContaining({ p_area_id: 'area-1', p_patch: { radius: 45 } }))

    const deleteRpc = vi.fn().mockResolvedValue({
      data: { deleted: true, id: 'area-1', mapId: 'map-1' }, error: null,
    } as RpcResult)
    const deleteRes = await handleRequest(
      makeRequest('/v1/areas/area-1', 'DELETE', withToken(VALID_TOKEN)),
      makeDb({ rpc: deleteRpc }),
    )
    expect(deleteRes.status).toBe(200)
    expect(deleteRpc).toHaveBeenCalledWith('ai_delete_area',
      expect.objectContaining({ p_area_id: 'area-1' }))

    const clearRpc = vi.fn().mockResolvedValue({
      data: { mapId: 'map-1', deletedCount: 2 }, error: null,
    } as RpcResult)
    const clearRes = await handleRequest(
      makeRequest('/v1/maps/map-1/areas', 'DELETE', withToken(VALID_TOKEN)),
      makeDb({ rpc: clearRpc }),
    )
    expect(clearRes.status).toBe(200)
    expect(((await clearRes.json()) as { data: unknown }).data)
      .toEqual({ mapId: 'map-1', deletedCount: 2 })
    expect(clearRpc).toHaveBeenCalledWith('ai_clear_areas',
      expect.objectContaining({ p_map_id: 'map-1' }))
  })
})


// ── create_map tool ───────────────────────────────────────────────────────────

describe('create_map tool', () => {
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

  function pngBytes(width: number, height: number): Uint8Array {
    const b = new Uint8Array(33)
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0) // signature
    b.set([0, 0, 0, 13], 8) // IHDR length
    b.set([0x49, 0x48, 0x44, 0x52], 12) // "IHDR"
    const dv = new DataView(b.buffer)
    dv.setUint32(16, width)
    dv.setUint32(20, height)
    b[24] = 8; b[25] = 2 // bit depth / color type
    return b
  }

  function jpegBytes(width: number, height: number): Uint8Array {
    return new Uint8Array([
      0xff, 0xd8,                                     // SOI
      0xff, 0xe0, 0x00, 0x10,                         // APP0, length 16
      0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      0xff, 0xc0, 0x00, 0x11, 0x08,                   // SOF0, length 17, precision 8
      (height >> 8) & 0xff, height & 0xff,
      (width >> 8) & 0xff, width & 0xff,
      0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ])
  }

  function webpVp8xBytes(width: number, height: number): Uint8Array {
    const b = new Uint8Array(30)
    b.set([0x52, 0x49, 0x46, 0x46], 0)   // RIFF
    b.set([0x57, 0x45, 0x42, 0x50], 8)   // WEBP
    b.set([0x56, 0x50, 0x38, 0x58], 12)  // VP8X
    const w = width - 1, h = height - 1
    b[24] = w & 0xff; b[25] = (w >> 8) & 0xff; b[26] = (w >> 16) & 0xff
    b[27] = h & 0xff; b[28] = (h >> 8) & 0xff; b[29] = (h >> 16) & 0xff
    return b
  }

  function webpVp8lBytes(width: number, height: number): Uint8Array {
    const b = new Uint8Array(25)
    b.set([0x52, 0x49, 0x46, 0x46], 0)
    b.set([0x57, 0x45, 0x42, 0x50], 8)
    b.set([0x56, 0x50, 0x38, 0x4c], 12)  // VP8L
    b[20] = 0x2f
    const w = width - 1, h = height - 1
    b[21] = w & 0xff
    b[22] = ((w >> 8) & 0x3f) | ((h & 0x03) << 6)
    b[23] = (h >> 2) & 0xff
    b[24] = (h >> 10) & 0x0f
    return b
  }

  function webpVp8Bytes(width: number, height: number): Uint8Array {
    const b = new Uint8Array(30)
    b.set([0x52, 0x49, 0x46, 0x46], 0)
    b.set([0x57, 0x45, 0x42, 0x50], 8)
    b.set([0x56, 0x50, 0x38, 0x20], 12)  // "VP8 "
    b.set([0x9d, 0x01, 0x2a], 23)        // frame start code
    b[26] = width & 0xff; b[27] = (width >> 8) & 0x3f
    b[28] = height & 0xff; b[29] = (height >> 8) & 0x3f
    return b
  }

  function createReq(args: Record<string, unknown>): Request {
    return makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'create_map', arguments: args }, id: 21 }),
    )
  }

  function bucketMocks(uploadError: { message: string } | null = null) {
    const upload = vi.fn().mockResolvedValue({ error: uploadError })
    const remove = vi.fn().mockResolvedValue({ error: null })
    const from = vi.fn().mockReturnValue({ upload, remove })
    return { upload, remove, from }
  }

  // ai_get_campaign → ai_create_map (echoes the created map)
  function rpcOk() {
    return vi.fn()
      .mockResolvedValueOnce({ data: { id: 'camp-1', name: 'Camp' }, error: null } as RpcResult)
      .mockImplementationOnce((_fn: string, a: Record<string, unknown>) => Promise.resolve({
        data: {
          id: a['p_map_id'], campaignId: 'camp-1', name: a['p_name'],
          imagePath: a['p_image_path'], width: a['p_width'], height: a['p_height'],
          published: a['p_published'],
        },
        error: null,
      } as RpcResult))
  }

  async function resultOf(res: Response): Promise<Record<string, unknown>> {
    const body = await res.json() as { result: { content: Array<{ text: string }> } }
    return JSON.parse(body.result.content[0].text) as Record<string, unknown>
  }

  it('creates a hidden map from a PNG data URL, reading dimensions from the header', async () => {
    const mockRpc = rpcOk()
    const { upload, remove, from } = bucketMocks()
    const res = await handleRequest(
      createReq({ name: '  Caverna  ', image_base64: `data:image/png;base64,${b64(pngBytes(800, 600))}` }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    expect(res.status).toBe(200)
    const result = await resultOf(res)
    expect(result).toMatchObject({ name: 'Caverna', width: 800, height: 600, published: false })
    expect(result['imagePath']).toMatch(/^camp-1\/[0-9a-f-]{36}\.png$/)
    expect(mockRpc).toHaveBeenNthCalledWith(1, 'ai_get_campaign', expect.anything())
    expect(upload).toHaveBeenCalledWith(result['imagePath'], expect.any(Blob),
      { contentType: 'image/png', upsert: false })
    expect(mockRpc).toHaveBeenNthCalledWith(2, 'ai_create_map', expect.objectContaining({
      p_name: 'Caverna', p_width: 800, p_height: 600, p_published: false,
      p_grid_enabled: null, p_grid_size: null, p_grid_offset_x: null,
      p_grid_offset_y: null, p_grid_color: null,
    }))
    expect(remove).not.toHaveBeenCalled()
  })

  it('parses JPEG and WebP (VP8X/VP8L/VP8) dimensions', async () => {
    for (const [bytes, mime, ext, w, h] of [
      [jpegBytes(1024, 768), 'image/jpeg', 'jpg', 1024, 768],
      [webpVp8xBytes(1920, 1080), 'image/webp', 'webp', 1920, 1080],
      [webpVp8lBytes(640, 480), 'image/webp', 'webp', 640, 480],
      [webpVp8Bytes(320, 200), 'image/webp', 'webp', 320, 200],
    ] as const) {
      const mockRpc = rpcOk()
      const { upload, from } = bucketMocks()
      const res = await handleRequest(
        createReq({ name: 'Mapa', image_base64: b64(bytes), content_type: mime }),
        makeDb({ rpc: mockRpc, storage: { from } }),
      )
      expect(res.status).toBe(200)
      const result = await resultOf(res)
      expect(result).toMatchObject({ width: w, height: h })
      expect(result['imagePath']).toMatch(new RegExp(`^camp-1/[0-9a-f-]{36}\\.${ext}$`))
      expect(upload).toHaveBeenCalledWith(result['imagePath'], expect.any(Blob),
        { contentType: mime, upsert: false })
    }
  })

  it('forwards published=true and grid options', async () => {
    const mockRpc = rpcOk()
    const { from } = bucketMocks()
    const res = await handleRequest(
      createReq({
        name: 'Arena', image_base64: b64(pngBytes(500, 500)), content_type: 'image/png',
        published: true, grid_enabled: true, grid_size: 25,
        grid_offset_x: 3, grid_offset_y: -2, grid_color: '#FF0000',
      }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    expect(res.status).toBe(200)
    expect(await resultOf(res)).toMatchObject({ published: true })
    expect(mockRpc).toHaveBeenNthCalledWith(2, 'ai_create_map', expect.objectContaining({
      p_published: true, p_grid_enabled: true, p_grid_size: 25,
      p_grid_offset_x: 3, p_grid_offset_y: -2, p_grid_color: '#FF0000',
    }))
  })

  it('rejects invalid input before any RPC or storage write', async () => {
    const png = b64(pngBytes(100, 100))
    const cases: Array<Record<string, unknown>> = [
      { name: '   ', image_base64: png, content_type: 'image/png' },
      { name: 'x'.repeat(101), image_base64: png, content_type: 'image/png' },
      { name: 'Mapa', image_base64: png, content_type: 'image/jpeg' }, // type mismatch
      { name: 'Mapa', image_base64: 'https://example.com/map.png' },    // no external URL
      // magic bytes ok but truncated header: no readable dimensions
      { name: 'Mapa', image_base64: b64(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), content_type: 'image/png' },
      { name: 'Mapa', image_base64: png, content_type: 'image/png', published: 'yes' },
      { name: 'Mapa', image_base64: png, content_type: 'image/png', grid_size: 0 },
      { name: 'Mapa', image_base64: png, content_type: 'image/png', grid_color: 'red' },
      // oversized payload is rejected before decoding (> 5 MiB)
      { name: 'Mapa', image_base64: 'A'.repeat(7_000_000), content_type: 'image/png' },
    ]
    for (const args of cases) {
      const mockRpc = vi.fn()
      const { upload, from } = bucketMocks()
      const res = await handleRequest(createReq(args), makeDb({ rpc: mockRpc, storage: { from } }))
      const body = await res.json() as { error: { message: string } }
      expect(body.error.message).toContain('TBT_VALIDATION')
      // only the best-effort ai_record_rejected audit call may happen
      expect(mockRpc).not.toHaveBeenCalledWith('ai_get_campaign', expect.anything())
      expect(mockRpc).not.toHaveBeenCalledWith('ai_create_map', expect.anything())
      expect(upload).not.toHaveBeenCalled()
    }
  })

  it('removes the uploaded object when the RPC fails (quota)', async () => {
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: { id: 'camp-1' }, error: null } as RpcResult)
      .mockResolvedValueOnce({
        data: null,
        error: { message: 'TBT_VALIDATION: map limit reached (20 maps per campaign)' },
      } as RpcResult)
    const { upload, remove, from } = bucketMocks()
    const res = await handleRequest(
      createReq({ name: 'Mapa', image_base64: b64(pngBytes(100, 100)), content_type: 'image/png' }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    const body = await res.json() as { error: { message: string } }
    expect(body.error.message).toContain('map limit reached')
    expect(upload).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith([upload.mock.calls[0][0]])
  })

  it('creates nothing when the upload fails', async () => {
    const mockRpc = vi.fn()
      .mockResolvedValueOnce({ data: { id: 'camp-1' }, error: null } as RpcResult)
    const { remove, from } = bucketMocks({ message: 'storage down' })
    const res = await handleRequest(
      createReq({ name: 'Mapa', image_base64: b64(pngBytes(100, 100)), content_type: 'image/png' }),
      makeDb({ rpc: mockRpc, storage: { from } }),
    )
    const body = await res.json() as { error: { message: string } }
    expect(body.error.message).toContain('map image upload failed')
    expect(mockRpc).not.toHaveBeenCalledWith('ai_create_map', expect.anything())
    expect(remove).not.toHaveBeenCalled()
  })

  it('REST POST /v1/maps calls create_map', async () => {
    const mockRpc = rpcOk()
    const { from } = bucketMocks()
    const req = makeRequest('/v1/maps', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ name: 'Via REST', image_base64: b64(jpegBytes(300, 200)), content_type: 'image/jpeg' }))
    const res = await handleRequest(req, makeDb({ rpc: mockRpc, storage: { from } }))
    expect(res.status).toBe(200)
    const body = await res.json() as { data: Record<string, unknown> }
    expect(body.data).toMatchObject({ name: 'Via REST', width: 300, height: 200, published: false })
    expect(mockRpc).toHaveBeenNthCalledWith(2, 'ai_create_map', expect.anything())
  })
})
