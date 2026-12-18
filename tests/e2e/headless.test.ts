/**
 * End-to-end: headless Claude Code (`claude --print`) with this plugin loaded
 * from disk, driving the relay through the plugin's own MCP server against a
 * loopback stand-in for machine-service. What is checked is what happened on disk
 * and at the service, not what the model said. Needs the claude executable and a
 * credential named below; spends a few model turns per case. Run with
 * `npm run test:e2e`.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { verifyDeliveredPackage } from '../../src/package.js';
import { childEnvironment } from '../isolation.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PREFIX = 'mcp__plugin_mcp-relay_relay__';
const TOOL = /^mcp__(?:plugin_mcp-relay_)?relay__relay_[a-z_]+$/;
/** The plugin-scoped Claude Code name of one relay tool. */
const tool = (name: string) => PREFIX + name;
const STATUS = tool('relay_status');
const registryText = '# Test registry\n\n## Using VMs\n\n| Machine | OS | Task Name | Agent | Project | Start Date |\n| -- | -- | -- | -- | -- | -- |\n| foreign | linux | keep-me | another agent | /project | yesterday |\n\n## End\nUnrelated text.\n';
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
/**
 * The Claude Code under test and its credential are named, never found: the
 * executable at MCP_RELAY_TEST_CLAUDE, signed in by MCP_RELAY_TEST_ANTHROPIC_API_KEY
 * or MCP_RELAY_TEST_CLAUDE_CODE_OAUTH_TOKEN. Each run gets its own HOME and
 * CLAUDE_CONFIG_DIR, so the operator's settings, installed plugins (an
 * installed mcp-relay among them) and MCP servers do not load beside the
 * plugin from this checkout (DC-64).
 */
const claudeExecutable = process.env.MCP_RELAY_TEST_CLAUDE;
const credential: Record<string, string> = process.env.MCP_RELAY_TEST_ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.MCP_RELAY_TEST_ANTHROPIC_API_KEY }
  : process.env.MCP_RELAY_TEST_CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: process.env.MCP_RELAY_TEST_CLAUDE_CODE_OAUTH_TOKEN } : {};
const skip = !claudeExecutable || !isAbsolute(claudeExecutable) ? 'set MCP_RELAY_TEST_CLAUDE to the absolute path of the claude executable under test'
  : !Object.keys(credential).length ? 'set MCP_RELAY_TEST_ANTHROPIC_API_KEY or MCP_RELAY_TEST_CLAUDE_CODE_OAUTH_TOKEN: the run has its own configuration directory, so it has no stored sign-in'
  : false;

