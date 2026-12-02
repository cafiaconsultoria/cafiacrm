# CafiaCRM — CRM Kanban WhatsApp (Docker + Evolution API v2 + n8n + PostgreSQL)

Solução completa de **CRM em formato Kanban** com captura automática de leads e disparos ativos em massa via WhatsApp, operando em containers Docker isolados e interligados.

---

## 1. Arquitetura Técnica

```mermaid
flowchart LR
    WA["WhatsApp (Cliente)"] <-->|Sessão Baileys / QR Code| EVO["Evolution API v2 (:8080)"]
    EVO -->|POST Webhook messages.upsert| N8N["n8n Orquestrador (:5678)"]
    N8N -->|Rate Limit 15-45s + sendText| EVO
    N8N <-->|Leitura / Escrita CRM| PG[("PostgreSQL 16 (:5432)\ncrm_whatsapp | evolution | n8n")]
    EVO <-->|Sessões & Cache| REDIS[("Redis 7")]
    EVO -->|Estado Interno| PG
    UI["CRM Kanban Web (:3000)"] <-->|Drag & Drop / Chat / Campanha| PG
    UI -->|Envio Direto sendText| EVO
```

### Componentes do Stack
1. **`crm-postgres` (`postgres:16-alpine`)**: Instância única hospedando 3 bancos isolados (`crm_whatsapp`, `evolution`, `n8n`). Na primeira inicialização, executa automaticamente `sql/01_init_databases.sql` e `sql/02_crm_schema.sql`.
2. **`crm-redis` (`redis:7-alpine`)**: Cache e gerenciamento de filas da Evolution API v2.
3. **`crm-evolution-api` (`evoapicloud/evolution-api:v2.2.2`)**: Gateway WhatsApp responsável pela sessão (QR Code), escuta de eventos (`MESSAGES_UPSERT`) e disparo via API REST (`POST /message/sendText/{instance}`).
4. **`crm-n8n` (`n8nio/n8n:latest`)**: Orquestrador dos fluxos de entrada (Webhook → criação de lead + auto-resposta) e saída (leitura da fila `campanhas_disparo` → *Loop Over Items* + *Wait* aleatório de 15–45s → atualização de status).
5. **`crm-kanban-ui` (`./kanban-app`)**: Interface visual Kanban (colunas *Novo Lead*, *Em Atendimento*, *Qualificado*, *Proposta Enviada*, *Fechado*, *Perdido*) com Drag & Drop, histórico de conversas WhatsApp, envio direto e enfileiramento de campanhas para o n8n.

---

## 2. Estrutura de Arquivos

```text
Cafiacrm/
├── .env                          # Variáveis locais (altere antes de ir para produção)
├── .env.example                  # Modelo de variáveis de ambiente
├── docker-compose.yml            # Orquestração completa dos 5 containers
├── sql/
│   ├── 01_init_databases.sql     # Criação dos bancos evolution, n8n e crm_whatsapp
│   ├── 02_crm_schema.sql         # Tabelas leads, templates, campanhas_disparo, historico_mensagens + views
│   └── 03_seed_demo.sql          # Massa opcional de teste para Fluxo 2
├── n8n/
│   └── workflows/
│       ├── 01_inbound_webhook_leads.json
│       └── 02_disparo_massa_rate_limit.json
└── kanban-app/
    ├── Dockerfile
    ├── package.json
    ├── server.js                 # API REST Express + integração Postgres/Evolution
    └── public/                   # Frontend Kanban Drag & Drop + Chat WhatsApp
```

---

## 3. Passo a Passo de Implantação

### Passo 1 — Revisar Variáveis de Ambiente
Edite o arquivo `.env` (ou copie `.env.example` para `.env`) definindo senhas fortes, sua `N8N_ENCRYPTION_KEY` (64 chars hex) e sua `EVOLUTION_API_KEY`.

### Passo 2 — Subir os Containers
```bash
docker compose up -d --build
```
Aguarde os containers ficarem saudáveis:
```bash
docker compose ps
```

### Passo 3 — Criar Instância na Evolution API e Ler QR Code
Crie a instância com o mesmo nome definido em `EVOLUTION_INSTANCE` (padrão: `crm-principal`):

```bash
curl -X POST http://localhost:8080/instance/create \
  -H "Content-Type: application/json" \
  -H "apikey: evo_crm_secret_key_dev_2026" \
  -d '{
    "instanceName": "crm-principal",
    "qrcode": true,
    "integration": "WHATSAPP-BAILEYS"
  }'
```

O retorno conterá o QR Code (ou abra o Manager da Evolution em `http://localhost:8080/manager` para escanear pelo WhatsApp).
> O `WEBHOOK_GLOBAL_URL=http://n8n:5678/webhook/whatsapp-inbound` já está pré-configurado no `docker-compose.yml`, então todas as instâncias enviam automaticamente eventos `MESSAGES_UPSERT` para o n8n pela rede interna Docker.

### Passo 4 — Configurar Credencial e Importar Fluxos no n8n
1. Acesse o n8n em `http://localhost:5678` e crie sua conta inicial.
2. Vá em **Credentials → Add Credential → Postgres** e configure:
   - **Host:** `postgres`
   - **Database:** `crm_whatsapp`
   - **User:** valor de `POSTGRES_USER` (padrão: `crm_admin`)
   - **Password:** valor de `POSTGRES_PASSWORD`
   - **Port:** `5432`
3. Importe os dois arquivos em **Workflows → Import from File**:
   - `n8n/workflows/01_inbound_webhook_leads.json`
   - `n8n/workflows/02_disparo_massa_rate_limit.json`
4. Em cada nó Postgres dos dois fluxos, selecione a credencial **Postgres CRM** criada no passo 2.
5. **Ative** (`Active = ON`) ambos os fluxos!

### Passo 5 — Acessar o CRM Kanban
Abra `http://localhost:3000`:
- Novas mensagens recebidas no WhatsApp criarão automaticamente um card na coluna **Novo Lead** (via Fluxo 1 do n8n) e receberão a auto-resposta de boas-vindas.
- Arraste os cards entre as colunas do funil para atualizar `status_funil` no PostgreSQL.
- Clique em um card para visualizar o histórico do WhatsApp, editar notas/valor/tags ou enviar mensagem direta.
- Clique em **Disparar Campanha** para enfileirar mensagens por coluna do Kanban; o Fluxo 2 do n8n processará a fila com **delay aleatório de 15 a 45 segundos** por lead.

---

## 4. Teste Rápido da Fila de Disparos (Opcional)
Para inserir 2 leads de teste e 2 disparos pendentes no banco:
```bash
docker exec -i crm-postgres psql -U crm_admin -d crm_whatsapp < sql/03_seed_demo.sql
```
Depois, abra o Fluxo 2 no n8n e clique em **Test Workflow** (ou aguarde 1 minuto pelo *Schedule Trigger*) — acompanhe os status mudando de `pendente` → `processando` → `enviado` no modal **Fila de Disparos** do Kanban.
