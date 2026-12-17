# -*- coding: utf-8 -*-
"""Kanban CLI: log user questions as tasks. ASCII-only output (console is cp866).

Usage:
  kb.py add                 - read next.json (title/desc/column) and create task (default column: work)
  kb.py done <id>           - move task to done (fixes doneAt for report)
  kb.py work <id>           - move task back to in-progress
  kb.py list                - print ids/seq/columns (no titles: console mangling)
"""
import json
import os
import sys
import urllib.error
import urllib.request
import http.cookiejar

BASE = 'http://127.0.0.1:8099'
HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(os.path.dirname(HERE), 'data')
# учетка ИИ (opencode) предпочтительна; при ее отсутствии — админская
CREDS = os.path.join(DATA_DIR, 'opencode-credentials.txt')
FALLBACK_CREDS = os.path.join(DATA_DIR, 'admin-credentials.txt')
QUEUE = os.path.join(HERE, 'next.json')


def read_creds():
    path = CREDS if os.path.exists(CREDS) else FALLBACK_CREDS
    creds = {}
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if ': ' in line:
                k, v = line.split(': ', 1)
                creds[k] = v
    return creds


def make_opener():
    cj = http.cookiejar.CookieJar()
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def req(op, method, path, body=None):
    data = json.dumps(body).encode('utf-8') if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    if data:
        r.add_header('Content-Type', 'application/json')
    with op.open(r, timeout=10) as resp:
        raw = resp.read().decode('utf-8')
        return json.loads(raw) if raw else {}


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    op = make_opener()
    creds = read_creds()
    req(op, 'POST', '/api/login', {'login': creds.get('login', ''), 'password': creds.get('password', '')})

    if cmd == 'add':
        with open(QUEUE, encoding='utf-8') as f:
            t = json.load(f)
        body = {
            'title': t['title'],
            'desc': t.get('desc', ''),
            'column': t.get('column', 'work'),
        }
        if t.get('assignees'):
            body['assignees'] = t['assignees']
        out = req(op, 'POST', '/api/tasks', body)
        task = out.get('task', {})
        os.remove(QUEUE)
        print('OK id=%s seq=%s col=%s' % (task.get('id'), task.get('seq'), task.get('column')))
    elif cmd == 'done':
        tid = sys.argv[2]
        req(op, 'PATCH', '/api/tasks/' + tid, {'column': 'done'})
        print('OK done id=%s' % tid)
    elif cmd == 'work':
        tid = sys.argv[2]
        req(op, 'PATCH', '/api/tasks/' + tid, {'column': 'work'})
        print('OK work id=%s' % tid)
    elif cmd == 'list':
        st = req(op, 'GET', '/api/state')
        for t in st.get('tasks', []):
            print('%s seq=%s col=%s' % (t.get('id'), t.get('seq'), t.get('column')))
    else:
        print('usage: kb.py add|done <id>|work <id>|list')
        sys.exit(2)


if __name__ == '__main__':
    try:
        main()
    except urllib.error.HTTPError as e:
        print('HTTP %d' % e.code)
        sys.exit(1)
    except Exception as e:
        print('ERR %s: %s' % (type(e).__name__, str(e)[:120]))
        sys.exit(1)
