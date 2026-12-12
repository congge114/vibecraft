# Run in Windows PowerShell. Use a separate profile and only a loopback listener.
$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'VibeCraft'
$profileDir = Join-Path $base 'CodexProfile'
$portFile = Join-Path $profileDir 'DevToolsActivePort'
$app = $env:VIBECRAFT_CODEX_APP
if (!$app) {
    $package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
    if (!$package) { throw 'Set VIBECRAFT_CODEX_APP to the full path of the desktop executable.' }
    $app = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
}
if (!(Test-Path -LiteralPath $app -PathType Leaf)) { throw "Missing desktop executable: $app" }
$node = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (!$node) {
    $runtime = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending | Select-Object -First 1
    if ($runtime) { $node = Join-Path $runtime.InstallLocation 'dependencies\node\bin\node.exe' }
}
if (!$node -or (& $node -p 'parseInt(process.versions.node)' ) -lt 22) { throw 'Install Node.js 22 or newer.' }
$watcher = Join-Path $PSScriptRoot 'codex-daily.mjs'
$existing = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -eq $app -and $_.CommandLine -like "*$profileDir*" -and $_.CommandLine -notmatch '--type='
} | Select-Object -First 1
if ($existing) {
    $desktop = Get-Process -Id $existing.ProcessId
    $active = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.CommandLine -like "*$watcher*"
    }
    if ($active) { Write-Output 'VibeCraft is already running.'; exit 0 }
} else {
    $desktop = Start-Process -FilePath $app -ArgumentList @("--user-data-dir=`"$profileDir`"", '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0') -PassThru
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
