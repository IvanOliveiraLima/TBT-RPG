/**
 * Tests for src/components/campaigns/AiTokenSection.tsx
 * Covers: render, collapsible behavior, create form, token reveal, revoke two-step, audit log toggle.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderWithI18n } from './helpers/render'
import { AiTokenSection } from '@/components/campaigns/AiTokenSection'
import { AiTokenError } from '@/services/ai-tokens'

// ── Mock supabase (AI_GATEWAY_URL) ────────────────────────────────────────────

let mockGatewayUrl = ''

vi.mock('@/lib/supabase', () => ({
  get AI_GATEWAY_URL() { return mockGatewayUrl },
  supabase: null,
}))

// ── Mock ai-tokens service ─────────────────────────────────────────────────────

const mockCreateAiToken = vi.fn()
const mockListAiTokens = vi.fn()
const mockRevokeAiToken = vi.fn()
const mockListAiAudit = vi.fn()

vi.mock('@/services/ai-tokens', () => ({
  createAiToken: (...args: unknown[]) => mockCreateAiToken(...args),
  listAiTokens: (...args: unknown[]) => mockListAiTokens(...args),
  revokeAiToken: (...args: unknown[]) => mockRevokeAiToken(...args),
  listAiAudit: (...args: unknown[]) => mockListAiAudit(...args),
  AiTokenError: class AiTokenError extends Error {
    constructor(public code: string) { super(code); this.name = 'AiTokenError' }
  },
}))

// ── Fixtures ──────────────────────────────────────────────────────────────────

const ACTIVE_TOKEN = {
  id: 'tok-1',
  name: 'Claude Desktop',
  prefix: 'tbt_ABCDEFGH',
  scopes: ['read'],
  createdAt: '2026-01-01T00:00:00Z',
  lastUsedAt: null,
  revokedAt: null,
}

const REVOKED_TOKEN = {
  ...ACTIVE_TOKEN,
  id: 'tok-2',
  name: 'Old Agent',
  revokedAt: '2026-01-05T00:00:00Z',
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const user = userEvent.setup()

function setup(lang: 'en' | 'pt' = 'en') {
  return renderWithI18n(<AiTokenSection campaignId="camp-1" />, lang)
}

/** Render the section and expand it by clicking the toggle. */
async function setupOpen(lang: 'en' | 'pt' = 'en') {
  const result = setup(lang)
  const toggle = await screen.findByTestId('ai-token-section-toggle')
  await user.click(toggle)
  return result
}

// ── Render ────────────────────────────────────────────────────────────────────

describe('AiTokenSection render', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListAiTokens.mockResolvedValue([])
    mockListAiAudit.mockResolvedValue([])
  })

  it('renders the section', async () => {
    setup()
    await waitFor(() => {
      expect(screen.getByTestId('ai-token-section')).toBeDefined()
    })
  })

  it('shows EN section title and hint', async () => {
    setup('en')
    await waitFor(() => {
      expect(screen.getByText('AI Integration')).toBeDefined()
      expect(screen.getByText(/AI agents can read campaign data/i)).toBeDefined()
    })
  })

  it('shows PT section title', async () => {
    setup('pt')
    await waitFor(() => {
      expect(screen.getByText('Integração com IA')).toBeDefined()
    })
  })

  it('section is collapsed by default — form not in DOM', async () => {
    setup()
    await waitFor(() => {
      expect(screen.queryByTestId('ai-token-create-form')).toBeNull()
    })
  })

  it('shows empty state after expanding', async () => {
    await setupOpen()
    await waitFor(() => {
      expect(screen.getByTestId('ai-token-empty')).toBeDefined()
    })
  })

  it('shows create form after expanding', async () => {
    await setupOpen()
    await waitFor(() => {
      expect(screen.getByTestId('ai-token-create-form')).toBeDefined()
      expect(screen.getByTestId('ai-token-name-input')).toBeDefined()
      expect(screen.getByTestId('ai-token-create-btn')).toBeDefined()
    })
  })

  it('shows audit toggle after expanding', async () => {
    await setupOpen()
    await waitFor(() => {
      expect(screen.getByTestId('ai-token-audit-toggle')).toBeDefined()
    })
  })
})

// ── Collapsible behavior ──────────────────────────────────────────────────────

