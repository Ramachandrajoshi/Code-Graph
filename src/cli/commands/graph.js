/**
 * `cgraph graph` — callers, callees, importers, impact, and paths.
 *
 * The command with no shell equivalent. Everything else in this tool makes
 * existing workflows cheaper; this one answers questions grep cannot answer at
 * all.
 */

import { loadConfig } from '../../core/config.js';
import { displayName } from '../../core/search.js';
import { Store } from '../../core/store.js';
import { findSymbol, formatConfidence } from '../../core/retrieve.js';
import { callers, callees, importers, impact, shortestPath, hydrate } from '../../core/graph.js';
import { degree } from '../../core/rank.js';
import { UsageLedger, fitToBudget } from '../../core/tokens.js';
import { out, json, color } from '../ui.js';

export async function run(args) {
  if (args.help) return help();

  const target = args._[0] ?? args.symbol;
  if (!target) throw new Error('graph: give a symbol name');

  const config = loadConfig(process.cwd(), args.root ? { root: args.root } : {});
  const store = await Store.open(config.db, { create: false });

  try {
    const dir = args.dir ?? 'callers';
    const { node, others } = resolveOne(store, target);

    // Optional precision pass: consult a language server to turn name-match
    // guesses into proven edges. Explicit because starting a language server is
    // slow, and the tree-sitter answer is usually good enough.
    if (args.upgrade) {
      const { upgradeFile } = await import('../../lsp/client.js');
      const { PackRegistry } = await import('../../packs/registry.js');
      const registry = await PackRegistry.load(config);
      const file = store.get('SELECT path FROM files WHERE id = ?', node.file_id);
      const result = await upgradeFile(store, config, registry, file.path);
      registry.dispose();

      if (result.error) out(color.yellow(`  lsp upgrade failed: ${result.error}`));
      else if (result.reason) out(color.dim(`  ${result.reason}`));
      else out(color.dim(`  upgraded ${result.upgraded}/${result.considered} inferred edges via language server`));
    }

    const lines = [];
    switch (dir) {
      case 'callers':   renderCallers(store, node, args, lines); break;
      case 'callees':   renderCallees(store, node, args, lines); break;
      case 'importers': renderImporters(store, node, lines); break;
      case 'impact':    renderImpact(store, node, args, lines); break;
      case 'path':      renderPath(store, node, args, lines); break;
      case 'explore':   renderExplore(store, node, args, lines); break;
      default:
        throw new Error(
          `unknown --dir '${dir}'. Use: callers, callees, importers, impact, path, explore`
        );
    }

    const ambiguity = formatAmbiguity(target, others);
    if (ambiguity) lines.push('', ambiguity);

    if (args.json) return json({ symbol: node.qname, direction: dir, lines });

    const rawBudget = args.budget ?? config.defaultBudget;
    const budget = rawBudget > 0 ? rawBudget : null;
    const fitted = fitToBudget(lines, budget);
    for (const line of fitted.lines) out(line);
    if (fitted.dropped) out(color.dim(`... ${fitted.dropped} more (raise --budget)`));

    new UsageLedger(store).record('graph', fitted.tokens, 0);
    if (!args.quiet) {
      out('');
      out(color.dim(`~${fitted.tokens} tokens`));
    }
  } finally {
    store.close();
  }
}

function resolveOne(store, target) {
  const matches = findSymbol(store, target, { limit: 5 });
  if (matches.length) {
    const node = matches[0];
    const others = matches.slice(1).filter((m) => m.id !== node.id);
    return { node, others };
  }

  // A miss here is ambiguous: is the file not in the index, or is it indexed
  // but has nothing graph traversal can walk (an image, a config file, a
  // binary)? The two need different next steps, so tell them apart rather
  // than sending every miss to the same generic suggestion.
  const file = findFileByName(store, target);
  if (file) {
    const reason = file.skip_reason ? ` (${file.skip_reason})` : '';
    throw new Error(
      `'${target}' is indexed but has no symbols${reason} — graph traversal needs one. ` +
        `Try \`cgraph map ${file.path}\` to see what it contains.`
    );
  }

  throw new Error(`No symbol named '${target}'. Try \`cgraph find ${target}\`.`);
}

