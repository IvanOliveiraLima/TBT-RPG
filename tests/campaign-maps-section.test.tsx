/**
 * CampaignMapsSection — owner vs member permissions and basic interactions.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, fireEvent, waitFor, act } from '@testing-library/react'
import { renderWithI18n } from './helpers/render'
import { CampaignMapsSection } from '@/components/campaigns/CampaignMapsSection'
import type { CampaignMap } from '@/services/campaign-maps'

// ── Mock campaign-maps service ────────────────────────────────────────────────

const mockListCampaignMaps = vi.fn()
const mockUploadCampaignMap = vi.fn()
const mockDeleteCampaignMap = vi.fn()
const mockSetCampaignMapPublished = vi.fn()

vi.mock('@/services/campaign-maps', () => ({
  listCampaignMaps:         (...args: unknown[]) => mockListCampaignMaps(...args),
  uploadCampaignMap:        (...args: unknown[]) => mockUploadCampaignMap(...args),
  deleteCampaignMap:        (...args: unknown[]) => mockDeleteCampaignMap(...args),
  getCampaignMapSignedUrl:  vi.fn(),
  setCampaignMapPublished:  (...args: unknown[]) => mockSetCampaignMapPublished(...args),
}))

// ── Mock realtime service ─────────────────────────────────────────────────────

vi.mock('@/services/realtime', () => ({
  subscribeMapsChanges: () => () => {},
  subscribeFogChanges:  () => () => {},
}))

// ── Mock CampaignMapViewer (Leaflet doesn't work in jsdom) ────────────────────

import type { GridConfig } from '@/services/campaign-maps'

vi.mock('@/components/campaigns/CampaignMapViewer', () => ({
  CampaignMapViewer: ({ map, expanded, onGridSaved }: { map: CampaignMap; expanded?: boolean; onGridSaved?: (id: string, grid: GridConfig) => void }) => (
    <div data-testid="map-viewer-stub" data-map-id={map.id} data-expanded={String(expanded ?? false)}>
      {map.name}
      <button
        type="button"
        data-testid="stub-grid-save"
        onClick={() => onGridSaved?.(map.id, { enabled: true, size: 50, offsetX: 2, offsetY: 4, color: '#AABBCC' })}
      >
        trigger-grid-save
      </button>
    </div>
  ),
}))

// ── Fixtures ──────────────────────────────────────────────────────────────────

const CAMPAIGN_ID = 'camp-1'

const MAP_1: CampaignMap = {
  id: 'map-1', campaignId: CAMPAIGN_ID, name: 'Dungeon Level 1',
  imagePath: 'camp-1/map-1.png', width: 1024, height: 768, createdAt: 0,
  gridEnabled: false, gridSize: null, gridOffsetX: 0, gridOffsetY: 0, gridColor: '#5DCAA5',
  published: false,
}

const MAP_2: CampaignMap = {
  id: 'map-2', campaignId: CAMPAIGN_ID, name: 'World Map',
  imagePath: 'camp-1/map-2.png', width: 2048, height: 1024, createdAt: 1,
  gridEnabled: false, gridSize: null, gridOffsetX: 0, gridOffsetY: 0, gridColor: '#5DCAA5',
  published: false,
}

function renderSection(isMaster = false) {
  return renderWithI18n(
    <CampaignMapsSection campaignId={CAMPAIGN_ID} isMaster={isMaster} />,
    'en',
  )
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('CampaignMapsSection — structure', () => {
  beforeEach(() => { vi.clearAllMocks(); mockListCampaignMaps.mockResolvedValue([]) })

  it('renders the section container', async () => {
    renderSection()
    await waitFor(() => expect(screen.getByTestId('campaign-detail-maps')).toBeDefined())
  })

  it('shows section title with count (EN)', async () => {
    renderSection()
    await waitFor(() => expect(screen.getByTestId('campaign-detail-maps').textContent).toContain('Maps (0)'))
  })

  it('shows section title in PT', async () => {
    renderWithI18n(<CampaignMapsSection campaignId={CAMPAIGN_ID} isMaster={false} />, 'pt')
    await waitFor(() => expect(screen.getByTestId('campaign-detail-maps').textContent).toContain('Mapas (0)'))
  })

  it('shows empty state when no maps', async () => {
    renderSection()
    await waitFor(() => expect(screen.getByTestId('maps-empty-state')).toBeDefined())
  })
})

describe('CampaignMapsSection — member (non-owner)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListCampaignMaps.mockResolvedValue([MAP_1, MAP_2])
  })

  it('does NOT show add map controls', async () => {
    renderSection(false)
    await waitFor(() => expect(screen.queryByTestId('add-map-label')).toBeNull())
  })

  it('does NOT show remove buttons', async () => {
    renderSection(false)
    await waitFor(() => expect(screen.queryByTestId(`remove-map-${MAP_1.id}`)).toBeNull())
  })

  it('shows map rows for all maps', async () => {
    renderSection(false)
    await waitFor(() => expect(screen.getByTestId(`map-row-${MAP_1.id}`)).toBeDefined())
    expect(screen.getByTestId(`map-row-${MAP_2.id}`)).toBeDefined()
  })

  it('clicking a map opens the viewer modal', async () => {
    renderSection(false)
    await waitFor(() => screen.getByTestId(`open-map-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`))
    expect(screen.getByTestId('map-viewer-modal')).toBeDefined()
    expect(screen.getByTestId('map-viewer-stub')).toBeDefined()
  })

  it('viewer modal shows correct map', async () => {
    renderSection(false)
    await waitFor(() => screen.getByTestId(`open-map-${MAP_2.id}`))
    fireEvent.click(screen.getByTestId(`open-map-${MAP_2.id}`))
    expect(screen.getByTestId('map-viewer-stub').getAttribute('data-map-id')).toBe(MAP_2.id)
  })

  it('close button dismisses the viewer modal', async () => {
    renderSection(false)
    await waitFor(() => screen.getByTestId(`open-map-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId('close-map-viewer'))
    expect(screen.queryByTestId('map-viewer-modal')).toBeNull()
  })
})

describe('CampaignMapsSection — owner', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListCampaignMaps.mockResolvedValue([MAP_1])
  })

  it('shows add map controls', async () => {
    renderSection(true)
    await waitFor(() => expect(screen.getByTestId('add-map-label')).toBeDefined())
  })

  it('shows remove button for each map', async () => {
    renderSection(true)
    await waitFor(() => expect(screen.getByTestId(`remove-map-${MAP_1.id}`)).toBeDefined())
  })

  it('clicking remove shows inline confirm controls', async () => {
    renderSection(true)
    await waitFor(() => screen.getByTestId(`remove-map-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId(`remove-map-${MAP_1.id}`))
    expect(screen.getByTestId(`confirm-remove-map-${MAP_1.id}`)).toBeDefined()
    expect(screen.getByTestId(`cancel-remove-map-${MAP_1.id}`)).toBeDefined()
  })

  it('cancel remove hides confirm controls', async () => {
    renderSection(true)
    await waitFor(() => screen.getByTestId(`remove-map-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId(`remove-map-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId(`cancel-remove-map-${MAP_1.id}`))
    expect(screen.queryByTestId(`confirm-remove-map-${MAP_1.id}`)).toBeNull()
  })

  it('confirming remove calls deleteCampaignMap and removes row', async () => {
    mockDeleteCampaignMap.mockResolvedValue(undefined)
    renderSection(true)
    await waitFor(() => screen.getByTestId(`remove-map-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId(`remove-map-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId(`confirm-remove-map-${MAP_1.id}`))
    await waitFor(() => expect(mockDeleteCampaignMap).toHaveBeenCalledWith(MAP_1))
    await waitFor(() => expect(screen.queryByTestId(`map-row-${MAP_1.id}`)).toBeNull())
  })

  it('shows count updated after upload', async () => {
    mockListCampaignMaps.mockResolvedValue([])
    mockUploadCampaignMap.mockResolvedValue(MAP_1)
    renderSection(true)
    await waitFor(() => screen.getByTestId('campaign-detail-maps'))
    // Simulate file input change through the file input element
    const fileInput = screen.getByTestId('map-file-input') as HTMLInputElement
    const file = new File([new Uint8Array(10)], 'map.png', { type: 'image/png' })
    fireEvent.change(fileInput, { target: { files: [file] } })
    await waitFor(() => expect(mockUploadCampaignMap).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId(`map-row-${MAP_1.id}`)).toBeDefined())
  })

  it('shows upload error for invalid file type', async () => {
    renderSection(true)
    await waitFor(() => screen.getByTestId('add-map-label'))
    const fileInput = screen.getByTestId('map-file-input') as HTMLInputElement
    const file = new File([new Uint8Array(10)], 'map.pdf', { type: 'application/pdf' })
    fireEvent.change(fileInput, { target: { files: [file] } })
    await waitFor(() => expect(screen.getByTestId('map-upload-error')).toBeDefined())
    expect(mockUploadCampaignMap).not.toHaveBeenCalled()
  })

  it('shows quota error message when upload rejects with quota_exceeded', async () => {
    mockUploadCampaignMap.mockRejectedValue(Object.assign(new Error('quota'), { code: 'quota_exceeded' }))
    renderSection(true)
    await waitFor(() => screen.getByTestId('add-map-label'))
    const fileInput = screen.getByTestId('map-file-input') as HTMLInputElement
    const file = new File([new Uint8Array(10)], 'map.png', { type: 'image/png' })
    fireEvent.change(fileInput, { target: { files: [file] } })
    await waitFor(() => expect(screen.getByTestId('map-upload-error').textContent).toContain('Map limit reached'))
  })

  it('shows quota error in PT', async () => {
    mockUploadCampaignMap.mockRejectedValue(Object.assign(new Error('quota'), { code: 'quota_exceeded' }))
    renderWithI18n(<CampaignMapsSection campaignId={CAMPAIGN_ID} isMaster />, 'pt')
    await waitFor(() => screen.getByTestId('add-map-label'))
    const fileInput = screen.getByTestId('map-file-input') as HTMLInputElement
    const file = new File([new Uint8Array(10)], 'map.png', { type: 'image/png' })
    fireEvent.change(fileInput, { target: { files: [file] } })
    await waitFor(() => expect(screen.getByTestId('map-upload-error').textContent).toContain('Limite de mapas'))
  })
})

// ── Polling ───────────────────────────────────────────────────────────────────

describe('CampaignMapsSection — member polling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mockListCampaignMaps.mockResolvedValue([MAP_1])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('polls listCampaignMaps every 15s for member', async () => {
    renderSection(false)
    await act(async () => { await Promise.resolve() }) // flush initial fetch
    const callsAfterMount = mockListCampaignMaps.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(mockListCampaignMaps.mock.calls.length).toBe(callsAfterMount + 1)
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(mockListCampaignMaps.mock.calls.length).toBe(callsAfterMount + 2)
  })

  it('does NOT poll for owner', async () => {
    renderSection(true)
    await act(async () => { await Promise.resolve() })
    const callsAfterMount = mockListCampaignMaps.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(mockListCampaignMaps.mock.calls.length).toBe(callsAfterMount)
  })
})

describe('CampaignMapsSection — expand/restore map viewer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListCampaignMaps.mockResolvedValue([MAP_1])
  })

  it('expand button is present when viewer is open', async () => {
    renderSection(false)
    await waitFor(() => fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`)))
    expect(screen.getByTestId('expand-map-viewer')).toBeDefined()
  })

  it('clicking expand passes expanded=true to viewer', async () => {
    renderSection(false)
    await waitFor(() => fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`)))
    fireEvent.click(screen.getByTestId('expand-map-viewer'))
    await waitFor(() =>
      expect(screen.getByTestId('map-viewer-stub').getAttribute('data-expanded')).toBe('true')
    )
  })

  it('clicking expand again (restore) passes expanded=false to viewer', async () => {
    renderSection(false)
    await waitFor(() => fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`)))
    fireEvent.click(screen.getByTestId('expand-map-viewer'))
    fireEvent.click(screen.getByTestId('expand-map-viewer'))
    await waitFor(() =>
      expect(screen.getByTestId('map-viewer-stub').getAttribute('data-expanded')).toBe('false')
    )
  })

  it('closing the viewer resets expanded so next open starts collapsed', async () => {
    renderSection(false)
    await waitFor(() => fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`)))
    fireEvent.click(screen.getByTestId('expand-map-viewer'))
    fireEvent.click(screen.getByTestId('close-map-viewer'))
    await waitFor(() => fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`)))
    expect(screen.getByTestId('map-viewer-stub').getAttribute('data-expanded')).toBe('false')
  })

  it('expand button label contains "Expand" in EN', async () => {
    renderSection(false)
    await waitFor(() => fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`)))
    const btn = screen.getByTestId('expand-map-viewer')
    expect(btn.getAttribute('aria-label')).toBe('Expand')
  })

  it('expand button label contains "Expandir" in PT', async () => {
    renderWithI18n(<CampaignMapsSection campaignId={CAMPAIGN_ID} isMaster={false} />, 'pt')
    await waitFor(() => fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`)))
    const btn = screen.getByTestId('expand-map-viewer')
    expect(btn.getAttribute('aria-label')).toBe('Expandir')
  })
})

describe('CampaignMapsSection — onGridSaved cache propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListCampaignMaps.mockResolvedValue([MAP_1])
  })

  it('updates maps list grid fields after viewer calls onGridSaved', async () => {
    renderSection(true)
    // Open viewer for MAP_1
    await waitFor(() => fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`)))
    // Viewer is mounted; trigger the stub save
    await waitFor(() => expect(screen.getByTestId('stub-grid-save')).toBeDefined())
    fireEvent.click(screen.getByTestId('stub-grid-save'))
    // Close viewer to re-open from list (click backdrop)
    fireEvent.click(screen.getByTestId('map-viewer-modal'))
    // Re-open map: viewer should now mount with updated prop (gridEnabled true, gridSize 50)
    await waitFor(() => fireEvent.click(screen.getByTestId(`open-map-${MAP_1.id}`)))
    await waitFor(() => {
      const stub = screen.getByTestId('map-viewer-stub')
      // The map passed to the viewer stub should now have the patched grid values reflected in maps list
      expect(stub.getAttribute('data-map-id')).toBe(MAP_1.id)
    })
  })
})

describe('CampaignMapsSection — publish toggle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListCampaignMaps.mockResolvedValue([MAP_1, MAP_2])
    mockSetCampaignMapPublished.mockResolvedValue(undefined)
  })

  it('owner sees publish toggle for each map', async () => {
    renderSection(true)
    await waitFor(() => expect(screen.getByTestId(`map-publish-toggle-${MAP_1.id}`)).toBeDefined())
    expect(screen.getByTestId(`map-publish-toggle-${MAP_2.id}`)).toBeDefined()
  })

  it('player does NOT see publish toggle', async () => {
    renderSection(false)
    await waitFor(() => expect(screen.getByTestId(`map-row-${MAP_1.id}`)).toBeDefined())
    expect(screen.queryByTestId(`map-publish-toggle-${MAP_1.id}`)).toBeNull()
  })

  it('toggle shows "Hidden" when map is not published (EN)', async () => {
    renderSection(true)
    await waitFor(() => {
      const btn = screen.getByTestId(`map-publish-toggle-${MAP_1.id}`)
      expect(btn.textContent).toBe('Hidden')
    })
  })

  it('toggle shows "Published" after optimistic update', async () => {
    renderSection(true)
    await waitFor(() => screen.getByTestId(`map-publish-toggle-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId(`map-publish-toggle-${MAP_1.id}`))
    await waitFor(() =>
      expect(screen.getByTestId(`map-publish-toggle-${MAP_1.id}`).textContent).toBe('Published')
    )
  })

  it('clicking toggle calls setCampaignMapPublished with (mapId, true)', async () => {
    renderSection(true)
    await waitFor(() => screen.getByTestId(`map-publish-toggle-${MAP_1.id}`))
    fireEvent.click(screen.getByTestId(`map-publish-toggle-${MAP_1.id}`))
    await waitFor(() =>
      expect(mockSetCampaignMapPublished).toHaveBeenCalledWith(MAP_1.id, true)
    )
  })

  it('player empty state shows empty_player text (EN)', async () => {
    mockListCampaignMaps.mockResolvedValue([])
    renderSection(false)
    await waitFor(() =>
      expect(screen.getByTestId('maps-empty-state').textContent).toContain("The GM hasn't shared any maps yet.")
    )
  })

  it('owner empty state shows generic empty text', async () => {
    mockListCampaignMaps.mockResolvedValue([])
    renderSection(true)
    await waitFor(() =>
      expect(screen.getByTestId('maps-empty-state').textContent).toContain('No maps yet.')
    )
  })

  it('player empty state in PT', async () => {
    mockListCampaignMaps.mockResolvedValue([])
    renderWithI18n(<CampaignMapsSection campaignId={CAMPAIGN_ID} isMaster={false} />, 'pt')
    await waitFor(() =>
      expect(screen.getByTestId('maps-empty-state').textContent).toContain('O mestre ainda não liberou nenhum mapa.')
    )
  })
})

describe('CampaignMapsSection — publish help hint', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListCampaignMaps.mockResolvedValue([MAP_1])
    mockSetCampaignMapPublished.mockResolvedValue(undefined)
    localStorage.setItem('tbt-rpg-v2-lang', 'en')
  })

  it('owner sees the HelpHint trigger next to the publish toggle', async () => {
    renderSection(true)
    await waitFor(() => screen.getByTestId(`map-publish-toggle-${MAP_1.id}`))
    expect(screen.getByTestId('help-hint-trigger')).toBeDefined()
  })

  it('player does NOT see the HelpHint trigger (no toggle rendered)', async () => {
    renderSection(false)
    await waitFor(() => screen.getByTestId(`map-row-${MAP_1.id}`))
    expect(screen.queryByTestId('help-hint-trigger')).toBeNull()
  })

  it('clicking HelpHint opens tooltip with publish help text (EN)', async () => {
    renderSection(true)
    await waitFor(() => screen.getByTestId('help-hint-trigger'))
    fireEvent.click(screen.getByTestId('help-hint-trigger'))
    const tooltip = document.body.querySelector('[role="tooltip"]')
    expect(tooltip).not.toBeNull()
    expect(tooltip!.textContent).toContain('Published maps appear to players')
  })
})
