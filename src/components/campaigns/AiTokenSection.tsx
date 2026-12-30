/**
 * AiTokenSection — AI agent token management for CampaignDetail.
 *
 * Master-only. Allows creating per-campaign tokens for the MCP/REST gateway,
 * revoking them, and viewing the recent audit log.
 * Token plaintext is shown exactly once after creation.
 */

import { useState, useEffect } from 'react'
import { useTranslation } from '@/i18n'
import { AI_GATEWAY_URL } from '@/lib/supabase'
import {
  createAiToken,
  listAiTokens,
  revokeAiToken,
  listAiAudit,
  AiTokenError,
} from '@/services/ai-tokens'
import type { AiToken, AiAuditEntry } from '@/services/ai-tokens'

// ── Colour palette (matches rest of CampaignDetail) ───────────────────────────

const T = {
  surface:        '#15121C',
  elevated:       '#1B1725',
  borderSubtle:   '#2A2537',
  borderDefault:  '#3A3450',
  textPrimary:    '#F4EFE0',
  textSecondary:  '#C8C4D6',
  textMuted:      '#7A7788',
  danger:         '#E24B4A',
  gold:           '#D4A017',
  success:        '#4CAF50',
  sans:           "'Inter', system-ui, sans-serif",
  serif:          "'Cinzel', Georgia, serif",
} as const

// ── Shared style snippets ─────────────────────────────────────────────────────

const SECTION_HEADER: React.CSSProperties = {
  fontFamily: T.serif, fontSize: 11, fontWeight: 600,
  letterSpacing: 2, textTransform: 'uppercase', color: T.textMuted,
}

const SMALL_BTN: React.CSSProperties = {
  background: 'transparent',
  border: `1px solid ${T.borderSubtle}`,
  borderRadius: 8, padding: '5px 12px',
  color: T.textSecondary, fontFamily: T.sans,
  fontSize: 12, fontWeight: 600, cursor: 'pointer',
}

const DANGER_BTN: React.CSSProperties = {
  ...SMALL_BTN,
  color: T.danger,
  border: `1px solid rgba(226,75,74,0.3)`,
}

const CODE_BOX: React.CSSProperties = {
  fontFamily: "'Fira Mono', 'Courier New', monospace",
  fontSize: 12,
  background: '#0C0A12',
  border: `1px solid ${T.borderDefault}`,
  borderRadius: 8,
  padding: '10px 14px',
  color: T.gold,
  wordBreak: 'break-all',
  lineHeight: 1.6,
}

// ── Component ─────────────────────────────────────────────────────────────────

interface Props {
  campaignId: string
}

