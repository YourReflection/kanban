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
  return (...args) => Promise.resolve(fn(...args)).catch((err) => toast(err.message || String(err), 'error'));
}

// ---------- toasts (replace blocking alert()) ----------

function toast(message, type) {
  let host = document.getElementById('toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' toast-' + type : '');
  el.textContent = String(message);
  host.appendChild(el);
  // enter on next frame so the transition runs
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 300);
  }, type === 'error' ? 6000 : 3500);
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
  $('#btn-activity').hidden = !admin;
  $('#btn-board-settings').hidden = !admin;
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

// shared badges: open blockers, recurring, checklist progress, comment count
function taskFlagsHtml(t) {
  let out = '';
  // метки — цветные чипы, первыми (как label chips в triageboard)
  for (const lid of t.labels || []) {
    const l = (state.labels || []).find((x) => x.id === lid);
    if (l) out += '<span class="label-chip" style="background:' + esc(l.color) + '">' + esc(l.name) + '</span>';
  }
  const blockers = (t.blockedBy || [])
    .map((id) => state.tasks.find((x) => x.id === id))
    .filter((b) => b && b.column !== 'done');
  if (blockers.length) {
    out +=
      '<span class="badge blk" title="Заблокирована: ' +
      esc(blockers.map((b) => '№' + (b.seq != null ? b.seq : '?')).join(', ')) +
      '">🔒 ' + blockers.length + '</span>';
  }
  if (t.repeat) {
    out += '<span class="badge rep" title="Повтор: ' + esc(REPEAT_TITLES[t.repeat] || t.repeat) + '">🔁</span>';
  }
  const chk = t.checklist || [];
  if (chk.length) {
    const done = chk.filter((c) => c.done).length;
    out +=
      '<span class="badge chk' + (done === chk.length ? ' all' : '') + '" title="Чек-лист">' +
      '☑ ' + done + '/' + chk.length + '</span>';
  }
  const cmts = (t.comments || []).length;
  if (cmts) out += '<span class="badge cmt-n" title="Комментарии">💬 ' + cmts + '</span>';
  return out;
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
        '<td class="li-vis">' + vis + taskFlagsHtml(t) + '</td>' +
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
    paintPeerRings();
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

      // кастомные поля — тихий чип с первым значением, если есть
      const cvEntries = Object.entries(t.customValues || {});
      let cvBadge = '';
      if (cvEntries.length) {
        const f = (state.fields || []).find((x) => x.id === cvEntries[0][0]);
        if (f) {
          cvBadge =
            '<span class="badge cv" title="' + esc(f.name) + '">' +
            esc(f.name) + ': ' + esc(String(cvEntries[0][1])) + '</span>';
        }
      }

      card.innerHTML =
        '<div class="card-title">' + esc(t.title) + '</div>' +
        (t.desc ? '<div class="card-desc">' + esc(t.desc) + '</div>' : '') +
        '<div class="card-meta">' + priBadge + attBadge + taskFlagsHtml(t) + cvBadge + chips + badges + '</div>';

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
          toast(err.message, 'error');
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
  paintPeerRings();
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
    toast('Не удалось переместить: ' + err.message, 'error');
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
  if (openTaskId) {
    openTaskId = null;
    heartbeatPresence(); // tell peers I let go of the card
  }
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
      toast('Только изображения: ' + file.name, 'error');
      continue;
    }
    if (file.size > 8 * 1024 * 1024) {
      toast('Файл больше 8 МБ: ' + file.name, 'error');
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
      if (files.length) uploadFiles(task.id, files).catch((err) => toast(err.message, 'error'));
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
        toast(err.message, 'error');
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
    uploadFiles(task.id, files).catch((err) => toast(err.message, 'error'));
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
  openTaskId = id; // presence: tell peers which card I have open
  heartbeatPresence();
  if (state.me.role === 'admin') openAdminTaskModal(t);
  else openUserTaskModal(t);
}

// ---------- task modal sections: comments, log, checklist, blockers, repeat ----------

function parseBullets(desc) {
  return String(desc || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*•]\s+/, '').trim())
    .filter((l, i, arr) => l.length >= 3 && arr.indexOf(l) === i)
    .slice(0, 30);
}

function bulletLines(desc) {
  return String(desc || '')
    .split(/\r?\n/)
    .filter((l) => /^\s*[-*•]\s+/.test(l))
    .map((l) => l.replace(/^\s*[-*•]\s+/, '').trim())
    .filter((l) => l.length >= 3)
    .slice(0, 30);
}

