const state = {
  user: null,
  branding: {
    nome_crm: 'CafiaCRM Kanban',
    subtitulo_crm: 'Evolution API v2 + n8n + PostgreSQL',
    logo_url: null,
  },
  pipelines: [],
  activePipelineId: null,
  negocios: [],
  motivosPerda: [],
  activeDealId: null,
  dragDealId: null,
  pendingLossMove: null,
};

const el = (id) => document.getElementById(id);

function showToast(msg) {
  const t = el('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 3200);
}

function formatBRL(val) {
  return Number(val || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatTime(iso) {
  if (!iso) return '-';
  return new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/auth/login' && url !== '/api/auth/me') {
      showLoginScreen();
    }
    throw new Error(data.error || `Erro HTTP ${res.status}`);
  }
  return data;
}

// ============================================================================
// Branding & Autenticação
// ============================================================================
function applyBranding(b) {
  state.branding = { ...state.branding, ...b };
  const name = state.branding.nome_crm || 'CafiaCRM Kanban';
  const sub = state.branding.subtitulo_crm || '';
  const logo = state.branding.logo_url || '';

  document.title = name;
  el('brand-name').textContent = name;
  el('brand-subtitle').textContent = sub;
  el('login-title').textContent = name;
  el('login-subtitle').textContent = sub;

  if (logo) {
    el('brand-logo').src = logo;
    el('brand-logo').classList.remove('hidden');
    el('brand-badge').classList.add('hidden');
    el('login-logo').src = logo;
    el('login-logo').classList.remove('hidden');
    el('login-badge').classList.add('hidden');
  } else {
    el('brand-logo').classList.add('hidden');
    el('brand-badge').classList.remove('hidden');
    el('login-logo').classList.add('hidden');
    el('login-badge').classList.remove('hidden');
  }
}

async function loadBranding() {
  try {
    applyBranding(await api('/api/branding'));
  } catch {
    // mantém padrão
  }
}

function showLoginScreen() {
  state.user = null;
  el('app-shell').classList.add('hidden');
  el('login-screen').classList.remove('hidden');
}

function showAppShell(user) {
  state.user = user;
  el('login-screen').classList.add('hidden');
  el('app-shell').classList.remove('hidden');
  el('user-info').textContent = `${user.nome} (${user.role})`;

  const isAdmin = user.role === 'admin';
  const isGestorOrAdmin = user.role === 'admin' || user.role === 'gestor';

  el('btn-settings').classList.toggle('hidden', !isAdmin);
  el('btn-campaign').classList.toggle('hidden', !isGestorOrAdmin);
  el('btn-view-bi').classList.toggle('hidden', !isGestorOrAdmin);
}

async function initSession() {
  await loadBranding();
  try {
    const data = await api('/api/auth/me');
    showAppShell(data.user);
    await Promise.all([loadPipelinesAndBoard(), loadMotivosPerda(), loadEvolutionStatus()]);
  } catch {
    showLoginScreen();
  }
}

// ============================================================================
// Pipelines, Negócios & Kanban Enterprise
// ============================================================================
async function loadEvolutionStatus() {
  if (!state.user) return;
  try {
    const data = await api('/api/evolution/status');
    const pill = el('evo-status');
    pill.className = `status-pill status-${data.state || 'unknown'}`;
    el('evo-status-text').textContent = `WhatsApp: ${data.state}`;
  } catch {
    el('evo-status-text').textContent = 'WhatsApp: offline';
  }
}

async function loadMotivosPerda() {
  try {
    const data = await api('/api/v2/motivos-perda');
    state.motivosPerda = data.motivos || [];
    el('loss-reason-select').innerHTML = state.motivosPerda
      .map((m) => `<option value="${m.id}">${escapeHtml(m.nome)}</option>`)
      .join('');
  } catch {
    // ignore
  }
}

async function loadPipelinesAndBoard() {
  if (!state.user) return;
  const pData = await api('/api/v2/pipelines');
  state.pipelines = pData.pipelines || [];
  if (!state.activePipelineId && state.pipelines.length > 0) {
    state.activePipelineId = state.pipelines[0].id;
  }

  el('pipeline-select').innerHTML = state.pipelines
    .map((p) => `<option value="${p.id}" ${p.id === state.activePipelineId ? 'selected' : ''}>${escapeHtml(p.nome)}</option>`)
    .join('');

  await loadDeals();
}

async function loadDeals() {
  if (!state.user || !state.activePipelineId) return;
  const q = encodeURIComponent(el('search-input').value.trim());
  const data = await api(`/api/v2/negocios?pipeline_id=${state.activePipelineId}${q ? `&q=${q}` : ''}`);
  state.negocios = data.negocios || [];

  const activePipe = state.pipelines.find((p) => p.id === state.activePipelineId);
  const etapas = activePipe ? activePipe.etapas : [];

  el('deal-etapa').innerHTML = etapas
    .map((e) => `<option value="${e.id}">${escapeHtml(e.nome)} (${e.probabilidade_pct}%)</option>`)
    .join('');

  renderKpis();
  renderBoard(etapas);
}

function renderKpis() {
  el('kpi-deals').textContent = String(state.negocios.length);
  const total = state.negocios.reduce((acc, n) => acc + Number(n.valor || 0), 0);
  const forecast = state.negocios.reduce(
    (acc, n) => acc + Number(n.valor || 0) * (Number(n.probabilidade_pct || 0) / 100),
    0
  );
  el('kpi-valor').textContent = formatBRL(total);
  el('kpi-forecast').textContent = formatBRL(forecast);
}

function renderBoard(etapas) {
  const board = el('kanban-board');
  board.innerHTML = '';

  for (const etapa of etapas) {
    const cards = state.negocios.filter((n) => n.etapa_id === etapa.id);
    const colValor = cards.reduce((acc, n) => acc + Number(n.valor || 0), 0);

    const col = document.createElement('section');
    col.className = 'kanban-column';
    col.innerHTML = `
      <div class="column-header">
        <div class="column-title-wrap">
          <span class="stage-dot" style="background:${escapeHtml(etapa.cor_hex)}"></span>
          <h2>${escapeHtml(etapa.nome)}</h2>
        </div>
        <div class="column-meta">
          <strong>${cards.length}</strong> &bull; ${etapa.probabilidade_pct}% &bull; ${formatBRL(colValor)}
        </div>
      </div>
      <div class="column-cards"></div>
    `;

    const cardsBox = col.querySelector('.column-cards');
    if (cards.length === 0) {
      cardsBox.innerHTML = '<div class="empty-col">Arraste negócios para cá</div>';
    } else {
      for (const deal of cards) {
        const card = document.createElement('article');
        card.className = 'lead-card';
        card.draggable = true;

        const actTitle = {
          hoje: 'Atividade agendada para hoje',
          atrasada: 'Atividade atrasada',
          futura: 'Atividade futura agendada',
          sem_atividade: 'Sem atividade futura agendada',
        }[deal.indicador_atividade] || '';

        card.innerHTML = `
          <div class="lead-card-top">
            <h3 class="lead-name">${escapeHtml(deal.titulo)}</h3>
            <span class="lead-value">${formatBRL(deal.valor)}</span>
          </div>
          <div class="lead-phone">${escapeHtml(deal.contato_nome || 'Sem contato')} ${deal.empresa_nome ? '• ' + escapeHtml(deal.empresa_nome) : ''}</div>
          <div class="deal-badges">
            <span class="act-dot act-${escapeHtml(deal.indicador_atividade)}" title="${escapeHtml(actTitle)}"></span>
            <span class="lead-time">${escapeHtml(deal.proprietario_nome || '')}</span>
            ${deal.estagnado ? '<span class="badge-rotting">Esfriando</span>' : ''}
          </div>
        `;

        card.addEventListener('dragstart', () => {
          state.dragDealId = deal.id;
          card.classList.add('dragging');
        });
        card.addEventListener('dragend', () => {
          state.dragDealId = null;
          card.classList.remove('dragging');
        });
        card.addEventListener('click', () => openDealDrawer(deal));

        cardsBox.appendChild(card);
      }
    }

    col.addEventListener('dragover', (e) => {
      e.preventDefault();
      col.classList.add('drag-over');
    });
    col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('drag-over');
      if (!state.dragDealId) return;
      await handleDropToStage(state.dragDealId, etapa);
    });

    board.appendChild(col);
  }
}

