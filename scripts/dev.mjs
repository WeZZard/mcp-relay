#!/usr/bin/env node
/**
 * Live development watcher for mcp-relay (DC-100):
 *   - Watches core/ and package.json -> re-renders multi-host plugins (~15 ms)
 *   - Watches src/ -> runs incremental dist/ rebuild via scripts/build.mjs
 */
import { execFile } from 'node:child_process';
import { watch } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlugins } from './build-plugins.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stamp = () => new Date().toISOString().slice(11, 23);

let pluginTimer;
let srcTimer;
let buildingDist = false;
let pendingDist = false;

function rebuildPlugins(reason) {
  try {
    const start = Date.now();
    const files = buildPlugins({ root: ROOT });
    console.error(`[${stamp()}] plugins rebuilt (${files.size} files, ${Date.now() - start} ms) [${reason}]`);
  } catch (error) {
    console.error(`[${stamp()}] plugin rebuild failed: ${error.message}`);
  }
}

function rebuildDist(reason) {
  if (buildingDist) {
    pendingDist = true;
    return;
  }
  buildingDist = true;
  const start = Date.now();
  execFile(process.execPath, [join(ROOT, 'scripts', 'build.mjs')], { cwd: ROOT }, (error, _stdout, stderr) => {
    buildingDist = false;
    if (error) {
      console.error(`[${stamp()}] dist rebuild failed [${reason}]: ${stderr || error.message}`);
    } else {
      console.error(`[${stamp()}] dist + plugins rebuilt (${Date.now() - start} ms) [${reason}]`);
    }
    if (pendingDist) {
      pendingDist = false;
      rebuildDist('queued src change');
    }
  });
}

rebuildPlugins('startup');

const watchers = [
  watch(join(ROOT, 'core'), { recursive: true }, (_event, filename) => {
    clearTimeout(pluginTimer);
    pluginTimer = setTimeout(() => rebuildPlugins(`core/${filename ?? ''}`), 50);
  }),
  watch(join(ROOT, 'package.json'), () => {
    clearTimeout(pluginTimer);
    pluginTimer = setTimeout(() => rebuildPlugins('package.json'), 50);
  }),
  watch(join(ROOT, 'src'), { recursive: true }, (_event, filename) => {
    clearTimeout(srcTimer);
    srcTimer = setTimeout(() => rebuildDist(`src/${filename ?? ''}`), 80);
  }),
];

console.error(`[${stamp()}] watching core/, src/, and package.json (Ctrl-C to stop)`);

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    for (const w of watchers) w.close();
    process.exit(0);
  });
}
