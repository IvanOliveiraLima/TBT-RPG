/**
 * CampaignMapViewer — Leaflet CRS.Simple image viewer with pan/zoom, map markers, and tokens.
 * Shows a signed URL of a campaign map image inside a full-bounds ImageOverlay.
 * Owner can add/rename/remove markers (click-to-add), place/drag/edit/remove tokens (button add).
 * Members see markers and tokens (read-only); tokens update via 5 s polling.
 * Meant to be rendered inside a modal that defines the container height.
 */

import { useCallback, useEffect, useState, useMemo, useRef } from 'react'
import type React from 'react'
import { useIsMobile } from '@/hooks/useIsMobile'
import { MapContainer, ImageOverlay, Marker, Popup, useMap, useMapEvents, SVGOverlay } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { useTranslation } from '@/i18n'
import { getCampaignMapSignedUrl, updateCampaignMapGrid } from '@/services/campaign-maps'
import type { CampaignMap, GridConfig } from '@/services/campaign-maps'
import {
  listMapMarkers,
  createMapMarker,
  updateMapMarkerLabel,
  deleteMapMarker,
} from '@/services/campaign-map-markers'
import type { CampaignMapMarker } from '@/services/campaign-map-markers'
import {
  listMapTokens,
  createMapToken,
  updateMapToken,
  deleteMapToken,
  uploadTokenImage,
  uploadTokenImageBlob,
  getTokenImageSignedUrl,
  removeTokenImage,
  setTokenImageFromCharacterPortrait,
} from '@/services/campaign-map-tokens'
import type { CampaignMapToken, TokenPatch } from '@/services/campaign-map-tokens'
import {
  listTokenPresets,
  getTokenPresetImageSignedUrl,
} from '@/services/campaign-token-presets'
import type { CampaignTokenPreset } from '@/services/campaign-token-presets'
import { listCampaignCharacters } from '@/services/campaign-characters'
import { fetchCampaignCharacterImages, fetchLinkedCharactersDetails } from '@/services/campaign-view'
import { subscribeCharacterChanges, subscribeTokenChanges, subscribeAreaChanges, subscribeFogChanges } from '@/services/realtime'
import { getInitiative, saveInitiative } from '@/services/campaign-initiative'
import { getAutoInitiative, updateAutoInitiative } from '@/services/campaign'
import { CampaignInitiativePanel } from '@/components/campaigns/CampaignInitiativePanel'
import { emptyTracker, sortCombatants } from '@/domain/initiative'
import type { InitiativeTracker } from '@/domain/initiative'
import { snapToGrid } from '@/utils/snap-to-grid'
import { tokenDiameterPx } from '@/utils/token-size'
import { shortenTokenLabel } from '@/utils/token-label'
import { getMapFog, saveMapFog } from '@/services/campaign-map-fog'
import type { CampaignMapFog } from '@/services/campaign-map-fog'
import { pointToCell, allCells, cellKey } from '@/utils/fog-cells'
import { CONDITION_KEYS, CONDITION_COLOR } from '@/domain/conditions'
import type { ConditionKey } from '@/domain/conditions'
import {
  listMapAreas,
  createMapArea,
  deleteMapArea,
  clearMapAreas,
  updateMapArea,
} from '@/services/campaign-map-areas'
import type { CampaignMapArea } from '@/services/campaign-map-areas'
import { hitTestArea, translateArea, areaHandles, resizeArea, hitTestHandle, type AreaHandleKind } from '@/domain/area-geometry'
import { HelpHint } from '@/components/HelpHint'
import { DicePanel } from '@/components/dice/DicePanel'
import { CampaignRollLog } from '@/components/campaigns/CampaignRollLog'

const T = {
  bg:          '#15121C',
  textMuted:   '#7A7788',
  textPrimary: '#F4EFE0',
  danger:      '#E24B4A',
  accent:      '#5B3FA8',
  sans:        "'Inter', system-ui, sans-serif",
} as const

const MAP_POLL_MS                = 15_000
const TOKEN_POLL_MS              = 5_000
const FOG_POLL_MS                = 5_000
const INITIATIVE_EDIT_GRACE_MS   = 4_000
const LINKED_HP_ACTIVE_POLL_MS   = 30_000
const LINKED_HP_INACTIVE_POLL_MS = 10_000

const PIN_ICON_HTML =
  '<svg width="22" height="22" viewBox="0 0 24 24" fill="#5DCAA5" stroke="#15121C" stroke-width="1.5">' +
  '<path d="M12 2C8 2 5 5 5 9c0 5 7 13 7 13s7-8 7-13c0-4-3-7-7-7z"/>' +
  '<circle cx="12" cy="9" r="2.5" fill="#15121C"/>' +
  '</svg>'

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Given a base label and current tokens on the map, compute the label for the new token
 *  (with numbering) and, if a pure-name collision exists, the id and new label of the
 *  existing token that must be renamed to "{base} 1". */
function autoNumberLabel(
  base: string,
  existing: Array<{ id: string; label: string }>,
): { renamedId: string | null; renamedLabel: string | null; newLabel: string } {
  const trimBase = base.trim()
  if (!trimBase) return { renamedId: null, renamedLabel: null, newLabel: base }
  const familyRe = new RegExp(`^${escapeRegex(trimBase)}(\\s+\\d+)?$`, 'i')
  const family = existing.filter(t => familyRe.test(t.label.trim()))
  if (family.length === 0) return { renamedId: null, renamedLabel: null, newLabel: trimBase }

  const pure = family.find(t => !/\s+\d+$/.test(t.label.trim()))
  if (pure) {
    const usedNums = new Set<number>([1])
    for (const t of family) {
      if (t.id === pure.id) continue
      const m = t.label.trim().match(/\s+(\d+)$/)
      if (m) usedNums.add(parseInt(m[1]!, 10))
    }
    let next = 2
    while (usedNums.has(next)) next++
    return { renamedId: pure.id, renamedLabel: `${trimBase} 1`, newLabel: `${trimBase} ${next}` }
  }

  const maxNum = family.reduce((mx, t) => {
    const m = t.label.trim().match(/\s+(\d+)$/)
    return m ? Math.max(mx, parseInt(m[1]!, 10)) : mx
  }, 0)
  return { renamedId: null, renamedLabel: null, newLabel: `${trimBase} ${maxNum + 1}` }
}

// Module-level icon cache — keyed by (imageUrl|color, diameter-in-px, conditions, label)
const TOKEN_ICON_CACHE = new Map<string, L.DivIcon>()

const CHIP_H = 14   // px — height of one chip row below the disc
const CHIP_GAP = 2  // px — gap between chip row and disc
const MAX_CHIPS = 3 // show at most this many condition abbr chips; the rest become "+N"

function getTokenIcon(
  color: string,
  sizeCells: number,
  cellImageUnits: number | null,
  pxPerUnit: number,
  imageUrl?: string | null,
  chips?: Array<{ abbr: string; color: string }>,
  label?: string,
): L.DivIcon {
  const d = Math.round(tokenDiameterPx(sizeCells, cellImageUnits, pxPerUnit))
  const condKey = chips && chips.length > 0 ? chips.map(c => c.abbr).join(',') : ''
  // CRITICAL: image AND color both affect the rendering (color paints the ring even when
  // there's an image), and label is drawn on the disc — all three belong in the key.
  const key = `${imageUrl ?? ''}-${color}-${d}-${condKey}-${label ?? ''}`
  const cached = TOKEN_ICON_CACHE.get(key)
  if (cached) return cached

  const ring = 2
  const inner = imageUrl
    ? `background-image:url('${imageUrl}');background-size:cover;background-position:center;`
    : `background:${color};`
  const border = imageUrl
    ? `border:${ring}px solid ${color};`
    : `border:${ring}px solid rgba(255,255,255,0.7);`

  // No-image tokens: draw label text centered on the disc
  const labelOnDisc = !imageUrl && label
    ? `<span style="font-size:${Math.max(9, Math.round(d * 0.42))}px;font-weight:700;color:#fff;text-shadow:0 1px 3px rgba(0,0,0,0.7);pointer-events:none;user-select:none;line-height:1;">${shortenTokenLabel(label, 4)}</span>`
    : ''
  const discFlex = !imageUrl && label ? ';display:flex;align-items:center;justify-content:center;' : ''

  // Image tokens: render label as a chip in the chip row (before condition chips)
  const labelChipHtml = imageUrl && label
    ? `<span style="background:#2A1F3D;color:#F4EFE0;font-size:${Math.max(8, Math.round(d * 0.3))}px;font-weight:700;padding:1px 3px;border-radius:3px;line-height:${CHIP_H}px;white-space:nowrap;">${shortenTokenLabel(label, 7)}</span>`
    : ''

  let condChipHtml = ''
  if (chips && chips.length > 0) {
    const visible = chips.slice(0, MAX_CHIPS)
    const overflow = chips.length - MAX_CHIPS
    const chipSpans = visible.map(c =>
      `<span style="background:${c.color};color:#fff;font-size:9px;font-weight:700;padding:1px 3px;border-radius:3px;line-height:${CHIP_H}px;white-space:nowrap;">${c.abbr}</span>`
    ).join('')
    const overflowSpan = overflow > 0
      ? `<span style="background:#374151;color:#fff;font-size:9px;font-weight:700;padding:1px 3px;border-radius:3px;line-height:${CHIP_H}px;white-space:nowrap;">+${overflow}</span>`
      : ''
    condChipHtml = chipSpans + overflowSpan
  }

  const hasChips = !!labelChipHtml || !!condChipHtml
  const chipHtml = hasChips
    ? `<div style="display:flex;gap:2px;justify-content:center;flex-wrap:nowrap;margin-top:${CHIP_GAP}px;max-width:${d + 16}px;">${labelChipHtml}${condChipHtml}</div>`
    : ''

  const totalH = hasChips ? d + CHIP_GAP + CHIP_H : d
  const icon = L.divIcon({
    className: 'tbt-token',
    html: `<div style="display:inline-block;"><div style="width:${d}px;height:${d}px;border-radius:50%;${inner}${border}box-sizing:border-box${discFlex}">${labelOnDisc}</div>${chipHtml}</div>`,
    iconSize: [d, totalH],
    iconAnchor: [d / 2, d / 2],
    popupAnchor: [0, -d / 2],
  })
  TOKEN_ICON_CACHE.set(key, icon)
  return icon
}

// Inner component — captures map click events for owner flows.
// onDblClick: create marker (blocked while a preset is armed).
// onSingleClick: place preset token (only fires while a preset is armed).
function MapClickHandler({
  onDblClick,
  onSingleClick,
}: {
  onDblClick?: (latlng: L.LatLng) => void
  onSingleClick?: (latlng: L.LatLng) => void
}) {
  useMapEvents({
    click:    e => onSingleClick?.(e.latlng),
    dblclick: e => onDblClick?.(e.latlng),
  })
  return null
}

// Inner component — sets crosshair cursor on the Leaflet container while a preset is armed.
function ArmedCursorEffect({ armed }: { armed: boolean }) {
  const leafletMap = useMap()
  useEffect(() => {
    const container = leafletMap.getContainer()
    container.style.cursor = armed ? 'crosshair' : ''
  }, [armed, leafletMap])
  return null
}

// Inner component — tracks px-per-image-unit scale, updating on zoomend
function ZoomScaleTracker({ onScale }: { onScale: (pxPerUnit: number) => void }) {
  const map = useMap()
  useEffect(() => {
    const update = () => {
      const a = map.latLngToLayerPoint([0, 0])
      const b = map.latLngToLayerPoint([0, 1]) // +1 lng = +1 image unit in x
      onScale(Math.abs(b.x - a.x))
    }
    update() // initial
    map.on('zoomend', update)
    return () => { map.off('zoomend', update) }
  }, [map, onScale])
  return null
}

// Inner component — handles fog painting via drag; disables pan and sets crosshair cursor in fogMode.
// Uses native Pointer Events (pointerdown/pointermove/pointerup) on the map container so drag-paint
// works on touch devices as well as mouse (useMapEvents mousemove doesn't fire on touch).
function FogInteraction({
  fogMode,
  onPaint,
  onCommit,
}: {
  fogMode: boolean
  onPaint: (latlng: L.LatLng) => void
  onCommit: () => void
}) {
  const leafletMap = useMap()

  useEffect(() => {
    const container = leafletMap.getContainer()
    if (!fogMode) {
      leafletMap.dragging.enable()
      container.style.cursor = ''
      container.style.touchAction = ''
      return
    }
    leafletMap.dragging.disable()
    container.style.cursor = 'crosshair'
    container.style.touchAction = 'none'
    let painting = false
    const down = (e: Event) => {
      const pe = e as PointerEvent
      if ((pe.target as HTMLElement).closest('button, input, select, label')) return
      painting = true
      try { container.setPointerCapture(pe.pointerId) } catch { /* noop */ }
      onPaint(leafletMap.mouseEventToLatLng(pe as unknown as MouseEvent))
    }
    const move = (e: Event) => {
      if (painting) onPaint(leafletMap.mouseEventToLatLng(e as unknown as MouseEvent))
    }
    const end = () => { if (painting) { painting = false; onCommit() } }
    container.addEventListener('pointerdown', down)
    container.addEventListener('pointermove', move)
    container.addEventListener('pointerup', end)
    container.addEventListener('pointercancel', end)
    return () => {
      container.removeEventListener('pointerdown', down)
      container.removeEventListener('pointermove', move)
      container.removeEventListener('pointerup', end)
      container.removeEventListener('pointercancel', end)
      leafletMap.dragging.enable()
      container.style.cursor = ''
      container.style.touchAction = ''
    }
  }, [fogMode, leafletMap, onPaint, onCommit])

  return null
}

// Inner component — handles area drawing via drag; disables pan and sets crosshair in areaMode.
// onStart(latlng) called on pointerdown, onMove(latlng) on pointermove, onEnd() on pointerup.
function AreaInteraction({
  areaMode,
  onStart,
  onMove,
  onEnd,
  selectedId,
  areasRef,
  mapHeight,
  pxPerUnit,
}: {
  areaMode: boolean
  onStart: (latlng: L.LatLng) => void
  onMove:  (latlng: L.LatLng) => void
  onEnd:   () => void
  selectedId: string | null
  areasRef: React.MutableRefObject<CampaignMapArea[]>
  mapHeight: number
  pxPerUnit: number
}) {
  const leafletMap = useMap()

  useEffect(() => {
    const container = leafletMap.getContainer()
    if (!areaMode) {
      leafletMap.dragging.enable()
      container.style.cursor = ''
      container.style.touchAction = ''
      return
    }
    leafletMap.dragging.disable()
    container.style.cursor = 'crosshair'
    container.style.touchAction = 'none'
    let dragging = false
    const down = (e: Event) => {
      const pe = e as PointerEvent
      if ((pe.target as HTMLElement).closest('button, input, select, label')) return
      // If the pointer lands on a handle of the selected area, defer to AreaEditInteraction (resize).
      if (selectedId) {
        const sel = areasRef.current.find(a => a.id === selectedId)
        if (sel) {
          const ll = leafletMap.mouseEventToLatLng(pe as unknown as MouseEvent)
          const hitR = 12 / (pxPerUnit || 1)
          if (hitTestHandle(sel, ll.lng, mapHeight - ll.lat, hitR)) return
        }
      }
      dragging = true
      try { container.setPointerCapture(pe.pointerId) } catch { /* noop */ }
      onStart(leafletMap.mouseEventToLatLng(pe as unknown as MouseEvent))
    }
    const move = (e: Event) => {
      if (dragging) onMove(leafletMap.mouseEventToLatLng(e as unknown as MouseEvent))
    }
    const end = () => { if (dragging) { dragging = false; onEnd() } }
    container.addEventListener('pointerdown', down)
    container.addEventListener('pointermove', move)
    container.addEventListener('pointerup', end)
    container.addEventListener('pointercancel', end)
    return () => {
      container.removeEventListener('pointerdown', down)
      container.removeEventListener('pointermove', move)
      container.removeEventListener('pointerup', end)
      container.removeEventListener('pointercancel', end)
      leafletMap.dragging.enable()
      container.style.cursor = ''
      container.style.touchAction = ''
    }
  }, [areaMode, leafletMap, onStart, onMove, onEnd, selectedId, areasRef, mapHeight, pxPerUnit])

  return null
}

// Inner component — handles ruler measurement via drag; disables pan and sets crosshair in rulerMode.
// onStart(latlng) called on pointerdown, onMove(latlng) on pointermove, onEnd() on pointerup.
function RulerDragHandler({
  rulerMode,
  onStart,
  onMove,
  onEnd,
}: {
  rulerMode: boolean
  onStart: (latlng: L.LatLng) => void
  onMove:  (latlng: L.LatLng) => void
  onEnd:   () => void
}) {
  const leafletMap = useMap()

  useEffect(() => {
    const container = leafletMap.getContainer()
    if (!rulerMode) {
      leafletMap.dragging.enable()
      container.style.cursor = ''
      container.style.touchAction = ''
      return
    }
    leafletMap.dragging.disable()
    container.style.cursor = 'crosshair'
    container.style.touchAction = 'none'
    let dragging = false
    const down = (e: Event) => {
      const pe = e as PointerEvent
      if ((pe.target as HTMLElement).closest('button, input, select, label')) return
      dragging = true
      try { container.setPointerCapture(pe.pointerId) } catch { /* noop */ }
      onStart(leafletMap.mouseEventToLatLng(pe as unknown as MouseEvent))
    }
    const move = (e: Event) => {
      if (dragging) onMove(leafletMap.mouseEventToLatLng(e as unknown as MouseEvent))
    }
    const end = () => { if (dragging) { dragging = false; onEnd() } }
    container.addEventListener('pointerdown', down)
    container.addEventListener('pointermove', move)
    container.addEventListener('pointerup', end)
    container.addEventListener('pointercancel', end)
    return () => {
      container.removeEventListener('pointerdown', down)
      container.removeEventListener('pointermove', move)
      container.removeEventListener('pointerup', end)
      container.removeEventListener('pointercancel', end)
      leafletMap.dragging.enable()
      container.style.cursor = ''
      container.style.touchAction = ''
    }
  }, [rulerMode, leafletMap, onStart, onMove, onEnd])

  return null
}

