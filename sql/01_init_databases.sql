-- ============================================================================
-- Script 01: Criação Idempotente dos Bancos de Dados na Instância PostgreSQL
-- Usa \gexec do psql para evitar erro caso POSTGRES_DB já tenha criado um deles.
-- ============================================================================

SELECT 'CREATE DATABASE evolution'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'evolution')\gexec

SELECT 'CREATE DATABASE n8n'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'n8n')\gexec

SELECT 'CREATE DATABASE crm_whatsapp'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'crm_whatsapp')\gexec
