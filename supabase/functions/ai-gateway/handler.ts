// handler.ts — TBT-RPG AI Gateway
// Pure TypeScript (no Deno-specific imports); injectable db client for testability.
// Implements: MCP Streamable HTTP stateless at /mcp + REST at /v1/.

import {
  startCombat,
  endCombat,
  nextTurn,
  prevTurn,
  addCombatant,
  removeCombatant,
  setCombatantHp,
} from './initiative.ts'
import type { Combatant, InitiativeTracker } from './initiative.ts'
import { autoNumberLabel } from './labels.ts'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface RpcResult<T = unknown> {
  data: T | null
  error: { message: string; code?: string } | null
}

export interface StorageBucket {
  copy(from: string, to: string): Promise<{ error: { message: string } | null }>
  list(prefix: string): Promise<{
    data: Array<{ name: string }> | null
    error: { message: string } | null
  }>
  download(path: string): Promise<{
    data: Blob | null
    error: { message: string } | null
  }>
  upload(
    path: string,
    body: Blob,
    options?: { contentType?: string; upsert?: boolean },
  ): Promise<{ error: { message: string } | null }>
  remove(paths: string[]): Promise<{ error: { message: string } | null }>
}

export interface DbClient {
  rpc<T = unknown>(
    fn: string,
    args?: Record<string, unknown>,
  ): Promise<RpcResult<T>>
  storage: {
    from(bucket: string): StorageBucket
  }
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
  {
    name: 'create_token',
    description: 'Create a new token on a map. Requires write scope. Returns the created token.',
    inputSchema: {
      type: 'object',
      properties: {
        map_id:       { type: 'string',  description: 'UUID of the target map' },
        x:            { type: 'number',  description: 'X position (Leaflet lng, 0=left edge)' },
        y:            { type: 'number',  description: 'Y position (Leaflet lat, 0=bottom edge)' },
        label:        { type: 'string',  description: 'Token label (optional)' },
        color:        { type: 'string',  description: 'Hex color e.g. #C0392B (optional)' },
        size:         { type: 'integer', description: 'Size in grid cells 1–5 (optional, default 1)' },
        hp_max:       { type: 'integer', description: 'Max HP (optional)' },
        character_id: { type: 'string',  description: 'ID of a character linked to this campaign (optional)' },
      },
      required: ['map_id', 'x', 'y'],
    },
  },
  {
    name: 'move_token',
    description: 'Move an existing token to a new position. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        token_id: { type: 'string', description: 'UUID of the token to move' },
        x:        { type: 'number', description: 'New X position (Leaflet lng)' },
        y:        { type: 'number', description: 'New Y position (Leaflet lat)' },
      },
      required: ['token_id', 'x', 'y'],
    },
  },
  {
    name: 'update_token',
    description: 'Update token fields (partial patch). Requires write scope. Allowed patch keys: label, color, size, conditions, characterId, hpMax.',
    inputSchema: {
      type: 'object',
      properties: {
        token_id: { type: 'string', description: 'UUID of the token to update' },
        patch: {
          type: 'object',
          description: 'Partial update. Allowed keys: label, color, size, conditions, characterId, hpMax',
          properties: {
            label:       { type: 'string' },
            color:       { type: 'string' },
            size:        { type: 'integer' },
            conditions:  { type: 'array', items: { type: 'string' } },
            characterId: { type: 'string' },
            hpMax:       { type: 'integer' },
          },
        },
      },
      required: ['token_id', 'patch'],
    },
  },
  {
    name: 'delete_token',
    description: 'Delete a token from a map and remove its image from storage when it has one. Returns {deleted, id, imagePath, imageRemoved}; if image removal fails the token is still deleted and imageRemovalError explains why. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        token_id: { type: 'string', description: 'UUID of the token to delete' },
      },
      required: ['token_id'],
    },
  },
  {
    name: 'publish_map',
    description: 'Publish or hide a map. Requires write scope. When published=true the map becomes visible to players; when false it is hidden. This change takes effect immediately for all viewers.',
    inputSchema: {
      type: 'object',
      properties: {
        map_id:    { type: 'string',  description: 'UUID of the map' },
        published: { type: 'boolean', description: 'true to publish (visible to players), false to hide' },
      },
      required: ['map_id', 'published'],
    },
  },
  {
    name: 'set_fog',
    description: 'Control fog of war on a map. Requires write scope. enabled=false means fog is off (all visible). enabled=true with reveal="none" covers all cells; reveal="all" reveals all cells. Omit reveal to keep current revealed state.',
    inputSchema: {
      type: 'object',
      properties: {
        map_id:  { type: 'string',  description: 'UUID of the map' },
        enabled: { type: 'boolean', description: 'Enable or disable fog of war (optional)' },
        reveal:  { type: 'string',  enum: ['all', 'none'], description: '"all" reveals every cell, "none" covers every cell (optional)' },
      },
      required: ['map_id'],
    },
  },
  // ── Combat / Initiative tools (Fatia 3) ─────────────────────────────────────
  // Each write operation reads the current tracker (1 audit line: read/get_combat)
  // then persists via ai_set_initiative (1 audit line: write/<op>).
  // The 2 audit lines per operation are legitimate (distinct read + write ops),
  // not the duplicate-audit bug from Fatia 1.
  {
    name: 'start_combat',
    description: 'Start combat: sorts combatants by initiative (descending), sets round to 1 and activates the highest-initiative combatant. Requires write scope.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'end_combat',
    description: 'End combat: clears the active combatant and resets round to 1 without removing combatants. Requires write scope.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'next_turn',
    description: 'Advance to the next combatant in initiative order. Wraps to the first combatant and increments the round when at the end of the list. Requires write scope.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'prev_turn',
    description: 'Go back to the previous combatant in initiative order. Wraps to the last combatant and decrements the round (minimum 1) when at the start. Requires write scope.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'add_combatant',
    description: 'Add a new combatant to the initiative tracker. Does not automatically start combat. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        name:         { type: 'string',  description: 'Combatant name (required)' },
        initiative:   { type: 'number',  description: 'Initiative roll result (required)' },
        hp_current:   { type: 'integer', description: 'Current HP (optional)' },
        hp_max:       { type: 'integer', description: 'Maximum HP (optional; defaults to hp_current when only hp_current is given)' },
        character_id: { type: 'string',  description: 'Linked character ID from list_characters (optional)' },
        token_id:     { type: 'string',  description: 'Linked map token UUID (optional)' },
      },
      required: ['name', 'initiative'],
    },
  },
  {
    name: 'remove_combatant',
    description: 'Remove a combatant from the initiative tracker. If the removed combatant was active, anchors to the next one in sorted order. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        combatant_id: { type: 'string', description: 'ID of the combatant to remove' },
      },
      required: ['combatant_id'],
    },
  },
  {
    name: 'set_combatant_hp',
    description: 'Set the HP of a combatant. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        combatant_id: { type: 'string',  description: 'ID of the combatant' },
        current:      { type: 'integer', description: 'New current HP (required)' },
        max:          { type: 'integer', description: 'New max HP (optional; preserves existing max when omitted)' },
      },
      required: ['combatant_id', 'current'],
    },
  },
  // ── Preset tools (Fatia 4) ──────────────────────────────────────────────────
  {
    name: 'list_presets',
    description: 'List token presets defined for this campaign. Each preset has id, label, color, size, hasImage and defaultHp.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'place_preset',
    description: 'Place a token preset on a map. Creates the token with the preset\'s label, color, size and default HP, and copies the preset\'s artwork to the new token. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        map_id:    { type: 'string', description: 'UUID of the target map' },
        preset_id: { type: 'string', description: 'UUID of the preset to place' },
        x:         { type: 'number', description: 'X position (Leaflet lng, 0=left edge)' },
        y:         { type: 'number', description: 'Y position (Leaflet lat, 0=bottom edge)' },
      },
      required: ['map_id', 'preset_id', 'x', 'y'],
    },
  },
  {
    name: 'place_character',
    description: 'Place a linked player character on a map as a token labelled with the character\'s name, copying the character\'s portrait to the token when one exists. Fails if the character already has a token on that map. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        map_id:       { type: 'string',  description: 'UUID of the target map' },
        character_id: { type: 'string',  description: 'ID of a character linked to this campaign (from list_characters)' },
        x:            { type: 'number',  description: 'X position (Leaflet lng, 0=left edge)' },
        y:            { type: 'number',  description: 'Y position (Leaflet lat, 0=bottom edge)' },
        color:        { type: 'string',  description: 'Hex color e.g. #C0392B (optional)' },
        size:         { type: 'integer', description: 'Size in grid cells 1–5 (optional, default 1)' },
      },
      required: ['map_id', 'character_id', 'x', 'y'],
    },
  },
  {
    name: 'upload_token_image',
    description: 'Upload an image for an existing token, replacing its current image. Pass image_base64 either as a data URL (data:image/png;base64,...) or as raw base64 with content_type (image/png, image/jpeg or image/webp). Decoded size limit is 2 MiB. The previous image object is removed from storage when the extension changes. Returns {id, imagePath, previousImagePath, previousImageRemoved}. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        token_id:     { type: 'string', description: 'UUID of the token' },
        image_base64: { type: 'string', description: 'Image as a data URL (data:image/png;base64,...) or raw base64. PNG, JPEG or WebP, up to 2 MiB decoded.' },
        content_type: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp'], description: 'MIME type of the image; required for raw base64, optional (and must match) for a data URL' },
      },
      required: ['token_id', 'image_base64'],
    },
  },
  {
    name: 'create_area',
    description: 'Create a map area (spell/terrain template). shape is circle, square, line or cone. x/y is the centre (circle/square) or start point (line/cone); radius is the distance from x/y (for line/cone, the length) and must be > 0 and no larger than the map diagonal. x2/y2 (the tip) are required for line/cone and must be omitted for circle/square. color is an optional hex color (default #E0562D, the UI default). Coordinates must be inside the map bounds. Returns the created area. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        map_id: { type: 'string', description: 'UUID of the target map' },
        shape:  { type: 'string', enum: ['circle', 'square', 'line', 'cone'], description: 'Area shape' },
        x:      { type: 'number', description: 'Centre/start X (Leaflet lng, 0=left edge)' },
        y:      { type: 'number', description: 'Centre/start Y (Leaflet lat, 0=bottom edge)' },
        radius: { type: 'number', description: 'Radius/length in map units (> 0, at most the map diagonal)' },
        x2:     { type: 'number', description: 'Tip X (line/cone only, required for those shapes)' },
        y2:     { type: 'number', description: 'Tip Y (line/cone only, required for those shapes)' },
        color:  { type: 'string', description: 'Hex color e.g. #E0562D (optional)' },
      },
      required: ['map_id', 'shape', 'x', 'y', 'radius'],
    },
  },
  {
    name: 'update_area',
    description: 'Update a map area (partial patch). Allowed patch keys: x, y, radius, x2, y2, color. The shape cannot be changed (delete and recreate instead), mirroring the UI. x2/y2 only apply to line/cone and cannot be cleared on those shapes. The merged geometry is revalidated against the map bounds. Returns the updated area. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        area_id: { type: 'string', description: 'UUID of the area to update' },
        patch: {
          type: 'object',
          description: 'Partial update. Allowed keys: x, y, radius, x2, y2, color',
          properties: {
            x:      { type: 'number' },
            y:      { type: 'number' },
            radius: { type: 'number' },
            x2:     { type: 'number' },
            y2:     { type: 'number' },
            color:  { type: 'string' },
          },
        },
      },
      required: ['area_id', 'patch'],
    },
  },
  {
    name: 'delete_area',
    description: 'Delete a single map area. Returns {deleted, id, mapId}. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        area_id: { type: 'string', description: 'UUID of the area to delete' },
      },
      required: ['area_id'],
    },
  },
  {
    name: 'create_map',
    description: 'Create a new map from an agent-supplied image, mirroring the UI upload. Pass image_base64 either as a data URL (data:image/png;base64,...) or as raw base64 with content_type (image/png, image/jpeg or image/webp); external URLs are not accepted. Decoded size limit is 5 MiB (the UI allows 10 MB). Width/height are read from the image header. The map is born hidden (published=false) unless published=true. Optional grid: grid_enabled, grid_size, grid_offset_x, grid_offset_y, grid_color (defaults mirror the table: grid off, no size, offsets 0, color #5DCAA5). Campaign limit is 20 maps, like the UI. Returns the created map. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        name:          { type: 'string',  description: 'Map name (required, up to 100 characters)' },
        image_base64:  { type: 'string',  description: 'Map image as a data URL (data:image/png;base64,...) or raw base64. PNG, JPEG or WebP, up to 5 MiB decoded.' },
        content_type:  { type: 'string',  enum: ['image/png', 'image/jpeg', 'image/webp'], description: 'MIME type of the image; required for raw base64, optional (and must match) for a data URL' },
        published:     { type: 'boolean', description: 'Publish immediately to players (optional, default false = hidden)' },
        grid_enabled:  { type: 'boolean', description: 'Enable the grid (optional, default false)' },
        grid_size:     { type: 'number',  description: 'Grid cell size in map units, > 0 (optional, default none)' },
        grid_offset_x: { type: 'number',  description: 'Grid X offset (optional, default 0)' },
        grid_offset_y: { type: 'number',  description: 'Grid Y offset (optional, default 0)' },
        grid_color:    { type: 'string',  description: 'Grid hex color e.g. #5DCAA5 (optional, default #5DCAA5)' },
      },
      required: ['name', 'image_base64'],
    },
  },
  {
    name: 'clear_areas',
    description: 'Delete every area on a map (mirrors the UI clear-areas action). Returns {mapId, deletedCount}. Requires write scope.',
    inputSchema: {
      type: 'object',
      properties: {
        map_id: { type: 'string', description: 'UUID of the map whose areas are cleared' },
      },
      required: ['map_id'],
    },
  },
]

