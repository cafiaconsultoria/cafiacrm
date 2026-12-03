const express = require('express');
const crypto = require('crypto');
const { pool } = require('../db');

/**
 * Builds the Enterprise CRM v2 router (/api/v2).
 * Receives auth middlewares from server.js to enforce RBAC consistently.
 */
function createEnterpriseRouter({ requireAuth, requireRole }) {
  const router = express.Router();

  /** Writes an immutable audit log entry. */
  async function logAudit(usuarioId, entidade, entidadeId, acao, dadosAnteriores, dadosNovos) {
    await pool.query(
      `INSERT INTO auditoria_logs (usuario_id, entidade, entidade_id, acao, dados_anteriores, dados_novos)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        usuarioId || null,
        entidade,
        entidadeId,
        acao,
        dadosAnteriores ? JSON.stringify(dadosAnteriores) : null,
        dadosNovos ? JSON.stringify(dadosNovos) : null,
      ]
    );
  }

  /** Appends an event to the unified 360 timeline. */
  async function logTimeline(negocioId, contatoId, usuarioId, tipoEvento, descricao, metadados = {}) {
    await pool.query(
      `INSERT INTO timeline_eventos (negocio_id, contato_id, usuario_id, tipo_evento, descricao, metadados)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [negocioId || null, contatoId || null, usuarioId || null, tipoEvento, descricao, JSON.stringify(metadados)]
    );
  }

  /** Dispatches outbound webhooks asynchronously for subscribed events. */
  async function dispatchWebhookEvent(evento, payload) {
    try {
      const hooksRes = await pool.query(
        `SELECT id, url, secret FROM webhooks_saida WHERE ativo = TRUE AND $1 = ANY(eventos)`,
        [evento]
      );
      for (const hook of hooksRes.rows) {
        const bodyStr = JSON.stringify({ evento, timestamp: new Date().toISOString(), data: payload });
        const headers = { 'Content-Type': 'application/json' };
        if (hook.secret) {
          headers['X-CRM-Signature'] = crypto
            .createHmac('sha256', hook.secret)
            .update(bodyStr)
            .digest('hex');
        }
        fetch(hook.url, { method: 'POST', headers, body: bodyStr })
          .then(async (r) => {
            const txt = await r.text().catch(() => '');
            await pool.query(
              `INSERT INTO webhooks_logs (webhook_id, evento, payload, status_http, resposta)
               VALUES ($1, $2, $3, $4, $5)`,
              [hook.id, evento, payload, r.status, txt.slice(0, 500)]
            );
          })
          .catch(async (err) => {
            await pool.query(
              `INSERT INTO webhooks_logs (webhook_id, evento, payload, status_http, resposta)
               VALUES ($1, $2, $3, 0, $4)`,
              [hook.id, evento, payload, err.message]
            );
          });
      }
    } catch (err) {
      console.error('Erro ao disparar webhooks:', err.message);
    }
  }

  // --------------------------------------------------------------------------
  // 1. Pipelines, Etapas e Motivos de Perda
  // --------------------------------------------------------------------------
  router.get('/pipelines', requireAuth, async (_req, res) => {
    try {
      const pipes = await pool.query('SELECT * FROM pipelines WHERE ativo = TRUE ORDER BY padrao DESC, id ASC');
      const stages = await pool.query('SELECT * FROM pipeline_etapas ORDER BY pipeline_id ASC, ordem ASC');
      const data = pipes.rows.map((p) => ({
        ...p,
        etapas: stages.rows.filter((s) => s.pipeline_id === p.id),
      }));
      res.json({ pipelines: data });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/pipelines', requireAuth, requireRole('admin'), async (req, res) => {
    const nome = String(req.body?.nome || '').trim();
    const descricao = req.body?.descricao ? String(req.body.descricao).trim() : null;
    if (!nome) return res.status(400).json({ error: 'Nome do funil é obrigatório.' });

    try {
      const pRes = await pool.query(
        'INSERT INTO pipelines (nome, descricao) VALUES ($1, $2) RETURNING *',
        [nome, descricao]
      );
      const pipe = pRes.rows[0];
      const defaultStages = [
        ['Prospecção', 1, 10, '#2563eb', 48, 'aberto'],
        ['Qualificação', 2, 40, '#8b5cf6', 72, 'aberto'],
        ['Proposta', 3, 75, '#f59e0b', 96, 'aberto'],
        ['Ganho', 4, 100, '#16a34a', 0, 'ganho'],
        ['Perdido', 5, 0, '#dc2626', 0, 'perdido'],
      ];
      for (const [sNome, ordem, prob, cor, rotting, tipo] of defaultStages) {
        await pool.query(
          `INSERT INTO pipeline_etapas (pipeline_id, nome, ordem, probabilidade_pct, cor_hex, rotting_horas, tipo)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [pipe.id, sNome, ordem, prob, cor, rotting, tipo]
        );
      }
      res.status(201).json({ pipeline: pipe });
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'Já existe um funil com esse nome.' });
      res.status(500).json({ error: err.message });
    }
  });

  router.patch('/pipelines/:pipelineId/etapas/:etapaId', requireAuth, requireRole('admin'), async (req, res) => {
    const etapaId = Number(req.params.etapaId);
    const updates = [];
    const params = [];
    if (req.body?.nome !== undefined) {
      params.push(String(req.body.nome).trim());
      updates.push(`nome = $${params.length}`);
    }
    if (req.body?.probabilidade_pct !== undefined) {
      params.push(Math.min(100, Math.max(0, Number(req.body.probabilidade_pct))));
      updates.push(`probabilidade_pct = $${params.length}`);
    }
    if (req.body?.rotting_horas !== undefined) {
      params.push(Math.max(0, Number(req.body.rotting_horas)));
      updates.push(`rotting_horas = $${params.length}`);
    }
    if (req.body?.cor_hex !== undefined) {
      params.push(String(req.body.cor_hex));
      updates.push(`cor_hex = $${params.length}`);
    }
    if (!updates.length) return res.status(400).json({ error: 'Nenhum campo para atualizar.' });

    params.push(etapaId);
    try {
      const r = await pool.query(
        `UPDATE pipeline_etapas SET ${updates.join(', ')} WHERE id = $${params.length} RETURNING *`,
        params
      );
      if (r.rowCount === 0) return res.status(404).json({ error: 'Etapa não encontrada.' });
      res.json({ etapa: r.rows[0] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/motivos-perda', requireAuth, async (_req, res) => {
    try {
      const r = await pool.query('SELECT * FROM motivos_perda WHERE ativo = TRUE ORDER BY id ASC');
      res.json({ motivos: r.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/motivos-perda', requireAuth, requireRole('admin'), async (req, res) => {
    const nome = String(req.body?.nome || '').trim();
    if (!nome) return res.status(400).json({ error: 'Nome do motivo é obrigatório.' });
    try {
      const r = await pool.query('INSERT INTO motivos_perda (nome) VALUES ($1) RETURNING *', [nome]);
      res.status(201).json({ motivo: r.rows[0] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 2. Empresas & Contatos (com Prevenção de Duplicidade)
  // --------------------------------------------------------------------------
  router.get('/empresas', requireAuth, async (_req, res) => {
    try {
      const r = await pool.query('SELECT * FROM empresas ORDER BY nome_fantasia ASC');
      res.json({ empresas: r.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/empresas', requireAuth, async (req, res) => {
    const nomeFantasia = String(req.body?.nome_fantasia || '').trim();
    const cnpj = req.body?.cnpj ? String(req.body.cnpj).replace(/\D/g, '') : null;
    if (!nomeFantasia) return res.status(400).json({ error: 'Nome fantasia é obrigatório.' });

    try {
      const r = await pool.query(
        `INSERT INTO empresas (nome_fantasia, razao_social, cnpj, segmento, site, telefone, email)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          nomeFantasia,
          req.body?.razao_social || null,
          cnpj,
          req.body?.segmento || null,
          req.body?.site || null,
          req.body?.telefone || null,
          req.body?.email || null,
        ]
      );
      res.status(201).json({ empresa: r.rows[0] });
    } catch (err) {
      if (err.code === '23505') return res.status(409).json({ error: 'Já existe uma empresa com este CNPJ.' });
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/contatos', requireAuth, async (_req, res) => {
    try {
      const r = await pool.query(
        `SELECT c.*, e.nome_fantasia AS empresa_nome
         FROM contatos c
         LEFT JOIN empresas e ON e.id = c.empresa_id
         ORDER BY c.id DESC LIMIT 200`
      );
      res.json({ contatos: r.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/contatos', requireAuth, async (req, res) => {
    const nome = String(req.body?.nome || '').trim();
    const telefone = req.body?.telefone ? String(req.body.telefone).replace(/\D/g, '') : null;
    const email = req.body?.email ? String(req.body.email).trim().toLowerCase() : null;
    if (!nome) return res.status(400).json({ error: 'Nome do contato é obrigatório.' });

    try {
      const r = await pool.query(
        `INSERT INTO contatos (empresa_id, proprietario_id, nome, telefone, email, cargo, origem)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          req.body?.empresa_id || null,
          req.user.id,
          nome,
          telefone,
          email,
          req.body?.cargo || null,
          req.body?.origem || 'Manual',
        ]
      );
      res.status(201).json({ contato: r.rows[0] });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ error: 'Duplicidade detectada: já existe contato com este telefone ou e-mail.' });
      }
      res.status(500).json({ error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 3. Negócios (Deals) + Forecast + Rotting + Indicadores de Atividade + RBAC
  // --------------------------------------------------------------------------
  router.get('/negocios', requireAuth, async (req, res) => {
    const pipelineId = req.query.pipeline_id ? Number(req.query.pipeline_id) : null;
    const q = String(req.query.q || '').trim();

    try {
      const params = [];
      const where = [];

      if (pipelineId) {
        params.push(pipelineId);
        where.push(`n.pipeline_id = $${params.length}`);
      }
      if (q) {
        params.push(`%${q}%`);
        where.push(`(n.titulo ILIKE $${params.length} OR c.nome ILIKE $${params.length} OR e.nome_fantasia ILIKE $${params.length})`);
      }

      // RBAC: vendedor/atendente vê apenas seus próprios negócios (salvo ver_todos_negocios)
      if ((req.user.role === 'vendedor' || req.user.role === 'atendente') && !req.user.ver_todos_negocios) {
        params.push(req.user.id);
        where.push(`n.proprietario_id = $${params.length}`);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const r = await pool.query(
        `SELECT n.*,
                pe.nome AS etapa_nome,
                pe.probabilidade_pct,
                pe.rotting_horas,
                pe.tipo AS etapa_tipo,
                c.nome AS contato_nome,
                c.telefone AS contato_telefone,
                e.nome_fantasia AS empresa_nome,
                u.nome AS proprietario_nome,
                (pe.rotting_horas > 0 AND n.status = 'aberto'
                 AND EXTRACT(EPOCH FROM (NOW() - n.etapa_alterada_em)) / 3600.0 > pe.rotting_horas) AS estagnado,
                CASE
                  WHEN EXISTS (SELECT 1 FROM atividades a WHERE a.negocio_id = n.id AND a.concluida = FALSE AND a.agendada_para < NOW()) THEN 'atrasada'
                  WHEN EXISTS (SELECT 1 FROM atividades a WHERE a.negocio_id = n.id AND a.concluida = FALSE AND a.agendada_para::date = CURRENT_DATE) THEN 'hoje'
                  WHEN EXISTS (SELECT 1 FROM atividades a WHERE a.negocio_id = n.id AND a.concluida = FALSE) THEN 'futura'
                  ELSE 'sem_atividade'
                END AS indicador_atividade
         FROM negocios n
         INNER JOIN pipeline_etapas pe ON pe.id = n.etapa_id
         LEFT JOIN contatos c ON c.id = n.contato_id
         LEFT JOIN empresas e ON e.id = n.empresa_id
         LEFT JOIN usuarios u ON u.id = n.proprietario_id
         ${whereSql}
         ORDER BY n.atualizado_em DESC, n.id DESC`,
        params
      );

      res.json({ negocios: r.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/negocios', requireAuth, async (req, res) => {
    const titulo = String(req.body?.titulo || '').trim();
    const pipelineId = Number(req.body?.pipeline_id);
    const etapaId = Number(req.body?.etapa_id);
    const valor = Number(req.body?.valor || 0) || 0;
    const contatoId = req.body?.contato_id ? Number(req.body.contato_id) : null;
    const empresaId = req.body?.empresa_id ? Number(req.body.empresa_id) : null;
    const proprietarioId = req.body?.proprietario_id ? Number(req.body.proprietario_id) : req.user.id;

    if (!titulo || !pipelineId || !etapaId) {
      return res.status(400).json({ error: 'Título, funil e etapa são obrigatórios.' });
    }

    try {
      const r = await pool.query(
        `INSERT INTO negocios (titulo, pipeline_id, etapa_id, contato_id, empresa_id, proprietario_id, valor, data_fechamento_prevista)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [titulo, pipelineId, etapaId, contatoId, empresaId, proprietarioId, valor, req.body?.data_fechamento_prevista || null]
      );
      const deal = r.rows[0];
      await logTimeline(deal.id, contatoId, req.user.id, 'deal_created', `Negócio "${deal.titulo}" criado.`);
      await logAudit(req.user.id, 'negocio', deal.id, 'create', null, deal);
      dispatchWebhookEvent('deal.created', deal);
      res.status(201).json({ negocio: deal });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.patch('/negocios/:id/stage', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    const etapaId = Number(req.body?.etapa_id);
    const motivoPerdaId = req.body?.motivo_perda_id ? Number(req.body.motivo_perda_id) : null;
    const motivoPerdaObs = req.body?.motivo_perda_obs ? String(req.body.motivo_perda_obs).trim() : null;

    if (!id || !etapaId) return res.status(400).json({ error: 'ID do negócio e etapa_id são obrigatórios.' });

    try {
      const prevRes = await pool.query('SELECT * FROM negocios WHERE id = $1', [id]);
      if (prevRes.rowCount === 0) return res.status(404).json({ error: 'Negócio não encontrado.' });
      const prev = prevRes.rows[0];

      const stageRes = await pool.query('SELECT * FROM pipeline_etapas WHERE id = $1', [etapaId]);
      if (stageRes.rowCount === 0) return res.status(404).json({ error: 'Etapa não encontrada.' });
      const targetStage = stageRes.rows[0];

      if (targetStage.tipo === 'perdido' && !motivoPerdaId) {
        return res.status(400).json({ error: 'Selecione um motivo de perda para mover o negócio para Perdido.' });
      }

      const newStatus = targetStage.tipo; // 'aberto' | 'ganho' | 'perdido'
      const fechadoEm = newStatus === 'aberto' ? null : new Date();

      const upd = await pool.query(
        `UPDATE negocios
         SET pipeline_id = $1,
             etapa_id = $2,
             status = $3,
             motivo_perda_id = $4,
             motivo_perda_obs = $5,
             etapa_alterada_em = NOW(),
             fechado_em = $6,
             atualizado_em = NOW()
         WHERE id = $7
         RETURNING *`,
        [
          targetStage.pipeline_id,
          etapaId,
          newStatus,
          newStatus === 'perdido' ? motivoPerdaId : null,
          newStatus === 'perdido' ? motivoPerdaObs : null,
          fechadoEm,
          id,
        ]
      );

      const updated = upd.rows[0];
      await logTimeline(id, updated.contato_id, req.user.id, 'stage_changed', `Movido para "${targetStage.nome}".`);
      await logAudit(req.user.id, 'negocio', id, 'stage_change', { etapa_id: prev.etapa_id, status: prev.status }, { etapa_id: etapaId, status: newStatus });

      dispatchWebhookEvent('deal.stage_changed', { negocio: updated, etapa: targetStage });
      if (newStatus === 'ganho') dispatchWebhookEvent('deal.won', updated);
      if (newStatus === 'perdido') dispatchWebhookEvent('deal.lost', updated);

      res.json({ negocio: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 4. Atividades, Notas & Timeline 360º
  // --------------------------------------------------------------------------
  router.get('/negocios/:id/timeline', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    try {
      const [events, activities] = await Promise.all([
        pool.query(
          `SELECT te.*, u.nome AS usuario_nome
           FROM timeline_eventos te
           LEFT JOIN usuarios u ON u.id = te.usuario_id
           WHERE te.negocio_id = $1
           ORDER BY te.criado_em DESC LIMIT 100`,
          [id]
        ),
        pool.query(
          `SELECT a.*, u.nome AS responsavel_nome
           FROM atividades a
           LEFT JOIN usuarios u ON u.id = a.responsavel_id
           WHERE a.negocio_id = $1
           ORDER BY a.concluida ASC, a.agendada_para ASC`,
          [id]
        ),
      ]);
      res.json({ eventos: events.rows, atividades: activities.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/negocios/:id/atividades', requireAuth, async (req, res) => {
    const negocioId = Number(req.params.id);
    const tipo = req.body?.tipo || 'tarefa';
    const titulo = String(req.body?.titulo || '').trim();
    const agendadaPara = req.body?.agendada_para;
    if (!titulo || !agendadaPara) {
      return res.status(400).json({ error: 'Título e data/hora da atividade são obrigatórios.' });
    }

    try {
      const r = await pool.query(
        `INSERT INTO atividades (negocio_id, contato_id, responsavel_id, tipo, titulo, descricao, agendada_para)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [negocioId, req.body?.contato_id || null, req.body?.responsavel_id || req.user.id, tipo, titulo, req.body?.descricao || null, agendadaPara]
      );
      await logTimeline(negocioId, null, req.user.id, 'activity_scheduled', `Atividade agendada (${tipo}): ${titulo}`);
      res.status(201).json({ atividade: r.rows[0] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.patch('/atividades/:id/concluir', requireAuth, async (req, res) => {
    const id = Number(req.params.id);
    try {
      const r = await pool.query(
        `UPDATE atividades SET concluida = TRUE, concluida_em = NOW() WHERE id = $1 RETURNING *`,
        [id]
      );
      if (r.rowCount === 0) return res.status(404).json({ error: 'Atividade não encontrada.' });
      const act = r.rows[0];
      await logTimeline(act.negocio_id, act.contato_id, req.user.id, 'activity_done', `Atividade concluída: ${act.titulo}`);
      res.json({ atividade: act });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/negocios/:id/notas', requireAuth, async (req, res) => {
    const negocioId = Number(req.params.id);
    const texto = String(req.body?.texto || '').trim();
    if (!texto) return res.status(400).json({ error: 'Texto da nota é obrigatório.' });
    try {
      await logTimeline(negocioId, null, req.user.id, 'note', texto);
      res.status(201).json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // 5. Webhooks de Saída & BI Comercial
  // --------------------------------------------------------------------------
  router.get('/webhooks', requireAuth, requireRole('admin'), async (_req, res) => {
    try {
      const r = await pool.query('SELECT * FROM webhooks_saida ORDER BY id DESC');
      res.json({ webhooks: r.rows });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/webhooks', requireAuth, requireRole('admin'), async (req, res) => {
    const nome = String(req.body?.nome || '').trim();
    const url = String(req.body?.url || '').trim();
    const eventos = Array.isArray(req.body?.eventos) ? req.body.eventos : [];
    if (!nome || !url) return res.status(400).json({ error: 'Nome e URL do webhook são obrigatórios.' });
    try {
      const r = await pool.query(
        `INSERT INTO webhooks_saida (nome, url, eventos, secret) VALUES ($1, $2, $3, $4) RETURNING *`,
        [nome, url, eventos, req.body?.secret || null]
      );
      res.status(201).json({ webhook: r.rows[0] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.delete('/webhooks/:id', requireAuth, requireRole('admin'), async (req, res) => {
    try {
      await pool.query('DELETE FROM webhooks_saida WHERE id = $1', [Number(req.params.id)]);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/bi/dashboard', requireAuth, requireRole('admin', 'gestor'), async (_req, res) => {
    try {
      const [kpisRes, forecastRes, rankingRes] = await Promise.all([
        pool.query(`
          SELECT
            COUNT(*) AS total_negocios,
            COUNT(*) FILTER (WHERE status = 'ganho') AS ganhos,
            COUNT(*) FILTER (WHERE status = 'perdido') AS perdidos,
            COALESCE(SUM(valor) FILTER (WHERE status = 'ganho'), 0) AS receita_ganha,
            COALESCE(SUM(valor) FILTER (WHERE status = 'perdido'), 0) AS receita_perdida,
            COALESCE(AVG(valor) FILTER (WHERE status = 'ganho'), 0) AS ticket_medio,
            COALESCE(AVG(EXTRACT(EPOCH FROM (fechado_em - criado_em)) / 86400.0) FILTER (WHERE status = 'ganho' AND fechado_em IS NOT NULL), 0) AS ciclo_medio_dias
          FROM negocios
        `),
        pool.query('SELECT * FROM vw_forecast_pipeline'),
        pool.query('SELECT * FROM vw_produtividade_vendedores ORDER BY receita_ganha DESC'),
      ]);

      const k = kpisRes.rows[0];
      const totalFechados = Number(k.ganhos) + Number(k.perdidos);
      const taxaConversao = totalFechados > 0 ? (Number(k.ganhos) / totalFechados) * 100 : 0;

      res.json({
        kpis: {
          ...k,
          taxa_conversao_pct: Number(taxaConversao.toFixed(1)),
          ticket_medio: Number(Number(k.ticket_medio).toFixed(2)),
          ciclo_medio_dias: Number(Number(k.ciclo_medio_dias).toFixed(1)),
        },
        forecast: forecastRes.rows,
        ranking_vendedores: rankingRes.rows,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

module.exports = { createEnterpriseRouter };
