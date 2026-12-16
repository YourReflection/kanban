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
- UI theme: dark by default, toggle in the header (localStorage `kb-theme`).
  Styles live in `public/style.css` — palette variables in `:root` (light)
  and `html[data-theme='dark']` (dark); new colors should use variables,
  not hardcoded hex.
- Ctrl+K opens the command palette (search + commands), implemented in
  `public/app.js` (`openPalette`). Triage hints for new tasks — `wireTriage`.
- Dashboard (admin button): `openDashboardModal` in `public/app.js`, charts
  are hand-rolled inline SVG (`dashDonut`, `dashBarChart`, `dashHBars`) —
  no chart library. Chart colors come from `--dash-*` CSS variables so both
  themes stay readable; don't hardcode hex in new charts.
- List view is `renderList()` in `public/app.js`, gated by `viewMode`
  ('board' | 'list', persisted as `kb-view`); shared row badges go through
  `priorityBadgeHtml` / `assigneesHtml`. "Stuck" = `isStuck()` (work/review,
  no update for 7 days) — thresholds live in `STUCK_MS`.
- **server.js carries the newer features**: per-task `comments`, `log`
  (change history, capped by `LOG_LIMIT`), `checklist`, `blockedBy`,
  `repeat`. Closing a blocked task returns **409** from both writers
  (`apiPatchTask` and `apiMoveBoard`); closing a repeating task spawns the
  next occurrence in backlog (`spawnRecurring`). Presence is an in-memory
  `Map` keyed by session token (45 s TTL, client heartbeats every 15 s);
  the activity feed is a tail-read of `data/audit.log`. New UI goes through
  `toast()` — never `alert()`; theme has three modes (`THEME_CYCLE`),
  `auto` follows `prefers-color-scheme`.
- Tests: `test/features2.py` covers the above, `test/features3.py` — метки,
  кастомные поля, API-токены, MCP. All suites run against an isolated copy
  (different port + `data/`), never the live server — see README.
- **Метки/поля/токены (добор 16.12.2026):** `db.labels`, `db.customFields`,
  `db.tokens` (хеш sha256, секрет отдаётся один раз) — миграция старых
  data.json идёт в `loadDb()`. Значения полей хранятся **по id поля** (имя
  можно переименовать), но API и PATCH принимают и имя тоже — см.
  `sanitizeCustomValues`. MCP живёт на `POST /mcp` **вне** блока `/api/`
  (путь ровно `/mcp`, только Bearer, JSON-RPC 2.0, инструменты в
  `MCP_TOOLS`/`mcpDispatch`); ядро патча задачи вынесено в
  `patchTaskCore(task, body, user)` — его делят HTTP и MCP, не дублируй.
  UI настроек — `openBoardSettingsModal` (кнопка «Настройки», только
  админ). Удаляя тестовые данные, **не гоняй purge по подстроке из
  заголовка задачи канбана** — 16.12 так была убита собственная задача.
