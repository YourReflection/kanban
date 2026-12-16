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
let filterPriority = '';
let filterMine = false;
let filterStuck = false;
let paletteOpen = false;
let viewMode = 'board';
try {
  if (localStorage.getItem('kb-view') === 'list') viewMode = 'list';
} catch (e) {
  /* private mode */
}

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
  $('#btn-dashboard').hidden = !admin;
  $('#btn-trash').hidden = !admin;
  $('#btn-new-task').hidden = !admin;
  renderUserFilter(admin);
  renderPrioPill();
  $('#board-hint').textContent = admin
    ? 'Клик по карточке — назначение и видимость. Ctrl+K — поиск.'
    : 'Видны только задачи, где ты был или есть назначен. Ctrl+K — поиск.';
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

const STUCK_MS = 7 * 24 * 3600 * 1000;

function isStuck(t) {
  if (t.column !== 'work' && t.column !== 'review') return false;
  const ts = Date.parse(t.updatedAt || t.createdAt || '');
  if (!ts) return false;
  return Date.now() - ts > STUCK_MS;
}

function taskMatchesUserFilter(t) {
  if (filterPriority && t.priority !== filterPriority) return false;
  if (filterMine) {
    const me = state.me.id;
    if (!(t.assignees.includes(me) || (t.history || []).some((h) => h.userId === me))) return false;
  }
  if (filterStuck && !isStuck(t)) return false;
  if (!filterUserId) return true;
  if (t.assignees.includes(filterUserId)) return true;
  return (t.history || []).some((h) => h.userId === filterUserId);
}

function pluralHigh(n) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'высокая';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'высокие';
  return 'высоких';
}

function pluralStuck(n) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'зависшая';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'зависшие';
  return 'зависших';
}

function renderPrioPill() {
  const pill = $('#prio-pill');
  const n = state.tasks.filter((t) => t.priority === 'high').length;
  if (!n) {
    pill.hidden = true;
    filterPriority = '';
  } else {
    pill.hidden = false;
    pill.textContent = '⚡ ' + n + ' ' + pluralHigh(n);
    pill.classList.toggle('on', filterPriority === 'high');
  }

  const stuckPill = $('#stuck-pill');
  const stuck = state.tasks.filter(isStuck).length;
  if (!stuck) {
    stuckPill.hidden = true;
    filterStuck = false;
  } else {
    stuckPill.hidden = false;
    stuckPill.textContent = '⏳ ' + stuck + ' ' + pluralStuck(stuck);
    stuckPill.classList.toggle('on', filterStuck);
  }

  const minePill = $('#mine-pill');
  minePill.classList.toggle('on', filterMine);

  const viewBtn = $('#btn-view');
  viewBtn.textContent = viewMode === 'list' ? '▦ Доска' : '☰ Список';
  viewBtn.title = viewMode === 'list' ? 'Вернуться к карточкам' : 'Список задач таблицей';
}

function priorityBadgeHtml(t) {
  const pri = PRIORITIES.includes(t.priority) ? t.priority : 'medium';
  if (pri === 'high') return '<span class="badge pri-high">Высокий</span>';
  if (pri === 'low') return '<span class="badge pri-low">Низкий</span>';
  return '<span class="badge pri-mid">Средний</span>';
}

function assigneesHtml(t) {
  const chips = t.assignees
    .map((id) => {
      const u = userById(id);
      return u ? '<span class="chip">' + esc(u.login) + '</span>' : '';
    })
    .join('');
  return chips || '<span class="muted small">—</span>';
}