// Inner component — handles area move drag for the selected area (master, outside draw mode).
// Active only when an area is selected from the list. Tokens and UI have priority.
// Pan is disabled ONLY when a drag starts on the selected area.
function AreaEditInteraction({
  active,
  selectedId,
  mapHeight,
  lineWidth,
  pxPerUnit,
  areasRef,
  allowMove,
  onDraftSet,
  onCommit,
}: {
  active: boolean
  selectedId: string | null
  mapHeight: number
  lineWidth: number
  pxPerUnit: number
  areasRef: React.MutableRefObject<CampaignMapArea[]>
  allowMove: boolean
  onDraftSet: (id: string, coords: { x?: number; y?: number; radius?: number; x2?: number | null; y2?: number | null }) => void
  onCommit: (id: string) => void
}) {
  const leafletMap = useMap()
  useEffect(() => {
    if (!active || !selectedId) return
    const container = leafletMap.getContainer()
    const toVB = (e: PointerEvent) => {
      const ll = leafletMap.mouseEventToLatLng(e as unknown as MouseEvent)
      return { x: ll.lng, y: mapHeight - ll.lat }
    }
    let drag: { mode: 'move' | 'resize'; kind?: AreaHandleKind; startX: number; startY: number; orig: CampaignMapArea } | null = null
    let moved = false
    const down = (e: Event) => {
      const pe = e as PointerEvent
      const tgt = pe.target as HTMLElement
      // Tokens and UI have priority — if the target is inside a marker, button etc., don't intercept
      if (tgt.closest('.leaflet-marker-pane, button, input, select, label, a')) return
      const area = areasRef.current.find(a => a.id === selectedId)
      if (!area) return
      const { x, y } = toVB(pe)
      // Handle hit radius: 12 screen-px converted to viewBox units
      const hitR = 12 / (pxPerUnit || 1)
      let kind: AreaHandleKind | null = null
      for (const h of areaHandles(area)) {
        if (Math.hypot(x - h.x, y - h.y) <= hitR) { kind = h.kind; break }
      }
      if (kind) {
        drag = { mode: 'resize', kind, startX: x, startY: y, orig: area }
      } else if (allowMove && hitTestArea(area, x, y, { lineWidth })) {
        drag = { mode: 'move', startX: x, startY: y, orig: area }
      } else {
        return  // click outside handle/body, or move not allowed → let other handlers act
      }
      moved = false
      leafletMap.dragging.disable()
      try { container.setPointerCapture(pe.pointerId) } catch { /* noop */ }
    }
    const move = (e: Event) => {
      if (!drag) return
      const { x, y } = toVB(e as PointerEvent)
      if (!moved && Math.abs(x - drag.startX) + Math.abs(y - drag.startY) < 1) return
      moved = true
      if (drag.mode === 'resize' && drag.kind) {
        onDraftSet(drag.orig.id, resizeArea(drag.orig, drag.kind, x, y))
      } else {
        const dx = x - drag.startX, dy = y - drag.startY
        onDraftSet(drag.orig.id, translateArea(drag.orig, dx, dy))
      }
    }
    const end = () => {
      if (!drag) return
      const id = drag.orig.id
      drag = null
      if (allowMove) leafletMap.dragging.enable()
      if (moved) onCommit(id)
    }
    container.addEventListener('pointerdown', down)
    container.addEventListener('pointermove', move)
    container.addEventListener('pointerup', end)
    container.addEventListener('pointercancel', end)
    return () => {
      container.removeEventListener('pointerdown', down)
      container.removeEventListener('pointermove', move)
      container.removeEventListener('pointerup', end)
      container.removeEventListener('pointercancel', end)
      if (allowMove) leafletMap.dragging.enable()
    }
  }, [active, selectedId, leafletMap, mapHeight, lineWidth, pxPerUnit, areasRef, allowMove, onDraftSet, onCommit])
  return null
}

