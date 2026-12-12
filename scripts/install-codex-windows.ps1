$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$base = Join-Path $env:LOCALAPPDATA 'VibeCraft'
$runtime = Join-Path $base 'runtime'
New-Item -ItemType Directory -Force -Path $runtime | Out-Null
foreach ($item in @('lib','scripts','package.json','plugin.json')) {
    Copy-Item -LiteralPath (Join-Path $root $item) -Destination $runtime -Recurse -Force
}
$projects = Join-Path $base 'projects.json'
if (!(Test-Path -LiteralPath $projects)) { Set-Content -LiteralPath $projects -Value '[]' -Encoding ascii }
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktop 'Codex - VibeCraft.lnk'))
$link.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$link.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $runtime 'scripts\codex-windows.ps1') + '"'
$link.WorkingDirectory = $runtime
$link.WindowStyle = 7
$link.Save()
Write-Output "Installed Codex - VibeCraft. Project list: $projects"
