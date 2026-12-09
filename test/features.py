# -*- coding: utf-8 -*-
"""Feature tests: priority + attachments. Self-cleaning, then creates demo tasks."""
import base64
import json
import os
import struct
import sys
import urllib.error
import urllib.request
import http.cookiejar
import zlib

BASE = 'http://127.0.0.1:8099'
CREDS = r'D:\Kanban\data\admin-credentials.txt'
failed = []


def check(name, cond, detail=''):
    print(('[OK ] ' if cond else '[FAIL] ') + name + ('' if cond else ' -- ' + str(detail)))
    if not cond:
        failed.append(name)


class Client:
    def __init__(self):
        self.cj = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.cj))

    def req(self, method, path, body=None, raw=None, ctype='application/json'):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        r = urllib.request.Request(BASE + path, data=data, method=method)
        if data is not None:
            r.add_header('Content-Type', ctype)
        try:
            with self.opener.open(r, timeout=15) as resp:
                b = resp.read()
                try:
                    return resp.status, json.loads(b.decode() or '{}'), b
                except Exception:
                    return resp.status, {}, b
        except urllib.error.HTTPError as e:
            b = e.read()
            try:
                return e.code, json.loads(b.decode() or '{}'), b
            except Exception:
                return e.code, {}, b


def make_png(w, h, top, bottom):
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)

    rows = b''
    for y in range(h):
        f = y / max(h - 1, 1)
        color = bytes(int(top[i] + (bottom[i] - top[i]) * f) for i in range(3))
        rows += b'\x00' + color * w
    return (
        b'\x89PNG\r\n\x1a\n'
        + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
        + chunk(b'IDAT', zlib.compress(rows, 9))
        + chunk(b'IEND', b'')
    )


# --- snapshot original state ---
admin = Client()
with open(CREDS, encoding='utf-8') as f:
    creds = dict(line.strip().split(': ', 1) for line in f if ': ' in line)
st, body, _ = admin.req('POST', '/api/login', {'login': creds['login'], 'password': creds['password']})
check('admin login', st == 200, body)

st, before, _ = admin.req('GET', '/api/state')
orig_users = {u['id'] for u in before['users']}
orig_tasks = {t['id'] for t in before['tasks']}
print('state before: users=%d tasks=%d' % (len(before['users']), len(before['tasks'])))

# --- priority ---
st, body, _ = admin.req('POST', '/api/tasks', {'title': 'T-prio no field', 'column': 'backlog'})
check('create without priority', st == 201, body)
t_prio = body['task']['id']
check('default priority = medium', body['task'].get('priority') == 'medium', body['task'].get('priority'))

st, body, _ = admin.req('PATCH', '/api/tasks/' + t_prio, {'priority': 'high'})
check('set priority high', st == 200 and body['task'].get('priority') == 'high', body)
st, body, _ = admin.req('PATCH', '/api/tasks/' + t_prio, {'priority': 'banana'})
check('invalid priority ignored', st == 200 and body['task'].get('priority') == 'high', body.get('priority'))

# --- users for visibility/attachment perms ---
st, body, _ = admin.req('POST', '/api/users', {'login': 'testworker', 'password': 'testpass'})
check('create testworker', st == 201, body)
w_id = body['user']['id']

st, body, _ = admin.req('POST', '/api/tasks', {'title': 'T-visible to worker', 'column': 'work', 'assignees': [w_id]})
check('create visible task', st == 201, body)
t_vis = body['task']['id']
st, body, _ = admin.req('POST', '/api/tasks', {'title': 'T-hidden from worker', 'column': 'backlog'})
check('create hidden task', st == 201, body)
t_hid = body['task']['id']

worker = Client()
st, _, _ = worker.req('POST', '/api/login', {'login': 'testworker', 'password': 'testpass'})
check('worker login', st == 200)
st, body, _ = worker.req('GET', '/api/state')
w_ids = [t['id'] for t in body['tasks']]
check('worker sees visible task', t_vis in w_ids, w_ids)
check('worker does not see hidden tasks', t_hid not in w_ids and t_prio not in w_ids, w_ids)

# worker cannot change priority even on own visible task
st, body, _ = worker.req('PATCH', '/api/tasks/' + t_vis, {'priority': 'high'})
st2, body2, _ = worker.req('GET', '/api/state')
wt = next((t for t in body2['tasks'] if t['id'] == t_vis), {})
check('worker priority change ignored', wt.get('priority') == 'medium', wt.get('priority'))

# --- attachments ---
png = make_png(320, 180, (37, 99, 235), (147, 197, 253))
png_b64 = base64.b64encode(png).decode()

