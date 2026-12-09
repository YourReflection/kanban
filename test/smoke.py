import json
import urllib.request
import urllib.error
import http.cookiejar
import sys

BASE = 'http://127.0.0.1:8099'
failed = []


def check(name, cond, detail=''):
    status = 'OK ' if cond else 'FAIL'
    print(f'[{status}] {name}' + (f' -- {detail}' if detail and not cond else ''))
    if not cond:
        failed.append(name)


class Client:
    def __init__(self):
        self.cj = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.cj))

    def req(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(BASE + path, data=data, method=method)
        if data:
            r.add_header('Content-Type', 'application/json')
        try:
            with self.opener.open(r, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode() or '{}')
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read().decode() or '{}')
            except Exception:
                return e.code, {}


# --- static ---
with urllib.request.urlopen(BASE + '/', timeout=10) as r:
    html = r.read().decode()
check('index served', 'app.js' in html and r.status == 200)
with urllib.request.urlopen(BASE + '/vendor/Sortable.min.js', timeout=10) as r:
    check('sortable vendor', r.status == 200 and len(r.read()) > 10000)
with urllib.request.urlopen(BASE + '/vendor/pico.min.css', timeout=10) as r:
    check('pico vendor', r.status == 200 and len(r.read()) > 10000)

# --- admin login with bootstrap creds ---
admin = Client()
with open(r'D:\Kanban\data\admin-credentials.txt', encoding='utf-8') as f:
    creds = dict(line.strip().split(': ', 1) for line in f if ': ' in line)
st, body = admin.req('POST', '/api/login', {'login': creds['login'], 'password': creds['password']})
check('admin login', st == 200 and body.get('me', {}).get('role') == 'admin', str(body))

# wrong password
anon = Client()
st, _ = anon.req('POST', '/api/login', {'login': 'admin', 'password': 'wrong-pass'})
check('wrong password rejected', st == 401)

# unauthenticated state
st, _ = Client().req('GET', '/api/state')
check('state without auth = 401', st == 401)

# --- create users ---
st, body = admin.req('POST', '/api/users', {'login': 'worker1', 'password': 'pass1'})
check('create worker1', st == 201, str(body))
st, body = admin.req('POST', '/api/users', {'login': 'worker2', 'password': 'pass2'})
check('create worker2', st == 201, str(body))
st, _ = admin.req('POST', '/api/users', {'login': 'worker1', 'password': 'xxxx'})
check('duplicate login rejected', st == 409)

# --- tasks ---
st, body = admin.req('POST', '/api/tasks', {
    'title': 'Task for worker1', 'desc': 'do it', 'column': 'backlog', 'assignees': []})
check('create task A', st == 201, str(body))
task_a = body['task']['id']

st, body = admin.req('POST', '/api/tasks', {
    'title': 'Hidden task', 'desc': '', 'column': 'backlog', 'assignees': []})
check('create task B', st == 201)
task_b = body['task']['id']

st, body = admin.req('POST', '/api/tasks', {
    'title': 'Task for worker2', 'desc': '', 'column': 'work', 'assignees': []})
check('create task C', st == 201)
task_c = body['task']['id']

# assign A to worker1 (history), then unassign -> worker1 should STILL see it ("висели")
users = admin.req('GET', '/api/state')[1]['users']
w1 = next(u for u in users if u['login'] == 'worker1')
w2 = next(u for u in users if u['login'] == 'worker2')

st, _ = admin.req('PATCH', '/api/tasks/' + task_a, {'assignees': [w1['id']]})
check('assign A to worker1', st == 200)
st, _ = admin.req('PATCH', '/api/tasks/' + task_a, {'assignees': []})
check('unassign A from worker1', st == 200)

# assign C to worker2
st, _ = admin.req('PATCH', '/api/tasks/' + task_c, {'assignees': [w2['id']]})
check('assign C to worker2', st == 200)

# --- worker1 view ---
worker1 = Client()
st, _ = worker1.req('POST', '/api/login', {'login': 'worker1', 'password': 'pass1'})
check('worker1 login', st == 200)
st, body = worker1.req('GET', '/api/state')
ids_w1 = [t['id'] for t in body['tasks']]
check('worker1 sees A (was assigned)', task_a in ids_w1, str(ids_w1))
check('worker1 does NOT see B', task_b not in ids_w1, str(ids_w1))
check('worker1 does NOT see C', task_c not in ids_w1, str(ids_w1))
check('worker1 has no visibility field', all('visibility' not in t for t in body['tasks']))
check('worker1 sees only himself in users list roles hidden', all('salt' not in u for u in body['users']))

# worker1 cannot patch invisible task
st, _ = worker1.req('PATCH', '/api/tasks/' + task_b, {'desc': 'hack'})
check('worker1 cannot patch invisible B', st == 403)

# worker1 cannot create tasks
st, _ = worker1.req('POST', '/api/tasks', {'title': 'nope'})
check('worker1 cannot create task', st == 403)

# worker1 can edit own visible task desc
st, _ = worker1.req('PATCH', '/api/tasks/' + task_a, {'desc': 'updated by worker1'})
check('worker1 can patch own task', st == 200)

# --- visibility toggles ---
# hide A from worker1 explicitly
st, _ = admin.req('PATCH', '/api/tasks/' + task_a, {'visibility': {w1['id']: 'hide'}})
check('admin hides A from worker1', st == 200)
st, body = worker1.req('GET', '/api/state')
check('worker1 does NOT see A after hide', task_a not in [t['id'] for t in body['tasks']])

# show B to worker1 explicitly
st, _ = admin.req('PATCH', '/api/tasks/' + task_b, {'visibility': {w1['id']: 'show'}})
check('admin shows B to worker1', st == 200)
st, body = worker1.req('GET', '/api/state')
check('worker1 sees B after show', task_b in [t['id'] for t in body['tasks']])

# --- board move ---
st, _ = admin.req('PATCH', '/api/board', {'column': 'done', 'order': [task_a, task_b]})
check('admin moves A,B to done', st == 200)
st, body = admin.req('GET', '/api/state')
moved = {t['id']: t['column'] for t in body['tasks']}
check('A in done', moved.get(task_a) == 'done', str(moved))
check('B in done', moved.get(task_b) == 'done', str(moved))
check('C untouched in work', moved.get(task_c) == 'work', str(moved))

# worker1 moving invisible task via board -> 403
st, _ = worker1.req('PATCH', '/api/board', {'column': 'backlog', 'order': [task_c]})
check('worker1 cannot move foreign task', st == 403)

# --- password reset + delete user ---
st, _ = admin.req('POST', '/api/users/' + w2['id'] + '/password', {'password': 'newpass2'})
check('reset w2 password', st == 200)
w2b = Client()
st, _ = w2b.req('POST', '/api/login', {'login': 'worker2', 'password': 'newpass2'})
check('worker2 login with new password', st == 200)
st, _ = w2b.req('POST', '/api/login', {'login': 'worker2', 'password': 'pass2'})
check('old password rejected', st == 401)

st, _ = admin.req('DELETE', '/api/users/' + w1['id'])
check('admin deletes worker1', st == 200)
st, _ = worker1.req('GET', '/api/state')
check('deleted worker session dead', st == 401)

# cannot delete self
st, _ = admin.req('DELETE', '/api/users/' + next(u for u in users if u['login'] == 'admin')['id'])
check('cannot delete self', st == 400)

# --- persistence across "restart" is checked separately ---

print()
if failed:
    print(f'RESULT: {len(failed)} FAILED: {failed}')
    sys.exit(1)
print('RESULT: ALL PASSED')
