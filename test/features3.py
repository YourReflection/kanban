# -*- coding: utf-8 -*-
"""Тесты: метки, кастомные поля, API-токены, MCP-сервер."""
import json
import sys
import urllib.error
import urllib.request
import http.cookiejar

BASE = 'http://127.0.0.1:8100'
CREDS = r'C:\Temp\opencode\ktest\data\admin-credentials.txt'
failed = []


def check(name, cond, detail=''):
    print(('[OK ] ' if cond else '[FAIL] ') + name + ('' if cond else ' -- ' + str(detail)))
    if not cond:
        failed.append(name)


class Client:
    def __init__(self):
        self.cj = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.cj))

    def req(self, method, path, body=None, headers=None):
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(BASE + path, data=data, method=method)
        if data is not None:
            r.add_header('Content-Type', 'application/json')
        for k, v in (headers or {}).items():
            r.add_header(k, v)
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

# --- метки ---
st, body = admin.req('GET', '/api/labels')
check('GET labels', st == 200 and isinstance(body.get('labels'), list), body)

st, body = admin.req('POST', '/api/labels', {'name': 'T3-баг', 'color': '#ff5c7a'})
check('create label', st == 201, body)
lid = body.get('label', {}).get('id', '')
check('label has color', body.get('label', {}).get('color') == '#ff5c7a', body)

st, body = admin.req('POST', '/api/labels', {'name': 'T3-баг'})
check('duplicate label rejected', st == 409, st)

st, body = admin.req('POST', '/api/labels', {'name': 'T3-фича'})
check('create label 2 (default color)', st == 201, body)
lid2 = body.get('label', {}).get('id', '')

st, body = admin.req('PATCH', '/api/labels/' + lid, {'name': 'T3-баг2', 'color': '#6e8bff'})
check('patch label', st == 200 and body.get('label', {}).get('name') == 'T3-баг2', body)

# --- кастомные поля ---
st, body = admin.req('POST', '/api/fields', {'name': 'T3-сложность', 'type': 'number'})
check('create field number', st == 201, body)
fid = body.get('field', {}).get('id', '')

st, body = admin.req('POST', '/api/fields', {'name': 'T3-дедлайн', 'type': 'date'})
check('create field date', st == 201, body)
fid2 = body.get('field', {}).get('id', '')

st, body = admin.req('POST', '/api/fields', {'name': 'T3-тип по умолчанию'})
check('create field default type', st == 201 and body.get('field', {}).get('type') == 'text', body)

st, body = admin.req('POST', '/api/fields', {'name': 'T3-дедлайн'})
check('duplicate field rejected', st == 409, st)

# --- задача с метками и полями ---
st, body = admin.req('POST', '/api/tasks', {
    'title': 'T3-задача', 'column': 'backlog',
    'labels': [lid, lid2, 'несуществующая'],
    'customValues': {'T3-сложность': '5', 'T3-дедлайн': '2026-12-31', 'мусор': 'x'},
})
check('create task with labels+fields', st == 201, body)
t3 = body['task']['id']
check('labels filtered to valid', body['task'].get('labels') == [lid, lid2], body['task'].get('labels'))
cv = body['task'].get('customValues', {})
# значения хранятся по id поля (имя можно переименовать) — проверяем по id
check('number coerced', cv.get(fid) == 5, cv)
check('date kept', cv.get(fid2) == '2026-12-31', cv)
check('unknown field dropped', 'мусор' not in cv and len(cv) == 2, cv)

st, body = admin.req('PATCH', '/api/tasks/' + t3, {'customValues': {'T3-сложность': '7', 'T3-дедлайн': 'нечто'}})
check('patch customValues', st == 200, body)
cv = body['task'].get('customValues', {})
# PATCH тоже принимает имена полей (как MCP) и приводит их к id
check('number repatched', cv.get(fid) == 7, cv)
check('bad date dropped', fid2 not in cv, cv)

st, body = admin.req('GET', '/api/state')
check('state has labels', 'labels' in body and len(body['labels']) >= 2, list(body.keys()))
check('state has fields', 'fields' in body and len(body['fields']) >= 2, list(body.keys()))

# --- API-токены ---
st, body = admin.req('POST', '/api/tokens', {'name': 'T3-токен'})
check('create token', st == 201, body)
secret = body.get('secret', '')
tid = body.get('token', {}).get('id', '')
check('secret format', secret.startswith('kb_') and len(secret) > 30, secret[:15])
check('no secret in list', 'hash' not in body.get('token', {}), body.get('token'))

st, body = admin.req('GET', '/api/tokens')
check('list tokens', st == 200 and any(t['id'] == tid for t in body.get('tokens', [])), body)
check('list hides secret', all('secret' not in t and 'hash' not in t for t in body.get('tokens', [])), body.get('tokens'))

# токен работает как авторизация
tokClient = Client()
st, body = tokClient.req('GET', '/api/state', headers={'Authorization': 'Bearer ' + secret})
check('token auth works', st == 200 and body.get('me', {}).get('login') == creds['login'], (st, body.get('me')))

st, body = tokClient.req('POST', '/api/labels', {'name': 'T3-через-токен'}, headers={'Authorization': 'Bearer ' + secret})
check('token can create label (admin rights)', st == 201, (st, body))
lid3 = body.get('label', {}).get('id', '')

st, body = tokClient.req('GET', '/api/state', headers={'Authorization': 'Bearer kb_invalidtoken000'})
check('bad token rejected', st == 401, st)

# --- MCP: handshake ---
mcp = Client()
st, body = mcp.req('POST', '/mcp', {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
                                    'params': {'protocolVersion': '2025-06-18', 'capabilities': {}}})
