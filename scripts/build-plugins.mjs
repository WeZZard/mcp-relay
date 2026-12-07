#!/usr/bin/env node
/**
 * Deterministic multi-host plugin generator for mcp-relay (DC-100).
 *
 * Single source of truth:
 *   - package.json (sole version source)
 *   - core/plugin.meta.json
 *   - core/assets/{logo.svg,icon.png}
 *   - core/agents/relay-operator.md
 *   - core/commands/*.md
 *   - core/adapters/{antigravity,claude-code,codex,pi}.json
 *
 * Outputs:
 *   - plugins/antigravity/
 *   - plugins/claude-code/ + .claude-plugin/marketplace.json
 *   - plugins/codex/ + .agents/plugins/marketplace.json
 *   - pi-mcp.json + pi-prompts/
 *
 * Usage:
 *   node scripts/build-plugins.mjs [--root <dir>]
 *   node scripts/build-plugins.mjs --check [--root <dir>]
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const OWNED_DIRS = [
  'plugins/antigravity',
  'plugins/claude-code',
  'plugins/codex',
  'pi-prompts',
];

export const COMMAND_DIRS = {
  pi: 'pi-prompts',
  claude: 'plugins/claude-code/commands',
};

export const piCommandName = name => `mcp-relay-${name}`;

const json = value => JSON.stringify(value, null, 2) + '\n';

function parseFrontmatterFile(raw, sourcePath) {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) throw new Error(`${sourcePath}: missing YAML frontmatter block`);
  const [, fmText, bodyRaw] = match;
  const meta = {};
  for (const line of fmText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon < 0) throw new Error(`${sourcePath}: invalid frontmatter line "${line}"`);
    const key = line.slice(0, colon).trim();
    const rawValue = line.slice(colon + 1).trim();
    if (rawValue.startsWith('"') && rawValue.endsWith('"')) {
      meta[key] = JSON.parse(rawValue);
    } else if (rawValue.startsWith("'") && rawValue.endsWith("'")) {
      meta[key] = rawValue.slice(1, -1).replace(/''/g, "'");
    } else {
      meta[key] = rawValue;
    }
  }
  return { meta, body: bodyRaw.trim() };
}

export function loadCommands(root = DEFAULT_ROOT) {
  const dir = join(root, 'core', 'commands');
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter(name => name.endsWith('.md')).sort();
  return names.map(name => {
    const relPath = `core/commands/${name}`;
    const { meta, body } = parseFrontmatterFile(readFileSync(join(dir, name), 'utf8'), relPath);
    return {
      sourcePath: relPath,
      name: meta.name,
      skillName: meta.skillName ?? `relay-${meta.name}`,
      displayName: meta.displayName ?? meta.name,
      shortDescription: meta.shortDescription ?? meta.description,
      defaultPrompt: meta.defaultPrompt ?? meta.description,
      tool: meta.tool,
      description: meta.description,
      argumentHint: meta.argumentHint,
      skillDescription: meta.skillDescription ?? meta.description,
      skillHeading: meta.skillHeading ?? meta.displayName ?? meta.name,
      body,
    };
  });
}

export const COMMANDS = existsSync(join(DEFAULT_ROOT, 'core', 'commands')) ? loadCommands(DEFAULT_ROOT) : [];

function renderLaunchMcpScript(version) {
  return `#!/usr/bin/env node
// Generated from core/plugin.meta.json — edit scripts/build-plugins.mjs instead.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FALLBACK_PACKAGE = ${JSON.stringify(`@wezzard/mcp-relay@${version}`)};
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
    process.stderr.write(\`launch-mcp: failed to start \${command}: \${error.message}\\n\`);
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
          process.stderr.write(\`launch-mcp: rebuild failed and \${repoServer} is missing: \${error.message}\\n\`);
          process.exit(1);
        }
        process.stderr.write(\`launch-mcp: rebuild failed (\${error.message}); using existing dist/server.mjs\\n\`);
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
`;
}

function renderMarkdownCommand(command) {
  return [
    '---',
    `# Generated from ${command.sourcePath} — edit core/ instead.`,
    `description: ${JSON.stringify(command.description)}`,
    ...(command.argumentHint ? [`argument-hint: ${JSON.stringify(command.argumentHint)}`] : []),
    '---',
    command.body,
    '',
  ].join('\n');
}

function renderSkillMarkdown(command) {
  return [
    '---',
    `# Generated from ${command.sourcePath} — edit core/ instead.`,
    `name: ${command.skillName}`,
    `description: ${JSON.stringify(command.skillDescription)}`,
    '---',
    '',
    `# ${command.skillHeading}`,
    '',
    command.body,
    '',
  ].join('\n');
}

function renderOpenAiSkillYaml(command) {
  return [
    `# Generated from ${command.sourcePath} — edit core/ instead.`,
    'interface:',
    `  display_name: ${JSON.stringify(command.displayName)}`,
    `  short_description: ${JSON.stringify(command.shortDescription)}`,
    `  default_prompt: ${JSON.stringify(command.defaultPrompt)}`,
    '',
  ].join('\n');
}

function renderAntigravityAgent(meta, adapter, body) {
  const agentMeta = meta.agents['relay-operator'];
  const tools = [
    ...meta.tools.map(name => `${adapter.agent.toolPrefix}${name}`),
    ...(adapter.agent.extraTools ?? []),
  ];
  return [
    '---',
    '# Generated from core/agents/relay-operator.md — edit core/ instead.',
    `name: ${agentMeta.name}`,
    `description: ${JSON.stringify(agentMeta.description)}`,
    `model: ${adapter.agent.model}`,
    `subagent: ${adapter.agent.subagent}`,
    `inheritMcp: ${adapter.agent.inheritMcp}`,
    'tools:',
    ...tools.map(tool => `  - ${tool}`),
    '---',
    '',
    body,
    '',
  ].join('\n');
}

function renderClaudeAgent(meta, adapter, body) {
  const agentMeta = meta.agents['relay-operator'];
  const tools = [
    ...meta.tools.map(name => `${adapter.agent.toolPrefix}${name}`),
    ...(adapter.agent.extraTools ?? []),
  ].join(', ');
  return [
    '---',
    '# Generated from core/agents/relay-operator.md — edit core/ instead.',
    `name: ${agentMeta.name}`,
    `description: ${JSON.stringify(agentMeta.description)}`,
    `tools: ${tools}`,
    `model: ${adapter.agent.model}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
}

function renderCodexAgentToml(meta, adapter, body) {
  const agentMeta = meta.agents['relay-operator'];
  if (body.includes('"""')) {
    throw new Error('core/agents/relay-operator.md cannot contain triple double-quotes (""")');
  }
  return [
    '# Generated from core/agents/relay-operator.md — edit core/ instead.',
    `name = ${JSON.stringify(agentMeta.name)}`,
    `description = ${JSON.stringify(agentMeta.description)}`,
    `model_reasoning_effort = ${JSON.stringify(adapter.agent.modelReasoningEffort)}`,
    `sandbox_mode = ${JSON.stringify(adapter.agent.sandboxMode)}`,
    'developer_instructions = """',
    body,
    '"""',
    '',
  ].join('\n');
}

/**
 * Renders every generated plugin file in memory, keyed by POSIX path relative to root.
 * @returns {Map<string, { content: Buffer, executable: boolean }>}
 */
