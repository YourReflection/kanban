# Starts the Cloudflare quick tunnel for the Kanban board and saves its URL.
# Quick tunnel = no Cloudflare account, URL is random and changes on restart.
#
# Usage (from an elevated or normal shell):
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\Kanban\bin\tunnel.ps1
#
# The tunnel URL is written to D:\Kanban\bin\tunnel-url.txt
# Logs go to D:\Kanban\bin\tunnel.log

$ErrorActionPreference = 'Stop'
$bin = 'D:\Kanban\bin'
$cf = Join-Path $bin 'cloudflared.exe'
$urlFile = Join-Path $bin 'tunnel-url.txt'
$logFile = Join-Path $bin 'tunnel.log'
$target = 'http://127.0.0.1:8099'

if (-not (Test-Path $cf)) {
    Write-Host "cloudflared.exe not found in $bin"
    exit 1
}

# stop an existing tunnel started by this script
Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*tunnel*' -or $_.CommandLine -like '*--url*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

if (Test-Path $urlFile) { Remove-Item $urlFile -Force }

# run in its own window-less process, capture combined output.
# --protocol http2: QUIC (UDP) gets eaten by the ISP DPI on this network —
# seen as "no recent network activity" every ~6 s; TCP443 survives.
$p = Start-Process -FilePath $cf -ArgumentList @('tunnel', '--url', $target, '--no-autoupdate', '--protocol', 'http2') `
    -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $bin 'tunnel.out') `
    -RedirectStandardError (Join-Path $bin 'tunnel.err')

$deadline = (Get-Date).AddSeconds(45)
$url = $null
while ((Get-Date) -lt $deadline -and -not $url) {
    Start-Sleep -Milliseconds 500
    foreach ($f in @((Join-Path $bin 'tunnel.out'), (Join-Path $bin 'tunnel.err'), $logFile)) {
        if (Test-Path $f) {
            $m = Select-String -Path $f -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -ErrorAction SilentlyContinue | Select-Object -Last 1
            if ($m) { $url = $m.Matches[0].Value; break }
        }
    }
}

if (-not $url) {
    Write-Host "Tunnel did not report a URL in 45s. Check $bin\tunnel.err"
    exit 2
}

Set-Content -Path $urlFile -Value $url -Encoding utf8
$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
Add-Content -Path $logFile -Value "[$stamp] started pid=$($p.Id) url=$url"
Write-Host "Tunnel up: $url (pid $($p.Id))"
