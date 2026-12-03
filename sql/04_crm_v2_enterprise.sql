-- ============================================================================
-- Script 04: Evolução Enterprise do CRM (Pipedrive / HubSpot / Kommo)
-- Compatível com a base existente (preserva leads, templates, campanhas_disparo,
-- historico_mensagens, usuarios e configuracoes_crm para não quebrar o n8n).
-- ============================================================================
\connect crm_whatsapp;

-- ----------------------------------------------------------------------------
-- 1. RBAC & Auditoria (Módulo 6)
-- ----------------------------------------------------------------------------
ALTER TABLE usuarios DROP CONSTRAINT IF EXISTS usuarios_role_check;
ALTER TABLE usuarios
    ADD CONSTRAINT usuarios_role_check
    CHECK (role IN ('admin', 'gestor', 'vendedor', 'atendente'));

ALTER TABLE usuarios
    ADD COLUMN IF NOT EXISTS ver_todos_negocios BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS auditoria_logs (
    id               BIGSERIAL PRIMARY KEY,
    usuario_id       INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
    entidade         VARCHAR(50) NOT NULL,
    entidade_id      INTEGER NOT NULL,
    acao             VARCHAR(40) NOT NULL, -- 'create', 'update', 'delete', 'stage_change', 'owner_change'
    dados_anteriores JSONB,
    dados_novos      JSONB,
    criado_em        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auditoria_entidade ON auditoria_logs (entidade, entidade_id, criado_em DESC);

-- ----------------------------------------------------------------------------
-- 2. Múltiplos Funis, Etapas com Probabilidade/Rotting e Motivos de Perda (Módulo 1)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pipelines (
    id         SERIAL PRIMARY KEY,
    nome       VARCHAR(120) NOT NULL UNIQUE,
    descricao  TEXT,
    padrao     BOOLEAN NOT NULL DEFAULT FALSE,
    ativo      BOOLEAN NOT NULL DEFAULT TRUE,
    criado_em  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pipeline_etapas (
    id                SERIAL PRIMARY KEY,
    pipeline_id       INTEGER NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
    nome              VARCHAR(80) NOT NULL,
    ordem             INTEGER NOT NULL DEFAULT 1,
    probabilidade_pct INTEGER NOT NULL DEFAULT 0 CHECK (probabilidade_pct BETWEEN 0 AND 100),
    cor_hex           VARCHAR(16) NOT NULL DEFAULT '#2563eb',
    rotting_horas     INTEGER NOT NULL DEFAULT 72, -- Tempo máximo antes de alertar estagnação
    tipo              VARCHAR(20) NOT NULL DEFAULT 'aberto' CHECK (tipo IN ('aberto', 'ganho', 'perdido')),
    UNIQUE (pipeline_id, nome)
);

CREATE TABLE IF NOT EXISTS motivos_perda (
    id     SERIAL PRIMARY KEY,
    nome   VARCHAR(120) NOT NULL UNIQUE,
    ativo  BOOLEAN NOT NULL DEFAULT TRUE
);

INSERT INTO pipelines (nome, descricao, padrao)
VALUES ('Funil Comercial Padrão', 'Pipeline principal de vendas B2B/WhatsApp', TRUE)
ON CONFLICT (nome) DO NOTHING;

INSERT INTO pipeline_etapas (pipeline_id, nome, ordem, probabilidade_pct, cor_hex, rotting_horas, tipo)
SELECT p.id, e.nome, e.ordem, e.prob, e.cor, e.rotting, e.tipo
FROM pipelines p
CROSS JOIN (VALUES
    ('Novo Lead',        1,  10, '#2563eb',  24, 'aberto'),
    ('Em Atendimento',   2,  25, '#0ea5e9',  48, 'aberto'),
    ('Qualificado',      3,  50, '#8b5cf6',  72, 'aberto'),
    ('Proposta Enviada', 4,  75, '#f59e0b',  96, 'aberto'),
    ('Fechado',          5, 100, '#16a34a',   0, 'ganho'),
    ('Perdido',          6,   0, '#dc2626',   0, 'perdido')
) AS e(nome, ordem, prob, cor, rotting, tipo)
WHERE p.nome = 'Funil Comercial Padrão'
ON CONFLICT (pipeline_id, nome) DO NOTHING;

INSERT INTO motivos_perda (nome)
VALUES ('Preço'), ('Concorrência'), ('Sem orçamento'), ('Sem resposta'), ('Timing / Sem urgência')
ON CONFLICT (nome) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 3. Entidades: Empresas, Contatos, Negócios, Tags e Campos Personalizados (Módulo 2)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS empresas (
    id            SERIAL PRIMARY KEY,
    nome_fantasia VARCHAR(160) NOT NULL,
    razao_social  VARCHAR(180),
    cnpj          VARCHAR(20) UNIQUE,
    segmento      VARCHAR(100),
    site          VARCHAR(200),
    telefone      VARCHAR(30),
    email         VARCHAR(160),
    criado_em     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS contatos (
    id              SERIAL PRIMARY KEY,
    empresa_id      INTEGER REFERENCES empresas(id) ON DELETE SET NULL,
    proprietario_id INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
    nome            VARCHAR(150) NOT NULL,
    telefone        VARCHAR(30) UNIQUE,
    email           VARCHAR(160) UNIQUE,
    cargo           VARCHAR(100),
    origem          VARCHAR(80) DEFAULT 'WhatsApp',
    criado_em       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    atualizado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS negocios (
    id                      SERIAL PRIMARY KEY,
    titulo                  VARCHAR(180) NOT NULL,
    pipeline_id             INTEGER NOT NULL REFERENCES pipelines(id) ON DELETE RESTRICT,
    etapa_id                INTEGER NOT NULL REFERENCES pipeline_etapas(id) ON DELETE RESTRICT,
    contato_id              INTEGER REFERENCES contatos(id) ON DELETE SET NULL,
    empresa_id              INTEGER REFERENCES empresas(id) ON DELETE SET NULL,
    proprietario_id         INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
    valor                   NUMERIC(14,2) NOT NULL DEFAULT 0.00,
    moeda                   VARCHAR(10) NOT NULL DEFAULT 'BRL',
    status                  VARCHAR(20) NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto', 'ganho', 'perdido')),
    motivo_perda_id         INTEGER REFERENCES motivos_perda(id) ON DELETE SET NULL,
    motivo_perda_obs        TEXT,
    data_fechamento_prevista DATE,
    etapa_alterada_em       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    fechado_em              TIMESTAMPTZ,
    criado_em               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    atualizado_em           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_negocios_pipeline_etapa ON negocios (pipeline_id, etapa_id, status);
CREATE INDEX IF NOT EXISTS idx_negocios_proprietario   ON negocios (proprietario_id);

CREATE TABLE IF NOT EXISTS tags (
    id      SERIAL PRIMARY KEY,
    nome    VARCHAR(60) NOT NULL UNIQUE,
    cor_hex VARCHAR(16) NOT NULL DEFAULT '#64748b'
);

CREATE TABLE IF NOT EXISTS negocio_tags (
    negocio_id INTEGER NOT NULL REFERENCES negocios(id) ON DELETE CASCADE,
    tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (negocio_id, tag_id)
);

CREATE TABLE IF NOT EXISTS contato_tags (
    contato_id INTEGER NOT NULL REFERENCES contatos(id) ON DELETE CASCADE,
    tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (contato_id, tag_id)
);

CREATE TABLE IF NOT EXISTS campos_personalizados (
    id          SERIAL PRIMARY KEY,
    entidade    VARCHAR(20) NOT NULL CHECK (entidade IN ('contato', 'empresa', 'negocio')),
    nome        VARCHAR(100) NOT NULL,
    chave       VARCHAR(80) NOT NULL,
    tipo        VARCHAR(20) NOT NULL CHECK (tipo IN ('texto', 'numero', 'selecao', 'data', 'moeda')),
    opcoes      JSONB NOT NULL DEFAULT '[]'::jsonb,
    obrigatorio BOOLEAN NOT NULL DEFAULT FALSE,
    ativo       BOOLEAN NOT NULL DEFAULT TRUE,
    UNIQUE (entidade, chave)
);

CREATE TABLE IF NOT EXISTS valores_campos_personalizados (
    id           SERIAL PRIMARY KEY,
    campo_id     INTEGER NOT NULL REFERENCES campos_personalizados(id) ON DELETE CASCADE,
    entidade_id  INTEGER NOT NULL,
    valor_texto  TEXT,
    valor_numero NUMERIC(14,4),
    valor_data   TIMESTAMPTZ,
    UNIQUE (campo_id, entidade_id)
);

-- ----------------------------------------------------------------------------
-- 4. Motor de Atividades e Timeline 360º (Módulo 3)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS atividades (
    id             SERIAL PRIMARY KEY,
    negocio_id     INTEGER REFERENCES negocios(id) ON DELETE CASCADE,
    contato_id     INTEGER REFERENCES contatos(id) ON DELETE CASCADE,
    responsavel_id INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
    tipo           VARCHAR(20) NOT NULL CHECK (tipo IN ('ligacao', 'reuniao', 'email', 'whatsapp', 'tarefa')),
    titulo         VARCHAR(180) NOT NULL,
    descricao      TEXT,
    agendada_para  TIMESTAMPTZ NOT NULL,
    concluida      BOOLEAN NOT NULL DEFAULT FALSE,
    concluida_em   TIMESTAMPTZ,
    criado_em      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_atividades_negocio ON atividades (negocio_id, concluida, agendada_para);

CREATE TABLE IF NOT EXISTS timeline_eventos (
    id          BIGSERIAL PRIMARY KEY,
    negocio_id  INTEGER REFERENCES negocios(id) ON DELETE CASCADE,
    contato_id  INTEGER REFERENCES contatos(id) ON DELETE CASCADE,
    usuario_id  INTEGER REFERENCES usuarios(id) ON DELETE SET NULL,
    tipo_evento VARCHAR(50) NOT NULL, -- 'deal_created', 'stage_changed', 'note', 'activity_done', 'whatsapp_msg'
    descricao   TEXT NOT NULL,
    metadados   JSONB NOT NULL DEFAULT '{}'::jsonb,
    criado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_timeline_negocio ON timeline_eventos (negocio_id, criado_em DESC);

-- ----------------------------------------------------------------------------
-- 5. Omnichannel & Webhooks de Saída (Módulo 4)
-- ----------------------------------------------------------------------------
ALTER TABLE historico_mensagens
    ADD COLUMN IF NOT EXISTS contato_id INTEGER REFERENCES contatos(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS negocio_id INTEGER REFERENCES negocios(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS webhooks_saida (
    id        SERIAL PRIMARY KEY,
    nome      VARCHAR(120) NOT NULL,
    url       TEXT NOT NULL,
    eventos   TEXT[] NOT NULL DEFAULT '{}', -- ex: {'deal.created','deal.stage_changed','deal.won','deal.lost','activity.overdue'}
    secret    VARCHAR(120),
    ativo     BOOLEAN NOT NULL DEFAULT TRUE,
    criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS webhooks_logs (
    id          BIGSERIAL PRIMARY KEY,
    webhook_id  INTEGER NOT NULL REFERENCES webhooks_saida(id) ON DELETE CASCADE,
    evento      VARCHAR(60) NOT NULL,
    payload     JSONB NOT NULL,
    status_http INTEGER,
    resposta    TEXT,
    criado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 6. Views de BI Comercial (Módulo 5)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW vw_forecast_pipeline AS
SELECT
    p.id AS pipeline_id,
    p.nome AS pipeline_nome,
    e.id AS etapa_id,
    e.nome AS etapa_nome,
    e.ordem,
    e.probabilidade_pct,
    COUNT(n.id) AS total_negocios,
    COALESCE(SUM(n.valor), 0) AS valor_total,
    COALESCE(SUM(n.valor * (e.probabilidade_pct / 100.0)), 0) AS valor_ponderado
FROM pipelines p
INNER JOIN pipeline_etapas e ON e.pipeline_id = p.id
LEFT JOIN negocios n ON n.etapa_id = e.id AND n.status = 'aberto'
GROUP BY p.id, p.nome, e.id, e.nome, e.ordem, e.probabilidade_pct
ORDER BY p.id, e.ordem;

CREATE OR REPLACE VIEW vw_produtividade_vendedores AS
SELECT
    u.id AS usuario_id,
    u.nome AS vendedor,
    COUNT(DISTINCT n.id) FILTER (WHERE n.status = 'ganho') AS vendas_ganhas,
    COALESCE(SUM(n.valor) FILTER (WHERE n.status = 'ganho'), 0) AS receita_ganha,
    COUNT(DISTINCT n.id) FILTER (WHERE n.status = 'perdido') AS vendas_perdidas,
    COUNT(DISTINCT a.id) FILTER (WHERE a.concluida = TRUE) AS atividades_concluidas
FROM usuarios u
LEFT JOIN negocios n ON n.proprietario_id = u.id
LEFT JOIN atividades a ON a.responsavel_id = u.id
GROUP BY u.id, u.nome;
