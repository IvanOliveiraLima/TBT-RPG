-- =============================================================================
-- AI Agent Gateway — áreas do mapa: create/update/delete/clear (write)
--
-- Definições canônicas das RPCs de áreas. O passo de aplicação pós-merge é
-- ai_agent_map_areas.sql (mesmas definições, idempotente) — manter os dois
-- em sincronia.
--
-- Espelha src/services/campaign-map-areas.ts: shape circle|square|line|cone,
-- x/y centro ou início, radius = distância (line/cone: comprimento), x2/y2 =
-- ponta (só line/cone; NULL nos demais), color hex (default #E0562D, o mesmo
-- default da UI). clear_areas espelha clearMapAreas da UI.
--
-- Validação em duas camadas: o handler rejeita shape inválido, números não
-- finitos, radius <= 0, x2/y2 fora da regra do shape e cor não-hex antes da
-- RPC; as RPCs repetem tudo e somam o que depende do mapa (coordenadas em
-- [0,width]×[0,height], como os tokens; radius no máximo a diagonal do mapa).
-- update é patch parcial sem shape (como updateMapArea) e revalida a
-- geometria final inteira. Sem INSERT de auditoria — ai_authorize já grava.
-- =============================================================================

-- ── 1. ai_create_area ─────────────────────────────────────────────────────────
-- Cria uma área no mapa. Retorna a área no mesmo formato camelCase de get_map
-- (mais mapId, como nos tokens).

CREATE OR REPLACE FUNCTION ai_create_area(
  p_token_hash text,
  p_map_id     uuid,
  p_shape      text,
  p_x          numeric,
  p_y          numeric,
  p_radius     numeric,
  p_x2         numeric DEFAULT NULL,
  p_y2         numeric DEFAULT NULL,
  p_color      text    DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth  record;
  v_map   campaign_maps%ROWTYPE;
  v_color text;
  v_row   campaign_map_areas%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'create_area');

  SELECT * INTO v_map FROM campaign_maps WHERE id = p_map_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: map not found';
  END IF;
  IF v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: map not in this campaign';
  END IF;

  IF p_shape IS NULL OR p_shape NOT IN ('circle', 'square', 'line', 'cone') THEN
    RAISE EXCEPTION 'TBT_VALIDATION: shape must be circle, square, line or cone';
  END IF;

  -- Coordenadas no espaço do mapa (x em [0,width], y em [0,height]), mesma
  -- regra dos tokens. numeric não admite NaN via JSON; NULL é rejeitado aqui.
  IF p_x IS NULL OR p_y IS NULL
     OR p_x < 0 OR p_x > v_map.width OR p_y < 0 OR p_y > v_map.height THEN
    RAISE EXCEPTION 'TBT_VALIDATION: position out of bounds';
  END IF;

  IF p_radius IS NULL OR p_radius <= 0 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: radius must be > 0';
  END IF;
  IF p_radius > sqrt(v_map.width::numeric * v_map.width + v_map.height::numeric * v_map.height) THEN
    RAISE EXCEPTION 'TBT_VALIDATION: radius must not exceed the map diagonal';
  END IF;

  IF p_shape IN ('line', 'cone') THEN
    IF p_x2 IS NULL OR p_y2 IS NULL THEN
      RAISE EXCEPTION 'TBT_VALIDATION: x2/y2 (tip) required for line/cone';
    END IF;
    IF p_x2 < 0 OR p_x2 > v_map.width OR p_y2 < 0 OR p_y2 > v_map.height THEN
      RAISE EXCEPTION 'TBT_VALIDATION: tip out of bounds';
    END IF;
  ELSIF p_x2 IS NOT NULL OR p_y2 IS NOT NULL THEN
    RAISE EXCEPTION 'TBT_VALIDATION: x2/y2 only apply to line/cone, not %', p_shape;
  END IF;

  v_color := coalesce(p_color, '#E0562D');
  IF v_color !~ '^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$' THEN
    RAISE EXCEPTION 'TBT_VALIDATION: color must be a hex color (#RGB or #RRGGBB)';
  END IF;

  INSERT INTO campaign_map_areas (map_id, shape, x, y, radius, x2, y2, color)
  VALUES (p_map_id, p_shape, p_x, p_y, p_radius, p_x2, p_y2, v_color)
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id',     v_row.id,
    'mapId',  v_row.map_id,
    'shape',  v_row.shape,
    'x',      v_row.x,
    'y',      v_row.y,
    'radius', v_row.radius,
    'x2',     v_row.x2,
    'y2',     v_row.y2,
    'color',  v_row.color
  );
