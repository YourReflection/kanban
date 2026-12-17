# -*- coding: utf-8 -*-
"""Append kanban pointer section to the global AGENTS.md (idempotent)."""
import os

AGENTS = os.path.expandvars(r'%USERPROFILE%\.config\opencode\AGENTS.md')
MARKER = 'Канбан-доска пользователя (D:\\Kanban)'

SECTION = (
    '\n## Канбан-доска пользователя (D:\\Kanban)\n\n'
    'Локальный трекер задач в браузере: http://localhost:8099 (Node.js, данные в '
    'D:\\Kanban\\data, старт — D:\\Kanban\\start.bat; если сервер лежит — поднять). '
    'Репозиторий: https://github.com/YourReflection/kanban (публичный, data/ НЕ коммитить).\n\n'
    '**Правило (04.12.2026): каждый вопрос/задача пользователя из чата — задача в колонке '
    '«В работе» сразу, по завершении работы — «Готово».**\n\n'
    'Ритуал (кириллицу инлайном в PowerShell НЕ передавать — портится, только файлы):\n'
    '1. записать D:\\Kanban\\tools\\next.json вида '
    '{"title": "...", "desc": "...", "column": "work"} (write-инструментом);\n'
    '2. `python D:\\Kanban\\tools\\kb.py add` → на выходе `OK id=... seq=...`;\n'
    '3. конец работы: `python D:\\Kanban\\tools\\kb.py done <id>`.\n\n'
    'Доработки самого канбана: код в D:\\Kanban, в конце `git add -A && git commit && git push` '
    '(data/ в .gitignore — пароли и токены туда не попадают). Детали проекта, тесты, '
    'фильтры и автоимпорт сессий opencode (ежедневно 08:00) — в D:\\Kanban\\AGENTS.md '
    'и D:\\Kanban\\README.md.\n'
)

try:
    with open(AGENTS, 'r', encoding='utf-8-sig') as f:
        content = f.read()
except UnicodeDecodeError:
    print('ERR global AGENTS.md is not valid UTF-8, nothing written')
    raise SystemExit(1)

if MARKER in content:
    print('SKIP marker already present')
else:
    with open(AGENTS, 'a', encoding='utf-8') as f:
        f.write(SECTION)
    with open(AGENTS, 'r', encoding='utf-8-sig') as f:
        ok = MARKER in f.read()
    print('APPENDED marker_found=%s size=%d' % (ok, os.path.getsize(AGENTS)))
