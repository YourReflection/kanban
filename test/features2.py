# -*- coding: utf-8 -*-
"""Tests for comments, checklist, blockers (409), recurring spawn, presence, activity.

Self-cleaning: everything it creates is purged. Run against a running server.
"""
import json
import sys
import urllib.error
import urllib.request
import http.cookiejar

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

    def req(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(BASE + path, data=data, method=method)
        if data is not None:
            r.add_header('Content-Type', 'application/json')
        try:
            with self.opener.open(r, timeout=15) as resp:
                b = resp.read()
                try:
                    return resp.status, json.loads(b.decode() or '{}')
                except Exception:
                    return resp.status, {}
        except urllib.error.HTTPError as e:
            b = e.read()
            try:
                return e.code, json.loads(b.decode() or '{}')
            except Exception:
                return e.code, {}


admin = Client()
with open(CREDS, encoding='utf-8') as f:
    creds = dict(line.strip().split(': ', 1) for line in f if ': ' in line)
st, body = admin.req('POST', '/api/login', {'login': creds['login'], 'password': creds['password']})
check('admin login', st == 200, body)

# --- create two tasks to work with ---
st, body = admin.req('POST', '/api/tasks', {'title': 'T2-blocker', 'column': 'backlog'})
check('create blocker task', st == 201, body)
t_blocker = body['task']['id']

st, body = admin.req('POST', '/api/tasks', {'title': 'T2-blocked', 'column': 'backlog'})
check('create blocked task', st == 201, body)
t_blocked = body['task']['id']
check('new task has creation log entry',
      len(body['task'].get('log', [])) == 1 and 'создана' in body['task']['log'][0]['text'],
      body['task'].get('log'))

# --- comments ---
st, body = admin.req('POST', '/api/tasks/' + t_blocked + '/comments', {'text': 'привет'})
check('add comment', st == 201, body)
cid = body.get('comment', {}).get('id', '')
check('comment has author', body.get('comment', {}).get('author') == creds['login'], body.get('comment'))
check('comment in task', any(c['id'] == cid for c in body['task'].get('comments', [])))

st, body = admin.req('POST', '/api/tasks/' + t_blocked + '/comments', {'text': '   '})
check('empty comment rejected', st == 400, st)

st, body = admin.req('GET', '/api/state')
t = next(x for x in body['tasks'] if x['id'] == t_blocked)
check('comment logged in history', any('комментарий' in e['text'] for e in t.get('log', [])), t.get('log'))

st, body = admin.req('DELETE', '/api/tasks/' + t_blocked + '/comments/' + cid)
check('delete comment', st == 200, st)
check('comment gone', body.get('task', {}).get('comments') == [], body.get('task', {}).get('comments'))

# --- checklist ---
st, body = admin.req('PATCH', '/api/tasks/' + t_blocked, {
    'checklist': [{'id': 'k1', 'text': 'пункт один', 'done': False},
                  {'id': 'k2', 'text': 'пункт два', 'done': False}]})
check('set checklist', st == 200, body)
check('checklist saved', len(body['task'].get('checklist', [])) == 2, body['task'].get('checklist'))

st, body = admin.req('PATCH', '/api/tasks/' + t_blocked, {
    'checklist': [{'id': 'k1', 'text': 'пункт один', 'done': True},
                  {'id': 'k2', 'text': 'пункт два', 'done': False}]})
check('toggle checklist item', st == 200 and body['task']['checklist'][0]['done'] is True, body['task'].get('checklist'))
check('toggle logged', any('выполнено' in e['text'] for e in body['task'].get('log', [])), body['task'].get('log'))

# --- blockers: 409 on close, both writers ---
st, body = admin.req('PATCH', '/api/tasks/' + t_blocked, {'blockedBy': [t_blocker]})
check('set blocker', st == 200, body)
check('blocker stored', body['task'].get('blockedBy') == [t_blocker], body['task'].get('blockedBy'))

st, body = admin.req('PATCH', '/api/tasks/' + t_blocked, {'column': 'done'})
check('close blocked task = 409', st == 409, (st, body))
check('409 names the blocker', str(t_blocker and '№') in body.get('error', ''), body)

st, body = admin.req('PATCH', '/api/board', {'column': 'done', 'order': [t_blocked]})
check('drag blocked task to done = 409', st == 409, (st, body))

st, body = admin.req('PATCH', '/api/tasks/' + t_blocked, {'column': 'work'})
check('non-done move allowed while blocked', st == 200, (st, body))

# unrelated patch must NOT be refused by the blocker
st, body = admin.req('PATCH', '/api/tasks/' + t_blocked, {'desc': 'новое описание'})
check('desc patch not blocked', st == 200, (st, body))

# clear blocker, now close works
st, body = admin.req('PATCH', '/api/tasks/' + t_blocked, {'blockedBy': []})
check('clear blocker', st == 200 and body['task']['blockedBy'] == [], body)
st, body = admin.req('PATCH', '/api/tasks/' + t_blocked, {'column': 'done'})
check('close after unblock', st == 200 and body['task']['column'] == 'done', body)

# --- recurring spawn ---
st, body = admin.req('POST', '/api/tasks', {'title': 'T2-repeat', 'column': 'backlog', 'repeat': 'week'})
check('create repeating task', st == 201, body)
t_rep = body['task']['id']
check('repeat stored', body['task'].get('repeat') == 'week', body['task'].get('repeat'))

st, body = admin.req('GET', '/api/state')
n_before = len(body['tasks'])

st, body = admin.req('PATCH', '/api/tasks/' + t_rep, {'column': 'done'})
check('close repeating task', st == 200, body)
spawned = body.get('spawned')
check('spawned next occurrence', spawned is not None, body)
if spawned:
    check('spawned in backlog', spawned['column'] == 'backlog', spawned.get('column'))
    check('spawned keeps repeat', spawned.get('repeat') == 'week', spawned.get('repeat'))
    check('spawned has new seq', spawned.get('seq') != body['task'].get('seq'), spawned.get('seq'))
    check('spawned unchecked checklist', all(not c['done'] for c in spawned.get('checklist', [])), spawned.get('checklist'))

st, body = admin.req('GET', '/api/state')
check('task count grew by 1', len(body['tasks']) == n_before + 1, (n_before, len(body['tasks'])))

# closing again spawns another (each completion = next occurrence)
st, body = admin.req('PATCH', '/api/tasks/' + t_rep, {'column': 'work'})
st, body = admin.req('PATCH', '/api/tasks/' + t_rep, {'column': 'done'})
check('second spawn on re-close', st == 200 and body.get('spawned') is not None, body)

# --- presence ---
st, body = admin.req('POST', '/api/presence', {'openTask': t_rep})
check('presence heartbeat', st == 200 and body.get('peers'), body)
check('peer is me', any(p.get('openTaskId') == t_rep for p in body.get('peers', [])), body)

st, body = admin.req('GET', '/api/presence')
check('presence list', st == 200 and isinstance(body.get('peers'), list), body)

st, body = admin.req('POST', '/api/presence', {'openTask': 'nonexistent-id'})
check('presence ignores unknown task', st == 200 and body['peers'][0].get('openTaskId') is None, body)

# --- activity feed (admin only) ---
st, body = admin.req('GET', '/api/activity?limit=10')
check('activity feed', st == 200 and len(body.get('items', [])) > 0, body)
if body.get('items'):
    item = body['items'][0]
    check('activity item shape', 'ts' in item and 'action' in item, item)

# non-admin gets 403
st, body = admin.req('POST', '/api/users', {'login': 't2worker', 'password': 't2pass'})
check('create t2worker', st == 201, body)
w_id = body['user']['id']
worker = Client()
st, _ = worker.req('POST', '/api/login', {'login': 't2worker', 'password': 't2pass'})
check('t2worker login', st == 200)
st, body = worker.req('GET', '/api/activity')
check('worker activity = 403', st == 403, st)

# worker CAN comment on a task visible to them
st, body = admin.req('PATCH', '/api/tasks/' + t_blocked, {'assignees': [w_id]})
check('assign to worker', st == 200, st)
st, body = worker.req('POST', '/api/tasks/' + t_blocked + '/comments', {'text': 'от юзера'})
check('worker comments', st == 201, body)
w_cid = body.get('comment', {}).get('id', '')
# but cannot delete admin's comment — make one first
st, body = admin.req('POST', '/api/tasks/' + t_blocked + '/comments', {'text': 'от админа'})
a_cid = body.get('comment', {}).get('id', '')
st, body = worker.req('DELETE', '/api/tasks/' + t_blocked + '/comments/' + a_cid)
check('worker cannot delete admin comment', st == 403, st)
st, body = worker.req('DELETE', '/api/tasks/' + t_blocked + '/comments/' + w_cid)
check('worker deletes own comment', st == 200, st)

# --- cleanup ---
for tid in (t_blocker, t_blocked, t_rep):
    st, _ = admin.req('DELETE', '/api/tasks/' + tid + '/purge')
    if st != 200:
        check('purge ' + tid, False, st)
# purge spawned clones too
st, body = admin.req('GET', '/api/state')
for t in body['tasks']:
    if t['title'].startswith('T2-'):
        admin.req('DELETE', '/api/tasks/' + t['id'] + '/purge')
admin.req('DELETE', '/api/users/' + w_id)

st, body = admin.req('GET', '/api/state')
leftover = [t['title'] for t in body['tasks'] if t['title'].startswith('T2-')]
check('no T2- leftovers', not leftover, leftover)

st, body = admin.req('GET', '/api/state')
check('no t2worker left', not any(u['login'] == 't2worker' for u in body['users']), body['users'])

print()
if failed:
    print('RESULT: %d FAILED: %s' % (len(failed), failed))
    sys.exit(1)
print('RESULT: ALL PASSED')
