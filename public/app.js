'use strict';

const PRIORITIES = ['high', 'medium', 'low'];

const COLUMN_TITLES = {
  backlog: 'Бэклог',
  work: 'В работе',
  review: 'На проверке',
  done: 'Готово',
};

let state = null;
let sortables = [];
let lastDragAt = 0;
let pasteHandler = null;
let filterUserId = '';

const $ = (s) => document.querySelector(s);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function wrapAsync(fn) {
  return (...args) => Promise.resolve(fn(...args)).catch((err) => alert(err.message || err));
}

async function api(method, url, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    /* empty body */
  }
  if (res.status === 401 && url !== '/api/login') {
    showLogin();
    throw new Error('Требуется вход');
  }
  if (!res.ok) throw new Error((data && data.error) || 'Ошибка ' + res.status);
  return data;
}

// ---------- views ----------

function showLogin() {
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
}

function showApp() {
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
}

async function loadState() {
  state = await api('GET', '/api/state');
  render();
}

function userById(id) {
  return state.users.find((u) => u.id === id);
}

function render() {
  const admin = state.me.role === 'admin';
  $('#me-label').textContent = state.me.login + (admin ? ' (админ)' : '');
  $('#btn-users').hidden = !admin;
  $('#btn-report').hidden = !admin;
  $('#btn-trash').hidden = !admin;
  $('#btn-new-task').hidden = !admin;
  renderUserFilter(admin);
  $('#board-hint').textContent = admin
    ? 'Клик по карточке — назначение и видимость.'
    : 'Видны только задачи, где ты был или есть назначен.';
  renderBoard();
}

function renderUserFilter(admin) {
  const wrap = $('#filter-user-wrap');
  const sel = $('#filter-user');
  wrap.hidden = !admin;
  if (!admin) return;
  const prev = filterUserId;
  sel.innerHTML =
    '<option value="">Все пользователи</option>' +
    state.users
      .map((u) => '<option value="' + u.id + '">' + esc(u.login) + '</option>')
      .join('');
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  else filterUserId = '';
  sel.onchange = () => {
    filterUserId = sel.value;
    renderBoard();
  };
}

function taskMatchesUserFilter(t) {
  if (!filterUserId) return true;
  if (t.assignees.includes(filterUserId)) return true;
  return (t.history || []).some((h) => h.userId === filterUserId);
}