// list view: one table over all visible tasks (board-planner list mode)
function renderList() {
  const board = $('#board');
  const admin = state.me.role === 'admin';
  const order = { backlog: 0, work: 1, review: 2, done: 3 };
  const tasks = state.tasks
    .filter((t) => taskMatchesUserFilter(t))
    .sort((a, b) => (order[a.column] ?? 9) - (order[b.column] ?? 9) || a.order - b.order);

  if (!tasks.length) {
    board.innerHTML = '<div class="list-empty muted">Под фильтр ничего не попало.</div>';
    return;
  }

  const rows = tasks
    .map((t) => {
      const stuck = isStuck(t);
      const attCount = (t.attachments || []).length;
      let vis = '';
      if (admin && t.visibility) {
        const hides = Object.values(t.visibility).filter((m) => m === 'hide').length;
        const shows = Object.values(t.visibility).filter((m) => m === 'show').length;
        if (hides) vis += '<span class="badge hide" title="Скрыта от ' + hides + ' чел.">✕ скрыта</span> ';
        if (shows) vis += '<span class="badge show" title="Показана ' + shows + ' чел.">★ вне назначения</span>';
      }
      return (
        '<tr data-id="' + esc(t.id) + '" class="list-row' + (stuck ? ' is-stuck' : '') + '">' +
        '<td class="li-seq">№' + (t.seq != null ? t.seq : '—') + '</td>' +
        '<td class="li-title">' + esc(t.title) +
        (stuck ? ' <span class="badge stuck-badge" title="Больше 7 дней без изменений">⏳</span>' : '') +
        '</td>' +
        '<td><span class="li-col li-col-' + esc(t.column) + '">' +
        esc(COLUMN_TITLES[t.column] || t.column) + '</span></td>' +
        '<td>' + priorityBadgeHtml(t) + '</td>' +
        '<td class="li-who">' + assigneesHtml(t) + (attCount ? ' <span class="badge att">📎' + attCount + '</span>' : '') + '</td>' +
        '<td class="li-vis">' + vis + '</td>' +
        '<td class="li-date muted small">' + fmtDate(t.updatedAt) + '</td>' +
        '</tr>'
      );
    })
    .join('');

  board.innerHTML =
    '<div class="list-wrap"><table class="list-table"><thead><tr>' +
    '<th>№</th><th>Задача</th><th>Статус</th><th>Приоритет</th><th>Исполнители</th><th>Видимость</th><th>Изменено</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table></div>';

  board.querySelectorAll('.list-row').forEach((tr) => {
    tr.addEventListener('click', () => openTaskModal(tr.dataset.id));
  });
}

function renderBoard() {
  const board = $('#board');
  sortables.forEach((s) => s.destroy());
  sortables = [];
  board.innerHTML = '';
  const admin = state.me.role === 'admin';

  if (viewMode === 'list') {
    renderList();
    return;
  }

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
  if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K' || e.code === 'KeyK')) {
    e.preventDefault();
    if (paletteOpen) closePalette();
    else openPalette();
    return;
  }
  if (e.key === 'Escape') {
    if (paletteOpen) closePalette();
    else closeModal();
  }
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
    '<div class="triage" id="nt-triage"></div>' +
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
  wireTriage();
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

// ---------- theme ----------

function currentTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  try {
    localStorage.setItem('kb-theme', t);
  } catch (e) {
    /* private mode */
  }
}

// ---------- command palette (Ctrl+K) ----------

