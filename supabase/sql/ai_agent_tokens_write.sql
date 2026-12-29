-- =============================================================================
-- AI Agent Gateway — Fatia 1: escrita de tokens de mapa
-- Applied manually in the Supabase SQL editor AFTER ai_agent_tokens_read.sql.
-- Reference: PR feat/ai-agent-tokens-write
--
-- ORDEM DE APLICAÇÃO:
--   1. Cole e execute o bloco inteiro (não execute linha a linha).
--   2. Depois: aplicar realtime_tokens.sql.
--   3. Depois: redeploy da Edge Function ai-gateway.
-- =============================================================================

-- ── 1. Atualizar create_ai_token: liberar escopo 'write' ─────────────────────
--
-- Substitui a validação "Fatia 0: forçar apenas 'read'" por:
--   - p_scopes deve ser não-vazio e subconjunto de {'read','write'}.
--   - Se contiver 'write', normalizar incluindo 'read' (write → read+write).
--   - Default permanece '{read}'.

CREATE OR REPLACE FUNCTION create_ai_token(
  p_campaign_id uuid,
  p_name        text,
  p_scopes      text[] DEFAULT '{"read"}'
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid        uuid := auth.uid();
  v_scopes_out text[];
  v_raw        bytea;
  v_b64url     text;
  v_token      text;
  v_prefix     text;
  v_hash       text;
  v_id         uuid;
BEGIN
  -- Autenticação
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'TBT_UNAUTHORIZED';
  END IF;

  -- Validar nome
  IF trim(p_name) = '' THEN
    RAISE EXCEPTION 'TBT_VALIDATION: name required';
  END IF;

  -- Validar que o user é mestre da campanha
  IF NOT is_campaign_master_uid(p_campaign_id, v_uid) THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: not a master of this campaign';
  END IF;

  -- Validar escopos: não-vazio e subconjunto de {read, write}
  IF array_length(p_scopes, 1) IS NULL OR array_length(p_scopes, 1) = 0 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: scopes must not be empty';
  END IF;

  IF NOT (p_scopes <@ ARRAY['read', 'write']) THEN
    RAISE EXCEPTION 'TBT_VALIDATION: invalid scopes — allowed: read, write';
  END IF;

  -- Normalizar: write sempre inclui read
  IF 'write' = ANY(p_scopes) THEN
    v_scopes_out := ARRAY['read', 'write'];
  ELSE
    v_scopes_out := ARRAY['read'];
  END IF;

  -- Gerar token: 'tbt_' + 32 bytes base64url (sem padding, sem whitespace)
  -- Qualificar com extensions. porque search_path = public e pgcrypto fica em extensions
  v_raw    := extensions.gen_random_bytes(32);
  v_b64url := translate(replace(encode(v_raw, 'base64'), chr(10), ''), '+/=', '-_');
  v_token  := 'tbt_' || v_b64url;
  v_prefix := 'tbt_' || substring(v_b64url, 1, 8);

  -- Hash SHA-256 (hex lowercase)
  v_hash := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');

  -- Persistir (apenas o hash; token em claro nunca é gravado)
  INSERT INTO ai_api_tokens (user_id, campaign_id, name, token_hash, prefix, scopes)
  VALUES (v_uid, p_campaign_id, trim(p_name), v_hash, v_prefix, v_scopes_out)
  RETURNING id INTO v_id;

  -- Devolver token em claro UMA VEZ + prefixo (front deve mostrar e descartar)
  RETURN jsonb_build_object(
    'id',     v_id,
    'token',  v_token,       -- mostrar uma vez
    'prefix', v_prefix,
    'scopes', v_scopes_out
  );
END; $$;

GRANT EXECUTE ON FUNCTION create_ai_token(uuid, text, text[]) TO authenticated;

-- ── 2. RPCs de escrita do gateway (escopo 'write') ───────────────────────────
--
-- Todas: SECURITY DEFINER, search_path = public, execute APENAS service_role.
-- Cada uma chama ai_authorize(p_token_hash, 'write', '<tool>') que:
--   - valida token, revogação, escopo 'write' (TBT_FORBIDDEN_SCOPE se só 'read')
--   - revalida mestria (is_campaign_master_uid)
--   - aplica rate-limit
-- O r_campaign_id retornado é a ÚNICA fonte de autorização para a campanha.
-- O alvo (mapa/token) SEMPRE é resolvido e verificado contra r_campaign_id.

-- 2a. ai_create_token — cria um novo token de mapa
CREATE OR REPLACE FUNCTION ai_create_token(
  p_token_hash   text,
  p_map_id       uuid,
  p_x            numeric,
  p_y            numeric,
  p_label        text    DEFAULT NULL,
  p_color        text    DEFAULT NULL,
  p_size         int     DEFAULT NULL,
  p_hp_max       int     DEFAULT NULL,
  p_character_id text    DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth  record;
  v_map   campaign_maps%ROWTYPE;
  v_size  int;
  v_id    uuid;
  v_row   campaign_map_tokens%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'create_token');

  -- Resolver mapa e confirmar que pertence à campanha do token
  SELECT * INTO v_map FROM campaign_maps WHERE id = p_map_id;
  IF NOT FOUND OR v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: map not in this campaign';
  END IF;

  -- Validar coordenadas (espaço Leaflet: x=lng em [0,width], y=lat em [0,height])
  IF p_x < 0 OR p_x > v_map.width OR p_y < 0 OR p_y > v_map.height THEN
    RAISE EXCEPTION 'TBT_VALIDATION: position out of bounds';
  END IF;

  -- Validar e normalizar size (1–5)
  v_size := coalesce(p_size, 1);
  IF v_size NOT BETWEEN 1 AND 5 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: size must be 1–5';
  END IF;

  -- Se character_id fornecido, confirmar que está vinculado à campanha
  IF p_character_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM campaign_characters
      WHERE campaign_id = v_auth.r_campaign_id AND character_id = p_character_id
    ) THEN
      RAISE EXCEPTION 'TBT_VALIDATION: character not linked to this campaign';
    END IF;
  END IF;

  -- Inserir token (sem imagem — o agente não faz upload de imagens)
  INSERT INTO campaign_map_tokens (
    map_id, x, y,
    label, color, size, hp_max, character_id
  ) VALUES (
    p_map_id, p_x, p_y,
    coalesce(p_label, ''),
    coalesce(p_color, '#C0392B'),
    v_size,
    p_hp_max,
    p_character_id
  )
  RETURNING * INTO v_row;

  -- Auditoria (token_id, action, mapa e posição; sem payload sensível)
  INSERT INTO ai_api_audit_log (token_id, user_id, campaign_id, tool, scope, status)
  VALUES (v_auth.r_token_id, v_auth.r_user_id, v_auth.r_campaign_id, 'create_token', 'write', 'ok');

  RETURN jsonb_build_object(
    'id',          v_row.id,
    'mapId',       v_row.map_id,
    'x',           v_row.x,
    'y',           v_row.y,
    'label',       v_row.label,
    'color',       v_row.color,
    'size',        v_row.size,
    'conditions',  v_row.conditions,
    'characterId', v_row.character_id,
    'hpMax',       v_row.hp_max,
    'createdAt',   v_row.created_at
  );