function renderBoard() {
  const board = $('#board');
  sortables.forEach((s) => s.destroy());
  sortables = [];
  board.innerHTML = '';
  const admin = state.me.role === 'admin';

  for (const col of state.columns) {
    const tasks = state.tasks
      .filter((t) => t.column === col && taskMatchesUserFilter(t))
      .sort((a, b) => a.order - b.order);

    const colEl = document.createElement('section');
    colEl.className = 'column col-' + col;
    colEl.innerHTML =
      '<div class="column-head">' +
      '<span class="column-title"><span class="column-dot"></span>' + esc(COLUMN_TITLES[col] || col) + '</span>' +
      '<span class="column-count">' + pluralTasks(tasks.length) + '</span>' +
      '</div>' +
      '<div class="card-list" data-column="' + esc(col) + '"></div>';
    const list = colEl.querySelector('.card-list');

    for (const t of tasks) {
      const card = document.createElement('article');
      card.className = 'card';
      card.dataset.id = t.id;

      const chips = t.assignees
        .map((id) => {
          const u = userById(id);
          return u ? '<span class="chip">' + esc(u.login) + '</span>' : '';
        })
        .join('');

      const pri = PRIORITIES.includes(t.priority) ? t.priority : 'medium';
      if (pri === 'high') card.classList.add('prio-high');
      if (pri === 'low') card.classList.add('prio-low');
      const priBadge =
        pri === 'high'
          ? '<span class="badge pri-high">Высокий</span>'
          : pri === 'low'
            ? '<span class="badge pri-low">Низкий</span>'
            : '';
      const attCount = (t.attachments || []).length;
      const attBadge = attCount ? '<span class="badge att">📎 ' + attCount + '</span>' : '';

      let badges = '';
      if (admin && t.visibility) {
        const hides = Object.values(t.visibility).filter((m) => m === 'hide').length;
        const shows = Object.values(t.visibility).filter((m) => m === 'show').length;
        if (hides) badges += '<span class="badge hide" title="Скрыта от ' + hides + ' чел.">✕ скрыта</span>';
        if (shows) badges += '<span class="badge show" title="Показана ' + shows + ' чел. вне назначения">★ вне назначения</span>';
      }

      card.innerHTML =
        '<div class="card-title">' + esc(t.title) + '</div>' +
        (t.desc ? '<div class="card-desc">' + esc(t.desc) + '</div>' : '') +
        '<div class="card-meta">' + priBadge + attBadge + chips + badges + '</div>';

      card.addEventListener('click', () => {
        if (Date.now() - lastDragAt < 250) return;
        openTaskModal(t.id);
      });
      list.appendChild(card);
    }

    board.appendChild(colEl);

    if (admin) {
      const quick = document.createElement('form');
      quick.className = 'quick-add';
      quick.innerHTML = '<input type="text" placeholder="Быстрое создание задачи" maxlength="200" autocomplete="off">';
      quick.addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = quick.querySelector('input');
        const title = input.value.trim();
        if (!title) return;
        try {
          await api('POST', '/api/tasks', { title, column: col });
          await loadState();
          const next = document.querySelector('.column.col-' + col + ' .quick-add input');
          if (next) next.focus();
        } catch (err) {
          alert(err.message);
        }
      });
      colEl.insertBefore(quick, list);
    }

    if (typeof Sortable !== 'undefined') {
      sortables.push(
        new Sortable(list, {
          group: 'kanban',
          animation: 150,
          draggable: '.card',
          onEnd: onCardMoved,
        })
      );
    }
  }
}

async function onCardMoved(evt) {
  lastDragAt = Date.now();
  const toCol = evt.to.dataset.column;
  const fromCol = evt.from.dataset.column;
  const idsIn = (el) => [...el.querySelectorAll('.card')].map((c) => c.dataset.id);
  try {
    await api('PATCH', '/api/board', { column: toCol, order: idsIn(evt.to) });
    if (fromCol !== toCol) {
      await api('PATCH', '/api/board', { column: fromCol, order: idsIn(evt.from) });
    }
    await loadState();
  } catch (err) {
    alert('Не удалось переместить: ' + err.message);
    await loadState().catch(() => {});
  }
}

// ---------- modal ----------

function openModal(title, bodyHtml, buttons, opts) {
  const fs = !!(opts && opts.fullscreen);
  const titleHtml = title && typeof title === 'object' ? title.html : '<h3>' + esc(title) + '</h3>';
  const root = $('#modal-root');
  root.innerHTML =
    '<div class="modal-backdrop' + (fs ? ' no-pad' : '') + '"><div class="modal' +
    (fs ? ' modal-full' : '') + '" role="dialog">' +
    '<div class="modal-head">' + titleHtml +
    '<button class="icon-btn" data-close title="Закрыть">×</button></div>' +
    '<div class="modal-body">' + bodyHtml + '</div>' +
    '<div class="modal-foot"></div>' +
    '</div></div>';

  const foot = root.querySelector('.modal-foot');
  for (const b of buttons) {
    const el = document.createElement('button');
    el.className = b.class || 'btn';
    el.textContent = b.label;
    el.addEventListener('click', wrapAsync(b.onClick));
    foot.appendChild(el);
  }

  root.querySelector('[data-close]').addEventListener('click', closeModal);
  root.querySelector('.modal-backdrop').addEventListener('mousedown', (e) => {
    if (e.target.classList.contains('modal-backdrop')) closeModal();
  });
}

function closeModal() {
  if (pasteHandler) {
    document.removeEventListener('paste', pasteHandler);
    pasteHandler = null;
  }
  $('#modal-root').innerHTML = '';
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
});

