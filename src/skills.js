/**
 * Agent Skill packaging.
 *
 * An Agent Skill is the lowest-friction way to wire cgraph into a harness. MCP
 * registration needs a config entry in each tool's own shape, an agent restart,
 * and (for Claude Code) a permission pre-approval — a subagent with nobody to
 * click "allow" silently loses the tools and falls back to grep. A Skill needs
 * none of that: it is one file, `SKILL.md`, that the harness discovers on its
 * own and reads only when the task matches. No restart, no permission prompt,
 * no per-tool config shape to get wrong.
 *
 * Progressive disclosure is the point, and it is the same discipline as the
 * MCP tool schemas: the `description` frontmatter sits in context on every
 * turn, so it is rationed to one sentence naming the decision (when to reach
 * for cgraph instead of grep). The body — the full guidance — is loaded only
 * when the skill triggers. A skill that front-loads a wall of instructions
 * spends tokens on every conversation to save them on a few, which is the same
 * mistake a 30-tool MCP server makes.
 *
 * The body teaches the shell CLI, not just the MCP tools, because the shell
 * path has no connection to fail: an agent that can run `cgraph map` is never
 * blocked by an MCP server that did not start. MCP is mentioned as the
 * preferred route when present, with an explicit fallback — degrade, don't
 * stall.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, resolveAgentId } from './agents.js';

/**
 * The skill directory name. Harnesses key discovery off the directory, and the
 * `name` frontmatter must match it, so this single constant defines both.
 */
export const SKILL_NAME = 'cgraph';

/**
 * Skill installation targets.
 *
 * `claude` writes to `.claude/skills/<name>/SKILL.md` (and `~/.claude/skills/`).
 * `agents` writes to `.agents/skills/<name>/SKILL.md` (and `~/.agents/skills/`),
 * the open Agent Skills discovery location read by Antigravity, Pi, opencode,
 * Codex, and Gemini CLI.
 */
export const TARGETS = {
  claude: {
    label: 'Claude Code',
    projectDir: (root) => path.join(root, '.claude', 'skills', SKILL_NAME),
    globalDir: () => path.join(os.homedir(), '.claude', 'skills', SKILL_NAME),
  },
  agents: {
    label: 'Agent Skills (Antigravity, Pi, opencode, Codex, Gemini)',
    projectDir: (root) => path.join(root, '.agents', 'skills', SKILL_NAME),
    globalDir: () => path.join(os.homedir(), '.agents', 'skills', SKILL_NAME),
  },
};

export const TARGET_IDS = Object.keys(TARGETS);

/**
 * Where a skill lives (default `claude` target, preserved for backwards compatibility).
 */
export const SCOPES = {
  project: { label: 'project', dir: (root) => TARGETS.claude.projectDir(root) },
  global: { label: 'global', dir: () => TARGETS.claude.globalDir() },
};

/**
 * Resolve a `--agent` / `--target` spec into one or more skill target ids.
 * Accepts canonical target ids (`claude`, `agents`), any known agent id or alias
 * (`antigravity`, `agy`, `pi`, `opencode`, `codex`, `gemini`, `claude-code`, …),
 * or `all`.
 */
export function resolveSkillTargets(spec) {
  if (!spec) return ['claude'];
  if (spec === 'all') return [...TARGET_IDS];

  const requested = String(spec).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const targets = [];
  const unknown = [];

  for (const raw of requested) {
    if (TARGETS[raw]) {
      targets.push(raw);
      continue;
    }
    const agentId = resolveAgentId(raw);
    if (agentId) {
      targets.push(AGENTS[agentId].skillTarget ?? 'claude');
      continue;
    }
    unknown.push(raw);
  }

  if (unknown.length) {
    throw new Error(
      `Unknown skill target${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}\n` +
      `Known: ${TARGET_IDS.join(', ')}, any agent id (antigravity, pi, opencode, claude, codex, gemini, …), or 'all'.`
    );
  }

  return [...new Set(targets)];
}

export function skillFile(root, scope = 'project', target = 'claude') {
  if (!SCOPES[scope]) throw new Error(`Unknown scope '${scope}'. Use: ${Object.keys(SCOPES).join(', ')}`);
  const targetSpec = TARGETS[target];
  if (!targetSpec) throw new Error(`Unknown target '${target}'. Use: ${TARGET_IDS.join(', ')}`);
  const dir = scope === 'global' ? targetSpec.globalDir() : targetSpec.projectDir(root);
  return path.join(dir, 'SKILL.md');
}

/**
 * The SKILL.md content.
 *
 * The whole file is cgraph's to own — it lives in a directory named for us,
 * unlike an instruction block spliced into a shared CLAUDE.md. That is why this
 * is a full write rather than a marker-splice: re-running refreshes it cleanly
 * and there is no user content in this file to preserve.
 *
 * `description` is the only frontmatter that costs tokens every turn. It names
 * the trigger and the payoff, not the mechanics. `allowed-tools` pre-approves
 * the shell verbs in Claude Code so a subagent is not blocked mid-task.
 */