function openPalette() {
  if (paletteOpen) return;
  paletteOpen = true;
  const root = $('#palette-root');
  root.innerHTML =
    '<div class="palette-backdrop"><div class="palette" role="dialog">' +
    '<div class="palette-input-row">' +
    '<span class="palette-ico">⌕</span>' +
    '<input id="palette-q" placeholder="Искать задачи или ввести команду…" autocomplete="off">' +
    '<kbd>Esc</kbd>' +
    '</div>' +
    '<ul class="palette-list" id="palette-list"></ul>' +
    '</div></div>';

  const input = $('#palette-q');
  let active = 0;
  let items = [];

  const commands = [
    { label: 'Новая задача', hint: 'админ', run: () => openNewTaskModal(), adminOnly: true },
    { label: 'Отчёт за период', run: () => openReportModal(), adminOnly: true },
    { label: 'Дашборд', run: () => openDashboardModal(), adminOnly: true },
    {
      label: viewMode === 'list' ? 'Вид: доска (карточки)' : 'Вид: список (таблица)',
      run: () => {
        viewMode = viewMode === 'list' ? 'board' : 'list';
        try {
          localStorage.setItem('kb-view', viewMode);
        } catch (e) {
          /* private mode */
        }
        render();
      },
    },
    { label: filterMine ? 'Показать все задачи' : 'Только мои задачи', run: () => { filterMine = !filterMine; render(); } },
    { label: filterStuck ? 'Показать все задачи' : 'Только зависшие (>7 дней)', run: () => { filterStuck = !filterStuck; render(); } },
    { label: 'Корзина', run: () => openTrashModal(), adminOnly: true },
    { label: 'Пользователи', run: () => openUsersModal(), adminOnly: true },
    {
      label: currentTheme() === 'dark' ? 'Светлая тема' : 'Тёмная тема',
      run: () => applyTheme(currentTheme() === 'dark' ? 'light' : 'dark'),
    },
    {
      label: 'Сбросить фильтры',
      run: () => {
        filterUserId = '';
        filterPriority = '';
        filterMine = false;
        filterStuck = false;
        render();
      },
    },
    { label: 'Выйти', run: () => api('POST', '/api/logout').then(showLogin) },
  ];

  // simple relevance: substring in title beats substring in desc; №N matches by seq
  function searchTasks(q) {
    const query = q.trim().toLowerCase();
    if (query.length < 2) return [];
    const numMatch = query.match(/#?(\d{1,6})$/);
    const out = [];
    for (const t of state.tasks) {
      const title = t.title.toLowerCase();
      const desc = (t.desc || '').toLowerCase();
      let score = 0;
      if (numMatch && String(t.seq) === numMatch[1]) score = 1;
      if (!score && title.startsWith(query)) score = 0.95;
      if (!score && title.includes(query)) score = 0.8;
      if (!score && desc.includes(query)) score = 0.5;
      if (!score) {
        // word-level match for multi-word queries
        const words = query.split(/\s+/).filter((w) => w.length >= 3);
        if (words.length) {
          const hit = words.filter((w) => title.includes(w) || desc.includes(w)).length;
          if (hit) score = 0.35 + (0.4 * hit) / words.length;
        }
      }
      if (score) out.push({ task: t, score });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, 8);
  }

  function renderList() {
    const q = input.value;
    const hits = searchTasks(q);
    const query = q.trim().toLowerCase();
    const cmds = commands.filter((c) => !c.adminOnly || state.me.role === 'admin')
      .filter((c) => !query || c.label.toLowerCase().includes(query));

    items = [
      ...hits.map((h) => ({ kind: 'task', task: h.task, score: h.score })),
      ...cmds.map((c) => ({ kind: 'cmd', cmd: c })),
    ];
    if (active >= items.length) active = Math.max(0, items.length - 1);

    const list = $('#palette-list');
    if (!items.length) {
      list.innerHTML = '<li class="palette-empty">Ничего не найдено.</li>';
      return;
    }
    let html = '';
    let section = '';
    items.forEach((it, i) => {
      const head = it.kind === 'task' ? 'Задачи' : 'Команды';
      if (head !== section) {
        section = head;
        html += '<li class="palette-group">' + head + '</li>';
      }
      if (it.kind === 'task') {
        const t = it.task;
        const pri = PRIORITIES.includes(t.priority) ? t.priority : 'medium';
        html +=
          '<li><button class="palette-item' + (i === active ? ' active' : '') + '" data-i="' + i + '">' +
          '<span class="pi-dot col-' + esc(t.column) + '"></span>' +
          '<span class="pi-seq">№' + (t.seq != null ? t.seq : '—') + '</span>' +
          '<span class="pi-title">' + esc(t.title) + '</span>' +
          '<span class="pi-meta">' + esc(COLUMN_TITLES[t.column] || t.column) +
          (pri === 'high' ? ' · ⚡' : '') + '</span>' +
          (it.score < 1 ? '<span class="pi-match">' + Math.round(it.score * 100) + '%</span>' : '') +
          '</button></li>';
      } else {
        html +=
          '<li><button class="palette-item' + (i === active ? ' active' : '') + '" data-i="' + i + '">' +
          '<span class="pi-title">' + esc(it.cmd.label) + '</span>' +
          (it.cmd.hint ? '<kbd>' + esc(it.cmd.hint) + '</kbd>' : '') +
          '</button></li>';
      }
    });
    list.innerHTML = html;
    list.querySelectorAll('.palette-item').forEach((btn) => {
      btn.addEventListener('click', () => runItem(Number(btn.dataset.i)));
    });
  }

  function runItem(i) {
    const it = items[i];
    if (!it) return;
    closePalette();
    if (it.kind === 'task') openTaskModal(it.task.id);
    else it.cmd.run();
  }

  input.addEventListener('input', () => {
    active = 0;
    renderList();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      active = Math.min(items.length - 1, active + 1);
      renderList();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      active = Math.max(0, active - 1);
      renderList();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runItem(active);
    }
  });
  root.querySelector('.palette-backdrop').addEventListener('mousedown', (e) => {
    if (e.target.classList.contains('palette-backdrop')) closePalette();
  });

  renderList();
  input.focus();
}

