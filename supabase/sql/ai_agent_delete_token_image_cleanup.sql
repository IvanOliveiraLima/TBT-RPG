-- =============================================================================
-- AI Agent Gateway — delete_token: limpeza da imagem no Storage
-- Aplicar no SQL editor do Supabase. Idempotente.
--
-- Corrige o vazamento de objetos órfãos no bucket campaign-maps: desde
-- place_preset/place_character, tokens do agente têm imagem própria
-- ({campaignId}/tokens/{tokenId}.{ext}), mas ai_delete_token só deletava a
-- linha. Agora a RPC devolve também o imagePath do token deletado (null se
-- não tinha imagem) e o handler do gateway remove o objeto via
-- storage.remove, reportando imageRemoved/imageRemovalError ao agente.
--
-- Este arquivo é o passo de aplicação pós-merge; a definição canônica vive
-- em ai_agent_tokens_write.sql (seção 2d) — manter os dois em sincronia.
-- Sem INSERT de auditoria — ai_authorize já grava.
-- =============================================================================

CREATE OR REPLACE FUNCTION ai_delete_token(
  p_token_hash text,
  p_token_id   uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth record;
  v_tok  campaign_map_tokens%ROWTYPE;
  v_map  campaign_maps%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'delete_token');

  -- Resolver token → mapa → campanha
  SELECT * INTO v_tok FROM campaign_map_tokens WHERE id = p_token_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: token not found';
  END IF;

  SELECT * INTO v_map FROM campaign_maps WHERE id = v_tok.map_id;
  IF NOT FOUND OR v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: token not in this campaign';
  END IF;

  -- Deletar
  DELETE FROM campaign_map_tokens WHERE id = p_token_id;

  RETURN jsonb_build_object(
    'deleted', true,
    'id', p_token_id,
    'imagePath', v_tok.image_path
  );
END; $$;

REVOKE ALL ON FUNCTION ai_delete_token(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_delete_token(text, uuid) TO service_role;