export function renderPluginFiles({ root = DEFAULT_ROOT } = {}) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const meta = JSON.parse(readFileSync(join(root, 'core', 'plugin.meta.json'), 'utf8'));
  const logoSvg = readFileSync(join(root, 'core', 'assets', 'logo.svg'));
  const iconPng = readFileSync(join(root, 'core', 'assets', 'icon.png'));
  const agentBody = readFileSync(join(root, 'core', 'agents', 'relay-operator.md'), 'utf8').trim();
  const commands = loadCommands(root);

  const agyAdapter = JSON.parse(readFileSync(join(root, 'core', 'adapters', 'antigravity.json'), 'utf8'));
  const claudeAdapter = JSON.parse(readFileSync(join(root, 'core', 'adapters', 'claude-code.json'), 'utf8'));
  const codexAdapter = JSON.parse(readFileSync(join(root, 'core', 'adapters', 'codex.json'), 'utf8'));
  const piAdapter = JSON.parse(readFileSync(join(root, 'core', 'adapters', 'pi.json'), 'utf8'));

  const files = new Map();
  const put = (relPath, content, executable = false) => {
    files.set(relPath, {
      content: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'),
      executable,
    });
  };

  const launcherSource = renderLaunchMcpScript(version);

  // 1. Antigravity (plugins/antigravity/)
  const agyRoot = agyAdapter.outputDir;
  put(`${agyRoot}/${agyAdapter.manifestPath}`, json({
    name: meta.name,
    displayName: meta.displayName,
    version,
    description: meta.description,
    logo: 'assets/logo.svg',
    author: meta.author,
    homepage: meta.homepage,
    repository: meta.repository,
    license: meta.license,
    keywords: meta.keywords,
    suggestedPrompts: meta.suggestedPrompts,
  }));
  put(`${agyRoot}/assets/logo.svg`, logoSvg);
  put(`${agyRoot}/assets/icon.png`, iconPng);
  put(`${agyRoot}/${agyAdapter.agent.path}`, renderAntigravityAgent(meta, agyAdapter, agentBody));
  for (const command of commands) {
    put(`${agyRoot}/skills/${command.skillName}/SKILL.md`, renderSkillMarkdown(command));
  }
  put(`${agyRoot}/${agyAdapter.mcpConfigPath}`, json({
    mcpServers: {
      relay: {
        command: 'node',
        args: [`${agyAdapter.pluginRootVar}/scripts/launch-mcp.mjs`],
      },
    },
  }));
  put(`${agyRoot}/scripts/launch-mcp.mjs`, launcherSource, true);

  // 2. Claude Code (plugins/claude-code/ + root .claude-plugin/marketplace.json)
  const claudeRoot = claudeAdapter.outputDir;
  put(`${claudeRoot}/${claudeAdapter.manifestPath}`, json({
    name: meta.name,
    version,
    description: meta.description,
    author: meta.author,
    homepage: meta.homepage,
    repository: meta.repository,
    license: meta.license,
    keywords: meta.keywords,
  }));
  put(`${claudeRoot}/assets/logo.svg`, logoSvg);
  put(`${claudeRoot}/assets/icon.png`, iconPng);
  put(`${claudeRoot}/${claudeAdapter.agent.path}`, renderClaudeAgent(meta, claudeAdapter, agentBody));
  for (const command of commands) {
    put(`${claudeRoot}/commands/${command.name}.md`, renderMarkdownCommand(command));
  }
  put(`${claudeRoot}/${claudeAdapter.mcpConfigPath}`, json({
    mcpServers: {
      relay: {
        type: 'stdio',
        command: 'node',
        args: [`${claudeAdapter.pluginRootVar}/scripts/launch-mcp.mjs`],
      },
    },
  }));
  put(`${claudeRoot}/scripts/launch-mcp.mjs`, launcherSource, true);
  put(claudeAdapter.marketplacePath, json({
    name: meta.name,
    description: claudeAdapter.marketplaceDescription,
    owner: { name: meta.author.name },
    plugins: [
      {
        name: meta.name,
        source: `./${claudeRoot}`,
        description: meta.marketplaceDescription,
      },
    ],
  }));

  // 3. OpenAI Codex (plugins/codex/ + root .agents/plugins/marketplace.json)
  const codexRoot = codexAdapter.outputDir;
  put(`${codexRoot}/${codexAdapter.manifestPath}`, json({
    name: meta.name,
    version,
    description: meta.description,
    author: meta.author,
    homepage: meta.homepage,
    repository: meta.repository,
    license: meta.license,
    keywords: meta.keywords,
    skills: './skills/',
    interface: {
      displayName: meta.displayName,
      shortDescription: meta.shortDescription,
      longDescription: meta.description,
      developerName: meta.author.name,
      category: meta.category,
      capabilities: meta.capabilities,
      websiteURL: meta.homepage,
      defaultPrompt: meta.suggestedPrompts,
      brandColor: meta.brandColor,
      composerIcon: './assets/logo.svg',
      logo: './assets/icon.png',
    },
  }));
  put(`${codexRoot}/assets/logo.svg`, logoSvg);
  put(`${codexRoot}/assets/icon.png`, iconPng);
  put(`${codexRoot}/${codexAdapter.mcpConfigPath}`, json({
    mcpServers: {
      relay: {
        command: 'npx',
        args: ['-y', `@wezzard/mcp-relay@${version}`],
      },
    },
  }));
  for (const command of commands) {
    put(`${codexRoot}/skills/${command.skillName}/SKILL.md`, renderSkillMarkdown(command));
    put(`${codexRoot}/skills/${command.skillName}/agents/openai.yaml`, renderOpenAiSkillYaml(command));
  }
  put(`${codexRoot}/${codexAdapter.agent.path}`, renderCodexAgentToml(meta, codexAdapter, agentBody));
  put(codexAdapter.marketplacePath, json({
    name: meta.name,
    interface: {
      displayName: meta.displayName,
    },
    plugins: [
      {
        name: meta.name,
        source: {
          source: 'local',
          path: `./${codexRoot}`,
        },
        policy: {
          installation: 'AVAILABLE',
          authentication: 'ON_INSTALL',
        },
        category: meta.category,
      },
    ],
  }));

  // 4. Pi & npm (pi-mcp.json + pi-prompts/)
  put(piAdapter.mcpConfigPath, JSON.stringify({
    mcpServers: {
      relay: {
        command: 'npx',
        args: ['-y', `@wezzard/mcp-relay@${version}`],
        ...piAdapter.mcpOptions,
      },
    },
  }) + '\n');
  for (const command of commands) {
    put(`${piAdapter.promptsDir}/${piAdapter.promptPrefix}${command.name}.md`, renderMarkdownCommand(command));
  }

  return files;
}

