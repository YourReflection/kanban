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
    // миграция: новые схемы для старых data.json
    if (!Array.isArray(db.labels)) db.labels = [];
    if (!Array.isArray(db.customFields)) db.customFields = [];
    if (!Array.isArray(db.tokens)) db.tokens = [];
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('db load failed, starting fresh:', e.message);
    db = { users: [], tasks: [], sessions: {}, labels: [], customFields: [], tokens: [] };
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
  // API-токен (Authorization: Bearer kb_...) — работает вместо сессии;
  // права токена = права его создателя (как в board-planner: токен наследует роль)
  const auth = req.headers.authorization;
  if (auth && /^Bearer\s+/i.test(auth)) {
    const raw = auth.replace(/^Bearer\s+/i, '').trim();
    const rawHash = crypto.createHash('sha256').update(raw).digest('hex');
    const tok = (db.tokens || []).find((t) => t.hash === rawHash);
    if (!tok) return null;
    const user = db.users.find((u) => u.id === tok.userId);
    if (!user) return null;
    tok.lastUsedAt = nowIso();
    return user;
  }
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
    labels: Array.isArray(task.labels) ? task.labels : [],
    customValues:
      task.customValues && typeof task.customValues === 'object' && !Array.isArray(task.customValues)
        ? task.customValues
        : {},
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
    labels: db.labels,
    fields: db.customFields,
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
    labels: Array.isArray(body.labels)
      ? body.labels.filter((lid) => db.labels.some((l) => l.id === lid))
      : [],
    customValues: sanitizeCustomValues(body.customValues),
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  logTask(task, user.login, 'создана задача');
  db.tasks.push(task);
  saveDb();
  audit('task_create', user.login, { id: task.id, title: task.title });
  json(res, 201, { task: publicTask(task, user) });
}

// Приведение значений кастомных полей: оставляем только известные поля,
// приводим тип. Пустое/некорректное значение просто не попадает в результат.
function sanitizeCustomValues(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const f of db.customFields) {
    // ключ может быть как id поля, так и его именем (удобнее для MCP/ручных вызовов)
    let v;
    if (f.id in raw) {
      v = raw[f.id];
    } else {
      const key = Object.keys(raw).find((k) => k.toLowerCase() === f.name.toLowerCase());
      if (key === undefined) continue;
      v = raw[key];
    }
    if (f.type === 'number') {
      const n = Number(v);
      if (v !== '' && v !== null && v !== undefined && Number.isFinite(n)) out[f.id] = n;
    } else if (f.type === 'checkbox') {
      out[f.id] = !!v;
    } else if (f.type === 'date') {
      const s = String(v);
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) out[f.id] = s;
    } else {
      out[f.id] = String(v).slice(0, 500);
    }
  }
  return out;
}

// Ядро патча задачи: меняет поля по body, пишет лог, сохраняет, возвращает
// {changes, spawned}. Используется и HTTP-обработчиком, и MCP-инструментами.
function patchTaskCore(task, body, user) {
  const isAdmin = user.role === 'admin';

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
  if (isAdmin && Array.isArray(body.labels)) {
    const next = body.labels.filter((lid) => db.labels.some((l) => l.id === lid));
    if (JSON.stringify(next) !== JSON.stringify(task.labels || [])) {
      const names = next.map((lid) => {
        const l = db.labels.find((x) => x.id === lid);
        return l ? l.name : lid;
      });
      changes.push('метки: ' + (names.length ? names.join(', ') : 'сняты'));
    }
    task.labels = next;
  }
  if (isAdmin && body.customValues && typeof body.customValues === 'object' && !Array.isArray(body.customValues)) {
    const next = sanitizeCustomValues(body.customValues);
    if (JSON.stringify(next) !== JSON.stringify(task.customValues || {})) changes.push('поля задачи изменены');
    task.customValues = next;
  }

  task.updatedAt = nowIso();
  for (const c of changes) logTask(task, user.login, c);
  saveDb();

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

  return { changes, spawned };
}

