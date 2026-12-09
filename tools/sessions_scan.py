# -*- coding: utf-8 -*-
"""List current/recent opencode sessions from the journal db (read-only)."""
import json
import os
import sqlite3
import sys
from datetime import datetime, timezone, timedelta

DB = os.path.expandvars(r'%USERPROFILE%\.local\share\opencode\opencode.db')
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'sessions_out.json')

if not os.path.exists(DB):
    print('DB not found: ' + DB)
    sys.exit(1)

con = sqlite3.connect('file:' + DB.replace('\\', '/') + '?mode=ro', uri=True)
cur = con.cursor()

tables = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")]
print('tables: ' + ', '.join(tables))

# find session table
sess_table = None
for t in tables:
    if t.lower() in ('session', 'sessions', 'session_v2'):
        sess_table = t
        if t.lower() == 'session_v2':
            break
if not sess_table:
    print('no session table')
    sys.exit(1)

cols = [r[1] for r in cur.execute('PRAGMA table_info(%s)' % sess_table)]
print('session cols: ' + ', '.join(cols))

# today (local) start
tz = timezone(timedelta(hours=3))  # Moscow
now = datetime.now(tz)
day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
print('now=' + now.isoformat() + ' day_start=' + day_start.isoformat())

# try to find title/time columns
title_col = None
for c in cols:
    if c.lower() in ('title', 'name'):
        title_col = c
        break
time_col = None
for c in cols:
    if c.lower() in ('time', 'createdat', 'created_at', 'updatedat', 'updated_at', 'timestamp'):
        time_col = c
        break
print('title_col=%s time_col=%s' % (title_col, time_col))

rows = cur.execute('SELECT * FROM %s' % sess_table).fetchall()
print('total sessions: %d' % len(rows))

# print raw rows with column names for inspection (limit 30)
out = []
for r in rows:
    d = dict(zip(cols, r))
    out.append(d)

with open(OUT, 'w', encoding='utf-8') as f:
    json.dump(out, f, ensure_ascii=False, indent=1, default=str)
print('dumped %d rows to %s' % (len(out), OUT))
con.close()
