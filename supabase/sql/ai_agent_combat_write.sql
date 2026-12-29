-- =============================================================================
-- AI Agent Gateway — Fatia 3: combate / iniciativa
-- Applied manually in the Supabase SQL editor AFTER ai_agent_maps_fog_write.sql.
-- Reference: PR feat/ai-agent-combat
--
-- ORDEM DE APLICAÇÃO:
--   1. Cole e execute o bloco inteiro (não execute linha a linha).
--   2. Depois: redeploy da Edge Function ai-gateway.
--
-- NÃO há novo SQL de realtime (o poll de 5s do tracker já cobre tudo).
-- =============================================================================

-- ── ai_set_initiative — setter validado do tracker de combate ─────────────────
--
-- Fluxo esperado pelo handler (Edge Function):
--   1. handler chama ai_get_combat  → grava 1 linha de auditoria (read/get_combat)
--   2. handler aplica função de domínio em TS (startCombat / nextTurn / …)
--   3. handler chama ai_set_initiative(hash, '<op>', tracker_novo)
--      → ai_authorize grava 1 linha de auditoria (write/<op>)
--
-- As duas linhas de auditoria por operação são LEGÍTIMAS (op de leitura + de escrita)
-- e não são o bug de auditoria dupla da Fatia 1 (que era 2 writes para 1 op).
-- Esta RPC NÃO insere auditoria própria.
--
-- SECURITY DEFINER: executa com privilégios do owner, sem ativar RLS.
-- campaign_id sempre vem do token (via ai_authorize), nunca do corpo da requisição.
CREATE OR REPLACE FUNCTION ai_set_initiative(
  p_token_hash text,
  p_op         text,
  p_tracker    jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth        record;
  v_combatants  jsonb;
  v_round       int;
  v_active      boolean;
  v_active_id   text;
BEGIN
  -- Autorizar (grava auditoria com p_op como tool — granularidade por operação)
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', p_op);

  -- ── Validar estrutura do tracker ─────────────────────────────────────────────

  -- combatants deve ser array jsonb
  v_combatants := coalesce(p_tracker->'combatants', '[]'::jsonb);
  IF jsonb_typeof(v_combatants) <> 'array' THEN
    RAISE EXCEPTION 'TBT_VALIDATION: combatants must be an array';
  END IF;

  -- round deve ser inteiro >= 1
  BEGIN
    v_round := coalesce((p_tracker->>'round')::int, 1);
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'TBT_VALIDATION: round must be an integer';
  END;
  IF v_round < 1 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: round must be >= 1';
  END IF;

  -- active deve ser boolean
  BEGIN
    v_active := coalesce((p_tracker->>'active')::boolean, false);
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'TBT_VALIDATION: active must be a boolean';
  END;

  -- activeCombatantId: null ou id presente em combatants
  v_active_id := nullif(p_tracker->>'activeCombatantId', '');
  IF v_active_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_combatants) c
      WHERE c->>'id' = v_active_id
    ) THEN
      RAISE EXCEPTION 'TBT_VALIDATION: activeCombatantId not found in combatants';
    END IF;
  END IF;

  -- ── Upsert no campaign_initiative ────────────────────────────────────────────
  INSERT INTO campaign_initiative (campaign_id, combatants, active_combatant_id, round, active, updated_at)
  VALUES (
    v_auth.r_campaign_id,
    v_combatants,
    v_active_id,
    v_round,
    v_active,
    now()
  )
  ON CONFLICT (campaign_id) DO UPDATE
    SET combatants          = EXCLUDED.combatants,
        active_combatant_id = EXCLUDED.active_combatant_id,
        round               = EXCLUDED.round,
        active              = EXCLUDED.active,
        updated_at          = now();

  -- ── Retornar tracker salvo no mesmo shape de ai_get_combat ───────────────────
  RETURN jsonb_build_object(
    'active',            v_active,
    'round',             v_round,
    'activeCombatantId', v_active_id,
    'combatants',        v_combatants
  );
END; $$;

REVOKE ALL ON FUNCTION ai_set_initiative(text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_set_initiative(text, text, jsonb) TO service_role;

-- =============================================================================
-- FIM — verificar no SQL editor (após deploy da Edge Function):
--
--   Exemplo com token de escrita:
--   curl -X POST $BASE/mcp \
--     -H "Authorization: Bearer $TOKEN" \
--     -H "Content-Type: application/json" \
--     -d '{"jsonrpc":"2.0","method":"tools/call",
--           "params":{"name":"add_combatant",
--                     "arguments":{"name":"Goblin","initiative":14,
--                                  "hp_current":7,"hp_max":7}},
--           "id":1}'
-- =============================================================================