async function apiPatchTask(req, res, id) {
  const user = requireUser(req);
  const task = findTask(id);
  if (task.deletedAt) throw new HttpError(410, 'task in trash');
  const isAdmin = user.role === 'admin';
  if (!isAdmin && !taskVisibleFor(task, user)) throw new HttpError(403, 'task not visible to you');
  const body = await readJson(req);

  const { spawned } = patchTaskCore(task, body, user);
  audit('task_update', user.login, { id: task.id, fields: Object.keys(body) });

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

// ---------- метки (labels) ----------

const LABEL_COLORS = ['#6e8bff', '#4dd4ac', '#ffb547', '#ff5c7a', '#c4b5fd', '#38bdf8', '#f472b6', '#94a3b8'];

function apiListLabels(req, res) {
  requireUser(req);
  json(res, 200, { labels: db.labels });
}

async function apiCreateLabel(req, res) {
  const user = requireAdmin(req);
  const body = await readJson(req);
  const name = String(body.name || '').trim().slice(0, 40);
  if (!name) throw new HttpError(400, 'название метки обязательно');
  if (db.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
    throw new HttpError(409, 'метка с таким названием уже есть');
  }
  const color = LABEL_COLORS.includes(body.color) ? body.color : LABEL_COLORS[0];
  const label = { id: 'l' + crypto.randomBytes(4).toString('hex'), name, color, createdAt: nowIso() };
  db.labels.push(label);
  saveDb();
  audit('label_create', user.login, { name });
  json(res, 201, { label });
}

async function apiPatchLabel(req, res, id) {
  const user = requireAdmin(req);
  const label = db.labels.find((l) => l.id === id);
  if (!label) throw new HttpError(404, 'метка не найдена');
  const body = await readJson(req);
  const name = String(body.name || '').trim().slice(0, 40);
  if (name) label.name = name;
  if (LABEL_COLORS.includes(body.color)) label.color = body.color;
  saveDb();
  audit('label_update', user.login, { name: label.name });
  json(res, 200, { label });
}

function apiDeleteLabel(req, res, id) {
  const user = requireAdmin(req);
  const label = db.labels.find((l) => l.id === id);
  if (!label) throw new HttpError(404, 'метка не найдена');
  db.labels = db.labels.filter((l) => l.id !== id);
  for (const t of db.tasks) {
    if (Array.isArray(t.labels) && t.labels.includes(id)) {
      t.labels = t.labels.filter((x) => x !== id);
    }
  }
  saveDb();
  audit('label_delete', user.login, { name: label.name });
  json(res, 200, { ok: true });
}

// ---------- кастомные поля (custom fields) ----------

const FIELD_TYPES = ['text', 'number', 'date', 'checkbox'];
const FIELD_TYPE_TITLES = { text: 'текст', number: 'число', date: 'дата', checkbox: 'галочка' };

function apiListFields(req, res) {
  requireUser(req);
  json(res, 200, { fields: db.customFields });
}

async function apiCreateField(req, res) {
  const user = requireAdmin(req);
  const body = await readJson(req);
  const name = String(body.name || '').trim().slice(0, 40);
  if (!name) throw new HttpError(400, 'название поля обязательно');
  if (db.customFields.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
    throw new HttpError(409, 'поле с таким названием уже есть');
  }
  const type = FIELD_TYPES.includes(body.type) ? body.type : 'text';
  const field = { id: 'f' + crypto.randomBytes(4).toString('hex'), name, type, createdAt: nowIso() };
  db.customFields.push(field);
  saveDb();
  audit('field_create', user.login, { name, type });
  json(res, 201, { field });
}

async function apiPatchField(req, res, id) {
  const user = requireAdmin(req);
  const field = db.customFields.find((f) => f.id === id);
  if (!field) throw new HttpError(404, 'поле не найдено');
  const body = await readJson(req);
  const name = String(body.name || '').trim().slice(0, 40);
  if (name) field.name = name;
  // тип менять нельзя: старые значения под ним уже лежат
  saveDb();
  audit('field_update', user.login, { name: field.name });
  json(res, 200, { field });
}

function apiDeleteField(req, res, id) {
  const user = requireAdmin(req);
  const field = db.customFields.find((f) => f.id === id);
  if (!field) throw new HttpError(404, 'поле не найдено');
  db.customFields = db.customFields.filter((f) => f.id !== id);
  for (const t of db.tasks) {
    if (t.customValues && id in t.customValues) {
      delete t.customValues[id];
    }
  }
  saveDb();
  audit('field_delete', user.login, { name: field.name });
  json(res, 200, { ok: true });
}

// ---------- API-токены ----------

function publicToken(t) {
  const owner = db.users.find((u) => u.id === t.userId);
  return {
    id: t.id,
    name: t.name,
    prefix: t.prefix,
    owner: owner ? owner.login : '?',
    createdAt: t.createdAt,
    lastUsedAt: t.lastUsedAt || null,
  };
}

function apiListTokens(req, res) {
  requireAdmin(req);
  json(res, 200, { tokens: (db.tokens || []).map(publicToken) });
}

async function apiCreateToken(req, res) {
  const user = requireAdmin(req);
  const body = await readJson(req);
  const name = String(body.name || '').trim().slice(0, 60) || 'без имени';
  const secret = 'kb_' + crypto.randomBytes(24).toString('hex');
  const token = {
    id: 'tk' + crypto.randomBytes(4).toString('hex'),
    name,
    prefix: secret.slice(0, 11),
    hash: crypto.createHash('sha256').update(secret).digest('hex'),
    userId: user.id,
    createdAt: nowIso(),
    lastUsedAt: null,
  };
  if (!Array.isArray(db.tokens)) db.tokens = [];
  db.tokens.push(token);
  saveDb();
  audit('token_create', user.login, { name });
  // секрет отдаётся один раз и нигде не хранится в открытом виде
  json(res, 201, { token: publicToken(token), secret });
}

function apiDeleteToken(req, res, id) {
  const user = requireAdmin(req);
  const token = (db.tokens || []).find((t) => t.id === id);
  if (!token) throw new HttpError(404, 'токен не найден');
  db.tokens = db.tokens.filter((t) => t.id !== id);
  saveDb();
  audit('token_delete', user.login, { name: token.name });
  json(res, 200, { ok: true });
}

// ---------- MCP-сервер (JSON-RPC поверх POST /mcp, по образцу board-planner) ----------
// Токен обязателен: Authorization: Bearer kb_... — права = права создателя токена.
// Инструменты отвечают текстом (content[].text), ошибки инструмента — isError.

const MCP_TOOLS = [
  {
    name: 'list_tasks',
    description: 'Список задач доски с фильтрами (колонка, приоритет, метка, текст).',
    inputSchema: {
      type: 'object',
      properties: {
        column: { type: 'string', description: 'backlog | work | review | done' },
        priority: { type: 'string', description: 'high | medium | low' },
        label: { type: 'string', description: 'имя метки' },
        query: { type: 'string', description: 'подстрока заголовка/описания' },
        limit: { type: 'number', description: 'максимум строк, по умолчанию 50' },
      },
    },
  },
  {
    name: 'get_task',
    description: 'Полные данные задачи по её номеру (№) или id.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string', description: 'номер №N или id задачи' } }, required: ['ref'] },
  },
  {
    name: 'create_task',
    description: 'Создать задачу.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        desc: { type: 'string' },
        column: { type: 'string', description: 'по умолчанию backlog' },
        priority: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' }, description: 'имена меток' },
      },
      required: ['title'],
    },
  },
  {
    name: 'update_task',
    description: 'Изменить задачу: заголовок, описание, колонку, приоритет, метки, чек-лист, блокировки, повтор, кастомные поля.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        title: { type: 'string' },
        desc: { type: 'string' },
        column: { type: 'string' },
        priority: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' }, description: 'имена меток' },
        comment: { type: 'string', description: 'добавить комментарий' },
        customValues: { type: 'object', description: 'значения кастомных полей по имени поля' },
      },
      required: ['ref'],
    },
  },
  {
    name: 'add_comment',
    description: 'Добавить комментарий к задаче.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string' }, text: { type: 'string' } }, required: ['ref', 'text'] },
  },
  {
    name: 'list_labels',
    description: 'Список меток доски.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'board_summary',
    description: 'Сводка по доске: счётчики колонок, высокий приоритет, зависшие, метки.',
    inputSchema: { type: 'object', properties: {} },
  },
];