check('mcp without token = 401', st == 401, st)

H = {'Authorization': 'Bearer ' + secret}
st, body = mcp.req('POST', '/mcp', {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
                                    'params': {'protocolVersion': '2025-06-18', 'capabilities': {}}}, headers=H)
check('mcp initialize', st == 200 and body.get('result', {}).get('serverInfo', {}).get('name') == 'kanban-mcp', body)

st, body = mcp.req('POST', '/mcp', {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'}, headers=H)
tools = body.get('result', {}).get('tools', [])
check('mcp tools/list', st == 200 and len(tools) >= 7, [t['name'] for t in tools])
check('tools have schemas', all('inputSchema' in t for t in tools))

# --- MCP: tools/call ---
def mcp_call(name, args=None, cid=10):
    return mcp.req('POST', '/mcp', {'jsonrpc': '2.0', 'id': cid, 'method': 'tools/call',
                                    'params': {'name': name, 'arguments': args or {}}}, headers=H)

st, body = mcp_call('board_summary')
res = body.get('result', {})
text = (res.get('content') or [{}])[0].get('text', '')
check('mcp board_summary', st == 200 and res.get('isError') is False and 'Всего задач' in text, text[:80])

st, body = mcp_call('list_labels')
text = (body.get('result', {}).get('content') or [{}])[0].get('text', '')
check('mcp list_labels', 'T3-баг2' in text, text[:80])

st, body = mcp_call('create_task', {'title': 'T3-MCP-задача', 'column': 'backlog', 'labels': ['T3-баг2']})
text = (body.get('result', {}).get('content') or [{}])[0].get('text', '')
check('mcp create_task', 'Создана задача' in text, text)
import re
m = re.search(r'№(\d+)', text)
mcp_seq = int(m.group(1)) if m else None
check('mcp returns seq', mcp_seq is not None, text)

st, body = mcp_call('get_task', {'ref': str(mcp_seq)})
text = (body.get('result', {}).get('content') or [{}])[0].get('text', '')
check('mcp get_task by seq', 'T3-MCP-задача' in text, text[:120])
check('mcp get_task shows label', 'T3-баг2' in text, text[:200])

st, body = mcp_call('list_tasks', {'query': 'T3-MCP'})
text = (body.get('result', {}).get('content') or [{}])[0].get('text', '')
check('mcp list_tasks query', 'T3-MCP-задача' in text, text[:120])

st, body = mcp_call('update_task', {'ref': str(mcp_seq), 'priority': 'high', 'comment': 'от MCP'})
res = body.get('result', {})
text = (res.get('content') or [{}])[0].get('text', '')
check('mcp update_task', res.get('isError') is False and 'Обновлена' in text, text)

st, body = mcp_call('get_task', {'ref': str(mcp_seq)})
text = (body.get('result', {}).get('content') or [{}])[0].get('text', '')
check('mcp update applied', 'приоритет: high' in text and 'от MCP' in text, text[:200])

st, body = mcp_call('add_comment', {'ref': str(mcp_seq), 'text': 'второй коммент'})
res = body.get('result', {})
check('mcp add_comment', res.get('isError') is False, res)

st, body = mcp_call('get_task', {'ref': '999999'})
res = body.get('result', {})
check('mcp missing task isError', res.get('isError') is True, res)

st, body = mcp_call('no_such_tool')
check('mcp unknown tool isError', body.get('result', {}).get('isError') is True, body)

st, body = mcp.req('POST', '/mcp', {'jsonrpc': '2.0', 'id': 3, 'method': 'nope'}, headers=H)
err = body.get('error') if isinstance(body, dict) else None
check('mcp unknown method -32601', isinstance(err, dict) and err.get('code') == -32601, body)

# уведомление без id -> 202
st, body = mcp.req('POST', '/mcp', {'jsonrpc': '2.0', 'method': 'notifications/initialized'}, headers=H)
check('mcp notification = 202', st == 202, st)

# --- чистка ---
st, body = admin.req('GET', '/api/state')
for t in body['tasks']:
    if t['title'].startswith('T3-'):
        admin.req('DELETE', '/api/tasks/' + t['id'] + '/purge')
for lid_x in (lid, lid2, lid3):
    if lid_x:
        admin.req('DELETE', '/api/labels/' + lid_x)
for fid_x in (fid, fid2):
    if fid_x:
        admin.req('DELETE', '/api/fields/' + fid_x)
# удалить остальные T3-поля
st, body = admin.req('GET', '/api/fields')
for f in body.get('fields', []):
    if f['name'].startswith('T3-'):
        admin.req('DELETE', '/api/fields/' + f['id'])
st, body = admin.req('GET', '/api/tokens')
for tk in body.get('tokens', []):
    if tk['name'].startswith('T3-'):
        admin.req('DELETE', '/api/tokens/' + tk['id'])
# удалить метку, созданную через токен (T3-через-токен)
st, body = admin.req('GET', '/api/labels')
for l in body.get('labels', []):
    if l['name'].startswith('T3-'):
        admin.req('DELETE', '/api/labels/' + l['id'])

st, body = admin.req('GET', '/api/state')
left_tasks = [t['title'] for t in body['tasks'] if t['title'].startswith('T3-')]
check('no T3 tasks left', not left_tasks, left_tasks)
st, body = admin.req('GET', '/api/labels')
left_labels = [l['name'] for l in body.get('labels', []) if l['name'].startswith('T3-')]
check('no T3 labels left', not left_labels, left_labels)

print()
if failed:
    print('RESULT: %d FAILED: %s' % (len(failed), failed))
    sys.exit(1)
print('RESULT: ALL PASSED')