END;
$$;

REVOKE ALL ON FUNCTION ai_create_area(text, uuid, text, numeric, numeric, numeric, numeric, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_create_area(text, uuid, text, numeric, numeric, numeric, numeric, numeric, text) TO service_role;


-- ── 2. ai_update_area ─────────────────────────────────────────────────────────
-- Patch parcial (x, y, radius, x2, y2, color) — sem shape, como updateMapArea
-- na UI. A geometria final (patch aplicado sobre a linha atual) é revalidada
-- inteira: limites do mapa, radius e regras de x2/y2 conforme o shape gravado.

CREATE OR REPLACE FUNCTION ai_update_area(
  p_token_hash text,
  p_area_id    uuid,
  p_patch      jsonb
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth  record;
  v_area  campaign_map_areas%ROWTYPE;
  v_map   campaign_maps%ROWTYPE;
  v_key   text;
  v_x     numeric;
  v_y     numeric;
  v_radius numeric;
  v_x2    numeric;
  v_y2    numeric;
  v_color text;
  v_row   campaign_map_areas%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'update_area');

  IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' OR p_patch = '{}'::jsonb THEN
    RAISE EXCEPTION 'TBT_VALIDATION: patch must be a non-empty object';
  END IF;
  FOR v_key IN SELECT jsonb_object_keys(p_patch) LOOP
    IF v_key NOT IN ('x', 'y', 'radius', 'x2', 'y2', 'color') THEN
      RAISE EXCEPTION 'TBT_VALIDATION: unknown patch field "%" (allowed: x, y, radius, x2, y2, color; shape cannot be changed)', v_key;
    END IF;
  END LOOP;
  FOREACH v_key IN ARRAY ARRAY['x', 'y', 'radius'] LOOP
    IF p_patch ? v_key AND jsonb_typeof(p_patch -> v_key) <> 'number' THEN
      RAISE EXCEPTION 'TBT_VALIDATION: % must be a number', v_key;
    END IF;
  END LOOP;
  FOREACH v_key IN ARRAY ARRAY['x2', 'y2'] LOOP
    IF p_patch ? v_key AND jsonb_typeof(p_patch -> v_key) NOT IN ('number', 'null') THEN
      RAISE EXCEPTION 'TBT_VALIDATION: % must be a number', v_key;
    END IF;
  END LOOP;
  IF p_patch ? 'color' AND jsonb_typeof(p_patch -> 'color') <> 'string' THEN
    RAISE EXCEPTION 'TBT_VALIDATION: color must be a hex color (#RGB or #RRGGBB)';
  END IF;

  -- Travar a linha: o patch é aplicado sobre o estado atual sem corrida.
  SELECT * INTO v_area FROM campaign_map_areas WHERE id = p_area_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: area not found';
  END IF;

  SELECT * INTO v_map FROM campaign_maps WHERE id = v_area.map_id;
  IF NOT FOUND OR v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: area not in this campaign';
  END IF;

  v_x      := CASE WHEN p_patch ? 'x'      THEN (p_patch ->> 'x')::numeric      ELSE v_area.x END;
  v_y      := CASE WHEN p_patch ? 'y'      THEN (p_patch ->> 'y')::numeric      ELSE v_area.y END;
  v_radius := CASE WHEN p_patch ? 'radius' THEN (p_patch ->> 'radius')::numeric ELSE v_area.radius END;
  v_x2     := CASE WHEN p_patch ? 'x2'     THEN (p_patch ->> 'x2')::numeric     ELSE v_area.x2 END;
  v_y2     := CASE WHEN p_patch ? 'y2'     THEN (p_patch ->> 'y2')::numeric     ELSE v_area.y2 END;
  v_color  := CASE WHEN p_patch ? 'color'  THEN p_patch ->> 'color'             ELSE v_area.color END;

  IF v_x < 0 OR v_x > v_map.width OR v_y < 0 OR v_y > v_map.height THEN
    RAISE EXCEPTION 'TBT_VALIDATION: position out of bounds';
  END IF;
  IF v_radius <= 0 THEN
    RAISE EXCEPTION 'TBT_VALIDATION: radius must be > 0';
  END IF;
  IF v_radius > sqrt(v_map.width::numeric * v_map.width + v_map.height::numeric * v_map.height) THEN
    RAISE EXCEPTION 'TBT_VALIDATION: radius must not exceed the map diagonal';
  END IF;
  IF v_area.shape IN ('line', 'cone') THEN
    IF v_x2 IS NULL OR v_y2 IS NULL THEN
      RAISE EXCEPTION 'TBT_VALIDATION: x2/y2 (tip) required for line/cone';
    END IF;
    IF v_x2 < 0 OR v_x2 > v_map.width OR v_y2 < 0 OR v_y2 > v_map.height THEN
      RAISE EXCEPTION 'TBT_VALIDATION: tip out of bounds';
    END IF;
  ELSIF v_x2 IS NOT NULL OR v_y2 IS NOT NULL THEN
    RAISE EXCEPTION 'TBT_VALIDATION: x2/y2 only apply to line/cone, not %', v_area.shape;
  END IF;
  IF v_color !~ '^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$' THEN
    RAISE EXCEPTION 'TBT_VALIDATION: color must be a hex color (#RGB or #RRGGBB)';
  END IF;

  UPDATE campaign_map_areas
     SET x = v_x, y = v_y, radius = v_radius, x2 = v_x2, y2 = v_y2, color = v_color
   WHERE id = p_area_id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id',     v_row.id,
    'mapId',  v_row.map_id,
    'shape',  v_row.shape,
    'x',      v_row.x,
    'y',      v_row.y,
    'radius', v_row.radius,
    'x2',     v_row.x2,
    'y2',     v_row.y2,
    'color',  v_row.color
  );