// ── Tool → scope map (for audit log on rejection) ────────────────────────────

const TOOL_SCOPE: Record<string, string> = {
  create_token:     'write',
  move_token:       'write',
  update_token:     'write',
  delete_token:     'write',
  publish_map:      'write',
  set_fog:          'write',
  start_combat:     'write',
  end_combat:       'write',
  next_turn:        'write',
  prev_turn:        'write',
  add_combatant:    'write',
  remove_combatant: 'write',
  set_combatant_hp: 'write',
  place_preset:     'write',
  place_character:  'write',
  upload_token_image: 'write',
  create_area:      'write',
  update_area:      'write',
  delete_area:      'write',
  clear_areas:      'write',
  create_map:       'write',
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Normalize the JSON blob returned by ai_get_combat into an InitiativeTracker. */
function parseTracker(data: unknown): InitiativeTracker {
  const d = (data ?? {}) as Record<string, unknown>
  return {
    active:            (d['active'] as boolean)          ?? false,
    round:             (d['round']  as number)           ?? 1,
    activeCombatantId: (d['activeCombatantId'] as string | null) ?? null,
    combatants:        (d['combatants'] as Combatant[])  ?? [],
  }
}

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

// ── Input validation ──────────────────────────────────────────────────────────

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

function validateHexColor(value: unknown, field: string): void {
  if (typeof value !== 'string' || !HEX_COLOR_RE.test(value)) {
    throw { message: `TBT_VALIDATION: ${field} must be a hex color (#RGB or #RRGGBB)` }
  }
}

/** HP values are integers; current HP may be 0, max HP must be at least 1. */
function validateHp(value: unknown, field: string, min: number): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw { message: `TBT_VALIDATION: ${field} must be an integer >= ${min}` }
  }
}

/**
 * Best-effort removal of a token image from the campaign-maps bucket.
 * Never throws: callers decide how to surface a failure. Token images are
 * per-token copies ({campaignId}/tokens/{tokenId}.{ext}), so removing one
 * never affects presets or other tokens.
 */