st, body, _ = worker.req('POST', '/api/tasks/' + t_vis + '/attachments',
                         {'name': 'скриншот.png', 'mime': 'image/png', 'data': png_b64})
check('worker uploads attachment', st == 201, body)
att_file = body.get('attachment', {}).get('file', '')

st, raw, b = worker.req('GET', '/uploads/' + att_file)
check('serve attachment bytes', st == 200 and b == png, (st, len(b)))

st, _, _ = Client().req('GET', '/uploads/' + att_file)
check('unauthenticated /uploads = 401', st == 401, st)

st, body, _ = worker.req('POST', '/api/tasks/' + t_hid + '/attachments',
                         {'name': 'x.png', 'mime': 'image/png', 'data': png_b64})
check('upload to invisible task = 403', st == 403, st)

st, body, _ = worker.req('POST', '/api/tasks/' + t_vis + '/attachments',
                         {'name': 'x.png', 'mime': 'image/png', 'data': base64.b64encode(b'hello').decode()})
check('fake png content rejected', st == 400, (st, body))

st, body, _ = worker.req('POST', '/api/tasks/' + t_vis + '/attachments',
                         {'name': 'x.txt', 'mime': 'text/plain', 'data': 'aGk='})
check('non-image mime rejected', st == 400, (st, body))

# admin attachment on visible task; worker (not author) cannot delete it
st, body, _ = admin.req('POST', '/api/tasks/' + t_vis + '/attachments',
                        {'name': 'admin.png', 'mime': 'image/png', 'data': png_b64})
check('admin uploads attachment', st == 201, body)
att_admin = body.get('attachment', {}).get('file', '')

st, body, _ = worker.req('DELETE', '/api/tasks/' + t_vis + '/attachments/' + att_admin)
check('worker cannot delete others attachment', st == 403, st)

st, body, _ = worker.req('DELETE', '/api/tasks/' + t_vis + '/attachments/' + att_file)
check('worker deletes own attachment', st == 200, (st, body))
check('attachment file removed from disk',
      not os.path.exists(os.path.join(r'D:\Kanban\data\uploads', att_file)))

st, body, _ = admin.req('DELETE', '/api/tasks/' + t_vis + '/attachments/' + att_admin)
check('admin deletes attachment', st == 200, (st, body))

st, _, b = worker.req('GET', '/uploads/' + att_admin)
check('deleted attachment 404', st == 404, st)

# state includes attachments array
st, body, _ = admin.req('GET', '/api/state')
tvt = next(t for t in body['tasks'] if t['id'] == t_vis)
check('state has attachments array', isinstance(tvt.get('attachments'), list), tvt.get('attachments'))

# --- cleanup test data ---
for tid in (t_prio, t_vis, t_hid):
    st, _, _ = admin.req('DELETE', '/api/tasks/' + tid + '/purge')
    if st != 200:
        check('cleanup task ' + tid, False, st)
st, _, _ = admin.req('DELETE', '/api/users/' + w_id)
check('cleanup testworker', st == 200, st)

# --- trash flow ---
st, body, _ = admin.req('POST', '/api/tasks', {'title': 'T-trash-test', 'column': 'backlog'})
check('create trash task', st == 201, body)
t_tr = body['task']['id']

st, _, _ = worker.req('DELETE', '/api/tasks/' + t_tr)
check('worker DELETE = 403 (after worker deleted, expect 401)', st in (401, 403), st)

st, _, _ = admin.req('DELETE', '/api/tasks/' + t_tr)
check('admin soft-deletes to trash', st == 200, st)
st, body, _ = admin.req('GET', '/api/state')
check('trashed task hidden from board', t_tr not in [t['id'] for t in body['tasks']])
st, body, _ = admin.req('GET', '/api/trash')
check('trashed task in trash list', t_tr in [t['id'] for t in body['tasks']], body)
st, body, _ = admin.req('GET', '/api/state')
w2c = Client()
st0, _, _ = w2c.req('POST', '/api/login', {'login': 'testworker2', 'password': 'tw2pass'}) if False else (0, None, None)

st, _, _ = admin.req('POST', '/api/tasks/' + t_tr + '/restore')
check('restore from trash', st == 200, st)
st, body, _ = admin.req('GET', '/api/state')
check('restored task back on board', t_tr in [t['id'] for t in body['tasks']])

