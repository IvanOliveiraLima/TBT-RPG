-- =============================================================================
-- AI Agent Gateway — upload_token_image: imagem de token enviada pelo agente
-- Aplicar no SQL editor do Supabase. Idempotente.
--
-- Nova ferramenta upload_token_image (base64 png/jpeg/webp, até 2 MiB): o
-- handler valida tipo/tamanho/magic bytes, resolve o token com
-- ai_get_token_for_image (scope 'write' — token read-only ou de outra
-- campanha nunca escreve no Storage), sobe o objeto para
-- {campaignId}/tokens/{tokenId}.{ext} no bucket campaign-maps e aponta o
-- token com ai_set_token_image.
--
-- ai_set_token_image passa a retornar previousImagePath + campaignId para o
-- handler remover o objeto antigo quando a extensão muda (sem órfãos no
-- bucket gratuito). place_preset/place_character ignoram os campos novos.
--
-- Este arquivo é o passo de aplicação pós-merge; as definições canônicas
-- vivem em ai_agent_presets.sql (seções 3 e 4) — manter os dois em sincronia.
-- Sem INSERT de auditoria — ai_authorize já grava.
-- =============================================================================

-- ── 3. ai_set_token_image ─────────────────────────────────────────────────────
-- Atualiza image_path de um token existente.
-- Usado pelo handler após copiar a imagem do preset/retrato no storage e após
-- o upload de imagem do agente (upload_token_image).
-- Retorna também previousImagePath (imagem substituída, null se não tinha) e
-- campaignId: o handler usa o previous para remover o objeto antigo do bucket
-- quando a extensão muda — sem isso, cada substituição deixaria um órfão.
-- A linha do token é travada (FOR UPDATE) para o previous ser atômico em
-- relação a outro escritor concorrente. place_preset/place_character ignoram
-- os campos novos (token recém-criado: previousImagePath é sempre null).

CREATE OR REPLACE FUNCTION ai_set_token_image(
  p_token_hash text,
  p_token_id   uuid,
  p_image_path text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth record;
  v_tok  campaign_map_tokens%ROWTYPE;
  v_map  campaign_maps%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'set_token_image');

  -- Resolver token (travando a linha) → mapa → campanha
  SELECT * INTO v_tok FROM campaign_map_tokens WHERE id = p_token_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: token not found';
  END IF;

  SELECT * INTO v_map FROM campaign_maps WHERE id = v_tok.map_id;
  IF NOT FOUND OR v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: token not in this campaign';
  END IF;

  UPDATE campaign_map_tokens
    SET image_path = p_image_path
    WHERE id = p_token_id;

  RETURN jsonb_build_object(
    'id',                p_token_id,
    'imagePath',         p_image_path,
    'previousImagePath', v_tok.image_path,
    'campaignId',        v_map.campaign_id
  );
END;
$$;

REVOKE ALL ON FUNCTION ai_set_token_image(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_set_token_image(text, uuid, text) TO service_role;


-- ── 4. ai_get_token_for_image ─────────────────────────────────────────────────
-- Pré-checagem do upload_token_image: resolve token → campanha e devolve a
-- imagem atual, ANTES de qualquer escrita no Storage. Exige scope 'write' de
-- propósito: um token read-only (ou de outra campanha) nunca chega a subir
-- objeto no bucket. Não é uma ferramenta MCP — é passo interno do handler.

CREATE OR REPLACE FUNCTION ai_get_token_for_image(
  p_token_hash text,
  p_token_id   uuid
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth record;
  v_tok  campaign_map_tokens%ROWTYPE;
  v_map  campaign_maps%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'upload_token_image');

  SELECT * INTO v_tok FROM campaign_map_tokens WHERE id = p_token_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: token not found';
  END IF;

  SELECT * INTO v_map FROM campaign_maps WHERE id = v_tok.map_id;
  IF NOT FOUND OR v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: token not in this campaign';
  END IF;

  RETURN jsonb_build_object(
    'id',         p_token_id,
    'mapId',      v_tok.map_id,
    'campaignId', v_map.campaign_id,
    'imagePath',  v_tok.image_path
  );
END;
$$;

REVOKE ALL ON FUNCTION ai_get_token_for_image(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_get_token_for_image(text, uuid) TO service_role;