END;
$$;

REVOKE ALL ON FUNCTION ai_update_area(text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_update_area(text, uuid, jsonb) TO service_role;


-- ── 3. ai_delete_area ─────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION ai_delete_area(
  p_token_hash text,
  p_area_id    uuid
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth record;
  v_area campaign_map_areas%ROWTYPE;
  v_map  campaign_maps%ROWTYPE;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'delete_area');

  SELECT * INTO v_area FROM campaign_map_areas WHERE id = p_area_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: area not found';
  END IF;

  SELECT * INTO v_map FROM campaign_maps WHERE id = v_area.map_id;
  IF NOT FOUND OR v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: area not in this campaign';
  END IF;

  DELETE FROM campaign_map_areas WHERE id = p_area_id;

  RETURN jsonb_build_object('deleted', true, 'id', p_area_id, 'mapId', v_area.map_id);
END;
$$;

REVOKE ALL ON FUNCTION ai_delete_area(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_delete_area(text, uuid) TO service_role;


-- ── 4. ai_clear_areas ─────────────────────────────────────────────────────────
-- Espelha clearMapAreas da UI: apaga todas as áreas do mapa de uma vez.

CREATE OR REPLACE FUNCTION ai_clear_areas(
  p_token_hash text,
  p_map_id     uuid
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth  record;
  v_map   campaign_maps%ROWTYPE;
  v_count int;
BEGIN
  SELECT * INTO v_auth FROM ai_authorize(p_token_hash, 'write', 'clear_areas');

  SELECT * INTO v_map FROM campaign_maps WHERE id = p_map_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TBT_NOT_FOUND: map not found';
  END IF;
  IF v_map.campaign_id <> v_auth.r_campaign_id THEN
    RAISE EXCEPTION 'TBT_FORBIDDEN: map not in this campaign';
  END IF;

  DELETE FROM campaign_map_areas WHERE map_id = p_map_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN jsonb_build_object('mapId', p_map_id, 'deletedCount', v_count);
END;
$$;

REVOKE ALL ON FUNCTION ai_clear_areas(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_clear_areas(text, uuid) TO service_role;
