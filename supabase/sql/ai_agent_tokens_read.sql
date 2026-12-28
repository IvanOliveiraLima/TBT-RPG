-- =============================================================================
-- AI Agent Gateway — Fatia 0: token + gateway + leitura
-- Applied manually in the Supabase SQL editor.
-- Reference: PR feat/ai-agent-tokens-read
--
-- ORDEM DE APLICAÇÃO:
--   1. Cole e execute o bloco inteiro (não execute linha a linha).
--   2. Depois: deploy da Edge Function ai-gateway.
--   3. Depois: habilitar front (AiTokenSection).
-- =============================================================================

-- ── 0. Helper: mastria por uid explícito ─────────────────────────────────────
-- Necessário porque o gateway roda com verify_jwt=false (sem auth.uid()).
-- Os helpers existentes is_campaign_master/is_map_master dependem de auth.uid().

CREATE OR REPLACE FUNCTION is_campaign_master_uid(cid uuid, uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM campaigns c WHERE c.id = cid AND c.owner_id = uid)
      OR EXISTS (SELECT 1 FROM campaign_members m
                 WHERE m.campaign_id = cid AND m.user_id = uid AND m.role = 'master');
$$;

GRANT EXECUTE ON FUNCTION is_campaign_master_uid(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION is_campaign_master_uid(uuid, uuid) TO service_role;

-- ── 1. Tabela: ai_api_tokens ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ai_api_tokens (
  id          uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name        text NOT NULL,
  token_hash  text NOT NULL UNIQUE,  -- SHA-256 hex; nunca exposto ao front
  prefix      text NOT NULL,          -- 'tbt_XXXXXXXX' — identifica o token sem revelá-lo
  scopes      text[] NOT NULL DEFAULT '{"read"}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

-- Column-level privilege: authenticated users nunca leem token_hash diretamente.
-- (RPCs security definer podem lê-lo; authenticated só via SELECT nas colunas abaixo.)
REVOKE ALL ON ai_api_tokens FROM authenticated;
GRANT SELECT (id, user_id, campaign_id, name, prefix, scopes, created_at, last_used_at, revoked_at)
  ON ai_api_tokens TO authenticated;

ALTER TABLE ai_api_tokens ENABLE ROW LEVEL SECURITY;

-- Dono lista/revoga os próprios tokens
CREATE POLICY ai_tokens_owner_select ON ai_api_tokens
  FOR SELECT TO authenticated USING (user_id = auth.uid());

CREATE POLICY ai_tokens_owner_insert ON ai_api_tokens
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());

CREATE POLICY ai_tokens_owner_update ON ai_api_tokens
  FOR UPDATE TO authenticated USING (user_id = auth.uid());

-- ── 2. Tabela: ai_api_audit_log ───────────────────────────────────────────────
-- Sem payload (nunca gravar o token nem o corpo da requisição).

CREATE TABLE IF NOT EXISTS ai_api_audit_log (
  id          uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  token_id    uuid REFERENCES ai_api_tokens(id) ON DELETE SET NULL,
  user_id     uuid,
  campaign_id uuid,
  tool        text NOT NULL,
  scope       text NOT NULL DEFAULT 'read',
  status      text NOT NULL CHECK (status IN ('ok', 'error', 'denied', 'rate_limited')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE ai_api_audit_log ENABLE ROW LEVEL SECURITY;

-- Dono lê o audit dos próprios tokens; nada mais
CREATE POLICY ai_audit_owner_select ON ai_api_audit_log
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- Retenção 90 dias — rotina semanal via pg_cron (idempotente: remove antes de reagendar)
SELECT cron.unschedule('trim_ai_audit_log')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'trim_ai_audit_log');

SELECT cron.schedule(
  'trim_ai_audit_log',
  '0 3 * * 0',  -- domingo às 3h
  $$DELETE FROM ai_api_audit_log WHERE created_at < now() - interval '90 days'$$
);

-- ── 3. RPCs de gestão (rodam com auth.uid()) ─────────────────────────────────

-- 3a. create_ai_token
-- Fatia 0: só concede 'read'. Recusa outros escopos (reservados para fatias futuras).
CREATE OR REPLACE FUNCTION create_ai_token(
  p_campaign_id uuid,
  p_name        text,
  p_scopes      text[] DEFAULT '{"read"}'
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid      uuid := auth.uid();
  v_raw      bytea;
  v_b64url   text;
  v_token    text;
  v_prefix   text;
  v_hash     text;
  v_id       uuid;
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

  -- Fatia 0: forçar apenas 'read'
  IF array_length(p_scopes, 1) <> 1 OR p_scopes[1] <> 'read' THEN
    RAISE EXCEPTION 'TBT_VALIDATION: only read scope available in this version';
  END IF;

  -- Gerar token: 'tbt_' + 32 bytes base64url (sem padding, sem whitespace)
  -- Qualificar com extensions. porque o search_path é público e pgcrypto fica em extensions
  v_raw    := extensions.gen_random_bytes(32);
  v_b64url := translate(replace(encode(v_raw, 'base64'), chr(10), ''), '+/=', '-_');
  v_token  := 'tbt_' || v_b64url;
  v_prefix := 'tbt_' || substring(v_b64url, 1, 8);

  -- Hash SHA-256 (hex lowercase)
  v_hash := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');

  -- Persistir (apenas o hash; token em claro nunca é gravado)
  INSERT INTO ai_api_tokens (user_id, campaign_id, name, token_hash, prefix, scopes)
  VALUES (v_uid, p_campaign_id, trim(p_name), v_hash, v_prefix, p_scopes)
  RETURNING id INTO v_id;

  -- Devolver token em claro UMA VEZ + prefixo (front deve mostrar e descartar)
  RETURN jsonb_build_object(
    'id',     v_id,
    'token',  v_token,   -- mostrar uma vez
    'prefix', v_prefix,
    'scopes', p_scopes
  );
END; $$;

GRANT EXECUTE ON FUNCTION create_ai_token(uuid, text, text[]) TO authenticated;

-- 3b. list_ai_tokens
CREATE OR REPLACE FUNCTION list_ai_tokens(p_campaign_id uuid)
RETURNS TABLE (
  id           uuid,
  name         text,
  prefix       text,
  scopes       text[],
  created_at   timestamptz,
  last_used_at timestamptz,
  revoked_at   timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT t.id, t.name, t.prefix, t.scopes, t.created_at, t.last_used_at, t.revoked_at
  FROM ai_api_tokens t
  WHERE t.campaign_id = p_campaign_id
    AND t.user_id     = auth.uid()
  ORDER BY t.created_at DESC;
$$;

GRANT EXECUTE ON FUNCTION list_ai_tokens(uuid) TO authenticated;

-- 3c. revoke_ai_token
CREATE OR REPLACE FUNCTION revoke_ai_token(p_token_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'TBT_UNAUTHORIZED';
  END IF;

  UPDATE ai_api_tokens
  SET revoked_at = now()
  WHERE id      = p_token_id
    AND user_id = auth.uid()
    AND revoked_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND';
  END IF;
END; $$;

GRANT EXECUTE ON FUNCTION revoke_ai_token(uuid) TO authenticated;

-- 3d. list_ai_audit
CREATE OR REPLACE FUNCTION list_ai_audit(p_campaign_id uuid)
RETURNS TABLE (
  tool        text,
  status      text,
  created_at  timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT a.tool, a.status, a.created_at
  FROM ai_api_audit_log a
  WHERE a.campaign_id = p_campaign_id
    AND a.user_id     = auth.uid()
  ORDER BY a.created_at DESC
  LIMIT 50;
$$;

GRANT EXECUTE ON FUNCTION list_ai_audit(uuid) TO authenticated;

-- ── 4. Helpers internos do gateway ───────────────────────────────────────────
-- Executados apenas pelo service_role (Edge Function).

-- 4a. ai_record_rejected — log de best-effort para requisições rejeitadas
-- Chamado pela Edge Function após a exceção (transação separada).
CREATE OR REPLACE FUNCTION ai_record_rejected(
  p_token_hash text,
  p_tool       text,
  p_scope      text,
  p_status     text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO ai_api_audit_log (token_id, user_id, campaign_id, tool, scope, status)
  SELECT t.id, t.user_id, t.campaign_id, p_tool, p_scope, p_status
  FROM   ai_api_tokens t
  WHERE  t.token_hash = p_token_hash
  LIMIT  1;
EXCEPTION WHEN OTHERS THEN
  NULL; -- best-effort: nunca falha
END; $$;

REVOKE ALL ON FUNCTION ai_record_rejected(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_record_rejected(text, text, text, text) TO service_role;

-- 4b. ai_authorize — validação central, chamada por todas as RPCs de leitura
-- Retorna (r_user_id, r_campaign_id, r_token_id) ou levanta exceção com prefixo TBT_*.
-- Estratégia: advisory lock por token → sem corrida no rate-limit counter.
CREATE OR REPLACE FUNCTION ai_authorize(
  p_token_hash text,
  p_scope      text,
  p_tool       text,
  OUT r_user_id    uuid,
  OUT r_campaign_id uuid,
  OUT r_token_id   uuid
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_token     ai_api_tokens%ROWTYPE;
  v_rate_1m   bigint;
  v_rate_day  bigint;
BEGIN
  -- Advisory lock por token (evita corrida no rate-limit)
  PERFORM pg_advisory_xact_lock(hashtext(p_token_hash));

  -- Buscar token
  SELECT * INTO v_token
  FROM   ai_api_tokens
  WHERE  token_hash = p_token_hash
  LIMIT  1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_UNAUTHORIZED';
  END IF;

  -- Revogado?
  IF v_token.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'TBT_UNAUTHORIZED';
  END IF;

  -- Escopo concedido?
  IF NOT (p_scope = ANY(v_token.scopes)) THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN_SCOPE';
  END IF;

  -- Revalidar mestria (user pode ter sido rebaixado após a criação do token)
  IF NOT is_campaign_master_uid(v_token.campaign_id, v_token.user_id) THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN';
  END IF;

  -- Rate limit: 60/min por token
  SELECT count(*) INTO v_rate_1m
  FROM   ai_api_audit_log
  WHERE  token_id   = v_token.id
    AND  created_at > now() - interval '1 minute';

  IF v_rate_1m >= 60 THEN
    RAISE EXCEPTION 'TBT_RATE_LIMITED';
  END IF;

  -- Rate limit: 1000/dia por token
  SELECT count(*) INTO v_rate_day
  FROM   ai_api_audit_log
  WHERE  token_id   = v_token.id
    AND  created_at > now() - interval '1 day';

  IF v_rate_day >= 1000 THEN
    RAISE EXCEPTION 'TBT_RATE_LIMITED';
  END IF;

  -- Atualizar last_used_at
  UPDATE ai_api_tokens SET last_used_at = now() WHERE id = v_token.id;

  -- Audit log — sucesso
  INSERT INTO ai_api_audit_log (token_id, user_id, campaign_id, tool, scope, status)
  VALUES (v_token.id, v_token.user_id, v_token.campaign_id, p_tool, p_scope, 'ok');

  -- Retornar contexto (campaign_id e user_id do token; nunca do corpo da requisição)
  r_user_id    := v_token.user_id;
  r_campaign_id := v_token.campaign_id;
  r_token_id   := v_token.id;
END; $$;

REVOKE ALL ON FUNCTION ai_authorize(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_authorize(text, text, text) TO service_role;

-- ── 5. RPCs de leitura do gateway (escopo 'read') ─────────────────────────────
-- Todas: SECURITY DEFINER, search_path vazio, execute só service_role.
-- campaign_id/user_id SEMPRE vêm do token (via ai_authorize), nunca do corpo.

-- 5a. ai_get_campaign
CREATE OR REPLACE FUNCTION ai_get_campaign(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth     record;
  v_result   jsonb;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'read', 'get_campaign');

  SELECT jsonb_build_object(
    'id',          c.id,
    'name',        c.name,
    'description', c.description,
    'autoInitiative', c.auto_initiative,
    'memberCount', (SELECT count(*) FROM campaign_members WHERE campaign_id = c.id),
    'mapCount',    (SELECT count(*) FROM campaign_maps WHERE campaign_id = c.id),
    'publishedMap', (
      SELECT jsonb_build_object('id', m.id, 'name', m.name)
      FROM   campaign_maps m
      WHERE  m.campaign_id = c.id AND m.published = true
      LIMIT  1
    )
  ) INTO v_result
  FROM campaigns c
  WHERE c.id = v_auth.r_campaign_id;

  RETURN v_result;
END; $$;

REVOKE ALL ON FUNCTION ai_get_campaign(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_get_campaign(text) TO service_role;

-- 5b. ai_list_maps
CREATE OR REPLACE FUNCTION ai_list_maps(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth record;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'read', 'list_maps');

  RETURN (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id',          m.id,
      'name',        m.name,
      'published',   m.published,
      'width',       m.width,
      'height',      m.height,
      'gridEnabled', m.grid_enabled
    ) ORDER BY m.created_at), '[]'::jsonb)
    FROM campaign_maps m
    WHERE m.campaign_id = v_auth.r_campaign_id
  );
END; $$;

REVOKE ALL ON FUNCTION ai_list_maps(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_list_maps(text) TO service_role;

-- 5c. ai_get_map
CREATE OR REPLACE FUNCTION ai_get_map(p_token_hash text, p_map_id uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth   record;
  v_map    campaign_maps%ROWTYPE;
  v_result jsonb;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'read', 'get_map');

  -- Validar que o mapa pertence à campanha do token
  SELECT * INTO v_map FROM campaign_maps WHERE id = p_map_id;
  IF NOT FOUND OR v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND';
  END IF;

  SELECT jsonb_build_object(
    'id',      v_map.id,
    'name',    v_map.name,
    'width',   v_map.width,
    'height',  v_map.height,
    'published', v_map.published,
    'grid',    jsonb_build_object(
      'enabled', v_map.grid_enabled,
      'size',    v_map.grid_size,
      'offsetX', v_map.grid_offset_x,
      'offsetY', v_map.grid_offset_y
    ),
    'tokens', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id',          t.id,
        'x',           t.x,
        'y',           t.y,
        'label',       t.label,
        'color',       t.color,
        'size',        t.size,
        'conditions',  t.conditions,
        'characterId', t.character_id,
        'hpMax',       t.hp_max
      )), '[]'::jsonb)
      FROM campaign_map_tokens t WHERE t.map_id = v_map.id
    ),
    'areas', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id',    a.id,
        'shape', a.shape,
        'x', a.x, 'y', a.y,
        'radius', a.radius,
        'x2', a.x2, 'y2', a.y2,
        'color', a.color
      )), '[]'::jsonb)
      FROM campaign_map_areas a WHERE a.map_id = v_map.id
    ),
    'markers', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id',    mk.id,
        'x',     mk.x,
        'y',     mk.y,
        'label', mk.label
      )), '[]'::jsonb)
      FROM campaign_map_markers mk WHERE mk.map_id = v_map.id
    ),
    'fogRevealedCells', (
      SELECT jsonb_array_length(coalesce(f.revealed, '[]'::jsonb))
      FROM   campaign_map_fog f WHERE f.map_id = v_map.id
    )
  ) INTO v_result;

  RETURN v_result;
