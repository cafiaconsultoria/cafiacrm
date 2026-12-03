const STAGE_COLORS = {
  'Novo Lead': '#2563eb',
  'Em Atendimento': '#0ea5e9',
  'Qualificado': '#8b5cf6',
  'Proposta Enviada': '#f59e0b',
  'Fechado': '#16a34a',
  'Perdido': '#dc2626',
};

const state = {
  user: null,
  branding: {
    nome_crm: 'CafiaCRM Kanban',
    subtitulo_crm: 'Evolution API v2 + n8n + PostgreSQL',
    logo_url: null,
  },
  stages: [],
  leads: [],
  templates: [],
  disparosResumo: [],
  activeLeadId: null,
  dragLeadId: null,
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
  if (!iso) return 'Agora';
  const d = new Date(iso);
  return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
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
    const b = await api('/api/branding');
    applyBranding(b);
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

  // Controle de acesso por role
  const isAdmin = user.role === 'admin';
  const canCampaign = user.role === 'admin' || user.role === 'gestor';

  el('btn-settings').classList.toggle('hidden', !isAdmin);
  el('btn-campaign').classList.toggle('hidden', !canCampaign);
}

async function initSession() {
  await loadBranding();
  try {
    const data = await api('/api/auth/me');
    showAppShell(data.user);
    await Promise.all([loadBoard(), loadEvolutionStatus()]);
  } catch {
    showLoginScreen();
  }
}

// ============================================================================
// Quadro Kanban & Evolution Status
// ============================================================================
async function loadEvolutionStatus() {
  if (!state.user) return;
  try {
    const data = await api('/api/evolution/status');
    const pill = el('evo-status');
    const txt = el('evo-status-text');
    pill.className = `status-pill status-${data.state || 'unknown'}`;
    txt.textContent = `WhatsApp (${data.instance}): ${data.state}`;
  } catch {
    el('evo-status-text').textContent = 'WhatsApp: offline';
  }
}

async function loadBoard() {
  if (!state.user) return;
  const q = encodeURIComponent(el('search-input').value.trim());
  const data = await api(`/api/board${q ? `?q=${q}` : ''}`);
  state.stages = data.stages || [];
  state.leads = data.leads || [];
  state.templates = data.templates || [];
  state.disparosResumo = data.disparosResumo || [];

  renderKpis();
  renderSelectOptions();
  renderBoard();
}

function renderKpis() {
  el('kpi-leads').textContent = String(state.leads.length);
  const totalValor = state.leads.reduce((acc, l) => acc + Number(l.valor_estimado || 0), 0);
  el('kpi-valor').textContent = formatBRL(totalValor);

  const pendentes = state.disparosResumo.find((d) => d.status_envio === 'pendente');
  el('kpi-fila').textContent = String(pendentes ? pendentes.quantidade : 0);
}