describe('AiTokenSection collapsible', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListAiTokens.mockResolvedValue([])
    mockListAiAudit.mockResolvedValue([])
  })

  it('toggle has aria-expanded=false by default', async () => {
    setup()
    const toggle = await screen.findByTestId('ai-token-section-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  it('expanding sets aria-expanded=true', async () => {
    setup()
    const toggle = await screen.findByTestId('ai-token-section-toggle')
    await user.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
  })

  it('collapsing hides content', async () => {
    await setupOpen()
    const toggle = screen.getByTestId('ai-token-section-toggle')
    await user.click(toggle)
    await waitFor(() => {
      expect(screen.queryByTestId('ai-token-create-form')).toBeNull()
    })
  })
})

// ── Token list ────────────────────────────────────────────────────────────────

describe('AiTokenSection token list', () => {
  beforeEach(() => { vi.clearAllMocks(); mockListAiAudit.mockResolvedValue([]) })

  it('renders active tokens', async () => {
    mockListAiTokens.mockResolvedValue([ACTIVE_TOKEN])
    await setupOpen()
    await waitFor(() => {
      expect(screen.getByTestId('ai-token-list')).toBeDefined()
      expect(screen.getByTestId(`ai-token-row-${ACTIVE_TOKEN.id}`)).toBeDefined()
      expect(screen.getByText('Claude Desktop')).toBeDefined()
    })
  })

  it('shows revoke button for active token', async () => {
    mockListAiTokens.mockResolvedValue([ACTIVE_TOKEN])
    await setupOpen()
    await waitFor(() => {
      expect(screen.getByTestId(`ai-token-revoke-${ACTIVE_TOKEN.id}`)).toBeDefined()
    })
  })

  it('shows revoked badge for revoked token (EN)', async () => {
    mockListAiTokens.mockResolvedValue([REVOKED_TOKEN])
    await setupOpen('en')
    await waitFor(() => {
      expect(screen.getByTestId(`ai-token-revoked-${REVOKED_TOKEN.id}`)).toBeDefined()
      expect(screen.getByText('Revoked')).toBeDefined()
    })
  })

  it('shows revoked badge for revoked token (PT)', async () => {
    mockListAiTokens.mockResolvedValue([REVOKED_TOKEN])
    await setupOpen('pt')
    await waitFor(() => {
      expect(screen.getByText('Revogado')).toBeDefined()
    })
  })

  it('renders prefix with ellipsis', async () => {
    mockListAiTokens.mockResolvedValue([ACTIVE_TOKEN])
    await setupOpen()
    await waitFor(() => {
      expect(screen.getByText('tbt_ABCDEFGH…')).toBeDefined()
    })
  })
})

// ── Create token ──────────────────────────────────────────────────────────────

describe('AiTokenSection create token', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListAiTokens.mockResolvedValue([])
    mockListAiAudit.mockResolvedValue([])
  })

  it('submit button is disabled when name is empty', async () => {
    await setupOpen()
    await waitFor(() => {
      const btn = screen.getByTestId('ai-token-create-btn') as HTMLButtonElement
      expect(btn.disabled).toBe(true)
    })
  })

  it('submit button is enabled when name is typed', async () => {
    await setupOpen()
    const input = await screen.findByTestId('ai-token-name-input')
    await user.type(input, 'My Agent')
    const btn = screen.getByTestId('ai-token-create-btn') as HTMLButtonElement
    expect(btn.disabled).toBe(false)
  })

  it('shows token reveal after successful create', async () => {
    const createdResult = { id: 'new-tok', token: 'tbt_LONGSECRETTOKEN', prefix: 'tbt_LONGSE', scopes: ['read'] }
    mockCreateAiToken.mockResolvedValue(createdResult)
    mockListAiTokens.mockResolvedValue([])
    await setupOpen()

    const input = await screen.findByTestId('ai-token-name-input')
    await user.type(input, 'Claude Desktop')
    await user.click(screen.getByTestId('ai-token-create-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('ai-token-reveal')).toBeDefined()
      expect(screen.getByText('tbt_LONGSECRETTOKEN')).toBeDefined()
    })
  })

  it('shows EN reveal title', async () => {
    mockCreateAiToken.mockResolvedValue({ id: 't', token: 'tbt_X', prefix: 'tbt_Y', scopes: ['read'] })
    mockListAiTokens.mockResolvedValue([])
    await setupOpen('en')

    const input = await screen.findByTestId('ai-token-name-input')
    await user.type(input, 'Agent')
    await user.click(screen.getByTestId('ai-token-create-btn'))

    await waitFor(() => {
      expect(screen.getByText('Token created — copy it now')).toBeDefined()
    })
  })

  it('dismiss button hides reveal', async () => {
    mockCreateAiToken.mockResolvedValue({ id: 't', token: 'tbt_X', prefix: 'tbt_Y', scopes: ['read'] })
    mockListAiTokens.mockResolvedValue([])
    await setupOpen()

    const input = await screen.findByTestId('ai-token-name-input')
    await user.type(input, 'Agent')
    await user.click(screen.getByTestId('ai-token-create-btn'))
    await screen.findByTestId('ai-token-reveal')
    await user.click(screen.getByTestId('ai-token-reveal-dismiss'))

    await waitFor(() => {
      expect(screen.queryByTestId('ai-token-reveal')).toBeNull()
    })
  })

  it('shows create error on failure', async () => {
    mockCreateAiToken.mockRejectedValue(new AiTokenError('create_failed'))
    await setupOpen()

    const input = await screen.findByTestId('ai-token-name-input')
    await user.type(input, 'Agent')
    await user.click(screen.getByTestId('ai-token-create-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('ai-token-create-error')).toBeDefined()
    })
  })

  it('clears name input after successful create', async () => {
    mockCreateAiToken.mockResolvedValue({ id: 't', token: 'tbt_X', prefix: 'tbt_Y', scopes: ['read'] })
    mockListAiTokens.mockResolvedValue([])
    await setupOpen()

    const input = (await screen.findByTestId('ai-token-name-input')) as HTMLInputElement
    await user.type(input, 'My Agent')
    await user.click(screen.getByTestId('ai-token-create-btn'))

    await waitFor(() => {
      expect(input.value).toBe('')
    })
  })
})

