'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8099);
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
const COLUMNS = ['backlog', 'work', 'review', 'done'];
const VISIBILITY_MODES = ['auto', 'show', 'hide'];
const PRIORITIES = ['high', 'medium', 'low'];
const REPEATS = ['day', 'week', 'month'];
const LOG_LIMIT = 200;
const COLUMN_TITLES_RU = { backlog: 'Бэклог', work: 'В работе', review: 'На проверке', done: 'Готово' };
const REPEAT_TITLES_RU = { day: 'каждый день', week: 'каждую неделю', month: 'каждый месяц' };
const ATT_MIME = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const MAX_ATTACH_BYTES = 8 * 1024 * 1024;
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

class HttpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------- storage ----------

let db;

function nowIso() {
  return new Date().toISOString();
}

function loadDb() {
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!Array.isArray(db.users) || !Array.isArray(db.tasks) || typeof db.sessions !== 'object') {
      throw new Error('bad data shape');
    }
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('db load failed, starting fresh:', e.message);
    db = { users: [], tasks: [], sessions: {} };
  }
}

function saveDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}

function audit(action, actor, details) {
  try {
    const line = JSON.stringify({ ts: nowIso(), action, actor: actor || null, details: details || null }) + '\n';
    fs.appendFileSync(path.join(DATA_DIR, 'audit.log'), line, 'utf8');
  } catch (e) {
    console.error('audit failed:', e.message);
  }
}

// ---------- auth ----------

function makeSalt() {
  return crypto.randomBytes(16).toString('hex');
}

