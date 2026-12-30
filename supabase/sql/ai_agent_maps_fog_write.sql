-- =============================================================================
-- AI Agent Gateway — Fatia 2: publicar mapa e controlar fog of war
-- Applied manually in the Supabase SQL editor AFTER ai_agent_tokens_write.sql.
-- Reference: PR feat/ai-agent-publish-fog
--
-- ORDEM DE APLICAÇÃO:
--   1. Cole e execute o bloco inteiro (não execute linha a linha).
--   2. Depois: aplicar realtime_maps_fog.sql.
--   3. Depois: redeploy da Edge Function ai-gateway.
-- =============================================================================

-- ── 1. ai_publish_map — publica ou esconde um mapa ───────────────────────────
--
-- SECURITY DEFINER: executa com privilégios do owner, sem ativar RLS.
-- Chama ai_authorize que já faz rate-limit e grava o audit log.
-- O r_campaign_id retornado é a ÚNICA fonte de autorização para a campanha.
CREATE OR REPLACE FUNCTION ai_publish_map(
  p_token_hash text,
  p_map_id     uuid,
  p_published  boolean
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth        record;
  v_campaign_id uuid;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'publish_map');

  -- Resolver mapa e confirmar que pertence à campanha do token
  SELECT campaign_id INTO v_campaign_id FROM campaign_maps WHERE id = p_map_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: map not found';
  END IF;
  IF v_campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: map not in this campaign';
  END IF;

  -- Atualizar visibilidade
  UPDATE campaign_maps SET published = p_published WHERE id = p_map_id;

  RETURN jsonb_build_object('id', p_map_id, 'published', p_published);
END; $$;

REVOKE ALL ON FUNCTION ai_publish_map(text, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_publish_map(text, uuid, boolean) TO service_role;

-- ── 2. ai_set_fog — controla fog of war de um mapa ───────────────────────────
--
-- Parâmetros:
--   p_enabled  — liga/desliga o fog (NULL = mantém o atual)
--   p_reveal   — 'all' revela todas as células; 'none' cobre todas; NULL = mantém revelado atual
--
-- Lógica de allCells espelha src/utils/fog-cells.ts:
--   grade com offsets e tamanho em pixels; iteração coluna × linha pelo range de células.
CREATE OR REPLACE FUNCTION ai_set_fog(
  p_token_hash text,
  p_map_id     uuid,
  p_enabled    boolean DEFAULT NULL,
  p_reveal     text    DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth        record;
  v_map         campaign_maps%ROWTYPE;
  v_existing    campaign_map_fog%ROWTYPE;
  v_has_row     boolean := false;
  v_enabled     boolean;
  v_revealed    jsonb;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'set_fog');

  -- Resolver mapa com dimensões e configuração de grade
  SELECT * INTO v_map FROM campaign_maps WHERE id = p_map_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: map not found';
  END IF;
  IF v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: map not in this campaign';
  END IF;

  -- Validar p_reveal
  IF p_reveal IS NOT NULL AND p_reveal NOT IN ('all', 'none') THEN
    RAISE EXCEPTION 'TBT_VALIDATION: reveal must be all or none';
  END IF;

  -- Ler estado existente do fog (se houver)
  SELECT * INTO v_existing FROM campaign_map_fog WHERE map_id = p_map_id;
  v_has_row := FOUND;

  -- Novo valor de enabled
  v_enabled := coalesce(p_enabled, CASE WHEN v_has_row THEN v_existing.enabled ELSE false END);

  -- Novo valor de revealed
  IF p_reveal = 'none' THEN
    v_revealed := '[]'::jsonb;
  ELSIF p_reveal = 'all' THEN
    -- Calcular todas as células (espelha allCells em fog-cells.ts)
    -- grid desabilitado ou size=0 → subquery vazia → jsonb_agg NULL → coalesce → '[]'
    SELECT coalesce(jsonb_agg(c::text || ',' || r::text), '[]'::jsonb)
    INTO v_revealed
    FROM (
      SELECT floor((0 - v_map.grid_offset_x)::numeric / v_map.grid_size)::int      AS sc,
             ceil ((v_map.width  - v_map.grid_offset_x)::numeric / v_map.grid_size)::int AS ec,
             floor((0 - v_map.grid_offset_y)::numeric / v_map.grid_size)::int      AS sr,
             ceil ((v_map.height - v_map.grid_offset_y)::numeric / v_map.grid_size)::int AS er
      WHERE v_map.grid_enabled AND v_map.grid_size > 0
    ) b
    CROSS JOIN LATERAL generate_series(b.sc, b.ec - 1) AS c
    CROSS JOIN LATERAL generate_series(b.sr, b.er - 1) AS r;
  ELSE
    -- Preservar revealed existente (ou '[]' se não há linha)
    v_revealed := CASE WHEN v_has_row THEN v_existing.revealed ELSE '[]'::jsonb END;
  END IF;

  -- Upsert
  INSERT INTO campaign_map_fog (map_id, enabled, revealed, updated_at)
  VALUES (p_map_id, v_enabled, v_revealed, now())
  ON CONFLICT (map_id) DO UPDATE
    SET enabled    = EXCLUDED.enabled,
        revealed   = EXCLUDED.revealed,
        updated_at = now();

  RETURN jsonb_build_object(
    'mapId',         p_map_id,
    'enabled',       v_enabled,
    'revealedCount', jsonb_array_length(v_revealed)
  );
END; $$;

REVOKE ALL ON FUNCTION ai_set_fog(text, uuid, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_set_fog(text, uuid, boolean, text) TO service_role;

-- =============================================================================
-- FIM — verificar no SQL editor:
--   SELECT ai_publish_map('<token_hash>', '<map_id>', true);
--   -- deve retornar {"id":"<map_id>","published":true}
--   SELECT ai_set_fog('<token_hash>', '<map_id>', true, 'none');
--   -- deve retornar {"mapId":"<map_id>","enabled":true,"revealedCount":0}
-- =============================================================================
