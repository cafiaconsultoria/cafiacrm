const express = require('express');
const path = require('path');
const { Pool } = require('pg');

const app = express();
const PORT = Number(process.env.PORT || 3000);

const EVOLUTION_API_URL = (process.env.EVOLUTION_API_URL || 'http://evolution-api:8080').replace(/\/$/, '');
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY || '';
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || 'crm-principal';

const KANBAN_STAGES = [
  'Novo Lead',
  'Em Atendimento',
  'Qualificado',
  'Proposta Enviada',
  'Fechado',
  'Perdido',
];

const pool = new Pool({
  host: process.env.PGHOST || 'postgres',
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || 'crm_whatsapp',
  user: process.env.PGUSER || 'crm_admin',
  password: process.env.PGPASSWORD || '',
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/** Normalizes a phone number string to digits only. */
function normalizePhone(raw) {
  return String(raw || '').replace(/\D/g, '');
}

/** Sends a WhatsApp text message via Evolution API v2. */
async function sendEvolutionText(phone, text) {
  if (!EVOLUTION_API_KEY) {
    throw new Error('EVOLUTION_API_KEY não configurada no ambiente.');
  }
  const cleanPhone = normalizePhone(phone);
  const number = cleanPhone.includes('@') ? cleanPhone : `${cleanPhone}@s.whatsapp.net`;

  const res = await fetch(`${EVOLUTION_API_URL}/message/sendText/${encodeURIComponent(EVOLUTION_INSTANCE)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: EVOLUTION_API_KEY,
    },
    body: JSON.stringify({ number, text }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.message || data?.error || `HTTP ${res.status}`;
    throw new Error(`Falha Evolution API: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
  }
  return data;
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected', stages: KANBAN_STAGES });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/evolution/status', async (_req, res) => {
  try {
    const r = await fetch(
      `${EVOLUTION_API_URL}/instance/connectionState/${encodeURIComponent(EVOLUTION_INSTANCE)}`,
      { headers: { apikey: EVOLUTION_API_KEY } }
    );
    const data = await r.json().catch(() => ({}));
    res.status(r.ok ? 200 : r.status).json({
      instance: EVOLUTION_INSTANCE,
      ok: r.ok,
      state: data?.instance?.state || data?.state || 'unknown',
      raw: data,
    });
  } catch (err) {
    res.json({ instance: EVOLUTION_INSTANCE, ok: false, state: 'unreachable', error: err.message });
  }
});

app.get('/api/board', async (req, res) => {
  const search = String(req.query.q || '').trim();
  const tag = String(req.query.tag || '').trim();

  try {
    const params = [];
    const clauses = [];

    if (search) {
      params.push(`%${search}%`);
      clauses.push(`(l.nome ILIKE $${params.length} OR l.telefone ILIKE $${params.length})`);
    }
    if (tag) {
      params.push(tag);
      clauses.push(`$${params.length} = ANY(l.tags)`);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    const leadsRes = await pool.query(
      `SELECT l.id, l.nome, l.telefone, l.status_funil, l.data_criacao, l.tags,
              l.valor_estimado, l.notas, l.ultima_interacao, l.atualizado_em,
              (SELECT hm.conteudo FROM historico_mensagens hm
               WHERE hm.lead_id = l.id ORDER BY hm.criado_em DESC LIMIT 1) AS ultima_mensagem
       FROM leads l
       ${whereSql}
       ORDER BY COALESCE(l.ultima_interacao, l.data_criacao) DESC, l.id DESC`,
      params
    );

    const templatesRes = await pool.query(
      `SELECT id, nome_template, corpo_mensagem, variaveis
       FROM templates WHERE ativo = TRUE ORDER BY id ASC`
    );

    const queueRes = await pool.query(
      `SELECT status_envio, COUNT(*)::int AS quantidade
       FROM campanhas_disparo GROUP BY status_envio`
    );

    res.json({
      stages: KANBAN_STAGES,
      leads: leadsRes.rows,
      templates: templatesRes.rows,
      disparosResumo: queueRes.rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/leads', async (req, res) => {
  const nome = String(req.body?.nome || '').trim() || 'Sem Nome';
  const telefone = normalizePhone(req.body?.telefone);
  const statusFunil = KANBAN_STAGES.includes(req.body?.status_funil)
    ? req.body.status_funil
    : 'Novo Lead';
  const valorEstimado = Number(req.body?.valor_estimado || 0) || 0;
  const notas = req.body?.notas ? String(req.body.notas) : null;
  const tags = Array.isArray(req.body?.tags)
    ? req.body.tags.map((t) => String(t).trim()).filter(Boolean)
    : [];

  if (!telefone) {
    return res.status(400).json({ error: 'Telefone válido é obrigatório (somente dígitos com DDI+DDD).' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO leads (nome, telefone, status_funil, tags, valor_estimado, notas, ultima_interacao)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       RETURNING *`,
      [nome, telefone, statusFunil, tags, valorEstimado, notas]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Já existe um lead cadastrado com este telefone.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/leads/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'ID de lead inválido.' });
  }

  const updates = [];
  const params = [];

  if (req.body?.status_funil !== undefined) {
    if (!KANBAN_STAGES.includes(req.body.status_funil)) {
      return res.status(400).json({ error: 'Etapa do funil inválida.' });
    }
    params.push(req.body.status_funil);
    updates.push(`status_funil = $${params.length}`);
  }
  if (req.body?.nome !== undefined) {
    params.push(String(req.body.nome).trim() || 'Sem Nome');
    updates.push(`nome = $${params.length}`);
  }
  if (req.body?.valor_estimado !== undefined) {
    params.push(Number(req.body.valor_estimado) || 0);
    updates.push(`valor_estimado = $${params.length}`);
  }
  if (req.body?.notas !== undefined) {
    params.push(String(req.body.notas));
    updates.push(`notas = $${params.length}`);
  }
  if (Array.isArray(req.body?.tags)) {
    params.push(req.body.tags.map((t) => String(t).trim()).filter(Boolean));
    updates.push(`tags = $${params.length}`);
  }

  if (updates.length === 0) {
    return res.status(400).json({ error: 'Nenhum campo válido enviado para atualização.' });
  }

  params.push(id);
  try {
    const result = await pool.query(
      `UPDATE leads SET ${updates.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Lead não encontrado.' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/leads/:id/messages', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'ID inválido.' });
  }
  try {
    const result = await pool.query(
      `SELECT id, direcao, conteudo, message_id_wa, criado_em
       FROM historico_mensagens
       WHERE lead_id = $1
       ORDER BY criado_em ASC, id ASC
       LIMIT 100`,
      [id]
    );
    res.json({ messages: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/leads/:id/send', async (req, res) => {
  const id = Number(req.params.id);
  const text = String(req.body?.mensagem || '').trim();
  if (!Number.isInteger(id) || id <= 0 || !text) {
    return res.status(400).json({ error: 'ID do lead e mensagem são obrigatórios.' });
  }

  try {
    const leadRes = await pool.query('SELECT id, nome, telefone FROM leads WHERE id = $1', [id]);
    if (leadRes.rowCount === 0) {
      return res.status(404).json({ error: 'Lead não encontrado.' });
    }
    const lead = leadRes.rows[0];
    const resolvedText = text
      .replace(/\{\{\s*nome\s*\}\}/gi, lead.nome || '')
      .replace(/\{\{\s*telefone\s*\}\}/gi, lead.telefone || '');

    const evoResp = await sendEvolutionText(lead.telefone, resolvedText);
    const waId = evoResp?.key?.id || null;

    await pool.query(
      `INSERT INTO historico_mensagens (lead_id, direcao, conteudo, message_id_wa)
       VALUES ($1, 'outbound', $2, $3)`,
      [lead.id, resolvedText, waId]
    );
    await pool.query(`UPDATE leads SET ultima_interacao = NOW() WHERE id = $1`, [lead.id]);

    res.json({ ok: true, messageId: waId, evolution: evoResp });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/campanhas', async (req, res) => {
  const leadIds = Array.isArray(req.body?.lead_ids) ? req.body.lead_ids.map(Number).filter(Boolean) : [];
  const statusFunil = req.body?.status_funil ? String(req.body.status_funil) : null;
  const templateId = req.body?.template_id ? Number(req.body.template_id) : null;
  const mensagem = String(req.body?.mensagem || '').trim();
  const agendadoPara = req.body?.agendado_para ? new Date(req.body.agendado_para) : new Date();

  if (!mensagem) {
    return res.status(400).json({ error: 'O texto da mensagem da campanha é obrigatório.' });
  }
  if (leadIds.length === 0 && !statusFunil) {
    return res.status(400).json({ error: 'Selecione leads específicos ou uma coluna do Kanban.' });
  }

  try {
    let targetLeads;
    if (leadIds.length > 0) {
      targetLeads = await pool.query('SELECT id FROM leads WHERE id = ANY($1::int[])', [leadIds]);
    } else {
      targetLeads = await pool.query('SELECT id FROM leads WHERE status_funil = $1', [statusFunil]);
    }

    if (targetLeads.rowCount === 0) {
      return res.status(404).json({ error: 'Nenhum lead encontrado para o filtro selecionado.' });
    }

    const ids = targetLeads.rows.map((r) => r.id);
    const insertRes = await pool.query(
      `INSERT INTO campanhas_disparo (lead_id, template_id, mensagem, status_envio, agendado_para)
       SELECT unnest($1::int[]), $2, $3, 'pendente', $4
       RETURNING id`,
      [ids, templateId, mensagem, agendadoPara]
    );

    res.status(201).json({
      ok: true,
      enfileirados: insertRes.rowCount,
      mensagem: `${insertRes.rowCount} disparo(s) enfileirado(s) para processamento pelo n8n (rate limit 15-45s).`,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/campanhas', async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT cd.id, cd.lead_id, l.nome AS lead_nome, l.telefone AS lead_telefone,
              cd.mensagem, cd.status_envio, cd.agendado_para, cd.enviado_em,
              cd.tentativas, cd.erro_detalhe
       FROM campanhas_disparo cd
       INNER JOIN leads l ON l.id = cd.lead_id
       ORDER BY cd.id DESC
       LIMIT 50`
    );
    res.json({ disparos: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`CRM Kanban rodando na porta ${PORT}`);
});