interface ToolUse { name: string; input: any }
interface ToolResult { text: string; isError: boolean }
interface Run { code: number | null; events: any[]; toolUses: ToolUse[]; toolResults: ToolResult[]; result?: any; stderr: string }

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mcp-relay-e2e-')));
  const project = join(root, 'project'); await mkdir(project);
  const registryPath = join(root, 'AGENTS.md'); await writeFile(registryPath, registryText);
  const infoFile = join(root, 'service.json');
  const service = spawn(process.execPath, [join(repo, 'node_modules', '.bin', 'tsx'), join(repo, 'tests', 'e2e', 'fixture-service.ts'), root, infoFile], { env: childEnvironment({ HOME: root }), stdio: ['ignore', 'inherit', 'inherit'] });
  t.after(async () => { service.kill('SIGTERM'); await new Promise(done => { service.on('close', done); setTimeout(done, 8000); }); await rm(root, { recursive: true, force: true }); });
  const deadline = Date.now() + 15000; let info: any;
  while (!info && Date.now() < deadline) { try { info = JSON.parse(await readFile(infoFile, 'utf8')); } catch { await sleep(50); } }
  assert.ok(info, 'fixture service did not start');
  const env = { MCP_RELAY_URL: info.url, MCP_RELAY_STATE_DIR: join(root, 'state'), MCP_RELAY_REGISTRY: registryPath, MCP_RELAY_SESSION: `e2e-${t.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}` };
  const requests = async () => (await readFile(join(root, 'requests.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  // The run's own home and Claude Code configuration: only the plugin under test loads.
  const home = join(root, 'home'), config = join(root, 'claude-config');
  await mkdir(home); await mkdir(config);
  return { root, project, registryPath, info, env, requests, owned: { HOME: home, CLAUDE_CONFIG_DIR: config } };
}

/** One headless run: the prompt on stdin, the plugin from this checkout, only the relay tools allowed, the service pointed at the fixture. */
function claude(f: { project: string; env: Record<string, string>; owned: Record<string, string> }, prompt: string, maxTurns = 40): Promise<Run> {
  const { project, env } = f;
  return new Promise((done, reject) => {
    const args = ['--print', '--plugin-dir', join(repo, 'plugins', 'claude-code'), '--model', 'sonnet', '--output-format', 'stream-json', '--verbose', '--max-turns', String(maxTurns),
      '--settings', JSON.stringify({ env }), '--allowedTools', `${PREFIX}*`];
    const child: ChildProcess = spawn(claudeExecutable!, args, { cwd: project, env: childEnvironment({ ...f.owned, ...credential, ...env }), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout!.on('data', data => { stdout += data; }); child.stderr!.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => {
      const events = stdout.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
      // Claude Code defers MCP tool schemas: the model first loads the relay tools
      // through its built-in ToolSearch. Only the relay tools' calls and their
      // results (paired by id) are what these cases judge.
      const toolUses: ToolUse[] = [], toolResults: ToolResult[] = [], names = new Map<string, string>();
      for (const event of events) {
        const content = event.message?.content;
        if (!Array.isArray(content)) continue;
        for (const block of content) {
          // A tool call whose arguments never parsed is recorded by Claude Code with
          // an __unparsedToolInput marker and never executed; the model then retries.
          if (block.type === 'tool_use' && block.input && typeof block.input === 'object' && '__unparsedToolInput' in block.input) continue;
          if (block.type === 'tool_use') { names.set(block.id, block.name); if (TOOL.test(block.name)) toolUses.push({ name: block.name, input: block.input }); }
          if (block.type === 'tool_result' && TOOL.test(names.get(block.tool_use_id) ?? '')) toolResults.push({ isError: block.is_error === true, text: typeof block.content === 'string' ? block.content : (block.content ?? []).map((c: any) => c.text ?? '').join('') });
        }
      }
      done({ code, events, toolUses, toolResults, result: events.find(e => e.type === 'result'), stderr });
    });
    child.stdin!.end(prompt);
  });
}

const stepJson = (value: unknown) => JSON.stringify(value);

test('status: the plugin loads, its tools carry the plugin-scoped names, and the server talks to the fixture service', { skip, timeout: 300_000 }, async t => {
  const f = await fixture(t);
  const run = await claude(f, 'Call the relay_status tool once, with no arguments, and reply with exactly the JSON it returned and nothing else.', 4);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.toolUses.length >= 1, `no relay tool call in ${JSON.stringify(run.result)}`);
  assert.equal(run.toolUses[0]!.name, STATUS, 'the tool carries the plugin-scoped name');
  const status = JSON.parse(run.toolResults[0]!.text);
  assert.equal(status.active, false);
  assert.equal(status.service, f.info.url, 'the server must be pointed at the fixture, never a real machine-service');
  assert.equal(status.evidenceDir, join(f.root, 'state', 'evidence'));
});

test('refusal: an invalid relay call is an error result from the strict contract, reported without a crash', { skip, timeout: 300_000 }, async t => {
  const f = await fixture(t);
  // relay_script with inline: true takes code; one without it is refused by the strict contract (DC-23).
  const run = await claude(f, `Call the relay_script tool exactly once with the arguments ${stepJson({ guest: 'nowhere-1', language: 'python', inline: true })}. It will fail; that is expected. Reply with the error text you received and nothing else. Do not retry.`, 4);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.toolUses.length, 1); assert.equal(run.toolUses[0]!.name, tool('relay_script'));
  assert.equal(run.toolResults[0]!.isError, true);
  assert.match(run.toolResults[0]!.text, /Invalid relay input/);
  assert.deepEqual(await f.requests(), [], 'invalid input never reaches the service');
});

test('lifecycle: acquire, stage, run one shell script and one inline JavaScript script, finish; the verified package and the artifact land in the project and the lease is released', { skip, timeout: 600_000 }, async t => {
  const f = await fixture(t);
  const steps: Array<[string, unknown]> = [
    ['relay_acquire', { label: 'e2e-exec', image: 'ubuntu2404', extractions: [{ path: 'artifact.txt', name: 'artifact' }] }],
    // relay_acquire names the guest after its task and a counter (DC-20).
    ['relay_stage', { guest: 'e2e-exec-1', nodePath: f.info.node, cuaDriver: f.info.driver }],
    ['relay_script', { guest: 'e2e-exec-1', reason: 'End-to-end fixture run; no real desktop is touched', language: 'shell', inline: true, code: "printf 'headless package' > artifact.txt", step: { id: 'write', title: 'Write the artifact', expected: 'artifact.txt exists in the workspace', inputMode: 'ordinary' }, snapshots: { afterIntervalMs: 0 } }],
    ['relay_script', { guest: 'e2e-exec-1', reason: 'End-to-end fixture run; no real desktop is touched', language: 'javascript', inline: true, code: "require('fs').appendFileSync('artifact.txt',' and script')", snapshots: { afterIntervalMs: 0 } }],
    ['relay_finish', { guest: 'e2e-exec-1' }],
  ];
  const prompt = `You are exercising the relay plugin against a fixture service. Make exactly these ${steps.length} tool calls, in this order, one at a time, passing each JSON object as the arguments verbatim:\n${steps.map(([name, args], i) => `${i + 1}. ${name} with ${stepJson(args)}`).join('\n')}\nDo not call any other tool and do not change the arguments. When the last call has returned, reply with the single word DONE.`;
  const run = await claude(f, prompt, 14);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.toolUses.map(u => u.name), steps.map(([name]) => tool(name)), JSON.stringify(run.toolUses));
  for (const result of run.toolResults) assert.equal(result.isError, false, result.text);
  const evidenceBase = join(f.root, 'state', 'evidence');
  const packages = (await readdir(evidenceBase)).filter(name => name.startsWith('relay-e2e-exec-') && !name.includes('.'));
  assert.equal(packages.length, 1, 'one evidence package');
  const dir = join(evidenceBase, packages[0]!);
  const verified = await verifyDeliveredPackage(dir);
  assert.equal(verified.deliveryVerified, true, JSON.stringify(verified));
  assert.equal(verified.execution, 'passed');
  const batches = await readdir(join(dir, 'extractions'));
  assert.equal(await readFile(join(dir, 'extractions', batches[0]!, 'artifact.txt'), 'utf8'), 'headless package and script');
  assert.equal(verified.extractions?.[0]?.name, 'artifact');
  const requests = await f.requests();
  assert.ok(requests.some(r => r.path === '/acquire'));
  assert.equal(requests.find(r => r.path.endsWith('/release'))?.body.reason, 'finished');
  assert.equal(await readFile(f.registryPath, 'utf8'), registryText, 'the registry row was added and removed again');
  const lifecycle = JSON.parse(await readFile(`${dir}.lifecycle.json`, 'utf8'));
  assert.equal(lifecycle.released, true);
});

