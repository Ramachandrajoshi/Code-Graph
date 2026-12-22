/**
 * Agent integration tests.
 *
 * `init` writes into files a developer owns — their editor config and their
 * instructions files. The bar is therefore higher than "it works": it must
 * never clobber, never duplicate on re-run, never damage a file it cannot
 * parse, and never leave an agent told to use tools it was not given.
 *
 * The per-agent config shapes are also pinned here. They differ in ways that
 * fail silently: VS Code uses `servers` rather than `mcpServers`, and opencode
 * takes a single `command` array rather than `command` + `args`. Writing the
 * wrong shape produces a config the agent parses happily and ignores.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  AGENTS, AGENT_IDS, selectAgents, registerMcp, writeInstructions,
  instructionFilesFor, instructionBlock, writeClaudeSettings, launchCommand,
} from '../src/agents.js';

const require = createRequire(import.meta.url);
const skip = (() => {
  try { require.resolve('tree-sitter-wasms/package.json'); return false; }
  catch { return true; }
})();
const opts = { skip };

const BIN = fileURLToPath(new URL('../bin/cgraph.js', import.meta.url));

function makeRepo(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cgraph-agent-'));
  const base = {
    'package.json': '{"name":"demo"}',
    'src/db.js': 'export function findUser(id) { return id; }\n',
    'src/app.js': "import { findUser } from './db';\nexport function handleLogin(e) { return findUser(e); }\n",
    ...files,
  };
  for (const [rel, content] of Object.entries(base)) {
    const abs = path.join(root, rel.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

function init(root, extra = []) {
  return execFileSync(process.execPath, [BIN, 'init', '--root', root, '--quiet', ...extra], {
    encoding: 'utf8', cwd: root,
    env: { ...process.env, NO_COLOR: '1', CGRAPH_HOME: path.join(root, '.cache') },
  });
}

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const readJson = (root, rel) => JSON.parse(read(root, rel));
const cleanup = (root) => fs.rmSync(root, { recursive: true, force: true });

// ---------------------------------------------------------------- selection

test('every agent declares a complete definition', () => {
  for (const id of AGENT_IDS) {
    const a = AGENTS[id];
    assert.ok(a.label, `${id} needs a label`);
    assert.ok(a.mcp?.file && a.mcp?.key && a.mcp?.shape, `${id} needs an mcp spec`);
    assert.ok(a.instructions, `${id} needs an instructions file`);
    assert.equal(typeof a.detect, 'function', `${id} needs a detect()`);
  }
});

test('autodetect always includes Claude Code as the portable default', () => {
  const root = makeRepo();
  try {
    const { ids, explicit } = selectAgents(root, undefined);
    assert.ok(ids.includes('claude'));
    assert.equal(explicit, false);
  } finally { cleanup(root); }
});

test('autodetect finds agents by their marker files', () => {
  const root = makeRepo({ '.cursor/settings.json': '{}', 'opencode.json': '{}' });
  try {
    const { ids } = selectAgents(root, undefined);
    assert.ok(ids.includes('cursor'));
    assert.ok(ids.includes('opencode'));
  } finally { cleanup(root); }
});

test('an explicit selection is marked explicit', () => {
  const root = makeRepo();
  try {
    assert.deepEqual(selectAgents(root, 'copilot,opencode'), {
      ids: ['copilot', 'opencode'], explicit: true,
    });
    assert.equal(selectAgents(root, 'all').ids.length, AGENT_IDS.length);
    assert.deepEqual(selectAgents(root, 'none').ids, []);
  } finally { cleanup(root); }
});

test('an unknown agent name fails with the known list', () => {
  const root = makeRepo();
  try {
    assert.throws(() => selectAgents(root, 'emacs'), /Unknown agent: emacs/);
    assert.throws(() => selectAgents(root, 'emacs'), /claude/);
  } finally { cleanup(root); }
});

// ---------------------------------------------------------------- MCP shapes

test('Claude Code gets mcpServers with command and args', () => {
  const root = makeRepo();
  try {
    registerMcp(root, 'claude', { launch: ['cgraph'] });
    const entry = readJson(root, '.mcp.json').mcpServers.cgraph;
    assert.equal(entry.command, 'cgraph');
    assert.deepEqual(entry.args.slice(0, 2), ['serve', '--root']);
  } finally { cleanup(root); }
});

test('VS Code / Copilot uses the "servers" key, not "mcpServers"', () => {
  // The wrong key parses fine and registers nothing at all.
  const root = makeRepo({ '.vscode/settings.json': '{}' });
  try {
    registerMcp(root, 'copilot');
    const json = readJson(root, '.vscode/mcp.json');
    assert.ok(json.servers?.cgraph, 'must be under "servers"');
    assert.equal(json.mcpServers, undefined);
  } finally { cleanup(root); }
});

test('opencode gets a command array and type: local', () => {
  // opencode takes one flat command array; command+args is silently ignored.
  const root = makeRepo({ 'opencode.json': '{}' });
  try {
    registerMcp(root, 'opencode', { launch: ['cgraph'] });
    const entry = readJson(root, 'opencode.json').mcp.cgraph;
    assert.equal(entry.type, 'local');
    assert.ok(Array.isArray(entry.command), 'command must be an array');
    assert.equal(entry.command[0], 'cgraph');
    assert.equal(entry.enabled, true);
    assert.equal(entry.args, undefined, 'opencode has no args field');
  } finally { cleanup(root); }
});

test('the server entry pins --root', () => {
  // Agents launch MCP servers with an unpredictable working directory; without
  // an explicit root the server resolves whatever index is nearest to that.
  const root = makeRepo();
  try {
    registerMcp(root, 'claude');
    const args = readJson(root, '.mcp.json').mcpServers.cgraph.args;
    assert.ok(args.includes('--root'));
    assert.ok(args[args.indexOf('--root') + 1].length > 0);
  } finally { cleanup(root); }
});

// ---------------------------------------------------------------- launch command
//
// Every case here is a way the server used to fail with nothing but "connection
// closed" in the agent: the entry named a bare `cgraph` the agent could not
// start. None of them shows up in a test that only checks the JSON shape.

test('without cgraph on PATH the entry launches node by absolute path', () => {
  // Run from a checkout or through npx, there is no global `cgraph` for the
  // agent to find. The entry must still start.
  const launch = launchCommand({ onPath: false, execPath: '/usr/bin/node', binPath: '/opt/cgraph/bin/cgraph.js' });
  assert.deepEqual(launch, ['/usr/bin/node', '/opt/cgraph/bin/cgraph.js']);

  const root = makeRepo();
  try {
    registerMcp(root, 'claude', { launch });
    const entry = readJson(root, '.mcp.json').mcpServers.cgraph;
    assert.equal(entry.command, '/usr/bin/node');
    assert.deepEqual(entry.args.slice(0, 3), ['/opt/cgraph/bin/cgraph.js', 'serve', '--root']);
  } finally { cleanup(root); }
});

test('the default launch command points at a script that exists', () => {
  // Whatever this machine resolves to, the fallback must name the real entry
  // point — a path that drifted from bin/ would fail only in production.
  const [, script] = launchCommand({ onPath: false });
  assert.ok(fs.existsSync(script), `${script} should exist`);
  assert.ok(!script.includes('\\'), 'forward slashes, so the JSON needs no escaping');
});

test('on Windows a PATH install goes through cmd /c', () => {
  // The global command is a .cmd shim there, and a process spawned without a
  // shell cannot execute one.
  assert.deepEqual(launchCommand({ onPath: true, platform: 'win32' }), ['cmd', '/c', 'cgraph']);
  assert.deepEqual(launchCommand({ onPath: true, platform: 'linux' }), ['cgraph']);
});

test('opencode gets the fallback as one flat array', () => {
  const root = makeRepo({ 'opencode.json': '{}' });
  try {
    registerMcp(root, 'opencode', { launch: ['/usr/bin/node', '/opt/cgraph/bin/cgraph.js'] });
    const entry = readJson(root, 'opencode.json').mcp.cgraph;
    assert.deepEqual(entry.command.slice(0, 4), ['/usr/bin/node', '/opt/cgraph/bin/cgraph.js', 'serve', '--root']);
  } finally { cleanup(root); }
});

test('a stock entry that cannot launch is repaired; a custom one is not', () => {
  // The entry an older version wrote is ours to fix. Anything else is the
  // user's, however broken it looks from here.
  const launch = ['/usr/bin/node', '/opt/cgraph/bin/cgraph.js'];
  const stock = makeRepo({
    '.mcp.json': JSON.stringify({ mcpServers: { cgraph: { command: 'cgraph', args: ['serve', '--root', '/old'] } } }),
  });
  try {
    assert.equal(registerMcp(stock, 'claude', { launch }).status, 'repaired');
    assert.equal(readJson(stock, '.mcp.json').mcpServers.cgraph.command, '/usr/bin/node');
    // Where `cgraph` does resolve, the same entry is fine and is left alone.
    assert.equal(registerMcp(stock, 'claude', { launch: ['cgraph'] }).status, 'exists');
  } finally { cleanup(stock); }

  const custom = makeRepo({
    '.mcp.json': JSON.stringify({ mcpServers: { cgraph: { command: 'cgraph', args: ['--verbose', 'serve'] } } }),
  });
  try {
    assert.equal(registerMcp(custom, 'claude', { launch }).status, 'exists');
    assert.deepEqual(readJson(custom, '.mcp.json').mcpServers.cgraph.args, ['--verbose', 'serve']);
  } finally { cleanup(custom); }
});

// ---------------------------------------------------------------- safety

test('an existing cgraph entry is never overwritten', () => {
  const root = makeRepo({
    '.mcp.json': JSON.stringify({ mcpServers: { cgraph: { command: 'my/custom/cgraph' } } }),
  });
  try {
    assert.equal(registerMcp(root, 'claude').status, 'exists');
    assert.equal(readJson(root, '.mcp.json').mcpServers.cgraph.command, 'my/custom/cgraph');
  } finally { cleanup(root); }
});

test('unrelated servers survive registration', () => {
  const root = makeRepo({
    '.mcp.json': JSON.stringify({ mcpServers: { other: { command: 'other-tool' } } }),
  });
  try {
    registerMcp(root, 'claude');
    const servers = readJson(root, '.mcp.json').mcpServers;
    assert.equal(servers.other.command, 'other-tool');
    assert.ok(servers.cgraph);
  } finally { cleanup(root); }
});

test('a config that is not valid JSON is left untouched', () => {
  const broken = '{ this is not json';
  const root = makeRepo({ '.mcp.json': broken });
  try {
    assert.equal(registerMcp(root, 'claude').status, 'unparseable');
    assert.equal(read(root, '.mcp.json'), broken);
  } finally { cleanup(root); }
});

test('a config with comments and trailing commas is still handled', () => {
  // Agent configs are hand-edited; JSON.parse alone would declare them broken
  // and silently skip registration.
  const root = makeRepo({
    '.vscode/mcp.json': '{\n  // my servers\n  "servers": {},\n}',
  });
  try {
    assert.equal(registerMcp(root, 'copilot').status, 'created');
    assert.ok(readJson(root, '.vscode/mcp.json').servers.cgraph);
  } finally { cleanup(root); }
});

test('autodetect does not create directories for unused agents', () => {
  const root = makeRepo();
  try {
    assert.equal(registerMcp(root, 'cursor', { explicit: false }).status, 'skipped');
    assert.ok(!fs.existsSync(path.join(root, '.cursor')));
  } finally { cleanup(root); }
});

test('an explicitly requested agent is set up even with no prior presence', () => {
  // Naming the agent IS the evidence; skipping it would be confusing.
  const root = makeRepo();
  try {
    assert.equal(registerMcp(root, 'cursor', { explicit: true }).status, 'created');
    assert.ok(readJson(root, '.cursor/mcp.json').mcpServers.cgraph);
  } finally { cleanup(root); }
});

// ---------------------------------------------------------------- Claude settings

test('writeClaudeSettings pre-approves the MCP server and its tools', () => {
  const root = makeRepo();
  try {
    const result = writeClaudeSettings(root);
    assert.equal(result.status, 'created');
    const json = readJson(root, '.claude/settings.json');
    assert.ok(json.enabledMcpjsonServers.includes('cgraph'));
    for (const tool of ['map', 'find']) {
      assert.ok(
        json.permissions.allow.includes(`mcp__cgraph__${tool}`),
        `should pre-approve mcp__cgraph__${tool}`
      );
    }
  } finally { cleanup(root); }
});

test('the pre-approval covers cgraph and nothing else', () => {
  // This file is checked in. A blanket enableAllProjectMcpServers would approve,
  // for every clone and with no prompt, any server a later commit adds to
  // .mcp.json — which is a command line. And a permission for a tool the server
  // does not expose is a grant waiting for something to claim it.
  const root = makeRepo();
  try {
    writeClaudeSettings(root);
    const json = readJson(root, '.claude/settings.json');
    assert.equal(json.enableAllProjectMcpServers, undefined, 'must not approve servers it did not register');
    assert.deepEqual(json.enabledMcpjsonServers, ['cgraph']);
    assert.deepEqual(json.permissions.allow.sort(), ['mcp__cgraph__find', 'mcp__cgraph__map']);
  } finally { cleanup(root); }
});

test('an explicit enableAllProjectMcpServers: false is left alone', () => {
  // The user turned this off on purpose; re-enabling it silently would be the
  // same kind of trust-destroying edit registerMcp avoids for a custom command.
  const root = makeRepo({
    '.claude/settings.json': JSON.stringify({ enableAllProjectMcpServers: false }),
  });
  try {
    writeClaudeSettings(root);
    assert.equal(readJson(root, '.claude/settings.json').enableAllProjectMcpServers, false);
  } finally { cleanup(root); }
});

test('existing permissions and servers survive alongside the new ones', () => {
  const root = makeRepo({
    '.claude/settings.json': JSON.stringify({
      enabledMcpjsonServers: ['other-server'],
      permissions: { allow: ['Bash(git status)'] },
    }),
  });
  try {
    writeClaudeSettings(root);
    const json = readJson(root, '.claude/settings.json');
    assert.ok(json.enabledMcpjsonServers.includes('other-server'));
    assert.ok(json.enabledMcpjsonServers.includes('cgraph'));
    assert.ok(json.permissions.allow.includes('Bash(git status)'));
    assert.ok(json.permissions.allow.includes('mcp__cgraph__map'));
  } finally { cleanup(root); }
});

test('a settings.json that is not valid JSON is left untouched', () => {
  const broken = '{ this is not json';
  const root = makeRepo({ '.claude/settings.json': broken });
  try {
    assert.equal(writeClaudeSettings(root).status, 'unparseable');
    assert.equal(read(root, '.claude/settings.json'), broken);
  } finally { cleanup(root); }
});

test('running writeClaudeSettings twice changes nothing the second time', () => {
  const root = makeRepo();
  try {
    writeClaudeSettings(root);
    const before = read(root, '.claude/settings.json');
    assert.equal(writeClaudeSettings(root).status, 'current');
    assert.equal(read(root, '.claude/settings.json'), before);
  } finally { cleanup(root); }
});

test('writeClaudeSettings scopes pre-approved tool names to a custom serverName', () => {
  // Pre-approving hardcoded mcp__cgraph__* when registered under a custom name
  // would leave the actual tools unapproved behind a permission prompt.
  const root = makeRepo();
  try {
    writeClaudeSettings(root, { serverName: 'mygraph' });
    const json = readJson(root, '.claude/settings.json');
    assert.deepEqual(json.enabledMcpjsonServers, ['mygraph']);
    assert.deepEqual(json.permissions.allow.sort(), ['mcp__mygraph__find', 'mcp__mygraph__map']);
  } finally { cleanup(root); }
});

// ---------------------------------------------------------------- instructions

test('the instruction block names the tools and the grep replacement', () => {
  const block = instructionBlock();
  for (const tool of ['map', 'find', 'read', 'graph', 'update', 'explore', 'impact']) {
    assert.match(block, new RegExp(`\\b${tool}\\b`), `should mention ${tool}`);
  }
  assert.match(block, /grep/, 'the behaviour being replaced must be named');
  assert.match(block, /glob/, 'glob reflex must also be named');
  assert.match(block, /inferred/i, 'inferred edges are the one thing that can mislead');
  assert.match(block, /MCP/, 'must anchor explicitly on MCP tools, not just CLI');
});

test('the instruction block stays small enough to sit in every session', async () => {
  // It is loaded into the agent's context for the whole session, so it is under
  // the same token discipline as tool output.
  const { estimate } = await import('../src/core/tokens.js');
  const tokens = estimate(instructionBlock());
  assert.ok(tokens < 400, `instruction block costs ${tokens} tokens; budget is 400`);
});

test('instructions are created when the file is absent', () => {
  const root = makeRepo();
  try {
    assert.equal(writeInstructions(root, 'CLAUDE.md').status, 'created');
    assert.match(read(root, 'CLAUDE.md'), /cgraph:start/);
  } finally { cleanup(root); }
});

test('existing instructions content is preserved', () => {
  const root = makeRepo({ 'CLAUDE.md': '# My Project\n\nHouse rules here.\n' });
  try {
    assert.equal(writeInstructions(root, 'CLAUDE.md').status, 'appended');
    const text = read(root, 'CLAUDE.md');
    assert.match(text, /House rules here/, "the user's own content must survive");
    assert.match(text, /cgraph:start/);
  } finally { cleanup(root); }
});

test('re-writing updates in place instead of appending a second copy', () => {
  const root = makeRepo({ 'CLAUDE.md': '# Mine\n' });
  try {
    writeInstructions(root, 'CLAUDE.md');
    writeInstructions(root, 'CLAUDE.md');
    writeInstructions(root, 'CLAUDE.md');
    const text = read(root, 'CLAUDE.md');
    assert.equal((text.match(/cgraph:start/g) ?? []).length, 1, 'exactly one block');
    assert.equal((text.match(/# Mine/g) ?? []).length, 1);
  } finally { cleanup(root); }
});

test('content outside the markers is not disturbed by an update', () => {
  const root = makeRepo();
  try {
    writeInstructions(root, 'CLAUDE.md');
    fs.appendFileSync(path.join(root, 'CLAUDE.md'), '\n## Added later\n\nMore rules.\n');
    writeInstructions(root, 'CLAUDE.md');
    assert.match(read(root, 'CLAUDE.md'), /## Added later[\s\S]*More rules/);
  } finally { cleanup(root); }
});

test('agents sharing AGENTS.md produce one file, not three', () => {
  const files = instructionFilesFor(['opencode', 'cursor', 'windsurf']);
  assert.deepEqual(files, ['AGENTS.md']);
});

// ---------------------------------------------------------------- end to end

test('init autodetects and wires up the agents in use', opts, () => {
  const root = makeRepo({ '.vscode/settings.json': '{}', 'CLAUDE.md': '# Notes\n' });
  try {
    init(root);
    assert.ok(readJson(root, '.mcp.json').mcpServers.cgraph, 'Claude Code registered');
    assert.ok(readJson(root, '.vscode/mcp.json').servers.cgraph, 'Copilot registered');
    assert.match(read(root, 'CLAUDE.md'), /cgraph:start/);
    assert.match(read(root, '.github/copilot-instructions.md'), /cgraph:start/);
    assert.ok(!fs.existsSync(path.join(root, '.cursor')), 'unused agents untouched');
  } finally { cleanup(root); }
});

test('init --agent selects only what was asked for', opts, () => {
  const root = makeRepo();
  try {
    init(root, ['--agent', 'opencode']);
    assert.ok(readJson(root, 'opencode.json').mcp.cgraph);
    assert.match(read(root, 'AGENTS.md'), /cgraph:start/);
    assert.ok(!fs.existsSync(path.join(root, '.mcp.json')), 'claude not requested');
    assert.ok(!fs.existsSync(path.join(root, '.claude/settings.json')), 'claude not requested');
  } finally { cleanup(root); }
});

test('init pre-approves Claude Code MCP permissions by default', opts, () => {
  const root = makeRepo();
  try {
    init(root);
    const json = readJson(root, '.claude/settings.json');
    assert.equal(json.enableAllProjectMcpServers, undefined);
    assert.ok(json.enabledMcpjsonServers.includes('cgraph'));
    assert.ok(json.permissions.allow.includes('mcp__cgraph__find'));
  } finally { cleanup(root); }
});

test('init --agent all wires up every agent', opts, () => {
  const root = makeRepo();
  try {
    init(root, ['--agent', 'all']);
    for (const id of AGENT_IDS) {
      assert.ok(
        fs.existsSync(path.join(root, AGENTS[id].mcp.file)),
        `${id}: ${AGENTS[id].mcp.file} should exist`
      );
    }
  } finally { cleanup(root); }
});

test('init --no-instructions registers MCP but writes no guidance', opts, () => {
  const root = makeRepo();
  try {
    init(root, ['--no-instructions']);
    assert.ok(readJson(root, '.mcp.json').mcpServers.cgraph);
    assert.ok(!fs.existsSync(path.join(root, 'CLAUDE.md')));
  } finally { cleanup(root); }
});

test('init --no-mcp touches no agent files at all', opts, () => {
  const root = makeRepo();
  try {
    init(root, ['--no-mcp']);
    assert.ok(fs.existsSync(path.join(root, '.cgraph', 'index.db')), 'still indexes');
    assert.ok(!fs.existsSync(path.join(root, '.mcp.json')));
    assert.ok(!fs.existsSync(path.join(root, 'CLAUDE.md')));
  } finally { cleanup(root); }
});

test('an agent skipped for MCP is not given instructions either', opts, () => {
  // Otherwise the file tells the agent to use tools it was never given.
  const root = makeRepo();
  try {
    init(root);   // autodetect: copilot has no .vscode or .github here
    assert.ok(!fs.existsSync(path.join(root, '.github', 'copilot-instructions.md')));
  } finally { cleanup(root); }
});

test('init --agent with a bad name fails before indexing', opts, () => {
  const root = makeRepo();
  try {
    let output = '';
    try { init(root, ['--agent', 'nonsense']); }
    catch (err) { output = (err.stderr ?? '') + (err.stdout ?? ''); }
    assert.match(output, /Unknown agent/);
    assert.ok(!fs.existsSync(path.join(root, '.cgraph', 'index.db')),
      'a typo should not cost a full index');
  } finally { cleanup(root); }
});

test('running init twice changes nothing the second time', opts, () => {
  const root = makeRepo({ '.vscode/settings.json': '{}' });
  try {
    init(root);
    const before = {
      mcp: read(root, '.mcp.json'),
      vscode: read(root, '.vscode/mcp.json'),
      claude: read(root, 'CLAUDE.md'),
      settings: read(root, '.claude/settings.json'),
    };
    init(root);
    assert.equal(read(root, '.mcp.json'), before.mcp);
    assert.equal(read(root, '.vscode/mcp.json'), before.vscode);
    assert.equal(read(root, 'CLAUDE.md'), before.claude);
    assert.equal(read(root, '.claude/settings.json'), before.settings);
  } finally { cleanup(root); }
});

test('init --help documents every agent', opts, () => {
  const output = execFileSync(process.execPath, [BIN, 'init', '--help'], {
    encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' },
  });
  for (const id of AGENT_IDS) {
    assert.match(output, new RegExp(`\\b${id}\\b`), `--help should list '${id}'`);
  }
  assert.match(output, /--agent/);
  assert.match(output, /--no-instructions/);
});

// ---------------------------------------------------------------- Antigravity, Pi, Codex, Gemini

test('agent aliases resolve to canonical ids and deduplicate', () => {
  const root = makeRepo();
  try {
    assert.deepEqual(selectAgents(root, 'claude-code,claude,agy,gemini-cli,vscode'), {
      ids: ['claude', 'antigravity', 'gemini', 'copilot'],
      explicit: true,
    });
  } finally { cleanup(root); }
});

test('Antigravity writes a workspace plugin bundle and autodetects .agents/', opts, () => {
  // Antigravity loads workspace MCP servers from `.agents/plugins/<name>/mcp_config.json`
  // accompanied by a `plugin.json` manifest; missing plugin.json prevents discovery.
  const empty = makeRepo();
  try {
    assert.equal(registerMcp(empty, 'antigravity', { explicit: false }).status, 'skipped');
    assert.ok(!fs.existsSync(path.join(empty, '.agents')), 'no .agents litter on autodetect');

    init(empty, ['--agent', 'antigravity']);
    assert.deepEqual(readJson(empty, '.agents/plugins/cgraph/plugin.json'), { name: 'cgraph' });
    assert.ok(readJson(empty, '.agents/plugins/cgraph/mcp_config.json').mcpServers.cgraph);
    assert.match(read(empty, 'AGENTS.md'), /cgraph:start/);
    assert.ok(fs.existsSync(path.join(empty, '.agents/skills/cgraph/SKILL.md')));
    assert.ok(!fs.existsSync(path.join(empty, '.claude')), 'claude dir not created for antigravity-only init');
  } finally { cleanup(empty); }

  const detected = makeRepo({ '.agents/rules.md': '# rules\n' });
  try {
    assert.ok(selectAgents(detected, undefined).ids.includes('antigravity'));
    assert.equal(registerMcp(detected, 'antigravity', { explicit: false }).status, 'created');
    assert.ok(fs.existsSync(path.join(detected, '.agents/plugins/cgraph/plugin.json')));
  } finally { cleanup(detected); }
});

test('Pi registers .pi/mcp.json, AGENTS.md, and .agents/skills/', opts, () => {
  // Pi reads project MCP servers from `.pi/mcp.json` under `mcpServers` and discovers
  // skills from `.agents/skills/` (the open Agent Skills standard).
  const root = makeRepo();
  try {
    assert.equal(registerMcp(root, 'pi', { explicit: false }).status, 'skipped');
    init(root, ['--agent', 'pi']);
    const entry = readJson(root, '.pi/mcp.json').mcpServers.cgraph;
    assert.ok(entry?.command && Array.isArray(entry?.args));
    assert.match(read(root, 'AGENTS.md'), /cgraph:start/);
    assert.ok(fs.existsSync(path.join(root, '.agents/skills/cgraph/SKILL.md')));
    assert.ok(!fs.existsSync(path.join(root, '.claude')));
  } finally { cleanup(root); }

  const detected = makeRepo({ '.pi/settings.json': '{}' });
  try {
    assert.ok(selectAgents(detected, undefined).ids.includes('pi'));
  } finally { cleanup(detected); }
});

test('Codex writes [mcp_servers.cgraph] in .codex/config.toml safely and idempotently', () => {
  // Codex uses TOML; appending must preserve existing comments and tables, never
  // overwrite a custom section, and repair a stock entry when cgraph is not on PATH.
  const root = makeRepo({
    '.codex/config.toml': '# user config\nmodel = "o3"\n\n[mcp_servers.other]\ncommand = "other"\n',
  });
  try {
    const first = registerMcp(root, 'codex', { launch: ['cgraph'] });
    assert.equal(first.status, 'created');
    const text = read(root, '.codex/config.toml');
    assert.match(text, /# user config/);
    assert.match(text, /\[mcp_servers\.other\]/);
    assert.match(text, /\[mcp_servers\.cgraph\]/);
    assert.match(text, /command = "cgraph"/);

    // Re-running with cgraph on PATH leaves it alone.
    assert.equal(registerMcp(root, 'codex', { launch: ['cgraph'] }).status, 'exists');
    assert.equal(read(root, '.codex/config.toml'), text);

    // Stock entry is repaired when cgraph is not on PATH.
    const repaired = registerMcp(root, 'codex', { launch: ['/usr/bin/node', '/opt/cgraph/bin/cgraph.js'] });
    assert.equal(repaired.status, 'repaired');
    assert.match(read(root, '.codex/config.toml'), /command = "\/usr\/bin\/node"/);
    assert.match(read(root, '.codex/config.toml'), /\[mcp_servers\.other\]/);
  } finally { cleanup(root); }

  // Custom section is never overwritten.
  const custom = makeRepo({
    '.codex/config.toml': '[mcp_servers.cgraph]\ncommand = "/my/cgraph"\nargs = ["serve"]\n',
  });
  try {
    assert.equal(
      registerMcp(custom, 'codex', { launch: ['/usr/bin/node', '/opt/cgraph/bin/cgraph.js'] }).status,
      'exists'
    );
    assert.match(read(custom, '.codex/config.toml'), /command = "\/my\/cgraph"/);
  } finally { cleanup(custom); }
});

test('Gemini CLI registers .gemini/settings.json and GEMINI.md without clobbering settings', opts, () => {
  const root = makeRepo({ '.gemini/settings.json': JSON.stringify({ theme: 'dark' }, null, 2) });
  try {
    init(root, ['--agent', 'gemini']);
    const json = readJson(root, '.gemini/settings.json');
    assert.equal(json.theme, 'dark', 'existing settings must survive');
    assert.ok(json.mcpServers.cgraph);
    assert.match(read(root, 'GEMINI.md'), /cgraph:start/);
    assert.ok(fs.existsSync(path.join(root, '.agents/skills/cgraph/SKILL.md')));
  } finally { cleanup(root); }
});