function renderSelectOptions() {
  const stageSelects = ['edit-status', 'new-status', 'campaign-stage'];
  for (const id of stageSelects) {
    const select = el(id);
    const current = select.value;
    select.innerHTML = state.stages
      .map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`)
      .join('');
    if (current && state.stages.includes(current)) select.value = current;
  }

  const tplOptions = state.templates
    .map((t) => `<option value="${t.id}">${escapeHtml(t.nome_template)}</option>`)
    .join('');

  el('chat-template-select').innerHTML = `<option value="">Usar template rápido...</option>${tplOptions}`;
  el('campaign-template').innerHTML = `<option value="">Mensagem personalizada</option>${tplOptions}`;
}

function renderBoard() {
  const board = el('kanban-board');
  board.innerHTML = '';

  for (const stage of state.stages) {
    const cards = state.leads.filter((l) => l.status_funil === stage);
    const colValor = cards.reduce((acc, l) => acc + Number(l.valor_estimado || 0), 0);

    const col = document.createElement('section');
    col.className = 'kanban-column';
    col.dataset.stage = stage;

    col.innerHTML = `
      <div class="column-header">
        <div class="column-title-wrap">
          <span class="stage-dot" style="background:${STAGE_COLORS[stage] || '#2563eb'}"></span>
          <h2>${escapeHtml(stage)}</h2>
        </div>
        <div class="column-meta">
          <strong>${cards.length}</strong> &bull; ${formatBRL(colValor)}
        </div>
      </div>
      <div class="column-cards"></div>
    `;

    const cardsContainer = col.querySelector('.column-cards');

    if (cards.length === 0) {
      cardsContainer.innerHTML = '<div class="empty-col">Arraste leads para esta coluna</div>';
    } else {
      for (const lead of cards) {
        const card = document.createElement('article');
        card.className = 'lead-card';
        card.draggable = true;
        card.dataset.id = String(lead.id);

        const tagsHtml = (lead.tags || [])
          .slice(0, 3)
          .map((t) => `<span class="tag">${escapeHtml(t)}</span>`)
          .join('');

        card.innerHTML = `
          <div class="lead-card-top">
            <h3 class="lead-name">${escapeHtml(lead.nome)}</h3>
            <span class="lead-value">${Number(lead.valor_estimado) > 0 ? formatBRL(lead.valor_estimado) : ''}</span>
          </div>
          <div class="lead-phone">${escapeHtml(lead.telefone)}</div>
          <p class="lead-preview">${escapeHtml(lead.ultima_mensagem || 'Sem mensagens registradas ainda')}</p>
          <div class="lead-footer">
            <div class="tags-wrap">${tagsHtml}</div>
            <span class="lead-time">${formatTime(lead.ultima_interacao || lead.data_criacao)}</span>
          </div>
        `;

        card.addEventListener('dragstart', () => {
          state.dragLeadId = lead.id;
          card.classList.add('dragging');
        });
        card.addEventListener('dragend', () => {
          state.dragLeadId = null;
          card.classList.remove('dragging');
        });
        card.addEventListener('click', () => openDrawer(lead.id));

        cardsContainer.appendChild(card);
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
      if (!state.dragLeadId) return;
      await moveLeadStage(state.dragLeadId, stage);
    });

    board.appendChild(col);
  }
}

async function moveLeadStage(leadId, targetStage) {
  const lead = state.leads.find((l) => l.id === leadId);
  if (!lead || lead.status_funil === targetStage) return;

  const prevStage = lead.status_funil;
  lead.status_funil = targetStage;
  renderBoard();

  try {
    await api(`/api/leads/${leadId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status_funil: targetStage }),
    });
    showToast(`Lead "${lead.nome}" movido para ${targetStage}`);
    await loadBoard();
  } catch (err) {
    lead.status_funil = prevStage;
    renderBoard();
    showToast(`Erro ao mover lead: ${err.message}`);
  }
}

async function openDrawer(leadId) {
  const lead = state.leads.find((l) => l.id === leadId);
  if (!lead) return;
  state.activeLeadId = leadId;

  el('drawer-title').textContent = lead.nome;
  el('drawer-phone').textContent = `WhatsApp: ${lead.telefone}`;
  el('edit-nome').value = lead.nome || '';
  el('edit-status').value = lead.status_funil;
  el('edit-valor').value = lead.valor_estimado || 0;
  el('edit-tags').value = (lead.tags || []).join(', ');
  el('edit-notas').value = lead.notas || '';

  el('lead-drawer').classList.remove('hidden');
  await loadChatMessages(leadId);
}

function closeDrawer() {
  state.activeLeadId = null;
  el('lead-drawer').classList.add('hidden');
}

async function loadChatMessages(leadId) {
  const box = el('chat-messages');
  box.innerHTML = '<p class="muted">Carregando histórico...</p>';
  try {
    const data = await api(`/api/leads/${leadId}/messages`);
    if (!data.messages.length) {
      box.innerHTML = '<p class="muted">Nenhuma mensagem registrada para este contato.</p>';
      return;
    }
    box.innerHTML = data.messages
      .map(
        (m) => `
        <div class="msg-bubble msg-${m.direcao}">
          <div>${escapeHtml(m.conteudo)}</div>
          <span class="msg-time">${formatTime(m.criado_em)}</span>
        </div>
      `
      )
      .join('');
    box.scrollTop = box.scrollHeight;
  } catch (err) {
    box.innerHTML = `<p class="muted">Erro: ${escapeHtml(err.message)}</p>`;
  }
}

function openModal(id) {
  el(id).classList.remove('hidden');
}

function closeModal(id) {
  el(id).classList.add('hidden');
}

async function loadQueueTable() {
  const tbody = el('queue-tbody');
  tbody.innerHTML = '<tr><td colspan="6">Carregando...</td></tr>';
  try {
    const data = await api('/api/campanhas');
    if (!data.disparos.length) {
      tbody.innerHTML = '<tr><td colspan="6">Nenhum disparo registrado na fila.</td></tr>';
      return;
    }
    tbody.innerHTML = data.disparos
      .map(
        (d) => `
        <tr>
          <td>#${d.id}</td>
          <td><strong>${escapeHtml(d.lead_nome)}</strong><br/><span class="muted">${escapeHtml(d.lead_telefone)}</span></td>
          <td><span class="badge-status badge-${escapeHtml(d.status_envio)}">${escapeHtml(d.status_envio)}</span></td>
          <td>${d.tentativas}</td>
          <td>${formatTime(d.agendado_para)}</td>
          <td>${d.enviado_em ? formatTime(d.enviado_em) : '-'}</td>
        </tr>
      `
      )
      .join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6">${escapeHtml(err.message)}</td></tr>`;
  }
}

