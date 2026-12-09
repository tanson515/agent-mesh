# Sync agent-mesh injectUrl with the DSH desktop web port.
#
# DSH desktop starts its web server with "--port 0" (random), so the port
# changes on every DSH restart. This script finds the current DSH web port,
# writes it into agents.json, and restarts the gateway only when the URL
# actually changed. When nothing changed it writes nothing and exits 0, so it
# can run on a short schedule without flooding the log.
#
# Usage:
#   powershell -File sync-inject-url.ps1                 # logon: wait up to 10 min
#   powershell -File sync-inject-url.ps1 -MaxWaitSec 30  # periodic: quick check
param(
  [int]$MaxWaitSec = 600
)

$ErrorActionPreference = 'SilentlyContinue'
$agentsPath = 'D:\agent-mesh\agents.json'
$logPath    = 'D:\agent-mesh\data\sync-inject.log'
$curl       = "$env:SystemRoot\System32\curl.exe"
$deadline   = (Get-Date).AddSeconds($MaxWaitSec)

function Write-SyncLog([string]$msg) {
  $line = ("{0} {1}" -f (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss'), $msg)
  Add-Content -Path $logPath -Value $line -Encoding UTF8
}

function Find-DshWebPort {
  $procs = @(Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue)
  if ($procs.Count -eq 0) { return $null }
  $ids = @($procs | Select-Object -ExpandProperty Id)
  $ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object {
      $ids -contains $_.OwningProcess -and
      $_.LocalAddress -match '^(127\.0\.0\.1|0\.0\.0\.0|::1|::)$'
    } |
    Select-Object -ExpandProperty LocalPort -Unique)
  foreach ($p in $ports) {
    if (-not $p -or $p -eq 4317 -or $p -eq 8765) { continue }
    $body = & $curl -sS -m 3 "http://127.0.0.1:$p/" 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $body) { continue }
    $text = ($body -join "`n")
    if ($text -match 'dsh web|__DSH_BOOT__|dsh-app') { return $p }
  }
  return $null
}

# ---- 1. locate the DSH web port -------------------------------------------
$port = $null
while ((Get-Date) -lt $deadline) {
  $port = Find-DshWebPort
  if ($port) { break }
  Start-Sleep -Seconds 5
}
if (-not $port) {
  Write-SyncLog ("WARN: DSH web port not found within $MaxWaitSec s")
  exit 1
}

# ---- 2. compare with agents.json; nothing to do means total silence ------
$newUrl = "http://127.0.0.1:$port/dsh-mesh/inject"
$cfg    = Get-Content $agentsPath -Raw -Encoding UTF8 | ConvertFrom-Json
$oldUrl = [string]$cfg.agents.dsh.injectUrl
if ($oldUrl -eq $newUrl) { exit 0 }

Write-SyncLog ("port changed: '$oldUrl' -> '$newUrl'")

# ---- 3. persist the new URL ---------------------------------------------
$cfg.agents.dsh.injectUrl = $newUrl
$json = $cfg | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($agentsPath, $json, (New-Object System.Text.UTF8Encoding($false)))

# ---- 4. make the new URL live -------------------------------------------
# gateway 从 2026-12-09 起每次向 dsh 投递前都会重读 agents.json，所以端口变化
# 只需改文件，不再杀进程重启 gateway；只有 gateway 完全没跑时才把它隐藏拉起。
if (-not (Get-NetTCPConnection -LocalPort 4317 -State Listen -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath "$env:SystemRoot\System32\wscript.exe" `
    -ArgumentList '"D:\agent-mesh\start-gateway.vbs"' -WindowStyle Hidden
  Write-SyncLog 'gateway was not running; started hidden via start-gateway.vbs'
  Start-Sleep -Seconds 3
} else {
  Write-SyncLog 'gateway running; injectUrl updated in-place (no restart)'
}

$code = & $curl -sS -m 5 -o NUL -w "%{http_code}" http://127.0.0.1:4317/health 2>$null
Write-SyncLog ("gateway health = $code")