async function removeTokenImage(
  db: DbClient,
  imagePath: string,
): Promise<{ removed: boolean; error?: string }> {
  try {
    const { error } = await db.storage.from('campaign-maps').remove([imagePath])
    if (error) return { removed: false, error: error.message }
    return { removed: true }
  } catch (e) {
    return { removed: false, error: e instanceof Error ? e.message : String(e) }
  }
}


// ── Map areas ─────────────────────────────────────────────────────────────────
// Mirrors src/services/campaign-map-areas.ts: shape circle|square|line|cone,
// x/y centre or start point, radius = distance (line/cone: length), x2/y2 tip
// (line/cone only, null otherwise). The handler validates everything that does
// not need the map row (shape, finite numbers, radius > 0, x2/y2 rules, hex
// color); the RPCs revalidate all of it plus the map-bounds rules (coordinates
// inside [0,width]×[0,height] like tokens, radius at most the map diagonal),
// so a direct RPC call cannot bypass the checks either.

const AREA_SHAPES = ['circle', 'square', 'line', 'cone'] as const
type AreaShape = typeof AREA_SHAPES[number]

function validateFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw { message: `TBT_VALIDATION: ${field} must be a finite number` }
  }
  return value
}

function validateAreaRadius(value: unknown): number {
  const radius = validateFiniteNumber(value, 'radius')
  if (radius <= 0) {
    throw { message: 'TBT_VALIDATION: radius must be > 0' }
  }
  return radius
}

// ── Agent-supplied images (token image + map image) ───────────────────────────
// The UI accepts up to 10 MB (MAX_BYTES in src/services/campaign-maps.ts), but
// the storage bucket is on a free plan and the base64 payload must fit an MCP
// call, so the gateway caps are deliberately smaller: 2 MiB decoded for a
// token image (rendered in one grid cell) and 5 MiB for a map image (the
// whole battlemap). Both are documented in the tool descriptions/README.
const MAX_TOKEN_IMAGE_BYTES = 2 * 1024 * 1024
const MAX_MAP_IMAGE_BYTES = 5 * 1024 * 1024

const TOKEN_IMAGE_TYPES: Record<string, { ext: string; magic: (b: Uint8Array) => boolean }> = {
  'image/png': {
    ext: 'png',
    magic: b => b.length >= 8 &&
      b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  },
  'image/jpeg': {
    ext: 'jpg',
    magic: b => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  'image/webp': {
    ext: 'webp',
    magic: b => b.length >= 12 &&
      b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && // RIFF
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50, // WEBP
  },
}

function normalizeImageContentType(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const mime = value.split(';')[0].trim().toLowerCase()
  if (mime === 'image/jpg') return 'image/jpeg'
  return mime in TOKEN_IMAGE_TYPES ? mime : null
}

/**
 * Decode and validate an agent-supplied image (token or map).
 * Accepts a data URL (`data:image/png;base64,...`) or raw base64 plus an
 * explicit content_type. External URLs are intentionally not accepted (SSRF).
 * The declared MIME is never trusted on its own: the magic bytes must match.
 */
function decodeAgentImage(
  imageBase64: unknown,
  contentTypeArg: unknown,
  maxBytes: number,
  limitLabel: string,
): { bytes: Uint8Array; contentType: string; ext: string } {
  if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
    throw { message: 'TBT_VALIDATION: image_base64 required (data URL or raw base64)' }
  }

  let declared: string | null = null
  let b64 = imageBase64.trim()
  const dataUrl = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(b64)
  if (dataUrl) {
    if (!dataUrl[2]) {
      throw { message: 'TBT_VALIDATION: data URL must be base64-encoded (data:image/png;base64,...)' }
    }
    declared = normalizeImageContentType(dataUrl[1] ?? '')
    if (!declared) {
      throw { message: 'TBT_VALIDATION: image type must be image/png, image/jpeg or image/webp' }
    }
    b64 = dataUrl[3]
  }
  if (contentTypeArg !== undefined && contentTypeArg !== null) {
    const fromArg = normalizeImageContentType(contentTypeArg)
    if (!fromArg) {
      throw { message: 'TBT_VALIDATION: content_type must be image/png, image/jpeg or image/webp' }
    }
    if (declared && declared !== fromArg) {
      throw { message: 'TBT_VALIDATION: content_type does not match the data URL image type' }
    }
    declared = fromArg
  }
  if (!declared) {
    throw { message: 'TBT_VALIDATION: content_type required when image_base64 is raw base64 (or pass a data URL)' }
  }

  const compact = b64.replace(/\s+/g, '')
  // Reject oversized payloads before decoding (base64 inflates by ~4/3).
  if (compact.length > Math.ceil(maxBytes / 3) * 4 + 4) {
    throw { message: `TBT_VALIDATION: image exceeds the ${limitLabel} limit` }
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw { message: 'TBT_VALIDATION: image_base64 is not valid base64' }
  }
  let bytes: Uint8Array
  try {
    const padded = compact.padEnd(Math.ceil(compact.length / 4) * 4, '=')
    const binary = atob(padded)
    bytes = Uint8Array.from(binary, c => c.charCodeAt(0))
  } catch {
    throw { message: 'TBT_VALIDATION: image_base64 is not valid base64' }
  }
  if (bytes.length === 0) {
    throw { message: 'TBT_VALIDATION: image_base64 decodes to an empty image' }
  }
  if (bytes.length > maxBytes) {
    throw { message: `TBT_VALIDATION: image exceeds the ${limitLabel} limit` }
  }

  const spec = TOKEN_IMAGE_TYPES[declared]
  if (!spec.magic(bytes)) {
    const detected = Object.entries(TOKEN_IMAGE_TYPES).find(([, s]) => s.magic(bytes))?.[0]
    throw {
      message: detected
        ? `TBT_VALIDATION: image bytes are ${detected}, not the declared ${declared}`
        : `TBT_VALIDATION: image bytes do not match ${declared} (not a PNG, JPEG or WebP image)`,
    }
  }
  return { bytes, contentType: declared, ext: spec.ext }
}

// ── Image dimensions (map creation) ───────────────────────────────────────────
// The UI measures the file with an <img> (naturalWidth/naturalHeight); the
// gateway has no DOM, so width/height are parsed from the image headers.
// Anything unparseable is a validation error before any RPC/storage write —
// a map row with wrong dimensions would break coordinates, grid and fog.

function parseImageDimensions(
  bytes: Uint8Array,
  contentType: string,
): { width: number; height: number } {
  const dims =
    contentType === 'image/png'  ? pngDimensions(bytes) :
    contentType === 'image/jpeg' ? jpegDimensions(bytes) :
    contentType === 'image/webp' ? webpDimensions(bytes) :
    null
  if (!dims || dims.width <= 0 || dims.height <= 0 || dims.width > 100000 || dims.height > 100000) {
    throw { message: 'TBT_VALIDATION: could not read image dimensions (corrupt or truncated image)' }
  }
  return dims
}

function pngDimensions(b: Uint8Array): { width: number; height: number } | null {
  // Signature (8) + IHDR length (4) + "IHDR" (4) + width/height (BE32 each)
  if (b.length < 24) return null
  if (b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) return null
  const be32 = (o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0
  return { width: be32(16), height: be32(20) }
}

function jpegDimensions(b: Uint8Array): { width: number; height: number } | null {
  // Walk marker segments until a Start-Of-Frame (SOF0–SOF15 except DHT/JPG/DAC)
  let i = 2 // skip SOI (FF D8), already magic-checked
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) return null
    let marker = b[i + 1]
    while (marker === 0xff && i + 2 < b.length) { i++; marker = b[i + 1] } // padding
    if (marker === 0xd9 || marker === 0xda) return null // EOI / SOS before SOF
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue }
    if (i + 3 >= b.length) return null
    const segLen = (b[i + 2] << 8) | b[i + 3] // includes its own 2 bytes
    if (segLen < 2) return null
    const isSof = marker >= 0xc0 && marker <= 0xcf &&
      marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (i + 8 >= b.length) return null
      return {
        height: (b[i + 5] << 8) | b[i + 6],
        width:  (b[i + 7] << 8) | b[i + 8],
      }
    }
    i += 2 + segLen
  }
  return null
}

function webpDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 21) return null
  const fourcc = String.fromCharCode(b[12], b[13], b[14], b[15])
  const le24 = (o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)
  const le16 = (o: number) => b[o] | (b[o + 1] << 8)
  if (fourcc === 'VP8X') {
    // Extended: canvas size stored as (width-1, height-1) LE24 at 24/27
    if (b.length < 30) return null
    return { width: le24(24) + 1, height: le24(27) + 1 }
  }
  if (fourcc === 'VP8L') {
    // Lossless: 0x2f signature at 20, then 14-bit (width-1) and (height-1)
    if (b.length < 25 || b[20] !== 0x2f) return null
    return {
      width:  ((b[22] & 0x3f) << 8 | b[21]) + 1,
      height: ((b[24] & 0x0f) << 10 | b[23] << 2 | b[22] >> 6) + 1,
    }
  }
  if (fourcc === 'VP8 ') {
    // Lossy: frame tag (3) + start code 9d 01 2a at 23, then 14-bit dims
    if (b.length < 30) return null
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    return { width: le16(26) & 0x3fff, height: le16(28) & 0x3fff }
  }
  return null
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
    case 'create_token': {
      const mapId = args['map_id']
      if (!mapId || typeof mapId !== 'string') {
        throw { message: 'TBT_VALIDATION: map_id required' }
      }
      const x = args['x']
      const y = args['y']
      if (x === undefined || y === undefined) {
        throw { message: 'TBT_VALIDATION: x and y required' }
      }
      const rpcArgs: Record<string, unknown> = {
        p_token_hash: hash,
        p_map_id:     mapId,
        p_x:          x,
        p_y:          y,
      }
      if (args['color']  !== undefined && args['color']  !== null) validateHexColor(args['color'], 'color')
      if (args['hp_max'] !== undefined && args['hp_max'] !== null) validateHp(args['hp_max'], 'hp_max', 1)
      if (args['label']        !== undefined) rpcArgs['p_label']        = args['label']
      if (args['color']        !== undefined) rpcArgs['p_color']        = args['color']
      if (args['size']         !== undefined) rpcArgs['p_size']         = args['size']
      if (args['hp_max']       !== undefined) rpcArgs['p_hp_max']       = args['hp_max']
      if (args['character_id'] !== undefined) rpcArgs['p_character_id'] = args['character_id']
      const { data, error } = await db.rpc('ai_create_token', rpcArgs)
      if (error) throw error
      return data
    }
    case 'move_token': {
      const tokenId = args['token_id']
      if (!tokenId || typeof tokenId !== 'string') {
        throw { message: 'TBT_VALIDATION: token_id required' }
      }
      const x = args['x']
      const y = args['y']
      if (x === undefined || y === undefined) {
        throw { message: 'TBT_VALIDATION: x and y required' }
      }
      const { data, error } = await db.rpc('ai_move_token', {
        p_token_hash: hash,
        p_token_id:   tokenId,
        p_x:          x,
        p_y:          y,
      })
      if (error) throw error
      return data
    }
    case 'update_token': {
      const tokenId = args['token_id']
      if (!tokenId || typeof tokenId !== 'string') {
        throw { message: 'TBT_VALIDATION: token_id required' }
      }
      const patch = args['patch']
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw { message: 'TBT_VALIDATION: patch must be an object' }
      }
      const patchObj = patch as Record<string, unknown>
      if (patchObj['color'] !== undefined) validateHexColor(patchObj['color'], 'color')
      // hpMax: null clears the stored value in ai_update_token; keep that flow.
      if (patchObj['hpMax'] !== undefined && patchObj['hpMax'] !== null) {
        validateHp(patchObj['hpMax'], 'hpMax', 1)
      }
      const { data, error } = await db.rpc('ai_update_token', {
        p_token_hash: hash,
        p_token_id:   tokenId,
        p_patch:      patch,
      })
      if (error) throw error
      return data
    }
    case 'delete_token': {
      const tokenId = args['token_id']
      if (!tokenId || typeof tokenId !== 'string') {
        throw { message: 'TBT_VALIDATION: token_id required' }
      }
      const { data, error } = await db.rpc('ai_delete_token', {
        p_token_hash: hash,
        p_token_id:   tokenId,
      })
      if (error) throw error
      const result = (data ?? {}) as Record<string, unknown>
      const imagePath = typeof result['imagePath'] === 'string' ? result['imagePath'] : null
      // The token row is already deleted; there is no rollback if storage
      // removal fails. Mirror the UI's best-effort removal, but do not hide
      // the failure from the agent: imageRemoved/imageRemovalError say
      // exactly what happened to the image object.
      if (!imagePath) return { ...result, imagePath: null, imageRemoved: false }
      const removal = await removeTokenImage(db, imagePath)
      return {
        ...result,
        imagePath,
        imageRemoved: removal.removed,
        ...(removal.error ? { imageRemovalError: removal.error } : {}),
      }
    }
    case 'publish_map': {
      const mapId = args['map_id']
      if (!mapId || typeof mapId !== 'string') {
        throw { message: 'TBT_VALIDATION: map_id required' }
      }
      const published = args['published']
      if (typeof published !== 'boolean') {
        throw { message: 'TBT_VALIDATION: published must be a boolean' }
      }
      const { data, error } = await db.rpc('ai_publish_map', {
        p_token_hash: hash,
        p_map_id:     mapId,
        p_published:  published,
      })
      if (error) throw error
      return data
    }
    case 'set_fog': {
      const mapId = args['map_id']
      if (!mapId || typeof mapId !== 'string') {
        throw { message: 'TBT_VALIDATION: map_id required' }
      }
      const reveal = args['reveal']
      if (reveal !== undefined && reveal !== 'all' && reveal !== 'none') {
        throw { message: 'TBT_VALIDATION: reveal must be "all" or "none"' }
      }
      const rpcArgs: Record<string, unknown> = {
        p_token_hash: hash,
        p_map_id:     mapId,
      }
      if (args['enabled'] !== undefined) rpcArgs['p_enabled'] = args['enabled']
      if (reveal !== undefined) rpcArgs['p_reveal'] = reveal
      const { data, error } = await db.rpc('ai_set_fog', rpcArgs)
      if (error) throw error
      return data
    }
    // ── Combat / Initiative tools (Fatia 3) ───────────────────────────────────
    // Pattern: read current tracker → apply domain fn in TS → persist via ai_set_initiative.
    // The master's combat panel polls every 5s and will reflect the agent's writes
    // automatically — no new realtime subscription is needed.
    case 'start_combat': {
      const { data: cur, error: e1 } = await db.rpc('ai_get_combat', { p_token_hash: hash })
      if (e1) throw e1
      const next = startCombat(parseTracker(cur))
      const { data, error } = await db.rpc('ai_set_initiative', { p_token_hash: hash, p_op: 'start_combat', p_tracker: next })
      if (error) throw error
      return data
    }
    case 'end_combat': {
      const { data: cur, error: e1 } = await db.rpc('ai_get_combat', { p_token_hash: hash })
      if (e1) throw e1
      const next = endCombat(parseTracker(cur))
      const { data, error } = await db.rpc('ai_set_initiative', { p_token_hash: hash, p_op: 'end_combat', p_tracker: next })
      if (error) throw error
      return data
    }
    case 'next_turn': {
      const { data: cur, error: e1 } = await db.rpc('ai_get_combat', { p_token_hash: hash })
      if (e1) throw e1
      const next = nextTurn(parseTracker(cur))
      const { data, error } = await db.rpc('ai_set_initiative', { p_token_hash: hash, p_op: 'next_turn', p_tracker: next })
      if (error) throw error
      return data
    }
    case 'prev_turn': {
      const { data: cur, error: e1 } = await db.rpc('ai_get_combat', { p_token_hash: hash })
      if (e1) throw e1
      const next = prevTurn(parseTracker(cur))
      const { data, error } = await db.rpc('ai_set_initiative', { p_token_hash: hash, p_op: 'prev_turn', p_tracker: next })
      if (error) throw error
      return data
    }
    case 'add_combatant': {
      const name = args['name']
      if (!name || typeof name !== 'string' || !name.trim()) {
        throw { message: 'TBT_VALIDATION: name required' }
      }
      const initiative = args['initiative']
      if (typeof initiative !== 'number') {
        throw { message: 'TBT_VALIDATION: initiative must be a number' }
      }
      const combatant: Combatant = {
        id:         crypto.randomUUID(),
        name:       name.trim(),
        initiative,
      }
      const hpCurrent = args['hp_current']
      const hpMaxArg  = args['hp_max']
      if (hpCurrent !== undefined && hpCurrent !== null) validateHp(hpCurrent, 'hp_current', 0)
      if (hpMaxArg  !== undefined && hpMaxArg  !== null) validateHp(hpMaxArg, 'hp_max', 1)
      if (typeof hpCurrent === 'number') {
        const hpMax = typeof hpMaxArg === 'number' ? hpMaxArg : hpCurrent
        // hp_current 0 without an explicit hp_max would derive max 0.
        validateHp(hpMax, 'hp_max', 1)
        combatant.hp = { current: hpCurrent, max: hpMax }
      }
      if (typeof args['character_id'] === 'string') combatant.linkedCharacterId = args['character_id']
      if (typeof args['token_id']     === 'string') combatant.tokenId           = args['token_id']
      const { data: cur, error: e1 } = await db.rpc('ai_get_combat', { p_token_hash: hash })
      if (e1) throw e1
      const next = addCombatant(parseTracker(cur), combatant)
      const { data, error } = await db.rpc('ai_set_initiative', { p_token_hash: hash, p_op: 'add_combatant', p_tracker: next })
      if (error) throw error
      return data
    }
    case 'remove_combatant': {
      const combatantId = args['combatant_id']
      if (!combatantId || typeof combatantId !== 'string') {
        throw { message: 'TBT_VALIDATION: combatant_id required' }
      }
      const { data: cur, error: e1 } = await db.rpc('ai_get_combat', { p_token_hash: hash })
      if (e1) throw e1
      const tracker = parseTracker(cur)
      if (!tracker.combatants.find(c => c.id === combatantId)) {
        throw { message: 'TBT_NOT_FOUND: combatant not found' }
      }
      const next = removeCombatant(tracker, combatantId)
      const { data, error } = await db.rpc('ai_set_initiative', { p_token_hash: hash, p_op: 'remove_combatant', p_tracker: next })
      if (error) throw error
      return data
    }
    case 'set_combatant_hp': {
      const combatantId = args['combatant_id']
      if (!combatantId || typeof combatantId !== 'string') {
        throw { message: 'TBT_VALIDATION: combatant_id required' }
      }
      const current = args['current']
      validateHp(current, 'current', 0)
      const maxArg = args['max']
      if (maxArg !== undefined && maxArg !== null) validateHp(maxArg, 'max', 1)
      const { data: cur, error: e1 } = await db.rpc('ai_get_combat', { p_token_hash: hash })
      if (e1) throw e1
      const tracker = parseTracker(cur)
      const combatant = tracker.combatants.find(c => c.id === combatantId)
      if (!combatant) {
        throw { message: 'TBT_NOT_FOUND: combatant not found' }
      }
      const max = typeof maxArg === 'number' ? maxArg : (combatant.hp?.max ?? current)
      // current 0 with no stored max and no explicit max would derive max 0.
      validateHp(max, 'max', 1)
      const next = setCombatantHp(tracker, combatantId, { current, max })
      const { data, error } = await db.rpc('ai_set_initiative', { p_token_hash: hash, p_op: 'set_combatant_hp', p_tracker: next })
      if (error) throw error
      return data
    }
    // ── Preset tools (Fatia 4 / 4.1) ───────────────────────────────────────────
    // list_presets + place_preset.
    // place_preset generates up to ~5 audit lines:
    //   get_preset (read), get_map (read), optional update_token (write, rename),
    //   create_token (write), optional set_token_image (write).
    // All are legitimate distinct operations, not a duplicate-audit bug.
    case 'list_presets': {
      const { data, error } = await db.rpc('ai_list_presets', { p_token_hash: hash })
      if (error) throw error
      return data
    }
    case 'place_preset': {
      const mapId    = args['map_id']
      const presetId = args['preset_id']
      const x        = args['x']
      const y        = args['y']
      if (!mapId    || typeof mapId    !== 'string') throw { message: 'TBT_VALIDATION: map_id required' }
      if (!presetId || typeof presetId !== 'string') throw { message: 'TBT_VALIDATION: preset_id required' }
      if (x === undefined || typeof x !== 'number')  throw { message: 'TBT_VALIDATION: x must be a number' }
      if (y === undefined || typeof y !== 'number')  throw { message: 'TBT_VALIDATION: y must be a number' }

      // 1) Read preset (authorizes + validates campaign membership)
      const { data: presetData, error: e1 } = await db.rpc('ai_get_preset', {
        p_token_hash: hash,
        p_preset_id:  presetId,
      })
      if (e1) throw e1
      const preset = presetData as Record<string, unknown>

      // 2) Read current map tokens to compute an auto-numbered label
      const { data: mapData, error: eMap } = await db.rpc('ai_get_map', {
        p_token_hash: hash,
        p_map_id:     mapId,
      })
      if (eMap) throw eMap
      const mapObj = (mapData ?? {}) as Record<string, unknown>
      const existingTokens = ((mapObj['tokens'] ?? []) as Array<Record<string, unknown>>)
        .map(t => ({ id: t['id'] as string, label: (t['label'] as string | null | undefined) ?? '' }))

      const { renamedId, renamedLabel, newLabel } = autoNumberLabel(
        preset['label'] as string,
        existingTokens,
      )

      // 2b) If a pure-name token already exists, rename it to "{base} 1"
      if (renamedId !== null && renamedLabel !== null) {
        const { error: eRename } = await db.rpc('ai_update_token', {
          p_token_hash: hash,
          p_token_id:   renamedId,
          p_patch:      { label: renamedLabel },
        })
        if (eRename) throw eRename
      }

      // 3) Create token with preset attributes and computed label
      const createArgs: Record<string, unknown> = {
        p_token_hash: hash,
        p_map_id:     mapId,
        p_x:          x,
        p_y:          y,
        p_label:      newLabel,
        p_color:      preset['color'],
        p_size:       preset['size'],
      }
      if (preset['defaultHp'] !== null && preset['defaultHp'] !== undefined) {
        createArgs['p_hp_max'] = preset['defaultHp']
      }
      const { data: tokenData, error: e2 } = await db.rpc('ai_create_token', createArgs)
      if (e2) throw e2
      const token = tokenData as Record<string, unknown>

      // 4) Copy preset image to token's own path (if the preset has art)
      const imagePath = preset['imagePath'] as string | null | undefined
      if (imagePath) {
        const campaignId = preset['campaignId'] as string
        const tokenId    = token['id'] as string
        const ext        = imagePath.split('.').pop() ?? 'png'
        const dest       = `${campaignId}/tokens/${tokenId}.${ext}`

        const { error: copyErr } = await db.storage.from('campaign-maps').copy(imagePath, dest)
        if (copyErr) throw { message: `TBT_INTERNAL: image copy failed: ${copyErr.message}` }

        const { error: e3 } = await db.rpc('ai_set_token_image', {
          p_token_hash: hash,
          p_token_id:   tokenId,
          p_image_path: dest,
        })
        if (e3) {
          // Do not leave the copied/uploaded object orphaned in storage.
          await removeTokenImage(db, dest)
          throw e3
        }

        token['imagePath'] = dest
      }

      return token
    }
    // ── place_character ────────────────────────────────────────────────────────
    // Token for a linked player character, mirroring the UI palette flow:
    // label = character name, portrait copied to the token image.
    // Generates up to 4 audit lines: get_character (read), get_map (read),
    // create_token (write), optional set_token_image (write).
    // The portrait lives in the `character-images` bucket
    // ({ownerUserId}/{characterId}/character.{ext}) while token images live in
    // `campaign-maps` — storage copy is intra-bucket, so download + upload.
    case 'place_character': {
      const mapId       = args['map_id']
      const characterId = args['character_id']
      const x           = args['x']
      const y           = args['y']
      if (!mapId       || typeof mapId       !== 'string') throw { message: 'TBT_VALIDATION: map_id required' }
      if (!characterId || typeof characterId !== 'string') throw { message: 'TBT_VALIDATION: character_id required' }
      if (x === undefined || typeof x !== 'number')        throw { message: 'TBT_VALIDATION: x must be a number' }
      if (y === undefined || typeof y !== 'number')        throw { message: 'TBT_VALIDATION: y must be a number' }
      if (args['color'] !== undefined && args['color'] !== null) validateHexColor(args['color'], 'color')
      if (args['size'] !== undefined && args['size'] !== null) {
        const size = args['size']
        if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > 5) {
          throw { message: 'TBT_VALIDATION: size must be 1–5' }
        }
      }

      // 1) Read character (authorizes + validates campaign membership)
      const { data: characterData, error: e1 } = await db.rpc('ai_get_character', {
        p_token_hash:   hash,
        p_character_id: characterId,
      })
      if (e1) throw e1
      const character = characterData as Record<string, unknown>

      // 2) Read current map tokens — the UI palette disables characters that
      //    already have a token on the map; mirror that instead of duplicating.
      const { data: mapData, error: eMap } = await db.rpc('ai_get_map', {
        p_token_hash: hash,
        p_map_id:     mapId,
      })
      if (eMap) throw eMap
      const mapObj = (mapData ?? {}) as Record<string, unknown>
      const existingTokens = (mapObj['tokens'] ?? []) as Array<Record<string, unknown>>
      const alreadyPlaced = existingTokens.find(t => t['characterId'] === characterId)
      if (alreadyPlaced) {
        throw {
          message: `TBT_VALIDATION: character already has a token on this map (token ${alreadyPlaced['id']}); move or delete it instead of placing again`,
        }
      }

      // 3) Fetch the portrait before creating anything, so a storage failure
      //    does not leave an orphan token. No portrait is not an error: the
      //    token is placed with the character's name only.
      const ownerUserId = character['ownerUserId'] as string
      const prefix = `${ownerUserId}/${characterId}`
      let portrait: { blob: Blob; ext: string } | null = null
      const { data: files, error: listErr } = await db.storage.from('character-images').list(prefix)
      if (listErr) throw { message: `TBT_INTERNAL: portrait lookup failed: ${listErr.message}` }
      const portraitFile = (files ?? []).find(f => {
        const dotIdx = f.name.lastIndexOf('.')
        return (dotIdx > -1 ? f.name.slice(0, dotIdx) : f.name) === 'character'
      })
      if (portraitFile) {
        const { data: blob, error: dlErr } = await db.storage
          .from('character-images')
          .download(`${prefix}/${portraitFile.name}`)
        if (dlErr || !blob) {
          throw { message: `TBT_INTERNAL: portrait download failed: ${dlErr?.message ?? 'empty file'}` }
        }
        portrait = { blob, ext: portraitFile.name.split('.').pop() ?? 'png' }
      }

      // 4) Create the linked token labelled with the character's name
      const createArgs: Record<string, unknown> = {
        p_token_hash:   hash,
        p_map_id:       mapId,
        p_x:            x,
        p_y:            y,
        p_label:        character['characterName'],
        p_character_id: characterId,
      }
      if (args['color'] !== undefined && args['color'] !== null) createArgs['p_color'] = args['color']
      if (args['size']  !== undefined && args['size']  !== null) createArgs['p_size']  = args['size']
      const { data: tokenData, error: e2 } = await db.rpc('ai_create_token', createArgs)
      if (e2) throw e2
      const token = tokenData as Record<string, unknown>

      // 5) Upload the portrait as the token's own image (same path pattern as
      //    place_preset / setTokenImageFromCharacterPortrait in the UI)
      if (portrait) {
        const campaignId = character['campaignId'] as string
        const tokenId    = token['id'] as string
        const dest       = `${campaignId}/tokens/${tokenId}.${portrait.ext}`

        const { error: uploadErr } = await db.storage.from('campaign-maps').upload(dest, portrait.blob, {
          contentType: portrait.blob.type || undefined,
          upsert: true,
        })
        if (uploadErr) throw { message: `TBT_INTERNAL: portrait upload failed: ${uploadErr.message}` }

        const { error: e3 } = await db.rpc('ai_set_token_image', {
          p_token_hash: hash,
          p_token_id:   tokenId,
          p_image_path: dest,
        })
        if (e3) {
          // Do not leave the copied/uploaded object orphaned in storage.
          await removeTokenImage(db, dest)
          throw e3
        }

        token['imagePath'] = dest
      }

      return token
    }
    // ── upload_token_image ─────────────────────────────────────────────────────
    // Agent-supplied image for an existing token (base64; no external URLs).
    // Generates 2 audit lines: upload_token_image (write, the pre-check RPC)
    // and set_token_image (write). The pre-check requires write scope and
    // validates campaign membership BEFORE any storage write, so a read-only
    // token or a token from another campaign never reaches the bucket.
    case 'upload_token_image': {
      const tokenId = args['token_id']
      if (!tokenId || typeof tokenId !== 'string') {
        throw { message: 'TBT_VALIDATION: token_id required' }
      }
      // Validate/decode first: cheap, and invalid payloads never touch RPCs
      // or storage. Magic bytes must match the declared type; 2 MiB cap.
      const image = decodeAgentImage(args['image_base64'], args['content_type'], MAX_TOKEN_IMAGE_BYTES, '2 MiB limit for token images')

      // 1) Resolve token → campaign (write scope + membership) before upload
      const { data: tokenData, error: e1 } = await db.rpc('ai_get_token_for_image', {
        p_token_hash: hash,
        p_token_id:   tokenId,
      })
      if (e1) throw e1
      const existing = (tokenData ?? {}) as Record<string, unknown>
      const campaignId = existing['campaignId'] as string
      const previousFromGet = typeof existing['imagePath'] === 'string' ? existing['imagePath'] : null
      const dest = `${campaignId}/tokens/${tokenId}.${image.ext}`

      // 2) Upload (upsert: same extension overwrites the token's own object)
      const { error: uploadErr } = await db.storage.from('campaign-maps').upload(
        dest,
        new Blob([image.bytes as BlobPart], { type: image.contentType }),
        { contentType: image.contentType, upsert: true },
      )
      if (uploadErr) throw { message: `TBT_INTERNAL: image upload failed: ${uploadErr.message}` }

      // 3) Point the token at the new object; the RPC returns the previous
      //    path atomically so replacement cleanup cannot race another writer.
      const { data: setData, error: e3 } = await db.rpc('ai_set_token_image', {
        p_token_hash: hash,
        p_token_id:   tokenId,
        p_image_path: dest,
      })
      if (e3) {
        // Remove the just-uploaded object — unless it overwrote the very
        // object the token still references (same path): deleting it would
        // break the current image. A token deleted mid-flight is the
        // exception: nothing references the object anymore.
        const msg = (e3 as { message?: string }).message ?? ''
        if (previousFromGet !== dest || msg.includes('TBT_NOT_FOUND')) {
          await removeTokenImage(db, dest)
        }
        throw e3
      }
      const set = (setData ?? {}) as Record<string, unknown>
      const previousImagePath = typeof set['previousImagePath'] === 'string'
        ? set['previousImagePath']
        : null

      // 4) Replacement with a different extension leaves the old object
      //    behind; remove it (best-effort, failure reported, never hidden).
      let previousImageRemoved = false
      let previousImageRemovalError: string | undefined
      if (previousImagePath && previousImagePath !== dest) {
        const removal = await removeTokenImage(db, previousImagePath)
        previousImageRemoved = removal.removed
        previousImageRemovalError = removal.error
      }

      return {
        id: tokenId,
        imagePath: dest,
        previousImagePath,
        previousImageRemoved,
        ...(previousImageRemovalError ? { previousImageRemovalError } : {}),
      }
    }
    // ── Map areas ──────────────────────────────────────────────────────────────
    // create/update/delete/clear mirror campaign-map-areas.ts (including the
    // UI's clearMapAreas). One audit line each (the RPC's ai_authorize).
    case 'create_area': {
      const mapId = args['map_id']
      if (!mapId || typeof mapId !== 'string') {
        throw { message: 'TBT_VALIDATION: map_id required' }
      }
      const shape = args['shape']
      if (typeof shape !== 'string' || !(AREA_SHAPES as readonly string[]).includes(shape)) {
        throw { message: 'TBT_VALIDATION: shape must be circle, square, line or cone' }
      }
      const x = validateFiniteNumber(args['x'], 'x')
      const y = validateFiniteNumber(args['y'], 'y')
      const radius = validateAreaRadius(args['radius'])
      const needsTip = shape === 'line' || shape === 'cone'
      let x2: number | null = null
      let y2: number | null = null
      if (needsTip) {
        // Tip is part of the geometry for line/cone — never guess it.
        x2 = validateFiniteNumber(args['x2'], 'x2')
        y2 = validateFiniteNumber(args['y2'], 'y2')
      } else if (
        (args['x2'] !== undefined && args['x2'] !== null) ||
        (args['y2'] !== undefined && args['y2'] !== null)
      ) {
        // Reject instead of silently dropping: a tip on circle/square means
        // the caller modelled the shape wrong.
        throw { message: `TBT_VALIDATION: x2/y2 only apply to line/cone, not ${shape}` }
      }
      const color = args['color']
      if (color !== undefined && color !== null) validateHexColor(color, 'color')
      const { data, error } = await db.rpc('ai_create_area', {
        p_token_hash: hash,
        p_map_id:     mapId,
        p_shape:      shape as AreaShape,
        p_x:          x,
        p_y:          y,
        p_radius:     radius,
        p_x2:         x2,
        p_y2:         y2,
        p_color:      color ?? null,
      })
      if (error) throw error
      return data
    }
    case 'update_area': {
      const areaId = args['area_id']
      if (!areaId || typeof areaId !== 'string') {
        throw { message: 'TBT_VALIDATION: area_id required' }
      }
      const patch = args['patch']
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw { message: 'TBT_VALIDATION: patch must be an object' }
      }
      const patchObj = patch as Record<string, unknown>
      const allowed = ['x', 'y', 'radius', 'x2', 'y2', 'color']
      for (const key of Object.keys(patchObj)) {
        if (!allowed.includes(key)) {
          // shape included: the UI patch has no shape either — delete and
          // recreate to change it.
          throw { message: `TBT_VALIDATION: unknown patch field "${key}" (allowed: x, y, radius, x2, y2, color; shape cannot be changed)` }
        }
      }
      if (Object.keys(patchObj).length === 0) {
        throw { message: 'TBT_VALIDATION: patch must not be empty' }
      }
      for (const field of ['x', 'y'] as const) {
        if (patchObj[field] !== undefined) validateFiniteNumber(patchObj[field], field)
      }
      if (patchObj['radius'] !== undefined) validateAreaRadius(patchObj['radius'])
      // x2/y2 may be numbers; null is passed through so the RPC can reject
      // clearing the tip of a line/cone (it knows the stored shape).
      for (const field of ['x2', 'y2'] as const) {
        if (patchObj[field] !== undefined && patchObj[field] !== null) {
          validateFiniteNumber(patchObj[field], field)
        }
      }
      if (patchObj['color'] !== undefined) validateHexColor(patchObj['color'], 'color')
      const { data, error } = await db.rpc('ai_update_area', {
        p_token_hash: hash,
        p_area_id:    areaId,
        p_patch:      patch,
      })
      if (error) throw error
      return data
    }
    case 'delete_area': {
      const areaId = args['area_id']
      if (!areaId || typeof areaId !== 'string') {
        throw { message: 'TBT_VALIDATION: area_id required' }
      }
      const { data, error } = await db.rpc('ai_delete_area', {
        p_token_hash: hash,
        p_area_id:    areaId,
      })
      if (error) throw error
      return data
    }
    case 'clear_areas': {
      const mapId = args['map_id']
      if (!mapId || typeof mapId !== 'string') {
        throw { message: 'TBT_VALIDATION: map_id required' }
      }
      const { data, error } = await db.rpc('ai_clear_areas', {
        p_token_hash: hash,
        p_map_id:     mapId,
      })
      if (error) throw error
      return data
    }
    // ── create_map ─────────────────────────────────────────────────────────────
    // New map from an agent-supplied image, mirroring uploadCampaignMap in
    // src/services/campaign-maps.ts: object at {campaignId}/{mapId}.{ext},
    // width/height = natural image dimensions, 20-map campaign quota, and
    // the upload is rolled back if the row insert fails (no orphans).
    // Generates 2 audit lines: get_campaign (read, resolves the campaign id
    // for the storage path — campaign always comes from the token, never the
    // body) and create_map (write, ai_create_map). The image is uploaded
    // before the RPC so a storage failure creates nothing; if the RPC then
    // fails (quota, read-only token, validation), the object is removed.
    case 'create_map': {
      const rawName = args['name']
      if (typeof rawName !== 'string' || !rawName.trim()) {
        throw { message: 'TBT_VALIDATION: name required' }
      }
      const name = rawName.trim()
      if (name.length > 100) {
        throw { message: 'TBT_VALIDATION: name must be at most 100 characters' }
      }
      const published = args['published']
      if (published !== undefined && published !== null && typeof published !== 'boolean') {
        throw { message: 'TBT_VALIDATION: published must be a boolean' }
      }
      const gridEnabled = args['grid_enabled']
      if (gridEnabled !== undefined && gridEnabled !== null && typeof gridEnabled !== 'boolean') {
        throw { message: 'TBT_VALIDATION: grid_enabled must be a boolean' }
      }
      let gridSize: number | null = null
      if (args['grid_size'] !== undefined && args['grid_size'] !== null) {
        gridSize = validateFiniteNumber(args['grid_size'], 'grid_size')
        if (gridSize <= 0) {
          throw { message: 'TBT_VALIDATION: grid_size must be > 0' }
        }
      }
      const gridOffsetX = args['grid_offset_x'] === undefined || args['grid_offset_x'] === null
        ? null
        : validateFiniteNumber(args['grid_offset_x'], 'grid_offset_x')
      const gridOffsetY = args['grid_offset_y'] === undefined || args['grid_offset_y'] === null
        ? null
        : validateFiniteNumber(args['grid_offset_y'], 'grid_offset_y')
      const gridColor = args['grid_color']
      if (gridColor !== undefined && gridColor !== null) validateHexColor(gridColor, 'grid_color')

      // Validate/decode + measure first: invalid payloads never touch RPCs
      // or storage. Dimensions come from the image header, never the agent.
      const image = decodeAgentImage(
        args['image_base64'], args['content_type'],
        MAX_MAP_IMAGE_BYTES, '5 MiB limit for map images',
      )
      const { width, height } = parseImageDimensions(image.bytes, image.contentType)

      // 1) Resolve the token's campaign for the storage path
      const { data: campaignData, error: e0 } = await db.rpc('ai_get_campaign', { p_token_hash: hash })
      if (e0) throw e0
      const campaignId = (campaignData as Record<string, unknown> | null)?.['id']
      if (typeof campaignId !== 'string' || !campaignId) {
        throw { message: 'TBT_INTERNAL: could not resolve campaign for map upload' }
      }

      // 2) Upload first (upsert false, like the UI): if this fails, no map
      //    row is created and nothing is left behind.
      const mapId = crypto.randomUUID()
      const imagePath = `${campaignId}/${mapId}.${image.ext}`
      const { error: uploadErr } = await db.storage.from('campaign-maps').upload(
        imagePath,
        new Blob([image.bytes as BlobPart], { type: image.contentType }),
        { contentType: image.contentType, upsert: false },
      )
      if (uploadErr) throw { message: `TBT_INTERNAL: map image upload failed: ${uploadErr.message}` }

      // 3) Insert the row (write scope + quota + validation in the RPC).
      //    Any failure removes the just-uploaded object — no orphans.
      const { data, error } = await db.rpc('ai_create_map', {
        p_token_hash:    hash,
        p_map_id:        mapId,
        p_name:          name,
        p_image_path:    imagePath,
        p_width:         width,
        p_height:        height,
        p_published:     published ?? false,
        p_grid_enabled:  gridEnabled ?? null,
        p_grid_size:     gridSize,
        p_grid_offset_x: gridOffsetX,
        p_grid_offset_y: gridOffsetY,
        p_grid_color:    gridColor ?? null,
      })
      if (error) {
        await removeTokenImage(db, imagePath)
        throw error
      }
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
  scope = 'read',
): Promise<void> {
  try {
    await db.rpc('ai_record_rejected', {
      p_token_hash: hash,
      p_tool:       tool,
      p_scope:      scope,
      p_status:     status,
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
    const SUPPORTED_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']
    const proposed = params['protocolVersion']
    const protocolVersion =
      typeof proposed === 'string' && SUPPORTED_PROTOCOLS.includes(proposed)
        ? proposed
        : SUPPORTED_PROTOCOLS[SUPPORTED_PROTOCOLS.length - 1]
    return jsonrpcOk(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'TBT-RPG AI Gateway', version: '1.0.0' },
    })
  }

  // Notification (no id, no response body) — Streamable HTTP answers 202.
  if (method === 'notifications/initialized') {
    return new Response(null, { status: 202 })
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
        db, hash, name,
        msg.includes('TBT_RATE_LIMITED') ? 'rate_limited' : 'denied',
        TOOL_SCOPE[name] ?? 'read',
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
  const seg    = url.pathname.replace(/.*\/v1\//, '')
  const method = req.method

  let toolName: string
  let args: Record<string, unknown> = {}

  // Helper: parse JSON body, return {} on error
  async function readBody(): Promise<Record<string, unknown>> {
    try { return (await req.json()) as Record<string, unknown> }
    catch { return {} }
  }

  // ── GET — read-only routes ─────────────────────────────────────────────────
  if (method === 'GET') {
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
    } else if (seg === 'presets') {
      toolName = 'list_presets'
    } else {
      return json({ error: 'Not found' }, 404)
    }
  }

  // ── POST /v1/tokens → create_token ─────────────────────────────────────────
  else if (method === 'POST' && seg === 'tokens') {
    toolName = 'create_token'
    args = await readBody()
  }

  // ── POST /v1/tokens/{id}/move → move_token ─────────────────────────────────
  else if (method === 'POST' && /^tokens\/[^/]+\/move$/.test(seg)) {
    toolName = 'move_token'
    const tokenId = seg.split('/')[1]
    args = { token_id: tokenId, ...await readBody() }
  }

  // ── POST /v1/tokens/{id}/image → upload_token_image ────────────────────────
  else if (method === 'POST' && /^tokens\/[^/]+\/image$/.test(seg)) {
    toolName = 'upload_token_image'
    const tokenId = seg.split('/')[1]
    args = { token_id: tokenId, ...await readBody() }
  }

  // ── PATCH /v1/tokens/{id} → update_token ───────────────────────────────────
  else if (method === 'PATCH' && /^tokens\/[^/]+$/.test(seg)) {
    toolName = 'update_token'
    const tokenId = seg.split('/')[1]
    args = { token_id: tokenId, patch: await readBody() }
  }

  // ── DELETE /v1/tokens/{id} → delete_token ──────────────────────────────────
  else if (method === 'DELETE' && /^tokens\/[^/]+$/.test(seg)) {
    toolName = 'delete_token'
    const tokenId = seg.split('/')[1]
    args = { token_id: tokenId }
  }

  // ── POST /v1/maps → create_map ──────────────────────────────────────────────
  else if (method === 'POST' && seg === 'maps') {
    toolName = 'create_map'
    args = await readBody()
  }

  // ── POST /v1/maps/{id}/publish → publish_map ────────────────────────────────
  else if (method === 'POST' && /^maps\/[^/]+\/publish$/.test(seg)) {
    toolName = 'publish_map'
    const mapId = seg.split('/')[1]
    const body = await readBody()
    args = { map_id: mapId, ...body }
  }

  // ── POST /v1/maps/{id}/fog → set_fog ────────────────────────────────────────
  else if (method === 'POST' && /^maps\/[^/]+\/fog$/.test(seg)) {
    toolName = 'set_fog'
    const mapId = seg.split('/')[1]
    const body = await readBody()
    args = { map_id: mapId, ...body }
  }

  // ── Combat / Initiative REST routes (Fatia 3) ─────────────────────────────
  // POST /v1/combat/start → start_combat
  else if (method === 'POST' && seg === 'combat/start') {
    toolName = 'start_combat'
  }

  // POST /v1/combat/end → end_combat
  else if (method === 'POST' && seg === 'combat/end') {
    toolName = 'end_combat'
  }

  // POST /v1/combat/next-turn → next_turn
  else if (method === 'POST' && seg === 'combat/next-turn') {
    toolName = 'next_turn'
  }

  // POST /v1/combat/prev-turn → prev_turn
  else if (method === 'POST' && seg === 'combat/prev-turn') {
    toolName = 'prev_turn'
  }

  // POST /v1/combat/combatants → add_combatant
  else if (method === 'POST' && seg === 'combat/combatants') {
    toolName = 'add_combatant'
    args = await readBody()
  }

  // DELETE /v1/combat/combatants/{id} → remove_combatant
  else if (method === 'DELETE' && /^combat\/combatants\/[^/]+$/.test(seg)) {
    toolName = 'remove_combatant'
    args = { combatant_id: seg.split('/')[2] }
  }

  // PATCH /v1/combat/combatants/{id}/hp → set_combatant_hp
  else if (method === 'PATCH' && /^combat\/combatants\/[^/]+\/hp$/.test(seg)) {
    toolName = 'set_combatant_hp'
    const parts = seg.split('/')
    args = { combatant_id: parts[2], ...await readBody() }
  }

  // ── Preset REST routes (Fatia 4) ───────────────────────────────────────────
  // POST /v1/presets/{id}/place → place_preset
  else if (method === 'POST' && /^presets\/[^/]+\/place$/.test(seg)) {
    toolName = 'place_preset'
    const presetId = seg.split('/')[1]
    const body = await readBody()
    args = { preset_id: presetId, ...body }
  }

  // POST /v1/characters/{id}/place → place_character
  else if (method === 'POST' && /^characters\/[^/]+\/place$/.test(seg)) {
    toolName = 'place_character'
    const characterId = seg.split('/')[1]
    const body = await readBody()
    args = { character_id: characterId, ...body }
  }


  // ── Map area REST routes ───────────────────────────────────────────────────
  // POST /v1/maps/{id}/areas → create_area
  else if (method === 'POST' && /^maps\/[^/]+\/areas$/.test(seg)) {
    toolName = 'create_area'
    const mapId = seg.split('/')[1]
    args = { map_id: mapId, ...await readBody() }
  }

  // DELETE /v1/maps/{id}/areas → clear_areas
  else if (method === 'DELETE' && /^maps\/[^/]+\/areas$/.test(seg)) {
    toolName = 'clear_areas'
    args = { map_id: seg.split('/')[1] }
  }

  // PATCH /v1/areas/{id} → update_area
  else if (method === 'PATCH' && /^areas\/[^/]+$/.test(seg)) {
    toolName = 'update_area'
    args = { area_id: seg.split('/')[1], patch: await readBody() }
  }

  // DELETE /v1/areas/{id} → delete_area
  else if (method === 'DELETE' && /^areas\/[^/]+$/.test(seg)) {
    toolName = 'delete_area'
    args = { area_id: seg.split('/')[1] }
  }

  else {
    return json({ error: method === 'GET' ? 'Not found' : 'Method not allowed' }, method === 'GET' ? 404 : 405)
  }

  try {
    const result = await callTool(toolName, args, db, hash)
    return json({ data: result })
  } catch (err) {
    const msg = (err as { message?: string }).message ?? 'error'
    void recordRejected(
      db, hash, toolName,
      msg.includes('TBT_RATE_LIMITED') ? 'rate_limited' : 'denied',
      TOOL_SCOPE[toolName] ?? 'read',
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
