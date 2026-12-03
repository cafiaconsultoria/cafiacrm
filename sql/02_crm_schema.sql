-- ============================================================================
-- Script 02: Modelagem Relacional do CRM WhatsApp (Kanban + Disparos)
-- ============================================================================
-- Conecta automaticamente no banco "crm_whatsapp" durante o init do container
\connect crm_whatsapp;

-- Extensão útil para buscas insensíveis a acento/caixa (opcional)
CREATE EXTENSION IF NOT EXISTS unaccent;

-- ----------------------------------------------------------------------------
-- Função de gatilho para atualizar "atualizado_em" automaticamente
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_set_atualizado_em()
RETURNS TRIGGER AS $$
BEGIN
    NEW.atualizado_em = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- 1. Tabela: leads
-- Representa cada contato no funil Kanban do CRM.
-- Cada valor de "status_funil" corresponde a uma coluna do quadro Kanban.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS leads (
    id                SERIAL PRIMARY KEY,
    nome              VARCHAR(150) NOT NULL DEFAULT 'Sem Nome',
    -- Telefone padronizado somente dígitos com DDI+DDD (ex: 5511999998888)
    telefone          VARCHAR(30)  NOT NULL UNIQUE,
    -- Coluna do Kanban no CRM
    status_funil      VARCHAR(50)  NOT NULL DEFAULT 'Novo Lead'
                      CHECK (status_funil IN (
                          'Novo Lead',
                          'Em Atendimento',
                          'Qualificado',
                          'Proposta Enviada',
                          'Fechado',
                          'Perdido'
                      )),
    data_criacao      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    tags              TEXT[]       NOT NULL DEFAULT '{}',

    -- Campos operacionais complementares para o CRM
    valor_estimado    NUMERIC(12,2) DEFAULT 0.00,
    notas             TEXT,
    ultima_interacao  TIMESTAMPTZ,
    atualizado_em     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_leads_status_funil ON leads (status_funil);
CREATE INDEX IF NOT EXISTS idx_leads_tags_gin     ON leads USING GIN (tags);
CREATE INDEX IF NOT EXISTS idx_leads_criacao      ON leads (data_criacao DESC);

DROP TRIGGER IF EXISTS trg_leads_atualizado_em ON leads;
CREATE TRIGGER trg_leads_atualizado_em
    BEFORE UPDATE ON leads
    FOR EACH ROW
    EXECUTE FUNCTION fn_set_atualizado_em();

-- ----------------------------------------------------------------------------
-- 2. Tabela: templates
-- Armazena modelos reutilizáveis de mensagens com placeholders ({{nome}}, etc.)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS templates (
    id              SERIAL PRIMARY KEY,
    nome_template   VARCHAR(100) NOT NULL UNIQUE,
    corpo_mensagem  TEXT         NOT NULL,
    -- Lista JSON das variáveis esperadas no corpo (ex: ["nome", "produto"])
    variaveis       JSONB        NOT NULL DEFAULT '[]'::jsonb,
    ativo           BOOLEAN      NOT NULL DEFAULT TRUE,
    criado_em       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 3. Tabela: campanhas_disparo
-- Fila de mensagens agendadas/pendentes para disparo ativo via n8n
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS campanhas_disparo (
    id             SERIAL PRIMARY KEY,
    lead_id        INTEGER      NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    template_id    INTEGER      REFERENCES templates(id) ON DELETE SET NULL,
    mensagem       TEXT         NOT NULL,
    status_envio   VARCHAR(20)  NOT NULL DEFAULT 'pendente'
                   CHECK (status_envio IN (
                       'pendente',
                       'processando',
                       'enviado',
                       'erro',
                       'cancelado'
                   )),
    agendado_para  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    enviado_em     TIMESTAMPTZ,

    -- Controle de retentativas e auditoria de falhas
    tentativas     INTEGER      NOT NULL DEFAULT 0,
    erro_detalhe   TEXT,
    criado_em      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Índice otimizado para a consulta de polling do Fluxo 2 no n8n
CREATE INDEX IF NOT EXISTS idx_campanhas_fila_ativa
    ON campanhas_disparo (status_envio, agendado_para ASC, id ASC)
    WHERE status_envio = 'pendente';

CREATE INDEX IF NOT EXISTS idx_campanhas_lead_id
    ON campanhas_disparo (lead_id);

-- ----------------------------------------------------------------------------
-- 4. Tabela complementar: historico_mensagens
-- Registra mensagens recebidas (inbound) e enviadas (outbound) por lead
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS historico_mensagens (
    id              SERIAL PRIMARY KEY,
    lead_id         INTEGER      NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    direcao         VARCHAR(10)  NOT NULL CHECK (direcao IN ('inbound', 'outbound')),
    conteudo        TEXT         NOT NULL,
    message_id_wa   VARCHAR(120),
    criado_em       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_historico_lead_data
    ON historico_mensagens (lead_id, criado_em DESC);

-- ----------------------------------------------------------------------------
-- 5. Tabelas de Autenticação, Tipos de Acesso e Identidade Visual
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS usuarios (
    id         SERIAL PRIMARY KEY,
    nome       VARCHAR(120) NOT NULL,
    email      VARCHAR(160) NOT NULL UNIQUE,
    senha_hash TEXT         NOT NULL,
    role       VARCHAR(20)  NOT NULL DEFAULT 'atendente'
               CHECK (role IN ('admin', 'gestor', 'atendente')),
    ativo      BOOLEAN      NOT NULL DEFAULT TRUE,
    criado_em  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS configuracoes_crm (
    id            INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    nome_crm      VARCHAR(120) NOT NULL DEFAULT 'CafiaCRM Kanban',
    subtitulo_crm VARCHAR(180) NOT NULL DEFAULT 'Evolution API v2 + n8n + PostgreSQL',
    logo_url      TEXT,
    atualizado_em TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

INSERT INTO configuracoes_crm (id, nome_crm, subtitulo_crm)
VALUES (1, 'CafiaCRM Kanban', 'Evolution API v2 + n8n + PostgreSQL')
ON CONFLICT (id) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 5. Views para Visualização Kanban e Relatórios de Disparo
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW vw_kanban_funil AS
SELECT
    status_funil,
    COUNT(*)                         AS total_leads,
    COALESCE(SUM(valor_estimado), 0) AS valor_total_pipeline,
    MAX(ultima_interacao)            AS ultima_atividade
FROM leads
GROUP BY status_funil
ORDER BY CASE status_funil
    WHEN 'Novo Lead'        THEN 1
    WHEN 'Em Atendimento'   THEN 2
    WHEN 'Qualificado'      THEN 3
    WHEN 'Proposta Enviada' THEN 4
    WHEN 'Fechado'          THEN 5
    WHEN 'Perdido'          THEN 6
    ELSE 99
END;

CREATE OR REPLACE VIEW vw_resumo_disparos AS
SELECT
    status_envio,
    COUNT(*) AS quantidade,
    MIN(agendado_para) AS proximo_agendamento,
    MAX(enviado_em)    AS ultimo_envio
FROM campanhas_disparo
GROUP BY status_envio;

-- ----------------------------------------------------------------------------
-- 6. Dados Iniciais (Templates de Exemplo)
-- ----------------------------------------------------------------------------
INSERT INTO templates (nome_template, corpo_mensagem, variaveis)
VALUES
    (
        'boas_vindas_inbound',
        'Olá {{nome}}! 👋 Recebemos sua mensagem e já registramos seu atendimento. Em instantes um consultor falará com você!',
        '["nome"]'::jsonb
    ),
    (
        'reativacao_funil',
        'Oi {{nome}}, tudo bem? Passando para saber se ainda faz sentido conversarmos sobre a nossa proposta. Posso te ajudar com alguma dúvida?',
        '["nome"]'::jsonb
    ),
    (
        'confirmacao_proposta',
        'Olá {{nome}}, enviamos sua proposta comercial! Assim que puder dar uma olhada, me avise por aqui para alinharmos os próximos passos.',
        '["nome"]'::jsonb
    )
ON CONFLICT (nome_template) DO NOTHING;
