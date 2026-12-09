# Kanban board (D:\Kanban)

Local task board: Node.js, no DB (data/data.json), port 8099.
Run: start.bat (or `node server.js`).

## Rule (user request, 04.12.2026)

When the user asks a question or gives a task in chat:

1. Immediately create a task with status **"В работе"** (column `work`).
2. When the work is done — move it to **"Готово"** (column `done`; doneAt is set
   automatically and shows up in the report).

## Logging helper: tools/kb.py

Cyrillic cannot be passed inline through PowerShell (it gets mangled), so the
title/desc go through a JSON file:

1. Write `D:\Kanban\tools\next.json`:
   `{"title": "...", "desc": "...", "column": "work"}`
2. `python D:\Kanban\tools\kb.py add`  -> prints `OK id=... seq=... col=...`
3. When finished: `python D:\Kanban\tools\kb.py done <id>`

Other commands: `work <id>` (back to in-progress), `list` (ids/seq/columns).
The helper logs in as admin using `data/admin-credentials.txt`.

## Notes

- Users cannot delete tasks (403); admin delete = trash (restore / purge).
- Report: button "Отчёт" in the header (admin only), period picker.
- Task numbers are sequential: №1, №2, ...
