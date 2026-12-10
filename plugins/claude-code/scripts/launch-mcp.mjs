#!/usr/bin/env node
// Generated from core/plugin.meta.json — edit scripts/build-plugins.mjs instead.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FALLBACK_PACKAGE = "@wezzard/mcp-relay@0.24.2";
const SELF_PATH = realpathSync(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(dirname(SELF_PATH), '..');
const FORWARD_ARGS = process.argv.slice(2);

function run(command, args) {
  const child = spawn(command, args, { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => child.kill(signal));
  }
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
  child.on('error', error => {
    process.stderr.write(`launch-mcp: failed to start ${command}: ${error.message}\n`);
    process.exit(1);
  });
}

function newestMtimeMs(targetPath) {
  if (!existsSync(targetPath)) return 0;
  const st = statSync(targetPath);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const childMax = newestMtimeMs(join(targetPath, entry.name));
    if (childMax > newest) newest = childMax;
  }
  return newest;
}

// Tier 1: standalone release archive with bundled ./dist/server.mjs.
const bundledServer = join(PLUGIN_ROOT, 'dist', 'server.mjs');
if (existsSync(bundledServer)) {
  run(process.execPath, [bundledServer, ...FORWARD_ARGS]);
} else {
  // Tier 2: repository checkout or dev symlink with automatic mtime incremental rebuild.
  const repoRoot = resolve(PLUGIN_ROOT, '..', '..');
  const repoServer = join(repoRoot, 'dist', 'server.mjs');
  const buildScript = join(repoRoot, 'scripts', 'build.mjs');
  if (existsSync(join(repoRoot, 'src', 'server.ts')) && existsSync(buildScript)) {
    const distMtime = existsSync(repoServer) ? statSync(repoServer).mtimeMs : 0;
    const sourceMtime = Math.max(
      newestMtimeMs(join(repoRoot, 'src')),
      newestMtimeMs(join(repoRoot, 'core')),
      newestMtimeMs(join(repoRoot, 'package.json')),
    );
    if (sourceMtime > distMtime) {
      try {
        // Route both stdout and stderr of the build child to fd 2 (stderr) so MCP stdout stays pure.
        execFileSync(process.execPath, [buildScript], { cwd: repoRoot, stdio: ['ignore', 2, 2] });
      } catch (error) {
        if (!existsSync(repoServer)) {
          process.stderr.write(`launch-mcp: rebuild failed and ${repoServer} is missing: ${error.message}\n`);
          process.exit(1);
        }
        process.stderr.write(`launch-mcp: rebuild failed (${error.message}); using existing dist/server.mjs\n`);
      }
    }
  }

  if (existsSync(repoServer)) {
    run(process.execPath, [repoServer, ...FORWARD_ARGS]);
  } else {
    // Tier 3: subdirectory-only remote install fallback.
    run('npx', ['-y', FALLBACK_PACKAGE, ...FORWARD_ARGS]);
  }
}