// ---------- attachments ----------

function columnOptionsHtml(selected) {
  return state.columns
    .map(
      (c) =>
        '<option value="' + esc(c) + '"' + (c === selected ? ' selected' : '') + '>' +
        esc(COLUMN_TITLES[c] || c) + '</option>'
    )
    .join('');
}

function fmtDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function pluralTasks(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return n + ' задача';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return n + ' задачи';
  return n + ' задач';
}

function attachmentsHtml(t) {
  const atts = t.attachments || [];
  let items = '';
  for (const a of atts) {
    items +=
      '<span class="att-item">' +
      '<a href="/uploads/' + a.file + '" target="_blank" rel="noopener" title="' + esc(a.name) + '">' +
      '<img src="/uploads/' + a.file + '" alt="' + esc(a.name) + '" loading="lazy">' +
      '</a>' +
      '<button class="att-del" data-file="' + a.file + '" title="Удалить вложение">×</button>' +
      '</span>';
  }
  const row = atts.length
    ? '<div class="att-row">' + items + '</div>'
    : '<div class="muted small">Пока пусто — вставь скриншот (Ctrl+V) или выбери файл</div>';
  return (
    '<fieldset><legend>Вложения' + (atts.length ? ' (' + atts.length + ')' : '') + '</legend>' +
    row +
    '<div class="att-controls">' +
    '<label class="btn small">Прикрепить файл<input type="file" id="att-file" ' +
    'accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden></label>' +
    '</div>' +
    '</fieldset>'
  );
}

async function uploadFiles(taskId, files) {
  for (const file of files) {
    if (!file.type || !file.type.startsWith('image/')) {
      alert('Только изображения: ' + file.name);
      continue;
    }
    if (file.size > 8 * 1024 * 1024) {
      alert('Файл больше 8 МБ: ' + file.name);
      continue;
    }
    const b64 = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',', 2)[1]);
      r.onerror = () => reject(new Error('Не удалось прочитать файл'));
      r.readAsDataURL(file);
    });
    await api('POST', '/api/tasks/' + taskId + '/attachments', {
      name: file.name,
      mime: file.type,
      data: b64,
    });
  }
  await loadState();
  if (document.querySelector('.modal')) openTaskModal(taskId);
}

function wireAttachments(task) {
  const fileInput = document.getElementById('att-file');
  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (files.length) uploadFiles(task.id, files).catch((err) => alert(err.message));
    });
  }
  document.querySelectorAll('.att-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Удалить вложение?')) return;
      try {
        await api('DELETE', '/api/tasks/' + task.id + '/attachments/' + btn.dataset.file);
        await loadState();
        openTaskModal(task.id);
      } catch (err) {
        alert(err.message);
      }
    });
  });
  if (pasteHandler) document.removeEventListener('paste', pasteHandler);
  pasteHandler = (e) => {
    const files = Array.from((e.clipboardData && e.clipboardData.files) || []).filter(
      (f) => f.type && f.type.startsWith('image/')
    );
    if (!files.length) return;
    e.preventDefault();
    uploadFiles(task.id, files).catch((err) => alert(err.message));
  };
  document.addEventListener('paste', pasteHandler);
}

// ---------- task modals ----------

function wireStatusPill() {
  const sel = document.getElementById('tm-column');
  if (!sel) return;
  sel.addEventListener('change', () => {
    sel.className = 'head-status st-' + sel.value;
  });
}

function openTaskModal(id) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return;
  if (state.me.role === 'admin') openAdminTaskModal(t);
  else openUserTaskModal(t);
}

