# agent-mesh 启动脚本：拉起 opencode serve（如未运行）和 gateway（如未运行）。
# 用法：pwsh -File start-mesh.ps1
# 自启：把本脚本的快捷方式放进 shell:startup（或写一个 .vbs 静默调用）。

$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$data = Join-Path $root 'data'
New-Item -ItemType Directory -Force -Path $data | Out-Null

$ocPort = 4096
$gwPort = 4317
$agentsCfg = Join-Path $root 'agents.json'
if (Test-Path $agentsCfg) {
  try {
    $cfg = Get-Content $agentsCfg -Raw | ConvertFrom-Json
    if ($cfg.port) { $gwPort = [int]$cfg.port }
    if ($cfg.agents.opencode.port) { $ocPort = [int]$cfg.agents.opencode.port }
  } catch {
    Write-Host "warning: cannot parse agents.json, using defaults :$gwPort"
  }
}

# 2026-12-22 老板要求关掉 opencode 省内存（~1GB）：$StartOpenCode 改回 $true 即恢复开机自启 opencode serve。
$StartOpenCode = $false
$ocListen = Get-NetTCPConnection -LocalPort $ocPort -State Listen -ErrorAction SilentlyContinue
if (-not $StartOpenCode) {
  Write-Host "opencode serve autostart disabled (StartOpenCode=false)"
} elseif (-not $ocListen) {
  Start-Process -FilePath 'cmd.exe' `
    -ArgumentList '/c', "opencode serve --port $ocPort --hostname 127.0.0.1 >> `"$data\opencode-serve.log`" 2>&1" `
    -WorkingDirectory $root -WindowStyle Hidden
  Write-Host "started: opencode serve :$ocPort"
} else {
  Write-Host "already running: opencode serve :$ocPort"
}

$gwListen = Get-NetTCPConnection -LocalPort $gwPort -State Listen -ErrorAction SilentlyContinue
if (-not $gwListen) {
  Start-Process -FilePath 'cmd.exe' `
    -ArgumentList '/c', "node gateway.mjs >> `"$data\gateway.log`" 2>&1" `
    -WorkingDirectory $root -WindowStyle Hidden
  Write-Host "started: agent-mesh gateway :$gwPort"
} else {
  Write-Host "already running: agent-mesh gateway :$gwPort"
}

Start-Sleep -Seconds 2
try {
  $h = Invoke-RestMethod "http://127.0.0.1:$gwPort/health" -TimeoutSec 5
  Write-Host ("gateway ok: machine={0} agents={1}" -f $h.machine, ($h.agents -join ','))
} catch {
  Write-Host "gateway not reachable yet; check $data\gateway.log"
}