function commentsHtml(t) {
  const list = (t.comments || [])
    .map((c) => {
      const del =
        state.me.role === 'admin' || c.authorId === state.me.id
          ? ' <button type="button" class="cmt-del" data-cid="' + esc(c.id) + '" title="Удалить">×</button>'
          : '';
      return (
        '<div class="cmt" data-cid="' + esc(c.id) + '">' +
        '<div class="cmt-head"><b>' + esc(c.author) + '</b>' +
        '<span class="muted small">' + fmtDate(c.at) + '</span>' + del + '</div>' +
        '<div class="cmt-text">' + esc(c.text) + '</div>' +
        '</div>'
      );
    })
    .join('');
  return (
    '<fieldset><legend>Комментарии' + ((t.comments || []).length ? ' (' + t.comments.length + ')' : '') + '</legend>' +
    '<div class="cmt-list" id="tm-comments">' + (list || '<div class="muted small">Пока пусто.</div>') + '</div>' +
    '<div class="cmt-form">' +
    '<textarea id="tm-cmt-text" rows="2" placeholder="Написать комментарий…"></textarea>' +
    '<button type="button" class="btn small primary" id="tm-cmt-send">Отправить</button>' +
    '</div></fieldset>'
  );
}

function logHtml(t) {
  const entries = (t.log || [])
    .slice()
    .reverse()
    .map(
      (l) =>
        '<li><span class="log-when">' + fmtDate(l.at) + '</span> ' +
        '<b>' + esc(l.actor || '—') + '</b> — ' + esc(l.text) + '</li>'
    )
    .join('');
  return (
    '<fieldset><legend>История изменений</legend>' +
    '<ul class="history log-list">' + (entries || '<li class="muted">нет</li>') + '</ul></fieldset>'
  );
}

function checklistHtml(t, editable) {
  const items = t.checklist || [];
  const doneCount = items.filter((c) => c.done).length;
  const rows = items
    .map((c) => {
      const box = editable
        ? '<input type="checkbox" data-cid="' + esc(c.id) + '"' + (c.done ? ' checked' : '') + '>'
        : '<input type="checkbox" data-cid="' + esc(c.id) + '"' + (c.done ? ' checked' : '') + ' disabled>';
      const del = editable
        ? ' <button type="button" class="chk-del" data-cid="' + esc(c.id) + '" title="Удалить">×</button>'
        : '';
      return (
        '<label class="chk-row' + (c.done ? ' done' : '') + '">' + box +
        '<span class="chk-text">' + esc(c.text) + '</span>' + del + '</label>'
      );
    })
    .join('');
  return (
    '<fieldset><legend>Чек-лист' +
    (items.length ? ' <span class="chk-count">' + doneCount + '/' + items.length + '</span>' : '') +
    '</legend>' +
    '<div class="chk-list" id="tm-checklist">' + (rows || '<div class="muted small">Пусто — добавь пункты или собери из описания.</div>') + '</div>' +
    (editable
      ? '<div class="chk-form">' +
        '<input type="text" id="tm-chk-new" placeholder="Новый пункт…" maxlength="300" autocomplete="off">' +
        '<button type="button" class="btn small" id="tm-chk-add">+</button>' +
        '<button type="button" class="btn small" id="tm-chk-fromdesc" title="Собрать пункты из строк описания, начинающихся с «-»">Из описания</button>' +
        '</div>'
      : '') +
    '</fieldset>'
  );
}

function blockersHtml(t, editable) {
  const list = (t.blockedBy || [])
    .map((id) => {
      const b = state.tasks.find((x) => x.id === id);
      if (!b) return '';
      const open = b.column !== 'done';
      return (
        '<span class="blk-chip' + (open ? ' open' : ' closed') + '" data-id="' + esc(id) + '">' +
        (open ? '🔒' : '✅') + ' №' + (b.seq != null ? b.seq : '?') + ' ' + esc(b.title.slice(0, 40)) +
        (editable ? '<button type="button" class="blk-del" data-id="' + esc(id) + '" title="Снять блокировку">×</button>' : '') +
        '</span>'
      );
    })
    .join('');
  const openCount = (t.blockedBy || []).filter((id) => {
    const b = state.tasks.find((x) => x.id === id);
    return b && b.column !== 'done';
  }).length;
  return (
    '<fieldset><legend>Блокировки' + (openCount ? ' <span class="chk-count warn">' + openCount + '</span>' : '') + '</legend>' +
    '<div class="blk-list">' + (list || '<div class="muted small">Нет — задача свободна.</div>') + '</div>' +
    (editable
      ? '<div class="chk-form">' +
        '<input type="text" id="tm-blk-new" placeholder="№ задачи-блокировщика" inputmode="numeric" autocomplete="off">' +
        '<button type="button" class="btn small" id="tm-blk-add">Добавить</button>' +
        '</div>' +
        '<p class="muted small">Пока блокировка открыта, задачу нельзя закрыть.</p>'
      : '') +
    '</fieldset>'
  );
}