test('abandoned lease: a session that acquires and stops without finishing keeps its VM; renewal pauses and the lease waits for an explicit release or the service TTL', { skip, timeout: 600_000 }, async t => {
  const f = await fixture(t);
  const prompt = `This is a cleanup test. Make exactly one relay_acquire tool call with the arguments ${stepJson({ label: 'e2e-abandon', image: 'ubuntu2404', extractions: [] })}. Then reply with the single word DONE. Do not call finish, release or any other tool: the test is checking what happens when a session ends with a lease still held.`;
  const run = await claude(f, prompt, 4);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.toolUses.map(u => u.name), [tool('relay_acquire')], JSON.stringify(run.toolUses));
  assert.equal(run.toolResults[0]!.isError, false, run.toolResults[0]!.text);
  // The session ended when claude exited; the server paused renewal and detached rather than destroying the VM.
  await sleep(2000);
  const requests = await f.requests();
  assert.ok(requests.some(r => r.path === '/acquire'));
  assert.equal(requests.find(r => r.path.endsWith('/release')), undefined, 'session end must not release: the VM is retained for an explicit finish or release, and the machine-service TTL is the backstop');
  const evidenceBase = join(f.root, 'state', 'evidence');
  const entries = await readdir(evidenceBase);
  const purpose = entries.find(name => name.startsWith('relay-e2e-abandon-') && !name.includes('.'));
  assert.ok(purpose, entries.join(','));
  const events = await Promise.all((await readdir(join(evidenceBase, purpose!, 'host', 'events'))).map(async name => JSON.parse(await readFile(join(evidenceBase, purpose!, 'host', 'events', name), 'utf8'))));
  const paused = events.find(event => event.kind === 'renewal-paused');
  assert.ok(paused, JSON.stringify(events.map(event => event.kind)));
  assert.match(paused.details.reason, /session/i);
  assert.equal(typeof paused.details.expiresAt, 'number');
  assert.notEqual(await readFile(f.registryPath, 'utf8'), registryText, 'ownership stays registered until the lease is finished or released');
  assert.match(await readFile(f.registryPath, 'utf8'), new RegExp(purpose!));
});