function hashPass(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

function verifyPass(password, user) {
  const a = Buffer.from(hashPass(password, user.salt), 'hex');
  const b = Buffer.from(user.passHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function ensureAdmin() {
  if (db.users.some((u) => u.role === 'admin')) return null;
  const salt = makeSalt();
  const password = crypto.randomBytes(6).toString('base64url');
  db.users.push({
    id: 'u' + crypto.randomBytes(5).toString('hex'),
    login: 'admin',
    role: 'admin',
    salt,
    passHash: hashPass(password, salt),
    createdAt: nowIso(),
  });
  saveDb();
  fs.writeFileSync(
    path.join(DATA_DIR, 'admin-credentials.txt'),
    'login: admin\npassword: ' + password + '\n',
    'utf8'
  );
  return password;
}

function ensureSeq() {
  let changed = false;
  if (typeof db.seq !== 'number') db.seq = 0;
  const missing = db.tasks.filter((t) => typeof t.seq !== 'number');
  if (missing.length) {
    missing.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    for (const t of missing) {
      db.seq += 1;
      t.seq = db.seq;
    }
    changed = true;
  }
  for (const t of db.tasks) {
    if (t.column === 'done' && !t.doneAt) {
      t.doneAt = t.updatedAt || t.createdAt || nowIso();
      changed = true;
    }
    if (t.column !== 'done' && t.doneAt) {
      delete t.doneAt;
      changed = true;
    }
  }
  if (changed) saveDb();
}

function createSession(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = { userId, expires: Date.now() + SESSION_TTL_MS };
  saveDb();
  return token;
}

function dropSession(token) {
  if (db.sessions[token]) {
    delete db.sessions[token];
    saveDb();
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function currentUser(req) {
  const token = parseCookies(req).kb_token;
  if (!token) return null;
  const sess = db.sessions[token];
  if (!sess) return null;
  if (sess.expires < Date.now()) {
    delete db.sessions[token];
    saveDb();
    return null;
  }
  const user = db.users.find((u) => u.id === sess.userId);
  return user || null;
}

// simple in-memory login rate limit
const loginFails = new Map();

function loginAllowed(ip) {
  const entry = loginFails.get(ip);
  if (!entry) return true;
  if (entry.until && entry.until < Date.now()) {
    loginFails.delete(ip);
    return true;
  }
  return entry.n < 10;
}

function loginFail(ip) {
  const entry = loginFails.get(ip) || { n: 0, until: 0 };
  entry.n += 1;
  if (entry.n >= 10) entry.until = Date.now() + 5 * 60 * 1000;
  loginFails.set(ip, entry);
}

function loginReset(ip) {
  loginFails.delete(ip);
}

// ---------- visibility ----------

function taskVisibleFor(task, user) {
  if (user.role === 'admin') return true;
  const mode = task.visibility ? task.visibility[user.id] : undefined;
  if (mode === 'hide') return false;
  if (mode === 'show') return true;
  if (task.assignees.includes(user.id)) return true;
  return task.history.some((h) => h.userId === user.id);
}

function publicTask(task, user) {
  const out = {
    id: task.id,
    title: task.title,
    desc: task.desc,
    column: task.column,
    order: task.order,
    priority: PRIORITIES.includes(task.priority) ? task.priority : 'medium',
    seq: typeof task.seq === 'number' ? task.seq : null,
    doneAt: task.doneAt || null,
    attachments: Array.isArray(task.attachments)
      ? task.attachments.map((a) => ({ name: a.name, file: a.file, mime: a.mime, size: a.size, at: a.at, by: a.by }))
      : [],
    assignees: task.assignees.slice(),
    history: task.history.slice(),
    comments: Array.isArray(task.comments) ? task.comments : [],
    log: Array.isArray(task.log) ? task.log : [],
    checklist: Array.isArray(task.checklist) ? task.checklist : [],
    blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy : [],
    repeat: REPEATS.includes(task.repeat) ? task.repeat : '',
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
  if (user.role === 'admin') out.visibility = Object.assign({}, task.visibility);
  return out;
}

// ---------- http helpers ----------

function send(res, code, body, headers) {
  const data = Buffer.from(body);
  res.writeHead(
    code,
    Object.assign(
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': data.length,
        'X-Content-Type-Options': 'nosniff',
      },
      headers || {}
    )
  );
  res.end(data);
}

function json(res, code, obj, headers) {
  send(res, code, JSON.stringify(obj), headers);
}

function readBody(req, limit) {
  const max = limit || 1e6;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

function requireUser(req) {
  const user = currentUser(req);
  if (!user) throw new HttpError(401, 'not authenticated');
  return user;
}

function requireAdmin(req) {
  const user = requireUser(req);
  if (user.role !== 'admin') throw new HttpError(403, 'admin only');
  return user;
}

function findUser(id) {
  const user = db.users.find((u) => u.id === id);
  if (!user) throw new HttpError(404, 'user not found');
  return user;
}

function findTask(id) {
  const task = db.tasks.find((t) => t.id === id);
  if (!task) throw new HttpError(404, 'task not found');
  return task;
}

// append a human-readable entry to the task's own change log
function logTask(task, actor, text) {
  if (!Array.isArray(task.log)) task.log = [];
  task.log.push({ at: nowIso(), actor: actor || null, text: String(text).slice(0, 300) });
  if (task.log.length > LOG_LIMIT) task.log.splice(0, task.log.length - LOG_LIMIT);
}

function sanitizeChecklist(v) {
  if (!Array.isArray(v)) return null;
  return v
    .filter((x) => x && typeof x.text === 'string' && x.text.trim())
    .slice(0, 100)
    .map((x) => ({
      id: String(x.id || crypto.randomBytes(4).toString('hex')).slice(0, 40),
      text: x.text.trim().slice(0, 500),
      done: !!x.done,
    }));
}

// tasks that still block this one (blockers not in done and not deleted)
function openBlockers(task) {
  if (!Array.isArray(task.blockedBy) || !task.blockedBy.length) return [];
  return task.blockedBy
    .map((id) => db.tasks.find((t) => t.id === id))
    .filter((t) => t && !t.deletedAt && t.column !== 'done');
}

// next occurrence of a recurring task: fresh copy in backlog, checklist unchecked
function spawnRecurring(task, user) {
  const next = {
    id: 't' + crypto.randomBytes(6).toString('hex'),
    seq: (db.seq = (typeof db.seq === 'number' ? db.seq : 0) + 1),
    title: task.title,
    desc: task.desc,
    column: 'backlog',
    order: db.tasks.filter((t) => t.column === 'backlog').length,
    priority: task.priority,
    assignees: task.assignees.slice(),
    history: task.assignees.map((id) => ({ userId: id, at: nowIso() })),
    visibility: Object.assign({}, task.visibility),
    comments: [],
    log: [],
    checklist: (Array.isArray(task.checklist) ? task.checklist : []).map((c) => ({
      id: c.id,
      text: c.text,
      done: false,
    })),
    blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.slice() : [],
    repeat: task.repeat,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  logTask(next, user.login, 'создана по повтору («' + (REPEAT_TITLES_RU[task.repeat] || task.repeat) + '»)');
  db.tasks.push(next);
  return next;
}

// ---------- api handlers ----------

function apiLogin(req, res, ip) {
  if (!loginAllowed(ip)) throw new HttpError(429, 'too many attempts, wait 5 minutes');
  return readJson(req).then((body) => {
    const login = String(body.login || '').trim().toLowerCase();
    const password = String(body.password || '');
    const user = db.users.find((u) => u.login.toLowerCase() === login);
    if (!user || !verifyPass(password, user)) {
      loginFail(ip);
      audit('login_failed', login, null);
      throw new HttpError(401, 'wrong login or password');
    }
    loginReset(ip);
    const token = createSession(user.id);
    audit('login', user.login, null);
    json(
      res,
      200,
      { ok: true, me: { id: user.id, login: user.login, role: user.role } },
      {
        'Set-Cookie':
          'kb_token=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000),
      }
    );
  });
}

function apiLogout(req, res) {
  const token = parseCookies(req).kb_token;
  const user = currentUser(req);
  if (token) {
    dropSession(token);
    presence.delete(token);
  }
  if (user) audit('logout', user.login, null);
  json(res, 200, { ok: true }, { 'Set-Cookie': 'kb_token=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
}

function apiState(req, res) {
  const user = requireUser(req);
  const tasks =
    user.role === 'admin'
      ? db.tasks.filter((t) => !t.deletedAt)
      : db.tasks.filter((t) => !t.deletedAt && taskVisibleFor(t, user));
  tasks.sort((a, b) => COLUMNS.indexOf(a.column) - COLUMNS.indexOf(b.column) || a.order - b.order);
  json(res, 200, {
    me: { id: user.id, login: user.login, role: user.role },
    users: db.users.map((u) => ({ id: u.id, login: u.login, role: u.role })),
    tasks: tasks.map((t) => publicTask(t, user)),
    columns: COLUMNS,
  });
}

async function apiCreateTask(req, res) {
  const user = requireAdmin(req);
  const body = await readJson(req);
  const title = String(body.title || '').trim().slice(0, 200);
  if (!title) throw new HttpError(400, 'title is required');
  const column = COLUMNS.includes(body.column) ? body.column : 'backlog';
  const assignees = Array.isArray(body.assignees)
    ? body.assignees.filter((id) => db.users.some((u) => u.id === id))
    : [];
  const task = {
    id: 't' + crypto.randomBytes(6).toString('hex'),
    seq: (db.seq = (typeof db.seq === 'number' ? db.seq : 0) + 1),
    title,
    desc: String(body.desc || '').slice(0, 5000),
    column,
    order: db.tasks.filter((t) => t.column === column).length,
    priority: PRIORITIES.includes(body.priority) ? body.priority : 'medium',
    assignees,
    history: assignees.map((id) => ({ userId: id, at: nowIso() })),
    visibility: {},
    comments: [],
    log: [],
    checklist: sanitizeChecklist(body.checklist) || [],
    blockedBy: Array.isArray(body.blockedBy)
      ? body.blockedBy.filter((id) => id !== '' && db.tasks.some((t) => t.id === id))
      : [],
    repeat: REPEATS.includes(body.repeat) ? body.repeat : '',
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  logTask(task, user.login, 'создана задача');
  db.tasks.push(task);
  saveDb();
  audit('task_create', user.login, { id: task.id, title: task.title });
  json(res, 201, { task: publicTask(task, user) });
}

async function apiPatchTask(req, res, id) {
  const user = requireUser(req);
  const task = findTask(id);
  if (task.deletedAt) throw new HttpError(410, 'task in trash');
  const isAdmin = user.role === 'admin';
  if (!isAdmin && !taskVisibleFor(task, user)) throw new HttpError(403, 'task not visible to you');
  const body = await readJson(req);

  // a task with open blockers cannot be CLOSED — refuse only an actual move to done
  if (
    typeof body.column === 'string' &&
    COLUMNS.includes(body.column) &&
    body.column === 'done' &&
    task.column !== 'done'
  ) {
    const blockers = openBlockers(task);
    if (blockers.length) {
      throw new HttpError(
        409,
        'Сначала закрой заблокировавшие задачи: ' +
          blockers.map((b) => '№' + (b.seq != null ? b.seq : b.id)).join(', ')
      );
    }
  }

  const changes = [];
  if (typeof body.desc === 'string') {
    const d = body.desc.slice(0, 5000);
    if (d !== task.desc) changes.push('описание изменено');
    task.desc = d;
  }
  if (isAdmin && typeof body.title === 'string') {
    const title = body.title.trim().slice(0, 200);
    if (title && title !== task.title) {
      changes.push('заголовок изменён');
      task.title = title;
    }
  }
  if (typeof body.column === 'string' && COLUMNS.includes(body.column)) {
    const prevColumn = task.column;
    task.column = body.column;
    if (task.column !== prevColumn) {
      changes.push('перемещена: ' + (COLUMN_TITLES_RU[prevColumn] || prevColumn) + ' → ' + (COLUMN_TITLES_RU[task.column] || task.column));
    }
    if (task.column === 'done' && prevColumn !== 'done') task.doneAt = nowIso();
    if (task.column !== 'done' && prevColumn === 'done') delete task.doneAt;
  }
  if (isAdmin && PRIORITIES.includes(body.priority) && body.priority !== task.priority) {
    changes.push('приоритет: ' + task.priority + ' → ' + body.priority);
    task.priority = body.priority;
  }
  if (isAdmin && Array.isArray(body.assignees)) {
    const valid = body.assignees.filter((id) => db.users.some((u) => u.id === id));
    const added = valid.filter((id) => !task.assignees.includes(id));
    const removed = task.assignees.filter((id) => !valid.includes(id));
    for (const id of valid) {
      if (!task.assignees.includes(id)) task.history.push({ userId: id, at: nowIso() });
    }
    if (added.length || removed.length) {
      const name = (uid) => {
        const u = db.users.find((x) => x.id === uid);
        return u ? u.login : uid;
      };
      changes.push(
        'назначение: ' +
          (added.length ? '+' + added.map(name).join(', ') : '') +
          (added.length && removed.length ? ', ' : '') +
          (removed.length ? '−' + removed.map(name).join(', ') : '')
      );
    }
    task.assignees = valid;
  }
  if (isAdmin && body.visibility && typeof body.visibility === 'object') {
    const next = {};
    for (const [uid, mode] of Object.entries(body.visibility)) {
      if (VISIBILITY_MODES.includes(mode) && db.users.some((u) => u.id === uid)) next[uid] = mode;
    }
    if (JSON.stringify(next) !== JSON.stringify(task.visibility || {})) changes.push('видимость изменена');
    task.visibility = next;
  }
  if (isAdmin && body.checklist !== undefined) {
    const next = sanitizeChecklist(body.checklist);
    if (next) {
      const before = new Map((task.checklist || []).map((c) => [c.id, c]));
      const doneCount = next.filter((c) => c.done).length;
      const wasDone = (task.checklist || []).filter((c) => c.done).length;
      if (next.length !== (task.checklist || []).length) changes.push('чек-лист: ' + next.length + ' пунктов');
      else if (doneCount !== wasDone) changes.push('чек-лист: ' + doneCount + '/' + next.length + ' выполнено');
      for (const c of next) {
        const old = before.get(c.id);
        if (old && old.done !== c.done) changes.push((c.done ? 'выполнено: ' : 'отменено: ') + c.text);
      }
      task.checklist = next;
    }
  }
  if (isAdmin && Array.isArray(body.blockedBy)) {
    const next = body.blockedBy.filter((bid) => bid !== task.id && db.tasks.some((t) => t.id === bid && !t.deletedAt));
    if (JSON.stringify(next) !== JSON.stringify(task.blockedBy || [])) {
      changes.push('блокировки: ' + (next.length ? next.map((b) => {
        const t = db.tasks.find((x) => x.id === b);
        return '№' + (t && t.seq != null ? t.seq : b);
      }).join(', ') : 'сняты'));
    }
    task.blockedBy = next;
  }
  if (isAdmin && body.repeat !== undefined) {
    const rep = REPEATS.includes(body.repeat) ? body.repeat : '';
    if (rep !== (task.repeat || '')) {
      changes.push('повтор: ' + (rep || 'выключен'));
      task.repeat = rep;
    }
  }

  task.updatedAt = nowIso();
  for (const c of changes) logTask(task, user.login, c);
  saveDb();
  audit('task_update', user.login, { id: task.id, fields: Object.keys(body) });

  // recurring: closing a repeating task spawns its next occurrence in backlog
  let spawned = null;
  if (task.column === 'done' && REPEATS.includes(task.repeat)) {
    spawned = spawnRecurring(task, user);
    if (spawned) {
      logTask(task, user.login, 'создан повтор: №' + spawned.seq);
      saveDb();
      audit('task_create', user.login, { id: spawned.id, title: spawned.title, recurring: true });
    }
  }

  json(res, 200, { task: publicTask(task, user), spawned: spawned ? publicTask(spawned, user) : null });
}

async function apiMoveBoard(req, res) {
  const user = requireUser(req);
  const body = await readJson(req);
  const column = String(body.column || '');
  if (!COLUMNS.includes(column)) throw new HttpError(400, 'bad column');
  if (!Array.isArray(body.order)) throw new HttpError(400, 'order array required');
  const tasks = body.order.map((id) => {
    const t = db.tasks.find((x) => x.id === id);
    if (!t) throw new HttpError(404, 'task not found: ' + id);
    if (user.role !== 'admin' && !taskVisibleFor(t, user)) {
      throw new HttpError(403, 'task not visible to you');
    }
    return t;
  });
  // dragging into done is a close: blocked tasks refuse (409, same as PATCH)
  if (column === 'done') {
    const blocked = tasks.filter((t) => t.column !== 'done' && openBlockers(t).length);
    if (blocked.length) {
      throw new HttpError(
        409,
        'Заблокированы, закрыть нельзя: ' +
          blocked.map((t) => '№' + (t.seq != null ? t.seq : t.id)).join(', ')
      );
    }
  }
  const spawned = [];
  tasks.forEach((t, i) => {
    const prevColumn = t.column;
    t.column = column;
    t.order = i;
    if (column === 'done' && prevColumn !== 'done') {
      t.doneAt = nowIso();
      logTask(t, user.login, 'перемещена: ' + (COLUMN_TITLES_RU[prevColumn] || prevColumn) + ' → ' + (COLUMN_TITLES_RU[column] || column));
      if (REPEATS.includes(t.repeat)) {
        const next = spawnRecurring(t, user);
        if (next) {
          logTask(t, user.login, 'создан повтор: №' + next.seq);
          spawned.push(next);
          audit('task_create', user.login, { id: next.id, title: next.title, recurring: true });
        }
      }
    }
    if (column !== 'done' && prevColumn === 'done') {
      delete t.doneAt;
      logTask(t, user.login, 'возвращена из «Готово»: ' + (COLUMN_TITLES_RU[column] || column));
    }
    t.updatedAt = nowIso();
  });
  saveDb();
  audit('task_move', user.login, { column, count: tasks.length });
  json(res, 200, { ok: true, spawned: spawned.map((s) => publicTask(s, user)) });
}

function apiDeleteTask(req, res, id) {
  const user = requireAdmin(req);
  const task = findTask(id);
  if (task.deletedAt) throw new HttpError(410, 'already in trash');
  task.deletedAt = nowIso();
  task.deletedBy = user.login;
  task.updatedAt = nowIso();
  saveDb();
  audit('task_trash', user.login, { id, title: task.title });
  json(res, 200, { ok: true });
}

function apiTrash(req, res) {
  requireAdmin(req);
  const items = db.tasks
    .filter((t) => t.deletedAt)
    .sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
  json(res, 200, {
    tasks: items.map((t) => ({
      id: t.id,
      seq: typeof t.seq === 'number' ? t.seq : null,
      title: t.title,
      priority: PRIORITIES.includes(t.priority) ? t.priority : 'medium',
      deletedAt: t.deletedAt,
      deletedBy: t.deletedBy || null,
    })),
  });
}

function apiRestoreTask(req, res, id) {
  const user = requireAdmin(req);
  const task = findTask(id);
  if (!task.deletedAt) throw new HttpError(400, 'task is not in trash');
  delete task.deletedAt;
  delete task.deletedBy;
  task.updatedAt = nowIso();
  saveDb();
  audit('task_restore', user.login, { id, title: task.title });
  json(res, 200, { ok: true });
}

function apiPurgeTask(req, res, id) {
  const user = requireAdmin(req);
  const task = findTask(id);
  if (Array.isArray(task.attachments)) {
    for (const a of task.attachments) {
      try {
        fs.unlinkSync(path.join(UPLOAD_DIR, a.file));
      } catch {
        /* already gone */
      }
    }
  }
  db.tasks = db.tasks.filter((t) => t.id !== id);
  saveDb();
  audit('task_purge', user.login, { id, title: task.title });
  json(res, 200, { ok: true });
}

function apiReport(req, res, url) {
  requireAdmin(req);
  const from = String(url.searchParams.get('from') || '');
  const to = String(url.searchParams.get('to') || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new HttpError(400, 'from/to required as YYYY-MM-DD');
  }
  const items = db.tasks
    .filter((t) => !t.deletedAt && t.doneAt && t.doneAt.slice(0, 10) >= from && t.doneAt.slice(0, 10) <= to)
    .sort((a, b) => String(a.doneAt).localeCompare(String(b.doneAt)));
  json(res, 200, {
    from,
    to,
    tasks: items.map((t) => ({
      id: t.id,
      seq: typeof t.seq === 'number' ? t.seq : null,
      title: t.title,
      priority: PRIORITIES.includes(t.priority) ? t.priority : 'medium',
      doneAt: t.doneAt,
      assignees: t.assignees.slice(),
    })),
  });
}

function isImageMagic(buf, mime) {
  if (mime === 'image/png') return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e;
  if (mime === 'image/jpeg') return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
  if (mime === 'image/gif') return buf.slice(0, 6).toString('ascii').indexOf('GIF8') === 0;
  if (mime === 'image/webp') return buf.length > 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
  return false;
}

async function apiAddAttachment(req, res, id) {
  const user = requireUser(req);
  const task = findTask(id);
  if (task.deletedAt) throw new HttpError(410, 'task in trash');
  if (user.role !== 'admin' && !taskVisibleFor(task, user)) throw new HttpError(403, 'task not visible to you');
  const body = await readJson(req, Math.ceil((MAX_ATTACH_BYTES * 4) / 3) + 65536);
  const mime = String(body.mime || '');
  const ext = ATT_MIME[mime];
  if (!ext) throw new HttpError(400, 'only png/jpeg/gif/webp images are allowed');
  let b64 = String(body.data || '');
  const comma = b64.indexOf(',');
  if (b64.slice(0, 5) === 'data:' && comma > 0) b64 = b64.slice(comma + 1);
  let buf;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    throw new HttpError(400, 'invalid base64');
  }
  if (!buf.length) throw new HttpError(400, 'empty file');
  if (buf.length > MAX_ATTACH_BYTES) throw new HttpError(413, 'file too large (max 8 MB)');
  if (!isImageMagic(buf, mime)) throw new HttpError(400, 'file content does not match declared image type');
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const stored = 'a' + crypto.randomBytes(8).toString('hex') + ext;
  fs.writeFileSync(path.join(UPLOAD_DIR, stored), buf);
  const att = {
    name: String(body.name || 'image').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120) || 'image',
    file: stored,
    mime,
    size: buf.length,
    at: nowIso(),
    by: user.login,
  };
  if (!Array.isArray(task.attachments)) task.attachments = [];
  task.attachments.push(att);
  task.updatedAt = nowIso();
  saveDb();
  audit('attachment_add', user.login, { task: task.id, name: att.name });
  json(res, 201, { attachment: att });
}

async function apiDeleteAttachment(req, res, taskId, file) {
  const user = requireUser(req);
  const task = findTask(taskId);
  if (task.deletedAt) throw new HttpError(410, 'task in trash');
  if (user.role !== 'admin' && !taskVisibleFor(task, user)) throw new HttpError(403, 'task not visible to you');
  const atts = Array.isArray(task.attachments) ? task.attachments : [];
  const att = atts.find((a) => a.file === file);
  if (!att) throw new HttpError(404, 'attachment not found');
  if (user.role !== 'admin' && att.by !== user.login) throw new HttpError(403, 'only the author or admin can delete');
  task.attachments = atts.filter((a) => a.file !== file);
  task.updatedAt = nowIso();
  saveDb();
  try {
    fs.unlinkSync(path.join(UPLOAD_DIR, file));
  } catch {
    /* already gone */
  }
  audit('attachment_delete', user.login, { task: task.id, file });
  json(res, 200, { ok: true });
}

async function apiCreateUser(req, res) {
  const admin = requireAdmin(req);
  const body = await readJson(req);
  const login = String(body.login || '').trim().slice(0, 40);
  const password = String(body.password || '');
  if (!/^[a-zA-Z0-9_.-]+$/.test(login)) {
    throw new HttpError(400, 'login: letters, digits, _ . - only');
  }
  if (password.length < 4) throw new HttpError(400, 'password must be at least 4 characters');
  if (db.users.some((u) => u.login.toLowerCase() === login.toLowerCase())) {
    throw new HttpError(409, 'login already exists');
  }
  const salt = makeSalt();
  const user = {
    id: 'u' + crypto.randomBytes(5).toString('hex'),
    login,
    role: body.role === 'admin' ? 'admin' : 'user',
    salt,
    passHash: hashPass(password, salt),
    createdAt: nowIso(),
  };
  db.users.push(user);
  saveDb();
  audit('user_create', admin.login, { login: user.login, role: user.role });
  json(res, 201, { user: { id: user.id, login: user.login, role: user.role } });
}

async function apiUserPassword(req, res, id) {
  const admin = requireAdmin(req);
  const target = findUser(id);
  const body = await readJson(req);
  const password = String(body.password || '');
  if (password.length < 4) throw new HttpError(400, 'password must be at least 4 characters');
  target.salt = makeSalt();
  target.passHash = hashPass(password, target.salt);
  saveDb();
  audit('user_password', admin.login, { login: target.login });
  json(res, 200, { ok: true });
}

function apiDeleteUser(req, res, id) {
  const admin = requireAdmin(req);
  const target = findUser(id);
  if (target.id === admin.id) throw new HttpError(400, 'cannot delete yourself');
  if (target.role === 'admin' && db.users.filter((u) => u.role === 'admin').length <= 1) {
    throw new HttpError(400, 'cannot delete the last admin');
  }
  db.users = db.users.filter((u) => u.id !== id);
  for (const token of Object.keys(db.sessions)) {
    if (db.sessions[token].userId === id) delete db.sessions[token];
  }
  saveDb();
  audit('user_delete', admin.login, { login: target.login });
  json(res, 200, { ok: true });
}

function serveUpload(res, file) {
  if (!/^[a-z0-9]+\.(png|jpg|gif|webp)$/.test(file)) {
    json(res, 400, { error: 'bad file name' });
    return;
  }
  fs.readFile(path.join(UPLOAD_DIR, file), (err, data) => {
    if (err) {
      json(res, 404, { error: 'file not found' });
      return;
    }
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[path.extname(file)];
    send(res, 200, data, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=86400' });
  });
}

// ---------- comments ----------

async function apiAddComment(req, res, id) {
  const user = requireUser(req);
  const task = findTask(id);
  if (task.deletedAt) throw new HttpError(410, 'task in trash');
  if (user.role !== 'admin' && !taskVisibleFor(task, user)) throw new HttpError(403, 'task not visible to you');
  const body = await readJson(req);
  const text = String(body.text || '').trim().slice(0, 4000);
  if (!text) throw new HttpError(400, 'comment text is required');
  if (!Array.isArray(task.comments)) task.comments = [];
  const comment = {
    id: 'c' + crypto.randomBytes(5).toString('hex'),
    author: user.login,
    authorId: user.id,
    text,
    at: nowIso(),
  };
  task.comments.push(comment);
  logTask(task, user.login, 'добавлен комментарий');
  task.updatedAt = nowIso();
  saveDb();
  audit('comment_add', user.login, { task: task.id });
  json(res, 201, { comment, task: publicTask(task, user) });
}

function apiDeleteComment(req, res, taskId, cid) {
  const user = requireUser(req);
  const task = findTask(taskId);
  if (task.deletedAt) throw new HttpError(410, 'task in trash');
  if (user.role !== 'admin' && !taskVisibleFor(task, user)) throw new HttpError(403, 'task not visible to you');
  const comments = Array.isArray(task.comments) ? task.comments : [];
  const c = comments.find((x) => x.id === cid);
  if (!c) throw new HttpError(404, 'comment not found');
  if (user.role !== 'admin' && c.authorId !== user.id) {
    throw new HttpError(403, 'only the author or admin can delete');
  }
  task.comments = comments.filter((x) => x.id !== cid);
  logTask(task, user.login, 'удалён комментарий');
  task.updatedAt = nowIso();
  saveDb();
  audit('comment_delete', user.login, { task: task.id });
  json(res, 200, { task: publicTask(task, user) });
}

// ---------- presence (who is online, which card is open) ----------

const presence = new Map(); // session token -> { userId, openTaskId, at }
const PRESENCE_TTL_MS = 45000;

function presenceList() {
  const now = Date.now();
  const out = [];
  for (const [token, p] of presence) {
    if (now - p.at > PRESENCE_TTL_MS) {
      presence.delete(token);
      continue;
    }
    const u = db.users.find((x) => x.id === p.userId);
    if (u) out.push({ userId: p.userId, login: u.login, openTaskId: p.openTaskId });
  }
  return out;
}

function apiPresenceHeartbeat(req, res) {
  const user = requireUser(req);
  const token = parseCookies(req).kb_token;
  return readJson(req).then((body) => {
    const openTaskId = typeof body.openTask === 'string' && db.tasks.some((t) => t.id === body.openTask)
      ? body.openTask
      : null;
    presence.set(token, { userId: user.id, openTaskId, at: Date.now() });
    json(res, 200, { ok: true, peers: presenceList() });
  });
}

function apiPresenceList(req, res) {
  requireUser(req);
  json(res, 200, { peers: presenceList() });
}

// ---------- activity feed (tail of audit.log) ----------

function apiActivity(req, res, url) {
  requireAdmin(req);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  let lines = [];
  try {
    lines = fs.readFileSync(path.join(DATA_DIR, 'audit.log'), 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    lines = [];
  }
  const items = [];
  for (let i = lines.length - 1; i >= 0 && items.length < limit; i--) {
    try {
      const a = JSON.parse(lines[i]);
      // attach seq for task-related events so the feed can show №N
      if (a.details && a.details.id) {
        const t = db.tasks.find((x) => x.id === a.details.id);
        if (t) a.seq = t.seq;
      }
      items.push(a);
    } catch {
      /* skip broken line */
    }
  }
  json(res, 200, { items });
}

// ---------- static ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    json(res, 403, { error: 'forbidden' });
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      // SPA fallback
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, data2) => {
        if (err2) {
          json(res, 404, { error: 'not found' });
          return;
        }
        send(res, 200, data2, { 'Content-Type': 'text/html; charset=utf-8' });
      });
      return;
    }
    send(res, 200, data, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
  });
}

// ---------- router ----------

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const method = req.method;

  if (p.startsWith('/api/')) {
    if (method === 'POST' && p === '/api/login') return apiLogin(req, res, req.socket.remoteAddress || '?');
    if (method === 'POST' && p === '/api/logout') return apiLogout(req, res);
    if (method === 'GET' && p === '/api/state') return apiState(req, res);
    if (method === 'POST' && p === '/api/tasks') return apiCreateTask(req, res);
    if (method === 'PATCH' && p === '/api/board') return apiMoveBoard(req, res);
    if (method === 'POST' && p === '/api/users') return apiCreateUser(req, res);
    if (method === 'GET' && p === '/api/trash') return apiTrash(req, res);
    if (method === 'GET' && p === '/api/report') return apiReport(req, res, url);
    if (method === 'GET' && p === '/api/activity') return apiActivity(req, res, url);
    if (method === 'GET' && p === '/api/presence') return apiPresenceList(req, res);
    if (method === 'POST' && p === '/api/presence') return apiPresenceHeartbeat(req, res);

    let am = p.match(/^\/api\/tasks\/([a-z0-9]+)\/attachments$/);
    if (am && method === 'POST') return apiAddAttachment(req, res, am[1]);
    am = p.match(/^\/api\/tasks\/([a-z0-9]+)\/attachments\/([a-z0-9.]+)$/);
    if (am && method === 'DELETE') return apiDeleteAttachment(req, res, am[1], am[2]);

    am = p.match(/^\/api\/tasks\/([a-z0-9]+)\/comments$/);
    if (am && method === 'POST') return apiAddComment(req, res, am[1]);
    am = p.match(/^\/api\/tasks\/([a-z0-9]+)\/comments\/([a-z0-9]+)$/);
    if (am && method === 'DELETE') return apiDeleteComment(req, res, am[1], am[2]);

    am = p.match(/^\/api\/tasks\/([a-z0-9]+)\/restore$/);
    if (am && method === 'POST') return apiRestoreTask(req, res, am[1]);
    am = p.match(/^\/api\/tasks\/([a-z0-9]+)\/purge$/);
    if (am && method === 'DELETE') return apiPurgeTask(req, res, am[1]);

    let m = p.match(/^\/api\/tasks\/([a-z0-9]+)$/);
    if (m && method === 'PATCH') return apiPatchTask(req, res, m[1]);
    if (m && method === 'DELETE') return apiDeleteTask(req, res, m[1]);

    m = p.match(/^\/api\/users\/([a-z0-9]+)\/password$/);
    if (m && method === 'POST') return apiUserPassword(req, res, m[1]);
    m = p.match(/^\/api\/users\/([a-z0-9]+)$/);
    if (m && method === 'DELETE') return apiDeleteUser(req, res, m[1]);

    throw new HttpError(404, 'unknown api route');
  }

  if (method === 'GET' && p.startsWith('/uploads/')) {
    requireUser(req);
    return serveUpload(res, p.slice('/uploads/'.length));
  }

  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method not allowed');
  return serveStatic(req, res, p);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    const code = err instanceof HttpError ? err.code : 500;
    if (code === 500) console.error('500:', err);
    if (!res.headersSent) json(res, code, { error: err.message || 'server error' });
    else res.end();
  });
});

loadDb();
const bootstrapPass = ensureAdmin();
ensureSeq();
server.listen(PORT, '0.0.0.0', () => {
  console.log('Kanban board on http://0.0.0.0:' + PORT);
  if (bootstrapPass) {
    console.log('First run: admin credentials written to data/admin-credentials.txt');
    console.log('login: admin  password: ' + bootstrapPass);
  }
});
