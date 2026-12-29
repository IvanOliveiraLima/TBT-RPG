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
    expect(body.result.protocolVersion).toBe('2024-11-05')
    expect(body.result.serverInfo.name).toBe('TBT-RPG AI Gateway')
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

  it('tools/list returns all 9 tools (5 read + 4 write)', async () => {
    const req = makeRequest('/mcp', 'POST', withToken(VALID_TOKEN),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 3 }),
    )
    const res = await handleRequest(req, makeDb())
    expect(res.status).toBe(200)
    const body = await res.json() as { result: { tools: { name: string }[] } }
    const names = body.result.tools.map((t: { name: string }) => t.name)
    expect(names).toContain('get_campaign')
    expect(names).toContain('list_maps')
    expect(names).toContain('get_map')
    expect(names).toContain('get_combat')
    expect(names).toContain('list_characters')
    expect(names).toContain('create_token')
    expect(names).toContain('move_token')
    expect(names).toContain('update_token')
    expect(names).toContain('delete_token')
    expect(names).toHaveLength(9)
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
})
