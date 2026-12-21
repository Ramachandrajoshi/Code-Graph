# Working on cgraph

Repository conventions, architecture, and the traps that have cost real time
live in **[AGENTS.md](AGENTS.md)** — read that first when contributing.

The section below is the tool guidance, repeated here because Claude Code reads
this file directly.

<!-- cgraph:start -->
## Code navigation: ALWAYS use cgraph first

This repo has a `cgraph` index. **Before `grep`, `glob`, `ls`, or whole-file reads**, call the `cgraph` MCP tools:

- `find(query=...)` — symbols (`"handleLogin"`, `"Store.open"`), concepts (`"retry failed upload"`), or quoted literals (`'"connection refused"'`). Returns `path:start-end` lines.
- `map(path=...)` — outline repo (omit `path`), dir, or file before reading.
- `map(symbol=..., direction=...)` — `explore` (callers+callees), `impact` (before editing shared code), `callers`, `callees`, `importers`, `path` (`to`).

Read only returned `path:start-end` lines; use `grep`/`glob` only for regex, unindexed files, or empty `find`. Pass `path` OR `symbol` to `map`, never both. Verify `!` **inferred** edges. Auto-refreshes (`cgraph update`). No MCP? CLI: `cgraph find|map|graph|read`.
<!-- cgraph:end -->
