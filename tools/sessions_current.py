# -*- coding: utf-8 -*-
"""Filter current sessions (active today) from sessions_out.json -> compact list."""
import json
import os
from datetime import datetime, timezone, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, 'sessions_out.json')
OUT = os.path.join(HERE, 'sessions_current.json')

tz = timezone(timedelta(hours=3))
now = datetime.now(tz)
day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
# consider "current": updated today OR updated within last 48h but still not archived
cutoff_48h = now - timedelta(hours=48)

with open(SRC, encoding='utf-8') as f:
    rows = json.load(f)


def parse_ts(v):
    if not v:
        return None
    try:
        if isinstance(v, (int, float)):
            # epoch milliseconds (or seconds if tiny)
            ms = float(v)
            if ms > 1e11:
                ms = ms / 1000.0
            return datetime.fromtimestamp(ms, tz=tz)
        s = str(v).replace('Z', '+00:00')
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc).astimezone(tz)
        return dt.astimezone(tz)
    except Exception:
        return None


current = []
for r in rows:
    tu = parse_ts(r.get('time_updated'))
    tc = parse_ts(r.get('time_created'))
    if not tu:
        continue
    archived = r.get('time_archived')
    active_today = tu >= day_start
    recent_48h = tu >= cutoff_48h and not archived
    if active_today or recent_48h:
        current.append({
            'id': r.get('id'),
            'title': (r.get('title') or '').strip(),
            'dir': r.get('directory') or r.get('path') or '',
            'created': tc.isoformat() if tc else None,
            'updated': tu.isoformat() if tu else None,
            'archived': bool(archived),
            'idle': r.get('idle_outcome'),
        })

current.sort(key=lambda x: x['updated'] or '', reverse=True)

with open(OUT, 'w', encoding='utf-8') as f:
    json.dump(current, f, ensure_ascii=False, indent=1)

print('now=' + now.isoformat())
print('current sessions: %d' % len(current))
for c in current:
    t = c['title'][:70] if c['title'] else '(no title)'
    d = os.path.basename(c['dir']) if c['dir'] else ''
    print('- [%s] %s | %s' % (c['updated'][11:16] if c['updated'] else '?', t, d))
