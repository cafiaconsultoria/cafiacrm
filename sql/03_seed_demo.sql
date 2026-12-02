-- ============================================================================
-- Script 03 (OPCIONAL): Massa de Dados de Teste para Validar o Fluxo 2
-- Execute manualmente somente se desejar testar disparos em ambiente dev:
--   docker exec -i crm-postgres psql -U crm_admin -d crm_whatsapp < sql/03_seed_demo.sql
-- ============================================================================

INSERT INTO leads (nome, telefone, status_funil, tags, valor_estimado)
VALUES
    ('Maria Silva (Teste)', '5511999990001', 'Novo Lead', ARRAY['teste', 'inbound'], 1500.00),
    ('João Santos (Teste)', '5511999990002', 'Qualificado', ARRAY['teste', 'vip'], 3200.00)
ON CONFLICT (telefone) DO NOTHING;

-- Enfileira disparos pendentes usando o template 'reativacao_funil'
INSERT INTO campanhas_disparo (lead_id, template_id, mensagem, status_envio, agendado_para)
SELECT
    l.id,
    t.id,
    REPLACE(t.corpo_mensagem, '{{nome}}', l.nome),
    'pendente',
    NOW()
FROM leads l
CROSS JOIN templates t
WHERE l.telefone IN ('5511999990001', '5511999990002')
  AND t.nome_template = 'reativacao_funil';