function openAdminTaskModal(t) {
  const assigneeBoxes = state.users
    .map(
      (u) =>
        '<label class="check-row"><input type="checkbox" name="assignee" value="' +
        u.id +
        '"' +
        (t.assignees.includes(u.id) ? ' checked' : '') +
        '> ' + esc(u.login) + '</label>'
    )
    .join('');

  const visRows = state.users
    .map((u) => {
      const mode = (t.visibility && t.visibility[u.id]) || 'auto';
      return (
        '<label class="vis-row"><span>' + esc(u.login) + '</span>' +
        '<select data-uid="' + u.id + '">' +
        '<option value="auto"' + (mode === 'auto' ? ' selected' : '') + '>по назначению</option>' +
        '<option value="show"' + (mode === 'show' ? ' selected' : '') + '>всегда показывать</option>' +
        '<option value="hide"' + (mode === 'hide' ? ' selected' : '') + '>скрывать</option>' +
        '</select></label>'
      );
    })
    .join('');

  const history = t.history
    .map((h) => {
      const u = userById(h.userId);
      const d = new Date(h.at).toLocaleString('ru-RU');
      return '<li>' + (u ? esc(u.login) : '?') + ' — с ' + d + '</li>';
    })
    .join('');

  const pri = PRIORITIES.includes(t.priority) ? t.priority : 'medium';
  const priSel = (v) => (pri === v ? ' selected' : '');
  const head =
    '<input class="head-title" id="tm-title" value="' + esc(t.title) + '" placeholder="Заголовок задачи">' +
    '<select class="head-status st-' + esc(t.column) + '" id="tm-column" title="Статус">' + columnOptionsHtml(t.column) + '</select>';
  const body =
    '<div class="task-layout">' +
    '<div class="task-main">' +
    '<div class="side-key">Описание</div>' +
    '<textarea id="tm-desc" rows="18">' + esc(t.desc) + '</textarea>' +
    attachmentsHtml(t) +
    '</div>' +
    '<aside class="task-side">' +
    '<div class="side-row"><span>Тип</span><b>Задача</b></div>' +
    '<div class="side-row"><span>Приоритет</span><select id="tm-priority">' +
    '<option value="high"' + priSel('high') + '>Высокий</option>' +
    '<option value="medium"' + priSel('medium') + '>Средний</option>' +
    '<option value="low"' + priSel('low') + '>Низкий</option>' +
    '</select></div>' +
    '<div class="side-row"><span>Номер</span><code class="side-id">№' +
    (t.seq != null ? t.seq : '—') + '</code></div>' +
    '<div class="side-row"><span>Создано</span><span class="muted small">' + fmtDate(t.createdAt) + '</span></div>' +
    '<div class="side-row"><span>Изменено</span><span class="muted small">' + fmtDate(t.updatedAt) + '</span></div>' +
    '<fieldset><legend>Назначено</legend>' +
    (assigneeBoxes || '<span class="muted">Пользователей нет</span>') +
    '</fieldset>' +
    '<fieldset><legend>Видимость</legend>' +
    '<p class="muted small">«по назначению» — видна, если был/есть назначен.</p>' +
    visRows +
    '</fieldset>' +
    '<fieldset><legend>История назначений</legend>' +
    '<ul class="history">' + (history || '<li class="muted">нет</li>') + '</ul></fieldset>' +
    '</aside>' +
    '</div>';

  openModal({ html: head }, body, [
    {
      label: 'В корзину',
      class: 'btn danger',
      onClick: async () => {
        if (!confirm('Отправить задачу в корзину? Оттуда можно восстановить или удалить навсегда.')) return;
        await api('DELETE', '/api/tasks/' + t.id);
        closeModal();
        await loadState();
      },
    },
    {
      label: 'Сохранить',
      class: 'btn primary',
      onClick: async () => {
        const assignees = [...document.querySelectorAll('input[name=assignee]:checked')].map((i) => i.value);
        const visibility = {};
        document.querySelectorAll('.vis-row select').forEach((s) => {
          visibility[s.dataset.uid] = s.value;
        });
        await api('PATCH', '/api/tasks/' + t.id, {
          title: $('#tm-title').value,
          desc: $('#tm-desc').value,
          column: $('#tm-column').value,
          priority: $('#tm-priority').value,
          assignees,
          visibility,
        });
        closeModal();
        await loadState();
      },
    },
    { label: 'Закрыть', class: 'btn', onClick: closeModal },
  ], { fullscreen: true });
  wireAttachments(t);
  wireStatusPill();
}