// находит задачу по №N (seq) или по id
function mcpFindTask(ref) {
  const r = String(ref || '').trim();
  if (/^\d+$/.test(r)) {
    const bySeq = db.tasks.find((t) => t.seq === Number(r) && !t.deletedAt);
    if (bySeq) return bySeq;
  }
  const byId = db.tasks.find((t) => t.id === r && !t.deletedAt);
  if (byId) return byId;
  throw new Error('Задача не найдена: ' + r);
}

// имя -> id метки (несуществующие метки молча отбрасываем)
function mcpLabelIds(names) {
  if (!Array.isArray(names)) return undefined;
  return names
    .map((n) => {
      const l = db.labels.find((x) => x.name.toLowerCase() === String(n).toLowerCase());
      return l ? l.id : null;
    })
    .filter(Boolean);
}

function mcpTaskLine(t) {
  const labels = (t.labels || [])
    .map((id) => {
      const l = db.labels.find((x) => x.id === id);
      return l ? l.name : null;
    })
    .filter(Boolean);
  return (
    '№' + (t.seq != null ? t.seq : '?') + ' [' + (COLUMN_TITLES_RU[t.column] || t.column) + '] ' +
    t.title + ' (приоритет: ' + t.priority + (labels.length ? ', метки: ' + labels.join(', ') : '') + ')'
  );
}