// ── Revoke two-step ───────────────────────────────────────────────────────────

describe('AiTokenSection revoke two-step', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListAiTokens.mockResolvedValue([ACTIVE_TOKEN])
    mockListAiAudit.mockResolvedValue([])
    mockRevokeAiToken.mockResolvedValue(undefined)
  })

  it('shows confirm + cancel after first click', async () => {
    await setupOpen()
    const revokeBtn = await screen.findByTestId(`ai-token-revoke-${ACTIVE_TOKEN.id}`)
    await user.click(revokeBtn)

    expect(screen.getByTestId(`ai-token-revoke-confirm-${ACTIVE_TOKEN.id}`)).toBeDefined()
    expect(screen.getByTestId(`ai-token-revoke-cancel-${ACTIVE_TOKEN.id}`)).toBeDefined()
  })

  it('cancel hides confirm buttons', async () => {
    await setupOpen()
    const revokeBtn = await screen.findByTestId(`ai-token-revoke-${ACTIVE_TOKEN.id}`)
    await user.click(revokeBtn)
    await user.click(screen.getByTestId(`ai-token-revoke-cancel-${ACTIVE_TOKEN.id}`))

    await waitFor(() => {
      expect(screen.queryByTestId(`ai-token-revoke-confirm-${ACTIVE_TOKEN.id}`)).toBeNull()
      expect(screen.getByTestId(`ai-token-revoke-${ACTIVE_TOKEN.id}`)).toBeDefined()
    })
  })

  it('confirm calls revokeAiToken', async () => {
    // After revoke, return updated list
    mockListAiTokens
      .mockResolvedValueOnce([ACTIVE_TOKEN])
      .mockResolvedValue([{ ...ACTIVE_TOKEN, revokedAt: '2026-02-01T00:00:00Z' }])

    await setupOpen()
    const revokeBtn = await screen.findByTestId(`ai-token-revoke-${ACTIVE_TOKEN.id}`)
    await user.click(revokeBtn)
    await user.click(screen.getByTestId(`ai-token-revoke-confirm-${ACTIVE_TOKEN.id}`))

    await waitFor(() => {
      expect(mockRevokeAiToken).toHaveBeenCalledWith(ACTIVE_TOKEN.id)
    })
  })
})

// ── Audit log toggle ──────────────────────────────────────────────────────────