function unlockRecursive(targetPath) {
  if (!existsSync(targetPath)) return;
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    chmodSync(targetPath, 0o755);
    for (const entry of readdirSync(targetPath)) {
      unlockRecursive(join(targetPath, entry));
    }
  } else {
    chmodSync(targetPath, 0o644);
  }
}

function listFilesRecursive(baseDir, prefix) {
  const out = [];
  if (!existsSync(baseDir)) return out;
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    const rel = `${prefix}/${entry.name}`;
    const full = join(baseDir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, rel));
    else out.push(rel);
  }
  return out;
}

export function buildPlugins({ root = DEFAULT_ROOT } = {}) {
  const rendered = renderPluginFiles({ root });

  // Unlock and clear owned generated directories so removed/renamed files leave nothing stale.
  for (const dir of OWNED_DIRS) {
    const absDir = join(root, dir);
    unlockRecursive(absDir);
    rmSync(absDir, { recursive: true, force: true });
  }

  // Unlock standalone generated files outside OWNED_DIRS before overwriting.
  for (const relPath of rendered.keys()) {
    const absPath = join(root, relPath);
    if (existsSync(absPath)) unlockRecursive(absPath);
  }

  // Write generated files and enforce read-only file permissions (0444 regular, 0555 executable; 0755 dirs).
  const createdDirs = new Set();
  for (const [relPath, { content, executable }] of rendered.entries()) {
    const absPath = join(root, relPath);
    const parent = dirname(absPath);
    if (!createdDirs.has(parent)) {
      mkdirSync(parent, { recursive: true, mode: 0o755 });
      chmodSync(parent, 0o755);
      createdDirs.add(parent);
    }
    writeFileSync(absPath, content);
    chmodSync(absPath, executable ? 0o555 : 0o444);
  }

  // Ensure every owned directory root is explicitly 0755.
  for (const dir of OWNED_DIRS) {
    const absDir = join(root, dir);
    if (existsSync(absDir)) chmodSync(absDir, 0o755);
  }

  return rendered;
}

