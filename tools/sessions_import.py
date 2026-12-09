# -*- coding: utf-8 -*-
"""Import today's opencode sessions as kanban tasks (idempotent by title+id-in-desc)."""
import json
import os
import urllib.request
import http.cookiejar

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, 'sessions_today.json')
BASE = 'http://127.0.0.1:8099'
CREDS = os.path.join(os.path.dirname(HERE), 'data', 'admin-credentials.txt')

MARK = 'opencode session: '  # marker in desc for dedup


def read_creds():
    creds = {}
    with open(CREDS, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if ': ' in line:
                k, v = line.split(': ', 1)
                creds[k] = v
    return creds


cj = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def req(method, path, body=None):
    data = json.dumps(body).encode('utf-8') if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    if data:
        r.add_header('Content-Type', 'application/json')
    with op.open(r, timeout=15) as resp:
        raw = resp.read().decode('utf-8')
        return json.loads(raw) if raw else {}


creds = read_creds()
req('POST', '/api/login', {'login': creds.get('login', ''), 'password': creds.get('password', '')})
state = req('GET', '/api/state')

existing = state['tasks']
users = {u['login']: u['id'] for u in state['users']}
admin_id = state['me']['id']

with open(SRC, encoding='utf-8') as f:
    sessions = json.load(f)

created = 0
skipped = 0
for s in sessions:
    marker = MARK + s['id']
    dup = any(marker in (t.get('desc') or '') for t in existing)
    if dup:
        skipped += 1
        continue
    active = s.get('idle') is None
    column = 'work' if active else 'done'
    desc = '%s\nСессия: %s\nАктивна: %s - %s' % (
        marker,
        s['id'],
        (s['created'] or '')[11:16],
        (s['updated'] or '')[11:16],
    )
    body = {
        'title': s['title'],
        'desc': desc,
        'column': column,
        'assignees': [admin_id],
    }
    if column == 'done':
        # set doneAt via done flow: create in work then move to done so doneAt is set
        body['column'] = 'work'
    out = req('POST', '/api/tasks', body)
    tid = out['task']['id']
    if column == 'done':
        req('PATCH', '/api/tasks/' + tid, {'column': 'done'})
    created += 1
    print('created seq=%s col=%s title_len=%d' % (out['task'].get('seq'), column, len(s['title'])))

print('DONE created=%d skipped_dup=%d' % (created, skipped))
