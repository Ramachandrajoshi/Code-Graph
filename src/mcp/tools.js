/**
 * MCP tool definitions.
 *
 * TWO tools, not thirty (three with embeddings enabled), and every word here
 * is rationed. Tool schemas sit in the agent's context on EVERY turn, so this
 * file is a permanent token tax on every conversation — a 30-tool server
 * spends 3-4k tokens forever in order to save tokens on retrieval, which
 * largely defeats the purpose.
 *
 * Tools this server used to expose are gone on purpose:
 *   - `read`: every harness already has an exact, line-based file reader.
 *     Duplicating it here just gives the model two ways to do the same thing.
 *   - `status`: freshness is handled automatically (every call refreshes a
 *     throttled index scan first), so a manual "check status" tool had no
 *     decision behind it worth spending schema tokens on. `cgraph stats` still
 *     answers this from the shell.
 *   - `docs`: dependency API lookup is better served by a dedicated docs MCP
 *     (e.g. Context7) than by re-implementing registry/node_modules parsing
 *     here.
 * `map` and `graph` are merged into one tool below: both answer "where do I
 * look next", one by structure and one by relationship, and a model choosing
 * between two similarly-described tools is exactly the ambiguity a single
 * tool with two clearly-named modes avoids.
 *
 * Responses are not trimmed for brevity — an agent that gets a partial answer
 * without asking for one stops looking too early, which costs far more than
 * the tokens saved. `budget` is the caller's cap; without one, only the safety
 * ceiling in config.maxResponseTokens applies, and it truncates loudly.
 *
 * Descriptions are written for the model, not for a human reading docs. The
 * highest-value words are the ones naming what each tool REPLACES, because the
 * behaviour worth changing is the agent's reflex to reach for grep and read.
 */

export function toolDefinitions({ embeddingsEnabled = false } = {}) {
  const budget = { type: 'integer', description: 'Max response tokens (default 10000).' };

  // Every tool only reads the index. Declaring it lets a client run the calls
  // in parallel and skip the permission prompt; annotations are metadata for
  // the client and are not part of what the model is charged for.
  const annotations = { readOnlyHint: true };

  // Claude Code defers MCP tools behind ToolSearch by default, leaving built-in
  // Grep/Glob/Read eagerly loaded while cgraph stays hidden until the model
  // explicitly searches for it. Since cgraph exposes only two small tools whose
  // whole purpose is replacing that first-turn grep/glob reflex, opt them into
  // eager loading via the standard MCP `_meta` field (ignored by other clients).
  const _meta = { 'anthropic/alwaysLoad': true };

  const tools = [
    {
      name: 'map',
      description:
        'Use FIRST instead of ls, glob, or reading whole files — and to trace symbol ' +
        'relationships. Two modes: pass `path` OR `symbol`, never both.\n' +
        '\n' +
        'OUTLINE (`path`): symbol hierarchy of the repo, a directory, or a file with exact ' +
        'line numbers. Inspect a file outline first, then read only the needed lines.\n' +
        '\n' +
        'RELATE (`symbol`): callers, callees, importers, blast-radius impact, call path, ' +
        'or `explore` (callers+callees with line ranges). Run `impact` before editing ' +
        'shared code. Edges marked "!" are inferred from a name match, not proven — verify them.',
      annotations,
      _meta,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Outline mode. Repo-relative path; omit for repo root.' },
          kinds: { type: 'array', items: { type: 'string' }, description: 'Outline: filter, e.g. ["class","function"].' },
          symbol: { type: 'string', description: 'Relate mode. Symbol name or qualified form (e.g. "Store.open", "Store#open").' },
          direction: {
            type: 'string',
            enum: ['callers', 'callees', 'importers', 'impact', 'path', 'explore'],
            description:
              'Relate mode, default "callers". explore = callers+callees with start-end ' +
              'ranges in one call. impact = transitive blast radius. callees = what it calls. ' +
              'importers = files importing its file. path = call path to `to`.',
          },
          to: { type: 'string', description: 'Relate: destination symbol, required for direction="path".' },
          depth: { type: 'integer', description: 'Outline: directory levels (default 1). Relate: max hops for impact/path.' },
          detail: { type: 'string', enum: ['outline', 'full'], description: 'Outline verbosity (default "outline"). "full" adds doc comments — more tokens.' },
          exact: { type: 'boolean', description: 'Relate: proven edges only, hide inferred ("!") guesses.' },
          limit: { type: 'integer', description: 'Relate: max results.' },
          budget,
        },
      },
    },

    {
      name: 'find',
      description:
        'Use FIRST instead of grep to locate code. Accepts a symbol name ("handleLogin", ' +
        '"Store.open"), keywords describing behavior ("retry failed upload"), or literal ' +
        'text in quotes ("connection refused") to list every matching line under its ' +
        'enclosing symbol. Searches names, signatures, docs, and function bodies; returns ' +
        'ranked path:start-end ranges to read directly.',
      annotations,
      _meta,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Symbol name, behavior keywords, or "quoted literal text" (not regex).' },
          kind: {
            type: 'string',
            enum: ['class', 'interface', 'function', 'method', 'field', 'var', 'const', 'type', 'enum'],
          },
          lang: { type: 'string' },
          path: { type: 'string', description: 'Repo-relative path prefix filter.' },
          limit: { type: 'integer' },
          budget,
        },
        required: ['query'],
      },
    },

  ];

  // Registered only when configured, so its schema costs nothing otherwise.
  if (embeddingsEnabled) {
    tools.push({
      name: 'similar',
      description:
        'Find code by what it does rather than what it is called. Semantic search.',
      annotations,
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
    });
  }

  return tools;
}
