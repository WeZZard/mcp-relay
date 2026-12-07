import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { allToolDefinitions } from '../src/server.js';
// @ts-expect-error: a plain .mjs module shared with the build, without type declarations.
import { COMMANDS, checkPlugins, renderPluginFiles } from '../scripts/build-plugins.mjs';

test('the committed multi-host plugin files match scripts/build-plugins.mjs with zero drift', () => {
  const result: { ok: boolean; diffs: string[] } = checkPlugins();
  assert.deepEqual(result.diffs, [], `generated plugin files are stale: ${result.diffs.join(', ')}`);
  assert.equal(result.ok, true);
});

test('the status command renders to every supported host format', async () => {
  const rendered: Map<string, { content: Buffer }> = renderPluginFiles();
  const expectedPaths = [
    'plugins/antigravity/skills/relay-status/SKILL.md',
    'plugins/claude-code/commands/status.md',
    'plugins/codex/skills/relay-status/SKILL.md',
    'plugins/codex/skills/relay-status/agents/openai.yaml',
    'pi-prompts/mcp-relay-status.md',
  ];
  for (const relPath of expectedPaths) {
    assert.ok(rendered.has(relPath), `missing rendered output ${relPath}`);
    assert.equal(await readFile(relPath, 'utf8'), rendered.get(relPath)!.content.toString('utf8'), `${relPath} is stale`);
  }
});

test('every command asks for a tool the server offers', () => {
  const tools = new Set(allToolDefinitions().map(tool => tool.name));
  for (const command of COMMANDS) {
    assert.ok(tools.has(command.tool), command.tool);
    assert.ok(command.body.includes(`\`${command.tool}\``), `${command.name} names ${command.tool}`);
  }
});