function openUserTaskModal(t) {
  const chips = t.assignees
    .map((id) => {
      const u = userById(id);
      return u ? '<span class="chip">' + esc(u.login) + '</span>' : '';
    })
    .join('');

  const pri = PRIORITIES.includes(t.priority) ? t.priority : 'medium';
  const priLabel =
    pri === 'high'
      ? '<span class="badge pri-high">Высокий</span>'
      : pri === 'low'
        ? '<span class="badge pri-low">Низкий</span>'
        : '<span class="badge pri-mid">Средний</span>';

  const head =
    '<div class="head-title-text">' + esc(t.title) + '</div>' +
    '<select class="head-status st-' + esc(t.column) + '" id="tm-column" title="Статус">' + columnOptionsHtml(t.column) + '</select>';
  const body =
    '<div class="task-layout">' +
    '<div class="task-main">' +
    '<div class="side-key">Описание</div>' +
    '<textarea id="tm-desc" rows="18">' + esc(t.desc) + '</textarea>' +
    attachmentsHtml(t) +
    '</div>' +
    '<aside class="task-side">' +
    '<div class="side-row"><span>Тип</span><b>Задача</b></div>' +
    '<div class="side-row"><span>Приоритет</span>' + priLabel + '</div>' +
    '<div class="side-row"><span>Назначено</span><span class="card-meta nomargin">' +
    (chips || '<span class="muted small">—</span>') + '</span></div>' +
    '<div class="side-row"><span>Создано</span><span class="muted small">' + fmtDate(t.createdAt) + '</span></div>' +
    '<div class="side-row"><span>Изменено</span><span class="muted small">' + fmtDate(t.updatedAt) + '</span></div>' +
    '</aside>' +
    '</div>';

  openModal({ html: head }, body, [
    {
      label: 'Сохранить',
      class: 'btn primary',
      onClick: async () => {
        await api('PATCH', '/api/tasks/' + t.id, {
          desc: $('#tm-desc').value,
          column: $('#tm-column').value,
        });
        closeModal();
        await loadState();
      },
    },
    { label: 'Закрыть', class: 'btn', onClick: closeModal },
  ], { fullscreen: true });
  wireAttachments(t);
  wireStatusPill();
}

function openNewTaskModal() {
  const assigneeBoxes = state.users
    .map((u) => '<label class="check-row"><input type="checkbox" name="assignee" value="' + u.id + '"> ' + esc(u.login) + '</label>')
    .join('');

  const columnOptions = state.columns
    .map((c) => '<option value="' + esc(c) + '">' + esc(COLUMN_TITLES[c] || c) + '</option>')
    .join('');

  const body =
    '<label>Заголовок <input id="nt-title" required></label>' +
    '<label>Описание <textarea id="nt-desc" rows="4"></textarea></label>' +
    '<label>Колонка <select id="nt-column">' + columnOptions + '</select></label>' +
    '<label>Приоритет <select id="nt-priority">' +
    '<option value="medium" selected>Средний</option>' +
    '<option value="high">Высокий</option>' +
    '<option value="low">Низкий</option>' +
    '</select></label>' +
    '<fieldset><legend>Назначить</legend>' +
    (assigneeBoxes || '<span class="muted">Пользователей нет</span>') +
    '</fieldset>';

  openModal('Новая задача', body, [
    {
      label: 'Создать',
      class: 'btn primary',
      onClick: async () => {
        const title = $('#nt-title').value.trim();
        if (!title) throw new Error('Заголовок обязателен');
        const assignees = [...document.querySelectorAll('input[name=assignee]:checked')].map((i) => i.value);
        await api('POST', '/api/tasks', {
          title,
          desc: $('#nt-desc').value,
          column: $('#nt-column').value,
          priority: $('#nt-priority').value,
          assignees,
        });
        closeModal();
        await loadState();
      },
    },
    { label: 'Отмена', class: 'btn', onClick: closeModal },
  ]);
}