function closePalette() {
  if (!paletteOpen) return;
  paletteOpen = false;
  $('#palette-root').innerHTML = '';
}

// ---------- triage while creating a task (client-side) ----------

const TRIAGE_STOP = new Set([
  'и','в','во','на','с','со','по','для','от','до','из','за','о','об','у','к','ко','не','нет','а','но','или',
  'что','как','это','этот','та','то','ты','вы','мы','он','она','они','я','мне','мной','есть','бы','же','ли',
  'the','a','an','of','to','in','on','for','is','are','and','or','not','with','it','this','that',
]);

function triageTokens(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^a-zа-я0-9]+/)
    .filter((w) => w.length >= 3 && !TRIAGE_STOP.has(w));
}

const TRIAGE_RULES = [
  { pri: 'high', words: ['срочно','горит','упал','упала','упали','не работает','недоступно','ошибка','сбой','сломал','сломана','пропал','пропали','недостача','битый','завис','блокирует','критично','потеря','потерян','не открывается','не печатает','не сканирует'], reason: 'в заголовке слова-маркеры сбоя или потери данных' },
  { pri: 'low', words: ['документац','инструкц','подсказ','описать','стиль','оформлен','предложени','на будущее','желательно','стоит добавить','хорошо бы','мелоч','космет'], reason: 'похоже на задачу «на потом», а не на срочную' },
];

function suggestPriority(text) {
  const t = String(text || '').toLowerCase().replace(/ё/g, 'е');
  for (const rule of TRIAGE_RULES) {
    const hit = rule.words.find((w) => t.includes(w));
    if (hit) return { priority: rule.pri, reason: rule.reason + ' («' + hit + '»)' };
  }
  return null;
}

function findDuplicates(title, desc, limit) {
  const words = triageTokens(title + ' ' + desc);
  if (words.length < 2) return [];
  const set = new Set(words);
  const out = [];
  for (const t of state.tasks) {
    if (t.column === 'done') continue;
    const other = new Set(triageTokens(t.title + ' ' + (t.desc || '')));
    if (!other.size) continue;
    let inter = 0;
    for (const w of set) if (other.has(w)) inter++;
    if (!inter) continue;
    const sim = inter / Math.min(set.size, other.size);
    if (sim >= 0.5) out.push({ task: t, sim });
  }
  return out.sort((a, b) => b.sim - a.sim).slice(0, limit || 3);
}

function wireTriage() {
  const titleEl = $('#nt-title');
  const descEl = $('#nt-desc');
  const box = $('#nt-triage');
  if (!titleEl || !box) return;

  let timer = null;
  const update = () => {
    const title = titleEl.value.trim();
    if (title.length < 4) {
      box.innerHTML =
        '<div class="triage-head"><span class="triage-dot"></span>Триаж</div>' +
        '<div class="triage-idle">Начни вводить заголовок — предложу приоритет и покажу похожие задачи.</div>';
      return;
    }
    box.innerHTML =
      '<div class="triage-head"><span class="triage-dot on"></span>Триаж</div>' +
      '<div class="triage-idle">Анализирую…</div>';
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!document.body.contains(box)) return;
      const sug = suggestPriority(title);
      const dups = findDuplicates(title, descEl ? descEl.value : '', 3);
      let html =
        '<div class="triage-head"><span class="triage-dot ok"></span>Триаж</div>';
      if (sug) {
        const priLabel = sug.priority === 'high' ? 'Высокий' : 'Низкий';
        html +=
          '<div class="triage-suggest">Предлагаю приоритет: <b>' + priLabel + '</b>' +
          '<span class="triage-reason">' + esc(sug.reason) + '</span>' +
          '<button type="button" class="btn small triage-apply" data-pri="' + sug.priority + '">Применить</button>' +
          '</div>';
      } else {
        html += '<div class="triage-suggest muted">Приоритет: оставляю как есть, маркеров срочности не нашёл.</div>';
      }
      if (dups.length) {
        html += '<div class="triage-dups"><div class="triage-dups-title">⚠ Возможный дубликат</div>';
        for (const d of dups) {
          html +=
            '<button type="button" class="dup" data-id="' + esc(d.task.id) + '">' +
            '<span class="dup-seq">№' + (d.task.seq != null ? d.task.seq : '—') + '</span> ' +
            esc(d.task.title) +
            '<span class="dup-bar"><i style="width:' + Math.round(d.sim * 100) + '%"></i></span>' +
            '<span class="dup-pct">' + Math.round(d.sim * 100) + '% похоже · ' +
            esc(COLUMN_TITLES[d.task.column] || d.task.column) + '</span>' +
            '</button>';
        }
        html += '</div>';
      }
      box.innerHTML = html;
      const applyBtn = box.querySelector('.triage-apply');
      if (applyBtn) {
        applyBtn.addEventListener('click', () => {
          const sel = $('#nt-priority');
          if (sel) sel.value = applyBtn.dataset.pri;
        });
      }
      box.querySelectorAll('.dup').forEach((btn) => {
        btn.addEventListener('click', () => {
          closeModal();
          openTaskModal(btn.dataset.id);
        });
      });
    }, 300);
  };

  titleEl.addEventListener('input', update);
  if (descEl) descEl.addEventListener('input', update);
  update();
}

