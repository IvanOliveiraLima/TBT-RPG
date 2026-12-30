-- =============================================================================
-- AI Agent Gateway — passo de aplicação: create_map (ai_create_map)
--
-- Aplicar uma vez após o merge do PR (idempotente: CREATE OR REPLACE).
-- Mesma definição de ai_agent_maps_write.sql (canônico) — manter em sincronia.
-- Depois de aplicar, redeployar a Edge Function ai-gateway e validar ao vivo
-- na campanha Testes (criar mapa oculto, conferir na UI, publicar/ocultar).
-- =============================================================================

-- ── 1. ai_create_map ──────────────────────────────────────────────────────────
-- Cria o mapa e retorna no formato camelCase de list_maps/get_map (mais
-- campaignId, imagePath, grid completo e createdAt em ms, como CampaignMap
-- da UI). p_map_id/p_image_path vêm do handler, que já subiu o objeto em
-- {campaignId}/{mapId}.{ext} (mesmo path da UI) e remove o objeto se esta
-- RPC falhar. image_path é conferido contra campanha+mapa para a linha nunca
-- apontar para objeto de outra campanha/mapa.

CREATE OR REPLACE FUNCTION ai_create_map(
  p_token_hash    text,
  p_map_id        uuid,
  p_name          text,
  p_image_path    text,
  p_width         integer,
  p_height        integer,
  p_published     boolean          DEFAULT false,
  p_grid_enabled  boolean          DEFAULT NULL,
  p_grid_size     double precision DEFAULT NULL,
  p_grid_offset_x double precision DEFAULT NULL,
  p_grid_offset_y double precision DEFAULT NULL,
  p_grid_color    text             DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth  record;
  v_name  text;
  v_color text;
  v_count integer;
  v_row   campaign_maps%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'create_map');

  v_name := btrim(coalesce(p_name, ''));
  IF v_name = '' THEN
    RAISE EXCEPTION 'TBT_VALIDATION: name required';
  END IF;
  IF length(v_name) > 100 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: name must be at most 100 characters';
  END IF;

  IF p_width IS NULL OR p_height IS NULL
     OR p_width <= 0 OR p_height <= 0 OR p_width > 100000 OR p_height > 100000 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: width/height must be between 1 and 100000';
  END IF;

  IF p_image_path IS NULL OR p_image_path !~
     ('^' || v_auth.r_campaign_id::text || '/' || p_map_id::text || '\.(png|jpg|webp)$') THEN
    RAISE EXCEPTION 'TBT_VALIDATION: image_path must be {campaignId}/{mapId}.png|jpg|webp';
  END IF;

  IF p_grid_size IS NOT NULL AND p_grid_size <= 0 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: grid_size must be > 0';
  END IF;

  v_color := coalesce(p_grid_color, '#5DCAA5');
  IF v_color !~ '^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$' THEN
    RAISE EXCEPTION 'TBT_VALIDATION: grid_color must be a hex color (#RGB or #RRGGBB)';
  END IF;

  IF EXISTS (SELECT 1 FROM campaign_maps WHERE id = p_map_id) THEN
    RAISE EXCEPTION 'TBT_VALIDATION: map id already exists';
  END IF;

  -- Quota da UI (MAX_MAPS_PER_CAMPAIGN = 20). Lock por campanha para duas
  -- criações simultâneas não passarem juntas do limite.
  PERFORM pg_advisory_xact_lock(hashtext('ai_create_map:' || v_auth.r_campaign_id::text));
  SELECT count(*) INTO v_count
  FROM campaign_maps
  WHERE campaign_id = v_auth.r_campaign_id;
  IF v_count >= 20 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: map limit reached (20 maps per campaign)';
  END IF;

  INSERT INTO campaign_maps (
    id, campaign_id, name, image_path, width, height,
    published, grid_enabled, grid_size, grid_offset_x, grid_offset_y, grid_color
  ) VALUES (
    p_map_id, v_auth.r_campaign_id, v_name, p_image_path, p_width, p_height,
    coalesce(p_published, false),
    coalesce(p_grid_enabled, false),
    p_grid_size,
    coalesce(p_grid_offset_x, 0),
    coalesce(p_grid_offset_y, 0),
    v_color
  )
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id',          v_row.id,
    'campaignId',  v_row.campaign_id,
    'name',        v_row.name,
    'imagePath',   v_row.image_path,
    'width',       v_row.width,
    'height',      v_row.height,
    'published',   v_row.published,
    'gridEnabled', v_row.grid_enabled,
    'grid', jsonb_build_object(
      'enabled', v_row.grid_enabled,
      'size',    v_row.grid_size,
      'offsetX', v_row.grid_offset_x,
      'offsetY', v_row.grid_offset_y,
      'color',   v_row.grid_color
    ),
    'createdAt', (extract(epoch FROM v_row.created_at) * 1000)::bigint
  );
END;
$$;

REVOKE ALL ON FUNCTION ai_create_map(text, uuid, text, text, integer, integer, boolean, boolean, double precision, double precision, double precision, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_create_map(text, uuid, text, text, integer, integer, boolean, boolean, double precision, double precision, double precision, text) TO service_role;
