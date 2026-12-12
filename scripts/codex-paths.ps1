$app = $env:VIBECRAFT_CODEX_APP
if (!$app) {
    $package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
    if (!$package) { throw 'Set VIBECRAFT_CODEX_APP to the full path of the desktop executable.' }
    $app = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
}
if (!(Test-Path -LiteralPath $app -PathType Leaf)) { throw "Missing desktop executable: $app" }
$node = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (!$node) {
    $nodeRuntime = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending | Select-Object -First 1
    if ($nodeRuntime) { $node = Join-Path $nodeRuntime.InstallLocation 'dependencies\node\bin\node.exe' }
}
if (!$node -or (& $node -p 'parseInt(process.versions.node)' ) -lt 22) { throw 'Install Node.js 22 or newer.' }