// ---------- dashboard (board-planner style) ----------

const DASH_COL_COLORS = {
  backlog: 'var(--dash-dim)',
  work: 'var(--dash-work)',
  review: 'var(--dash-volt)',
  done: 'var(--dash-done)',
};
const DASH_CREATED_COLOR = 'var(--dash-volt)';
const DASH_DONE_COLOR = 'var(--dash-done)';

function dashStartOfWeek(date) {
  const d = new Date(date);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // back to Monday
  d.setHours(0, 0, 0, 0);
  return d;
}

function dashWeeks(n) {
  const cur = dashStartOfWeek(new Date());
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const s = new Date(cur);
    s.setDate(s.getDate() - i * 7);
    out.push(s);
  }
  return out;
}

function dashInWeek(iso, ws) {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return t >= ws.getTime() && t < ws.getTime() + 7 * 86400000;
}

function dashPad2(n) {
  return String(n).padStart(2, '0');
}

function dashLabel(ws) {
  return ws.getDate() + '.' + dashPad2(ws.getMonth() + 1);
}

function dashDonut(parts, total) {
  const r = 54;
  const c = 2 * Math.PI * r;
  let off = 0;
  const segs = parts
    .filter((p) => p.value > 0)
    .map((p) => {
      const len = (p.value / total) * c;
      const s =
        '<circle cx="70" cy="70" r="' + r + '" fill="none" style="stroke:' + p.color +
        '" stroke-width="19" stroke-dasharray="' + len.toFixed(2) + ' ' + (c - len).toFixed(2) +
        '" stroke-dashoffset="' + (-off).toFixed(2) + '"/>';
      off += len;
      return s;
    })
    .join('');
  return (
    '<svg viewBox="0 0 140 140" class="dash-donut"><g transform="rotate(-90 70 70)">' + segs +
    '</g><text x="70" y="76" text-anchor="middle" class="dash-donut-center">' + total + '</text></svg>'
  );
}