# worker cannot touch trash endpoints
st, body, _ = admin.req('POST', '/api/users', {'login': 'testworker2', 'password': 'tw2pass'})
check('create testworker2', st == 201, body)
w2_id = body['user']['id']
worker2 = Client()
st, _, _ = worker2.req('POST', '/api/login', {'login': 'testworker2', 'password': 'tw2pass'})
check('worker2 login', st == 200)
st, _, _ = worker2.req('GET', '/api/trash')
check('worker GET trash = 403', st == 403, st)
st, _, _ = worker2.req('DELETE', '/api/tasks/' + t_tr + '/purge')
check('worker purge = 403', st == 403, st)
st, _, _ = worker2.req('POST', '/api/tasks/' + t_tr + '/restore')
check('worker restore = 403', st == 403, st)

# --- report flow ---
import datetime as _dt
today = _dt.date.today()
d_done = (today - _dt.timedelta(days=2)).isoformat()
d_not = (today + _dt.timedelta(days=30)).isoformat()

st, body, _ = admin.req('POST', '/api/tasks', {'title': 'T-report-done', 'column': 'work'})
check('create report task', st == 201, body)
t_rep = body['task']['id']
st, body, _ = admin.req('PATCH', '/api/tasks/' + t_rep, {'column': 'done'})
check('move to done sets doneAt', bool(body['task'].get('doneAt')), body['task'].get('doneAt'))
done_at = body['task'].get('doneAt', '')

st, body, _ = admin.req('GET', '/api/report?from=' + d_done + '&to=' + d_not)
check('report includes just-done task', t_rep in [t['id'] for t in body['tasks']], body)
st, body, _ = admin.req('GET', '/api/report?from=' + d_not + '&to=' + d_not)
check('report excludes outside period', t_rep not in [t['id'] for t in body['tasks']], body)
st, _, _ = admin.req('GET', '/api/report?from=bad&to=x')
check('report bad dates = 400', st == 400, st)

# move back out of done clears doneAt
st, body, _ = admin.req('PATCH', '/api/tasks/' + t_rep, {'column': 'work'})
check('leaving done clears doneAt', body['task'].get('doneAt') is None, body['task'].get('doneAt'))

st, _, _ = worker2.req('GET', '/api/report?from=' + d_done + '&to=' + d_not)
check('worker GET report = 403', st == 403, st)

# purge from trash
st, _, _ = admin.req('DELETE', '/api/tasks/' + t_rep + '/purge')
check('purge task', st == 200, st)
st, _, _ = admin.req('DELETE', '/api/tasks/' + t_tr + '/purge')
check('purge trash task', st == 200, st)
st, _, _ = admin.req('DELETE', '/api/users/' + w2_id)
check('cleanup testworker2', st == 200, st)

st, after, _ = admin.req('GET', '/api/state')
now_users = {u['id'] for u in after['users']}
now_tasks = {t['id'] for t in after['tasks']}
check('state restored to original', now_users == orig_users and now_tasks == orig_tasks,
      (len(now_users), len(now_tasks)))

# --- demo tasks for the screenshot (left for the user) ---
if not any(t['title'].startswith('Пример:') for t in after['tasks']):
    admin_id = after['me']['id']
    demos = [
        {'title': 'Пример: сверить остатки по складу после инвентаризации',
         'desc': 'Сравнить данные ТСД с 1С, расхождения > 0.5% разобрать по партиям.',
         'column': 'backlog', 'priority': 'high', 'assignees': [admin_id]},
        {'title': 'Пример: обновить прайс-лист у поставщика',
         'desc': 'Пришёл новый прайс от «ТехноСервис» — цены актуализировать до среды.',
         'column': 'work', 'priority': 'medium', 'assignees': [admin_id]},
        {'title': 'Пример: закрыть заявку №4471',
         'desc': 'Клиенту отправлен ответ, ждём подтверждения.',
         'column': 'done', 'priority': 'low', 'assignees': [admin_id]},
    ]
    created = []
    for d in demos:
        st, body, _ = admin.req('POST', '/api/tasks', d)
        check('demo create: ' + d['title'][:30], st == 201, body)
        if st == 201:
            created.append(body['task']['id'])
    # attach a demo screenshot to the first task
    if created:
        st, body, _ = admin.req('POST', '/api/tasks/' + created[0] + '/attachments',
                                {'name': 'пример-скриншот.png', 'mime': 'image/png',
                                 'data': base64.b64encode(png).decode()})
        check('demo attachment', st == 201, body)
    print('demo tasks: %d' % len(created))

print()
if failed:
    print('RESULT: %d FAILED: %s' % (len(failed), failed))
    sys.exit(1)
print('RESULT: ALL PASSED')