// ============================================================================
// Painel de Configurações (Admin: Branding & Usuários)
// ============================================================================
function openSettingsModal() {
  el('cfg-nome').value = state.branding.nome_crm || '';
  el('cfg-subtitulo').value = state.branding.subtitulo_crm || '';
  el('cfg-logo-url').value = state.branding.logo_url || '';
  el('cfg-logo-file').value = '';
  updateLogoPreview(state.branding.logo_url);
  openModal('modal-settings');
  loadUsersTable();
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
  tbody.innerHTML = '<tr><td colspan="4">Carregando usuários...</td></tr>';
  try {
    const data = await api('/api/admin/users');
    tbody.innerHTML = data.users
      .map(
        (u) => `
        <tr>
          <td>
            <strong>${escapeHtml(u.nome)}</strong><br/>
            <span class="muted">${escapeHtml(u.email)}</span>
          </td>
          <td>
            <select class="usr-role-select" data-user-id="${u.id}">
              <option value="atendente" ${u.role === 'atendente' ? 'selected' : ''}>Atendente</option>
              <option value="gestor" ${u.role === 'gestor' ? 'selected' : ''}>Gestor</option>
              <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option>
            </select>
          </td>
          <td>
            <span class="badge-status ${u.ativo ? 'badge-enviado' : 'badge-erro'}">
              ${u.ativo ? 'Ativo' : 'Inativo'}
            </span>
          </td>
          <td>
            <div class="row-actions">
              <button type="button" class="btn btn-ghost btn-sm btn-toggle-user" data-user-id="${u.id}" data-active="${u.ativo}">
                ${u.ativo ? 'Desativar' : 'Ativar'}
              </button>
              <button type="button" class="btn btn-ghost btn-sm btn-reset-pwd" data-user-id="${u.id}">
                Senha
              </button>
              <button type="button" class="btn btn-ghost btn-sm btn-del-user" data-user-id="${u.id}">
                Excluir
              </button>
            </div>
          </td>
        </tr>
      `
      )
      .join('');

    tbody.querySelectorAll('.usr-role-select').forEach((sel) => {
      sel.addEventListener('change', async () => {
        try {
          await api(`/api/admin/users/${sel.dataset.userId}`, {
            method: 'PATCH',
            body: JSON.stringify({ role: sel.value }),
          });
          showToast('Tipo de acesso atualizado!');
        } catch (err) {
          showToast(`Erro: ${err.message}`);
          loadUsersTable();
        }
      });
    });

    tbody.querySelectorAll('.btn-toggle-user').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nextActive = btn.dataset.active !== 'true';
        try {
          await api(`/api/admin/users/${btn.dataset.userId}`, {
            method: 'PATCH',
            body: JSON.stringify({ ativo: nextActive }),
          });
          showToast(nextActive ? 'Usuário ativado!' : 'Usuário desativado!');
          loadUsersTable();
        } catch (err) {
          showToast(`Erro: ${err.message}`);
        }
      });
    });

    tbody.querySelectorAll('.btn-reset-pwd').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const nova = prompt('Digite a nova senha (mínimo 6 caracteres):');
        if (!nova) return;
        try {
          await api(`/api/admin/users/${btn.dataset.userId}`, {
            method: 'PATCH',
            body: JSON.stringify({ senha: nova }),
          });
          showToast('Senha redefinida com sucesso!');
        } catch (err) {
          showToast(`Erro: ${err.message}`);
        }
      });
    });

    tbody.querySelectorAll('.btn-del-user').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm('Deseja realmente excluir este usuário?')) return;
        try {
          await api(`/api/admin/users/${btn.dataset.userId}`, { method: 'DELETE' });
          showToast('Usuário excluído!');
          loadUsersTable();
        } catch (err) {
          showToast(`Erro: ${err.message}`);
        }
      });
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4">${escapeHtml(err.message)}</td></tr>`;
  }
}

// ============================================================================
// Event Listeners
// ============================================================================
el('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = el('login-error');
  errBox.classList.add('hidden');
  try {
    const res = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: el('login-email').value,
        senha: el('login-password').value,
      }),
    });
    el('login-password').value = '';
    showAppShell(res.user);
    await Promise.all([loadBoard(), loadEvolutionStatus()]);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
});

el('btn-logout').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  showLoginScreen();
});

document.querySelectorAll('[data-close-drawer]').forEach((node) => {
  node.addEventListener('click', closeDrawer);
});