function dashBarChart(values, labels, color, opts) {
  const o = opts || {};
  const n = values.length;
  const W = 320;
  const H = 150;
  const padL = 8;
  const padR = 8;
  const padB = o.dual ? 34 : 26;
  const padT = 16;
  const max = o.dual ? 1 : Math.max(1, ...values);
  const slot = (W - padL - padR) / n;
  const bw = Math.min(o.dual ? slot * 0.3 : slot * 0.6, 40);
  let bars = '';
  let txt = '';
  for (let i = 0; i < n; i++) {
    const v = values[i];
    const h = v > 0 ? Math.max(2, ((H - padT - padB) * v) / max) : 0;
    const x = padL + slot * i + (slot - bw) / 2;
    const y = H - padB - h;
    if (o.dual) {
      // values = [[created, done], ...]
      const pair = values[i];
      const mx = Math.max(1, ...pair.flat());
      const bw2 = bw / 2 - 1;
      const h0 = pair[0] > 0 ? Math.max(2, ((H - padT - padB) * pair[0]) / mx) : 0;
      const h1 = pair[1] > 0 ? Math.max(2, ((H - padT - padB) * pair[1]) / mx) : 0;
      bars +=
        '<rect x="' + x + '" y="' + (H - padB - h0) + '" width="' + bw2 + '" height="' + h0 +
        '" rx="2" style="fill:' + DASH_CREATED_COLOR + '"/>' +
        '<rect x="' + (x + bw2 + 2) + '" y="' + (H - padB - h1) + '" width="' + bw2 +
        '" height="' + h1 + '" rx="2" style="fill:' + DASH_DONE_COLOR + '"/>';
    } else {
      bars += '<rect x="' + x + '" y="' + y + '" width="' + bw + '" height="' + h + '" rx="3" style="fill:' + color + '"/>';
      if (v > 0) {
        txt += '<text x="' + (x + bw / 2) + '" y="' + (y - 4) + '" text-anchor="middle" class="dash-val">' + v + '</text>';
      }
    }
    txt +=
      '<text x="' + (padL + slot * i + slot / 2) + '" y="' + (H - padB + 13) +
      '" text-anchor="middle" class="dash-axis">' + labels[i] + '</text>';
  }
  return (
    '<svg viewBox="0 0 ' + W + ' ' + H + '" class="dash-chart" preserveAspectRatio="xMidYMid meet">' +
    '<line x1="' + padL + '" y1="' + (H - padB) + '" x2="' + (W - padR) + '" y2="' + (H - padB) +
    '" class="dash-baseline"/>' + bars + txt + '</svg>'
  );
}

function dashHBars(items) {
  const max = Math.max(1, ...items.map((i) => i.value));
  return items
    .map(
      (i) =>
        '<div class="dash-hb-row">' +
        '<span class="dash-hb-label" title="' + esc(i.label) + '">' + esc(i.label) + '</span>' +
        '<span class="dash-hb-track"><i style="width:' + Math.round((i.value / max) * 100) + '%;background:' + (i.color || 'var(--accent)') + '"></i></span>' +
        '<span class="dash-hb-val">' + i.value + '</span>' +
        '</div>'
    )
    .join('');
}

