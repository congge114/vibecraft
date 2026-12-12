#!/bin/bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
base="$HOME/Library/Application Support/VibeCraft"
target="$HOME/Applications/Codex - VibeCraft.app"
app=${VIBECRAFT_CODEX_APP:-}
if [[ -z "$app" ]]; then
  for candidate in /Applications/Codex.app/Contents/MacOS/Codex /Applications/ChatGPT.app/Contents/MacOS/ChatGPT; do
    if [[ -x "$candidate" ]]; then app="$candidate"; break; fi
  done
fi
[[ -x "$app" ]] || { echo "Set VIBECRAFT_CODEX_APP to the desktop executable." >&2; exit 1; }
node_bin=$(command -v node)
"$node_bin" -e 'if(parseInt(process.versions.node)<22) process.exit(1)' || { echo "Node.js 22+ required." >&2; exit 1; }
resources="$(dirname "$app")/../Resources"
mkdir -p "$base/runtime" "$HOME/Applications"
if [[ -e "$target" && ! -f "$target/Contents/Resources/vibecraft-launcher" ]]; then
  echo "Another app already exists at $target. Move it before installing." >&2
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
bundle="$tmp/Codex - VibeCraft.app"
mkdir -p "$bundle/Contents/"{MacOS,Resources}
icon="$bundle/Contents/Resources/CodexVibeCraft.icns"
if "$node_bin" "$root/scripts/codex-icon.mjs" "$resources" "$tmp/logo.png"; then
  setdir="$tmp/CodexVibeCraft.iconset"
  mkdir "$setdir"
  for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$tmp/logo.png" --out "$setdir/icon_${size}x${size}.png" >/dev/null
    double=$((size * 2))
    sips -z "$double" "$double" "$tmp/logo.png" --out "$setdir/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "$setdir" -o "$icon"
else
  name=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconFile' "$resources/../Info.plist" 2>/dev/null || true)
  for source in "$resources/${name%.icns}.icns" "$resources/AppIcon.icns" "$resources"/*.icns; do
    if [[ -f "$source" ]]; then cp "$source" "$icon"; break; fi
  done
  [[ -f "$icon" ]] || { echo 'No desktop icon found.' >&2; exit 1; }
fi
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Codex - VibeCraft</string>
  <key>CFBundleIdentifier</key><string>com.vibecraft.codex-launcher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>VibeCraft</string>
  <key>CFBundleIconFile</key><string>CodexVibeCraft.icns</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
launcher="$bundle/Contents/MacOS/VibeCraft"
{
  echo '#!/bin/bash'
  printf 'export VIBECRAFT_CODEX_APP=%q\n' "$app"
  printf 'export PATH=%q:"$PATH"\n' "$(dirname "$node_bin"):/opt/homebrew/bin:/usr/local/bin"
  printf 'cd %q || exit 1\n' "$base/runtime"
  printf 'exec %q scripts/codex-daily.mjs > %q 2>&1\n' "$node_bin" "$base/launcher.log"
} > "$launcher"
chmod +x "$launcher"
touch "$bundle/Contents/Resources/vibecraft-launcher"
if [[ "$root" != "$base/runtime" ]]; then
  cp -R "$root/lib" "$root/scripts" "$root/package.json" "$root/plugin.json" "$base/runtime/"
fi
[[ -f "$base/projects.json" ]] || echo '[]' > "$base/projects.json"
ditto "$bundle" "$target"
touch "$target"
echo "Installed $target"