document.querySelectorAll('[data-close-modal]').forEach((node) => {
  node.addEventListener('click', () => closeModal(node.dataset.closeModal));
});

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    btn.classList.add('active');
    el(btn.dataset.tab).classList.remove('hidden');
  });
});

el('btn-refresh').addEventListener('click', () => {
  loadBoard();
  loadEvolutionStatus();
});

el('search-input').addEventListener('input', () => {
  clearTimeout(el('search-input')._t);
  el('search-input')._t = setTimeout(loadBoard, 250);
});

el('btn-new-lead').addEventListener('click', () => openModal('modal-new-lead'));
el('btn-campaign').addEventListener('click', () => openModal('modal-campaign'));
el('btn-settings').addEventListener('click', openSettingsModal);
el('btn-queue').addEventListener('click', () => {
  openModal('modal-queue');
  loadQueueTable();
});

el('btn-reload-chat').addEventListener('click', () => {
  if (state.activeLeadId) loadChatMessages(state.activeLeadId);
});

el('chat-template-select').addEventListener('change', (e) => {
  const tpl = state.templates.find((t) => String(t.id) === e.target.value);
  if (tpl) el('chat-input').value = tpl.corpo_mensagem;
});

el('campaign-template').addEventListener('change', (e) => {
  const tpl = state.templates.find((t) => String(t.id) === e.target.value);
  if (tpl) el('campaign-message').value = tpl.corpo_mensagem;
});

el('cfg-logo-file').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (file.size > 1024 * 1024) {
    showToast('A imagem deve ter no máximo 1MB.');
    e.target.value = '';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    el('cfg-logo-url').value = String(reader.result || '');
    updateLogoPreview(el('cfg-logo-url').value);
  };
  reader.readAsDataURL(file);
});

el('cfg-logo-url').addEventListener('input', (e) => {
  updateLogoPreview(e.target.value.trim());
});

el('btn-remove-logo').addEventListener('click', () => {
  el('cfg-logo-url').value = '';
  el('cfg-logo-file').value = '';
  updateLogoPreview('');
});

el('branding-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const updated = await api('/api/admin/branding', {
      method: 'PUT',
      body: JSON.stringify({
        nome_crm: el('cfg-nome').value,
        subtitulo_crm: el('cfg-subtitulo').value,
        logo_url: el('cfg-logo-url').value || null,
      }),
    });
    applyBranding(updated);
    showToast('Identidade visual atualizada!');
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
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
    showToast('Usuário criado com sucesso!');
    loadUsersTable();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
});

el('lead-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeLeadId) return;

  const tags = el('edit-tags')
    .value.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    await api(`/api/leads/${state.activeLeadId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        nome: el('edit-nome').value,
        status_funil: el('edit-status').value,
        valor_estimado: Number(el('edit-valor').value || 0),
        tags,
        notas: el('edit-notas').value,
      }),
    });
    showToast('Lead atualizado com sucesso!');
    await loadBoard();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
});

el('chat-send-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeLeadId) return;
  const msg = el('chat-input').value.trim();
  if (!msg) return;

  try {
    await api(`/api/leads/${state.activeLeadId}/send`, {
      method: 'POST',
      body: JSON.stringify({ mensagem: msg }),
    });
    el('chat-input').value = '';
    showToast('Mensagem enviada via Evolution API!');
    await loadChatMessages(state.activeLeadId);
    await loadBoard();
  } catch (err) {
    showToast(`Falha no envio: ${err.message}`);
  }
});

el('new-lead-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const tags = el('new-tags')
    .value.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    await api('/api/leads', {
      method: 'POST',
      body: JSON.stringify({
        nome: el('new-nome').value,
        telefone: el('new-telefone').value,
        status_funil: el('new-status').value,
        valor_estimado: Number(el('new-valor').value || 0),
        tags,
      }),
    });
    el('new-lead-form').reset();
    closeModal('modal-new-lead');
    showToast('Lead criado no Kanban!');
    await loadBoard();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
});

el('campaign-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const tplId = el('campaign-template').value ? Number(el('campaign-template').value) : null;
  try {
    const res = await api('/api/campanhas', {
      method: 'POST',
      body: JSON.stringify({
        status_funil: el('campaign-stage').value,
        template_id: tplId,
        mensagem: el('campaign-message').value,
      }),
    });
    closeModal('modal-campaign');
    showToast(res.mensagem || 'Disparos enfileirados!');
    await loadBoard();
  } catch (err) {
    showToast(`Erro: ${err.message}`);
  }
});

// Inicialização
initSession();
setInterval(() => {
  if (state.user) loadBoard();
}, 15000);
