# Run in Windows PowerShell. Use a separate profile and only a loopback listener.
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'VibeCraft'
if (Test-Path -LiteralPath $base) {
    Set-Location -LiteralPath $base
    [Environment]::CurrentDirectory = $base
}
$profileDir = Join-Path $base 'CodexProfile'
$portFile = Join-Path $profileDir 'DevToolsActivePort'
. (Join-Path $PSScriptRoot 'codex-paths.ps1')
$watcher = Join-Path $PSScriptRoot 'codex-daily.mjs'
$existing = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -eq $app -and $_.CommandLine -like "*$profileDir*" -and $_.CommandLine -notmatch '--type='
} | Select-Object -First 1
# A second launch with the same profile restores the tray window via Codex's single-instance handler.
$launched = Start-Process -FilePath $app -ArgumentList @("--user-data-dir=`"$profileDir`"", '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0') -PassThru -WindowStyle Normal
if ($existing) {
    $desktop = Get-Process -Id $existing.ProcessId
    $active = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.CommandLine -like "*$watcher*"
    }
    if ($active) { Write-Output 'Restored VibeCraft window.'; exit 0 }
} else {
    $desktop = $launched
}
$deadline = (Get-Date).AddSeconds(60)
do {
    if ($desktop.HasExited) { throw 'Desktop exited before startup. Close the VibeCraft profile and retry.' }
    Start-Sleep -Milliseconds 500
    $port = Get-Content -LiteralPath $portFile -TotalCount 1 -ErrorAction SilentlyContinue
    if ($port -match '^\d{1,5}$') {
        $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen -OwningProcess $desktop.Id -ErrorAction SilentlyContinue
        if ($listener) { break }
    }
} while ((Get-Date) -lt $deadline)
if (!$listener) { throw 'No local debugging listener owned by the desktop process.' }
$env:VIBECRAFT_CODEX_PID = $desktop.Id
$env:VIBECRAFT_CODEX_PORT = $port
& $node $watcher
exit $LASTEXITCODE
