-- RT: enable Postgres Changes for campaign_map_tokens table.
-- Run ONCE in the Supabase SQL editor BEFORE or alongside the write gateway deploy.
-- Reference: PR feat/ai-agent-tokens-write
--
-- Dois passos necessários:
--   1. Publicar a tabela no canal supabase_realtime (idempotente).
--   2. Definir REPLICA IDENTITY FULL — sem isso, o payload de DELETE não carrega
--      old.id nem old.map_id, impedindo filtro e remoção correta no cliente.

-- ── 1. Adicionar à publicação (idempotente) ───────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND tablename = 'campaign_map_tokens'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.campaign_map_tokens;
  END IF;
END $$;

-- ── 2. Replica identity full ─────────────────────────────────────────────────
-- Necessário para que eventos DELETE carreguem old.id e old.map_id.
-- O filtro do subscriber (map_id=eq.<id>) e a remoção local do token dependem
-- de old.map_id e old.id respectivamente. Sem FULL, apenas campos de chave
-- primária aparecem em old.* — porém o filtro server-side precisa do map_id.
ALTER TABLE public.campaign_map_tokens REPLICA IDENTITY FULL;

-- ── Verificação ───────────────────────────────────────────────────────────────
-- Deve retornar uma linha:
SELECT tablename FROM pg_publication_tables
WHERE pubname = 'supabase_realtime'
  AND tablename = 'campaign_map_tokens';