describe('AiTokenSection audit log', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListAiTokens.mockResolvedValue([])
  })

  it('audit log is hidden by default', async () => {
    mockListAiAudit.mockResolvedValue([])
    setup()
    await waitFor(() => {
      expect(screen.queryByTestId('ai-token-audit-log')).toBeNull()
    })
  })

  it('clicking audit toggle shows audit log', async () => {
    mockListAiAudit.mockResolvedValue([])
    await setupOpen()
    const toggle = await screen.findByTestId('ai-token-audit-toggle')
    await user.click(toggle)
    await waitFor(() => {
      expect(screen.getByTestId('ai-token-audit-log')).toBeDefined()
    })
  })

  it('shows EN empty state when no audit entries', async () => {
    mockListAiAudit.mockResolvedValue([])
    await setupOpen('en')
    const toggle = await screen.findByTestId('ai-token-audit-toggle')
    await user.click(toggle)
    await waitFor(() => {
      expect(screen.getByText('No recent activity.')).toBeDefined()
    })
  })

  it('shows audit entries', async () => {
    mockListAiAudit.mockResolvedValue([
      { tool: 'get_campaign', status: 'ok', createdAt: '2026-01-02T00:00:00Z' },
    ])
    await setupOpen()
    const toggle = await screen.findByTestId('ai-token-audit-toggle')
    await user.click(toggle)
    await waitFor(() => {
      expect(screen.getByTestId('ai-audit-entry-0')).toBeDefined()
      expect(screen.getByText('get_campaign')).toBeDefined()
      expect(screen.getByText('ok')).toBeDefined()
    })
  })

  it('clicking audit toggle again hides audit log', async () => {
    mockListAiAudit.mockResolvedValue([])
    await setupOpen()
    const toggle = await screen.findByTestId('ai-token-audit-toggle')
    await user.click(toggle)
    await screen.findByTestId('ai-token-audit-log')
    await user.click(toggle)
    await waitFor(() => {
      expect(screen.queryByTestId('ai-token-audit-log')).toBeNull()
    })
  })
})

// ── Connection info block ─────────────────────────────────────────────────────

describe('AiTokenSection connection info', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGatewayUrl = ''
    mockListAiTokens.mockResolvedValue([])
    mockListAiAudit.mockResolvedValue([])
  })

  it('renders the connection info block', async () => {
    setup()
    await waitFor(() => {
      expect(screen.getByTestId('ai-connect-info')).toBeDefined()
    })
  })

  it('shows EN connect title', async () => {
    setup('en')
    await waitFor(() => {
      expect(screen.getByText('How to connect')).toBeDefined()
    })
  })

  it('shows PT connect title', async () => {
    setup('pt')
    await waitFor(() => {
      expect(screen.getByText('Como conectar')).toBeDefined()
    })
  })

  it('shows resolved MCP endpoint when URL is configured', async () => {
    mockGatewayUrl = 'https://test.supabase.co/functions/v1/ai-gateway'
    setup()
    await waitFor(() => {
      expect(screen.getByTestId('ai-connect-endpoint').textContent).toBe(
        'https://test.supabase.co/functions/v1/ai-gateway/mcp'
      )
    })
  })

  it('shows placeholder when URL is not configured', async () => {
    mockGatewayUrl = ''
    setup()
    await waitFor(() => {
      expect(screen.getByTestId('ai-connect-endpoint').textContent).toBe(
        '<SUPABASE_URL>/functions/v1/ai-gateway/mcp'
      )
    })
  })

  it('placeholder does not contain the string "undefined"', async () => {
    mockGatewayUrl = ''
    setup()
    await waitFor(() => {
      expect(screen.getByTestId('ai-connect-endpoint').textContent).not.toContain('undefined')
    })
  })

  it('copy endpoint button exists', async () => {
    setup()
    await waitFor(() => {
      expect(screen.getByTestId('ai-connect-copy-endpoint-btn')).toBeDefined()
    })
  })
})

// ── Reveal snippet copy ───────────────────────────────────────────────────────

describe('AiTokenSection reveal snippet button', () => {
  const user = userEvent.setup()

  beforeEach(() => {
    vi.clearAllMocks()
    mockGatewayUrl = 'https://test.supabase.co/functions/v1/ai-gateway'
    mockListAiTokens.mockResolvedValue([])
    mockListAiAudit.mockResolvedValue([])
  })

  it('shows copy snippet button after token creation', async () => {
    mockCreateAiToken.mockResolvedValue({ id: 't', token: 'tbt_X', prefix: 'tbt_Y', scopes: ['read'] })
    setup()

    const input = await screen.findByTestId('ai-token-name-input')
    await user.type(input, 'Agent')
    await user.click(screen.getByTestId('ai-token-create-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('ai-token-copy-snippet-btn')).toBeDefined()
    })
  })

  it('reveal block shows resolved endpoint', async () => {
    mockCreateAiToken.mockResolvedValue({ id: 't', token: 'tbt_SECRET', prefix: 'tbt_Y', scopes: ['read'] })
    setup('en')

    const input = await screen.findByTestId('ai-token-name-input')
    await user.type(input, 'Agent')
    await user.click(screen.getByTestId('ai-token-create-btn'))

    await waitFor(() => {
      const revealEl = screen.getByTestId('ai-token-reveal')
      expect(revealEl.textContent).toContain('https://test.supabase.co/functions/v1/ai-gateway/mcp')
    })
  })
})