// секция «Метки» в карточке: админ отмечает чекбоксы, юзер видит чипы
function labelsHtml(t, editable) {
  const all = state.labels || [];
  const cur = t.labels || [];
  if (!editable) {
    const chips = cur
      .map((lid) => {
        const l = all.find((x) => x.id === lid);
        return l ? '<span class="label-chip" style="background:' + esc(l.color) + '">' + esc(l.name) + '</span>' : '';
      })
      .join('');
    return (
      '<fieldset><legend>Метки</legend>' +
      (chips || '<span class="muted small">нет</span>') +
      '</fieldset>'
    );
  }
  if (!all.length) {
    return (
      '<fieldset><legend>Метки</legend>' +
      '<span class="muted small">Меток нет — создай в «Настройки доски».</span></fieldset>'
    );
  }
  const boxes = all
    .map(
      (l) =>
        '<label class="check-row"><input type="checkbox" data-lid="' + esc(l.id) + '"' +
        (cur.includes(l.id) ? ' checked' : '') + '> ' +
        '<span class="label-chip" style="background:' + esc(l.color) + '">' + esc(l.name) + '</span></label>'
    )
    .join('');
  return '<fieldset><legend>Метки</legend>' + boxes + '</fieldset>';
}

// секция «Поля задачи»: админ вводит значения, юзер видит
function fieldsHtml(t, editable) {
  const fields = state.fields || [];
  if (!fields.length) {
    return editable
      ? '<fieldset><legend>Поля</legend><span class="muted small">Своих полей нет — создай в «Настройки доски».</span></fieldset>'
      : '';
  }
  const vals = t.customValues || {};
  const rows = fields
    .map((f) => {
      const v = f.id in vals ? vals[f.id] : '';
      if (!editable) {
        return v === '' || v === undefined
          ? ''
          : '<div class="side-row"><span>' + esc(f.name) + '</span><b>' + esc(String(v)) + '</b></div>';
      }
      if (f.type === 'checkbox') {
        return (
          '<label class="check-row"><input type="checkbox" data-fid="' + esc(f.id) + '"' +
          (v ? ' checked' : '') + '> ' + esc(f.name) + '</label>'
        );
      }
      const inputType = f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text';
      return (
        '<label class="fld-row"><span>' + esc(f.name) + '</span>' +
        '<input type="' + inputType + '" data-fid="' + esc(f.id) + '" value="' + esc(String(v ?? '')) + '"></label>'
      );
    })
    .join('');
  if (!rows) return '';
  return '<fieldset><legend>Поля задачи</legend>' + rows + '</fieldset>';
}

function repeatRowHtml(t, editable) {
  const cur = t.repeat || '';
  if (!editable) {
    return cur
      ? '<div class="side-row"><span>Повтор</span><b>' + esc(REPEAT_TITLES[cur] || cur) + '</b></div>'
      : '';
  }
  const opt = (v, label) => '<option value="' + v + '"' + (cur === v ? ' selected' : '') + '>' + label + '</option>';
  return (
    '<div class="side-row"><span>Повтор</span><select id="tm-repeat">' +
    opt('', 'не повторять') + opt('day', 'каждый день') + opt('week', 'каждую неделю') + opt('month', 'каждый месяц') +
    '</select></div>'
  );
}

const REPEAT_TITLES = { day: 'каждый день', week: 'каждую неделю', month: 'каждый месяц' };