END; $$;

REVOKE ALL ON FUNCTION ai_create_token(text, uuid, numeric, numeric, text, text, int, int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_create_token(text, uuid, numeric, numeric, text, text, int, int, text) TO service_role;

-- 2b. ai_move_token — move um token para nova posição
CREATE OR REPLACE FUNCTION ai_move_token(
  p_token_hash text,
  p_token_id   uuid,
  p_x          numeric,
  p_y          numeric
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth  record;
  v_tok   campaign_map_tokens%ROWTYPE;
  v_map   campaign_maps%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'move_token');

  -- Resolver token → mapa → campanha
  SELECT * INTO v_tok FROM campaign_map_tokens WHERE id = p_token_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: token not found';
  END IF;

  SELECT * INTO v_map FROM campaign_maps WHERE id = v_tok.map_id;
  IF NOT FOUND OR v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: token not in this campaign';
  END IF;

  -- Validar coordenadas
  IF p_x < 0 OR p_x > v_map.width OR p_y < 0 OR p_y > v_map.height THEN
    RAISE EXCEPTION 'TBT_VALIDATION: position out of bounds';
  END IF;

  -- Atualizar posição
  UPDATE campaign_map_tokens SET x = p_x, y = p_y WHERE id = p_token_id;

  -- Auditoria
  INSERT INTO ai_api_audit_log (token_id, user_id, campaign_id, tool, scope, status)
  VALUES (v_auth.r_token_id, v_auth.r_user_id, v_auth.r_campaign_id, 'move_token', 'write', 'ok');

  RETURN jsonb_build_object('id', p_token_id, 'x', p_x, 'y', p_y);
END; $$;

REVOKE ALL ON FUNCTION ai_move_token(text, uuid, numeric, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_move_token(text, uuid, numeric, numeric) TO service_role;

-- 2c. ai_update_token — atualiza campos de um token (patch parcial)
--
-- Chaves permitidas em p_patch: label, color, size, conditions, characterId, hpMax.
-- Apenas as chaves presentes são aplicadas; chaves ausentes preservam o valor atual.
CREATE OR REPLACE FUNCTION ai_update_token(
  p_token_hash text,
  p_token_id   uuid,
  p_patch      jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth  record;
  v_tok   campaign_map_tokens%ROWTYPE;
  v_map   campaign_maps%ROWTYPE;
  v_key   text;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'update_token');

  -- Resolver token → mapa → campanha
  SELECT * INTO v_tok FROM campaign_map_tokens WHERE id = p_token_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: token not found';
  END IF;

  SELECT * INTO v_map FROM campaign_maps WHERE id = v_tok.map_id;
  IF NOT FOUND OR v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: token not in this campaign';
  END IF;

  -- Validar que p_patch não contém chaves desconhecidas
  FOR v_key IN SELECT key FROM jsonb_object_keys(p_patch) AS t(key) LOOP
    IF v_key NOT IN ('label', 'color', 'size', 'conditions', 'characterId', 'hpMax') THEN
      RAISE EXCEPTION 'TBT_VALIDATION: unknown patch field "%"', v_key;
    END IF;
  END LOOP;

  -- Validar size se presente
  IF p_patch ? 'size' AND (p_patch->>'size')::int NOT BETWEEN 1 AND 5 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: size must be 1–5';
  END IF;

  -- Aplicar patch parcial (apenas chaves presentes)
  UPDATE campaign_map_tokens SET
    label        = CASE WHEN p_patch ? 'label'       THEN p_patch->>'label'                         ELSE label        END,
    color        = CASE WHEN p_patch ? 'color'       THEN p_patch->>'color'                         ELSE color        END,
    size         = CASE WHEN p_patch ? 'size'        THEN (p_patch->>'size')::int                   ELSE size         END,
    conditions   = CASE WHEN p_patch ? 'conditions'  THEN p_patch->'conditions'                      ELSE conditions   END,
    character_id = CASE WHEN p_patch ? 'characterId' THEN NULLIF(p_patch->>'characterId', '')        ELSE character_id END,
    hp_max       = CASE WHEN p_patch ? 'hpMax'       THEN NULLIF(p_patch->>'hpMax', '')::int         ELSE hp_max       END
  WHERE id = p_token_id
  RETURNING * INTO v_tok;

  -- Auditoria
  INSERT INTO ai_api_audit_log (token_id, user_id, campaign_id, tool, scope, status)
  VALUES (v_auth.r_token_id, v_auth.r_user_id, v_auth.r_campaign_id, 'update_token', 'write', 'ok');

  RETURN jsonb_build_object(
    'id',          v_tok.id,
    'label',       v_tok.label,
    'color',       v_tok.color,
    'size',        v_tok.size,
    'conditions',  v_tok.conditions,
    'characterId', v_tok.character_id,
    'hpMax',       v_tok.hp_max
  );
END; $$;

REVOKE ALL ON FUNCTION ai_update_token(text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_update_token(text, uuid, jsonb) TO service_role;

-- 2d. ai_delete_token — remove um token do mapa
--
-- NOTA: esta RPC não remove o objeto de imagem do Storage.
-- Tokens criados pelo agente não têm imagem (upload não faz parte da API do agente),
-- portanto deletes pelo agente são sempre limpos. Se um token recebeu imagem via UI
-- depois de criado pelo agente, o objeto órfão pode ser limpo manualmente ou por varredura
-- periódica (deleteCampaign já varre 'tokens/' no bucket).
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

  -- Auditoria
  INSERT INTO ai_api_audit_log (token_id, user_id, campaign_id, tool, scope, status)
  VALUES (v_auth.r_token_id, v_auth.r_user_id, v_auth.r_campaign_id, 'delete_token', 'write', 'ok');

  RETURN jsonb_build_object('deleted', true, 'id', p_token_id);
END; $$;

REVOKE ALL ON FUNCTION ai_delete_token(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_delete_token(text, uuid) TO service_role;

-- =============================================================================
-- FIM — verificar no SQL editor:
--   SELECT create_ai_token('<campaign_id>', 'Write Token', '{"read","write"}');
--   -- deve retornar {"scopes":["read","write"],...}
--   SELECT create_ai_token('<campaign_id>', 'Bad', '{"admin"}');
--   -- deve levantar TBT_VALIDATION: invalid scopes
-- =============================================================================
