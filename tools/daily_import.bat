@echo off
rem Daily opencode sessions -> kanban import (idempotent, 48h window).
powershell -NoProfile -Command "try { Invoke-WebRequest http://127.0.0.1:8099/ -UseBasicParsing -TimeoutSec 5 | Out-Null } catch { Start-Process node -ArgumentList 'D:\Kanban\server.js' -WorkingDirectory D:\Kanban -WindowStyle Hidden; Start-Sleep 2 }"
python D:\Kanban\tools\sessions_scan.py
python D:\Kanban\tools\sessions_today.py --hours 48
python D:\Kanban\tools\sessions_import.py