// Inner component — owner popup for editing a token's label, color, size, and image
function TokenPopupContent({
  token,
  campaignId,
  onSave,
  onRemove,
  onUploadImage,
  onRemoveImage,
  onPickCharacterPortrait,
  onToggleCondition,
}: {
  token: CampaignMapToken
  campaignId: string
  onSave: (id: string, patch: TokenPatch) => void
  onRemove: (id: string) => void
  onUploadImage: (tokenId: string, file: File) => void
  onRemoveImage: (tokenId: string, imagePath: string) => void
  onPickCharacterPortrait: (tokenId: string, portraitDataUrl: string, characterId: string) => void
  onToggleCondition: (tokenId: string, key: ConditionKey) => void
}) {
  const { t } = useTranslation()
  const [label, setLabel] = useState(token.label)
  const [color, setColor] = useState(token.color)
  const [size, setSize] = useState(token.size)
  const [imageError, setImageError] = useState<string | null>(null)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [loadingPicker, setLoadingPicker] = useState(false)
  const [pickerChars, setPickerChars] = useState<Array<{
    characterId: string
    characterName: string
    portraitDataUrl: string | null
  }>>([])

  async function openPortraitPicker() {
    setPickerOpen(true)
    setLoadingPicker(true)
    try {
      const linked = await listCampaignCharacters(campaignId)
      const withPortraits = await Promise.all(
        linked.map(async (c) => {
          const imgs = await fetchCampaignCharacterImages({ userId: c.userId, characterId: c.characterId })
          return {
            characterId: c.characterId,
            characterName: c.characterName,
            portraitDataUrl: imgs.portraitData,
          }
        }),
      )
      setPickerChars(withPortraits)
    } catch {
      setPickerOpen(false)
    } finally {
      setLoadingPicker(false)
    }
  }

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setImageError(null)
    onUploadImage(token.id, file)
    e.target.value = ''
  }

  return (
    <div data-testid={`token-popup-${token.id}`} style={{ fontFamily: T.sans, minWidth: 140 }}>
      <input
        data-testid={`token-label-input-${token.id}`}
        value={label}
        onChange={e => setLabel(e.target.value)}
        onBlur={() => { if (label !== token.label) onSave(token.id, { label }) }}
        placeholder={t('campaign_maps.token_label')}
        style={{
          width: '100%', marginBottom: 6, padding: '3px 6px',
          borderRadius: 4, boxSizing: 'border-box', fontSize: 16,
        }}
      />
      <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flexShrink: 0 }}>
          <span style={{ fontSize: 9, color: T.textMuted, textTransform: 'uppercase', letterSpacing: 0.5 }}>
            {t('campaign_maps.token_color_label')}
          </span>
          <input
            type="color"
            data-testid={`token-color-input-${token.id}`}
            value={color}
            onChange={e => { setColor(e.target.value); onSave(token.id, { color: e.target.value }) }}
            style={{ width: 36, height: 30, cursor: 'pointer', borderRadius: 4, border: 'none', padding: 0 }}
          />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1 }}>
          <span style={{ fontSize: 9, color: T.textMuted, textTransform: 'uppercase', letterSpacing: 0.5 }}>
            {t('campaign_maps.token_size_label')}
          </span>
          <select
            data-testid={`token-size-select-${token.id}`}
            value={size}
            onChange={e => { const s = Number(e.target.value); setSize(s); onSave(token.id, { size: s }) }}
            style={{ flex: 1, padding: '4px 6px', borderRadius: 4, fontSize: 14 }}
          >
            {[1, 2, 3, 4, 5].map(n => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </div>
      </div>
      <div style={{ marginBottom: 6 }}>
        <label
          data-testid={`token-image-upload-label-${token.id}`}
          style={{ display: 'block', fontSize: 12, marginBottom: 4, cursor: 'pointer', color: T.textMuted }}
        >
          {t('campaign_maps.token_image_upload')}
          <input
            type="file"
            data-testid={`token-image-input-${token.id}`}
            accept="image/png,image/jpeg,image/webp"
            onChange={handleFileChange}
            style={{ display: 'none' }}
          />
        </label>
        <button
          type="button"
          data-testid={`token-portrait-pick-${token.id}`}
          onClick={() => void openPortraitPicker()}
          style={{ fontSize: 12, padding: '2px 6px', borderRadius: 4, cursor: 'pointer', color: T.textMuted, background: 'none', border: `1px solid ${T.textMuted}`, marginBottom: 4, display: 'block' }}
        >
          {t('campaign_maps.token_image_from_character')}
        </button>
        {pickerOpen && (
          <div data-testid={`token-portrait-picker-${token.id}`} style={{ marginBottom: 4, border: `1px solid ${T.textMuted}`, borderRadius: 4, padding: 4 }}>
            <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 4 }}>{t('campaign_maps.token_image_pick_character')}</div>
            {loadingPicker ? (
              <div data-testid={`token-portrait-loading-${token.id}`} style={{ fontSize: 12 }}>…</div>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, maxHeight: 120, overflowY: 'auto' }}>
                {pickerChars.map(c => (
                  <li key={c.characterId}>
                    <button
                      type="button"
                      data-testid={`portrait-char-${c.characterId}`}
                      disabled={!c.portraitDataUrl}
                      onClick={() => {
                        if (c.portraitDataUrl) {
                          onPickCharacterPortrait(token.id, c.portraitDataUrl, c.characterId)
                          setPickerOpen(false)
                        }
                      }}
                      style={{ width: '100%', textAlign: 'left', padding: '2px 4px', fontSize: 12, cursor: c.portraitDataUrl ? 'pointer' : 'not-allowed', opacity: c.portraitDataUrl ? 1 : 0.5, background: 'none', border: 'none' }}
                    >
                      {c.characterName}
                      {!c.portraitDataUrl && (
                        <span data-testid={`portrait-char-no-portrait-${c.characterId}`} style={{ marginLeft: 4, fontSize: 10, color: T.textMuted }}>
                          ({t('campaign_maps.token_image_no_portrait')})
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <button
              type="button"
              data-testid={`token-portrait-picker-close-${token.id}`}
              onClick={() => setPickerOpen(false)}
              style={{ fontSize: 11, marginTop: 4, cursor: 'pointer', background: 'none', border: 'none', color: T.textMuted }}
            >
              ×
            </button>
          </div>
        )}
        {token.imagePath && (
          <button
            type="button"
            data-testid={`token-image-remove-${token.id}`}
            onClick={() => { setImageError(null); onRemoveImage(token.id, token.imagePath!) }}
            style={{ fontSize: 12, padding: '2px 6px', borderRadius: 4, cursor: 'pointer', color: T.danger, background: 'none', border: `1px solid ${T.danger}` }}
          >
            {t('campaign_maps.token_image_remove')}
          </button>
        )}
        {imageError && (
          <div data-testid={`token-image-error-${token.id}`} style={{ fontSize: 11, color: T.danger, marginTop: 4 }}>
            {imageError}
          </div>
        )}
      </div>
      <div style={{ marginBottom: 6 }}>
        <div style={{ fontSize: 11, color: T.textMuted, marginBottom: 4 }}>
          {t('token_conditions_title')}
        </div>
        <div
          data-testid={`token-conditions-${token.id}`}
          style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 3 }}
        >
          {CONDITION_KEYS.map(key => {
            const active = token.conditions.includes(key)
            return (
              <button
                key={key}
                type="button"
                data-testid={`condition-toggle-${token.id}-${key}`}
                onClick={() => onToggleCondition(token.id, key)}
                style={{
                  padding: '3px 4px',
                  borderRadius: 4,
                  fontSize: 11,
                  cursor: 'pointer',
                  textAlign: 'left',
                  background: active ? CONDITION_COLOR[key] : 'transparent',
                  color: active ? '#fff' : T.textMuted,
                  border: `1px solid ${active ? CONDITION_COLOR[key] : T.textMuted}`,
                  fontWeight: active ? 700 : 400,
                }}
              >
                {t(`conditions.${key}.abbr` as Parameters<typeof t>[0])} {t(`conditions.${key}.name` as Parameters<typeof t>[0])}
              </button>
            )
          })}
        </div>
      </div>
      <button
        type="button"
        data-testid={`token-remove-${token.id}`}
        onClick={() => onRemove(token.id)}
        style={{ width: '100%', padding: '8px 0', borderRadius: 4, cursor: 'pointer', fontSize: 13, color: T.danger }}
      >
        {t('campaign_maps.token_remove')}
      </button>
    </div>
  )
}

interface Props {
  map: CampaignMap
  isMaster?: boolean
  expanded?: boolean
  onGridSaved?: (mapId: string, grid: GridConfig) => void
  broadcast?: boolean
}

function InvalidateOnChange({ dep }: { dep: unknown }) {
  const map = useMap()
  useEffect(() => {
    const id = setTimeout(() => map.invalidateSize(), 150)
    return () => clearTimeout(id)
  }, [dep, map])
  return null
}

const GRID_INPUT: React.CSSProperties = {
  background: '#1B1725',
  border: '1px solid #2A2537',
  borderRadius: 6,
  padding: '4px 8px',
  color: '#F4EFE0',
  fontFamily: "'Inter', system-ui, sans-serif",
  width: '100%',
  boxSizing: 'border-box',
  outline: 'none',
  fontSize: 16,
}

// Mobile bottom-sheet container — position:fixed, anchored to bottom, full width
const BOTTOM_SHEET: React.CSSProperties = {
  position:     'fixed',
  bottom:       0,
  left:         0,
  right:        0,
  zIndex:       2001,
  background:   'rgba(21,18,28,0.97)',
  borderTop:    '1px solid #4A3A6B',
  borderRadius: '16px 16px 0 0',
  padding:      '12px 16px 28px',
  display:      'flex',
  flexDirection:'column',
  gap:          10,
  maxHeight:    '58vh',
  overflowY:    'auto',
  fontFamily:   "'Inter', system-ui, sans-serif",
}

const BOTTOM_SHEET_HDR: React.CSSProperties = {
  display:        'flex',
  alignItems:     'center',
  justifyContent: 'space-between',
  marginBottom:   4,
}

type ArmedToken =
  | { kind: 'preset'; presetId: string; label: string; color: string; size: number; imagePath: string | null; defaultHp: number | null }
  | { kind: 'character'; characterId: string; name: string; portraitDataUrl: string | null }
  | { kind: 'generic' }

export function CampaignMapViewer({ map, isMaster = false, expanded = false, onGridSaved, broadcast = false }: Props) {
  const { t } = useTranslation()
  const isMobile = useIsMobile()
  const [signedUrl, setSignedUrl] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const [markers, setMarkers] = useState<CampaignMapMarker[]>([])
  const [tokens, setTokens] = useState<CampaignMapToken[]>([])
  const [pendingLatLng, setPendingLatLng] = useState<L.LatLng | null>(null)
  const [pendingLabel, setPendingLabel] = useState('')
  const [savingPending, setSavingPending] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingLabel, setEditingLabel] = useState('')
  const [localGrid, setLocalGrid] = useState<GridConfig>({
    enabled: map.gridEnabled,
    size: map.gridSize,
    offsetX: map.gridOffsetX,
    offsetY: map.gridOffsetY,
    color: map.gridColor,
  })
  const [savingGrid, setSavingGrid] = useState(false)
  const [panelOpen, setPanelOpen] = useState(false)
  const [fog, setFog] = useState<CampaignMapFog>({ mapId: map.id, enabled: false, revealed: [], updatedAt: 0 })
  const [fogMode, setFogMode] = useState(false)
  const [brush, setBrush] = useState<'reveal' | 'hide'>('reveal')
  const [pxPerUnit, setPxPerUnit] = useState(1)
  // Signed URLs for token images keyed by imagePath (path is stable until replaced)
  const [tokenImageUrlsByPath, setTokenImageUrlsByPath] = useState<Record<string, string>>({})
  // Preset palette state (owner only)
  const [presets, setPresets] = useState<CampaignTokenPreset[]>([])
  const [presetUrls, setPresetUrls] = useState<Record<string, string>>({})
  const [armed, setArmed] = useState<ArmedToken | null>(null)
  // Single active panel — mutually exclusive (rolls | presets | initiative)
  // 'tools' = mobile Ferramentas bottom-sheet menu
  const [activePanel, setActivePanel] = useState<'rolls' | 'presets' | 'initiative' | 'tools' | null>(null)
  // Area drawing state (owner only)
  const [areas, setAreas] = useState<CampaignMapArea[]>([])
  const [selectedAreaId, setSelectedAreaId] = useState<string | null>(null)
  const areasRef = useRef(areas)
  useEffect(() => { areasRef.current = areas }, [areas])
  const [areaMode, setAreaMode] = useState(false)
  const [areaShape, setAreaShape] = useState<CampaignMapArea['shape']>('circle')
  const [areaColor, setAreaColor] = useState('#E0562D')
  const [areaPanelOpen, setAreaPanelOpen] = useState(false)
  // Preview during drag: start/centre (viewBox space) + current radius + optional second point
  const [areaPreview, setAreaPreview] = useState<{ x: number; y: number; radius: number; shape: CampaignMapArea['shape']; color: string; x2?: number; y2?: number } | null>(null)
  const areaCenterRef   = useRef<{ x: number; y: number } | null>(null)
  const areaPreviewRef  = useRef<{ x: number; y: number; radius: number; x2?: number; y2?: number } | null>(null)
  // Ref kept in sync so drag-paint commit always reads the latest fog state
  const fogRef = useRef(fog)
  useEffect(() => { fogRef.current = fog }, [fog])
  // Tracks the last painted cell key so drag-paint skips redundant setFog calls for the same cell
  const lastPaintedCellRef = useRef<string | null>(null)
  // Tracks the token being dragged by the master so realtime refetch doesn't clobber its in-flight position
  const draggingTokenIdRef = useRef<string | null>(null)
  // Tracks the area being drag-edited by the master so realtime refetch doesn't
  // clobber its in-flight draft geometry before handleAreaCommit persists it
  const editingAreaIdRef = useRef<string | null>(null)
  // Initiative tracker state + panel toggle (declared before broadcastSnapshotRef to avoid TDZ)
  const [tracker, setTracker] = useState<InitiativeTracker>(emptyTracker())
  // Timestamp of the last local tracker edit; suppresses remote poll adoption within grace period
  const lastTrackerEditRef = useRef(0)
  // Quick-add linked chars for initiative panel (owner only); includes live HP for read-only display
  const [linkedChars, setLinkedChars] = useState<Array<{ characterId: string; name: string; hp?: { current: number; max: number; temp: number }; portraitDataUrl: string | null; ownerUserId: string }>>([])
  // Realtime channel status for linked chars HP refresh (owner only)
  const [linkedCharRtActive, setLinkedCharRtActive] = useState(false)
  // Stable ref to current linked-char ids so the realtime callback can filter without a stale closure
  const linkedCharIdsRef = useRef<Set<string>>(new Set())
  // Debounce timer ref for realtime-triggered refetch of linked char HP
  const linkedCharRtTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Ephemeral reciprocal highlight between combat panel and map tokens (master only, no persistence)
  const [highlight, setHighlight] = useState<{ tokenId?: string; combatantId?: string }>({})
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Ephemeral map ping — expands and fades on both master and broadcast screen (no persistence)
  const [ping, setPing] = useState<{ x: number; y: number; id: string } | null>(null)
  const pingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showPing = useCallback((p: { x: number; y: number; id: string }) => {
    if (pingTimerRef.current !== null) clearTimeout(pingTimerRef.current)
    setPing(p)
    pingTimerRef.current = setTimeout(() => { setPing(null); pingTimerRef.current = null }, 1800)
  }, [])

  function triggerPing(latlng: L.LatLng) {
    const p = { x: latlng.lng, y: latlng.lat, id: (globalThis.crypto?.randomUUID?.() ?? String(Date.now())) }
    showPing(p)
    // broadcastChRef = owner's channel; broadcastRxChRef = receiver's channel; mutually exclusive per instance
    ;(broadcastChRef.current ?? broadcastRxChRef.current)?.postMessage({ type: 'ping', ...p })
  }

  // Auto-initiative toggle state (owner only, fetched once on mount)
  const [autoInitiative, setAutoInitiative] = useState(false)
  // Dice tray (owner only, not broadcast)
  const [diceOpen, setDiceOpen] = useState(false)
  // Ruler mode state (ephemeral — never persisted to Supabase)
  const [rulerMode, setRulerMode] = useState(false)
  // Marker mode state (click-to-place; exclusive with other editing modes)
  const [markerMode, setMarkerMode] = useState(false)
  const [rulerSegment, setRulerSegment] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
  const rulerStartRef = useRef<{ x: number; y: number } | null>(null)
  // On mobile, opening a toggle-bar surface closes all tool panels so two bottom sheets never overlap.
  // On desktop, surfaces can coexist in different screen regions — no reset.
  const selectSurface = useCallback((next: 'rolls' | 'initiative' | 'tools') => {
    if (isMobile) {
      setPanelOpen(false)
      setAreaPanelOpen(false)
      setSelectedAreaId(null)
      setAreaMode(false)
      setFogMode(false)
      setArmed(null)
      setRulerMode(false)
      setRulerSegment(null)
      setMarkerMode(false)
    }
    setActivePanel(prev => (prev === next ? null : next))
  }, [isMobile])
  // BroadcastChannel refs: owner emitter channel + broadcast receiver channel (mutually exclusive)
  const broadcastChRef       = useRef<BroadcastChannel | null>(null)
  const broadcastRxChRef     = useRef<BroadcastChannel | null>(null)
  const broadcastSnapshotRef = useRef({ tokens, fog, areas, grid: localGrid, initiative: tracker, ruler: rulerSegment, highlight })
  useEffect(() => { broadcastSnapshotRef.current = { tokens, fog, areas, grid: localGrid, initiative: tracker, ruler: rulerSegment, highlight } }, [tokens, fog, areas, localGrid, tracker, rulerSegment, highlight])

  useEffect(() => {
    let cancelled = false
    getCampaignMapSignedUrl(map.imagePath)
      .then(url => { if (!cancelled) setSignedUrl(url) })
      .catch(() => { if (!cancelled) setError(true) })
    return () => { cancelled = true }
  }, [map.imagePath])

  useEffect(() => {
    if (broadcast) return
    let cancelled = false
    listMapMarkers(map.id)
      .then(ms => { if (!cancelled) setMarkers(ms) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [map.id, broadcast])

  // Poll markers every 15 s for non-owners (members see additions without reopening)
  useEffect(() => {
    if (isMaster || broadcast) return
    let cancelled = false
    const id = setInterval(() => {
      listMapMarkers(map.id)
        .then(ms => { if (!cancelled) setMarkers(ms) })
        .catch(() => {})
    }, MAP_POLL_MS)
    return () => { cancelled = true; clearInterval(id) }
  }, [map.id, isMaster, broadcast])

  // Fetch tokens on mount
  useEffect(() => {
    if (broadcast) return
    let cancelled = false
    listMapTokens(map.id)
      .then(ts => { if (!cancelled) setTokens(ts) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [map.id, broadcast])

  // Poll tokens every 5 s for non-owners
  // TODO: members can migrate from this poll to subscribeTokenChanges once verified in production
  useEffect(() => {
    if (isMaster || broadcast) return
    let cancelled = false
    const id = setInterval(() => {
      listMapTokens(map.id)
        .then(ts => { if (!cancelled) setTokens(ts) })
        .catch(() => {})
    }, TOKEN_POLL_MS)
    return () => { cancelled = true; clearInterval(id) }
  }, [map.id, isMaster, broadcast])

  // Realtime token changes for the master (insert/update/delete via subscribeTokenChanges)
  // Guard: if the master is dragging a token, skip the refetch for that token's upsert event
  // so the in-flight position is not clobbered before dragend fires updateMapToken.
  useEffect(() => {
    if (!isMaster || broadcast) return
    let cancelled = false
    const cleanup = subscribeTokenChanges(
      map.id,
      (event) => {
        if (cancelled) return
        if (event.kind === 'delete') {
          setTokens(prev => prev.filter(t => t.id !== event.id))
        } else {
          // upsert: skip refetch if this token is currently being dragged by the master
          if (draggingTokenIdRef.current === event.id) return
          listMapTokens(map.id)
            .then(ts => { if (!cancelled) setTokens(ts) })
            .catch(() => {})
        }
      },
      () => {},
    )
    return () => { cancelled = true; cleanup() }
  }, [map.id, isMaster, broadcast])

  // Fetch areas on mount
  useEffect(() => {
    if (broadcast) return
    let cancelled = false
    listMapAreas(map.id)
      .then(as => { if (!cancelled) setAreas(as) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [map.id, broadcast])

  // Poll areas every 5 s for non-owners
  useEffect(() => {
    if (isMaster || broadcast) return
    let cancelled = false
    const id = setInterval(() => {
      listMapAreas(map.id)
        .then(as => { if (!cancelled) setAreas(as) })
        .catch(() => {})
    }, TOKEN_POLL_MS)
    return () => { cancelled = true; clearInterval(id) }
  }, [map.id, isMaster, broadcast])

  // Realtime area changes for the master (insert/update/delete via subscribeAreaChanges)
  // Without this, areas created by the AI agent never appear until the map is
  // reopened — the fetch above runs on mount only and the poll skips the master.
  // Guard: if the master is drag-editing an area, skip the refetch for that
  // area's upsert event so the in-flight draft is not clobbered before commit.
  // Members keep the 5 s poll as fallback (same staging as tokens/fog).
  useEffect(() => {
    if (!isMaster || broadcast) return
    let cancelled = false
    const cleanup = subscribeAreaChanges(
      map.id,
      (event) => {
        if (cancelled) return
        if (event.kind === 'delete') {
          setAreas(prev => prev.filter(a => a.id !== event.id))
        } else {
          if (editingAreaIdRef.current === event.id) return
          listMapAreas(map.id)
            .then(as => { if (!cancelled) setAreas(as) })
            .catch(() => {})
        }
      },
      () => {},
    )
    return () => { cancelled = true; cleanup() }
  }, [map.id, isMaster, broadcast])

  // Resolve signed URLs for tokens that have an image; dedup by path
  useEffect(() => {
    const paths = [...new Set(tokens.map(t => t.imagePath).filter((p): p is string => !!p))]
    const missing = paths.filter(p => !tokenImageUrlsByPath[p])
    if (missing.length === 0) return
    let cancelled = false
    Promise.all(
      missing.map(path =>
        getTokenImageSignedUrl(path)
          .then(url => ({ path, url }))
          .catch(() => null),
      ),
    ).then(results => {
      if (cancelled) return
      const next: Record<string, string> = {}
      results.forEach(r => { if (r) next[r.path] = r.url })
      if (Object.keys(next).length > 0) setTokenImageUrlsByPath(prev => ({ ...prev, ...next }))
    })
    return () => { cancelled = true }
  }, [tokens]) // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch fog on mount
  useEffect(() => {
    if (broadcast) return
    let cancelled = false
    getMapFog(map.id)
      .then(f => { if (!cancelled) setFog(f) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [map.id, broadcast])

  // Poll fog every 5 s for non-owners
  useEffect(() => {
    if (isMaster || broadcast) return
    let cancelled = false
    const id = setInterval(() => {
      getMapFog(map.id)
        .then(f => { if (!cancelled) setFog(f) })
        .catch(() => {})
    }, FOG_POLL_MS)
    return () => { cancelled = true; clearInterval(id) }
  }, [map.id, isMaster, broadcast])

  // Realtime fog changes for the master (INSERT/UPDATE on campaign_map_fog)
  // Guard: if fogMode is active and the master is painting (drag in progress),
  // skip the refetch to avoid clobbering in-flight fog state.
  // Members continue with the 5 s poll above; they can migrate to this subscription in a future optimisation.
  useEffect(() => {
    if (!isMaster || broadcast) return
    let cancelled = false
    const cleanup = subscribeFogChanges(
      map.id,
      () => {
        if (cancelled) return
        // If master is actively painting fog, skip refetch (would clobber in-flight state)
        if (fogMode) return
        getMapFog(map.id).then(f => { if (!cancelled) setFog(f) }).catch(() => {})
      },
      () => {},
    )
    return () => { cancelled = true; cleanup() }
  }, [map.id, isMaster, broadcast, fogMode])

  // ── BroadcastChannel — owner emits state; broadcast receiver applies it ─────

  // Owner: create channel, respond to hello with snapshot, post snapshot on mount
  useEffect(() => {
    if (!isMaster || broadcast) return
    if (typeof BroadcastChannel === 'undefined') return
    const ch = new BroadcastChannel(`tbt-map-${map.id}`)
    broadcastChRef.current = ch
    ch.onmessage = (e: MessageEvent) => {
      if (e.data?.type === 'ping') { showPing({ x: e.data.x as number, y: e.data.y as number, id: e.data.id as string }); return }
      if (e.data?.type === 'hello') {
        ch.postMessage({ type: 'snapshot', ...broadcastSnapshotRef.current })
      }
    }
    ch.postMessage({ type: 'snapshot', ...broadcastSnapshotRef.current })
    return () => { ch.close(); broadcastChRef.current = null }
  }, [isMaster, broadcast, map.id, showPing])

  // Owner: re-post full snapshot whenever any shared state changes
  useEffect(() => {
    if (!isMaster || broadcast) return
    const ch = broadcastChRef.current
    if (!ch) return
    ch.postMessage({ type: 'snapshot', tokens, fog, areas, grid: localGrid, initiative: tracker, ruler: rulerSegment, highlight })
  }, [isMaster, broadcast, tokens, fog, areas, localGrid, tracker, rulerSegment, highlight])

  // Broadcast receiver: apply incoming snapshots; post hello on mount
  useEffect(() => {
    if (!broadcast) return
    if (typeof BroadcastChannel === 'undefined') return
    const ch = new BroadcastChannel(`tbt-map-${map.id}`)
    broadcastRxChRef.current = ch
    ch.onmessage = (e: MessageEvent) => {
      if (e.data?.type === 'ping') { showPing({ x: e.data.x as number, y: e.data.y as number, id: e.data.id as string }); return }
      if (e.data?.type === 'snapshot') {
        const { tokens: t, fog: f, areas: a, grid: g, initiative: ini, ruler: r, highlight: h } = e.data as {
          tokens: typeof tokens; fog: typeof fog; areas: typeof areas; grid: typeof localGrid; initiative?: InitiativeTracker
          ruler?: typeof rulerSegment; highlight?: typeof highlight
        }
        if (Array.isArray(t)) setTokens(t)
        if (f) setFog(f)
        if (Array.isArray(a)) setAreas(a)
        if (g) setLocalGrid(g)
        if (ini) setTracker(ini)
        if ('ruler' in e.data) setRulerSegment(r ?? null)
        if ('highlight' in e.data) setHighlight(h ?? {})
      }
    }
    ch.postMessage({ type: 'hello' })
    return () => { ch.close(); broadcastRxChRef.current = null }
  }, [broadcast, map.id, showPing])

  // Cleanup ping timer on unmount (avoids setState after unmount)
  useEffect(() => () => { if (pingTimerRef.current !== null) clearTimeout(pingTimerRef.current) }, [])

  // Fetch preset palette + resolve signed URLs for preset images (owner only)
  useEffect(() => {
    if (!isMaster) return
    let cancelled = false
    listTokenPresets(map.campaignId)
      .then(ps => {
        if (cancelled) return
        setPresets(ps)
        const paths = [...new Set(ps.filter(p => p.imagePath).map(p => p.imagePath!))]
        paths.forEach(path => {
          getTokenPresetImageSignedUrl(path)
            .then(url => { if (!cancelled) setPresetUrls(prev => ({ ...prev, [path]: url })) })
            .catch(() => undefined)
        })
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [isMaster, map.campaignId])

  // Fetch initiative on mount (not broadcast)
  useEffect(() => {
    if (broadcast) return
    let cancelled = false
    getInitiative(map.campaignId)
      .then(tr => { if (!cancelled) setTracker(tr) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [map.campaignId, broadcast])

  // Poll initiative every 5 s (owner + members); broadcast receives via channel only
  useEffect(() => {
    if (broadcast) return
    let cancelled = false
    const id = setInterval(() => {
      getInitiative(map.campaignId)
        .then(tr => {
          if (cancelled) return
          if (Date.now() - lastTrackerEditRef.current < INITIATIVE_EDIT_GRACE_MS) return
          setTracker(tr)
        })
        .catch(() => {})
    }, TOKEN_POLL_MS)
    return () => { cancelled = true; clearInterval(id) }
  }, [map.campaignId, broadcast])

  // Fetch linked char names + live HP for the initiative panel (owner only)
  async function loadLinkedCharsPanel(campaignId: string) {
    const details = await fetchLinkedCharactersDetails(campaignId).catch(() => [])
    const filtered = details.filter(d => d.character !== null)
    const chars = await Promise.all(
      filtered.map(async d => {
        const imgs = await fetchCampaignCharacterImages({ userId: d.ownerUserId, characterId: d.characterId }).catch(() => ({ portraitData: null, symbolData: null }))
        return {
          characterId:    d.characterId,
          name:           d.character!.name,
          hp:             d.character!.hp,
          portraitDataUrl: imgs.portraitData,
          ownerUserId:    d.ownerUserId,
        }
      })
    )
    setLinkedChars(chars)
    linkedCharIdsRef.current = new Set(chars.map(c => c.characterId))
  }

  // Initial load on mount / campaign change (owner only, not broadcast)
  useEffect(() => {
    if (!isMaster || broadcast) return
    let cancelled = false
    fetchLinkedCharactersDetails(map.campaignId)
      .then(async details => {
        if (cancelled) return
        const filtered = details.filter(d => d.character !== null)
        const chars = await Promise.all(
          filtered.map(async d => {
            const imgs = await fetchCampaignCharacterImages({ userId: d.ownerUserId, characterId: d.characterId }).catch(() => ({ portraitData: null, symbolData: null }))
            return {
              characterId:    d.characterId,
              name:           d.character!.name,
              hp:             d.character!.hp,
              portraitDataUrl: imgs.portraitData,
              ownerUserId:    d.ownerUserId,
            }
          })
        )
        if (cancelled) return
        setLinkedChars(chars)
        linkedCharIdsRef.current = new Set(chars.map(c => c.characterId))
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [isMaster, broadcast, map.campaignId])

  // Realtime subscription: debounce refetch when a linked character updates
  useEffect(() => {
    if (!isMaster || broadcast) return
    const cleanup = subscribeCharacterChanges(
      (charId) => {
        if (!linkedCharIdsRef.current.has(charId)) return
        if (linkedCharRtTimer.current !== null) clearTimeout(linkedCharRtTimer.current)
        linkedCharRtTimer.current = setTimeout(() => {
          void loadLinkedCharsPanel(map.campaignId)
          linkedCharRtTimer.current = null
        }, 300)
      },
      (status) => { setLinkedCharRtActive(status === 'active') },
    )
    return () => {
      if (linkedCharRtTimer.current !== null) {
        clearTimeout(linkedCharRtTimer.current)
        linkedCharRtTimer.current = null
      }
      cleanup()
    }
  }, [isMaster, broadcast, map.campaignId])

  // Polling fallback: 30 s when realtime is active, 10 s when not (owner only, not broadcast)
  useEffect(() => {
    if (!isMaster || broadcast) return
    const pollMs = linkedCharRtActive ? LINKED_HP_ACTIVE_POLL_MS : LINKED_HP_INACTIVE_POLL_MS
    const t = setInterval(() => { void loadLinkedCharsPanel(map.campaignId) }, pollMs)
    return () => { clearInterval(t) }
  }, [isMaster, broadcast, map.campaignId, linkedCharRtActive])

  // Fetch auto-initiative flag on mount (owner only, not broadcast)
  useEffect(() => {
    if (!isMaster || broadcast) return
    let cancelled = false
    getAutoInitiative(map.campaignId)
      .then(v => { if (!cancelled) setAutoInitiative(v) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [map.campaignId, isMaster, broadcast])

  function handleToggleAutoInitiative(next: boolean) {
    setAutoInitiative(next)
    void updateAutoInitiative(map.campaignId, next)
  }

  function triggerHighlight(update: { tokenId?: string; combatantId?: string }) {
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current)
    setHighlight(update)
    highlightTimerRef.current = setTimeout(() => {
      setHighlight({})
      highlightTimerRef.current = null
    }, 2000)
  }

  // Esc clears ruler segment (stays in ruler mode for next measurement)
  useEffect(() => {
    if (!rulerMode) return
    const handle = (e: KeyboardEvent) => { if (e.key === 'Escape') setRulerSegment(null) }
    document.addEventListener('keydown', handle)
    return () => document.removeEventListener('keydown', handle)
  }, [rulerMode])


  const bounds = useMemo(
    () => L.latLngBounds([[0, 0], [map.height, map.width]]),
    [map.height, map.width],
  )

  const gridLines = useMemo(() => {
    if (!localGrid.enabled || !localGrid.size || localGrid.size <= 0) return null
    const { size, offsetX, offsetY } = localGrid
    const lines: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
    const startX = ((offsetX % size) + size) % size
    for (let x = startX; x <= map.width; x += size) {
      lines.push({ x1: x, y1: 0, x2: x, y2: map.height })
    }
    const startY = ((offsetY % size) + size) % size
    for (let y = startY; y <= map.height; y += size) {
      lines.push({ x1: 0, y1: y, x2: map.width, y2: y })
    }
    return lines
  }, [localGrid, map.width, map.height])

  const fogRevealedRects = useMemo(() => {
    if (!localGrid.size) return []
    const s = localGrid.size
    return fog.revealed.map(key => {
      const parts = key.split(',')
      const col = Number(parts[0])
      const row = Number(parts[1])
      return (
        <rect
          key={key}
          x={localGrid.offsetX + col * s}
          y={localGrid.offsetY + row * s}
          width={s}
          height={s}
          fill="black"
        />
      )
    })
  }, [fog.revealed, localGrid.size, localGrid.offsetX, localGrid.offsetY])

  const revealedSet = useMemo(() => new Set(fog.revealed), [fog.revealed])

  function isTokenHiddenForViewer(tok: CampaignMapToken): boolean {
    if (isMaster) return false
    if (!fog.enabled) return false
    const cell = pointToCell(tok.x, map.height - tok.y, localGrid)
    if (!cell) return false
    return !revealedSet.has(cellKey(cell.col, cell.row))
  }

  const pinIcon = useMemo(() => L.divIcon({
    className: 'tbt-map-pin',
    html: PIN_ICON_HTML,
    iconSize: [22, 22],
    iconAnchor: [11, 22],
    popupAnchor: [0, -20],
  }), [])

  /**
   * Snap a token position from Leaflet lat/lng to image space and back.
   *
   * Tokens are stored and positioned in Leaflet coords (y = lat, 0 at image bottom).
   * The grid is defined in image/SVG space (y = 0 at top).
   * Flipping before snapping and flipping back after aligns the token with visible grid lines.
   */
  const snapTokenPos = useCallback((lng: number, lat: number, sizeCells: number) => {
    const s = snapToGrid(lng, map.height - lat, sizeCells, localGrid)
    return { x: s.x, y: map.height - s.y }
  }, [localGrid, map.height])

  async function realignTokens() {
    const updated = tokens.map(t => {
      const s = snapTokenPos(t.x, t.y, t.size)
      return { ...t, x: s.x, y: s.y }
    })
    setTokens(updated)
    await Promise.all(updated.map(t =>
      updateMapToken(t.id, { x: t.x, y: t.y }).catch(() => {}),
    ))
  }

  async function applyCharacterToToken(campaignId: string, tokenId: string, characterId: string, portraitDataUrl: string) {
    const path = await setTokenImageFromCharacterPortrait(campaignId, tokenId, portraitDataUrl)
    void updateMapToken(tokenId, { characterId }).catch(() => {})
    setTokens(prev => prev.map(t => t.id === tokenId ? { ...t, imagePath: path, characterId } : t))
    setTokenImageUrlsByPath(prev => {
      const oldToken = tokens.find(t => t.id === tokenId)
      if (!oldToken?.imagePath) return prev
      const next = { ...prev }
      delete next[oldToken.imagePath]
      return next
    })
  }

  async function placeArmed(latlng: L.LatLng) {
    if (!armed) return
    if (armed.kind === 'preset') {
      const snapped = snapTokenPos(latlng.lng, latlng.lat, armed.size)
      const { renamedId, renamedLabel, newLabel } = autoNumberLabel(armed.label, tokens)
      if (renamedId !== null && renamedLabel !== null) {
        setTokens(prev => prev.map(t => t.id === renamedId ? { ...t, label: renamedLabel } : t))
        void updateMapToken(renamedId, { label: renamedLabel }).catch(() => {})
      }
      try {
        const tok = await createMapToken(map.id, snapped.x, snapped.y, {
          label: newLabel,
          color: armed.color,
          size:  armed.size,
          ...(armed.defaultHp != null ? { hpMax: armed.defaultHp } : {}),
        })
        setTokens(prev => [...prev, tok])
        if (armed.imagePath) {
          const signedUrl = presetUrls[armed.imagePath]
            ?? await getTokenPresetImageSignedUrl(armed.imagePath)
          const blob = await fetch(signedUrl).then(r => r.blob())
          const imagePath = await uploadTokenImageBlob(map.campaignId, tok.id, blob)
          setTokens(prev => prev.map(t => t.id === tok.id ? { ...t, imagePath } : t))
        }
      } catch {
        // best-effort
      }
    } else if (armed.kind === 'generic') {
      const snapped = snapTokenPos(latlng.lng, latlng.lat, 1)
      const { renamedId, renamedLabel, newLabel } = autoNumberLabel(t('campaign_maps.palette_generic_label'), tokens)
      if (renamedId !== null && renamedLabel !== null) {
        setTokens(prev => prev.map(tk => tk.id === renamedId ? { ...tk, label: renamedLabel } : tk))
        void updateMapToken(renamedId, { label: renamedLabel }).catch(() => {})
      }
      try {
        const tok = await createMapToken(map.id, snapped.x, snapped.y, { label: newLabel })
        setTokens(prev => [...prev, tok])
      } catch {
        // best-effort
      }
    } else if (armed.kind === 'character') {
      const snapped = snapTokenPos(latlng.lng, latlng.lat, 1)
      try {
        const tok = await createMapToken(map.id, snapped.x, snapped.y, { label: armed.name })
        setTokens(prev => [...prev, tok])
        if (armed.portraitDataUrl) {
          await applyCharacterToToken(map.campaignId, tok.id, armed.characterId, armed.portraitDataUrl)
        } else {
          void updateMapToken(tok.id, { characterId: armed.characterId }).catch(() => {})
          setTokens(prev => prev.map(tk => tk.id === tok.id ? { ...tk, characterId: armed.characterId } : tk))
        }
      } catch {
        // best-effort
      }
    }
  }

  async function handleSaveToken(id: string, patch: TokenPatch) {
    try {
      await updateMapToken(id, patch)
      setTokens(prev => prev.map(tok => tok.id === id ? { ...tok, ...patch } : tok))
    } catch {
      // noop — keep popup open so user can retry
    }
  }

  async function handleRemoveToken(id: string) {
    const tok = tokens.find(t => t.id === id)
    if (!tok) return
    try {
      await deleteMapToken(tok)
      setTokens(prev => prev.filter(t => t.id !== id))
      if (tok.imagePath) {
        setTokenImageUrlsByPath(prev => {
          const next = { ...prev }
          delete next[tok.imagePath!]
          return next
        })
      }
    } catch {
      // noop
    }
  }

  async function handleUploadTokenImage(tokenId: string, file: File) {
    try {
      const path = await uploadTokenImage(map.campaignId, tokenId, file)
      setTokens(prev => prev.map(t => t.id === tokenId ? { ...t, imagePath: path } : t))
      // Evict old signed URL so the new path gets fetched
      setTokenImageUrlsByPath(prev => {
        const oldToken = tokens.find(t => t.id === tokenId)
        if (!oldToken?.imagePath) return prev
        const next = { ...prev }
        delete next[oldToken.imagePath]
        return next
      })
    } catch {
      // noop — popup keeps open
    }
  }

  async function handleRemoveTokenImage(tokenId: string, imagePath: string) {
    try {
      await removeTokenImage(tokenId, imagePath)
      setTokens(prev => prev.map(t => t.id === tokenId ? { ...t, imagePath: null } : t))
      setTokenImageUrlsByPath(prev => {
        const next = { ...prev }
        delete next[imagePath]
        return next
      })
    } catch {
      // noop
    }
  }

  async function handlePickCharacterPortrait(tokenId: string, portraitDataUrl: string, characterId: string) {
    try {
      await applyCharacterToToken(map.campaignId, tokenId, characterId, portraitDataUrl)
    } catch {
      // noop
    }
  }

  async function handleToggleCondition(tokenId: string, key: ConditionKey) {
    const tok = tokens.find(t => t.id === tokenId)
    if (!tok) return
    const next = tok.conditions.includes(key)
      ? tok.conditions.filter(c => c !== key)
      : [...tok.conditions, key]
    setTokens(prev => prev.map(t => t.id === tokenId ? { ...t, conditions: next } : t))
    try {
      await updateMapToken(tokenId, { conditions: next })
    } catch {
      // revert
      setTokens(prev => prev.map(t => t.id === tokenId ? { ...t, conditions: tok.conditions } : t))
    }
  }

  async function handleAddMarker() {
    if (!pendingLatLng) return
    setSavingPending(true)
    try {
      const marker = await createMapMarker(map.id, pendingLatLng.lng, pendingLatLng.lat, pendingLabel)
      setMarkers(prev => [...prev, marker])
      setPendingLatLng(null)
      setPendingLabel('')
    } catch {
      // keep pending open on error
    } finally {
      setSavingPending(false)
    }
  }

  async function handleRenameMarker(id: string) {
    try {
      await updateMapMarkerLabel(id, editingLabel)
      setMarkers(prev => prev.map(m => m.id === id ? { ...m, label: editingLabel } : m))
      setEditingId(null)
    } catch {
      // noop — keep editing open
    }
  }

  async function handleUpdateTracker(t: InitiativeTracker) {
    lastTrackerEditRef.current = Date.now()
    setTracker(t)
    await saveInitiative(map.campaignId, t)
  }

  async function handleSaveGrid() {
    setSavingGrid(true)
    try {
      await updateCampaignMapGrid(map.id, localGrid)
      onGridSaved?.(map.id, localGrid)
      setPanelOpen(false)
    } catch {
      // best-effort: local state still valid, user can retry
    } finally {
      setSavingGrid(false)
    }
  }

  function handleToggleFogEnabled() {
    const next = { ...fog, enabled: !fog.enabled }
    setFog(next)
    void saveMapFog(map.id, { enabled: next.enabled, revealed: next.revealed }).catch(() => {})
  }

  function handleRevealAll() {
    const all = allCells(map.width, map.height, localGrid)
    const next = { ...fog, revealed: all }
    setFog(next)
    void saveMapFog(map.id, { enabled: next.enabled, revealed: all }).catch(() => {})
  }

  function handleHideAll() {
    const next = { ...fog, revealed: [] }
    setFog(next)
    void saveMapFog(map.id, { enabled: next.enabled, revealed: [] }).catch(() => {})
  }

  // Fog drag-paint helpers — onPaint updates local state, onCommit persists once on pointerup.
  // Wrapped in useCallback so FogInteraction's useEffect dep array stays stable across renders.
  const handleFogPaint = useCallback((latlng: L.LatLng) => {
    // CRS.Simple: lat=0 at bottom, viewBox y=0 at top → flip Y before cell lookup
    const cell = pointToCell(latlng.lng, map.height - latlng.lat, localGrid)
    if (!cell) return
    const key = cellKey(cell.col, cell.row)
    if (key === lastPaintedCellRef.current) return  // skip same cell during drag
    lastPaintedCellRef.current = key
    setFog(prev => {
      const revealed = brush === 'reveal'
        ? Array.from(new Set([...prev.revealed, key]))
        : prev.revealed.filter(k => k !== key)
      const next = { ...prev, revealed }
      fogRef.current = next  // keep ref in sync for handleFogCommit
      return next
    })
  }, [map.height, localGrid, brush])

  const handleFogCommit = useCallback(() => {
    lastPaintedCellRef.current = null
    const current = fogRef.current
    void saveMapFog(map.id, { enabled: current.enabled, revealed: current.revealed }).catch(() => {})
  }, [map.id])

  async function handleDeleteMarker(id: string) {
    try {
      await deleteMapMarker(id)
      setMarkers(prev => prev.filter(m => m.id !== id))
    } catch {
      // noop
    }
  }

  const handleAreaStart = useCallback((latlng: L.LatLng) => {
    const cx = latlng.lng
    const cy = map.height - latlng.lat
    areaCenterRef.current = { x: cx, y: cy }
    if (areaShape === 'line' || areaShape === 'cone') {
      areaPreviewRef.current = { x: cx, y: cy, radius: 0, x2: cx, y2: cy }
      setAreaPreview({ x: cx, y: cy, radius: 0, shape: areaShape, color: areaColor, x2: cx, y2: cy })
    } else {
      areaPreviewRef.current = { x: cx, y: cy, radius: 0 }
      setAreaPreview({ x: cx, y: cy, radius: 0, shape: areaShape, color: areaColor })
    }
  }, [map.height, areaShape, areaColor])

  const handleAreaMove = useCallback((latlng: L.LatLng) => {
    const center = areaCenterRef.current
    if (!center) return
    const px = latlng.lng
    const py = map.height - latlng.lat
    const radius = Math.sqrt((px - center.x) ** 2 + (py - center.y) ** 2)
    if (areaShape === 'line' || areaShape === 'cone') {
      areaPreviewRef.current = { x: center.x, y: center.y, radius, x2: px, y2: py }
      setAreaPreview({ x: center.x, y: center.y, radius, shape: areaShape, color: areaColor, x2: px, y2: py })
    } else {
      areaPreviewRef.current = { x: center.x, y: center.y, radius }
      setAreaPreview({ x: center.x, y: center.y, radius, shape: areaShape, color: areaColor })
    }
  }, [map.height, areaShape, areaColor])

  // onEnd reads from ref (not state) so the useCallback deps stay stable during the drag.
  // areaPreview changes on every pointermove, which would cause AreaInteraction's useEffect
  // to remount mid-drag (clearing `let dragging` and losing pointer capture).
  const handleAreaEnd = useCallback(() => {
    const preview = areaPreviewRef.current
    areaCenterRef.current  = null
    areaPreviewRef.current = null
    setAreaPreview(null)
    if (!preview || preview.radius < 6) return
    const { x, y, radius, x2, y2 } = preview
    void createMapArea(map.id, { shape: areaShape, x, y, radius, color: areaColor, x2: x2 ?? null, y2: y2 ?? null })
      .then(area => { setAreas(prev => (prev.some(a => a.id === area.id) ? prev : [...prev, area])); setSelectedAreaId(area.id) })
      .catch(() => {})
  }, [map.id, areaShape, areaColor])

  async function handleClearAreas() {
    await clearMapAreas(map.id)
    setAreas([])
  }

  async function handleRemoveArea(id: string) {
    await deleteMapArea(id)
    setAreas(prev => prev.filter(a => a.id !== id))
  }

  // Deselect area on Escape
  useEffect(() => {
    if (!selectedAreaId) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelectedAreaId(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectedAreaId])



  const handleAreaDraftSet = useCallback((id: string, coords: { x?: number; y?: number; radius?: number; x2?: number | null; y2?: number | null }) => {
    editingAreaIdRef.current = id
    setAreas(prev => prev.map(a => (a.id === id ? { ...a, ...coords } : a)))
  }, [])

  const handleAreaCommit = useCallback((id: string) => {
    const a = areasRef.current.find(x => x.id === id)
    if (!a) { editingAreaIdRef.current = null; return }
    void updateMapArea(id, { x: a.x, y: a.y, radius: a.radius, x2: a.x2, y2: a.y2 })
      .catch(() => {})
      .finally(() => { if (editingAreaIdRef.current === id) editingAreaIdRef.current = null })
  }, [])

  const handleRulerStart = useCallback((latlng: L.LatLng) => {
    const cx = latlng.lng
    const cy = map.height - latlng.lat
    rulerStartRef.current = { x: cx, y: cy }
    setRulerSegment({ x1: cx, y1: cy, x2: cx, y2: cy })
  }, [map.height])

  const handleRulerMove = useCallback((latlng: L.LatLng) => {
    const start = rulerStartRef.current
    if (!start) return
    const x2 = latlng.lng
    const y2 = map.height - latlng.lat
    setRulerSegment({ x1: start.x, y1: start.y, x2, y2 })
  }, [map.height])

  const handleRulerEnd = useCallback(() => {
    rulerStartRef.current = null
    // Segment persists — Q1=B
  }, [])

  const viewerHeight = expanded ? '100%' : '70vh'

  if (error) {
    return (
      <div
        data-testid="campaign-map-viewer-error"
        style={{
          flex: expanded ? 1 : undefined, minHeight: 0,
          height: viewerHeight, display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: T.bg, color: T.textMuted, fontFamily: T.sans, fontSize: 14,
        }}
      >
        ⚠
      </div>
    )
  }

  if (!signedUrl) {
    return (
      <div
        data-testid="campaign-map-viewer-loading"
        style={{
          flex: expanded ? 1 : undefined, minHeight: 0,
          height: viewerHeight, display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: T.bg, color: T.textMuted, fontFamily: T.sans, fontSize: 14,
        }}
      >
        {t('campaign_maps.loading')}
      </div>
    )
  }

  return (
    <>
    {/* Keyframes for the token highlight ring and map ping */}
    <style>{`@keyframes tbt-token-pulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:0.5;transform:scale(1.1)} } @keyframes tbt-ping { 0%{opacity:0.9;transform:scale(0.35)} 100%{opacity:0;transform:scale(1.6)} }`}</style>
    <div
      data-testid="campaign-map-viewer"
      style={{ flex: expanded ? 1 : undefined, minHeight: 0, height: viewerHeight, width: '100%', position: 'relative' }}
    >
      {/* ── Owner toolbar — upper-right, below Leaflet zoom controls ─── */}
      {/* ── Owner toolbar — desktop only (hidden on mobile; tools menu replaces it) ── */}
      {isMaster && !isMobile && (
        <div
          style={{
            position: 'absolute', top: 8, right: 8, zIndex: 1000,
            display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8,
          }}
        >
          {/* Grid: collapsed toggle button OR expanded panel */}
          {!panelOpen && (
            <button
              type="button"
              data-testid="grid-panel-toggle"
              onClick={() => { setPanelOpen(true); setRulerMode(false); setRulerSegment(null) }}
              aria-label={t('campaign_maps.grid_title')}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
                background: 'rgba(21,18,28,0.85)', color: T.textMuted,
                border: '1px solid rgba(255,255,255,0.12)',
                fontSize: 12, fontWeight: 600, fontFamily: T.sans,
              }}
            >
              ⊞ {t('campaign_maps.grid_title')}
            </button>
          )}
          {panelOpen && (
            <div
              data-testid="grid-config-panel"
              style={{
                background: 'rgba(21, 18, 28, 0.92)',
                border: '1px solid #2A2537',
                borderRadius: 10,
                padding: '10px 12px',
                fontFamily: T.sans,
                display: 'flex', flexDirection: 'column', gap: 8,
                width: 260,
              }}
            >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: 2, textTransform: 'uppercase', color: T.textMuted }}>
                {t('campaign_maps.grid_title')}
              </span>
              <HelpHint textKey="campaign_maps.grid_fields_help" />
            </div>
            <button
              type="button"
              data-testid="grid-collapse-btn"
              onClick={() => setPanelOpen(false)}
              aria-label={t('campaign_maps.grid_collapse')}
              style={{ background: 'transparent', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: 2 }}
            >×</button>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: T.textPrimary, fontSize: 13, cursor: 'pointer' }}>
            <input
              type="checkbox"
              data-testid="grid-enable-toggle"
              checked={localGrid.enabled}
              onChange={e => setLocalGrid(g => ({ ...g, enabled: e.target.checked }))}
            />
            {t('campaign_maps.grid_enable')}
          </label>
          {localGrid.enabled && (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label style={{ fontSize: 11, color: T.textMuted }}>{t('campaign_maps.grid_cell_size')}</label>
                <input
                  type="number"
                  data-testid="grid-size-input"
                  value={localGrid.size ?? ''}
                  min={4}
                  onChange={e => {
                    const v = parseFloat(e.target.value)
                    setLocalGrid(g => ({ ...g, size: isNaN(v) ? null : v }))
                  }}
                  style={GRID_INPUT}
                />
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 11, color: T.textMuted }}>{t('campaign_maps.grid_offset_x')}</label>
                  <input
                    type="number"
                    data-testid="grid-offset-x-input"
                    value={localGrid.offsetX}
                    onChange={e => {
                      const v = parseFloat(e.target.value)
                      setLocalGrid(g => ({ ...g, offsetX: isNaN(v) ? 0 : v }))
                    }}
                    style={GRID_INPUT}
                  />
                </div>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 11, color: T.textMuted }}>{t('campaign_maps.grid_offset_y')}</label>
                  <input
                    type="number"
                    data-testid="grid-offset-y-input"
                    value={localGrid.offsetY}
                    onChange={e => {
                      const v = parseFloat(e.target.value)
                      setLocalGrid(g => ({ ...g, offsetY: isNaN(v) ? 0 : v }))
                    }}
                    style={GRID_INPUT}
                  />
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label style={{ fontSize: 11, color: T.textMuted }}>{t('campaign_maps.grid_color')}</label>
                <input
                  type="color"
                  data-testid="grid-color-input"
                  value={localGrid.color}
                  onChange={e => setLocalGrid(g => ({ ...g, color: e.target.value }))}
                  style={{ height: 30, width: '100%', cursor: 'pointer', borderRadius: 4, border: 'none' }}
                />
              </div>
            </>
          )}
          <button
            type="button"
            data-testid="grid-save-btn"
            onClick={() => void handleSaveGrid()}
            disabled={savingGrid}
            style={{
              background: '#5B3FA8', border: 'none', borderRadius: 8,
              padding: '6px 0', color: T.textPrimary, fontFamily: T.sans,
              fontSize: 12, fontWeight: 600, cursor: savingGrid ? 'default' : 'pointer',
              opacity: savingGrid ? 0.6 : 1,
            }}
          >
            {t('campaign_maps.grid_save')}
          </button>
          {localGrid.enabled && localGrid.size && tokens.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                data-testid="realign-tokens-btn"
                onClick={() => void realignTokens()}
                style={{
                  flex: 1, background: 'transparent', border: '1px solid #3A3450', borderRadius: 8,
                  padding: '5px 0', color: '#C8C4D6', fontFamily: T.sans,
                  fontSize: 11, fontWeight: 600, cursor: 'pointer',
                }}
              >
                {t('campaign_maps.grid_realign_tokens')}
              </button>
              <HelpHint textKey="campaign_maps.grid_realign_help" />
            </div>
          )}
        </div>
          )}

          {/* Token palette — toggle button or panel (merges add-token + presets + generic) */}
          {activePanel !== 'presets' && (
            <button
              type="button"
              data-testid="preset-palette-toggle"
              onClick={() => setActivePanel('presets')}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
                background: armed ? 'rgba(212,160,23,0.15)' : 'rgba(21,18,28,0.85)',
                color: armed ? '#D4A017' : T.textMuted,
                border: armed ? '1px solid rgba(212,160,23,0.4)' : '1px solid rgba(255,255,255,0.12)',
                fontSize: 12, fontWeight: 600, fontFamily: T.sans,
              }}
            >
              ⬡ {t('token_presets.palette')}
            </button>
          )}
          {activePanel === 'presets' && (
            <div
              data-testid="preset-palette-panel"
              style={{
                background: 'rgba(21, 18, 28, 0.92)',
                border: '1px solid #2A2537',
                borderRadius: 10,
                padding: '10px 12px',
                fontFamily: T.sans,
                display: 'flex', flexDirection: 'column', gap: 8,
                width: 230,
                maxHeight: 380,
                overflowY: 'auto',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: 2, textTransform: 'uppercase', color: T.textMuted }}>
                  {t('token_presets.palette')}
                </span>
                <button
                  type="button"
                  data-testid="preset-palette-close"
                  onClick={() => { setActivePanel(null); setArmed(null) }}
                  style={{ background: 'transparent', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: 2 }}
                >×</button>
              </div>

              {/* Section: Characters */}
              {linkedChars.length > 0 && (
                <>
                  <span style={{ fontSize: 10, color: T.textMuted, letterSpacing: 1, textTransform: 'uppercase' }}>
                    {t('token_presets.palette_section_characters')}
                  </span>
                  {linkedChars.map(lc => {
                    const alreadyOnMap = tokens.some(tok => tok.characterId === lc.characterId)
                    const isArmed = armed?.kind === 'character' && armed.characterId === lc.characterId
                    return (
                      <button
                        key={lc.characterId}
                        type="button"
                        data-testid={`palette-char-${lc.characterId}`}
                        disabled={alreadyOnMap}
                        onClick={() => {
                          if (alreadyOnMap) return
                          setArmed(isArmed ? null : { kind: 'character', characterId: lc.characterId, name: lc.name, portraitDataUrl: lc.portraitDataUrl })
                          setMarkerMode(false)
                        }}
                        title={alreadyOnMap ? t('token_presets.palette_char_on_map') : lc.name}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 8,
                          background: isArmed ? 'rgba(212,160,23,0.15)' : 'transparent',
                          border: isArmed ? '1px solid rgba(212,160,23,0.4)' : '1px solid transparent',
                          borderRadius: 6, padding: '5px 8px', cursor: alreadyOnMap ? 'not-allowed' : 'pointer',
                          textAlign: 'left', width: '100%', opacity: alreadyOnMap ? 0.45 : 1,
                        }}
                      >
                        <div style={{
                          width: 22, height: 22, borderRadius: '50%', flexShrink: 0,
                          background: lc.portraitDataUrl ? undefined : T.accent,
                          backgroundImage: lc.portraitDataUrl ? `url(${lc.portraitDataUrl})` : undefined,
                          backgroundSize: 'cover', backgroundPosition: 'center',
                          border: '2px solid rgba(255,255,255,0.3)',
                        }} />
                        <span style={{ fontSize: 12, color: T.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {lc.name}
                        </span>
                      </button>
                    )
                  })}
                </>
              )}

              {/* Section: Ready tokens (presets) */}
              {presets.length > 0 && (
                <>
                  <span style={{ fontSize: 10, color: T.textMuted, letterSpacing: 1, textTransform: 'uppercase' }}>
                    {t('token_presets.palette_section_presets')}
                  </span>
                  {presets.map(preset => {
                    const imgUrl = preset.imagePath ? presetUrls[preset.imagePath] : undefined
                    const isArmed = armed?.kind === 'preset' && armed.presetId === preset.id
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        data-testid={`preset-palette-item-${preset.id}`}
                        onClick={() => { setArmed(isArmed ? null : { kind: 'preset', presetId: preset.id, label: preset.label, color: preset.color, size: preset.size, imagePath: preset.imagePath, defaultHp: preset.defaultHp ?? null }); setMarkerMode(false) }}
                        style={{
                          display: 'flex', alignItems: 'center', gap: 8,
                          background: isArmed ? 'rgba(212,160,23,0.15)' : 'transparent',
                          border: isArmed ? '1px solid rgba(212,160,23,0.4)' : '1px solid transparent',
                          borderRadius: 6, padding: '5px 8px', cursor: 'pointer',
                          textAlign: 'left', width: '100%',
                        }}
                      >
                        <div style={{
                          width: 22, height: 22, borderRadius: '50%', flexShrink: 0,
                          background: imgUrl ? undefined : preset.color,
                          backgroundImage: imgUrl ? `url(${imgUrl})` : undefined,
                          backgroundSize: 'cover', backgroundPosition: 'center',
                          border: '2px solid rgba(255,255,255,0.3)',
                        }} />
                        <span style={{ fontSize: 12, color: T.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {preset.label || '—'}
                        </span>
                      </button>
                    )
                  })}
                </>
              )}

              {/* Empty state — only when no presets and no chars */}
              {presets.length === 0 && linkedChars.length === 0 && (
                <p data-testid="preset-palette-empty" style={{ fontSize: 12, color: T.textMuted, margin: 0, fontStyle: 'italic' }}>
                  {t('token_presets.palette_empty')}
                </p>
              )}

              {/* Section: Generic token */}
              {(() => {
                const isArmed = armed?.kind === 'generic'
                return (
                  <button
                    type="button"
                    data-testid="palette-generic-item"
                    onClick={() => { setArmed(isArmed ? null : { kind: 'generic' }); setMarkerMode(false) }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 8,
                      background: isArmed ? 'rgba(212,160,23,0.15)' : 'transparent',
                      border: isArmed ? '1px solid rgba(212,160,23,0.4)' : '1px solid rgba(255,255,255,0.08)',
                      borderRadius: 6, padding: '5px 8px', cursor: 'pointer',
                      textAlign: 'left', width: '100%',
                    }}
                  >
                    <div style={{ width: 22, height: 22, borderRadius: '50%', flexShrink: 0, background: T.textMuted, border: '2px solid rgba(255,255,255,0.3)' }} />
                    <span style={{ fontSize: 12, color: T.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {t('campaign_maps.palette_generic_label')}
                    </span>
                  </button>
                )
              })()}

              {armed && (
                <>
                  <p style={{ fontSize: 11, color: '#D4A017', margin: 0 }}>
                    {t('token_presets.place_hint').replace('{name}',
                      armed.kind === 'preset' ? armed.label :
                      armed.kind === 'character' ? armed.name :
                      t('campaign_maps.palette_generic_label')
                    )}
                  </p>
                  <button
                    type="button"
                    data-testid="preset-place-done"
                    onClick={() => setArmed(null)}
                    style={{
                      background: 'transparent',
                      border: '1px solid rgba(255,255,255,0.15)',
                      borderRadius: 6, color: T.textPrimary,
                      padding: '4px 10px', cursor: 'pointer',
                      fontSize: 12, fontWeight: 600, fontFamily: T.sans,
                      alignSelf: 'flex-end',
                    }}
                  >
                    {t('token_presets.place_done')}
                  </button>
                </>
              )}
            </div>
          )}

          {/* Area drawing panel */}
          {!areaPanelOpen && !areaMode && (
            <button
              type="button"
              data-testid="area-panel-toggle"
              onClick={() => {
                setAreaPanelOpen(true)
                setFogMode(false)
                setArmed(null)
                setRulerMode(false)
                setRulerSegment(null)
                setMarkerMode(false)
              }}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
                background: 'rgba(21,18,28,0.85)', color: T.textMuted,
                border: '1px solid rgba(255,255,255,0.12)',
                fontSize: 12, fontWeight: 600, fontFamily: T.sans,
              }}
            >
              ◎ {t('areas.title')}
            </button>
          )}
          {(areaPanelOpen || areaMode) && (
            <div
              data-testid="area-panel"
              style={{
                background: 'rgba(21, 18, 28, 0.92)',
                border: '1px solid #2A2537',
                borderRadius: 10,
                padding: '10px 12px',
                fontFamily: T.sans,
                display: 'flex', flexDirection: 'column', gap: 8,
                width: 200,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: 2, textTransform: 'uppercase', color: T.textMuted }}>
                  {t('areas.title')}
                </span>
                <button
                  type="button"
                  data-testid="area-panel-close"
                  onClick={() => { setAreaPanelOpen(false); setSelectedAreaId(null); setAreaMode(false); setAreaPreview(null) }}
                  style={{ background: 'transparent', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: 2 }}
                >×</button>
              </div>

              {/* Shape selector */}
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {(['circle', 'square', 'line', 'cone'] as const).map(sh => (
                  <button
                    key={sh}
                    type="button"
                    data-testid={`area-shape-${sh}`}
                    onClick={() => setAreaShape(sh)}
                    style={{
                      flex: '1 1 calc(50% - 3px)', padding: '4px 0', borderRadius: 6, cursor: 'pointer', fontSize: 12,
                      background: areaShape === sh ? '#5B3FA8' : 'transparent',
                      color: areaShape === sh ? T.textPrimary : T.textMuted,
                      border: areaShape === sh ? '1px solid #5B3FA8' : '1px solid rgba(255,255,255,0.12)',
                      fontFamily: T.sans,
                    }}
                  >
                    {t(`areas.shape_${sh}` as 'areas.shape_circle')}
                  </button>
                ))}
              </div>

              {/* Color picker */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label style={{ fontSize: 11, color: T.textMuted }}>{t('areas.color')}</label>
                <input
                  type="color"
                  data-testid="area-color-input"
                  value={areaColor}
                  onChange={e => setAreaColor(e.target.value)}
                  style={{ height: 30, width: '100%', cursor: 'pointer', borderRadius: 4, border: 'none' }}
                />
              </div>

              {/* Draw hint */}
              {areaMode && (
                <p style={{ fontSize: 11, color: '#D4A017', margin: 0 }}>{t('areas.draw_hint')}</p>
              )}

              {/* Area list with per-area select + remove */}
              {areas.length > 0 && (
                <div
                  data-testid="area-list"
                  style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 110, overflowY: 'auto' }}
                >
                  {areas.map(area => (
                    <div
                      key={area.id}
                      data-testid={`area-row-${area.id}`}
                      onClick={() => setSelectedAreaId(prev => (prev === area.id ? null : area.id))}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer',
                        borderRadius: 4, padding: '2px 4px',
                        background: selectedAreaId === area.id ? 'rgba(212,160,23,0.15)' : 'transparent',
                      }}
                    >
                      <span
                        style={{
                          width: 10, height: 10, flexShrink: 0,
                          borderRadius: area.shape === 'circle' ? '50%' : area.shape === 'cone' ? 0 : 2,
                          background: area.color,
                          clipPath: area.shape === 'cone' ? 'polygon(50% 0%,100% 100%,0% 100%)' : undefined,
                        }}
                      />
                      <span style={{ fontSize: 11, color: T.textMuted, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {t(`areas.shape_${area.shape}` as 'areas.shape_circle')}
                      </span>
                      <button
                        type="button"
                        data-testid={`area-remove-${area.id}`}
                        aria-label={t('areas.remove_one')}
                        onClick={e => { e.stopPropagation(); void handleRemoveArea(area.id) }}
                        style={{ background: 'transparent', border: 'none', color: T.danger, cursor: 'pointer', fontSize: 14, lineHeight: 1, padding: '0 2px' }}
                      >×</button>
                    </div>
                  ))}
                </div>
              )}

              {/* List-select hint */}
              {areas.length > 0 && !areaMode && (
                <p data-testid="area-select-hint" style={{ fontSize: 11, color: T.textMuted, margin: 0 }}>
                  {t('areas.select_hint')}
                </p>
              )}

              {/* Clear all */}
              {areas.length > 0 && (
                <button
                  type="button"
                  data-testid="area-clear-btn"
                  onClick={() => void handleClearAreas()}
                  style={{
                    background: 'transparent', border: '1px solid rgba(255,255,255,0.15)',
                    borderRadius: 6, color: T.danger, padding: '4px 10px',
                    cursor: 'pointer', fontSize: 12, fontFamily: T.sans,
                  }}
                >
                  {t('areas.clear')}
                </button>
              )}

              {/* Draw mode toggle */}
              {!areaMode ? (
                <button
                  type="button"
                  data-testid="area-draw-start"
                  onClick={() => { setAreaMode(true); setSelectedAreaId(null); setAreaPanelOpen(true); setMarkerMode(false) }}
                  style={{
                    background: '#5B3FA8', border: 'none', borderRadius: 6,
                    color: T.textPrimary, padding: '4px 10px',
                    cursor: 'pointer', fontSize: 12, fontFamily: T.sans, fontWeight: 600,
                  }}
                >
                  {t('areas.draw_start')}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="area-draw-done"
                  onClick={() => { setAreaMode(false); setAreaPreview(null) }}
                  style={{
                    background: '#5B3FA8', border: 'none', borderRadius: 6,
                    color: T.textPrimary, padding: '4px 10px',
                    cursor: 'pointer', fontSize: 12, fontFamily: T.sans, fontWeight: 600,
                  }}
                >
                  {t('areas.done')}
                </button>
              )}
            </div>
          )}

          {/* Fog panel or toggle */}
          {!fogMode && (
            <button
              type="button"
              data-testid="fog-panel-toggle"
              onClick={() => { setFogMode(true); setAreaMode(false); setAreaPanelOpen(false); setSelectedAreaId(null); setRulerMode(false); setRulerSegment(null); setMarkerMode(false) }}
              disabled={!localGrid.enabled}
              {...(!localGrid.enabled ? { title: t('campaign_maps.fog_requires_grid') } : {})}
              aria-label={t('campaign_maps.fog_title')}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '6px 10px', borderRadius: 8,
                cursor: !localGrid.enabled ? 'not-allowed' : 'pointer',
                background: 'rgba(21,18,28,0.85)', color: T.textMuted,
                border: '1px solid rgba(255,255,255,0.12)',
                fontSize: 12, fontWeight: 600, fontFamily: T.sans,
                opacity: !localGrid.enabled ? 0.5 : 1,
              }}
            >
              ◎ {t('campaign_maps.fog_title')}
            </button>
          )}
          {fogMode && (
            <div
              data-testid="fog-config-panel"
              style={{
                background: 'rgba(21, 18, 28, 0.92)',
                border: '1px solid #2A2537',
                borderRadius: 10,
                padding: '10px 12px',
                fontFamily: T.sans,
                display: 'flex', flexDirection: 'column', gap: 8,
                width: 220,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: 2, textTransform: 'uppercase', color: T.textMuted }}>
                  {t('campaign_maps.fog_title')}
                </span>
                <button
                  type="button"
                  data-testid="fog-done-btn"
                  onClick={() => setFogMode(false)}
                  style={{ background: 'transparent', border: 'none', color: T.textPrimary, cursor: 'pointer', fontSize: 11, fontWeight: 600, fontFamily: T.sans }}
                >
                  {t('campaign_maps.fog_done')}
                </button>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: T.textPrimary, fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  data-testid="fog-enable-toggle"
                  checked={fog.enabled}
                  onChange={() => handleToggleFogEnabled()}
                />
                {t('campaign_maps.fog_enable')}
              </label>
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  type="button"
                  data-testid="fog-brush-reveal"
                  onClick={() => setBrush('reveal')}
                  style={{
                    flex: 1, padding: '5px 0', borderRadius: 6, cursor: 'pointer', fontSize: 11,
                    fontFamily: T.sans, fontWeight: 600,
                    background: brush === 'reveal' ? '#5B3FA8' : 'transparent',
                    color: brush === 'reveal' ? T.textPrimary : T.textMuted,
                    border: '1px solid rgba(255,255,255,0.15)',
                  }}
                >
                  {t('campaign_maps.fog_brush_reveal')}
                </button>
                <button
                  type="button"
                  data-testid="fog-brush-hide"
                  onClick={() => setBrush('hide')}
                  style={{
                    flex: 1, padding: '5px 0', borderRadius: 6, cursor: 'pointer', fontSize: 11,
                    fontFamily: T.sans, fontWeight: 600,
                    background: brush === 'hide' ? '#5B3FA8' : 'transparent',
                    color: brush === 'hide' ? T.textPrimary : T.textMuted,
                    border: '1px solid rgba(255,255,255,0.15)',
                  }}
                >
                  {t('campaign_maps.fog_brush_hide')}
                </button>
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  type="button"
                  data-testid="fog-reveal-all"
                  onClick={() => handleRevealAll()}
                  style={{ flex: 1, padding: '5px 0', borderRadius: 6, cursor: 'pointer', fontSize: 11, fontFamily: T.sans, border: '1px solid rgba(255,255,255,0.15)', background: 'transparent', color: T.textPrimary }}
                >
                  {t('campaign_maps.fog_reveal_all')}
                </button>
                <button
                  type="button"
                  data-testid="fog-hide-all"
                  onClick={() => handleHideAll()}
                  style={{ flex: 1, padding: '5px 0', borderRadius: 6, cursor: 'pointer', fontSize: 11, fontFamily: T.sans, border: '1px solid rgba(255,255,255,0.15)', background: 'transparent', color: T.textPrimary }}
                >
                  {t('campaign_maps.fog_hide_all')}
                </button>
              </div>
              <p style={{ fontSize: 11, color: '#D4A017', margin: 0 }}>
                {t('campaign_maps.fog_paint_hint')}
              </p>
            </div>
          )}

          {/* Ruler / measure distance */}
          <button
            type="button"
            data-testid="ruler-toggle"
            onClick={() => {
              if (rulerMode) {
                setRulerMode(false)
                setRulerSegment(null)
              } else {
                setRulerMode(true)
                setAreaMode(false)
                setAreaPanelOpen(false)
                setSelectedAreaId(null)
                setFogMode(false)
                setPanelOpen(false)
                setArmed(null)
                setActivePanel(null)
                setMarkerMode(false)
              }
            }}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 6,
              padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
              background: rulerMode ? 'rgba(212,160,23,0.15)' : 'rgba(21,18,28,0.85)',
              color: rulerMode ? '#D4A017' : T.textMuted,
              border: rulerMode ? '1px solid rgba(212,160,23,0.4)' : '1px solid rgba(255,255,255,0.12)',
              fontSize: 12, fontWeight: 600, fontFamily: T.sans,
            }}
          >
            ↔ {t('ruler.title')}
          </button>

          {/* Marker mode */}
          <button
            type="button"
            data-testid="marker-toggle"
            onClick={() => {
              if (markerMode) {
                setMarkerMode(false)
              } else {
                setMarkerMode(true)
                setRulerMode(false); setRulerSegment(null)
                setAreaMode(false); setAreaPanelOpen(false); setSelectedAreaId(null)
                setFogMode(false); setPanelOpen(false)
                setArmed(null); setActivePanel(null)
              }
            }}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 6,
              padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
              background: markerMode ? 'rgba(212,160,23,0.15)' : 'rgba(21,18,28,0.85)',
              color: markerMode ? '#D4A017' : T.textMuted,
              border: markerMode ? '1px solid rgba(212,160,23,0.4)' : '1px solid rgba(255,255,255,0.12)',
              fontSize: 12, fontWeight: 600, fontFamily: T.sans,
            }}
          >
            📍 {t('campaign_maps.marker_tool')}
          </button>

          {/* Broadcast screen button */}
          <button
            type="button"
            data-testid="broadcast-open-btn"
            onClick={() => {
              const base = import.meta.env.PROD ? '/TBT-RPG' : ''
              window.open(`${base}/campaigns/${map.campaignId}/maps/${map.id}/broadcast`, 'tbt-broadcast', 'width=1280,height=800')
            }}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 6,
              padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
              background: 'rgba(21,18,28,0.85)', color: T.textMuted,
              border: '1px solid rgba(255,255,255,0.12)',
              fontSize: 12, fontWeight: 600, fontFamily: T.sans,
            }}
          >
            ⊡ {t('broadcast.open')}
          </button>
        </div>
      )}

      {isMaster && (markerMode || rulerMode) && (
        <div
          data-testid={markerMode ? 'marker-add-hint' : 'ruler-hint'}
          style={{
            position: 'absolute', bottom: 8, left: '50%', transform: 'translateX(-50%)',
            zIndex: 1000, background: 'rgba(0,0,0,0.6)', color: '#D4A017',
            padding: '4px 10px', borderRadius: 4, fontSize: 11, fontFamily: T.sans,
            pointerEvents: 'none',
          }}
        >
          {markerMode ? t('campaign_maps.marker_add_hint') : t('ruler.hint')}
        </div>
      )}

      {/* Top-left toggle bar — roll log + initiative + Ferramentas (mobile owner); not in broadcast */}
      {!broadcast && (
        <div style={{ position: 'absolute', top: 8, left: 56, zIndex: 999, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            data-testid="roll-log-toggle"
            onClick={() => selectSurface('rolls')}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 6,
              padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
              background: activePanel === 'rolls' ? '#5B3FA8' : 'rgba(21,18,28,0.85)',
              color: activePanel === 'rolls' ? T.textPrimary : T.textMuted,
              border: `1px solid ${activePanel === 'rolls' ? '#5B3FA8' : 'rgba(255,255,255,0.12)'}`,
              fontSize: 12, fontWeight: 600, fontFamily: T.sans,
            }}
          >
            ⚄ {t('dice_log.rolls_toggle')}
          </button>
          <button
            type="button"
            data-testid="initiative-toggle"
            onClick={() => selectSurface('initiative')}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 6,
              padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
              background: activePanel === 'initiative' ? '#5B3FA8' : 'rgba(21,18,28,0.85)',
              color: activePanel === 'initiative' ? T.textPrimary : T.textMuted,
              border: `1px solid ${activePanel === 'initiative' ? '#5B3FA8' : 'rgba(255,255,255,0.12)'}`,
              fontSize: 12, fontWeight: 600, fontFamily: T.sans,
            }}
          >
            ⚔ {t('initiative.title')}
          </button>
          {/* Ferramentas button — mobile owner only; replaces the hidden right-side toolbar */}
          {isMaster && isMobile && (
            <button
              type="button"
              data-testid="tools-menu-toggle"
              onClick={() => selectSurface('tools')}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '6px 10px', borderRadius: 8, cursor: 'pointer',
                background: activePanel === 'tools' ? '#5B3FA8' : 'rgba(21,18,28,0.85)',
                color: activePanel === 'tools' ? T.textPrimary : T.textMuted,
                border: `1px solid ${activePanel === 'tools' ? '#5B3FA8' : 'rgba(255,255,255,0.12)'}`,
                fontSize: 12, fontWeight: 600, fontFamily: T.sans,
              }}
            >
              ☰ {t('campaign_maps.tools_menu_btn')}
            </button>
          )}
        </div>
      )}

      {/* Roll log panel — desktop: floating box; mobile: bottom sheet */}
      {!broadcast && activePanel === 'rolls' && !isMobile && (
        <div
          data-testid="viewer-roll-log-panel"
          style={{
            position: 'absolute', top: 48, left: 56, zIndex: 998,
            width: 300, maxHeight: '70%', overflowY: 'auto',
          }}
        >
          <CampaignRollLog campaignId={map.campaignId} isMaster={isMaster} />
        </div>
      )}
      {!broadcast && activePanel === 'rolls' && isMobile && (
        <div data-testid="viewer-roll-log-panel" style={BOTTOM_SHEET}>
          <div style={BOTTOM_SHEET_HDR}>
            <span style={{ fontSize: 12, fontWeight: 600, color: T.textMuted, letterSpacing: 1, textTransform: 'uppercase' }}>
              {t('dice_log.rolls_toggle')}
            </span>
            <button type="button" onClick={() => setActivePanel(null)} style={{ background: 'none', border: 'none', color: T.textMuted, fontSize: 20, cursor: 'pointer', lineHeight: 1, padding: '0 2px' }}>×</button>
          </div>
          <CampaignRollLog campaignId={map.campaignId} isMaster={isMaster} />
        </div>
      )}

      {/* Initiative panel — desktop: floating box; mobile: bottom sheet */}
      {!broadcast && activePanel === 'initiative' && !isMobile && (
        <div
          data-testid="viewer-initiative-panel"
          style={{
            position: 'absolute', top: 48, left: 56, zIndex: 997,
            width: 360, maxHeight: '80%', overflowY: 'auto',
          }}
        >
          <CampaignInitiativePanel
            isMaster={isMaster}
            tracker={tracker}
            linkedChars={linkedChars}
            onUpdate={(t) => { void handleUpdateTracker(t) }}
            autoInitiative={autoInitiative}
            onToggleAutoInitiative={handleToggleAutoInitiative}
            tokens={tokens.filter(tk => !tk.characterId).map(tk => ({ id: tk.id, label: tk.label, hpMax: tk.hpMax }))}
            {...(highlight.combatantId !== undefined ? { highlightCombatantId: highlight.combatantId } : {})}
            onHighlightToken={tokenId => { if (tokenId) triggerHighlight({ tokenId }) }}
          />
        </div>
      )}
      {!broadcast && activePanel === 'initiative' && isMobile && (
        <div data-testid="viewer-initiative-panel" style={BOTTOM_SHEET}>
          <div style={BOTTOM_SHEET_HDR}>
            <span style={{ fontSize: 12, fontWeight: 600, color: T.textMuted, letterSpacing: 1, textTransform: 'uppercase' }}>
              {t('initiative.title')}
            </span>
            <button type="button" onClick={() => setActivePanel(null)} style={{ background: 'none', border: 'none', color: T.textMuted, fontSize: 20, cursor: 'pointer', lineHeight: 1, padding: '0 2px' }}>×</button>
          </div>
          <CampaignInitiativePanel
            isMaster={isMaster}
            tracker={tracker}
            linkedChars={linkedChars}
            onUpdate={(t) => { void handleUpdateTracker(t) }}
            autoInitiative={autoInitiative}
            onToggleAutoInitiative={handleToggleAutoInitiative}
            tokens={tokens.filter(tk => !tk.characterId).map(tk => ({ id: tk.id, label: tk.label, hpMax: tk.hpMax }))}
            {...(highlight.combatantId !== undefined ? { highlightCombatantId: highlight.combatantId } : {})}
            onHighlightToken={tokenId => { if (tokenId) triggerHighlight({ tokenId }) }}
          />
        </div>
      )}

      {/* Current turn banner — broadcast screen only */}
      {broadcast && tracker.active && tracker.activeCombatantId && (
        <div
          data-testid="broadcast-turn-banner"
          style={{
            position:      'absolute',
            bottom:        24,
            left:          '50%',
            transform:     'translateX(-50%)',
            zIndex:        1000,
            background:    'rgba(21,18,28,0.88)',
            border:        '1px solid rgba(91,63,168,0.5)',
            borderRadius:  10,
            padding:       '10px 24px',
            color:         T.textPrimary,
            fontFamily:    T.sans,
            fontSize:      15,
            fontWeight:    700,
            whiteSpace:    'nowrap',
            pointerEvents: 'none',
          }}
        >
          {t('initiative.turn_of', { name: sortCombatants(tracker.combatants).find(c => c.id === tracker.activeCombatantId)?.name ?? '?' })} · {t('initiative.round', { n: tracker.round })}
        </div>
      )}

      {/* ── Mobile owner tool panels as bottom sheets ────────────────────────── */}

      {/* Ferramentas menu — list of tool actions (mobile owner, activePanel === 'tools') */}
      {isMaster && isMobile && activePanel === 'tools' && (
        <div data-testid="tools-bottom-sheet" style={BOTTOM_SHEET}>
          <div style={BOTTOM_SHEET_HDR}>
            <span style={{ fontSize: 12, fontWeight: 600, color: T.textMuted, letterSpacing: 1, textTransform: 'uppercase' }}>
              {t('campaign_maps.tools_menu_btn')}
            </span>
            <button type="button" onClick={() => setActivePanel(null)} style={{ background: 'none', border: 'none', color: T.textMuted, fontSize: 20, cursor: 'pointer', lineHeight: 1, padding: '0 2px' }}>×</button>
          </div>
          {/* Grade */}
          <button type="button" data-testid="tools-grid-btn"
            onClick={() => { setPanelOpen(true); setAreaPanelOpen(false); setSelectedAreaId(null); setFogMode(false); setActivePanel(null); setRulerMode(false); setRulerSegment(null) }}
            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 8, cursor: 'pointer', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', color: T.textPrimary, fontSize: 14, fontFamily: T.sans, textAlign: 'left' }}
          >
            ⊞ {t('campaign_maps.grid_title')}
          </button>
          {/* Tokens (palette: characters + presets + generic) */}
          <button type="button" data-testid="tools-presets-btn"
            onClick={() => { setAreaPanelOpen(false); setSelectedAreaId(null); setFogMode(false); setPanelOpen(false); setActivePanel('presets'); setMarkerMode(false) }}
            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 8, cursor: 'pointer', background: armed ? 'rgba(212,160,23,0.15)' : 'rgba(255,255,255,0.05)', border: armed ? '1px solid rgba(212,160,23,0.4)' : '1px solid rgba(255,255,255,0.1)', color: armed ? '#D4A017' : T.textPrimary, fontSize: 14, fontFamily: T.sans, textAlign: 'left' }}
          >
            ⬡ {t('token_presets.palette')}
          </button>
          {/* Áreas */}
          <button type="button" data-testid="tools-areas-btn"
            onClick={() => { setAreaPanelOpen(true); setFogMode(false); setAreaMode(false); setArmed(null); setPanelOpen(false); setActivePanel(null); setRulerMode(false); setRulerSegment(null); setMarkerMode(false) }}
            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 8, cursor: 'pointer', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', color: T.textPrimary, fontSize: 14, fontFamily: T.sans, textAlign: 'left' }}
          >
            ◎ {t('areas.title')}
          </button>
          {/* Névoa */}
          <button type="button" data-testid="tools-fog-btn"
            disabled={!localGrid.enabled}
            onClick={() => { setFogMode(true); setAreaMode(false); setAreaPanelOpen(false); setSelectedAreaId(null); setPanelOpen(false); setActivePanel(null); setRulerMode(false); setRulerSegment(null); setMarkerMode(false) }}
            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 8, cursor: !localGrid.enabled ? 'not-allowed' : 'pointer', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', color: T.textPrimary, fontSize: 14, fontFamily: T.sans, textAlign: 'left', opacity: !localGrid.enabled ? 0.5 : 1 }}
          >
            ◎ {t('campaign_maps.fog_title')}
          </button>
          {/* Régua */}
          <button type="button" data-testid="tools-ruler-btn"
            onClick={() => { setRulerMode(true); setAreaMode(false); setAreaPanelOpen(false); setSelectedAreaId(null); setFogMode(false); setPanelOpen(false); setArmed(null); setActivePanel(null); setMarkerMode(false) }}
            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 8, cursor: 'pointer', background: rulerMode ? 'rgba(212,160,23,0.15)' : 'rgba(255,255,255,0.05)', border: rulerMode ? '1px solid rgba(212,160,23,0.4)' : '1px solid rgba(255,255,255,0.1)', color: rulerMode ? '#D4A017' : T.textPrimary, fontSize: 14, fontFamily: T.sans, textAlign: 'left' }}
          >
            ↔ {t('ruler.title')}
          </button>
          {/* Marcador */}
          <button type="button" data-testid="tools-marker-btn"
            onClick={() => { setMarkerMode(true); setRulerMode(false); setRulerSegment(null); setAreaMode(false); setAreaPanelOpen(false); setSelectedAreaId(null); setFogMode(false); setPanelOpen(false); setArmed(null); setActivePanel(null) }}
            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 8, cursor: 'pointer', background: markerMode ? 'rgba(212,160,23,0.15)' : 'rgba(255,255,255,0.05)', border: markerMode ? '1px solid rgba(212,160,23,0.4)' : '1px solid rgba(255,255,255,0.1)', color: markerMode ? '#D4A017' : T.textPrimary, fontSize: 14, fontFamily: T.sans, textAlign: 'left' }}
          >
            📍 {t('campaign_maps.marker_tool')}
          </button>
          {/* Transmissão */}
          <button type="button" data-testid="tools-broadcast-btn"
            onClick={() => {
              const base = import.meta.env.PROD ? '/TBT-RPG' : ''
              window.open(`${base}/campaigns/${map.campaignId}/maps/${map.id}/broadcast`, 'tbt-broadcast', 'width=1280,height=800')
              setActivePanel(null)
            }}
            style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 8, cursor: 'pointer', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', color: T.textPrimary, fontSize: 14, fontFamily: T.sans, textAlign: 'left' }}
          >
            ⊡ {t('broadcast.open')}
          </button>
        </div>
      )}

      {/* Grid panel — mobile bottom sheet */}
      {isMaster && isMobile && panelOpen && (
        <div data-testid="grid-config-panel" style={BOTTOM_SHEET}>
          <div style={BOTTOM_SHEET_HDR}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: 2, textTransform: 'uppercase', color: T.textMuted }}>
                {t('campaign_maps.grid_title')}
              </span>
              <HelpHint textKey="campaign_maps.grid_fields_help" />
            </div>
            <button type="button" data-testid="grid-collapse-btn" onClick={() => setPanelOpen(false)} style={{ background: 'transparent', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: 18, lineHeight: 1, padding: 2 }}>×</button>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: T.textPrimary, fontSize: 13, cursor: 'pointer' }}>
            <input type="checkbox" data-testid="grid-enable-toggle" checked={localGrid.enabled} onChange={e => setLocalGrid(g => ({ ...g, enabled: e.target.checked }))} />
            {t('campaign_maps.grid_enable')}
          </label>
          {localGrid.enabled && (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label style={{ fontSize: 11, color: T.textMuted }}>{t('campaign_maps.grid_cell_size')}</label>
                <input type="number" data-testid="grid-size-input" value={localGrid.size ?? ''} min={4}
                  onChange={e => { const v = parseFloat(e.target.value); setLocalGrid(g => ({ ...g, size: isNaN(v) ? null : v })) }}
                  style={GRID_INPUT} />
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 11, color: T.textMuted }}>{t('campaign_maps.grid_offset_x')}</label>
                  <input type="number" data-testid="grid-offset-x-input" value={localGrid.offsetX}
                    onChange={e => { const v = parseFloat(e.target.value); setLocalGrid(g => ({ ...g, offsetX: isNaN(v) ? 0 : v })) }}
                    style={GRID_INPUT} />
                </div>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <label style={{ fontSize: 11, color: T.textMuted }}>{t('campaign_maps.grid_offset_y')}</label>
                  <input type="number" data-testid="grid-offset-y-input" value={localGrid.offsetY}
                    onChange={e => { const v = parseFloat(e.target.value); setLocalGrid(g => ({ ...g, offsetY: isNaN(v) ? 0 : v })) }}
                    style={GRID_INPUT} />
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label style={{ fontSize: 11, color: T.textMuted }}>{t('campaign_maps.grid_color')}</label>
                <input type="color" data-testid="grid-color-input" value={localGrid.color}
                  onChange={e => setLocalGrid(g => ({ ...g, color: e.target.value }))}
                  style={{ height: 30, width: '100%', cursor: 'pointer', borderRadius: 4, border: 'none' }} />
              </div>
            </>
          )}
          <button type="button" data-testid="grid-save-btn" onClick={() => void handleSaveGrid()} disabled={savingGrid}
            style={{ background: '#5B3FA8', border: 'none', borderRadius: 8, padding: '8px 0', color: T.textPrimary, fontFamily: T.sans, fontSize: 13, fontWeight: 600, cursor: savingGrid ? 'default' : 'pointer', opacity: savingGrid ? 0.6 : 1 }}
          >
            {t('campaign_maps.grid_save')}
          </button>
          {localGrid.enabled && localGrid.size && tokens.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                data-testid="realign-tokens-btn"
                onClick={() => void realignTokens()}
                style={{
                  flex: 1, background: 'transparent', border: '1px solid #3A3450', borderRadius: 8,
                  padding: '6px 0', color: '#C8C4D6', fontFamily: T.sans,
                  fontSize: 12, fontWeight: 600, cursor: 'pointer',
                }}
              >
                {t('campaign_maps.grid_realign_tokens')}
              </button>
              <HelpHint textKey="campaign_maps.grid_realign_help" />
            </div>
          )}
        </div>
      )}

      {/* Token palette — mobile bottom sheet (characters + presets + generic) */}
      {isMaster && isMobile && activePanel === 'presets' && (
        <div data-testid="preset-palette-panel" style={BOTTOM_SHEET}>
          <div style={BOTTOM_SHEET_HDR}>
            <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: 2, textTransform: 'uppercase', color: T.textMuted }}>
              {t('token_presets.palette')}
            </span>
            <button type="button" data-testid="preset-palette-close" onClick={() => { setActivePanel(null); setArmed(null) }} style={{ background: 'transparent', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: 18, lineHeight: 1, padding: 2 }}>×</button>
          </div>

          {/* Section: Characters */}
          {linkedChars.length > 0 && (
            <>
              <span style={{ fontSize: 10, color: T.textMuted, letterSpacing: 1, textTransform: 'uppercase' }}>
                {t('token_presets.palette_section_characters')}
              </span>
              {linkedChars.map(lc => {
                const alreadyOnMap = tokens.some(tok => tok.characterId === lc.characterId)
                const isArmed = armed?.kind === 'character' && armed.characterId === lc.characterId
                return (
                  <button key={lc.characterId} type="button" data-testid={`palette-char-${lc.characterId}`}
                    disabled={alreadyOnMap}
                    onClick={() => {
                      if (alreadyOnMap) return
                      setArmed(isArmed ? null : { kind: 'character', characterId: lc.characterId, name: lc.name, portraitDataUrl: lc.portraitDataUrl })
                      setMarkerMode(false)
                    }}
                    title={alreadyOnMap ? t('token_presets.palette_char_on_map') : lc.name}
                    style={{ display: 'flex', alignItems: 'center', gap: 8, background: isArmed ? 'rgba(212,160,23,0.15)' : 'transparent', border: isArmed ? '1px solid rgba(212,160,23,0.4)' : '1px solid transparent', borderRadius: 6, padding: '8px 10px', cursor: alreadyOnMap ? 'not-allowed' : 'pointer', textAlign: 'left', width: '100%', opacity: alreadyOnMap ? 0.45 : 1 }}
                  >
                    <div style={{ width: 26, height: 26, borderRadius: '50%', flexShrink: 0, background: lc.portraitDataUrl ? undefined : T.accent, backgroundImage: lc.portraitDataUrl ? `url(${lc.portraitDataUrl})` : undefined, backgroundSize: 'cover', backgroundPosition: 'center', border: '2px solid rgba(255,255,255,0.3)' }} />
                    <span style={{ fontSize: 13, color: T.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{lc.name}</span>
                  </button>
                )
              })}
            </>
          )}

          {/* Section: Ready tokens (presets) */}
          {presets.length > 0 && (
            <>
              <span style={{ fontSize: 10, color: T.textMuted, letterSpacing: 1, textTransform: 'uppercase' }}>
                {t('token_presets.palette_section_presets')}
              </span>
              {presets.map(preset => {
                const imgUrl = preset.imagePath ? presetUrls[preset.imagePath] : undefined
                const isArmed = armed?.kind === 'preset' && armed.presetId === preset.id
                return (
                  <button key={preset.id} type="button" data-testid={`preset-palette-item-${preset.id}`}
                    onClick={() => { setArmed(isArmed ? null : { kind: 'preset', presetId: preset.id, label: preset.label, color: preset.color, size: preset.size, imagePath: preset.imagePath, defaultHp: preset.defaultHp ?? null }); setMarkerMode(false) }}
                    style={{ display: 'flex', alignItems: 'center', gap: 8, background: isArmed ? 'rgba(212,160,23,0.15)' : 'transparent', border: isArmed ? '1px solid rgba(212,160,23,0.4)' : '1px solid transparent', borderRadius: 6, padding: '8px 10px', cursor: 'pointer', textAlign: 'left', width: '100%' }}
                  >
                    <div style={{ width: 26, height: 26, borderRadius: '50%', flexShrink: 0, background: imgUrl ? undefined : preset.color, backgroundImage: imgUrl ? `url(${imgUrl})` : undefined, backgroundSize: 'cover', backgroundPosition: 'center', border: '2px solid rgba(255,255,255,0.3)' }} />
                    <span style={{ fontSize: 13, color: T.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{preset.label || '—'}</span>
                  </button>
                )
              })}
            </>
          )}

          {/* Empty state */}
          {presets.length === 0 && linkedChars.length === 0 && (
            <p data-testid="preset-palette-empty" style={{ fontSize: 12, color: T.textMuted, margin: 0, fontStyle: 'italic' }}>
              {t('token_presets.palette_empty')}
            </p>
          )}

          {/* Section: Generic token */}
          {(() => {
            const isArmed = armed?.kind === 'generic'
            return (
              <button type="button" data-testid="palette-generic-item"
                onClick={() => { setArmed(isArmed ? null : { kind: 'generic' }); setMarkerMode(false) }}
                style={{ display: 'flex', alignItems: 'center', gap: 8, background: isArmed ? 'rgba(212,160,23,0.15)' : 'transparent', border: isArmed ? '1px solid rgba(212,160,23,0.4)' : '1px solid rgba(255,255,255,0.08)', borderRadius: 6, padding: '8px 10px', cursor: 'pointer', textAlign: 'left', width: '100%' }}
              >
                <div style={{ width: 26, height: 26, borderRadius: '50%', flexShrink: 0, background: T.textMuted, border: '2px solid rgba(255,255,255,0.3)' }} />
                <span style={{ fontSize: 13, color: T.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {t('campaign_maps.palette_generic_label')}
                </span>
              </button>
            )
          })()}

          {armed && (
            <>
              <p style={{ fontSize: 12, color: '#D4A017', margin: 0 }}>
                {t('token_presets.place_hint').replace('{name}',
                  armed.kind === 'preset' ? armed.label :
                  armed.kind === 'character' ? armed.name :
                  t('campaign_maps.palette_generic_label')
                )}
              </p>
              <button type="button" data-testid="preset-place-done" onClick={() => setArmed(null)}
                style={{ background: 'transparent', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 6, color: T.textPrimary, padding: '6px 12px', cursor: 'pointer', fontSize: 13, fontWeight: 600, fontFamily: T.sans, alignSelf: 'flex-end' }}
              >
                {t('token_presets.place_done')}
              </button>
            </>
          )}
        </div>
      )}

      {/* Area panel — mobile bottom sheet */}
      {isMaster && isMobile && (areaPanelOpen || areaMode) && (
        <div data-testid="area-panel" style={BOTTOM_SHEET}>
          <div style={BOTTOM_SHEET_HDR}>
            <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: 2, textTransform: 'uppercase', color: T.textMuted }}>
              {t('areas.title')}
            </span>
            <button type="button" data-testid="area-panel-close" onClick={() => { setAreaPanelOpen(false); setSelectedAreaId(null); setAreaMode(false); setAreaPreview(null) }} style={{ background: 'transparent', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: 18, lineHeight: 1, padding: 2 }}>×</button>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(['circle', 'square', 'line', 'cone'] as const).map(sh => (
              <button key={sh} type="button" data-testid={`area-shape-${sh}`} onClick={() => setAreaShape(sh)}
                style={{ flex: '1 1 calc(50% - 3px)', padding: '6px 0', borderRadius: 6, cursor: 'pointer', fontSize: 13, background: areaShape === sh ? '#5B3FA8' : 'transparent', color: areaShape === sh ? T.textPrimary : T.textMuted, border: areaShape === sh ? '1px solid #5B3FA8' : '1px solid rgba(255,255,255,0.12)', fontFamily: T.sans }}
              >
                {t(`areas.shape_${sh}` as 'areas.shape_circle')}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <label style={{ fontSize: 11, color: T.textMuted }}>{t('areas.color')}</label>
            <input type="color" data-testid="area-color-input" value={areaColor} onChange={e => setAreaColor(e.target.value)} style={{ height: 36, width: '100%', cursor: 'pointer', borderRadius: 4, border: 'none' }} />
          </div>
          {areaMode && <p style={{ fontSize: 12, color: '#D4A017', margin: 0 }}>{t('areas.draw_hint')}</p>}
          {areas.length > 0 && (
            <div data-testid="area-list" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {areas.map(area => (
                <div
                  key={area.id}
                  data-testid={`area-row-${area.id}`}
                  onClick={() => setSelectedAreaId(prev => (prev === area.id ? null : area.id))}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer',
                    borderRadius: 4, padding: '2px 4px',
                    background: selectedAreaId === area.id ? 'rgba(212,160,23,0.15)' : 'transparent',
                  }}
                >
                  <span style={{ width: 10, height: 10, flexShrink: 0, borderRadius: area.shape === 'circle' ? '50%' : area.shape === 'cone' ? 0 : 2, background: area.color, clipPath: area.shape === 'cone' ? 'polygon(50% 0%,100% 100%,0% 100%)' : undefined }} />
                  <span style={{ fontSize: 12, color: T.textMuted, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t(`areas.shape_${area.shape}` as 'areas.shape_circle')}</span>
                  <button type="button" data-testid={`area-remove-${area.id}`} aria-label={t('areas.remove_one')} onClick={e => { e.stopPropagation(); void handleRemoveArea(area.id) }} style={{ background: 'transparent', border: 'none', color: T.danger, cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: '0 2px' }}>×</button>
                </div>
              ))}
            </div>
          )}
          {areas.length > 0 && !areaMode && (
            <p data-testid="area-select-hint" style={{ fontSize: 12, color: T.textMuted, margin: 0 }}>
              {t('areas.select_hint')}
            </p>
          )}
          {areas.length > 0 && (
            <button type="button" data-testid="area-clear-btn" onClick={() => void handleClearAreas()}
              style={{ background: 'transparent', border: '1px solid rgba(255,255,255,0.15)', borderRadius: 6, color: T.danger, padding: '6px 12px', cursor: 'pointer', fontSize: 13, fontFamily: T.sans }}
            >{t('areas.clear')}</button>
          )}
          {!areaMode ? (
            <button type="button" data-testid="area-draw-start" onClick={() => { setAreaMode(true); setSelectedAreaId(null); setAreaPanelOpen(true) }}
              style={{ background: '#5B3FA8', border: 'none', borderRadius: 6, color: T.textPrimary, padding: '8px 12px', cursor: 'pointer', fontSize: 13, fontFamily: T.sans, fontWeight: 600 }}
            >{t('areas.draw_start')}</button>
          ) : (
            <button type="button" data-testid="area-draw-done" onClick={() => { setAreaMode(false); setAreaPreview(null) }}
              style={{ background: '#5B3FA8', border: 'none', borderRadius: 6, color: T.textPrimary, padding: '8px 12px', cursor: 'pointer', fontSize: 13, fontFamily: T.sans, fontWeight: 600 }}
            >{t('areas.done')}</button>
          )}
        </div>
      )}

      {/* Fog panel — mobile bottom sheet */}
      {isMaster && isMobile && fogMode && (
        <div data-testid="fog-config-panel" style={BOTTOM_SHEET}>
          <div style={BOTTOM_SHEET_HDR}>
            <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: 2, textTransform: 'uppercase', color: T.textMuted }}>
              {t('campaign_maps.fog_title')}
            </span>
            <button type="button" data-testid="fog-done-btn" onClick={() => setFogMode(false)} style={{ background: 'transparent', border: 'none', color: T.textPrimary, cursor: 'pointer', fontSize: 12, fontWeight: 600, fontFamily: T.sans }}>
              {t('campaign_maps.fog_done')}
            </button>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: T.textPrimary, fontSize: 14, cursor: 'pointer' }}>
            <input type="checkbox" data-testid="fog-enable-toggle" checked={fog.enabled} onChange={() => handleToggleFogEnabled()} />
            {t('campaign_maps.fog_enable')}
          </label>
          <div style={{ display: 'flex', gap: 4 }}>
            <button type="button" data-testid="fog-brush-reveal" onClick={() => setBrush('reveal')}
              style={{ flex: 1, padding: '8px 0', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontFamily: T.sans, fontWeight: 600, background: brush === 'reveal' ? '#5B3FA8' : 'transparent', color: brush === 'reveal' ? T.textPrimary : T.textMuted, border: '1px solid rgba(255,255,255,0.15)' }}
            >{t('campaign_maps.fog_brush_reveal')}</button>
            <button type="button" data-testid="fog-brush-hide" onClick={() => setBrush('hide')}
              style={{ flex: 1, padding: '8px 0', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontFamily: T.sans, fontWeight: 600, background: brush === 'hide' ? '#5B3FA8' : 'transparent', color: brush === 'hide' ? T.textPrimary : T.textMuted, border: '1px solid rgba(255,255,255,0.15)' }}
            >{t('campaign_maps.fog_brush_hide')}</button>
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            <button type="button" data-testid="fog-reveal-all" onClick={() => handleRevealAll()}
              style={{ flex: 1, padding: '8px 0', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontFamily: T.sans, border: '1px solid rgba(255,255,255,0.15)', background: 'transparent', color: T.textPrimary }}
            >{t('campaign_maps.fog_reveal_all')}</button>
            <button type="button" data-testid="fog-hide-all" onClick={() => handleHideAll()}
              style={{ flex: 1, padding: '8px 0', borderRadius: 6, cursor: 'pointer', fontSize: 13, fontFamily: T.sans, border: '1px solid rgba(255,255,255,0.15)', background: 'transparent', color: T.textPrimary }}
            >{t('campaign_maps.fog_hide_all')}</button>
          </div>
          <p style={{ fontSize: 12, color: '#D4A017', margin: 0 }}>{t('campaign_maps.fog_paint_hint')}</p>
        </div>
      )}

      <MapContainer
        key={map.id}
        crs={L.CRS.Simple}
        bounds={bounds}
        minZoom={-4}
        maxZoom={4}
        doubleClickZoom={false}
        style={{ height: '100%', width: '100%', background: T.bg }}
        attributionControl={false}
      >
        <InvalidateOnChange dep={expanded} />
        <ZoomScaleTracker onScale={setPxPerUnit} />
        <ImageOverlay url={signedUrl} bounds={bounds} />

        {/* Square grid overlay — pointer-events:none so it never blocks pan/markers */}
        {gridLines && (
          <SVGOverlay
            bounds={bounds}
            attributes={{ viewBox: `0 0 ${map.width} ${map.height}`, style: 'pointer-events: none' }}
          >
            {gridLines.map((line, i) => (
              <line
                key={i}
                x1={line.x1} y1={line.y1}
                x2={line.x2} y2={line.y2}
                stroke={localGrid.color}
                strokeOpacity={0.5}
                vectorEffect="non-scaling-stroke"
                strokeWidth={1}
              />
            ))}
          </SVGOverlay>
        )}

        {/* Area shapes — pointer-events:none; visible to all */}
        {(areas.length > 0 || areaPreview) && (
          <SVGOverlay
            bounds={bounds}
            attributes={{
              viewBox: `0 0 ${map.width} ${map.height}`,
              style: 'pointer-events: none',
              'data-testid': 'areas-overlay',
            }}
          >
            {areas.map(area => {
              const selected = area.id === selectedAreaId
              const sw = selected ? 4 : 2
              const dash = selected ? '6 4' : undefined
              if (area.shape === 'circle') {
                return (
                  <circle
                    key={area.id}
                    cx={area.x}
                    cy={area.y}
                    r={area.radius}
                    fill={area.color}
                    fillOpacity={0.28}
                    stroke={area.color}
                    strokeOpacity={0.9}
                    strokeWidth={sw}
                    strokeDasharray={dash}
                    vectorEffect="non-scaling-stroke"
                  />
                )
              }
              if (area.shape === 'square') {
                return (
                  <rect
                    key={area.id}
                    x={area.x - area.radius}
                    y={area.y - area.radius}
                    width={area.radius * 2}
                    height={area.radius * 2}
                    fill={area.color}
                    fillOpacity={0.28}
                    stroke={area.color}
                    strokeOpacity={0.9}
                    strokeWidth={sw}
                    strokeDasharray={dash}
                    vectorEffect="non-scaling-stroke"
                  />
                )
              }
              if (area.shape === 'line') {
                const lineW = localGrid.enabled && localGrid.size && localGrid.size > 0 ? localGrid.size : 10
                return (
                  <line
                    key={area.id}
                    x1={area.x} y1={area.y}
                    x2={area.x2 ?? area.x} y2={area.y2 ?? area.y}
                    stroke={area.color}
                    strokeOpacity={0.9}
                    strokeLinecap="round"
                    strokeWidth={selected ? lineW + 2 : lineW}
                    strokeDasharray={dash}
                    vectorEffect="non-scaling-stroke"
                  />
                )
              }
              if (area.shape === 'cone') {
                const x2v = area.x2 ?? area.x
                const y2v = area.y2 ?? area.y
                const dx = x2v - area.x, dy = y2v - area.y
                const L = Math.sqrt(dx * dx + dy * dy)
                if (L === 0) return null
                const ux = dx / L, uy = dy / L
                const nx = -uy, ny = ux
                const half = L / 2
                const points = `${area.x},${area.y} ${x2v + nx * half},${y2v + ny * half} ${x2v - nx * half},${y2v - ny * half}`
                return (
                  <polygon
                    key={area.id}
                    points={points}
                    fill={area.color}
                    fillOpacity={0.28}
                    stroke={area.color}
                    strokeOpacity={0.9}
                    strokeWidth={sw}
                    strokeDasharray={dash}
                    vectorEffect="non-scaling-stroke"
                  />
                )
              }
              return null
            })}
            {selectedAreaId && (() => {
              const a = areas.find(x => x.id === selectedAreaId)
              if (!a) return null
              const hr = 6 / (pxPerUnit || 1)
              return areaHandles(a).map((h, i) => (
                <circle
                  key={`handle-${i}`}
                  data-testid={`area-handle-${h.kind}`}
                  cx={h.x} cy={h.y} r={hr}
                  fill="#fff" stroke={a.color} strokeWidth={2}
                  vectorEffect="non-scaling-stroke"
                  style={{ pointerEvents: 'none' }}
                />
              ))
            })()}
            {areaPreview && areaPreview.radius > 0 && (() => {
              const p = areaPreview
              const sharedPreviewProps = {
                fill: p.color, fillOpacity: 0.18,
                stroke: p.color, strokeOpacity: 0.7,
                strokeWidth: 2, strokeDasharray: '6 4',
                vectorEffect: 'non-scaling-stroke' as const,
              }
              let previewEl: React.ReactNode = null
              if (p.shape === 'circle') {
                previewEl = <circle cx={p.x} cy={p.y} r={p.radius} {...sharedPreviewProps} />
              } else if (p.shape === 'square') {
                previewEl = (
                  <rect
                    x={p.x - p.radius} y={p.y - p.radius}
                    width={p.radius * 2} height={p.radius * 2}
                    {...sharedPreviewProps}
                  />
                )
              } else if (p.shape === 'line') {
                const lineW = localGrid.enabled && localGrid.size && localGrid.size > 0 ? localGrid.size : 10
                previewEl = (
                  <line
                    x1={p.x} y1={p.y}
                    x2={p.x2 ?? p.x} y2={p.y2 ?? p.y}
                    stroke={p.color} strokeOpacity={0.7}
                    strokeLinecap="round" strokeWidth={lineW}
                    strokeDasharray="6 4"
                    vectorEffect="non-scaling-stroke"
                  />
                )
              } else if (p.shape === 'cone') {
                const x2v = p.x2 ?? p.x
                const y2v = p.y2 ?? p.y
                const dx = x2v - p.x, dy = y2v - p.y
                const L = Math.sqrt(dx * dx + dy * dy)
                if (L > 0) {
                  const ux = dx / L, uy = dy / L
                  const nx = -uy, ny = ux
                  const half = L / 2
                  const pts = `${p.x},${p.y} ${x2v + nx * half},${y2v + ny * half} ${x2v - nx * half},${y2v - ny * half}`
                  previewEl = <polygon points={pts} {...sharedPreviewProps} />
                }
              }

              // Size label — only when grid is enabled
              const cellPx = localGrid.enabled && localGrid.size && localGrid.size > 0 ? localGrid.size : null
              let labelEl: React.ReactNode = null
              if (cellPx) {
                const measuredPx = p.shape === 'square' ? p.radius * 2 : p.radius
                const cells = Math.round(measuredPx / cellPx)
                const feet = cells * 5
                const labelText = `${feet} ft (${cells}\u25a1)`
                const fontSize = 12 / pxPerUnit
                // Label position: midpoint for line/cone, centre for circle/square
                const lx = (p.shape === 'line' || p.shape === 'cone') && p.x2 !== undefined
                  ? (p.x + p.x2) / 2 : p.x
                const ly = (p.shape === 'line' || p.shape === 'cone') && p.y2 !== undefined
                  ? (p.y + p.y2) / 2 : p.y
                labelEl = (
                  <text
                    x={lx} y={ly}
                    fontSize={fontSize}
                    fill="white"
                    stroke="#15121C"
                    strokeWidth={fontSize * 0.15}
                    paintOrder="stroke"
                    textAnchor="middle"
                    dominantBaseline="middle"
                    data-testid="area-size-label"
                  >
                    {labelText}
                  </text>
                )
              }

              return <>{previewEl}{labelEl}</>
            })()}
          </SVGOverlay>
        )}

        {/* Ruler overlay — pointer-events:none; owner + broadcast */}
        {rulerSegment && (
          <SVGOverlay
            bounds={bounds}
            attributes={{
              viewBox: `0 0 ${map.width} ${map.height}`,
              style: 'pointer-events: none',
              'data-testid': 'ruler-overlay',
            }}
          >
            <line
              x1={rulerSegment.x1} y1={rulerSegment.y1}
              x2={rulerSegment.x2} y2={rulerSegment.y2}
              stroke="#D4A017"
              strokeOpacity={0.9}
              strokeWidth={2}
              strokeDasharray="6 3"
              vectorEffect="non-scaling-stroke"
            />
            {(() => {
              const cellPx = localGrid.enabled && localGrid.size && localGrid.size > 0 ? localGrid.size : null
              if (!cellPx) return null
              const dx = rulerSegment.x2 - rulerSegment.x1
              const dy = rulerSegment.y2 - rulerSegment.y1
              const len = Math.hypot(dx, dy)
              const cells = Math.round(len / cellPx)
              const feet = cells * 5
              const labelText = `${feet} ft (${cells}\u25a1)`
              const fontSize = 12 / pxPerUnit
              const lx = (rulerSegment.x1 + rulerSegment.x2) / 2
              const ly = (rulerSegment.y1 + rulerSegment.y2) / 2
              return (
                <text
                  x={lx} y={ly}
                  fontSize={fontSize}
                  fill="white"
                  stroke="#15121C"
                  strokeWidth={fontSize * 0.15}
                  paintOrder="stroke"
                  textAnchor="middle"
                  dominantBaseline="middle"
                  data-testid="ruler-label"
                >
                  {labelText}
                </text>
              )
            })()}
          </SVGOverlay>
        )}

        {/* Fog of war mask — pointer-events:none so it never blocks pan/markers */}
        {fog.enabled && (
          <SVGOverlay
            bounds={bounds}
            attributes={{
              viewBox: `0 0 ${map.width} ${map.height}`,
              style: 'pointer-events: none',
              'data-testid': 'fog-overlay',
            }}
          >
            <defs>
              <mask id={`fog-${map.id}`}>
                <rect x={0} y={0} width={map.width} height={map.height} fill="white" />
                {fogRevealedRects}
              </mask>
            </defs>
            <rect
              x={0}
              y={0}
              width={map.width}
              height={map.height}
              fill="#0a0a0f"
              fillOpacity={isMaster ? 0.5 : 1}
              mask={`url(#fog-${map.id})`}
            />
          </SVGOverlay>
        )}

        {isMaster && (
          <>
            <MapClickHandler
              onDblClick={latlng => {
                if (fogMode || areaMode || rulerMode || markerMode || armed) return
                triggerPing(latlng)
              }}
              onSingleClick={latlng => {
                if (fogMode) return
                if (areaMode) return  // area drawing handled by AreaInteraction
                if (rulerMode) return
                if (markerMode) { setPendingLatLng(latlng); setPendingLabel(''); return }
                if (!armed) return
                void placeArmed(latlng)
              }}
            />
            <ArmedCursorEffect armed={!!armed} />
          </>
        )}

        {/* Broadcast screen: double-click also triggers ping (the viewer posts to the channel) */}
        {broadcast && (
          <MapClickHandler onDblClick={latlng => triggerPing(latlng)} />
        )}

        {/* Fog drag-paint: disables pan in fogMode, handles mousedown/mousemove/mouseup */}
        {isMaster && (
          <FogInteraction
            fogMode={fogMode}
            onPaint={handleFogPaint}
            onCommit={handleFogCommit}
          />
        )}

        {isMaster && (
          <AreaInteraction
            areaMode={areaMode}
            onStart={handleAreaStart}
            onMove={handleAreaMove}
            onEnd={handleAreaEnd}
            selectedId={selectedAreaId}
            areasRef={areasRef}
            mapHeight={map.height}
            pxPerUnit={pxPerUnit}
          />
        )}

        {/* Area move/resize interaction — active when an area is selected (resize also during draw mode) */}
        <AreaEditInteraction
          active={isMaster && !broadcast && selectedAreaId != null}
          allowMove={!areaMode}
          selectedId={selectedAreaId}
          mapHeight={map.height}
          lineWidth={localGrid.enabled && localGrid.size && localGrid.size > 0 ? localGrid.size : 10}
          pxPerUnit={pxPerUnit}
          areasRef={areasRef}
          onDraftSet={handleAreaDraftSet}
          onCommit={handleAreaCommit}
        />

        {isMaster && (
          <RulerDragHandler
            rulerMode={rulerMode}
            onStart={handleRulerStart}
            onMove={handleRulerMove}
            onEnd={handleRulerEnd}
          />
        )}

        {/* Existing markers */}
        {markers.map(m => (
          <Marker key={m.id} position={[m.y, m.x]} icon={pinIcon}>
            <Popup>
              <div
                data-testid={`marker-popup-${m.id}`}
                style={{ fontFamily: T.sans, minWidth: 120 }}
              >
                {editingId === m.id ? (
                  <>
                    <input
                      data-testid={`marker-label-input-${m.id}`}
                      value={editingLabel}
                      onChange={e => setEditingLabel(e.target.value)}
                      placeholder={t('campaign_maps.marker_label_placeholder')}
                      style={{
                        width: '100%', marginBottom: 6, padding: '3px 6px',
                        borderRadius: 4, boxSizing: 'border-box', fontSize: 16,
                      }}
                    />
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        data-testid={`marker-save-btn-${m.id}`}
                        onClick={() => void handleRenameMarker(m.id)}
                        style={{ flex: 1, padding: '8px 0', borderRadius: 4, cursor: 'pointer', fontSize: 13 }}
                      >
                        {t('campaign_maps.marker_rename')}
                      </button>
                      <button
                        type="button"
                        data-testid={`marker-cancel-rename-${m.id}`}
                        onClick={() => setEditingId(null)}
                        style={{ flex: 1, padding: '8px 0', borderRadius: 4, cursor: 'pointer', fontSize: 13 }}
                      >
                        {t('campaign_maps.marker_cancel')}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div
                      data-testid={`marker-label-${m.id}`}
                      style={{ fontSize: 13, marginBottom: isMaster ? 6 : 0, color: '#333' }}
                    >
                      {m.label || t('campaign_maps.marker_empty_label')}
                    </div>
                    {isMaster && (
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          type="button"
                          data-testid={`marker-rename-${m.id}`}
                          onClick={() => { setEditingId(m.id); setEditingLabel(m.label) }}
                          style={{ flex: 1, padding: '8px 0', borderRadius: 4, cursor: 'pointer', fontSize: 13 }}
                        >
                          {t('campaign_maps.marker_rename')}
                        </button>
                        <button
                          type="button"
                          data-testid={`marker-remove-${m.id}`}
                          onClick={() => void handleDeleteMarker(m.id)}
                          style={{ flex: 1, padding: '8px 0', borderRadius: 4, cursor: 'pointer', fontSize: 13, color: T.danger }}
                        >
                          {t('campaign_maps.marker_remove')}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </Popup>
          </Marker>
        ))}

        {/* Pending (new) marker for owner click-to-add flow */}
        {pendingLatLng && (
          <Marker position={[pendingLatLng.lat, pendingLatLng.lng]} icon={pinIcon}>
            <Popup>
              <div data-testid="pending-marker" style={{ fontFamily: T.sans, minWidth: 120 }}>
                <input
                  data-testid="pending-label-input"
                  value={pendingLabel}
                  onChange={e => setPendingLabel(e.target.value)}
                  placeholder={t('campaign_maps.marker_label_placeholder')}
                  style={{
                    width: '100%', marginBottom: 6, padding: '3px 6px',
                    borderRadius: 4, boxSizing: 'border-box', fontSize: 16,
                  }}
                />
                <div style={{ display: 'flex', gap: 4 }}>
                  <button
                    type="button"
                    data-testid="pending-add-btn"
                    onClick={() => void handleAddMarker()}
                    disabled={savingPending}
                    style={{ flex: 1, padding: '8px 0', borderRadius: 4, cursor: 'pointer', fontSize: 13 }}
                  >
                    {t('campaign_maps.marker_save')}
                  </button>
                  <button
                    type="button"
                    data-testid="pending-cancel-btn"
                    onClick={() => setPendingLatLng(null)}
                    style={{ flex: 1, padding: '8px 0', borderRadius: 4, cursor: 'pointer', fontSize: 13 }}
                  >
                    {t('campaign_maps.marker_cancel')}
                  </button>
                </div>
              </div>
            </Popup>
          </Marker>
        )}

        {/* Tokens — disc (or circular image) + label; owner can drag (snap) and edit/remove */}
        {tokens.filter(tok => !isTokenHiddenForViewer(tok)).map(tok => {
          const imageUrl = tok.imagePath ? (tokenImageUrlsByPath[tok.imagePath] ?? null) : null
          const conditionChips = tok.conditions
            .filter((c): c is ConditionKey => CONDITION_KEYS.includes(c as ConditionKey))
            .map(c => ({ abbr: t(`conditions.${c}.abbr` as Parameters<typeof t>[0]), color: CONDITION_COLOR[c] }))
          return (
            <Marker
              key={tok.id}
              position={[tok.y, tok.x]}
              icon={getTokenIcon(tok.color, tok.size, localGrid.size, pxPerUnit, imageUrl, conditionChips, tok.label || undefined)}
              draggable={isMaster && !areaMode && !fogMode && !rulerMode}
              {...(isMaster ? {
                eventHandlers: {
                  click() {
                    // Reciprocal highlight: clicking a token highlights the linked combatant in the panel
                    const linked = tracker.combatants.find(c => c.tokenId === tok.id)
                    if (linked) triggerHighlight({ combatantId: linked.id })
                  },
                  dragstart() {
                    draggingTokenIdRef.current = tok.id
                  },
                  dragend(e: L.DragEndEvent) {
                    draggingTokenIdRef.current = null
                    const latlng = (e.target as L.Marker).getLatLng()
                    const snapped = snapTokenPos(latlng.lng, latlng.lat, tok.size)
                    setTokens(prev => prev.map(tk => tk.id === tok.id ? { ...tk, x: snapped.x, y: snapped.y } : tk))
                    void updateMapToken(tok.id, { x: snapped.x, y: snapped.y }).catch(() => {})
                  },
                },
              } : {})}
            >
              <Popup>
                {isMaster ? (
                  <TokenPopupContent
                    token={tok}
                    campaignId={map.campaignId}
                    onSave={(id, patch) => void handleSaveToken(id, patch)}
                    onRemove={id => void handleRemoveToken(id)}
                    onUploadImage={(tokenId, file) => void handleUploadTokenImage(tokenId, file)}
                    onRemoveImage={(tokenId, imagePath) => void handleRemoveTokenImage(tokenId, imagePath)}
                    onPickCharacterPortrait={(tokenId, dataUrl, charId) => void handlePickCharacterPortrait(tokenId, dataUrl, charId)}
                    onToggleCondition={(tokenId, key) => void handleToggleCondition(tokenId, key)}
                  />
                ) : (
                  <div data-testid={`token-popup-${tok.id}`} style={{ fontFamily: T.sans }}>
                    <span data-testid={`token-label-${tok.id}`}>
                      {tok.label || t('campaign_maps.marker_empty_label')}
                    </span>
                  </div>
                )}
              </Popup>
            </Marker>
          )
        })}

        {/* Highlight ring — pulsing ring overlaid on the spotlighted token (master only) */}
        {(isMaster || broadcast) && highlight.tokenId && (() => {
          const tok = tokens.find(tk => tk.id === highlight.tokenId && !isTokenHiddenForViewer(tk))
          if (!tok) return null
          const d = Math.round(tokenDiameterPx(tok.size, localGrid.size, pxPerUnit))
          const rd = d + 10
          const ringIcon = L.divIcon({
            className: '',
            html: `<div data-testid="token-highlight-ring" style="width:${rd}px;height:${rd}px;border-radius:50%;border:3px solid #EC4899;box-sizing:border-box;animation:tbt-token-pulse 0.7s ease-in-out infinite;pointer-events:none;"></div>`,
            iconSize:   [rd, rd],
            iconAnchor: [rd / 2, rd / 2],
          })
          return <Marker key={`ring-${tok.id}`} position={[tok.y, tok.x]} icon={ringIcon} interactive={false} />
        })()}

        {/* Map ping — expanding ring visible on both master and broadcast screens */}
        {ping && (() => {
          const rd = 64
          const pingIcon = L.divIcon({
            className: '',
            html: `<div data-testid="map-ping" style="width:${rd}px;height:${rd}px;border-radius:50%;border:3px solid #22D3EE;box-sizing:border-box;animation:tbt-ping 1.1s ease-out forwards;pointer-events:none;"></div>`,
            iconSize:   [rd, rd],
            iconAnchor: [rd / 2, rd / 2],
          })
          return <Marker key={ping.id} position={[ping.y, ping.x]} icon={pingIcon} interactive={false} />
        })()}
      </MapContainer>

      {/* GM dice panel — absolute inside the relative viewer wrapper (avoids backdrop-filter clipping) */}
      {isMaster && !broadcast && diceOpen && (
        <div style={{ position: 'absolute', top: 12, bottom: 80, right: 24, zIndex: 1001, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
          <DicePanel onClose={() => setDiceOpen(false)} />
        </div>
      )}

      {/* GM dice FAB — owner only, not in broadcast */}
      {isMaster && !broadcast && (
        <button
          type="button"
          data-testid="viewer-dice-fab"
          data-dice-ui
          onClick={() => setDiceOpen(v => !v)}
          title={t('dice.title')}
          style={{
            position: 'absolute', bottom: 24, right: 24, zIndex: 1000,
            width: 48, height: 48,
            borderRadius: '50%',
            background: '#5B3FA8',
            border: '2px solid #7B5FC8',
            color: '#fff',
            fontSize: 22, lineHeight: 1,
            cursor: 'pointer',
            boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          ⚄
        </button>
      )}
    </div>
    </>
  )
}
