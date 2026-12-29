import { supabase } from '@/lib/supabase'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface AiToken {
  id: string
  name: string
  prefix: string
  scopes: string[]
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
}

export interface AiTokenCreated {
  id: string
  token: string   // shown once
  prefix: string
  scopes: string[]
}

export interface AiAuditEntry {
  tool: string
  status: string
  createdAt: string
}

export class AiTokenError extends Error {
  code: string
  constructor(code: string) {
    super(code)
    this.code = code
    this.name = 'AiTokenError'
  }
}

// ── Row mappers ───────────────────────────────────────────────────────────────

function toToken(row: Record<string, unknown>): AiToken {
  return {
    id:          row['id'] as string,
    name:        row['name'] as string,
    prefix:      row['prefix'] as string,
    scopes:      row['scopes'] as string[],
    createdAt:   row['created_at'] as string,
    lastUsedAt:  (row['last_used_at'] as string | null) ?? null,
    revokedAt:   (row['revoked_at'] as string | null) ?? null,
  }
}

function toAudit(row: Record<string, unknown>): AiAuditEntry {
  return {
    tool:      row['tool'] as string,
    status:    row['status'] as string,
    createdAt: row['created_at'] as string,
  }
}

// ── Service functions ─────────────────────────────────────────────────────────

/**
 * Create a new AI agent token for the given campaign.
 * Fatia 1: accepts scopes ['read'] or ['read','write'] (write is normalised to include read by the RPC).
 * Returns the token plaintext once — caller must present it to the user immediately.
 */
export async function createAiToken(
  campaignId: string,
  name: string,
  scopes: string[] = ['read'],
): Promise<AiTokenCreated> {
  if (!supabase) throw new AiTokenError('not_authenticated')

  const { data, error } = await supabase.rpc('create_ai_token', {
    p_campaign_id: campaignId,
    p_name:        name.trim(),
    p_scopes:      scopes,
  })

  if (error) {
    console.error('[ai-tokens] createAiToken error', error)
    throw new AiTokenError('create_failed')
  }

  const row = data as Record<string, unknown>
  return {
    id:     row['id'] as string,
    token:  row['token'] as string,
    prefix: row['prefix'] as string,
    scopes: row['scopes'] as string[],
  }
}

/**
 * List AI tokens for the given campaign (created by the current user).
 * token_hash is never returned.
 */
export async function listAiTokens(campaignId: string): Promise<AiToken[]> {
  if (!supabase) throw new AiTokenError('not_authenticated')

  const { data, error } = await supabase.rpc('list_ai_tokens', {
    p_campaign_id: campaignId,
  })

  if (error) {
    console.error('[ai-tokens] listAiTokens error', error)
    throw new AiTokenError('list_failed')
  }

  return ((data as Record<string, unknown>[]) ?? []).map(toToken)
}

/**
 * Revoke a token (marks revoked_at; does not delete the row).
 * Only the token owner can revoke.
 */
export async function revokeAiToken(tokenId: string): Promise<void> {
  if (!supabase) throw new AiTokenError('not_authenticated')

  const { error } = await supabase.rpc('revoke_ai_token', {
    p_token_id: tokenId,
  })

  if (error) {
    console.error('[ai-tokens] revokeAiToken error', error)
    throw new AiTokenError('revoke_failed')
  }
}

/**
 * List recent audit log entries for the given campaign.
 */
export async function listAiAudit(campaignId: string): Promise<AiAuditEntry[]> {
  if (!supabase) throw new AiTokenError('not_authenticated')

  const { data, error } = await supabase.rpc('list_ai_audit', {
    p_campaign_id: campaignId,
  })

  if (error) {
    console.error('[ai-tokens] listAiAudit error', error)
    throw new AiTokenError('audit_failed')
  }

  return ((data as Record<string, unknown>[]) ?? []).map(toAudit)
}