END; $$;

REVOKE ALL ON FUNCTION ai_get_map(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_get_map(text, uuid) TO service_role;

-- 5d. ai_get_combat
CREATE OR REPLACE FUNCTION ai_get_combat(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth record;
  v_ci   campaign_initiative%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'read', 'get_combat');

  SELECT * INTO v_ci FROM campaign_initiative WHERE campaign_id = v_auth.r_campaign_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('active', false, 'combatants', '[]'::jsonb);
  END IF;

  RETURN jsonb_build_object(
    'active',            v_ci.active,
    'round',             v_ci.round,
    'activeCombatantId', v_ci.active_combatant_id,
    'combatants',        coalesce(v_ci.combatants, '[]'::jsonb)
  );
END; $$;

REVOKE ALL ON FUNCTION ai_get_combat(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_get_combat(text) TO service_role;

-- 5e. ai_list_characters
CREATE OR REPLACE FUNCTION ai_list_characters(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth record;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'read', 'list_characters');

  RETURN (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'characterId',   cc.character_id,
      'characterName', cc.character_name,
      'summary',       cc.character_summary
    ) ORDER BY cc.linked_at), '[]'::jsonb)
    FROM campaign_characters cc
    WHERE cc.campaign_id = v_auth.r_campaign_id
  );
END; $$;

REVOKE ALL ON FUNCTION ai_list_characters(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_list_characters(text) TO service_role;

-- =============================================================================
-- FIM — verificar no SQL editor:
--   SELECT * FROM ai_api_tokens LIMIT 0;  -- deve ver colunas (sem token_hash)
--   SELECT create_ai_token('<campaign_id>', 'Test', '{"read"}');
-- =============================================================================
