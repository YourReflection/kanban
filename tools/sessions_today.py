# -*- coding: utf-8 -*-
"""Print sessions active in a window -> UTF-8 md + json (sessions_today.json).

Usage:
  sessions_today.py                    - since local midnight (default)
  sessions_today.py --from 2026-12-04  - since date
  sessions_today.py --hours 48         - last N hours
"""
import json
import os
import sys
from datetime import datetime, timezone, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, 'sessions_out.json')
OUT = os.path.join(HERE, 'sessions_today.md')

tz = timezone(timedelta(hours=3))
now = datetime.now(tz)
day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)

start = day_start
args = sys.argv[1:]
if '--from' in args:
    i = args.index('--from')
    start = datetime.strptime(args[i + 1], '%Y-%m-%d').replace(tzinfo=tz)
elif '--hours' in args:
    i = args.index('--hours')
    start = now - timedelta(hours=float(args[i + 1]))

with open(SRC, encoding='utf-8') as f:
    rows = json.load(f)


def parse_ts(v):
    if not v:
        return None
    try:
        if isinstance(v, (int, float)):
            ms = float(v)
            if ms > 1e11:
                ms /= 1000.0
            return datetime.fromtimestamp(ms, tz=tz)
        s = str(v).replace('Z', '+00:00')
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc).astimezone(tz)
        return dt.astimezone(tz)
    except Exception:
        return None


picked = []
for r in rows:
    tu = parse_ts(r.get('time_updated'))
    if not tu or tu < start:
        continue
    tc = parse_ts(r.get('time_created'))
    picked.append({
        'id': r.get('id'),
        'title': (r.get('title') or '').strip() or '(без названия)',
        'dir': r.get('directory') or r.get('path') or '',
        'created': tc,
        'updated': tu,
        'archived': bool(r.get('time_archived')),
        'idle': r.get('idle_outcome'),
        'model': r.get('model') or '',
    })

picked.sort(key=lambda x: x['created'] or x['updated'])

lines = ['Сессии с %s (срез %s), штук: %d' % (
    start.strftime('%d.%m.%Y %H:%M'), now.strftime('%d.%m.%Y %H:%M'), len(picked)), '']
for i, s in enumerate(picked, 1):
    d = os.path.basename(s['dir']) if s['dir'] else ''
    lines.append('%d. [%s-%s] %s' % (
        i,
        s['created'].strftime('%d.%m %H:%M') if s['created'] else '?',
        s['updated'].strftime('%d.%m %H:%M') if s['updated'] else '?',
        s['title'],
    ))
    lines.append('   dir=%s idle=%s id=%s' % (d, s['idle'], s['id']))
    lines.append('')

with open(OUT, 'w', encoding='utf-8') as f:
    f.write('\n'.join(lines))

with open(os.path.join(HERE, 'sessions_today.json'), 'w', encoding='utf-8') as f:
    json.dump([
        {
            'id': s['id'],
            'title': s['title'],
            'dir': os.path.basename(s['dir']) if s['dir'] else '',
            'created': s['created'].isoformat() if s['created'] else None,
            'updated': s['updated'].isoformat() if s['updated'] else None,
            'idle': s['idle'],
        } for s in picked
    ], f, ensure_ascii=False, indent=1)

print('window_start=%s picked=%d' % (start.strftime('%Y-%m-%d %H:%M'), len(picked)))