export function AiTokenSection({ campaignId }: Props) {
  const { t } = useTranslation()

  // — Token list state —
  const [tokens, setTokens] = useState<AiToken[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)

  // — Create form state —
  const [newName, setNewName] = useState('')
  const [newScope, setNewScope] = useState<'read' | 'write'>('read')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [createdToken, setCreatedToken] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [endpointCopied, setEndpointCopied] = useState(false)
  const [snippetCopied, setSnippetCopied] = useState(false)

  // — Revoke state —
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [revoking, setRevoking] = useState(false)

  // — Section open/collapse state (closed by default) —
  const [open, setOpen] = useState(false)

  // — Audit log state —
  const [audit, setAudit] = useState<AiAuditEntry[]>([])
  const [auditOpen, setAuditOpen] = useState(false)

  // Load tokens on mount
  useEffect(() => {
    let cancelled = false
    listAiTokens(campaignId)
      .then(list => { if (!cancelled) setTokens(list) })
      .catch(() => { if (!cancelled) setLoadError(t('ai_token.load_error')) })
    return () => { cancelled = true }
  }, [campaignId, t])

  // — Create handler —
  async function handleCreate(e: React.FormEvent) {
    e.preventDefault()
    const name = newName.trim()
    if (!name) return
    setCreating(true)
    setCreateError(null)
    setCreatedToken(null)
    try {
      const scopes = newScope === 'write' ? ['read', 'write'] : ['read']
      const created = await createAiToken(campaignId, name, scopes)
      setCreatedToken(created.token)
      setNewName('')
      // Refresh list
      const list = await listAiTokens(campaignId)
      setTokens(list)
    } catch (err) {
      const code = err instanceof AiTokenError ? err.code : 'unknown'
      setCreateError(t(`ai_token.error_${code}` as Parameters<typeof t>[0]) ?? t('ai_token.error_unknown'))
    } finally {
      setCreating(false)
    }
  }

  // — Revoke handler —
  async function handleRevoke(tokenId: string) {
    setRevoking(true)
    try {
      await revokeAiToken(tokenId)
      const list = await listAiTokens(campaignId)
      setTokens(list)
    } catch {
      // best-effort: show nothing
    } finally {
      setRevoking(false)
      setConfirmRevokeId(null)
    }
  }

  // — Audit log handler —
  async function handleToggleAudit() {
    if (!auditOpen) {
      const entries = await listAiAudit(campaignId).catch(() => [])
      setAudit(entries)
    }
    setAuditOpen(prev => !prev)
  }

  // — Copy token —
  async function handleCopy() {
    if (!createdToken) return
    try {
      await navigator.clipboard.writeText(createdToken)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch { /* ignore */ }
  }

  // — Copy MCP endpoint URL —
  async function handleCopyEndpoint() {
    const url = AI_GATEWAY_URL ? `${AI_GATEWAY_URL}/mcp` : '<SUPABASE_URL>/functions/v1/ai-gateway/mcp'
    try {
      await navigator.clipboard.writeText(url)
      setEndpointCopied(true)
      setTimeout(() => setEndpointCopied(false), 2000)
    } catch { /* ignore */ }
  }

  // — Copy full connection snippet (endpoint + Authorization header) —
  async function handleCopySnippet() {
    if (!createdToken) return
    const endpoint = AI_GATEWAY_URL ? `${AI_GATEWAY_URL}/mcp` : '<SUPABASE_URL>/functions/v1/ai-gateway/mcp'
    const snippet = `POST ${endpoint}\nAuthorization: Bearer ${createdToken}`
    try {
      await navigator.clipboard.writeText(snippet)
      setSnippetCopied(true)
      setTimeout(() => setSnippetCopied(false), 2000)
    } catch { /* ignore */ }
  }

  // — Format date helpers —
  function fmtDate(iso: string | null): string {
    if (!iso) return '—'
    return new Date(iso).toLocaleDateString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
    })
  }

  return (
    <div
      data-testid="ai-token-section"
      style={{
        background: T.surface,
        border: `1px solid ${T.borderSubtle}`,
        borderRadius: 14,
        padding: 20,
      }}
    >
      {/* ── Section toggle header ───────────────────────────────────────── */}
      <button
        type="button"
        data-testid="ai-token-section-toggle"
        aria-expanded={open}
        onClick={() => setOpen(prev => !prev)}
        style={{
          background: 'transparent', border: 'none',
          cursor: 'pointer', padding: 0,
          display: 'flex', alignItems: 'flex-start', gap: 8,
          textAlign: 'left', width: '100%',
        }}
      >
        <span style={{ fontSize: 10, transform: open ? 'rotate(90deg)' : 'none', display: 'inline-block', color: T.textMuted, marginTop: 2 }}>▶</span>
        <div>
          <div style={SECTION_HEADER}>{t('ai_token.section_title')}</div>
          <div style={{ fontSize: 12, color: T.textMuted, marginTop: 4 }}>
            {t('ai_token.section_hint')}
          </div>
        </div>
      </button>

      {/* ── Collapsible content ─────────────────────────────────────────── */}
      {open && (
      <div style={{ marginTop: 16 }}>

      {/* ── Create form ────────────────────────────────────────────────── */}
      <form
        data-testid="ai-token-create-form"
        onSubmit={e => { void handleCreate(e) }}
        style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: 16 }}
      >
        <div style={{ flex: 1, minWidth: 160 }}>
          <label
            htmlFor="ai-token-name"
            style={{ display: 'block', fontSize: 11, color: T.textMuted, marginBottom: 4 }}
          >
            {t('ai_token.name_label')}
          </label>
          <input
            id="ai-token-name"
            data-testid="ai-token-name-input"
            type="text"
            value={newName}
            onChange={e => setNewName(e.target.value)}
            placeholder={t('ai_token.name_placeholder')}
            maxLength={80}
            disabled={creating}
            style={{
              width: '100%',
              background: T.elevated,
              border: `1px solid ${T.borderSubtle}`,
              borderRadius: 8,
              padding: '7px 10px',
              color: T.textPrimary,
              fontFamily: T.sans,
              fontSize: 13,
              outline: 'none',
              boxSizing: 'border-box',
            }}
            className="focus:border-[#5B3FA8]"
          />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ fontSize: 11, color: T.textMuted }}>
            {t('ai_token.scope_label')}
          </span>
          <div
            data-testid="ai-token-scope-selector"
            style={{ display: 'flex', gap: 4 }}
          >
            <button
              type="button"
              data-testid="ai-token-scope-read"
              onClick={() => setNewScope('read')}
              disabled={creating}
              style={{
                ...SMALL_BTN, fontSize: 11, padding: '6px 10px',
                background: newScope === 'read' ? '#5B3FA820' : 'transparent',
                border: `1px solid ${newScope === 'read' ? '#5B3FA8' : T.borderSubtle}`,
                color: newScope === 'read' ? T.textPrimary : T.textSecondary,
              }}
            >
              {t('ai_token.scope_read')}
            </button>
            <button
              type="button"
              data-testid="ai-token-scope-write"
              onClick={() => setNewScope('write')}
              disabled={creating}
              style={{
                ...SMALL_BTN, fontSize: 11, padding: '6px 10px',
                background: newScope === 'write' ? 'rgba(212,160,23,0.15)' : 'transparent',
                border: `1px solid ${newScope === 'write' ? T.gold : T.borderSubtle}`,
                color: newScope === 'write' ? T.gold : T.textSecondary,
              }}
            >
              {t('ai_token.scope_read_write')}
            </button>
          </div>
          {newScope === 'write' && (
            <div
              data-testid="ai-token-scope-write-warning"
              style={{ fontSize: 10, color: T.gold, maxWidth: 220, lineHeight: 1.4 }}
            >
              {t('ai_token.scope_write_warning')}
            </div>
          )}
        </div>
        <button
          type="submit"
          data-testid="ai-token-create-btn"
          disabled={creating || !newName.trim()}
          style={{
            ...SMALL_BTN,
            background: creating || !newName.trim() ? 'transparent' : '#5B3FA820',
            border: `1px solid #5B3FA8`,
            color: creating || !newName.trim() ? T.textMuted : T.textPrimary,
            padding: '7px 16px',
          }}
        >
          {creating ? t('ai_token.creating') : t('ai_token.create_btn')}
        </button>
      </form>

      {/* — Create error — */}
      {createError && (
        <div
          data-testid="ai-token-create-error"
          style={{
            background: 'rgba(226,75,74,0.1)',
            border: `1px solid rgba(226,75,74,0.35)`,
            borderRadius: 8, padding: '8px 12px',
            fontSize: 12, color: T.danger, marginBottom: 12,
          }}
        >
          {createError}
        </div>
      )}

      {/* — New token reveal (shown once) — */}
      {createdToken && (
        <div
          data-testid="ai-token-reveal"
          style={{
            background: 'rgba(212,160,23,0.07)',
            border: `1px solid rgba(212,160,23,0.4)`,
            borderRadius: 10, padding: 14,
            marginBottom: 16,
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 600, color: T.gold, marginBottom: 6 }}>
            {t('ai_token.reveal_title')}
          </div>
          <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 10, lineHeight: 1.5 }}>
            {t('ai_token.reveal_hint')}
          </div>
          <div style={CODE_BOX}>{createdToken}</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <button
              type="button"
              data-testid="ai-token-copy-btn"
              onClick={() => { void handleCopy() }}
              style={{
                ...SMALL_BTN,
                border: `1px solid ${T.gold}50`,
                color: copied ? T.success : T.gold,
              }}
            >
              {copied ? t('ai_token.copied') : t('ai_token.copy_btn')}
            </button>
            <button
              type="button"
              data-testid="ai-token-reveal-dismiss"
              onClick={() => setCreatedToken(null)}
              style={SMALL_BTN}
            >
              {t('ai_token.reveal_dismiss')}
            </button>
          </div>

          {/* MCP endpoint hint */}
          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 4 }}>
              {t('ai_token.endpoint_label')}
            </div>
            <div style={{ ...CODE_BOX, color: T.textSecondary, fontSize: 11 }}>
              {`POST ${AI_GATEWAY_URL ? `${AI_GATEWAY_URL}/mcp` : '<SUPABASE_URL>/functions/v1/ai-gateway/mcp'}`}
              {'\n'}
              {`Authorization: Bearer ${createdToken}`}
            </div>
            <button
              type="button"
              data-testid="ai-token-copy-snippet-btn"
              onClick={() => { void handleCopySnippet() }}
              style={{
                ...SMALL_BTN,
                marginTop: 8,
                border: `1px solid ${T.borderSubtle}`,
                color: snippetCopied ? T.success : T.textMuted,
                fontSize: 11,
              }}
            >
              {snippetCopied ? t('ai_token.copied') : t('ai_token.connect_copy_snippet')}
            </button>
          </div>
        </div>
      )}

      {/* ── Token list ─────────────────────────────────────────────────── */}
      {loadError && (
        <div style={{ fontSize: 12, color: T.danger, marginBottom: 10 }}>
          {loadError}
        </div>
      )}

      {tokens.length === 0 && !loadError && (
        <div
          data-testid="ai-token-empty"
          style={{ textAlign: 'center', color: T.textMuted, fontSize: 13, padding: '12px 0' }}
        >
          {t('ai_token.empty')}
        </div>
      )}

      {tokens.length > 0 && (
        <div
          data-testid="ai-token-list"
          style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}
        >
          {tokens.map(tok => (
            <div
              key={tok.id}
              data-testid={`ai-token-row-${tok.id}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 10,
                background: T.elevated,
                border: `1px solid ${tok.revokedAt ? 'rgba(226,75,74,0.25)' : T.borderSubtle}`,
                borderRadius: 10,
                padding: '10px 14px',
                opacity: tok.revokedAt ? 0.6 : 1,
              }}
            >
              {/* Prefix badge */}
              <span style={{
                fontFamily: "'Fira Mono', monospace",
                fontSize: 11,
                color: tok.revokedAt ? T.danger : T.gold,
                background: tok.revokedAt ? 'rgba(226,75,74,0.1)' : 'rgba(212,160,23,0.08)',
                border: `1px solid ${tok.revokedAt ? 'rgba(226,75,74,0.3)' : 'rgba(212,160,23,0.25)'}`,
                borderRadius: 6,
                padding: '2px 8px',
                flexShrink: 0,
              }}>
                {tok.prefix}…
              </span>

              {/* Name */}
              <span style={{ flex: 1, minWidth: 80, fontSize: 13, color: T.textPrimary, fontWeight: 600 }}>
                {tok.name}
              </span>

              {/* Scope badge */}
              {tok.scopes.map(s => (
                <span
                  key={s}
                  style={{
                    fontSize: 10, letterSpacing: 0.5,
                    textTransform: 'uppercase',
                    color: s === 'write' ? T.gold : T.textMuted,
                    background: s === 'write' ? 'rgba(212,160,23,0.08)' : 'transparent',
                    border: `1px solid ${s === 'write' ? 'rgba(212,160,23,0.4)' : T.borderSubtle}`,
                    borderRadius: 5,
                    padding: '2px 6px',
                  }}
                >
                  {s}
                </span>
              ))}

              {/* Dates */}
              <span style={{ fontSize: 11, color: T.textMuted, whiteSpace: 'nowrap' }}>
                {t('ai_token.created_on')} {fmtDate(tok.createdAt)}
              </span>
              {tok.lastUsedAt && (
                <span style={{ fontSize: 11, color: T.textMuted, whiteSpace: 'nowrap' }}>
                  · {t('ai_token.last_used')} {fmtDate(tok.lastUsedAt)}
                </span>
              )}

              {/* Revoked badge / Revoke button */}
              {tok.revokedAt ? (
                <span
                  data-testid={`ai-token-revoked-${tok.id}`}
                  style={{
                    fontSize: 11, color: T.danger,
                    fontWeight: 600, letterSpacing: 0.5,
                    textTransform: 'uppercase',
                  }}
                >
                  {t('ai_token.revoked')}
                </span>
              ) : (
                confirmRevokeId === tok.id ? (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <button
                      type="button"
                      data-testid={`ai-token-revoke-confirm-${tok.id}`}
                      onClick={() => { void handleRevoke(tok.id) }}
                      disabled={revoking}
                      style={{ ...DANGER_BTN, fontSize: 11 }}
                    >
                      ✓ {t('ai_token.revoke_confirm')}
                    </button>
                    <button
                      type="button"
                      data-testid={`ai-token-revoke-cancel-${tok.id}`}
                      onClick={() => setConfirmRevokeId(null)}
                      disabled={revoking}
                      style={{ ...SMALL_BTN, fontSize: 11 }}
                    >
                      ✕
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-testid={`ai-token-revoke-${tok.id}`}
                    onClick={() => setConfirmRevokeId(tok.id)}
                    style={{ ...DANGER_BTN, fontSize: 11 }}
                  >
                    {t('ai_token.revoke_btn')}
                  </button>
                )
              )}
            </div>
          ))}
        </div>
      )}

      {/* ── Connection info ─────────────────────────────────────────────── */}
      <div
        data-testid="ai-connect-info"
        style={{
          marginTop: 16,
          borderTop: `1px solid ${T.borderSubtle}`,
          paddingTop: 14,
          marginBottom: 4,
        }}
      >
        <div style={{ ...SECTION_HEADER, marginBottom: 10 }}>
          {t('ai_token.connect_title')}
        </div>

        {/* MCP endpoint */}
        <div style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 4 }}>
            {t('ai_token.endpoint_label')}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <div
              data-testid="ai-connect-endpoint"
              style={{ ...CODE_BOX, flex: 1, minWidth: 0, fontSize: 11, color: T.textSecondary }}
            >
              {AI_GATEWAY_URL ? `${AI_GATEWAY_URL}/mcp` : '<SUPABASE_URL>/functions/v1/ai-gateway/mcp'}
            </div>
            <button
              type="button"
              data-testid="ai-connect-copy-endpoint-btn"
              onClick={() => { void handleCopyEndpoint() }}
              style={{ ...SMALL_BTN, fontSize: 11, color: endpointCopied ? T.success : T.textSecondary, flexShrink: 0 }}
            >
              {endpointCopied ? t('ai_token.copied') : t('ai_token.copy_btn')}
            </button>
          </div>
        </div>

        {/* REST base */}
        <div style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 4 }}>
            {t('ai_token.connect_rest')}
          </div>
          <div style={{ ...CODE_BOX, fontSize: 11, color: T.textSecondary }}>
            {AI_GATEWAY_URL || '<SUPABASE_URL>/functions/v1/ai-gateway'}
          </div>
        </div>

        {/* Auth */}
        <div style={{ marginBottom: 10 }}>
          <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 4 }}>
            {t('ai_token.connect_auth')}
          </div>
          <div style={{ ...CODE_BOX, fontSize: 11, color: T.textSecondary }}>
            {'Authorization: Bearer <token>'}
          </div>
          <div style={{ fontSize: 11, color: T.textMuted, marginTop: 6, lineHeight: 1.5 }}>
            {t('ai_token.connect_auth_hint')}
          </div>
        </div>

        {/* Transport note */}
        <div style={{ fontSize: 11, color: T.textMuted, lineHeight: 1.5 }}>
          {t('ai_token.connect_transport')}
        </div>
      </div>

      {/* ── Audit log (collapsible) ─────────────────────────────────────── */}
      <div style={{ borderTop: `1px solid ${T.borderSubtle}`, paddingTop: 12, marginTop: 4 }}>
        <button
          type="button"
          data-testid="ai-token-audit-toggle"
          onClick={() => { void handleToggleAudit() }}
          style={{
            background: 'transparent', border: 'none',
            cursor: 'pointer', padding: 0,
            display: 'flex', alignItems: 'center', gap: 6,
            color: T.textMuted, fontFamily: T.sans,
            fontSize: 12, fontWeight: 600,
          }}
        >
          <span style={{ fontSize: 10, transform: auditOpen ? 'rotate(90deg)' : 'none', display: 'inline-block' }}>▶</span>
          {t('ai_token.audit_title')}
        </button>

        {auditOpen && (
          <div data-testid="ai-token-audit-log" style={{ marginTop: 10 }}>
            {audit.length === 0 ? (
              <div style={{ fontSize: 12, color: T.textMuted, padding: '6px 0' }}>
                {t('ai_token.audit_empty')}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {audit.map((entry, i) => (
                  <div
                    key={i}
                    data-testid={`ai-audit-entry-${i}`}
                    style={{
                      display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap',
                      background: T.elevated,
                      borderRadius: 8, padding: '6px 12px',
                      fontSize: 11,
                    }}
                  >
                    <span style={{
                      fontFamily: "'Fira Mono', monospace",
                      color: T.textSecondary,
                      minWidth: 120,
                    }}>
                      {entry.tool}
                    </span>
                    <span style={{
                      fontWeight: 600,
                      color: entry.status === 'ok' ? T.success
                        : entry.status === 'rate_limited' ? T.gold
                        : T.danger,
                      minWidth: 70,
                    }}>
                      {entry.status}
                    </span>
                    <span style={{ color: T.textMuted }}>
                      {fmtDate(entry.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      </div>
      )}
    </div>
  )
}
