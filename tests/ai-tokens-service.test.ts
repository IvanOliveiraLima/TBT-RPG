/**
 * Tests for src/services/ai-tokens.ts
 * Covers: createAiToken, listAiTokens, revokeAiToken, listAiAudit, error codes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Mock @/lib/supabase ────────────────────────────────────────────────────────

let mockSupabaseConfigured = false
const mockRpc = vi.fn()

vi.mock('@/lib/supabase', () => ({
  get supabase() { return mockSupabaseConfigured ? mockClient : null },
}))

const mockClient = { rpc: (...args: unknown[]) => mockRpc(...args) }

function setupSupabase() { mockSupabaseConfigured = true }
function teardownSupabase() { mockSupabaseConfigured = false }

import {
  createAiToken,
  listAiTokens,
  revokeAiToken,
  listAiAudit,
  AiTokenError,
} from '@/services/ai-tokens'

// ── Helpers ───────────────────────────────────────────────────────────────────

const TOKEN_ROW = {
  id: 'tok-1',
  name: 'Claude Desktop',
  prefix: 'tbt_ABCDEFGH',
  scopes: ['read'],
  created_at: '2026-01-01T00:00:00Z',
  last_used_at: null,
  revoked_at: null,
}

const AUDIT_ROW = {
  tool: 'get_campaign',
  status: 'ok',
  created_at: '2026-01-02T00:00:00Z',
}

// ── createAiToken ─────────────────────────────────────────────────────────────

describe('createAiToken', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('throws not_authenticated when supabase is null', async () => {
    teardownSupabase()
    await expect(createAiToken('campaign-1', 'My Token'))
      .rejects.toMatchObject({ code: 'not_authenticated' })
  })

  it('returns AiTokenCreated on success', async () => {
    setupSupabase()
    const row = { id: 'tok-1', token: 'tbt_XXXX', prefix: 'tbt_XXXXXXXX', scopes: ['read'] }
    mockRpc.mockResolvedValue({ data: row, error: null })

    const result = await createAiToken('campaign-1', 'Claude Desktop')
    expect(result.id).toBe('tok-1')
    expect(result.token).toBe('tbt_XXXX')
    expect(result.prefix).toBe('tbt_XXXXXXXX')
    expect(result.scopes).toEqual(['read'])
  })

  it('calls create_ai_token RPC with correct args', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: { id: 't', token: 'tbt_X', prefix: 'tbt_Y', scopes: ['read'] }, error: null })

    await createAiToken('camp-abc', '  My Token  ')
    expect(mockRpc).toHaveBeenCalledWith('create_ai_token', {
      p_campaign_id: 'camp-abc',
      p_name: 'My Token',   // trimmed
      p_scopes: ['read'],
    })
  })

  it('throws create_failed on RPC error', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: null, error: { message: 'DB error' } })

    await expect(createAiToken('campaign-1', 'Token'))
      .rejects.toMatchObject({ code: 'create_failed' })
  })

  it('AiTokenError has name AiTokenError', async () => {
    teardownSupabase()
    try {
      await createAiToken('c', 'n')
    } catch (err) {
      expect(err).toBeInstanceOf(AiTokenError)
      expect((err as AiTokenError).name).toBe('AiTokenError')
    }
  })
})

// ── listAiTokens ──────────────────────────────────────────────────────────────

describe('listAiTokens', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('throws not_authenticated when supabase is null', async () => {
    teardownSupabase()
    await expect(listAiTokens('campaign-1'))
      .rejects.toMatchObject({ code: 'not_authenticated' })
  })

  it('returns empty array when data is null', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: null, error: null })
    const result = await listAiTokens('campaign-1')
    expect(result).toEqual([])
  })

  it('maps rows to AiToken shape', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: [TOKEN_ROW], error: null })

    const tokens = await listAiTokens('campaign-1')
    expect(tokens).toHaveLength(1)
    expect(tokens[0]).toMatchObject({
      id: 'tok-1',
      name: 'Claude Desktop',
      prefix: 'tbt_ABCDEFGH',
      scopes: ['read'],
      createdAt: '2026-01-01T00:00:00Z',
      lastUsedAt: null,
      revokedAt: null,
    })
  })

  it('throws list_failed on RPC error', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: null, error: { message: 'oops' } })

    await expect(listAiTokens('campaign-1'))
      .rejects.toMatchObject({ code: 'list_failed' })
  })

  it('calls list_ai_tokens RPC with p_campaign_id', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: [], error: null })
    await listAiTokens('camp-xyz')
    expect(mockRpc).toHaveBeenCalledWith('list_ai_tokens', { p_campaign_id: 'camp-xyz' })
  })
})

// ── revokeAiToken ─────────────────────────────────────────────────────────────

describe('revokeAiToken', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('throws not_authenticated when supabase is null', async () => {
    teardownSupabase()
    await expect(revokeAiToken('tok-1'))
      .rejects.toMatchObject({ code: 'not_authenticated' })
  })

  it('resolves void on success', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ error: null })
    await expect(revokeAiToken('tok-1')).resolves.toBeUndefined()
  })

  it('calls revoke_ai_token with p_token_id', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ error: null })
    await revokeAiToken('tok-abc')
    expect(mockRpc).toHaveBeenCalledWith('revoke_ai_token', { p_token_id: 'tok-abc' })
  })

  it('throws revoke_failed on RPC error', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ error: { message: 'nope' } })
    await expect(revokeAiToken('tok-1'))
      .rejects.toMatchObject({ code: 'revoke_failed' })
  })
})

// ── listAiAudit ───────────────────────────────────────────────────────────────

describe('listAiAudit', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('throws not_authenticated when supabase is null', async () => {
    teardownSupabase()
    await expect(listAiAudit('campaign-1'))
      .rejects.toMatchObject({ code: 'not_authenticated' })
  })

  it('returns empty array when data is null', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: null, error: null })
    const result = await listAiAudit('campaign-1')
    expect(result).toEqual([])
  })

  it('maps rows to AiAuditEntry shape', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: [AUDIT_ROW], error: null })

    const entries = await listAiAudit('campaign-1')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      tool: 'get_campaign',
      status: 'ok',
      createdAt: '2026-01-02T00:00:00Z',
    })
  })

  it('throws audit_failed on RPC error', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: null, error: { message: 'err' } })
    await expect(listAiAudit('campaign-1'))
      .rejects.toMatchObject({ code: 'audit_failed' })
  })

  it('calls list_ai_audit with p_campaign_id', async () => {
    setupSupabase()
    mockRpc.mockResolvedValue({ data: [], error: null })
    await listAiAudit('camp-def')
    expect(mockRpc).toHaveBeenCalledWith('list_ai_audit', { p_campaign_id: 'camp-def' })
  })
})