// ---------- users modal ----------

function openUsersModal() {
  const rows = state.users
    .map(
      (u) =>
        '<tr><td>' + esc(u.login) + '</td>' +
        '<td>' + (u.role === 'admin' ? 'админ' : 'юзер') + '</td>' +
        '<td class="row-actions">' +
        '<button class="btn small" data-act="pw" data-id="' + u.id + '">Пароль</button>' +
        '<button class="btn small danger" data-act="del" data-id="' + u.id + '"' +
        (u.id === state.me.id ? ' disabled' : '') + '>Удалить</button>' +
        '</td></tr>'
    )
    .join('');

  const body =
    '<table class="users-table"><thead><tr><th>Логин</th><th>Роль</th><th></th></tr></thead>' +
    '<tbody>' + rows + '</tbody></table>' +
    '<form id="user-add-form"><h4>Новый пользователь</h4>' +
    '<div class="form-row">' +
    '<input name="login" placeholder="логин" required pattern="[a-zA-Z0-9_.\\-]+">' +
    '<input name="password" type="password" placeholder="пароль" required minlength="4">' +
    '<select name="role"><option value="user">юзер</option><option value="admin">админ</option></select>' +
    '<button class="btn primary" type="submit">Создать</button>' +
    '</div></form>';

  openModal('Пользователи', body, [{ label: 'Закрыть', class: 'btn', onClick: closeModal }]);

  $('#user-add-form').addEventListener(
    'submit',
    wrapAsync(async (e) => {
      e.preventDefault();
      const f = e.target;
      await api('POST', '/api/users', { login: f.login.value, password: f.password.value, role: f.role.value });
      await loadState();
      openUsersModal();
    })
  );

  document.querySelectorAll('.users-table [data-act]').forEach((btn) => {
    btn.addEventListener(
      'click',
      wrapAsync(async () => {
        if (btn.dataset.act === 'del') {
          if (!confirm('Удалить пользователя?')) return;
          await api('DELETE', '/api/users/' + btn.dataset.id);
        } else {
          const pw = prompt('Новый пароль (мин. 4 символа):');
          if (!pw) return;
          await api('POST', '/api/users/' + btn.dataset.id + '/password', { password: pw });
        }
        await loadState();
        openUsersModal();
      })
    );
  });
}

// ---------- trash & report ----------

async function openTrashModal() {
  const data = await api('GET', '/api/trash');
  const rows = data.tasks
    .map(
      (t) =>
        '<tr><td>№' + (t.seq != null ? t.seq : '—') + '</td>' +
        '<td>' + esc(t.title) + '</td>' +
        '<td class="muted small">' + fmtDate(t.deletedAt) + '</td>' +
        '<td class="row-actions">' +
        '<button class="btn small" data-act="restore" data-id="' + t.id + '">Восстановить</button>' +
        '<button class="btn small danger" data-act="purge" data-id="' + t.id + '">Навсегда</button>' +
        '</td></tr>'
    )
    .join('');

  const body = data.tasks.length
    ? '<table class="users-table"><thead><tr><th>№</th><th>Задача</th><th>Удалена</th><th></th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table>'
    : '<div class="muted">Корзина пуста.</div>';

  openModal('Корзина', body, [{ label: 'Закрыть', class: 'btn', onClick: closeModal }]);

  document.querySelectorAll('[data-act="restore"]').forEach((btn) => {
    btn.addEventListener(
      'click',
      wrapAsync(async () => {
        await api('POST', '/api/tasks/' + btn.dataset.id + '/restore');
        await loadState();
        openTrashModal();
      })
    );
  });
  document.querySelectorAll('[data-act="purge"]').forEach((btn) => {
    btn.addEventListener(
      'click',
      wrapAsync(async () => {
        if (!confirm('Удалить задачу навсегда? Отменить будет нельзя.')) return;
        await api('DELETE', '/api/tasks/' + btn.dataset.id + '/purge');
        await loadState();
        openTrashModal();
      })
    );
  });
}

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

