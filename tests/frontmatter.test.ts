import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Strict YAML parsers (pi's among them) reject a plain scalar containing ": ",
// and pi then drops the whole file. Such values must be quoted.
const dirs = [
  'plugins/antigravity/agents',
  'plugins/antigravity/skills/relay-status',
  'plugins/claude-code/agents',
  'plugins/claude-code/commands',
  'plugins/codex/skills/relay-status',
  'pi-prompts',
];
const files = dirs.flatMap(dir =>
  readdirSync(dir)
    .filter(name => name.endsWith('.md'))
    .map(name => join(dir, name)),
);

for (const file of files) {
  test(`${file} frontmatter values are valid plain or quoted YAML scalars`, () => {
    const [, frontmatter] = readFileSync(file, 'utf8').split(/^---$/m);
    for (const line of frontmatter.trim().split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('- ')) continue;
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const value = line.slice(colon + 1).trim();
      if (!value || value.startsWith('"') || value.startsWith("'")) continue;
      assert.ok(!value.includes(': ') && !value.endsWith(':'), `${file}: quote the value of "${line.slice(0, colon)}"`);
    }
  });
}
