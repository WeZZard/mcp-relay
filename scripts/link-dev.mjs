#!/usr/bin/env node
/**
 * Link or unlink local multi-harness development checkouts for mcp-relay (DC-100).
 *
 * Connects Antigravity, Claude Code, OpenAI Codex, and Pi on the local developer
 * machine directly to this repository checkout while preserving backups so
 * `unlink` restores immutable release channels cleanly. Any historical
 * Antigravity `relay-evidence/` entries are migrated losslessly to
 * `<home>/.local/state/mcp-relay/evidence/` before replacing the plugin directory.
 *
 * Usage:
 *   node scripts/link-dev.mjs <link|unlink|status> [--home <dir>]
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));

function pathExistsOrSymlink(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isSymlink(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function movePath(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  try {
    renameSync(src, dst);
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      cpSync(src, dst, { recursive: true });
      rmSync(src, { recursive: true, force: true });
    } else {
      throw error;
    }
  }
}

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

function writeJson(p, value) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(value, null, 2) + '\n');
}

function migrateAntigravityEvidence(pluginDir, evidenceDir) {
  const legacyEvidence = join(pluginDir, 'relay-evidence');
  if (!existsSync(legacyEvidence) || !lstatSync(legacyEvidence).isDirectory()) return 0;
  mkdirSync(evidenceDir, { recursive: true });
  const entries = readdirSync(legacyEvidence);
  let moved = 0;
  for (const entry of entries) {
    const src = join(legacyEvidence, entry);
    let dst = join(evidenceDir, entry);
    if (pathExistsOrSymlink(dst)) {
      dst = join(evidenceDir, `${entry}-migrated-${Date.now()}`);
    }
    movePath(src, dst);
    moved++;
  }
  const remaining = readdirSync(legacyEvidence);
  if (remaining.length > 0) {
    throw new Error(`refusing to continue: ${remaining.length} entries remained in ${legacyEvidence}`);
  }
  rmSync(legacyEvidence, { recursive: true, force: true });
  return moved;
}

function statePaths(homeDir) {
  const stateDir = join(homeDir, '.local', 'state', 'mcp-relay');
  return {
    stateDir,
    stateFile: join(stateDir, 'dev-links.json'),
    backupDir: join(stateDir, 'dev-backups'),
    evidenceDir: join(stateDir, 'evidence'),
  };
}

export function linkDev(homeDir) {
  const { stateFile, backupDir, evidenceDir } = statePaths(homeDir);
  const state = existsSync(stateFile) ? readJson(stateFile) : { repoRoot: REPO_ROOT };
  state.repoRoot = REPO_ROOT;
  state.linkedAt = new Date().toISOString();

  const summary = [];

  // 1. Antigravity (~/.gemini/config/plugins/mcp-relay -> <repo>/plugins/antigravity)
  const agyTarget = join(homeDir, '.gemini', 'config', 'plugins', 'mcp-relay');
  const agySource = join(REPO_ROOT, 'plugins', 'antigravity');
  mkdirSync(dirname(agyTarget), { recursive: true });
  state.antigravity ??= { hadBackup: false };
  if (pathExistsOrSymlink(agyTarget)) {
    if (isSymlink(agyTarget)) {
      unlinkSync(agyTarget);
    } else {
      const migrated = migrateAntigravityEvidence(agyTarget, evidenceDir);
      if (migrated > 0) summary.push(`migrated ${migrated} Antigravity evidence entries -> ${evidenceDir}`);
      const agyBackup = join(backupDir, 'antigravity-mcp-relay');
      if (pathExistsOrSymlink(agyBackup)) rmSync(agyBackup, { recursive: true, force: true });
      movePath(agyTarget, agyBackup);
      state.antigravity.hadBackup = true;
    }
  }
  symlinkSync(agySource, agyTarget);
  summary.push(`antigravity: ${agyTarget} -> ${agySource}`);

  // 2. Claude Code (~/.claude/plugins/{known_marketplaces,installed_plugins}.json)
  const claudeDir = join(homeDir, '.claude', 'plugins');
  const knownPath = join(claudeDir, 'known_marketplaces.json');
  const installedPath = join(claudeDir, 'installed_plugins.json');
  state.claude ??= {};
  if (existsSync(knownPath)) {
    const known = readJson(knownPath);
    if (!('prevMarketplace' in state.claude)) {
      state.claude.prevMarketplace = known['mcp-relay'] ?? null;
    }
    known['mcp-relay'] = {
      source: { source: 'directory', path: REPO_ROOT },
      installLocation: REPO_ROOT,
      lastUpdated: new Date().toISOString(),
    };
    writeJson(knownPath, known);
    summary.push(`claude marketplace: ${knownPath} -> directory ${REPO_ROOT}`);
  }
  if (existsSync(installedPath)) {
    const installed = readJson(installedPath);
    const container = installed.plugins && typeof installed.plugins === 'object' ? installed.plugins : installed;
    const entries = container['mcp-relay@mcp-relay'];
    if (Array.isArray(entries) && entries.length > 0) {
      if (!('prevInstalled' in state.claude)) {
        state.claude.prevInstalled = structuredClone(entries);
      }
      const pkgVersion = readJson(join(REPO_ROOT, 'package.json')).version;
      const claudePluginDir = join(REPO_ROOT, 'plugins', 'claude-code');
      container['mcp-relay@mcp-relay'] = entries.map(entry => ({
        ...entry,
        version: pkgVersion,
        installPath: claudePluginDir,
        lastUpdated: new Date().toISOString(),
      }));
      writeJson(installedPath, installed);
      summary.push(`claude plugin installPath: ${claudePluginDir}`);
    }
  }

  // 3. OpenAI Codex (~/.codex/agents/relay-operator.toml -> <repo>/plugins/codex/codex-agents/relay-operator.toml)
  const codexRoot = join(homeDir, '.codex');
  if (existsSync(codexRoot)) {
    const codexTarget = join(codexRoot, 'agents', 'relay-operator.toml');
    const codexSource = join(REPO_ROOT, 'plugins', 'codex', 'codex-agents', 'relay-operator.toml');
    mkdirSync(dirname(codexTarget), { recursive: true });
    state.codex ??= { hadBackup: false };
    if (pathExistsOrSymlink(codexTarget)) {
      if (isSymlink(codexTarget)) {
        unlinkSync(codexTarget);
      } else {
        const codexBackup = join(backupDir, 'codex-relay-operator.toml');
        if (pathExistsOrSymlink(codexBackup)) rmSync(codexBackup, { force: true });
        movePath(codexTarget, codexBackup);
        state.codex.hadBackup = true;
      }
    }
    symlinkSync(codexSource, codexTarget);
    summary.push(`codex agent: ${codexTarget} -> ${codexSource}`);
  }

  // 4. Pi (~/.pi/agent/npm/node_modules/@wezzard/mcp-relay + ~/.pi/agent/mcp.json)
  const piRoot = join(homeDir, '.pi', 'agent');
  if (existsSync(piRoot)) {
    state.pi ??= { hadPkgBackup: false };
    const piPkgTarget = join(piRoot, 'npm', 'node_modules', '@wezzard', 'mcp-relay');
    if (existsSync(dirname(piPkgTarget))) {
      if (pathExistsOrSymlink(piPkgTarget)) {
        if (isSymlink(piPkgTarget)) {
          unlinkSync(piPkgTarget);
        } else {
          const piBackup = join(backupDir, 'pi-npm-mcp-relay');
          if (pathExistsOrSymlink(piBackup)) rmSync(piBackup, { recursive: true, force: true });
          movePath(piPkgTarget, piBackup);
          state.pi.hadPkgBackup = true;
        }
      }
      symlinkSync(REPO_ROOT, piPkgTarget);
      summary.push(`pi package: ${piPkgTarget} -> ${REPO_ROOT}`);
    }

    const piMcpPath = join(piRoot, 'mcp.json');
    if (existsSync(piMcpPath)) {
      const piMcp = readJson(piMcpPath);
      if (piMcp.mcpServers?.relay) {
        if (!('prevMcpRelay' in state.pi)) {
          state.pi.prevMcpRelay = structuredClone(piMcp.mcpServers.relay);
        }
        const { env, ...rest } = piMcp.mcpServers.relay;
        const cleanedEnv = env
          ? Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'MCP_RELAY_PROJECT'))
          : undefined;
        const launcherPath = join(REPO_ROOT, 'plugins', 'antigravity', 'scripts', 'launch-mcp.mjs');
        piMcp.mcpServers.relay = {
          ...rest,
          command: 'node',
          args: [launcherPath],
          ...(cleanedEnv && Object.keys(cleanedEnv).length > 0 ? { env: cleanedEnv } : {}),
        };
        writeJson(piMcpPath, piMcp);
        summary.push(`pi mcp.json: relay -> ${launcherPath}`);
      }
    }
  }

  writeJson(stateFile, state);
  return summary;
}

export function unlinkDev(homeDir) {
  const { stateFile, backupDir } = statePaths(homeDir);
  const state = existsSync(stateFile) ? readJson(stateFile) : {};
  const summary = [];

  // 1. Antigravity
  const agyTarget = join(homeDir, '.gemini', 'config', 'plugins', 'mcp-relay');
  const agyBackup = join(backupDir, 'antigravity-mcp-relay');
  if (isSymlink(agyTarget)) {
    unlinkSync(agyTarget);
    summary.push(`antigravity: removed symlink ${agyTarget}`);
  }
  if (state.antigravity?.hadBackup && pathExistsOrSymlink(agyBackup) && !pathExistsOrSymlink(agyTarget)) {
    movePath(agyBackup, agyTarget);
    summary.push(`antigravity: restored backup ${agyTarget}`);
  }

  // 2. Claude Code
  const claudeDir = join(homeDir, '.claude', 'plugins');
  const knownPath = join(claudeDir, 'known_marketplaces.json');
  const installedPath = join(claudeDir, 'installed_plugins.json');
  if (state.claude && 'prevMarketplace' in state.claude && existsSync(knownPath)) {
    const known = readJson(knownPath);
    if (state.claude.prevMarketplace === null) delete known['mcp-relay'];
    else known['mcp-relay'] = state.claude.prevMarketplace;
    writeJson(knownPath, known);
    summary.push(`claude marketplace: restored ${knownPath}`);
  }
  if (state.claude && 'prevInstalled' in state.claude && existsSync(installedPath)) {
    const installed = readJson(installedPath);
    const container = installed.plugins && typeof installed.plugins === 'object' ? installed.plugins : installed;
    container['mcp-relay@mcp-relay'] = state.claude.prevInstalled;
    writeJson(installedPath, installed);
    summary.push(`claude installed_plugins: restored ${installedPath}`);
  }

  // 3. OpenAI Codex
  const codexTarget = join(homeDir, '.codex', 'agents', 'relay-operator.toml');
  const codexBackup = join(backupDir, 'codex-relay-operator.toml');
  if (isSymlink(codexTarget)) {
    unlinkSync(codexTarget);
    summary.push(`codex agent: removed symlink ${codexTarget}`);
  }
  if (state.codex?.hadBackup && pathExistsOrSymlink(codexBackup) && !pathExistsOrSymlink(codexTarget)) {
    movePath(codexBackup, codexTarget);
    summary.push(`codex agent: restored backup ${codexTarget}`);
  }

  // 4. Pi
  const piRoot = join(homeDir, '.pi', 'agent');
  const piPkgTarget = join(piRoot, 'npm', 'node_modules', '@wezzard', 'mcp-relay');
  const piBackup = join(backupDir, 'pi-npm-mcp-relay');
  if (isSymlink(piPkgTarget)) {
    unlinkSync(piPkgTarget);
    summary.push(`pi package: removed symlink ${piPkgTarget}`);
  }
  if (state.pi?.hadPkgBackup && pathExistsOrSymlink(piBackup) && !pathExistsOrSymlink(piPkgTarget)) {
    movePath(piBackup, piPkgTarget);
    summary.push(`pi package: restored backup ${piPkgTarget}`);
  }
  const piMcpPath = join(piRoot, 'mcp.json');
  if (state.pi && 'prevMcpRelay' in state.pi && existsSync(piMcpPath)) {
    const piMcp = readJson(piMcpPath);
    piMcp.mcpServers ??= {};
    piMcp.mcpServers.relay = state.pi.prevMcpRelay;
    writeJson(piMcpPath, piMcp);
    summary.push(`pi mcp.json: restored release relay config`);
  }

  if (existsSync(stateFile)) rmSync(stateFile, { force: true });
  if (existsSync(backupDir) && readdirSync(backupDir).length === 0) {
    rmSync(backupDir, { recursive: true, force: true });
  }
  return summary;
}

export function statusDev(homeDir) {
  const { stateFile } = statePaths(homeDir);
  const agyTarget = join(homeDir, '.gemini', 'config', 'plugins', 'mcp-relay');
  const codexTarget = join(homeDir, '.codex', 'agents', 'relay-operator.toml');
  const piPkgTarget = join(homeDir, '.pi', 'agent', 'npm', 'node_modules', '@wezzard', 'mcp-relay');
  return {
    linkedStatePresent: existsSync(stateFile),
    antigravity: isSymlink(agyTarget) ? readlinkSync(agyTarget) : (existsSync(agyTarget) ? 'directory' : 'absent'),
    codex: isSymlink(codexTarget) ? readlinkSync(codexTarget) : (existsSync(codexTarget) ? 'file' : 'absent'),
    piPackage: isSymlink(piPkgTarget) ? readlinkSync(piPkgTarget) : (existsSync(piPkgTarget) ? 'directory' : 'absent'),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let action = '';
  let homeDir = homedir();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--home' && args[i + 1]) {
      homeDir = resolve(args[++i]);
    } else if (!action && ['link', 'unlink', 'status'].includes(args[i])) {
      action = args[i];
    } else {
      console.error(`link-dev: unknown argument "${args[i]}"`);
      process.exit(2);
    }
  }
  if (!action) {
    console.error('usage: node scripts/link-dev.mjs <link|unlink|status> [--home <dir>]');
    process.exit(2);
  }
  if (action === 'link') {
    for (const line of linkDev(homeDir)) console.log(`link-dev: ${line}`);
  } else if (action === 'unlink') {
    for (const line of unlinkDev(homeDir)) console.log(`link-dev: ${line}`);
  } else {
    console.log(JSON.stringify(statusDev(homeDir), null, 2));
  }
}