function openDashboardModal() {
  const tasks = state.tasks;
  const total = tasks.length;
  const byCol = {};
  for (const c of state.columns) byCol[c] = tasks.filter((t) => t.column === c).length;
  const done = byCol.done || 0;
  const pct = total ? Math.round((done / total) * 100) : 0;

  const kpis = [
    { label: 'Всего задач', value: total, cls: '' },
    { label: 'Выполнено', value: done, cls: 'k-done' },
    { label: 'В работе', value: byCol.work || 0, cls: 'k-work' },
    { label: 'Выполнение', value: pct + '%', cls: 'k-pct' },
  ];

  const donutParts = state.columns.map((c) => ({
    label: COLUMN_TITLES[c] || c,
    value: byCol[c] || 0,
    color: DASH_COL_COLORS[c] || '#8a91a8',
  }));
  const donutLegend = donutParts
    .map(
      (p) =>
        '<li><span class="dash-legend-dot" style="background:' + p.color + '"></span>' +
        esc(p.label) + '<b>' + p.value + '</b></li>'
    )
    .join('');

  const weeks = dashWeeks(8);
  const donePerWeek = weeks.map((w) => tasks.filter((t) => dashInWeek(t.doneAt, w)).length);
  const createdPerWeek = weeks.map((w) => tasks.filter((t) => dashInWeek(t.createdAt, w)).length);
  const weekLabels = weeks.map(dashLabel);

  // assignees
  const byUser = new Map();
  let unassigned = 0;
  for (const t of tasks) {
    if (!t.assignees.length) {
      unassigned++;
      continue;
    }
    for (const id of t.assignees) {
      const u = userById(id);
      const name = u ? u.login : id;
      byUser.set(name, (byUser.get(name) || 0) + 1);
    }
  }
  const assigneeItems = [...byUser.entries()]
    .map(([label, value]) => ({ label, value }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 7);
  if (unassigned) assigneeItems.push({ label: 'Не назначен', value: unassigned, color: 'var(--muted)' });

  const prioItems = [
    { label: 'Высокий', value: tasks.filter((t) => t.priority === 'high').length, color: 'var(--badge-high-ink)' },
    { label: 'Средний', value: tasks.filter((t) => t.priority === 'medium').length, color: 'var(--accent)' },
    { label: 'Низкий', value: tasks.filter((t) => t.priority === 'low').length, color: 'var(--badge-low-ink)' },
  ].filter((i) => i.value > 0);

  const recent = tasks
    .filter((t) => t.doneAt)
    .sort((a, b) => String(b.doneAt).localeCompare(String(a.doneAt)))
    .slice(0, 6);

  const empty = !total;

  const body =
    '<div class="dash">' +
    '<div class="dash-kpis">' +
    kpis
      .map(
        (k) =>
          '<div class="dash-kpi"><span class="dash-kpi-label">' + k.label + '</span>' +
          '<span class="dash-kpi-value ' + k.cls + '">' + k.value + '</span></div>'
      )
      .join('') +
    '</div>' +
    (empty
      ? '<div class="dash-empty muted">Пока нет задач — дашборд наполнится, когда появятся данные.</div>'
      : '<div class="dash-grid">' +
        '<div class="dash-card"><h4>Статусы</h4><div class="dash-donut-wrap">' +
        dashDonut(donutParts, total) +
        '<ul class="dash-legend">' + donutLegend + '</ul></div></div>' +

        '<div class="dash-card"><h4>Скорость (задач закрыто/нед)</h4>' +
        dashBarChart(donePerWeek, weekLabels, DASH_DONE_COLOR) +
        '<div class="dash-caption">последние 8 недель</div></div>' +

        '<div class="dash-card"><h4>Создано vs выполнено</h4>' +
        dashBarChart(
          weeks.map((w, i) => [createdPerWeek[i], donePerWeek[i]]),
          weekLabels,
          null,
          { dual: true }
        ) +
        '<div class="dash-legend-inline">' +
        '<span><i class="dash-legend-dot" style="background:' + DASH_CREATED_COLOR + '"></i>создано</span>' +
        '<span><i class="dash-legend-dot" style="background:' + DASH_DONE_COLOR + '"></i>выполнено</span>' +
        '</div></div>' +

        '<div class="dash-card"><h4>По исполнителям</h4>' +
        (assigneeItems.length
          ? dashHBars(assigneeItems)
          : '<div class="muted small">Никто не назначен</div>') +
        '</div>' +

        '<div class="dash-card"><h4>По приоритету</h4>' +
        (prioItems.length ? dashHBars(prioItems) : '<div class="muted small">—</div>') +
        '</div>' +

        '<div class="dash-card"><h4>Последние закрытые</h4>' +
        (recent.length
          ? '<ul class="dash-recent">' +
            recent
              .map(
                (t) =>
                  '<li><span class="dup-seq">№' + (t.seq != null ? t.seq : '—') + '</span> ' +
                  '<span class="dash-recent-title">' + esc(t.title) + '</span>' +
                  '<span class="dash-recent-date">' + fmtDate(t.doneAt) + '</span></li>'
              )
              .join('') +
            '</ul>'
          : '<div class="muted small">Ещё ничего не закрыто</div>') +
        '</div>' +
        '</div>');

  openModal('Дашборд', body, [{ label: 'Закрыть', class: 'btn', onClick: closeModal }], {
    fullscreen: true,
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
  $('#btn-dashboard').addEventListener('click', wrapAsync(openDashboardModal));
  $('#btn-search').addEventListener('click', openPalette);
  $('#btn-view').addEventListener('click', () => {
    viewMode = viewMode === 'list' ? 'board' : 'list';
    try {
      localStorage.setItem('kb-view', viewMode);
    } catch (e) {
      /* private mode */
    }
    render();
  });
  $('#mine-pill').addEventListener('click', () => {
    filterMine = !filterMine;
    render();
  });
  $('#stuck-pill').addEventListener('click', () => {
    filterStuck = !filterStuck;
    render();
  });
  $('#btn-theme').addEventListener('click', () => {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  });
  $('#prio-pill').addEventListener('click', () => {
    filterPriority = filterPriority === 'high' ? '' : 'high';
    render();
  });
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