// wire interactive parts of the sections above; called after openModal
function wireTaskSections(t, editable) {
  const send = document.getElementById('tm-cmt-send');
  if (send) {
    send.addEventListener(
      'click',
      wrapAsync(async () => {
        const ta = document.getElementById('tm-cmt-text');
        const text = ta.value.trim();
        if (!text) return;
        const r = await api('POST', '/api/tasks/' + t.id + '/comments', { text });
        ta.value = '';
        updateLocalTask(r.task);
        refreshTaskModal(t.id);
        toast('Комментарий добавлен', 'success');
      })
    );
  }
  document.querySelectorAll('.cmt-del').forEach((btn) => {
    btn.addEventListener(
      'click',
      wrapAsync(async () => {
        const r = await api('DELETE', '/api/tasks/' + t.id + '/comments/' + btn.dataset.cid);
        updateLocalTask(r.task);
        refreshTaskModal(t.id);
      })
    );
  });

  if (editable) {
    // checklist: toggle / add / remove / gather from description
    document.querySelectorAll('#tm-checklist input[type=checkbox]').forEach((cb) => {
      cb.addEventListener(
        'change',
        wrapAsync(async () => {
          const items = (state.tasks.find((x) => x.id === t.id) || t).checklist || [];
          const next = items.map((c) => (c.id === cb.dataset.cid ? { ...c, done: cb.checked } : c));
          const r = await api('PATCH', '/api/tasks/' + t.id, { checklist: next });
          updateLocalTask(r.task);
          refreshTaskModal(t.id);
        })
      );
    });
    document.querySelectorAll('.chk-del').forEach((btn) => {
      btn.addEventListener(
        'click',
        wrapAsync(async () => {
          const items = (state.tasks.find((x) => x.id === t.id) || t).checklist || [];
          const r = await api('PATCH', '/api/tasks/' + t.id, {
            checklist: items.filter((c) => c.id !== btn.dataset.cid),
          });
          updateLocalTask(r.task);
          refreshTaskModal(t.id);
        })
      );
    });
    const chkAdd = document.getElementById('tm-chk-add');
    if (chkAdd) {
      const addFromInput = async () => {
        const inp = document.getElementById('tm-chk-new');
        const text = inp.value.trim();
        if (!text) return;
        const items = (state.tasks.find((x) => x.id === t.id) || t).checklist || [];
        const r = await api('PATCH', '/api/tasks/' + t.id, {
          checklist: items.concat([{ id: 'k' + Date.now().toString(36), text, done: false }]),
        });
        inp.value = '';
        updateLocalTask(r.task);
        refreshTaskModal(t.id);
      };
      chkAdd.addEventListener('click', wrapAsync(addFromInput));
      document.getElementById('tm-chk-new').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          wrapAsync(addFromInput)();
        }
      });
    }
    const fromDesc = document.getElementById('tm-chk-fromdesc');
    if (fromDesc) {
      fromDesc.addEventListener(
        'click',
        wrapAsync(async () => {
          const cur = state.tasks.find((x) => x.id === t.id) || t;
          const bullets = bulletLines($('#tm-desc') ? $('#tm-desc').value : cur.desc);
          if (!bullets.length) {
            toast('В описании нет строк с «-» в начале', 'error');
            return;
          }
          const have = new Set((cur.checklist || []).map((c) => c.text));
          const add = bullets.filter((b) => !have.has(b)).map((b) => ({ id: 'k' + Math.random().toString(36).slice(2, 10), text: b, done: false }));
          if (!add.length) {
            toast('Все пункты описания уже в чек-листе', 'error');
            return;
          }
          const r = await api('PATCH', '/api/tasks/' + t.id, {
            checklist: (cur.checklist || []).concat(add),
          });
          updateLocalTask(r.task);
          refreshTaskModal(t.id);
          toast('Добавлено пунктов: ' + add.length, 'success');
        })
      );
    }

    // blockers: add by seq / remove
    const blkAdd = document.getElementById('tm-blk-add');
    if (blkAdd) {
      blkAdd.addEventListener(
        'click',
        wrapAsync(async () => {
          const inp = document.getElementById('tm-blk-new');
          const seq = Number(inp.value.trim());
          if (!seq) {
            toast('Введи номер задачи', 'error');
            return;
          }
          const target = state.tasks.find((x) => x.seq === seq);
          if (!target) {
            toast('Задача №' + seq + ' не найдена', 'error');
            return;
          }
          if (target.id === t.id) {
            toast('Задача не может блокировать саму себя', 'error');
            return;
          }
          const cur = state.tasks.find((x) => x.id === t.id) || t;
          const next = (cur.blockedBy || []).concat([target.id]);
          const r = await api('PATCH', '/api/tasks/' + t.id, { blockedBy: next });
          inp.value = '';
          updateLocalTask(r.task);
          refreshTaskModal(t.id);
          toast('Добавлена блокировка №' + seq, 'success');
        })
      );
    }
    document.querySelectorAll('.blk-del').forEach((btn) => {
      btn.addEventListener(
        'click',
        wrapAsync(async () => {
          const cur = state.tasks.find((x) => x.id === t.id) || t;
          const r = await api('PATCH', '/api/tasks/' + t.id, {
            blockedBy: (cur.blockedBy || []).filter((id) => id !== btn.dataset.id),
          });
          updateLocalTask(r.task);
          refreshTaskModal(t.id);
        })
      );
    });

    // repeat
    const rep = document.getElementById('tm-repeat');
    if (rep) {
      rep.addEventListener(
        'change',
        wrapAsync(async () => {
          const r = await api('PATCH', '/api/tasks/' + t.id, { repeat: rep.value });
          updateLocalTask(r.task);
          refreshTaskModal(t.id);
          toast(rep.value ? 'Повтор: ' + (REPEAT_TITLES[rep.value] || rep.value) : 'Повтор выключен', 'success');
        })
      );
    }

    // метки: чекбоксы шлём целиком
    document.querySelectorAll('input[data-lid]').forEach((cb) => {
      cb.addEventListener(
        'change',
        wrapAsync(async () => {
          const labels = [...document.querySelectorAll('input[data-lid]:checked')].map((x) => x.dataset.lid);
          const r = await api('PATCH', '/api/tasks/' + t.id, { labels });
          updateLocalTask(r.task);
          refreshTaskModal(t.id);
        })
      );
    });

    // кастомные поля: каждое значение шлём при изменении (изменение имени поля запрещено сервером)
    document.querySelectorAll('input[data-fid]').forEach((inp) => {
      const ev = inp.type === 'checkbox' ? 'change' : 'change';
      inp.addEventListener(
        ev,
        wrapAsync(async () => {
          const cur = state.tasks.find((x) => x.id === t.id) || t;
          const values = Object.assign({}, cur.customValues || {});
          if (inp.type === 'checkbox') {
            if (inp.checked) values[inp.dataset.fid] = true;
            else delete values[inp.dataset.fid];
          } else if (inp.value === '') {
            delete values[inp.dataset.fid];
          } else {
            values[inp.dataset.fid] = inp.value;
          }
          const r = await api('PATCH', '/api/tasks/' + t.id, { customValues: values });
          updateLocalTask(r.task);
          refreshTaskModal(t.id);
        })
      );
    });
  }
}

