-- =============================================================================
-- AI Agent Gateway — Fatia 4: presets de tokens
-- Aplicar no SQL editor do Supabase. Idempotente.
--
-- Adiciona três RPCs:
--   ai_list_presets    — lista presets da campanha (scope 'read')
--   ai_get_preset      — detalha um preset (scope 'read')
--   ai_set_token_image — atualiza image_path de um token (scope 'write')
--
-- O handler usa ai_get_preset + ai_create_token + ai_set_token_image para
-- orquestrar place_preset (criar token + copiar imagem do preset).
--
-- Sem INSERT de auditoria — ai_authorize já grava.
-- =============================================================================

-- ── 1. ai_list_presets ────────────────────────────────────────────────────────
-- Retorna [{id, label, color, size, hasImage, defaultHp}] dos presets da campanha.

CREATE OR REPLACE FUNCTION ai_list_presets(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth  record;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'read', 'list_presets');

  RETURN (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id',        p.id,
      'label',     p.label,
      'color',     p.color,
      'size',      p.size,
      'hasImage',  (p.image_path IS NOT NULL),
      'defaultHp', p.default_hp
    ) ORDER BY p.label), '[]'::jsonb)
    FROM campaign_token_presets p
    WHERE p.campaign_id = v_auth.r_campaign_id
  );
END;
$$;

REVOKE ALL ON FUNCTION ai_list_presets(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_list_presets(text) TO service_role;


-- ── 2. ai_get_preset ─────────────────────────────────────────────────────────
-- Detalha um preset validando que pertence à campanha do token.
-- Inclui imagePath bruto — o handler precisa dele para copiar no storage.

CREATE OR REPLACE FUNCTION ai_get_preset(p_token_hash text, p_preset_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth   record;
  v_preset campaign_token_presets%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'read', 'get_preset');

  SELECT * INTO v_preset
    FROM campaign_token_presets
    WHERE id = p_preset_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: preset not found';
  END IF;

  IF v_preset.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: preset not in this campaign';
  END IF;

  RETURN jsonb_build_object(
    'id',         v_preset.id,
    'campaignId', v_preset.campaign_id,
    'label',      v_preset.label,
    'color',      v_preset.color,
    'size',       v_preset.size,
    'imagePath',  v_preset.image_path,
    'defaultHp',  v_preset.default_hp
  );
END;
$$;

REVOKE ALL ON FUNCTION ai_get_preset(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_get_preset(text, uuid) TO service_role;


-- ── 3. ai_set_token_image ─────────────────────────────────────────────────────
-- Atualiza image_path de um token existente.
-- Usado pelo handler após copiar a imagem do preset no storage.

CREATE OR REPLACE FUNCTION ai_set_token_image(
  p_token_hash text,
  p_token_id   uuid,
  p_image_path text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth record;
  v_map  campaign_maps%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'set_token_image');

  -- Resolver mapa do token e validar campanha
  SELECT m.* INTO v_map
    FROM campaign_map_tokens t
    JOIN campaign_maps m ON m.id = t.map_id
    WHERE t.id = p_token_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: token not found';
  END IF;

  IF v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: token not in this campaign';
  END IF;

  UPDATE campaign_map_tokens
    SET image_path = p_image_path
    WHERE id = p_token_id;

  RETURN jsonb_build_object(
    'id',        p_token_id,
    'imagePath', p_image_path
  );
END;
$$;

REVOKE ALL ON FUNCTION ai_set_token_image(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_set_token_image(text, uuid, text) TO service_role;
