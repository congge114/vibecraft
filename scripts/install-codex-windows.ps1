$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'codex-paths.ps1')
$root = Split-Path -Parent $PSScriptRoot
$base = Join-Path $env:LOCALAPPDATA 'VibeCraft'
$runtime = Join-Path $base 'runtime'
New-Item -ItemType Directory -Force -Path $runtime | Out-Null
if ($root -ne $runtime) {
    foreach ($item in @('lib','scripts','package.json','plugin.json')) {
        Copy-Item -LiteralPath (Join-Path $root $item) -Destination $runtime -Recurse -Force
    }
}
$projects = Join-Path $base 'projects.json'
if (!(Test-Path -LiteralPath $projects)) { Set-Content -LiteralPath $projects -Value '[]' -Encoding ascii }
$desktop = [Environment]::GetFolderPath('DesktopDirectory')
$link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktop 'Codex - VibeCraft.lnk'))
$link.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$link.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $runtime 'scripts\codex-windows.ps1') + '"'
$link.WorkingDirectory = $runtime
$link.WindowStyle = 7
$icon = Join-Path $base 'codex-vibecraft.ico'
$resources = Join-Path (Split-Path -Parent $app) 'resources'
& $node (Join-Path $PSScriptRoot 'codex-icon.mjs') $resources $icon
if ($LASTEXITCODE -ne 0) { $icon = $app }
$link.IconLocation = "$icon,0"
$link.Save()
Write-Output "Installed Codex - VibeCraft. Project list: $projects"
