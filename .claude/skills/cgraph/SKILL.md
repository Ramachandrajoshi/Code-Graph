---
name: cgraph
description: ALWAYS use before grep, glob, ls, or reading whole files when locating code, searching symbols/text, exploring directories/files, tracing callers/callees/call paths, or checking impact before edits. Drives cgraph MCP tools (find, map) with CLI fallback for exact path:start-end locations.
allowed-tools: mcp__cgraph__map, mcp__cgraph__find, Bash(cgraph:*)
---

# cgraph — code navigation

This repository has a pre-built code graph in `.cgraph/`. **Start with cgraph
instead of `grep`, `glob`, `ls`, or whole-file reads** — it returns exact
`path:start-end` locations in a fraction of the tokens.

## Workflow

1. **Locate or orient** with `find` or `map` (`path`).
2. **Trace relationships** with `map` (`symbol`) — use `explore` to inspect
   callers and callees in one call, and `impact` before editing shared code.
3. **Read only the returned line ranges** with your file reader.
4. Fall back to `grep`/`glob` only for regex search, non-indexed files, or if
   `find` returns no match.

**Tool choice:** Prefer the `cgraph` MCP tools (`find`, `map`) whenever they
are available. If MCP tools are unavailable in this session, run the `cgraph`
CLI from the shell instead — never stall on a missing MCP server; the CLI works
on its own.

## MCP tools (preferred)

Pass `path` OR `symbol` to `map`, never both. Qualified names like `Store.open`
or `Store#open` work directly.

| Task | MCP call |
|---|---|
| Locate symbol or behavior | `find({ query: "retry failed upload" })` |
| Filter by kind or path | `find({ query: "Store", kind: "class", path: "src/core" })` |
| Search exact literal text | `find({ query: '"connection refused"' })` |
| Outline repo or directory | `map({ path: "src/packs", depth: 2 })` (omit `path` for root) |
| Outline file before reading | `map({ path: "src/core/store.js" })` (`detail: "full"` adds docs) |
| Callers + callees in one call | `map({ symbol: "Store.open", direction: "explore" })` |
| Blast radius before editing | `map({ symbol: "estimate", direction: "impact" })` |
| Callers / callees / importers | `map({ symbol: "handleLogin", direction: "callers" })` |
| Call path between symbols | `map({ symbol: "a", direction: "path", to: "b" })` |

## CLI fallback (when MCP is unavailable)

```bash
cgraph find login                       # name or substring
cgraph find retry failed upload         # behavior / docs / body words
cgraph find Store --kind class          # filtered by kind
cgraph find '"connection refused"'      # quoted literal text under enclosing symbol

cgraph map                              # outline the whole repo
cgraph map src/core/store.js            # a file's symbols with line numbers
cgraph map src/packs --depth 2          # a directory tree

cgraph graph Store.open --dir explore   # callers + callees with line ranges
cgraph graph estimate --dir impact      # blast radius before editing
cgraph graph handleLogin --dir callers  # callers (also: callees, importers)
cgraph graph a --dir path --to b        # shortest call path between symbols
```

## Rules

- **Verify inferred edges (`!`):** edges marked `!` are guessed from a name
  match, not proven through imports. Pass `exact: true` (CLI `--exact`) for
  proven edges only.
- **Disambiguate when warned:** if `map`/`graph` reports multiple matching
  symbols, re-run with a qualified name (`Class.method` or `path::name`).
- **Freshness:** the index refreshes automatically before every call. Run
  `cgraph update` if results still look stale.
- **Loud truncation:** responses announce any dropped lines or symbols. Narrow
  `path` or raise `budget` (`--budget <n>`) when needed.
