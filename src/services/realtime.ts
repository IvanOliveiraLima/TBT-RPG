import { supabase } from '@/lib/supabase'

export type RealtimeStatus = 'active' | 'inactive'

/**
 * Subscribes to character UPDATE events via Postgres Changes.
 *
 * Notify-and-fetch pattern: the callback receives only the character id;
 * payload content is ignored (the JSONB carries the full character which
 * would make the payload very large). The caller refetches via its own
 * service function.
 *
 * No column filter: Postgres Changes accepts a single value per filter, but
 * linked characters are many. RLS ensures only readable rows reach this
 * subscriber — no information leak.
 *
 * Returns a cleanup function that removes the channel.
 */
export function subscribeCharacterChanges(
  onChange: (id: string) => void,
  onStatus: (status: RealtimeStatus) => void,
): () => void {
  if (!supabase) {
    onStatus('inactive')
    return () => {}
  }

  // Unique topic per subscriber: supabase.channel(name) reuses an existing channel when
  // the name repeats, and calling .on() on an already-subscribed channel throws
  // "cannot add postgres_changes callbacks after subscribe()".
  // CampaignDetail and CampaignMapViewer both subscribe concurrently (the viewer lives
  // inside the page), so each call must get its own channel.
  const topic = `character-changes-${crypto.randomUUID()}`

  const channel = supabase
    .channel(topic)
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'characters' },
      (payload) => {
        const id = (payload.new as Record<string, unknown>)['id'] as string | undefined
        if (id) onChange(id)
      },
    )
    .subscribe((status) => {
      onStatus(status === 'SUBSCRIBED' ? 'active' : 'inactive')
    })

  return () => {
    void supabase?.removeChannel(channel)
  }
}

// ── Token changes ─────────────────────────────────────────────────────────────

export type TokenChangeEvent = { kind: 'upsert' | 'delete'; id: string }

/**
 * Subscribes to INSERT, UPDATE and DELETE events on campaign_map_tokens,
 * filtered server-side by map_id.
 *
 * INSERT/UPDATE → `{ kind: 'upsert', id }` — caller refetches the full token list.
 * DELETE        → `{ kind: 'delete', id }` — caller removes the token locally.
 *   (old.id is available because realtime_tokens.sql sets REPLICA IDENTITY FULL)
 *
 * Server-side filter `map_id=eq.<mapId>` scopes events to a single map,
 * unlike character changes which filter client-side via RLS.
 *
 * Returns a cleanup function that removes the channel.
 */
export function subscribeTokenChanges(
  mapId: string,
  onChange: (event: TokenChangeEvent) => void,
  onStatus: (status: RealtimeStatus) => void,
): () => void {
  if (!supabase) {
    onStatus('inactive')
    return () => {}
  }

  // Unique topic per subscriber — same rationale as subscribeCharacterChanges.
  const topic = `token-changes-${crypto.randomUUID()}`

  const channel = supabase
    .channel(topic)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'campaign_map_tokens', filter: `map_id=eq.${mapId}` },
      (payload) => {
        const id = (payload.new as Record<string, unknown>)['id'] as string | undefined
        if (id) onChange({ kind: 'upsert', id })
      },
    )
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'campaign_map_tokens', filter: `map_id=eq.${mapId}` },
      (payload) => {
        const id = (payload.new as Record<string, unknown>)['id'] as string | undefined
        if (id) onChange({ kind: 'upsert', id })
      },
    )
    .on(
      'postgres_changes',
      { event: 'DELETE', schema: 'public', table: 'campaign_map_tokens', filter: `map_id=eq.${mapId}` },
      (payload) => {
        // old.id is available because REPLICA IDENTITY FULL is set on the table
        const id = (payload.old as Record<string, unknown>)['id'] as string | undefined
        if (id) onChange({ kind: 'delete', id })
      },
    )
    .subscribe((status) => {
      onStatus(status === 'SUBSCRIBED' ? 'active' : 'inactive')
    })

  return () => {
    void supabase?.removeChannel(channel)
  }
}

// ── Area changes ──────────────────────────────────────────────────────────────

export type AreaChangeEvent = { kind: 'upsert' | 'delete'; id: string }