export function checkPlugins({ root = DEFAULT_ROOT } = {}) {
  const rendered = renderPluginFiles({ root });
  const diffs = [];

  for (const [relPath, { content }] of rendered.entries()) {
    const absPath = join(root, relPath);
    if (!existsSync(absPath)) {
      diffs.push(`MISSING: ${relPath}`);
      continue;
    }
    const actual = readFileSync(absPath);
    if (!actual.equals(content)) {
      diffs.push(`DRIFT: ${relPath}`);
    }
  }

  for (const dir of OWNED_DIRS) {
    for (const relPath of listFilesRecursive(join(root, dir), dir)) {
      if (!rendered.has(relPath)) {
        diffs.push(`EXTRA: ${relPath}`);
      }
    }
  }

  return { ok: diffs.length === 0, diffs };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let checkMode = false;
  let root = DEFAULT_ROOT;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check') checkMode = true;
    else if (args[i] === '--root' && args[i + 1]) root = resolve(args[++i]);
    else {
      console.error(`build-plugins: unknown argument "${args[i]}"`);
      process.exit(2);
    }
  }

  if (checkMode) {
    const { ok, diffs } = checkPlugins({ root });
    if (!ok) {
      for (const line of diffs) console.error(line);
      console.error('build-plugins: generated plugin files are out of sync; run `npm run build`');
      process.exit(1);
    }
  } else {
    const rendered = buildPlugins({ root });
    console.error(`build-plugins: generated ${rendered.size} files from core/`);
  }
}