async function mcpDispatch(user, name, args) {
  const isAdmin = user.role === 'admin';
  const a = args || {};

  if (name === 'list_tasks') {
    let tasks = db.tasks.filter((t) => !t.deletedAt && taskVisibleFor(t, user));
    if (a.column && COLUMNS.includes(a.column)) tasks = tasks.filter((t) => t.column === a.column);
    if (a.priority && PRIORITIES.includes(a.priority)) tasks = tasks.filter((t) => t.priority === a.priority);
    if (a.label) {
      const l = db.labels.find((x) => x.name.toLowerCase() === String(a.label).toLowerCase());
      tasks = l ? tasks.filter((t) => (t.labels || []).includes(l.id)) : [];
    }
    if (a.query) {
      const q = String(a.query).toLowerCase();
      tasks = tasks.filter((t) => t.title.toLowerCase().includes(q) || (t.desc || '').toLowerCase().includes(q));
    }
    const limit = Math.min(Number(a.limit) || 50, 200);
    const shown = tasks.slice(0, limit);
    if (!shown.length) return { text: 'Задач не найдено.' };
    return { text: 'Найдено ' + tasks.length + ' (показано ' + shown.length + '):\n' + shown.map(mcpTaskLine).join('\n') };
  }

  if (name === 'get_task') {
    const t = mcpFindTask(a.ref);
    if (!taskVisibleFor(t, user)) throw new Error('Задача скрыта от вас');
    const lines = [
      '№' + t.seq + ' — ' + t.title,
      'Колонка: ' + (COLUMN_TITLES_RU[t.column] || t.column) + ', приоритет: ' + t.priority,
      'Создана: ' + t.createdAt + ', изменена: ' + t.updatedAt,
    ];
    if (t.desc) lines.push('Описание: ' + t.desc);
    const labels = (t.labels || []).map((id) => (db.labels.find((l) => l.id === id) || {}).name).filter(Boolean);
    if (labels.length) lines.push('Метки: ' + labels.join(', '));
    if (t.assignees.length) {
      lines.push('Исполнители: ' + t.assignees.map((id) => (db.users.find((u) => u.id === id) || {}).login || id).join(', '));
    }
    if ((t.checklist || []).length) {
      lines.push('Чек-лист: ' + t.checklist.map((c) => (c.done ? '[x] ' : '[ ] ') + c.text).join('; '));
    }
    if (Object.keys(t.customValues || {}).length) {
      lines.push('Поля: ' + Object.entries(t.customValues).map(([k, v]) => k + '=' + v).join(', '));
    }
    if (t.comments && t.comments.length) {
      lines.push('Комментарии (' + t.comments.length + '):');
      for (const c of t.comments.slice(-5)) lines.push('  ' + c.author + ': ' + c.text);
    }
    return { text: lines.join('\n') };
  }

  if (name === 'create_task') {
    if (!isAdmin) throw new Error('Создавать задачи может только админ');
    const column = COLUMNS.includes(a.column) ? a.column : 'backlog';
    const title = String(a.title || '').trim().slice(0, 200);
    if (!title) throw new Error('Заголовок обязателен');
    const task = {
      id: 't' + crypto.randomBytes(6).toString('hex'),
      seq: (db.seq = (typeof db.seq === 'number' ? db.seq : 0) + 1),
      title,
      desc: String(a.desc || '').slice(0, 5000),
      column,
      order: db.tasks.filter((t) => t.column === column).length,
      priority: PRIORITIES.includes(a.priority) ? a.priority : 'medium',
      assignees: [],
      history: [],
      visibility: {},
      comments: [],
      log: [],
      checklist: [],
      blockedBy: [],
      repeat: '',
      labels: mcpLabelIds(a.labels) || [],
      customValues: {},
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    logTask(task, user.login, 'создана задача (MCP)');
    db.tasks.push(task);
    saveDb();
    audit('task_create', user.login, { id: task.id, title: task.title, via: 'mcp' });
    return { text: 'Создана задача №' + task.seq + ': ' + task.title };
  }

  if (name === 'update_task') {
    const t = mcpFindTask(a.ref);
    if (!taskVisibleFor(t, user)) throw new Error('Задача скрыта от вас');
    const body = {};
    if (typeof a.title === 'string') body.title = a.title;
    if (typeof a.desc === 'string') body.desc = a.desc;
    if (typeof a.column === 'string') body.column = a.column;
    if (typeof a.priority === 'string') body.priority = a.priority;
    if (a.labels !== undefined) body.labels = mcpLabelIds(a.labels) || [];
    if (a.customValues && typeof a.customValues === 'object') {
      // клиент присылает значения по ИМЕНИ поля — превращаем в id
      const byName = {};
      for (const [k, v] of Object.entries(a.customValues)) {
        const f = db.customFields.find((x) => x.name.toLowerCase() === k.toLowerCase() || x.id === k);
        if (f) byName[f.id] = v;
      }
      body.customValues = byName;
    }
    const { spawned } = patchTaskCore(t, body, user);
    if (typeof a.comment === 'string' && a.comment.trim()) {
      if (!Array.isArray(t.comments)) t.comments = [];
      t.comments.push({
        id: 'c' + crypto.randomBytes(5).toString('hex'),
        author: user.login,
        authorId: user.id,
        text: a.comment.trim().slice(0, 4000),
        at: nowIso(),
      });
      logTask(t, user.login, 'добавлен комментарий (MCP)');
      t.updatedAt = nowIso();
      saveDb();
    }
    audit('task_update', user.login, { id: t.id, fields: Object.keys(body), via: 'mcp' });
    let out = 'Обновлена задача №' + t.seq + ': ' + t.title;
    if (spawned) out += '\nСоздан повтор: №' + spawned.seq;
    return { text: out };
  }

  if (name === 'add_comment') {
    const t = mcpFindTask(a.ref);
    if (!taskVisibleFor(t, user)) throw new Error('Задача скрыта от вас');
    const text = String(a.text || '').trim().slice(0, 4000);
    if (!text) throw new Error('Текст комментария пуст');
    if (!Array.isArray(t.comments)) t.comments = [];
    t.comments.push({
      id: 'c' + crypto.randomBytes(5).toString('hex'),
      author: user.login,
      authorId: user.id,
      text,
      at: nowIso(),
    });
    logTask(t, user.login, 'добавлен комментарий (MCP)');
    t.updatedAt = nowIso();
    saveDb();
    audit('comment_add', user.login, { task: t.id, via: 'mcp' });
    return { text: 'Комментарий добавлен к №' + t.seq };
  }

  if (name === 'list_labels') {
    if (!db.labels.length) return { text: 'Меток нет.' };
    return { text: db.labels.map((l) => l.name + ' (' + l.color + ')').join('\n') };
  }

  if (name === 'board_summary') {
    const alive = db.tasks.filter((t) => !t.deletedAt);
    const lines = ['Всего задач: ' + alive.length];
    for (const c of COLUMNS) {
      lines.push('  ' + (COLUMN_TITLES_RU[c] || c) + ': ' + alive.filter((t) => t.column === c).length);
    }
    lines.push('Высокий приоритет: ' + alive.filter((t) => t.priority === 'high').length);
    const stuck = alive.filter(
      (t) => (t.column === 'work' || t.column === 'review') &&
        Date.now() - Date.parse(t.updatedAt || t.createdAt || 0) > 7 * 24 * 3600 * 1000
    );
    lines.push('Зависшие (>7 дней без изменений): ' + stuck.length);
    for (const l of db.labels) {
      lines.push('  метка «' + l.name + '»: ' + alive.filter((t) => (t.labels || []).includes(l.id)).length);
    }
    return { text: lines.join('\n') };
  }

  throw new Error('Неизвестный инструмент: ' + name);
}

async function apiMcp(req, res) {
  // токен обязателен — сессионные куки не принимаем, чтобы MCP жил своим секретом
  const auth = req.headers.authorization;
  if (!auth || !/^Bearer\s+/i.test(auth)) {
    json(res, 401, { error: 'Требуется Authorization: Bearer <токен>' });
    return;
  }
  const user = currentUser(req);
  if (!user) {
    json(res, 401, { error: 'Токен недействителен' });
    return;
  }
  const body = await readJson(req, 1e6);
  const id = body && body.id !== undefined ? body.id : null;
  const method = String((body && body.method) || '');

  // уведомления (без id) — по спецификации не требуют ответа
  if (id === null && method.startsWith('notifications/')) {
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end();
    return;
  }

  const ok = (result) => json(res, 200, { jsonrpc: '2.0', id, result });
  const fail = (code, message) => json(res, 200, { jsonrpc: '2.0', id, error: { code, message } });

  try {
    if (method === 'initialize') {
      ok({
        protocolVersion: String((body.params && body.params.protocolVersion) || '2025-06-18'),
        capabilities: { tools: {} },
        serverInfo: { name: 'kanban-mcp', version: '1.0.0' },
      });
      return;
    }
    if (method === 'ping') {
      ok({});
      return;
    }
    if (method === 'tools/list') {
      ok({ tools: MCP_TOOLS });
      return;
    }
    if (method === 'tools/call') {
      const params = body.params || {};
      try {
        const result = await mcpDispatch(user, String(params.name || ''), params.arguments || {});
        ok({ content: [{ type: 'text', text: result.text }], isError: false });
      } catch (err) {
        ok({ content: [{ type: 'text', text: err.message || String(err) }], isError: true });
      }
      return;
    }
    fail(-32601, 'Метод не найден: ' + method);
  } catch (err) {
    fail(-32603, err.message || 'internal error');
  }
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

  // MCP живёт вне /api/ — путь ровно /mcp (JSON-RPC поверх POST)
  if (p === '/mcp' && method === 'POST') return apiMcp(req, res);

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

    // метки
    if (method === 'GET' && p === '/api/labels') return apiListLabels(req, res);
    if (method === 'POST' && p === '/api/labels') return apiCreateLabel(req, res);
    // кастомные поля
    if (method === 'GET' && p === '/api/fields') return apiListFields(req, res);
    if (method === 'POST' && p === '/api/fields') return apiCreateField(req, res);
    // API-токены
    if (method === 'GET' && p === '/api/tokens') return apiListTokens(req, res);
    if (method === 'POST' && p === '/api/tokens') return apiCreateToken(req, res);

    let lm = p.match(/^\/api\/labels\/([a-z0-9]+)$/);
    if (lm && method === 'PATCH') return apiPatchLabel(req, res, lm[1]);
    if (lm && method === 'DELETE') return apiDeleteLabel(req, res, lm[1]);

    let fm = p.match(/^\/api\/fields\/([a-z0-9]+)$/);
    if (fm && method === 'PATCH') return apiPatchField(req, res, fm[1]);
    if (fm && method === 'DELETE') return apiDeleteField(req, res, fm[1]);

    let tm = p.match(/^\/api\/tokens\/([a-z0-9]+)$/);
    if (tm && method === 'DELETE') return apiDeleteToken(req, res, tm[1]);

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