async function loadReport() {
  const from = $('#rep-from').value;
  const to = $('#rep-to').value;
  const box = $('#rep-result');
  if (!from || !to) {
    box.innerHTML = '<div class="muted">Укажи обе даты.</div>';
    return;
  }
  const data = await api('GET', '/api/report?from=' + from + '&to=' + to);
  if (!data.tasks.length) {
    box.innerHTML = '<div class="muted">За период нет выполненных задач.</div>';
    return;
  }
  const rows = data.tasks
    .map((t) => {
      const who = t.assignees
        .map((id) => {
          const u = userById(id);
          return u ? esc(u.login) : '';
        })
        .filter(Boolean)
        .join(', ');
      const pri =
        t.priority === 'high'
          ? '<span class="badge pri-high">Высокий</span>'
          : t.priority === 'low'
            ? '<span class="badge pri-low">Низкий</span>'
            : '<span class="badge pri-mid">Средний</span>';
      return (
        '<tr><td>№' + (t.seq != null ? t.seq : '—') + '</td>' +
        '<td>' + esc(t.title) + '</td>' +
        '<td>' + pri + '</td>' +
        '<td>' + who + '</td>' +
        '<td class="muted small">' + fmtDate(t.doneAt) + '</td></tr>'
      );
    })
    .join('');
  box.innerHTML =
    '<div class="report-summary">Выполнено задач: <b>' + data.tasks.length + '</b></div>' +
    '<table class="users-table"><thead><tr><th>№</th><th>Задача</th><th>Приоритет</th>' +
    '<th>Исполнители</th><th>Выполнено</th></tr></thead><tbody>' + rows + '</tbody></table>';
}

function openReportModal() {
  const today = new Date();
  const weekAgo = new Date(today.getTime() - 7 * 86400000);
  const body =
    '<div class="form-row report-filter">' +
    '<label>С <input type="date" id="rep-from" value="' + isoDate(weekAgo) + '"></label>' +
    '<label>По <input type="date" id="rep-to" value="' + isoDate(today) + '"></label>' +
    '<button class="btn primary" id="rep-go" type="button">Показать</button>' +
    '</div>' +
    '<div id="rep-result"></div>';

  openModal('Отчёт: выполненные задачи', body, [{ label: 'Закрыть', class: 'btn', onClick: closeModal }]);
  $('#rep-go').addEventListener('click', wrapAsync(loadReport));
  $('#rep-to').addEventListener('change', wrapAsync(loadReport));
  $('#rep-from').addEventListener('change', wrapAsync(loadReport));
  loadReport().catch((err) => {
    $('#rep-result').innerHTML = '<div class="error">' + esc(err.message) + '</div>';
  });
}

// ---------- init ----------

function wireStatic() {
  $('#login-form').addEventListener(
    'submit',
    wrapAsync(async (e) => {
      e.preventDefault();
      const f = e.target;
      const errBox = $('#login-error');
      errBox.hidden = true;
      try {
        await api('POST', '/api/login', { login: f.login.value, password: f.password.value });
        f.password.value = '';
        await loadState();
        showApp();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      }
    })
  );

  $('#btn-logout').addEventListener(
    'click',
    wrapAsync(async () => {
      await api('POST', '/api/logout');
      showLogin();
    })
  );

  $('#btn-new-task').addEventListener('click', openNewTaskModal);
  $('#btn-users').addEventListener('click', openUsersModal);
  $('#btn-trash').addEventListener('click', wrapAsync(openTrashModal));
  $('#btn-report').addEventListener('click', openReportModal);
}

async function init() {
  wireStatic();
  try {
    await loadState();
    showApp();
  } catch (e) {
    showLogin();
  }
}

init();