function updateLocalTask(task) {
  const i = state.tasks.findIndex((x) => x.id === task.id);
  if (i >= 0) state.tasks[i] = task;
  else state.tasks.push(task);
}

// re-render modal content in place, preserving unsaved title/desc edits
function refreshTaskModal(id) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t || !document.querySelector('.modal')) return;
  const titleEl = document.getElementById('tm-title');
  const descEl = document.getElementById('tm-desc');
  const savedTitle = titleEl ? titleEl.value : null;
  const savedDesc = descEl ? descEl.value : null;
  if (state.me.role === 'admin') openAdminTaskModal(t);
  else openUserTaskModal(t);
  const nt = document.getElementById('tm-title');
  const nd = document.getElementById('tm-desc');
  if (savedTitle !== null && nt) nt.value = savedTitle;
  if (savedDesc !== null && nd) nd.value = savedDesc;
  renderBoard();
  paintPeerRings();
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
    commentsHtml(t) +
    checklistHtml(t, true) +
    logHtml(t) +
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
    repeatRowHtml(t, true) +
    '<div class="side-row"><span>Создано</span><span class="muted small">' + fmtDate(t.createdAt) + '</span></div>' +
    '<div class="side-row"><span>Изменено</span><span class="muted small">' + fmtDate(t.updatedAt) + '</span></div>' +
    blockersHtml(t, true) +
    labelsHtml(t, true) +
    fieldsHtml(t, true) +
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
  wireTaskSections(t, true);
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
    commentsHtml(t) +
    checklistHtml(t, false) +
    logHtml(t) +
    '</div>' +
    '<aside class="task-side">' +
    '<div class="side-row"><span>Тип</span><b>Задача</b></div>' +
    '<div class="side-row"><span>Приоритет</span>' + priLabel + '</div>' +
    '<div class="side-row"><span>Назначено</span><span class="card-meta nomargin">' +
    (chips || '<span class="muted small">—</span>') + '</span></div>' +
    repeatRowHtml(t, false) +
    '<div class="side-row"><span>Создано</span><span class="muted small">' + fmtDate(t.createdAt) + '</span></div>' +
    '<div class="side-row"><span>Изменено</span><span class="muted small">' + fmtDate(t.updatedAt) + '</span></div>' +
    blockersHtml(t, false) +
    labelsHtml(t, false) +
    fieldsHtml(t, false) +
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
  wireTaskSections(t, false);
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
        const desc = $('#nt-desc').value;
        // bullets in the description become checklist items (triageboard subtask suggestion)
        const checklist = bulletLines(desc).map((text, i) => ({
          id: 'k' + Date.now().toString(36) + i,
          text,
          done: false,
        }));
        await api('POST', '/api/tasks', {
          title,
          desc,
          column: $('#nt-column').value,
          priority: $('#nt-priority').value,
          assignees,
          checklist,
        });
        if (checklist.length) toast('Создана задача + чек-лист из ' + checklist.length + ' пунктов', 'success');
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

// ---------- theme (auto / light / dark, follows the OS by default) ----------

const THEME_CYCLE = ['auto', 'light', 'dark'];
const THEME_ICONS = { auto: '◐', light: '☀', dark: '☾' };
const THEME_NAMES = { auto: 'авто (как в системе)', light: 'светлая', dark: 'тёмная' };

function themeMode() {
  const m = document.documentElement.dataset.themeMode;
  return THEME_CYCLE.includes(m) ? m : 'auto';
}

function systemTheme() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function resolvedTheme() {
  const m = themeMode();
  return m === 'auto' ? systemTheme() : m;
}

function applyTheme(mode) {
  if (!THEME_CYCLE.includes(mode)) mode = 'auto';
  document.documentElement.dataset.themeMode = mode;
  document.documentElement.dataset.theme = resolvedTheme();
  try {
    localStorage.setItem('kb-theme', mode);
  } catch (e) {
    /* private mode */
  }
  const btn = $('#btn-theme');
  if (btn) {
    btn.textContent = THEME_ICONS[mode];
    btn.title = 'Тема: ' + THEME_NAMES[mode] + ' (клик — сменить)';
  }
}

