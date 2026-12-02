-- ============================================================================
-- Script 01: Criação dos Bancos de Dados Isolados na Instância PostgreSQL
-- Executado automaticamente pelo entrypoint oficial do Postgres na 1ª subida.
-- ============================================================================

-- Banco dedicado à Evolution API (sessões, contatos, instâncias, webhooks)
CREATE DATABASE evolution;

-- Banco dedicado ao n8n (workflows, credenciais criptografadas, execuções)
CREATE DATABASE n8n;

-- Banco dedicado ao CRM WhatsApp (leads, funil Kanban, templates e disparos)
CREATE DATABASE crm_whatsapp;
