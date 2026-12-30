-- =============================================================================
-- AI Agent Gateway — place_character: token de personagem vinculado com retrato
-- Aplicar no SQL editor do Supabase. Idempotente.
--
-- Adiciona uma RPC:
--   ai_get_character — detalha um personagem vinculado à campanha (scope 'read')
--
-- O handler orquestra place_character com ai_get_character + ai_get_map
-- (duplicidade) + ai_create_token + ai_set_token_image, copiando o retrato do
-- bucket character-images ({user_id}/{character_id}/character.{ext}) para
-- campaign-maps ({campaign_id}/tokens/{token_id}.{ext}) via download+upload
-- (storage copy é intra-bucket).
--
-- Sem INSERT de auditoria — ai_authorize já grava.
-- =============================================================================

-- ── ai_get_character ──────────────────────────────────────────────────────────
-- Detalha um personagem validando que está vinculado à campanha do token.
-- Inclui ownerUserId (dono do personagem) — o handler precisa dele para montar
-- o path do retrato no bucket character-images. A consulta já é escopada pela
-- campanha do token, então personagem de outra campanha e personagem
-- inexistente retornam o mesmo TBT_NOT_FOUND (sem vazar existência).

CREATE OR REPLACE FUNCTION ai_get_character(p_token_hash text, p_character_id text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth record;
  v_char campaign_characters%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'read', 'get_character');

  SELECT * INTO v_char
    FROM campaign_characters
    WHERE campaign_id = v_auth.r_campaign_id
      AND character_id = p_character_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: character not linked to this campaign';
  END IF;

  RETURN jsonb_build_object(
    'characterId',   v_char.character_id,
    'campaignId',    v_char.campaign_id,
    'characterName', v_char.character_name,
    'summary',       v_char.character_summary,
    'ownerUserId',   v_char.user_id
  );
END;
$$;

REVOKE ALL ON FUNCTION ai_get_character(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_get_character(text, text) TO service_role;