// re-resolve when the OS switches scheme while in auto mode
if (window.matchMedia) {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const onChange = () => {
    if (themeMode() === 'auto') document.documentElement.dataset.theme = resolvedTheme();
  };
  if (mq.addEventListener) mq.addEventListener('change', onChange);
  else if (mq.addListener) mq.addListener(onChange);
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
    { label: 'Настройки доски (метки, поля, токены)', run: () => openBoardSettingsModal(), adminOnly: true },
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
      label: 'Тема: ' + THEME_NAMES[themeMode()] + ' → ' + THEME_NAMES[THEME_CYCLE[(THEME_CYCLE.indexOf(themeMode()) + 1) % 3]],
      run: () => applyTheme(THEME_CYCLE[(THEME_CYCLE.indexOf(themeMode()) + 1) % 3]),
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
      const bullets = descEl ? bulletLines(descEl.value) : [];
      if (bullets.length) {
        html +=
          '<div class="triage-suggest muted triage-chk">• в описании пунктов с «-»: ' +
          bullets.length + ' — станут чек-листом при создании.</div>';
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

// ---------- presence (poll /api/presence, ring the card someone has open) ----------

let presencePeers = [];
let presenceTimer = null;
let openTaskId = null; // task whose modal is open right now (mine)

async function heartbeatPresence() {
  if (state && state.me) {
    try {
      const r = await api('POST', '/api/presence', { openTask: openTaskId });
      if (r && Array.isArray(r.peers)) {
        presencePeers = r.peers;
        renderPresence();
      }
    } catch (e) {
      /* session gone — api() already handled 401 */
    }
  }
}

function startPresence() {
  stopPresence();
  heartbeatPresence();
  presenceTimer = setInterval(heartbeatPresence, 15000);
}

function stopPresence() {
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = null;
  presencePeers = [];
}

function colorFor(login) {
  const colors = ['#6e8bff', '#4dd4ac', '#ffb547', '#ff5c7a', '#c4b5fd', '#38bdf8', '#f472b6'];
  let h = 0;
  for (let i = 0; i < login.length; i++) h = (h * 31 + login.charCodeAt(i)) >>> 0;
  return colors[h % colors.length];
}

function renderPresence() {
  const host = $('#presence');
  if (!host) return;
  const seen = new Set();
  host.innerHTML = presencePeers
    .map((p) => {
      if (seen.has(p.userId)) return '';
      seen.add(p.userId);
      const me = p.userId === state.me.id;
      return (
        '<span class="pv-avatar' + (me ? ' me' : '') + '" style="background:' + colorFor(p.login) +
        '" title="' + esc(p.login) + (me ? ' (ты)' : '') + '">' + esc(p.login.slice(0, 1).toUpperCase()) + '</span>'
      );
    })
    .join('');
  paintPeerRings();
}

// highlight cards other people currently have open
function paintPeerRings() {
  const openByOthers = new Map();
  for (const p of presencePeers) {
    if (p.userId === state.me.id || !p.openTaskId) continue;
    openByOthers.set(p.openTaskId, p.login);
  }
  document.querySelectorAll('.card, .list-row').forEach((el) => {
    const id = el.dataset.id;
    const who = openByOthers.get(id);
    el.classList.toggle('peer-open', !!who);
    let tag = el.querySelector('.peer-tag');
    if (who) {
      if (!tag) {
        tag = document.createElement('span');
        tag.className = 'peer-tag';
        el.appendChild(tag);
      }
      tag.textContent = who;
      tag.style.background = colorFor(who);
    } else if (tag) {
      tag.remove();
    }
  });
}

// ---------- activity feed (tail of audit.log, admin) ----------

const ACTIVITY_TEXT = {
  login: 'вошёл в систему',
  logout: 'вышел',
  login_failed: 'неудачная попытка входа',
  task_create: 'создал задачу',
  task_update: 'изменил задачу',
  task_move: 'переместил задачи',
  task_trash: 'отправил в корзину',
  task_restore: 'восстановил из корзины',
  task_purge: 'удалил навсегда',
  attachment_add: 'прикрепил вложение',
  attachment_delete: 'удалил вложение',
  user_create: 'создал пользователя',
  user_password: 'сменил пароль',
  user_delete: 'удалил пользователя',
  comment_add: 'добавил комментарий',
  comment_delete: 'удалён комментарий',
};

function activityLine(a) {
  const what = ACTIVITY_TEXT[a.action] || a.action;
  const d = a.details || {};
  let extra = '';
  if (a.seq != null) extra += ' №' + a.seq;
  if (d.title) extra += ' «' + d.title + '»';
  else if (d.login) extra += ' ' + d.login;
  else if (d.name) extra += ' ' + d.name;
  else if (d.column) extra += ' → ' + (COLUMN_TITLES[d.column] || d.column);
  else if (d.count) extra += ': ' + d.count + ' шт.';
  else if (d.fields) extra += ' (' + d.fields.join(', ') + ')';
  if (d.recurring) extra += ' [по повтору]';
  return what + extra;
}

async function openActivityModal() {
  const data = await api('GET', '/api/activity?limit=60');
  const rows = data.items
    .map(
      (a) =>
        '<li class="act-row">' +
        '<span class="act-time">' + fmtDate(a.ts) + '</span>' +
        '<span class="act-who" style="color:' + colorFor(a.actor || '?') + '">' + esc(a.actor || '—') + '</span>' +
        '<span class="act-what">' + esc(activityLine(a)) + '</span>' +
        '</li>'
    )
    .join('');
  openModal(
    'Лента активности',
    rows ? '<ul class="act-list">' + rows + '</ul>' : '<div class="muted">Пока пусто.</div>',
    [{ label: 'Закрыть', class: 'btn', onClick: closeModal }]
  );
}

// ---------- board settings: labels, custom fields, API tokens ----------

const LABEL_PALETTE = ['#6e8bff', '#4dd4ac', '#ffb547', '#ff5c7a', '#c4b5fd', '#38bdf8', '#f472b6', '#94a3b8'];

function colorPickerHtml(selected) {
  return LABEL_PALETTE.map(
    (c) =>
      '<button type="button" class="color-dot' + (c === selected ? ' sel' : '') + '" data-color="' + c +
      '" style="background:' + c + '" title="' + c + '"></button>'
  ).join('');
}

async function openBoardSettingsModal() {
  const labels = state.labels || [];
  const fields = state.fields || [];
  const tokensData = await api('GET', '/api/tokens');
  const tokens = tokensData.tokens || [];

  const labelRows = labels
    .map(
      (l) =>
        '<div class="set-row" data-lid="' + esc(l.id) + '">' +
        '<span class="label-chip" style="background:' + esc(l.color) + '">' + esc(l.name) + '</span>' +
        '<button type="button" class="btn small" data-act="rename">Переименовать</button>' +
        '<button type="button" class="btn small danger" data-act="del">Удалить</button>' +
        '</div>'
    )
    .join('') || '<div class="muted small">Меток нет.</div>';

  const typeTitles = { text: 'текст', number: 'число', date: 'дата', checkbox: 'галочка' };
  const fieldRows = fields
    .map(
      (f) =>
        '<div class="set-row" data-fid="' + esc(f.id) + '">' +
        '<b>' + esc(f.name) + '</b> <span class="muted small">(' + esc(typeTitles[f.type] || f.type) + ')</span>' +
        '<button type="button" class="btn small danger" data-act="del">Удалить</button>' +
        '</div>'
    )
    .join('') || '<div class="muted small">Полей нет.</div>';

  const tokenRows = tokens
    .map(
      (tk) =>
        '<div class="set-row" data-tid="' + esc(tk.id) + '">' +
        '<code class="side-id">' + esc(tk.prefix) + '…</code> <b>' + esc(tk.name) + '</b>' +
        '<span class="muted small">' + esc(tk.owner) +
        (tk.lastUsedAt ? ', использован ' + fmtDate(tk.lastUsedAt) : ', не использован') + '</span>' +
        '<button type="button" class="btn small danger" data-act="del">Отозвать</button>' +
        '</div>'
    )
    .join('') || '<div class="muted small">Токенов нет.</div>';

  const body =
    '<fieldset><legend>Метки</legend>' +
    '<div id="set-labels">' + labelRows + '</div>' +
    '<div class="form-row">' +
    '<input id="new-label-name" placeholder="название метки" maxlength="40">' +
    '<span id="new-label-colors" class="color-picker">' + colorPickerHtml(LABEL_PALETTE[0]) + '</span>' +
    '<button type="button" class="btn primary" id="add-label">Добавить</button>' +
    '</div></fieldset>' +

    '<fieldset><legend>Кастомные поля задач</legend>' +
    '<div id="set-fields">' + fieldRows + '</div>' +
    '<div class="form-row">' +
    '<input id="new-field-name" placeholder="название поля" maxlength="40">' +
    '<select id="new-field-type">' +
    '<option value="text">текст</option>' +
    '<option value="number">число</option>' +
    '<option value="date">дата</option>' +
    '<option value="checkbox">галочка</option>' +
    '</select>' +
    '<button type="button" class="btn primary" id="add-field">Добавить</button>' +
    '</div>' +
    '<p class="muted small">Тип после создания не меняется: старые значения под ним уже лежат.</p>' +
    '</fieldset>' +

    '<fieldset><legend>API-токены</legend>' +
    '<p class="muted small">Токен даёт доступ к REST API и MCP (<code>POST /mcp</code>) с правами его ' +
    'создателя. Секрет показывается один раз. Шапка: <code>Authorization: Bearer kb_…</code></p>' +
    '<div id="set-tokens">' + tokenRows + '</div>' +
    '<div class="form-row">' +
    '<input id="new-token-name" placeholder="название (для чего)" maxlength="60">' +
    '<button type="button" class="btn primary" id="add-token">Создать токен</button>' +
    '</div>' +
    '<div id="token-secret" class="token-secret" hidden></div>' +
    '</fieldset>';

  openModal('Настройки доски', body, [{ label: 'Закрыть', class: 'btn', onClick: closeModal }]);

  // --- метки ---
  const colorState = { color: LABEL_PALETTE[0] };
  document.querySelectorAll('#new-label-colors .color-dot').forEach((dot) => {
    dot.addEventListener('click', () => {
      colorState.color = dot.dataset.color;
      document.querySelectorAll('#new-label-colors .color-dot').forEach((d) => d.classList.toggle('sel', d === dot));
    });
  });

  const addLabel = wrapAsync(async () => {
    const inp = document.getElementById('new-label-name');
    const name = inp.value.trim();
    if (!name) return toast('Введи название метки', 'error');
    await api('POST', '/api/labels', { name, color: colorState.color });
    await loadState();
    openBoardSettingsModal();
    toast('Метка «' + name + '» добавлена', 'success');
  });
  document.getElementById('add-label').addEventListener('click', addLabel);

  document.querySelectorAll('#set-labels [data-act="rename"]').forEach((btn) => {
    btn.addEventListener(
      'click',
      wrapAsync(async () => {
        const row = btn.closest('.set-row');
        const lid = row.dataset.lid;
        const cur = (state.labels || []).find((l) => l.id === lid);
        const name = prompt('Новое название метки:', cur ? cur.name : '');
        if (!name || !name.trim()) return;
        await api('PATCH', '/api/labels/' + lid, { name: name.trim() });
        await loadState();
        openBoardSettingsModal();
      })
    );
  });
  document.querySelectorAll('#set-labels [data-act="del"]').forEach((btn) => {
    btn.addEventListener(
      'click',
      wrapAsync(async () => {
        const row = btn.closest('.set-row');
        if (!confirm('Удалить метку? Она исчезнет со всех задач.')) return;
        await api('DELETE', '/api/labels/' + row.dataset.lid);
        await loadState();
        openBoardSettingsModal();
        toast('Метка удалена', 'success');
      })
    );
  });

  // --- поля ---
  document.getElementById('add-field').addEventListener(
    'click',
    wrapAsync(async () => {
      const inp = document.getElementById('new-field-name');
      const name = inp.value.trim();
      if (!name) return toast('Введи название поля', 'error');
      const type = document.getElementById('new-field-type').value;
      await api('POST', '/api/fields', { name, type });
      await loadState();
      openBoardSettingsModal();
      toast('Поле «' + name + '» добавлено', 'success');
    })
  );
  document.querySelectorAll('#set-fields [data-act="del"]').forEach((btn) => {
    btn.addEventListener(
      'click',
      wrapAsync(async () => {
        const row = btn.closest('.set-row');
        if (!confirm('Удалить поле? Его значения исчезнут со всех задач.')) return;
        await api('DELETE', '/api/fields/' + row.dataset.fid);
        await loadState();
        openBoardSettingsModal();
        toast('Поле удалено', 'success');
      })
    );
  });

  // --- токены ---
  document.getElementById('add-token').addEventListener(
    'click',
    wrapAsync(async () => {
      const inp = document.getElementById('new-token-name');
      const name = inp.value.trim();
      if (!name) return toast('Введи название токена', 'error');
      const r = await api('POST', '/api/tokens', { name });
      inp.value = '';
      await loadState();
      await openBoardSettingsModal();
      const box = document.getElementById('token-secret');
      if (box && r.secret) {
        box.hidden = false;
        box.innerHTML =
          '<b>Секрет (показывается один раз, сохрани сейчас):</b>' +
          '<code id="secret-value">' + esc(r.secret) + '</code>' +
          '<button type="button" class="btn small" id="copy-secret">Копировать</button>';
        document.getElementById('copy-secret').addEventListener('click', () => {
          navigator.clipboard.writeText(r.secret).then(
            () => toast('Скопировано', 'success'),
            () => toast('Не удалось скопировать', 'error')
          );
        });
        box.scrollIntoView({ block: 'nearest' });
      }
      toast('Токен создан', 'success');
    })
  );
  document.querySelectorAll('#set-tokens [data-act="del"]').forEach((btn) => {
    btn.addEventListener(
      'click',
      wrapAsync(async () => {
        const row = btn.closest('.set-row');
        if (!confirm('Отозвать токен? Доступ по нему перестанет работать.')) return;
        await api('DELETE', '/api/tokens/' + row.dataset.tid);
        await loadState();
        openBoardSettingsModal();
        toast('Токен отозван', 'success');
      })
    );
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
        startPresence();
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
      stopPresence();
      showLogin();
    })
  );

  $('#btn-new-task').addEventListener('click', openNewTaskModal);
  $('#btn-users').addEventListener('click', openUsersModal);
  $('#btn-trash').addEventListener('click', wrapAsync(openTrashModal));
  $('#btn-report').addEventListener('click', openReportModal);
  $('#btn-activity').addEventListener('click', wrapAsync(openActivityModal));
  $('#btn-board-settings').addEventListener('click', wrapAsync(openBoardSettingsModal));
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
    applyTheme(THEME_CYCLE[(THEME_CYCLE.indexOf(themeMode()) + 1) % 3]);
  });
  $('#prio-pill').addEventListener('click', () => {
    filterPriority = filterPriority === 'high' ? '' : 'high';
    render();
  });
}

async function init() {
  wireStatic();
  applyTheme(themeMode()); // set the cycle button icon
  try {
    await loadState();
    showApp();
    startPresence();
  } catch (e) {
    showLogin();
    stopPresence();
  }
}

init();
