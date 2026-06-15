# install.ps1 — one-liner installer for the BlockZero pool miner on Windows.
#
# PowerShell (recommended):
#
#     $env:ADDRESS='bz1qYOURADDRESS'; irm https://pool.bloz.cc/install.ps1 | iex
#
# Or without ADDRESS (sponsor mode — rewards go to the pool operator):
#
#     irm https://pool.bloz.cc/install.ps1 | iex
#
# What it does (no admin required):
#   1. Downloads the pre-built bz-miner Windows zip
#   2. Extracts it to %LOCALAPPDATA%\bz-miner
#   3. Registers a Scheduled Task that starts the miner at logon
#   4. Starts the miner immediately
#
# Env vars (all optional, read at install time):
#   ADDRESS    your bz1q… payout address (defaults to pool operator)
#   WORKER     worker label (omit for no per-rig label)
#   MODE       prop (default) or solo — solo pays the whole block to your
#              address (1.5% fee) instead of sharing the round (1% fee)
#   THREADS    RandomX threads (defaults to CPU count - 2, min 1)
#   POOL       pool stratum endpoint (defaults to pool.bloz.cc:3334)

$ErrorActionPreference = 'Stop'

$SponsorAddress = 'bz1q276juzwk4qs99nmjq5tcxmqqv7e2p4xgmeqtm4'

$Address = if ($env:ADDRESS) { $env:ADDRESS.Trim() } else { $SponsorAddress }
$Worker  = if ($env:WORKER)  { $env:WORKER.Trim()  } else { '' }
$Pool    = if ($env:POOL)    { $env:POOL.Trim()    } else { 'pool.bloz.cc:3334' }
$Threads = if ($env:THREADS) { [int]$env:THREADS } else { [Math]::Max(1, [Environment]::ProcessorCount - 2) }
$Mode    = if ($env:MODE)    { $env:MODE.Trim().ToLower() } else { 'prop' }

$login = if ($Worker) { "$Address.$Worker" } else { $Address }
# Payout mode rides in xmrig's password field: solo -> "m=solo", prop -> "x".
$Pass = if ($Mode -eq 'solo') { 'm=solo' } else { 'x' }

$ZipUrl    = 'https://pool.bloz.cc/dl/bz-miner-windows-x86_64.zip'
$InstallDir = Join-Path $env:LOCALAPPDATA 'bz-miner'
$TaskName  = 'bz-miner'

function Step($msg) { Write-Host ''; Write-Host "==> $msg" -ForegroundColor Cyan }

if ($Address -eq $SponsorAddress) {
    Write-Host ''
    Write-Host '  No ADDRESS set — rewards go to the POOL OPERATOR (sponsor mode).' -ForegroundColor Yellow
    Write-Host '  To mine to your own wallet, re-run with:'
    Write-Host '      $env:ADDRESS=''bz1qYOURADDR''; irm https://pool.bloz.cc/install.ps1 | iex'
    Write-Host ''
    Start-Sleep -Seconds 2
}

# ─── 1) download + extract ───────────────────────────────────────────────────
Step "downloading bz-miner Windows binary"
$null = New-Item -ItemType Directory -Force -Path $InstallDir
$tmpZip = Join-Path $env:TEMP "bz-miner-$([guid]::NewGuid()).zip"
Invoke-WebRequest -UseBasicParsing -Uri $ZipUrl -OutFile $tmpZip
Expand-Archive -Path $tmpZip -DestinationPath $InstallDir -Force
Remove-Item $tmpZip -Force

$MinerExe = Join-Path $InstallDir 'xmrig.exe'
if (-not (Test-Path $MinerExe)) { throw "xmrig.exe not found in $InstallDir after extract" }

# ─── 2) stop any prior instance ──────────────────────────────────────────────
Step "stopping previous instance (if any)"
Get-CimInstance Win32_Process -Filter "Name = 'xmrig.exe'" 2>$null |
    Where-Object { $_.ExecutablePath -eq $MinerExe -or ($_.CommandLine -and $_.CommandLine.Contains($InstallDir)) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue

# ─── 3) Scheduled Task (auto-start at logon) ─────────────────────────────────
Step "registering Scheduled Task '$TaskName' (auto-start at logon)"

$logFile = Join-Path $InstallDir 'miner.log'

# Use one quoted arg for the login so it survives Scheduled Task arg parsing.
$argList = @(
    '-a', 'rx/blockzero',
    '-o', $Pool,
    '-u', $login,
    '--pass', $Pass,
    '--donate-level', '0',
    '--no-color',
    '--print-time', '60',
    '-t', "$Threads",
    '-l', "`"$logFile`""
)
if ($Worker) { $argList += @('--rig-id', $Worker) }
$argString = ($argList -join ' ')

$action  = New-ScheduledTaskAction -Execute $MinerExe -Argument $argString -WorkingDirectory $InstallDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
                                          -StartWhenAvailable -RestartCount 999 `
                                          -RestartInterval (New-TimeSpan -Minutes 1) `
                                          -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
                       -Settings $settings -Principal $principal `
                       -Description 'BlockZero pool miner' | Out-Null

# ─── 4) start now ────────────────────────────────────────────────────────────
Step "starting miner"
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 3

$running = Get-CimInstance Win32_Process -Filter "Name = 'xmrig.exe'" |
    Where-Object { $_.ExecutablePath -eq $MinerExe }

if ($running) {
    Write-Host "  xmrig.exe is running (PID $($running.ProcessId))"
} else {
    Write-Host "  miner did not start — see $logFile" -ForegroundColor Yellow
}

if (Test-Path $logFile) {
    Write-Host ''
    Write-Host 'Last log lines:'
    Get-Content -Tail 6 $logFile
}

Write-Host ''
Write-Host '  ┌────────────────────────────────────────────────────────────────┐'
Write-Host '  │  bz-miner installed and mining                                 │'
Write-Host '  │                                                                │'
Write-Host "  │  worker:    $login"
Write-Host "  │  mode:      $Mode"
Write-Host "  │  threads:   $Threads"
Write-Host "  │  pool:      $Pool"
Write-Host '  │  dashboard: https://pool.bloz.cc/                              │'
Write-Host '  │                                                                │'
Write-Host "  │  logs:      Get-Content -Wait `"$logFile`""
Write-Host "  │  stop:      Stop-ScheduledTask -TaskName $TaskName"
Write-Host "  │  start:     Start-ScheduledTask -TaskName $TaskName"
Write-Host '  └────────────────────────────────────────────────────────────────┘'
