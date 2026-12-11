#!/usr/bin/env node
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const PLUGIN_NAME = 'vibecraft';
const TARGET_ROOT = process.env.VIBECRAFT_INSTALL_DIR || join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME);

const INCLUDE_PATHS = [
  'plugin.json',
  'package.json',
  'hooks.json',
  'LICENSE',
  'README.md',
  'assets',
  'skills',
  'agents',
  'rules',
  'lib',
  'scripts',
  'sidecars',
];

const args = new Set(process.argv.slice(2));
const isUninstall = args.has('--uninstall') || args.has('uninstall');
const useSymlink = args.has('--link') || args.has('--symlink');

if (isUninstall) {
  if (!existsSync(TARGET_ROOT)) {
    console.log(`VibeCraft is not installed at ${TARGET_ROOT}`);
    process.exit(0);
  }
  rmSync(TARGET_ROOT, { recursive: true, force: true });
  console.log(`Uninstalled VibeCraft from ${TARGET_ROOT}`);
  process.exit(0);
}

mkdirSync(dirname(TARGET_ROOT), { recursive: true });

if (existsSync(TARGET_ROOT) || isSymlink(TARGET_ROOT)) {
  rmSync(TARGET_ROOT, { recursive: true, force: true });
}

if (useSymlink && process.platform !== 'win32') {
  symlinkSync(REPO_ROOT, TARGET_ROOT, 'dir');
  console.log(`Linked VibeCraft plugin: ${TARGET_ROOT} -> ${REPO_ROOT}`);
} else {
  mkdirSync(TARGET_ROOT, { recursive: true });
  for (const rel of INCLUDE_PATHS) {
    const src = join(REPO_ROOT, rel);
    if (!existsSync(src)) continue;
    cpSync(src, join(TARGET_ROOT, rel), { recursive: true });
  }
  if (process.platform !== 'win32') {
    for (const exe of ['scripts/hook.mjs', 'scripts/vibecraft-cli.mjs', 'scripts/install.mjs', 'scripts/install.sh']) {
      const p = join(TARGET_ROOT, exe);
      if (existsSync(p)) {
        try { chmodSync(p, 0o755); } catch {}
      }
    }
  }
  console.log(`Installed VibeCraft plugin to ${TARGET_ROOT}`);
}

function isSymlink(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
