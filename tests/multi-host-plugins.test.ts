import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { allToolDefinitions } from '../src/server.js';
import { childEnvironment } from './isolation.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const POLLUTION_PATTERN = /generated from|<!--|edit core\/ instead/i;

const GENERATED_MARKDOWN_FILES = [
  'plugins/antigravity/agents/relay-operator.md',
  'plugins/antigravity/skills/relay-status/SKILL.md',
  'plugins/claude-code/agents/relay-operator.md',
  'plugins/claude-code/commands/status.md',
  'plugins/codex/skills/relay-status/SKILL.md',
  'pi-prompts/mcp-relay-status.md',
];

const GENERATED_JSON_FILES = [
  'plugins/antigravity/.antigravity-plugin/plugin.json',
  'plugins/antigravity/mcp_config.json',
  'plugins/claude-code/.claude-plugin/plugin.json',
  'plugins/claude-code/.mcp.json',
  'plugins/codex/.codex-plugin/plugin.json',
  'plugins/codex/.mcp.json',
  '.claude-plugin/marketplace.json',
  '.agents/plugins/marketplace.json',
  'pi-mcp.json',
];

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function runCommand(
  command: string,
  args: string[],
  options: { env?: Record<string, string | undefined>; cwd?: string } = {},
): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    execFile(
      command,
      args,
      { env: childEnvironment(options.env), cwd: options.cwd },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ code: 0, stdout, stderr });
          return;
        }
        const execError = error as Error & { code?: number | string };
        resolvePromise({
          code: typeof execError.code === 'number' ? execError.code : null,
          stdout,
          stderr,
          error,
        });
      },
    );
  });
}

function assertExitZero(result: ExecResult, label: string): void {
  const detail = result.stderr || result.error?.message || result.stdout;
  assert.equal(result.error, undefined, `${label} failed to execute: ${detail}`);
  assert.equal(result.code, 0, `${label} exited with ${String(result.code)}:\n${detail}`);
}

function repoPath(...segments: string[]): string {
  return join(REPO_ROOT, ...segments);
}

function splitFrontmatter(markdown: string, filePath: string): { frontmatter: string; body: string } {
  assert.ok(
    markdown.startsWith('---\n# Generated from core/'),
    `${filePath} must start with frontmatter comment "---\\n# Generated from core/"`,
  );
  const closeIdx = markdown.indexOf('\n---\n', 4);
  assert.ok(closeIdx !== -1, `${filePath} must close YAML frontmatter with "\\n---\\n"`);
  return {
    frontmatter: markdown.slice(4, closeIdx),
    body: markdown.slice(closeIdx + '\n---\n'.length),
  };
}

function assertNoCommentKeys(value: unknown, filePath: string, keyPath = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoCommentKeys(item, filePath, `${keyPath}[${index}]`));
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      assert.ok(
        !key.startsWith('_comment') && !key.startsWith('$comment'),
        `${filePath}: disallowed comment key "${key}" at ${keyPath}`,
      );
      assertNoCommentKeys(child, filePath, `${keyPath}.${key}`);
    }
  }
}

