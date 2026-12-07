import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { childEnvironment } from './isolation.js';

const run = promisify(execFile);

test('package.json, all host manifests, launchers, and pinned MCP args agree on the version', async () => {
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  const agyPlugin = JSON.parse(await readFile('plugins/antigravity/.antigravity-plugin/plugin.json', 'utf8'));
  const claudePlugin = JSON.parse(await readFile('plugins/claude-code/.claude-plugin/plugin.json', 'utf8'));
  const codexPlugin = JSON.parse(await readFile('plugins/codex/.codex-plugin/plugin.json', 'utf8'));
  const codexMcp = JSON.parse(await readFile('plugins/codex/.mcp.json', 'utf8'));
  const piMcp = JSON.parse(await readFile('pi-mcp.json', 'utf8'));
  const agyLauncher = await readFile('plugins/antigravity/scripts/launch-mcp.mjs', 'utf8');
  const claudeLauncher = await readFile('plugins/claude-code/scripts/launch-mcp.mjs', 'utf8');

  const piPinned = piMcp.mcpServers['relay'].args.find((arg: string) => arg.startsWith('@wezzard/mcp-relay@'));
  const codexPinned = codexMcp.mcpServers['relay'].args.find((arg: string) => arg.startsWith('@wezzard/mcp-relay@'));

  assert.equal(agyPlugin.version, pkg.version, 'Antigravity plugin.json version must match package.json');
  assert.equal(claudePlugin.version, pkg.version, 'Claude Code plugin.json version must match package.json');
  assert.equal(codexPlugin.version, pkg.version, 'Codex plugin.json version must match package.json');
  assert.equal(piPinned, `@wezzard/mcp-relay@${pkg.version}`, 'pi-mcp.json must pin the same version as package.json');
  assert.equal(codexPinned, `@wezzard/mcp-relay@${pkg.version}`, 'plugins/codex/.mcp.json must pin the same version as package.json');
  assert.ok(agyLauncher.includes(`@wezzard/mcp-relay@${pkg.version}`), 'Antigravity launch-mcp.mjs must pin fallback version');
  assert.ok(claudeLauncher.includes(`@wezzard/mcp-relay@${pkg.version}`), 'Claude Code launch-mcp.mjs must pin fallback version');
});

test('package.json ships no root skills or hooks; pi gets the MCP server and the prompt templates', async () => {
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  assert.ok(!pkg.files.some((entry: string) => entry.startsWith('skills') || entry.startsWith('hooks')), JSON.stringify(pkg.files));
  assert.deepEqual(pkg.pi, { mcp: './pi-mcp.json', prompts: ['./pi-prompts/*.md'] });
  assert.ok(pkg.files.includes('plugins/claude-code/') && pkg.files.includes('pi-prompts/'), JSON.stringify(pkg.files));
});

test('npm pack ships no root skills/ or hooks/ files', async () => {
  // npm keeps its cache under HOME; the test gives it one of its own.
  const home = await mkdtemp(join(tmpdir(), 'mcp-relay-npm-'));
  const { stdout } = await run('npm', ['pack', '--dry-run', '--json'], { env: childEnvironment({ HOME: home }) }).finally(() => rm(home, { recursive: true, force: true }));
  // npm 10 prints an array of packages; npm 12 prints an object keyed by package name.
  const parsed = JSON.parse(stdout);
  const { files } = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0] as { files: { path: string }[] };
  const paths = files.map((file: { path: string }) => file.path);
  assert.ok(!paths.some((path: string) => path.startsWith('skills/') || path.startsWith('hooks/')), JSON.stringify(paths));
});

test('both marketplaces are named after the project and point to their host plugin directories', async () => {
  const claudeMarketplace = JSON.parse(await readFile('.claude-plugin/marketplace.json', 'utf8'));
  const claudePlugin = JSON.parse(await readFile('plugins/claude-code/.claude-plugin/plugin.json', 'utf8'));
  assert.equal(claudeMarketplace.name, 'mcp-relay');
  assert.deepEqual(claudeMarketplace.plugins.map((entry: { name: string }) => entry.name), [claudePlugin.name]);
  assert.equal(claudeMarketplace.plugins[0].source, './plugins/claude-code');

  const codexMarketplace = JSON.parse(await readFile('.agents/plugins/marketplace.json', 'utf8'));
  const codexPlugin = JSON.parse(await readFile('plugins/codex/.codex-plugin/plugin.json', 'utf8'));
  assert.equal(codexMarketplace.name, 'mcp-relay');
  assert.deepEqual(codexMarketplace.plugins.map((entry: { name: string }) => entry.name), [codexPlugin.name]);
  assert.deepEqual(codexMarketplace.plugins[0].source, { source: 'local', path: './plugins/codex' });
});