async function handleDropToStage(dealId, targetEtapa) {
  const deal = state.negocios.find((n) => n.id === dealId);
  if (!deal || deal.etapa_id === targetEtapa.id) return;

  if (targetEtapa.tipo === 'perdido') {
    state.pendingLossMove = { dealId, etapaId: targetEtapa.id };
    el('loss-obs').value = '';
    openModal('modal-loss');
    return;
  }

  try {
    await api(`/api/v2/negocios/${dealId}/stage`, {
      method: 'PATCH',
      body: JSON.stringify({ etapa_id: targetEtapa.id }),
    });
    showToast(`Negócio movido para ${targetEtapa.nome}`);
    await loadDeals();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
}

// ============================================================================
// Drawer 360º (Atividades + Timeline)
// ============================================================================
async function openDealDrawer(deal) {
  state.activeDealId = deal.id;
  el('drawer-title').textContent = deal.titulo;
  el('drawer-meta').textContent = `${formatBRL(deal.valor)} • ${deal.etapa_nome} (${deal.probabilidade_pct}%)`;
  el('deal-drawer').classList.remove('hidden');
  await loadDealTimeline(deal.id);
}

async function loadDealTimeline(dealId) {
  const actBox = el('activities-list');
  const tlBox = el('timeline-list');
  actBox.innerHTML = '<p class="muted">Carregando...</p>';
  tlBox.innerHTML = '<p class="muted">Carregando...</p>';

  try {
    const data = await api(`/api/v2/negocios/${dealId}/timeline`);
    actBox.innerHTML = data.atividades.length
      ? data.atividades
          .map(
            (a) => `
            <div class="act-item ${a.concluida ? 'act-done' : ''}">
              <div>
                <strong>[${escapeHtml(a.tipo)}] ${escapeHtml(a.titulo)}</strong><br/>
                <span class="muted">${formatTime(a.agendada_para)} • ${escapeHtml(a.responsavel_nome || '')}</span>
              </div>
              ${a.concluida ? '' : `<button type="button" class="btn btn-ghost btn-sm btn-done-act" data-act-id="${a.id}">Concluir</button>`}
            </div>
          `
          )
          .join('')
      : '<p class="muted">Nenhuma atividade agendada.</p>';

    actBox.querySelectorAll('.btn-done-act').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/v2/atividades/${btn.dataset.actId}/concluir`, { method: 'PATCH' });
        showToast('Atividade concluída!');
        await loadDealTimeline(dealId);
        await loadDeals();
      });
    });

    tlBox.innerHTML = data.eventos.length
      ? data.eventos
          .map(
            (ev) => `
            <div class="tl-item">
              <div>
                <strong>${escapeHtml(ev.descricao)}</strong><br/>
                <span class="muted">${escapeHtml(ev.usuario_nome || 'Sistema')} • ${formatTime(ev.criado_em)}</span>
              </div>
            </div>
          `
          )
          .join('')
      : '<p class="muted">Sem eventos na timeline.</p>';
  } catch (err) {
    actBox.innerHTML = `<p class="muted">${escapeHtml(err.message)}</p>`;
  }
}

// ============================================================================
// Dashboard BI Comercial
// ============================================================================
async function loadBiDashboard() {
  try {
    const data = await api('/api/v2/bi/dashboard');
    const k = data.kpis;
    el('bi-conversao').textContent = `${k.taxa_conversao_pct}%`;
    el('bi-ticket').textContent = formatBRL(k.ticket_medio);
    el('bi-ciclo').textContent = `${k.ciclo_medio_dias} dias`;
    el('bi-receita').textContent = `${formatBRL(k.receita_ganha)} / ${formatBRL(k.receita_perdida)}`;

    const maxVal = Math.max(1, ...data.forecast.map((f) => Number(f.valor_total || 0)));
    el('bi-funnel-bars').innerHTML = data.forecast
      .map((f) => {
        const pct = Math.round((Number(f.valor_total || 0) / maxVal) * 100);
        return `
          <div class="funnel-row">
            <div><strong>${escapeHtml(f.etapa_nome)}</strong> (${f.total_negocios}) — Total: ${formatBRL(f.valor_total)} | Ponderado: ${formatBRL(f.valor_ponderado)}</div>
            <div class="funnel-bar-bg"><div class="funnel-bar-fill" style="width:${pct}%"></div></div>
          </div>
        `;
      })
      .join('');

    el('bi-ranking-tbody').innerHTML = data.ranking_vendedores
      .map(
        (r) => `
        <tr>
          <td>${escapeHtml(r.vendedor)}</td>
          <td>${r.vendas_ganhas}</td>
          <td>${formatBRL(r.receita_ganha)}</td>
          <td>${r.atividades_concluidas}</td>
        </tr>
      `
      )
      .join('');
  } catch (err) {
    showToast(`Erro ao carregar BI: ${err.message}`);
  }
}

// ============================================================================
// Configurações Admin (Branding, Usuários, Webhooks)
// ============================================================================
function openModal(id) {
  el(id).classList.remove('hidden');
}

function closeModal(id) {
  el(id).classList.add('hidden');
}

function openSettingsModal() {
  el('cfg-nome').value = state.branding.nome_crm || '';
  el('cfg-subtitulo').value = state.branding.subtitulo_crm || '';
  el('cfg-logo-url').value = state.branding.logo_url || '';
  updateLogoPreview(state.branding.logo_url);
  openModal('modal-settings');
  loadUsersTable();
  loadWebhooksTable();
}

function updateLogoPreview(url) {
  const prev = el('cfg-logo-preview');
  if (url) {
    prev.src = url;
    prev.classList.remove('hidden');
  } else {
    prev.classList.add('hidden');
  }
}

async function loadUsersTable() {
  const tbody = el('users-tbody');
  const data = await api('/api/admin/users');
  tbody.innerHTML = data.users
    .map(
      (u) => `
      <tr>
        <td><strong>${escapeHtml(u.nome)}</strong><br/><span class="muted">${escapeHtml(u.email)}</span></td>
        <td>
          <select class="usr-role-select" data-user-id="${u.id}">
            <option value="vendedor" ${u.role === 'vendedor' ? 'selected' : ''}>Vendedor</option>
            <option value="gestor" ${u.role === 'gestor' ? 'selected' : ''}>Gestor</option>
            <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option>
          </select>
        </td>
        <td><span class="badge-status ${u.ativo ? 'badge-enviado' : 'badge-erro'}">${u.ativo ? 'Ativo' : 'Inativo'}</span></td>
        <td>
          <div class="row-actions">
            <button type="button" class="btn btn-ghost btn-sm btn-toggle-user" data-user-id="${u.id}" data-active="${u.ativo}">${u.ativo ? 'Desativar' : 'Ativar'}</button>
            <button type="button" class="btn btn-ghost btn-sm btn-reset-pwd" data-user-id="${u.id}">Senha</button>
          </div>
        </td>
      </tr>
    `
    )
    .join('');

  tbody.querySelectorAll('.usr-role-select').forEach((sel) => {
    sel.addEventListener('change', async () => {
      await api(`/api/admin/users/${sel.dataset.userId}`, {
        method: 'PATCH',
        body: JSON.stringify({ role: sel.value }),
      });
      showToast('Acesso atualizado!');
    });
  });

  tbody.querySelectorAll('.btn-toggle-user').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/admin/users/${btn.dataset.userId}`, {
        method: 'PATCH',
        body: JSON.stringify({ ativo: btn.dataset.active !== 'true' }),
      });
      loadUsersTable();
    });
  });

  tbody.querySelectorAll('.btn-reset-pwd').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nova = prompt('Nova senha (mín. 6 caracteres):');
      if (!nova) return;
      await api(`/api/admin/users/${btn.dataset.userId}`, {
        method: 'PATCH',
        body: JSON.stringify({ senha: nova }),
      });
      showToast('Senha redefinida!');
    });
  });
}