function formatAmbiguity(target, others) {
  if (!others.length) return null;
  const atLeast = others.length === 4 ? 'at least ' : '';
  return (
    `(${atLeast}${others.length} other symbol${others.length > 1 ? 's' : ''} matching '${target}': ` +
    others.map((m) => `${displayName(m)} ${m.path}:${m.start_line}`).join(', ') +
    ' — pass the qualified name to choose)'
  );
}

function findFileByName(store, target) {
  return store.get(
    `SELECT path, skip_reason FROM files WHERE path = ? OR path LIKE '%/' || ? LIMIT 1`,
    target, target
  );
}

/**
 * `!` marks an inferred edge, so a reader never mistakes a guess for a fact.
 *
 * Delegates to the shared core formatter (the same one the MCP server uses) so
 * the CLI and MCP legends can never drift apart.
 */
function confMark(confidence) {
  return formatConfidence(confidence);
}

function renderCallers(store, node, args, lines) {
  const rows = callers(store, node.id, {
    limit: args.limit ?? 50,
    minConfidence: args.exact ? 'EXACT' : null,
  });
  const d = degree(store, node.id);

  lines.push(`${displayName(node)}  ${node.path}:${node.start_line}`);
  lines.push(`callers: ${d.callers}   callees: ${d.callees}`);
  lines.push('');

  if (!rows.length) {
    lines.push('  (no callers found — an entry point, dead code, or called dynamically)');
    return;
  }
  for (const r of rows) {
    const times = r.sites > 1 ? ` (${r.sites}x)` : '';
    lines.push(`${confMark(r.confidence)} ${displayName(r)}  ${r.path}:${r.line}  ${r.edge_kind}${times}`);
  }
  if (rows.some((r) => r.confidence !== 'EXACT')) {
    lines.push('');
    lines.push(color.dim('! = inferred from a name match, not proven through an import'));
  }
}

function renderCallees(store, node, args, lines) {
  const { internal, external } = callees(store, node.id, {
    limit: args.limit ?? 50,
    minConfidence: args.exact ? 'EXACT' : null,
  });

  lines.push(`${node.qname} calls:`);
  lines.push('');
  for (const r of internal) {
    const times = r.sites > 1 ? ` (${r.sites}x)` : '';
    lines.push(`${confMark(r.confidence)} ${displayName(r)}  ${r.path}:${r.start_line}${times}`);
  }
  if (external.length) {
    lines.push('');
    lines.push('external:');
    for (const r of external) {
      const sym = r.symbol ? `.${r.symbol}` : '';
      const times = r.sites > 1 ? ` (${r.sites}x)` : '';
      lines.push(`  ${r.package}${sym}  (${r.ecosystem})${times}`);
    }
  }
  if (!internal.length && !external.length) lines.push('  (calls nothing this index knows about)');
}

function renderImporters(store, node, lines) {
  const file = store.get('SELECT * FROM files WHERE id = ?', node.file_id);
  const rows = importers(store, file.id);

  lines.push(`files importing ${file.path}:`);
  lines.push('');
  if (!rows.length) {
    lines.push('  (nothing imports this file)');
    return;
  }
  for (const r of rows) {
    lines.push(`  ${r.path}:${r.line}  ${r.symbol ?? r.spec}`);
  }
}

function renderImpact(store, node, args, lines) {
  const result = impact(store, node.id, {
    depth: args.depth ?? 3,
    limit: args.limit ?? 200,
    minConfidence: args.exact ? 'EXACT' : null,
  });

  lines.push(`impact of changing ${node.qname}:`);
  lines.push(`${result.nodes.length} symbols affected, depth ${args.depth ?? 3}`);
  lines.push('');

  if (!result.nodes.length) {
    lines.push('  (nothing depends on this)');
    return;
  }

  let currentDepth = 0;
  for (const r of result.nodes) {
    if (r.distance !== currentDepth) {
      currentDepth = r.distance;
      lines.push(`  ${currentDepth === 1 ? 'direct' : `${currentDepth} hops`}:`);
    }
    lines.push(`  ${confMark(r.confidence)} ${displayName(r)}  ${r.path}:${r.start_line}`);
  }

  if (result.truncated) {
    lines.push('');
    lines.push(color.dim('truncated: this symbol is central enough that the full set is large'));
  }
}