test('Case 1: canonical core layout, tool parity, and --check drift gate', async (t) => {
  const canonicalFiles = [
    'core/plugin.meta.json',
    'core/assets/logo.svg',
    'core/assets/icon.png',
    'core/agents/relay-operator.md',
    'core/commands/status.md',
    'core/adapters/antigravity.json',
    'core/adapters/claude-code.json',
    'core/adapters/codex.json',
    'core/adapters/pi.json',
  ];

  for (const relPath of canonicalFiles) {
    const info = await stat(repoPath(relPath));
    assert.ok(info.isFile(), `${relPath} must exist as a regular file`);
  }

  const icon = await readFile(repoPath('core/assets/icon.png'));
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(icon.length >= 24, 'core/assets/icon.png must contain PNG header and IHDR chunk');
  assert.ok(icon.subarray(0, 8).equals(pngMagic), 'core/assets/icon.png must have valid PNG magic header');
  assert.equal(icon.subarray(12, 16).toString('ascii'), 'IHDR', 'core/assets/icon.png must start with IHDR chunk');
  assert.equal(icon.readUInt32BE(16), 512, 'core/assets/icon.png width must be 512');
  assert.equal(icon.readUInt32BE(20), 512, 'core/assets/icon.png height must be 512');

  const corePrompt = await readFile(repoPath('core/agents/relay-operator.md'), 'utf8');
  const firstPromptLine = corePrompt.split(/\r?\n/, 1)[0];
  assert.notEqual(firstPromptLine.trim(), '---', 'core/agents/relay-operator.md must not have YAML frontmatter');
  assert.ok(!corePrompt.startsWith('---'), 'core/agents/relay-operator.md must be pure prompt text');

  const meta = JSON.parse(await readFile(repoPath('core/plugin.meta.json'), 'utf8')) as { tools?: unknown };
  assert.deepEqual(
    meta.tools,
    allToolDefinitions().map((tool) => tool.name),
    'core/plugin.meta.json tools must match allToolDefinitions()',
  );

  const checkOk = await runCommand(process.execPath, ['scripts/build-plugins.mjs', '--check'], {
    cwd: REPO_ROOT,
  });
  assertExitZero(checkOk, 'build-plugins.mjs --check');

  const scratch = await mkdtemp(join(tmpdir(), 'mcp-relay-drift-'));
  t.after(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  for (const entry of [
    'package.json',
    'core',
    'scripts',
    'plugins',
    '.claude-plugin',
    '.agents',
    'pi-mcp.json',
    'pi-prompts',
  ]) {
    await cp(repoPath(entry), join(scratch, entry), { recursive: true });
  }

  const targetRel = 'plugins/antigravity/agents/relay-operator.md';
  const targetAbs = join(scratch, targetRel);
  const bytes = await readFile(targetAbs);
  assert.ok(bytes.length > 0);
  const mutateIdx = bytes.length >= 2 ? bytes.length - 2 : 0;
  bytes[mutateIdx] = bytes[mutateIdx] === 0x58 ? 0x59 : 0x58;
  await chmod(targetAbs, 0o644);
  await writeFile(targetAbs, bytes);

  const driftResult = await runCommand(
    process.execPath,
    [repoPath('scripts/build-plugins.mjs'), '--check', '--root', scratch],
    { cwd: REPO_ROOT },
  );
  assert.ok(driftResult.code !== null && driftResult.code !== 0, 'Expected non-zero exit on drifted output');
  assert.match(driftResult.stderr, /DRIFT:/, `Expected DRIFT: on stderr, got:\n${driftResult.stderr}`);
  assert.ok(
    driftResult.stderr.includes(targetRel),
    `Expected ${targetRel} on stderr, got:\n${driftResult.stderr}`,
  );
});

test('Case 2: prompt zero-pollution across markdown, TOML, YAML, and JSON outputs', async () => {
  const corePrompt = await readFile(repoPath('core/agents/relay-operator.md'), 'utf8');

  for (const relPath of GENERATED_MARKDOWN_FILES) {
    const content = await readFile(repoPath(relPath), 'utf8');
    const { body } = splitFrontmatter(content, relPath);
    assert.doesNotMatch(
      body,
      POLLUTION_PATTERN,
      `${relPath} markdown body must not contain generation notices or HTML comments`,
    );

    if (
      relPath === 'plugins/antigravity/agents/relay-operator.md' ||
      relPath === 'plugins/claude-code/agents/relay-operator.md'
    ) {
      assert.equal(
        body.trim(),
        corePrompt.trim(),
        `${relPath} body must match core/agents/relay-operator.md byte-for-byte`,
      );
    }
  }

  const codexToml = await readFile(repoPath('plugins/codex/codex-agents/relay-operator.toml'), 'utf8');
  const tomlLine1 = codexToml.split(/\r?\n/, 1)[0];
  assert.ok(
    tomlLine1.startsWith('# Generated from core/agents/relay-operator.md'),
    `relay-operator.toml line 1 must be generation comment, got: ${tomlLine1}`,
  );
  const instructionsMatch = codexToml.match(/^developer_instructions\s*=\s*"""\r?\n([\s\S]*?)"""/m);
  assert.ok(instructionsMatch, 'relay-operator.toml must define developer_instructions triple-quoted string');
  const extractedInstructions = instructionsMatch[1];
  assert.equal(
    extractedInstructions.trim(),
    corePrompt.trim(),
    'relay-operator.toml developer_instructions must match core/agents/relay-operator.md byte-for-byte',
  );
  assert.doesNotMatch(
    extractedInstructions,
    POLLUTION_PATTERN,
    'relay-operator.toml developer_instructions must not contain generation notices or HTML comments',
  );

  const codexYaml = await readFile(repoPath('plugins/codex/skills/relay-status/agents/openai.yaml'), 'utf8');
  const yamlLine1 = codexYaml.split(/\r?\n/, 1)[0];
  assert.ok(
    yamlLine1.startsWith('# Generated from core/commands/status.md'),
    `openai.yaml line 1 must be generation comment, got: ${yamlLine1}`,
  );

  for (const relPath of GENERATED_JSON_FILES) {
    const raw = await readFile(repoPath(relPath), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    assertNoCommentKeys(parsed, relPath);
  }
});

test('Case 3: four-host native contracts and version/tool parity', async () => {
  const pkg = JSON.parse(await readFile(repoPath('package.json'), 'utf8')) as { version: string };
  const toolNames = allToolDefinitions().map((tool) => tool.name);
  assert.equal(toolNames.length, 14, 'Expected 14 MCP relay tools');

  // Antigravity
  const agyManifest = JSON.parse(
    await readFile(repoPath('plugins/antigravity/.antigravity-plugin/plugin.json'), 'utf8'),
  ) as { name?: string; version?: string; logo?: string };
  assert.equal(agyManifest.name, 'mcp-relay');
  assert.equal(agyManifest.version, pkg.version);
  assert.equal(agyManifest.logo, 'assets/logo.svg');

  const agyAgentRaw = await readFile(repoPath('plugins/antigravity/agents/relay-operator.md'), 'utf8');
  const { frontmatter: agyFm } = splitFrontmatter(agyAgentRaw, 'plugins/antigravity/agents/relay-operator.md');
  assert.match(agyFm, /^model:\s*inherit\s*$/m);
  assert.match(agyFm, /^subagent:\s*true\s*$/m);
  assert.match(agyFm, /^inheritMcp:\s*true\s*$/m);

  const agyFmLines = agyFm.split(/\r?\n/);
  const agyToolsIdx = agyFmLines.findIndex((line) => /^tools:\s*$/.test(line));
  assert.ok(agyToolsIdx !== -1, 'Antigravity relay-operator.md must declare tools: as a YAML list');
  const agyTools: string[] = [];
  for (let i = agyToolsIdx + 1; i < agyFmLines.length; i += 1) {
    const line = agyFmLines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    const itemMatch = line.match(/^  -\s+(.+?)\s*$/);
    if (itemMatch) {
      agyTools.push(itemMatch[1].replace(/^['"]|['"]$/g, ''));
    } else if (/^\S/.test(line)) {
      break;
    } else {
      assert.fail(`Unexpected line inside Antigravity tools YAML list: ${JSON.stringify(line)}`);
    }
  }
  assert.ok(agyTools.includes('read_file'), 'Antigravity tools list must include read_file');
  for (const tool of toolNames) {
    assert.ok(
      agyTools.includes(`mcp-relay_relay:${tool}`),
      `Antigravity tools list missing mcp-relay_relay:${tool}`,
    );
  }

  const agyMcp = JSON.parse(await readFile(repoPath('plugins/antigravity/mcp_config.json'), 'utf8')) as {
    mcpServers: { relay: { command?: string; args?: string[]; env?: Record<string, unknown> } };
  };
  assert.equal(agyMcp.mcpServers.relay.command, 'node');
  assert.deepEqual(agyMcp.mcpServers.relay.args, ['${PLUGIN_ROOT}/scripts/launch-mcp.mjs']);
  assert.ok(
    !agyMcp.mcpServers.relay.env || !Object.hasOwn(agyMcp.mcpServers.relay.env, 'MCP_RELAY_EVIDENCE_DIR'),
    'Antigravity mcp_config.json must not set MCP_RELAY_EVIDENCE_DIR',
  );

  // Claude Code
  const claudeManifest = JSON.parse(
    await readFile(repoPath('plugins/claude-code/.claude-plugin/plugin.json'), 'utf8'),
  ) as { name?: string; version?: string };
  assert.equal(claudeManifest.name, 'mcp-relay');
  assert.equal(claudeManifest.version, pkg.version);

  const claudeAgentRaw = await readFile(repoPath('plugins/claude-code/agents/relay-operator.md'), 'utf8');
  const { frontmatter: claudeFm } = splitFrontmatter(claudeAgentRaw, 'plugins/claude-code/agents/relay-operator.md');
  assert.match(claudeFm, /^model:\s*sonnet\s*$/m);
  const claudeToolsMatch = claudeFm.match(/^tools:[ \t]*([^\r\n]+)$/m);
  assert.ok(claudeToolsMatch, 'Claude Code relay-operator.md must declare tools: as a single comma-separated line');
  const claudeTools = claudeToolsMatch[1].split(',').map((entry) => entry.trim()).filter(Boolean);
  for (const builtin of ['Read', 'Glob', 'Grep']) {
    assert.ok(claudeTools.includes(builtin), `Claude Code tools missing ${builtin}`);
  }
  for (const tool of toolNames) {
    assert.ok(
      claudeTools.includes(`mcp__plugin_mcp-relay_relay__${tool}`),
      `Claude Code tools missing mcp__plugin_mcp-relay_relay__${tool}`,
    );
  }

  const claudeMcp = JSON.parse(await readFile(repoPath('plugins/claude-code/.mcp.json'), 'utf8')) as {
    mcpServers: { relay: { command?: string; args?: string[] } };
  };
  assert.equal(claudeMcp.mcpServers.relay.command, 'node');
  assert.deepEqual(claudeMcp.mcpServers.relay.args, ['${CLAUDE_PLUGIN_ROOT}/scripts/launch-mcp.mjs']);

  const claudeMarketplace = JSON.parse(await readFile(repoPath('.claude-plugin/marketplace.json'), 'utf8')) as {
    plugins: Array<{ source?: unknown }>;
  };
  assert.equal(claudeMarketplace.plugins[0]?.source, './plugins/claude-code');

  // OpenAI Codex
  const codexManifest = JSON.parse(
    await readFile(repoPath('plugins/codex/.codex-plugin/plugin.json'), 'utf8'),
  ) as {
    name?: string;
    version?: string;
    skills?: string;
    interface?: { composerIcon?: string; logo?: string };
  };
  assert.equal(codexManifest.name, 'mcp-relay');
  assert.equal(codexManifest.version, pkg.version);
  assert.equal(codexManifest.skills, './skills/');
  assert.equal(codexManifest.interface?.composerIcon, './assets/logo.svg');
  assert.equal(codexManifest.interface?.logo, './assets/icon.png');

  const codexMcp = JSON.parse(await readFile(repoPath('plugins/codex/.mcp.json'), 'utf8')) as {
    mcpServers: { relay: { args?: string[] } };
  };
  assert.ok(
    Array.isArray(codexMcp.mcpServers.relay.args) &&
      codexMcp.mcpServers.relay.args.includes(`@wezzard/mcp-relay@${pkg.version}`),
    `Codex .mcp.json must pin @wezzard/mcp-relay@${pkg.version}`,
  );

  const codexMarketplace = JSON.parse(await readFile(repoPath('.agents/plugins/marketplace.json'), 'utf8')) as {
    plugins: Array<{ source?: unknown }>;
  };
  assert.deepEqual(codexMarketplace.plugins[0]?.source, { source: 'local', path: './plugins/codex' });

  // Pi
  const piMcp = JSON.parse(await readFile(repoPath('pi-mcp.json'), 'utf8')) as {
    mcpServers: { relay: { args?: string[] } };
  };
  assert.ok(
    Array.isArray(piMcp.mcpServers.relay.args) &&
      piMcp.mcpServers.relay.args.includes(`@wezzard/mcp-relay@${pkg.version}`),
    `pi-mcp.json must pin @wezzard/mcp-relay@${pkg.version}`,
  );
  const piPromptStat = await stat(repoPath('pi-prompts/mcp-relay-status.md'));
  assert.ok(piPromptStat.isFile(), 'pi-prompts/mcp-relay-status.md must exist');
});

const agyExecutable = process.env.MCP_RELAY_TEST_AGY;
const agySkip: string | false =
  agyExecutable && isAbsolute(agyExecutable)
    ? false
    : 'set MCP_RELAY_TEST_AGY to the absolute path of agy to run strict Antigravity plugin validation';

test('Case 3 (optional): agy plugin validate --strict plugins/antigravity', { skip: agySkip }, async (t) => {
  assert.ok(agyExecutable && isAbsolute(agyExecutable));
  const tempHome = await mkdtemp(join(tmpdir(), 'mcp-relay-agy-home-'));
  t.after(async () => {
    await rm(tempHome, { recursive: true, force: true });
  });

  const result = await runCommand(
    agyExecutable,
    ['plugin', 'validate', '--strict', 'plugins/antigravity'],
    { cwd: REPO_ROOT, env: { HOME: tempHome } },
  );
  assertExitZero(result, 'agy plugin validate --strict plugins/antigravity');
});

test('Case 4: read-only 0444 / 0555 file guard and idempotent rebuild', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'mcp-relay-build-'));
  t.after(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  for (const entry of ['package.json', 'core', 'scripts']) {
    await cp(repoPath(entry), join(scratch, entry), { recursive: true });
  }

  const firstBuild = await runCommand(
    process.execPath,
    [join(scratch, 'scripts/build-plugins.mjs'), '--root', scratch],
    { cwd: REPO_ROOT },
  );
  assertExitZero(firstBuild, 'first build-plugins.mjs --root');

  const readOnlyFiles = [
    'plugins/antigravity/agents/relay-operator.md',
    'plugins/claude-code/.claude-plugin/plugin.json',
    'plugins/codex/codex-agents/relay-operator.toml',
    'pi-prompts/mcp-relay-status.md',
    'pi-mcp.json',
  ];
  for (const relPath of readOnlyFiles) {
    const info = await stat(join(scratch, relPath));
    assert.equal(info.mode & 0o777, 0o444, `${relPath} must have mode 0444`);
  }

  const executableLaunchers = [
    'plugins/antigravity/scripts/launch-mcp.mjs',
    'plugins/claude-code/scripts/launch-mcp.mjs',
  ];
  for (const relPath of executableLaunchers) {
    const info = await stat(join(scratch, relPath));
    assert.equal(info.mode & 0o777, 0o555, `${relPath} must have mode 0555`);
  }

  const writableDirs = [
    'plugins/antigravity',
    'plugins/claude-code',
    'plugins/codex',
    'pi-prompts',
  ];
  for (const relPath of writableDirs) {
    const info = await stat(join(scratch, relPath));
    assert.ok(info.isDirectory(), `${relPath} must be a directory`);
    assert.equal(info.mode & 0o700, 0o700, `${relPath} must remain owner-rwx (0700 bits)`);
  }

  const secondBuild = await runCommand(
    process.execPath,
    [join(scratch, 'scripts/build-plugins.mjs'), '--root', scratch],
    { cwd: REPO_ROOT },
  );
  assertExitZero(secondBuild, 'second idempotent build-plugins.mjs --root');
});

test('Case 5: dual-mode launch-mcp.mjs and mtime auto-rebuild without stdout pollution', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'mcp-relay-launch-'));
  t.after(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  await mkdir(join(scratch, 'src'), { recursive: true });
  await mkdir(join(scratch, 'core'), { recursive: true });
  await mkdir(join(scratch, 'dist'), { recursive: true });
  await mkdir(join(scratch, 'scripts'), { recursive: true });
  await mkdir(join(scratch, 'plugins/antigravity/scripts'), { recursive: true });

  await writeFile(join(scratch, 'src/server.ts'), '// dummy server source\n', 'utf8');
  await writeFile(join(scratch, 'core/plugin.meta.json'), '{"name":"mcp-relay"}\n', 'utf8');

  const distServer = join(scratch, 'dist/server.mjs');
  await writeFile(distServer, "process.stdout.write(JSON.stringify({ version: 'old' }) + '\\n');\n", 'utf8');
  const past = new Date(Date.now() - 10_000);
  await utimes(distServer, past, past);

  const mockBuild = [
    "import { writeFileSync } from 'node:fs';",
    "import { fileURLToPath } from 'node:url';",
    "process.stdout.write('noisy build stdout line\\n');",
    "process.stderr.write('building...\\n');",
    "const out = fileURLToPath(new URL('../dist/server.mjs', import.meta.url));",
    "writeFileSync(out, \"process.stdout.write(JSON.stringify({ version: 'rebuilt', args: process.argv.slice(2) }) + '\\\\n');\\n\", 'utf8');",
    '',
  ].join('\n');
  await writeFile(join(scratch, 'scripts/build.mjs'), mockBuild, 'utf8');

  const launcherPath = join(scratch, 'plugins/antigravity/scripts/launch-mcp.mjs');
  await cp(repoPath('plugins/antigravity/scripts/launch-mcp.mjs'), launcherPath);

  const outsideWorkspace = join(scratch, 'workspace');
  await mkdir(outsideWorkspace, { recursive: true });

  const rebuildRun = await runCommand(process.execPath, [launcherPath, '--schema'], { cwd: outsideWorkspace });
  assertExitZero(rebuildRun, 'launch-mcp.mjs auto-rebuild');
  assert.deepEqual(
    JSON.parse(rebuildRun.stdout),
    { version: 'rebuilt', args: ['--schema'] },
    `Expected clean JSON stdout from rebuilt server, got: ${JSON.stringify(rebuildRun.stdout)}`,
  );
  assert.ok(
    rebuildRun.stderr.includes('noisy build stdout line'),
    `Expected build stdout redirected to stderr, got:\n${rebuildRun.stderr}`,
  );

  // Tier 1 standalone bundle takes precedence over repo dist/server.mjs
  await mkdir(join(scratch, 'plugins/antigravity/dist'), { recursive: true });
  await writeFile(
    join(scratch, 'plugins/antigravity/dist/server.mjs'),
    "process.stdout.write(JSON.stringify({ mode: 'standalone' }) + '\\n');\n",
    'utf8',
  );

  const standaloneRun = await runCommand(process.execPath, [launcherPath, '--schema'], { cwd: outsideWorkspace });
  assertExitZero(standaloneRun, 'standalone launch-mcp.mjs');
  assert.deepEqual(
    JSON.parse(standaloneRun.stdout),
    { mode: 'standalone' },
    `Expected standalone bundle output, got: ${JSON.stringify(standaloneRun.stdout)}`,
  );
});

test('Case 6: link-dev.mjs isolated --home link and unlink lifecycle', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'mcp-relay-home-'));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const agyPluginDir = join(home, '.gemini/config/plugins/mcp-relay');
  const agyEvidenceDir = join(agyPluginDir, 'relay-evidence/task-1');
  await mkdir(agyEvidenceDir, { recursive: true });
  await writeFile(join(agyEvidenceDir, 'manifest.json'), '{"ok":true}\n', 'utf8');
  await writeFile(join(agyPluginDir, 'README.md'), 'installed plugin\n', 'utf8');

  const claudePluginsDir = join(home, '.claude/plugins');
  await mkdir(claudePluginsDir, { recursive: true });
  const originalMarketplaceLocation = join(home, '.claude/plugins/marketplaces/mcp-relay');
  await writeFile(
    join(claudePluginsDir, 'known_marketplaces.json'),
    JSON.stringify(
      {
        'mcp-relay': {
          source: { source: 'github', repo: 'WeZZard/mcp-relay' },
          installLocation: originalMarketplaceLocation,
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  const originalInstallPath = join(home, '.claude/plugins/cache/mcp-relay/mcp-relay/0.24.0');
  await writeFile(
    join(claudePluginsDir, 'installed_plugins.json'),
    JSON.stringify(
      {
        'mcp-relay@mcp-relay': [
          {
            scope: 'user',
            installPath: originalInstallPath,
            version: '0.24.0',
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  await mkdir(join(home, '.codex'), { recursive: true });

  const piPkgDir = join(home, '.pi/agent/npm/node_modules/@wezzard/mcp-relay');
  await mkdir(piPkgDir, { recursive: true });
  await writeFile(join(piPkgDir, 'package.json'), '{"version":"0.24.0"}\n', 'utf8');

  const piMcpPath = join(home, '.pi/agent/mcp.json');
  await writeFile(
    piMcpPath,
    JSON.stringify(
      {
        mcpServers: {
          relay: {
            command: 'npx',
            args: ['-y', '@wezzard/mcp-relay@0.24.0'],
            exposure: 'direct',
            timeout: 3900,
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  // Link
  const linkResult = await runCommand(
    process.execPath,
    [repoPath('scripts/link-dev.mjs'), 'link', '--home', home],
    { cwd: REPO_ROOT },
  );
  assertExitZero(linkResult, 'link-dev.mjs link');

  const migratedEvidencePath = join(home, '.local/state/mcp-relay/evidence/task-1/manifest.json');
  assert.deepEqual(JSON.parse(await readFile(migratedEvidencePath, 'utf8')), { ok: true });

  const agyStatAfterLink = await lstat(agyPluginDir);
  assert.ok(agyStatAfterLink.isSymbolicLink(), 'Antigravity plugin dir must become a symlink');
  assert.equal(
    await realpath(agyPluginDir),
    await realpath(repoPath('plugins/antigravity')),
    'Antigravity symlink must resolve to repo plugins/antigravity',
  );

  const knownAfterLink = JSON.parse(
    await readFile(join(claudePluginsDir, 'known_marketplaces.json'), 'utf8'),
  ) as { 'mcp-relay': { source: { source?: string; path?: string } } };
  assert.equal(knownAfterLink['mcp-relay'].source.source, 'directory');
  assert.ok(knownAfterLink['mcp-relay'].source.path, 'known_marketplaces.json must include local directory path');
  assert.equal(
    await realpath(knownAfterLink['mcp-relay'].source.path),
    await realpath(REPO_ROOT),
  );

  const installedAfterLink = JSON.parse(
    await readFile(join(claudePluginsDir, 'installed_plugins.json'), 'utf8'),
  ) as { 'mcp-relay@mcp-relay': Array<{ installPath?: string }> };
  const linkedClaudePath = installedAfterLink['mcp-relay@mcp-relay'][0]?.installPath;
  assert.ok(linkedClaudePath, 'installed_plugins.json must include installPath');
  assert.equal(
    await realpath(linkedClaudePath),
    await realpath(repoPath('plugins/claude-code')),
  );

  const codexAgentPath = join(home, '.codex/agents/relay-operator.toml');
  const codexAgentStat = await lstat(codexAgentPath);
  assert.ok(codexAgentStat.isSymbolicLink(), 'Codex agent file must be symlinked');
  assert.equal(
    await realpath(codexAgentPath),
    await realpath(repoPath('plugins/codex/codex-agents/relay-operator.toml')),
  );

  const piPkgStatAfterLink = await lstat(piPkgDir);
  assert.ok(piPkgStatAfterLink.isSymbolicLink(), 'Pi npm package dir must become a symlink');
  assert.equal(await realpath(piPkgDir), await realpath(REPO_ROOT));

  const piMcpAfterLink = JSON.parse(await readFile(piMcpPath, 'utf8')) as {
    mcpServers: {
      relay: { command?: string; args?: string[]; exposure?: string; timeout?: number };
    };
  };
  assert.equal(piMcpAfterLink.mcpServers.relay.command, 'node');
  assert.ok(
    Array.isArray(piMcpAfterLink.mcpServers.relay.args) &&
      piMcpAfterLink.mcpServers.relay.args[0]?.endsWith('scripts/launch-mcp.mjs'),
    `Expected Pi relay args[0] to end with scripts/launch-mcp.mjs, got: ${JSON.stringify(piMcpAfterLink.mcpServers.relay.args)}`,
  );
  assert.equal(piMcpAfterLink.mcpServers.relay.exposure, 'direct');
  assert.equal(piMcpAfterLink.mcpServers.relay.timeout, 3900);

  // Unlink
  const unlinkResult = await runCommand(
    process.execPath,
    [repoPath('scripts/link-dev.mjs'), 'unlink', '--home', home],
    { cwd: REPO_ROOT },
  );
  assertExitZero(unlinkResult, 'link-dev.mjs unlink');

  assert.deepEqual(
    JSON.parse(await readFile(migratedEvidencePath, 'utf8')),
    { ok: true },
    'Evidence must remain intact in XDG state after unlink',
  );

  const agyStatAfterUnlink = await lstat(agyPluginDir);
  assert.ok(!agyStatAfterUnlink.isSymbolicLink(), 'Antigravity plugin dir must be restored from backup');
  const restoredReadme = await readFile(join(agyPluginDir, 'README.md'), 'utf8');
  assert.equal(restoredReadme, 'installed plugin\n');

  const knownAfterUnlink = JSON.parse(
    await readFile(join(claudePluginsDir, 'known_marketplaces.json'), 'utf8'),
  ) as { 'mcp-relay': { source: { source?: string; repo?: string } } };
  assert.equal(knownAfterUnlink['mcp-relay'].source.source, 'github');
  assert.equal(knownAfterUnlink['mcp-relay'].source.repo, 'WeZZard/mcp-relay');

  const installedAfterUnlink = JSON.parse(
    await readFile(join(claudePluginsDir, 'installed_plugins.json'), 'utf8'),
  ) as { 'mcp-relay@mcp-relay': Array<{ installPath?: string }> };
  assert.equal(installedAfterUnlink['mcp-relay@mcp-relay'][0]?.installPath, originalInstallPath);

  await assert.rejects(lstat(codexAgentPath), { code: 'ENOENT' });

  const piPkgStatAfterUnlink = await lstat(piPkgDir);
  assert.ok(!piPkgStatAfterUnlink.isSymbolicLink(), 'Pi package dir must not be a symlink after unlink');
  assert.ok(piPkgStatAfterUnlink.isDirectory(), 'Pi package dir must be restored as a real directory');
  assert.deepEqual(JSON.parse(await readFile(join(piPkgDir, 'package.json'), 'utf8')), { version: '0.24.0' });

  const piMcpAfterUnlink = JSON.parse(await readFile(piMcpPath, 'utf8')) as {
    mcpServers: {
      relay: { command?: string; args?: string[]; exposure?: string; timeout?: number };
    };
  };
  assert.equal(piMcpAfterUnlink.mcpServers.relay.command, 'npx');
  assert.deepEqual(piMcpAfterUnlink.mcpServers.relay.args, ['-y', '@wezzard/mcp-relay@0.24.0']);
  assert.equal(piMcpAfterUnlink.mcpServers.relay.exposure, 'direct');
  assert.equal(piMcpAfterUnlink.mcpServers.relay.timeout, 3900);
});
