// handler.ts — TBT-RPG AI Gateway
// Pure TypeScript (no Deno-specific imports); injectable db client for testability.
// Implements: MCP Streamable HTTP stateless at /mcp + REST at /v1/.

// ── Types ─────────────────────────────────────────────────────────────────────

export interface RpcResult<T = unknown> {
  data: T | null
  error: { message: string; code?: string } | null
}

export interface DbClient {
  rpc<T = unknown>(
    fn: string,
    args?: Record<string, unknown>,
  ): Promise<RpcResult<T>>
}

interface McpRequest {
  jsonrpc?: string
  method: string
  params?: Record<string, unknown>
  id?: unknown
}

// ── MCP Tool definitions ───────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'get_campaign',
    description: 'Get campaign overview: name, description, member count, map count, published map.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'list_maps',
    description: 'List all maps in the campaign (id, name, published, dimensions, grid).',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_map',
    description: 'Get a specific map with its tokens, areas, markers and fog summary.',
    inputSchema: {
      type: 'object',
      properties: { map_id: { type: 'string', description: 'UUID of the map' } },
      required: ['map_id'],
    },
  },
  {
    name: 'get_combat',
    description: 'Get the initiative/combat tracker: combatants, HP, current turn and round.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'list_characters',
    description: 'List player characters linked to this campaign.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
]

// ── Helpers ───────────────────────────────────────────────────────────────────

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function jsonrpcOk(id: unknown, result: unknown): Response {
  return json({ jsonrpc: '2.0', id, result })
}

function jsonrpcErr(id: unknown, code: number, message: string): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message } })
}

export async function sha256hex(token: string): Promise<string> {
  const buf = new TextEncoder().encode(token)
  const hash = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
}

function extractToken(req: Request): string | null {
  const auth = req.headers.get('Authorization') ?? ''
  if (!auth.startsWith('Bearer ')) return null
  const t = auth.slice(7).trim()
  return t.startsWith('tbt_') ? t : null
}

// ── Tool dispatcher ───────────────────────────────────────────────────────────

async function callTool(
  name: string,
  args: Record<string, unknown>,
  db: DbClient,
  hash: string,
): Promise<unknown> {
  switch (name) {
    case 'get_campaign': {
      const { data, error } = await db.rpc('ai_get_campaign', { p_token_hash: hash })
      if (error) throw error
      return data
    }
    case 'list_maps': {
      const { data, error } = await db.rpc('ai_list_maps', { p_token_hash: hash })
      if (error) throw error
      return data
    }
    case 'get_map': {
      const mapId = args['map_id']
      if (!mapId || typeof mapId !== 'string') {
        throw { message: 'TBT_VALIDATION: map_id required' }
      }
      const { data, error } = await db.rpc('ai_get_map', {
        p_token_hash: hash,
        p_map_id: mapId,
      })
      if (error) throw error
      return data
    }
    case 'get_combat': {
      const { data, error } = await db.rpc('ai_get_combat', { p_token_hash: hash })
      if (error) throw error
      return data
    }
    case 'list_characters': {
      const { data, error } = await db.rpc('ai_list_characters', { p_token_hash: hash })
      if (error) throw error
      return data
    }
    default:
      throw { message: `TBT_NOT_FOUND: unknown tool ${name}` }
  }
}

// ── Error → HTTP status ───────────────────────────────────────────────────────

function errorToStatus(msg: string): number {
  if (msg.includes('TBT_UNAUTHORIZED')) return 401
  if (msg.includes('TBT_FORBIDDEN')) return 403
  if (msg.includes('TBT_RATE_LIMITED')) return 429
  if (msg.includes('TBT_NOT_FOUND')) return 404
  if (msg.includes('TBT_VALIDATION')) return 400
  return 500
}

async function recordRejected(
  db: DbClient,
  hash: string,
  tool: string,
  status: string,
): Promise<void> {
  try {
    await db.rpc('ai_record_rejected', {
      p_token_hash: hash,
      p_tool: tool,
      p_scope: 'read',
      p_status: status,
    })
  } catch {
    // best-effort — never throw
  }
}

// ── MCP handler ───────────────────────────────────────────────────────────────

async function handleMcp(req: Request, db: DbClient, hash: string): Promise<Response> {
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405)
  }

  let body: McpRequest
  try {
    body = (await req.json()) as McpRequest
  } catch {
    return json({ error: 'Invalid JSON' }, 400)
  }

  const { method, params = {}, id } = body

  if (method === 'initialize') {
    return jsonrpcOk(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'TBT-RPG AI Gateway', version: '1.0.0' },
    })
  }

  if (method === 'ping') {
    return jsonrpcOk(id, {})
  }

  if (method === 'tools/list') {
    return jsonrpcOk(id, { tools: TOOLS })
  }

  if (method === 'tools/call') {
    const name = params['name'] as string | undefined
    const args = (params['arguments'] ?? {}) as Record<string, unknown>
    if (!name) return jsonrpcErr(id, -32602, 'Missing tool name')

    try {
      const result = await callTool(name, args, db, hash)
      return jsonrpcOk(id, {
        content: [{ type: 'text', text: JSON.stringify(result) }],
      })
    } catch (err) {
      const msg = (err as { message?: string }).message ?? 'error'
      void recordRejected(
        db,
        hash,
        name,
        msg.includes('TBT_RATE_LIMITED') ? 'rate_limited' : 'denied',
      )
      return jsonrpcErr(id, errorToStatus(msg), msg)
    }
  }

  return jsonrpcErr(id, -32601, 'Method not found')
}

// ── REST handler ──────────────────────────────────────────────────────────────

async function handleRest(
  req: Request,
  url: URL,
  db: DbClient,
  hash: string,
): Promise<Response> {
  if (req.method !== 'GET') {
    return json({ error: 'Method not allowed' }, 405)
  }

  // Extract path segment after /v1/
  const seg = url.pathname.replace(/.*\/v1\//, '')

  let toolName: string
  let args: Record<string, unknown> = {}

  if (seg === 'campaign') {
    toolName = 'get_campaign'
  } else if (seg === 'maps') {
    toolName = 'list_maps'
  } else if (seg.startsWith('maps/')) {
    toolName = 'get_map'
    args = { map_id: seg.slice(5) }
  } else if (seg === 'combat') {
    toolName = 'get_combat'
  } else if (seg === 'characters') {
    toolName = 'list_characters'
  } else {
    return json({ error: 'Not found' }, 404)
  }

  try {
    const result = await callTool(toolName, args, db, hash)
    return json({ data: result })
  } catch (err) {
    const msg = (err as { message?: string }).message ?? 'error'
    void recordRejected(
      db,
      hash,
      toolName,
      msg.includes('TBT_RATE_LIMITED') ? 'rate_limited' : 'denied',
    )
    return json({ error: msg }, errorToStatus(msg))
  }
}

// ── Main entry ────────────────────────────────────────────────────────────────

export async function handleRequest(req: Request, db: DbClient): Promise<Response> {
  const url = new URL(req.url)

  // Health — no auth required
  if (url.pathname.endsWith('/health')) {
    return json({ ok: true, service: 'ai-gateway' })
  }

  // Auth
  const token = extractToken(req)
  if (!token) {
    return json({ error: 'TBT_UNAUTHORIZED' }, 401)
  }
  const hash = await sha256hex(token)

  // Route
  if (url.pathname.endsWith('/mcp')) {
    return handleMcp(req, db, hash)
  }

  if (url.pathname.includes('/v1/')) {
    return handleRest(req, url, db, hash)
  }

  return json({ error: 'Not found' }, 404)
}