/**
 * Both directions of a symbol's calling context in one pass: who calls it
 * (bottom-up) and what it calls (top-down), each with exact start-end line
 * ranges so a caller/callee body can be jumped to without a second lookup.
 */
function renderExplore(store, node, args, lines) {
  const d = degree(store, node.id);
  lines.push(`${displayName(node)}  ${node.path}:${node.start_line}-${node.end_line}`);
  lines.push('');

  const callerRows = callers(store, node.id, {
    limit: args.limit ?? 30,
    minConfidence: args.exact ? 'EXACT' : null,
  });
  lines.push(`called from (bottom-up, ${d.callers}):`);
  if (!callerRows.length) {
    lines.push('  (no callers found — an entry point, dead code, or called dynamically)');
  } else {
    for (const r of callerRows) {
      const times = r.sites > 1 ? ` (${r.sites}x)` : '';
      lines.push(`${confMark(r.confidence)} ${displayName(r)}  ${r.path}:${r.start_line}-${r.end_line}${times}`);
    }
  }

  lines.push('');
  const { internal, external } = callees(store, node.id, {
    limit: args.limit ?? 30,
    minConfidence: args.exact ? 'EXACT' : null,
  });
  lines.push(`calls (top-down, ${d.callees}):`);
  if (!internal.length && !external.length) {
    lines.push('  (calls nothing this index knows about)');
  } else {
    for (const r of internal) {
      const times = r.sites > 1 ? ` (${r.sites}x)` : '';
      lines.push(`${confMark(r.confidence)} ${displayName(r)}  ${r.path}:${r.start_line}-${r.end_line}${times}`);
    }
    if (external.length) {
      lines.push('  external:');
      for (const r of external) {
        const sym = r.symbol ? `.${r.symbol}` : '';
        const times = r.sites > 1 ? ` (${r.sites}x)` : '';
        lines.push(`    ${r.package}${sym}  (${r.ecosystem})${times}`);
      }
    }
  }
}

function renderPath(store, node, args, lines) {
  const toName = args._[1] ?? args.to;
  if (!toName) throw new Error('graph --dir path: give a destination symbol as the second argument');

  const { node: dest, others: destOthers } = resolveOne(store, toName);
  const ids = shortestPath(store, node.id, dest.id, { maxDepth: args.depth ?? 8 });

  if (!ids) {
    lines.push(`no call path from ${node.qname} to ${dest.qname}`);
  } else {
    const rows = hydrate(store, ids);
    lines.push(`${rows.length - 1} hops from ${node.qname} to ${dest.qname}:`);
    lines.push('');
    rows.forEach((r, i) => {
      lines.push(`  ${i === 0 ? ' ' : '↓'} ${displayName(r)}  ${r.path}:${r.start_line}`);
    });
  }
  const destNote = formatAmbiguity(toName, destOthers);
  if (destNote) lines.push('', destNote);
}

function help() {
  out(`
${color.bold('cgraph graph')} — traverse relationships between symbols

  cgraph graph login                       Who calls login
  cgraph graph login --dir callees         What login calls
  cgraph graph login --dir explore         Both, with exact start-end line ranges
  cgraph graph login --dir impact          What breaks if login changes
  cgraph graph login --dir importers       Which files import login's file
  cgraph graph handler --dir path saveUser How handler reaches saveUser

${color.bold('OPTIONS')}
  --dir <d>     callers | callees | importers | impact | path | explore
  --depth <n>   Traversal depth (impact default 3, path default 8)
  --limit <n>   Maximum results
  --exact       Only proven edges; hide name-match guesses
  --upgrade     Consult a language server first to prove inferred edges (slow)
  --budget <n>  Cap the response in tokens
  --json        Machine-readable output
`);
}