async function loadWebhooksTable() {
  const data = await api('/api/v2/webhooks');
  el('webhooks-tbody').innerHTML = data.webhooks
    .map(
      (w) => `
      <tr>
        <td>${escapeHtml(w.nome)}</td>
        <td><code>${escapeHtml(w.url)}</code></td>
        <td>${escapeHtml((w.eventos || []).join(', '))}</td>
        <td><button type="button" class="btn btn-ghost btn-sm btn-del-wh" data-id="${w.id}">Excluir</button></td>
      </tr>
    `
    )
    .join('');

  el('webhooks-tbody').querySelectorAll('.btn-del-wh').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/v2/webhooks/${btn.dataset.id}`, { method: 'DELETE' });
      loadWebhooksTable();
    });
  });
}

// ============================================================================
// Event Listeners
// ============================================================================
el('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  el('login-error').classList.add('hidden');
  try {
    const res = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: el('login-email').value, senha: el('login-password').value }),
    });
    el('login-password').value = '';
    showAppShell(res.user);
    await Promise.all([loadPipelinesAndBoard(), loadMotivosPerda(), loadEvolutionStatus()]);
  } catch (err) {
    el('login-error').textContent = err.message;
    el('login-error').classList.remove('hidden');
  }
});

el('btn-logout').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  showLoginScreen();
});

el('pipeline-select').addEventListener('change', (e) => {
  state.activePipelineId = Number(e.target.value);
  loadDeals();
});

el('btn-view-kanban').addEventListener('click', () => {
  el('kanban-view').classList.remove('hidden');
  el('bi-view').classList.add('hidden');
  el('btn-view-kanban').className = 'btn btn-sm btn-primary';
  el('btn-view-bi').className = 'btn btn-sm btn-ghost';
});

el('btn-view-bi').addEventListener('click', () => {
  el('kanban-view').classList.add('hidden');
  el('bi-view').classList.remove('hidden');
  el('btn-view-bi').className = 'btn btn-sm btn-primary';
  el('btn-view-kanban').className = 'btn btn-sm btn-ghost';
  loadBiDashboard();
});

document.querySelectorAll('[data-close-drawer]').forEach((n) => n.addEventListener('click', () => el('deal-drawer').classList.add('hidden')));
document.querySelectorAll('[data-close-modal]').forEach((n) => n.addEventListener('click', () => closeModal(n.dataset.closeModal)));

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    btn.classList.add('active');
    el(btn.dataset.tab).classList.remove('hidden');
  });
});

document.querySelectorAll('.drawer-tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.drawer-tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.drawer-tab-panel').forEach((p) => p.classList.add('hidden'));
    btn.classList.add('active');
    el(btn.dataset.dtab).classList.remove('hidden');
  });
});

el('btn-refresh').addEventListener('click', () => {
  loadDeals();
  loadEvolutionStatus();
});

el('search-input').addEventListener('input', () => {
  clearTimeout(el('search-input')._t);
  el('search-input')._t = setTimeout(loadDeals, 250);
});

el('btn-new-deal').addEventListener('click', () => openModal('modal-new-deal'));
el('btn-campaign').addEventListener('click', () => openModal('modal-campaign'));
el('btn-settings').addEventListener('click', openSettingsModal);

el('new-deal-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    let contatoId = null;
    const cNome = el('deal-contato-nome').value.trim();
    const cTel = el('deal-contato-tel').value.trim();
    if (cNome || cTel) {
      const cRes = await api('/api/v2/contatos', {
        method: 'POST',
        body: JSON.stringify({ nome: cNome || 'Contato', telefone: cTel || null }),
      });
      contatoId = cRes.contato.id;
    }

    await api('/api/v2/negocios', {
      method: 'POST',
      body: JSON.stringify({
        titulo: el('deal-titulo').value,
        pipeline_id: state.activePipelineId,
        etapa_id: Number(el('deal-etapa').value),
        valor: Number(el('deal-valor').value || 0),
        contato_id: contatoId,
      }),
    });
    el('new-deal-form').reset();
    closeModal('modal-new-deal');
    showToast('Negócio criado!');
    await loadDeals();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
});

el('loss-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.pendingLossMove) return;
  try {
    await api(`/api/v2/negocios/${state.pendingLossMove.dealId}/stage`, {
      method: 'PATCH',
      body: JSON.stringify({
        etapa_id: state.pendingLossMove.etapaId,
        motivo_perda_id: Number(el('loss-reason-select').value),
        motivo_perda_obs: el('loss-obs').value,
      }),
    });
    state.pendingLossMove = null;
    closeModal('modal-loss');
    showToast('Negócio marcado como Perdido.');
    await loadDeals();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
});

el('activity-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeDealId) return;
  await api(`/api/v2/negocios/${state.activeDealId}/atividades`, {
    method: 'POST',
    body: JSON.stringify({
      tipo: el('act-tipo').value,
      titulo: el('act-titulo').value,
      agendada_para: el('act-data').value,
    }),
  });
  el('act-titulo').value = '';
  showToast('Atividade agendada!');
  await loadDealTimeline(state.activeDealId);
  await loadDeals();
});

el('note-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeDealId) return;
  await api(`/api/v2/negocios/${state.activeDealId}/notas`, {
    method: 'POST',
    body: JSON.stringify({ texto: el('note-texto').value }),
  });
  el('note-texto').value = '';
  showToast('Nota registrada!');
  await loadDealTimeline(state.activeDealId);
});

el('campaign-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const res = await api('/api/campanhas', {
      method: 'POST',
      body: JSON.stringify({
        status_funil: el('campaign-stage').value,
        mensagem: el('campaign-message').value,
      }),
    });
    closeModal('modal-campaign');
    showToast(res.mensagem || 'Disparos enfileirados!');
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
});

el('cfg-logo-file').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file || file.size > 1024 * 1024) return showToast('Máximo 1MB.');
  const r = new FileReader();
  r.onload = () => {
    el('cfg-logo-url').value = String(r.result || '');
    updateLogoPreview(el('cfg-logo-url').value);
  };
  r.readAsDataURL(file);
});

el('btn-remove-logo').addEventListener('click', () => {
  el('cfg-logo-url').value = '';
  updateLogoPreview('');
});

el('branding-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const updated = await api('/api/admin/branding', {
    method: 'PUT',
    body: JSON.stringify({
      nome_crm: el('cfg-nome').value,
      subtitulo_crm: el('cfg-subtitulo').value,
      logo_url: el('cfg-logo-url').value || null,
    }),
  });
  applyBranding(updated);
  showToast('Identidade visual salva!');
});

el('new-user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify({
        nome: el('usr-nome').value,
        email: el('usr-email').value,
        senha: el('usr-senha').value,
        role: el('usr-role').value,
      }),
    });
    el('new-user-form').reset();
    loadUsersTable();
    showToast('Usuário criado!');
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
});

el('webhook-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/api/v2/webhooks', {
    method: 'POST',
    body: JSON.stringify({
      nome: el('wh-nome').value,
      url: el('wh-url').value,
      eventos: ['deal.created', 'deal.stage_changed', 'deal.won', 'deal.lost'],
    }),
  });
  el('webhook-form').reset();
  loadWebhooksTable();
  showToast('Webhook cadastrado!');
});

initSession();
