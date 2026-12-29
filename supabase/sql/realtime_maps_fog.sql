-- RT: enable Postgres Changes for campaign_map_fog and campaign_maps tables.
-- Run ONCE in the Supabase SQL editor AFTER ai_agent_maps_fog_write.sql.
-- Reference: PR feat/ai-agent-publish-fog
--
-- Passos necessários:
--   1. Publicar campaign_map_fog na publicação supabase_realtime (idempotente).
--   2. Publicar campaign_maps na publicação supabase_realtime (idempotente).
--
-- Nota: REPLICA IDENTITY FULL NÃO é necessária aqui — só tratamos INSERT/UPDATE
-- (fog rows são upsertadas, nunca deletadas pela aplicação). Tokens usam DELETE
-- e por isso têm REPLICA IDENTITY FULL (realtime_tokens.sql).

-- ── 1. campaign_map_fog (idempotente) ─────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND tablename = 'campaign_map_fog'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.campaign_map_fog;
  END IF;
END $$;

-- ── 2. campaign_maps (idempotente) ────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND tablename = 'campaign_maps'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.campaign_maps;
  END IF;
END $$;

-- ── Verificação ───────────────────────────────────────────────────────────────
-- Deve retornar duas linhas: campaign_map_fog e campaign_maps
SELECT tablename FROM pg_publication_tables
WHERE pubname = 'supabase_realtime'
  AND tablename IN ('campaign_map_fog', 'campaign_maps')
ORDER BY tablename;