export function skillContent() {
  return `---
name: ${SKILL_NAME}
description: Structural questions about this codebase — where a symbol is defined, what calls or imports it, everything a change breaks, or what a file contains. Returns exact locations in a fraction of the tokens of grep, glob and whole-file reads. Reach for this before grep, ls, glob, or opening files.
allowed-tools: Bash(cgraph:*)
---

# cgraph — code navigation

A pre-built graph of this repository is indexed in \`.cgraph/\`. Query it for
structure instead of scanning text. \`map\` and \`find\` answer where to look;
they return exact locations, not files to read.

Prefer the MCP tools \`map\` and \`find\` if they are available; if not, run the
same command from the shell (below). Never stall on a missing MCP server — the
CLI works on its own.

## map — outline, or trace relationships

Pass \`path\` for an outline, \`symbol\` for relationships. Never both.

\`\`\`bash
cgraph map                      # outline the whole repo
cgraph map src/core/store.js    # a file's symbols with line numbers
cgraph map src/packs --depth 2  # a directory tree
cgraph graph estimate --dir impact    # blast radius of changing \`estimate\`
cgraph graph handleLogin --dir callers  # who calls it
cgraph graph a --dir path --to b        # call path between two symbols
\`\`\`

- Call \`map\` on a file before opening it: the outline is a fraction of the
  file's size and shows which symbol is worth reading.
- Before changing anything shared, run \`map <symbol>\` with \`--dir impact\` to
  see what depends on it.

## find — ranked code search (replaces grep)

\`\`\`bash
cgraph find login                   # a name, or part of one: finds \`handleLogin\`
cgraph find retry failed upload     # or describe it: docs and function bodies are searched
cgraph find Store --kind class
cgraph find '"connection refused"'  # quoted: every line with that text, by enclosing symbol
\`\`\`

Returns ranked definitions as \`path:start-end\` — read exactly those lines. A
query that matches no symbol is tried as literal text before it gives up.

## Rules

- Edges marked \`!\` are **inferred** from a name match, not proven through an
  import. Verify before relying on them.
- The index refreshes itself before every call. If it still looks stale, run
  \`cgraph update\`.
- Use your own file reader for the line ranges \`map\` and \`find\` return.
  For string literals and comments, quote the text: \`find '"some text"'\`.
- \`--budget <n>\` caps a response's tokens. A truncated answer always says
  so and counts what it dropped — narrow the path or raise the budget.
`;
}

/**
 * Install the skill for one scope.
 *
 * Idempotent: a byte-for-byte match is reported as `current` and not rewritten,
 * so a repo whose skill is up to date shows no churn. The file is cgraph's own,
 * so a differing file is refreshed (not skipped) — the whole point of
 * re-running is to pick up an updated skill.
 */
export function installSkill(root, { scope = 'project', target = 'claude' } = {}) {
  const file = skillFile(root, scope, target);
  const rel = relativeForDisplay(file, root);
  const content = skillContent();

  let status;
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file, 'utf8') === content) {
      status = 'current';
    } else {
      fs.writeFileSync(file, content);
      status = 'updated';
    }
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    status = 'created';
  }

  return { file: rel, scope, target, status };
}

/**
 * Remove the skill.
 *
 * Only touches a file that is recognisably ours — the `name: cgraph`
 * frontmatter. A file the developer wrote by hand at the same path is left for
 * them to delete, the same way an unparseable config is left alone elsewhere.
 */
export function uninstallSkill(root, { scope = 'project', target = 'claude' } = {}) {
  const file = skillFile(root, scope, target);
  const rel = relativeForDisplay(file, root);

  if (!fs.existsSync(file)) return { file: rel, scope, target, status: 'absent' };

  const text = fs.readFileSync(file, 'utf8');
  if (!/^name:\s*cgraph\s*$/m.test(text)) {
    return { file: rel, scope, target, status: 'foreign' };
  }

  fs.rmSync(file);
  // The skill directory was created by us; remove it if nothing is left, so a
  // bare empty `skills/cgraph/` does not linger.
  const dir = path.dirname(file);
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch { /* not ours to manage */ }

  return { file: rel, scope, target, status: 'removed' };
}

/**
 * Report installed skills across scopes (for one target, or all targets when `targets` is passed).
 */
export function skillStatus(root, { target = 'claude', targets = null } = {}) {
  const list = targets ?? [target];
  const rows = [];
  for (const t of list) {
    for (const scope of Object.keys(SCOPES)) {
      const file = skillFile(root, scope, t);
      const rel = relativeForDisplay(file, root);
      if (!fs.existsSync(file)) {
        rows.push({ file: rel, scope, target: t, status: 'absent' });
        continue;
      }

      const text = fs.readFileSync(file, 'utf8');
      if (!/^name:\s*cgraph\s*$/m.test(text)) {
        rows.push({ file: rel, scope, target: t, status: 'foreign' });
        continue;
      }
      rows.push({ file: rel, scope, target: t, status: text === skillContent() ? 'current' : 'stale' });
    }
  }
  return rows;
}

function relativeForDisplay(abs, root) {
  const rel = path.relative(root, abs);
  // A global skill lives outside the project; show it from the home directory.
  if (rel.startsWith('..')) {
    const home = path.relative(os.homedir(), abs);
    return home.startsWith('..') ? abs : `~/${home}`.replace(/\\/g, '/');
  }
  return rel.replace(/\\/g, '/');
}
