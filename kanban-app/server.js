const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = Number(process.env.PORT || 3000);

const EVOLUTION_API_URL = (process.env.EVOLUTION_API_URL || 'http://evolution-api:8080').replace(/\/$/, '');
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY || '';
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || 'crm-principal';
const SESSION_SECRET = process.env.SESSION_SECRET || process.env.EVOLUTION_API_KEY || 'cafiacrm-dev-session-secret';
const SESSION_COOKIE = 'cafiacrm_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const ROLES = ['admin', 'gestor', 'atendente'];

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

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/** Normalizes a phone number string to digits only. */
function normalizePhone(raw) {
  return String(raw || '').replace(/\D/g, '');
}

/** Hashes a plain password using scrypt with random salt. */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

/** Verifies a plain password against a stored scrypt hash. */
function verifyPassword(password, storedHash) {
  const [salt, expectedHex] = String(storedHash || '').split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

/** Creates a signed session token for the given user payload. */
function signSessionToken(user) {
  const payload = {
    id: user.id,
    email: user.email,
    role: user.role,
    exp: Date.now() + SESSION_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

/** Verifies and decodes a signed session token, returning null if invalid/expired. */
function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload?.id || !payload?.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Parses cookies from the incoming HTTP request header. */
function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

/** Middleware that requires an authenticated active user. */
async function requireAuth(req, res, next) {
  const cookies = parseCookies(req);
  const tokenData = verifySessionToken(cookies[SESSION_COOKIE]);
  if (!tokenData) {
    return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
  }
  try {
    const userRes = await pool.query(
      'SELECT id, nome, email, role, ativo FROM usuarios WHERE id = $1 LIMIT 1',
      [tokenData.id]
    );
    const user = userRes.rows[0];
    if (!user || !user.ativo) {
      return res.status(401).json({ error: 'Usuário inativo ou não encontrado.' });
    }
    req.user = user;
    next();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

/** Middleware that restricts access to specific user roles. */
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Você não tem permissão para esta ação.' });
    }
    next();
  };
}

/** Ensures auth/settings tables exist and seeds initial admin if empty. */
async function ensureAuthAndSettingsSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usuarios (
      id SERIAL PRIMARY KEY,
      nome VARCHAR(120) NOT NULL,
      email VARCHAR(160) NOT NULL UNIQUE,
      senha_hash TEXT NOT NULL,
      role VARCHAR(20) NOT NULL DEFAULT 'atendente'
        CHECK (role IN ('admin', 'gestor', 'atendente')),
      ativo BOOLEAN NOT NULL DEFAULT TRUE,
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS configuracoes_crm (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      nome_crm VARCHAR(120) NOT NULL DEFAULT 'CafiaCRM Kanban',
      subtitulo_crm VARCHAR(180) NOT NULL DEFAULT 'Evolution API v2 + n8n + PostgreSQL',
      logo_url TEXT,
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    INSERT INTO configuracoes_crm (id, nome_crm, subtitulo_crm)
    VALUES (1, 'CafiaCRM Kanban', 'Evolution API v2 + n8n + PostgreSQL')
    ON CONFLICT (id) DO NOTHING;
  `);

  const countRes = await pool.query('SELECT COUNT(*)::int AS total FROM usuarios');
  if (countRes.rows[0].total === 0) {
    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@cafiacrm.com').trim().toLowerCase();
    const adminPass = process.env.ADMIN_PASSWORD || 'Admin@123';
    await pool.query(
      `INSERT INTO usuarios (nome, email, senha_hash, role, ativo)
       VALUES ($1, $2, $3, 'admin', TRUE)
       ON CONFLICT (email) DO NOTHING`,
      ['Administrador', adminEmail, hashPassword(adminPass)]
    );
    console.log(`Usuário admin inicial criado: ${adminEmail}`);
  }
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

// ============================================================================
// Rotas Públicas (Health, Branding e Auth)
// ============================================================================
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected', stages: KANBAN_STAGES });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/branding', async (_req, res) => {
  try {
    const r = await pool.query(
      'SELECT nome_crm, subtitulo_crm, logo_url FROM configuracoes_crm WHERE id = 1'
    );
    res.json(
      r.rows[0] || {
        nome_crm: 'CafiaCRM Kanban',
        subtitulo_crm: 'Evolution API v2 + n8n + PostgreSQL',
        logo_url: null,
      }
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const senha = String(req.body?.senha || '');
  if (!email || !senha) {
    return res.status(400).json({ error: 'E-mail e senha são obrigatórios.' });
  }

  try {
    const r = await pool.query(
      'SELECT id, nome, email, senha_hash, role, ativo FROM usuarios WHERE email = $1 LIMIT 1',
      [email]
    );
    const user = r.rows[0];
    if (!user || !verifyPassword(senha, user.senha_hash)) {
      return res.status(401).json({ error: 'E-mail ou senha inválidos.' });
    }
    if (!user.ativo) {
      return res.status(403).json({ error: 'Usuário desativado. Contate o administrador.' });
    }

    const token = signSessionToken(user);
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: SESSION_TTL_MS,
      path: '/',
    });

    res.json({
      user: { id: user.id, nome: user.nome, email: user.email, role: user.role },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/logout', (_req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// ============================================================================
// Rotas Protegidas (Kanban, Leads, Chat, Evolution Status)
// ============================================================================
app.get('/api/evolution/status', requireAuth, async (_req, res) => {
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

app.get('/api/board', requireAuth, async (req, res) => {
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

app.post('/api/leads', requireAuth, async (req, res) => {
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

app.patch('/api/leads/:id', requireAuth, async (req, res) => {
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

app.get('/api/leads/:id/messages', requireAuth, async (req, res) => {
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

app.post('/api/leads/:id/send', requireAuth, async (req, res) => {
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

app.post('/api/campanhas', requireAuth, requireRole('admin', 'gestor'), async (req, res) => {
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

app.get('/api/campanhas', requireAuth, async (_req, res) => {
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

// ============================================================================
// Rotas de Administração (Exclusivo role = 'admin')
// ============================================================================
app.get('/api/admin/users', requireAuth, requireRole('admin'), async (_req, res) => {
  try {
    const r = await pool.query(
      'SELECT id, nome, email, role, ativo, criado_em FROM usuarios ORDER BY id ASC'
    );
    res.json({ users: r.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users', requireAuth, requireRole('admin'), async (req, res) => {
  const nome = String(req.body?.nome || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const senha = String(req.body?.senha || '');
  const role = ROLES.includes(req.body?.role) ? req.body.role : 'atendente';

  if (!nome || !email || senha.length < 6) {
    return res.status(400).json({ error: 'Nome, e-mail e senha (mínimo 6 caracteres) são obrigatórios.' });
  }

  try {
    const r = await pool.query(
      `INSERT INTO usuarios (nome, email, senha_hash, role, ativo)
       VALUES ($1, $2, $3, $4, TRUE)
       RETURNING id, nome, email, role, ativo, criado_em`,
      [nome, email, hashPassword(senha), role]
    );
    res.status(201).json({ user: r.rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Já existe um usuário com este e-mail.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/users/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'ID de usuário inválido.' });
  }

  const updates = [];
  const params = [];

  if (req.body?.nome !== undefined) {
    params.push(String(req.body.nome).trim() || 'Usuário');
    updates.push(`nome = $${params.length}`);
  }
  if (req.body?.role !== undefined) {
    if (!ROLES.includes(req.body.role)) {
      return res.status(400).json({ error: 'Tipo de acesso inválido.' });
    }
    params.push(req.body.role);
    updates.push(`role = $${params.length}`);
  }
  if (req.body?.ativo !== undefined) {
    if (id === req.user.id && req.body.ativo === false) {
      return res.status(400).json({ error: 'Você não pode desativar o próprio usuário.' });
    }
    params.push(Boolean(req.body.ativo));
    updates.push(`ativo = $${params.length}`);
  }
  if (req.body?.senha !== undefined && String(req.body.senha).length > 0) {
    if (String(req.body.senha).length < 6) {
      return res.status(400).json({ error: 'A nova senha deve ter no mínimo 6 caracteres.' });
    }
    params.push(hashPassword(req.body.senha));
    updates.push(`senha_hash = $${params.length}`);
  }

  if (updates.length === 0) {
    return res.status(400).json({ error: 'Nenhum campo enviado para atualização.' });
  }

  params.push(id);
  try {
    const r = await pool.query(
      `UPDATE usuarios SET ${updates.join(', ')} WHERE id = $${params.length}
       RETURNING id, nome, email, role, ativo, criado_em`,
      params
    );
    if (r.rowCount === 0) return res.status(404).json({ error: 'Usuário não encontrado.' });
    res.json({ user: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/users/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) {
    return res.status(400).json({ error: 'Você não pode excluir seu próprio usuário.' });
  }
  try {
    const r = await pool.query('DELETE FROM usuarios WHERE id = $1 RETURNING id', [id]);
    if (r.rowCount === 0) return res.status(404).json({ error: 'Usuário não encontrado.' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/branding', requireAuth, requireRole('admin'), async (req, res) => {
  const nomeCrm = String(req.body?.nome_crm || '').trim() || 'CafiaCRM Kanban';
  const subtituloCrm = String(req.body?.subtitulo_crm || '').trim() || 'Evolution API v2 + n8n + PostgreSQL';
  const logoUrl = req.body?.logo_url ? String(req.body.logo_url).trim() : null;

  try {
    const r = await pool.query(
      `INSERT INTO configuracoes_crm (id, nome_crm, subtitulo_crm, logo_url, atualizado_em)
       VALUES (1, $1, $2, $3, NOW())
       ON CONFLICT (id) DO UPDATE
       SET nome_crm = EXCLUDED.nome_crm,
           subtitulo_crm = EXCLUDED.subtitulo_crm,
           logo_url = EXCLUDED.logo_url,
           atualizado_em = NOW()
       RETURNING nome_crm, subtitulo_crm, logo_url`,
      [nomeCrm, subtituloCrm, logoUrl]
    );
    res.json(r.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

ensureAuthAndSettingsSchema()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`CRM Kanban rodando na porta ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Erro ao inicializar schema de usuários/configurações:', err);
    process.exit(1);
  });