/**
 * Subscribes to INSERT, UPDATE and DELETE events on campaign_map_areas,
 * filtered server-side by map_id. Mirrors subscribeTokenChanges.
 *
 * INSERT/UPDATE → `{ kind: 'upsert', id }` — caller refetches the full area list.
 * DELETE        → `{ kind: 'delete', id }` — caller removes the area locally.
 *   (old.id is available because realtime_areas.sql sets REPLICA IDENTITY FULL)
 *
 * Without this, areas created by the AI agent (or another client) never reach
 * the master with the map already open: the viewer only fetched areas on
 * mount and the 5 s poll runs for non-owners only.
 *
 * Returns a cleanup function that removes the channel.
 */
export function subscribeAreaChanges(
  mapId: string,
  onChange: (event: AreaChangeEvent) => void,
  onStatus: (status: RealtimeStatus) => void,
): () => void {
  if (!supabase) {
    onStatus('inactive')
    return () => {}
  }

  // Unique topic per subscriber — same rationale as subscribeTokenChanges.
  const topic = `area-changes-${crypto.randomUUID()}`

  const channel = supabase
    .channel(topic)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'campaign_map_areas', filter: `map_id=eq.${mapId}` },
      (payload) => {
        const id = (payload.new as Record<string, unknown>)['id'] as string | undefined
        if (id) onChange({ kind: 'upsert', id })
      },
    )
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'campaign_map_areas', filter: `map_id=eq.${mapId}` },
      (payload) => {
        const id = (payload.new as Record<string, unknown>)['id'] as string | undefined
        if (id) onChange({ kind: 'upsert', id })
      },
    )
    .on(
      'postgres_changes',
      { event: 'DELETE', schema: 'public', table: 'campaign_map_areas', filter: `map_id=eq.${mapId}` },
      (payload) => {
        // old.id is available because REPLICA IDENTITY FULL is set on the table
        const id = (payload.old as Record<string, unknown>)['id'] as string | undefined
        if (id) onChange({ kind: 'delete', id })
      },
    )
    .subscribe((status) => {
      onStatus(status === 'SUBSCRIBED' ? 'active' : 'inactive')
    })

  return () => {
    void supabase?.removeChannel(channel)
  }
}

/**
 * Subscribes to INSERT and UPDATE events on campaign_map_fog, filtered by map_id.
 *
 * Notify-only: onChange() is a no-arg signal — caller refetches fog state.
 * DELETE is not handled here (fog rows are upserted, never deleted by the app).
 *
 * Returns a cleanup function that removes the channel.
 */
export function subscribeFogChanges(
  mapId: string,
  onChange: () => void,
  onStatus: (status: RealtimeStatus) => void,
): () => void {
  if (!supabase) {
    onStatus('inactive')
    return () => {}
  }

  const topic = `fog-changes-${crypto.randomUUID()}`

  const channel = supabase
    .channel(topic)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'campaign_map_fog', filter: `map_id=eq.${mapId}` },
      () => { onChange() },
    )
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'campaign_map_fog', filter: `map_id=eq.${mapId}` },
      () => { onChange() },
    )
    .subscribe((status) => {
      onStatus(status === 'SUBSCRIBED' ? 'active' : 'inactive')
    })

  return () => {
    void supabase?.removeChannel(channel)
  }
}

/**
 * Subscribes to INSERT and UPDATE events on campaign_maps, filtered by campaign_id.
 *
 * Notify-only: onChange() is a no-arg signal — caller refetches the maps list.
 * Used by CampaignMapsSection for the master to see publish changes from the AI agent.
 *
 * Returns a cleanup function that removes the channel.
 */
export function subscribeMapsChanges(
  campaignId: string,
  onChange: () => void,
  onStatus: (status: RealtimeStatus) => void,
): () => void {
  if (!supabase) {
    onStatus('inactive')
    return () => {}
  }

  const topic = `maps-changes-${crypto.randomUUID()}`

  const channel = supabase
    .channel(topic)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'campaign_maps', filter: `campaign_id=eq.${campaignId}` },
      () => { onChange() },
    )
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'campaign_maps', filter: `campaign_id=eq.${campaignId}` },
      () => { onChange() },
    )
    .subscribe((status) => {
      onStatus(status === 'SUBSCRIBED' ? 'active' : 'inactive')
    })

  return () => {
    void supabase?.removeChannel(channel)
  }
}
