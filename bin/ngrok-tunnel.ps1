# Поднимает ngrok-туннель на доску (порт 8099) и сохраняет публичный URL.
# URL берётся из локального API ngrok (http://127.0.0.1:4040/api/tunnels),
# а не парсится из вывода — так надёжнее.
#
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File D:\Kanban\bin\ngrok-tunnel.ps1
# Результат: D:\Kanban\bin\ngrok-url.txt
$ErrorActionPreference = 'Stop'
$bin = 'D:\Kanban\bin'
$ngrok = Join-Path $bin 'ngrok.exe'
$urlFile = Join-Path $bin 'ngrok-url.txt'
$logFile = Join-Path $bin 'ngrok.log'

if (-not (Test-Path $ngrok)) {
    Write-Host "ngrok.exe not found in $bin"
    exit 1
}

# убить прошлый экземпляр
Get-CimInstance Win32_Process -Filter "Name='ngrok.exe'" -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
if (Test-Path $urlFile) { Remove-Item $urlFile -Force }

# authtoken: если есть в файле — подключаем (ngrok v3 требует его для стабильных туннелей)
$tokenFile = Join-Path $bin 'ngrok-authtoken.txt'
$extra = @()
if (Test-Path $tokenFile) {
    $tok = (Get-Content $tokenFile -Raw).Trim()
    if ($tok) { $extra = @('config', 'add-authtoken', $tok) }
    Write-Host "authtoken: loaded"
} else {
    Write-Host "authtoken: not found (пробуем без него)"
}

$p = Start-Process -FilePath $ngrok `
    -ArgumentList (@('http', '8099', '--log=stdout') + $extra) `
    -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $bin 'ngrok.out') `
    -RedirectStandardError (Join-Path $bin 'ngrok.err')
Write-Host "ngrok pid=$($p.Id)"

# ждём появления URL в локальном API (до 40 с)
$deadline = (Get-Date).AddSeconds(40)
$url = $null
while ((Get-Date) -lt $deadline -and -not $url) {
    Start-Sleep -Milliseconds 700
    try {
        $r = Invoke-WebRequest -Uri 'http://127.0.0.1:4040/api/tunnels' -UseBasicParsing -TimeoutSec 3
        $t = ($r.Content | ConvertFrom-Json).tunnels | Where-Object { $_.proto -eq 'https' } | Select-Object -First 1
        if ($t) { $url = $t.public_url }
    } catch {
        # API ngrok ещё не поднялся — просто ждём дальше
    }
}

if (-not $url) {
    Write-Host "URL not obtained in 40s. Check $bin\ngrok.err / ngrok.out"
    Get-Content (Join-Path $bin 'ngrok.err') -Tail 10 -ErrorAction SilentlyContinue
    Get-Content (Join-Path $bin 'ngrok.out') -Tail 10 -ErrorAction SilentlyContinue
    exit 2
}

Set-Content -Path $urlFile -Value $url -Encoding utf8
$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
Add-Content -Path $logFile -Value "[$stamp] started pid=$($p.Id) url=$url"
Write-Host "Tunnel up: $url (pid $($p.Id))"
