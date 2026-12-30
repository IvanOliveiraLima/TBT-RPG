-- =============================================================================
-- AI Agent Gateway — limpeza de tokens revogados
-- Aplicar no SQL editor do Supabase. Idempotente. Sem deploy de função.
--
-- Complementa trim_ai_audit_log (que limpa a auditoria em 90 dias).
-- ai_api_audit_log.token_id tem ON DELETE SET NULL, então apagar tokens
-- revogados não quebra a auditoria (o histórico fica; perde só o vínculo).
--
-- Tokens de campanhas/usuários apagados já somem por ON DELETE CASCADE
-- (campaign_id/user_id). Esta rotina cobre só os revogados que ficaram.
-- =============================================================================

-- Retenção 90 dias — rotina semanal via pg_cron (idempotente: remove antes de reagendar)
SELECT cron.unschedule('trim_ai_revoked_tokens')
  WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'trim_ai_revoked_tokens');

SELECT cron.schedule(
  'trim_ai_revoked_tokens',
  '30 3 * * 0',  -- domingo 3h30 (escalonado do trim_ai_audit_log, que roda às 3h)
  $$DELETE FROM ai_api_tokens
     WHERE revoked_at IS NOT NULL
       AND revoked_at < now() - interval '90 days'$$
);

-- Verificação (executar separadamente após agendar):
-- SELECT jobname, schedule FROM cron.job WHERE jobname = 'trim_ai_revoked_tokens';
