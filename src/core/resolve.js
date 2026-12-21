/**
 * Reference resolution.
 *
 * Turns queued `refs` rows into `edges`, and everything it cannot prove into
 * `unresolved` diagnostics. This is the hardest part of the tool and the part
 * most likely to be quietly wrong, so the design is built around one rule:
 *
 *   NEVER GUESS SILENTLY.
 *
 * Every edge carries a confidence. EXACT means the target was proven — traced
 * through the import table, or found in the same file's lexical scope. INFERRED
 * means a name matched and nothing contradicted it. An agent that acts on a
 * wrong edge wastes far more tokens than one that was told "this is a guess",
 * and `cgraph doctor` reports the ratio so the quality is visible rather than
 * assumed.
 *
 * Resolution order, most reliable first:
 *   1.  receiver matches an imported alias     -> EXACT  (cross-file, proven)
 *   2.  name matches an imported alias         -> EXACT  (cross-file, proven)
 *   2b. name defined in a wildcard/namespace   -> EXACT  (cross-file, proven)
 *   3.  name defined in the same file          -> EXACT  (local scope)
 *   3b. name/receiver is a language built-in   -> external EXACT (runtime)
 *   4.  name defined in exactly one file       -> INFERRED (unambiguous guess)
 *   5.  name defined in several files          -> INFERRED to the best-ranked
 *   6.  otherwise                              -> unresolved, with a reason
 */

import { relFromRoot } from './paths.js';

export const EXACT = 'EXACT';
export const INFERRED = 'INFERRED';

/** Parent kinds whose child locals/fields stay lexical and never enter repo-wide INFERRED matching. */
const LOCAL_PARENT_KINDS = new Set(['function', 'method', 'field']);
const LOCAL_SYMBOL_KINDS = new Set(['field', 'var', 'const', 'function']);

/** Paths whose symbols are tests, mocks, fixtures, or examples rather than primary source. */
const SECONDARY_PATH =
  /(^|\/)(tests?|__tests__|specs?|__mocks__|mocks?|fixtures?|examples?|samples?|bench(marks?)?)\/|[._-](test|spec)\.[^/]+$|_test\.[^/]+$/i;

export class Resolver {
  /**
   * @param {object} opts
   * @param {(done: number, total: number) => void} [opts.onProgress] called as
   *   references are resolved. The pass is synchronous and takes seconds on a
   *   large graph, so without this a caller has nothing to show for it.
   */
  constructor({ store, config, registry, onProgress = null }) {
    this.store = store;
    this.config = config;
    this.registry = registry;
    this.onProgress = onProgress;
  }

  /**
   * Resolve every queued reference.
   * @param {object} [opts]
   * @param {number[]} [opts.fileIds] limit to these files (incremental updates)
   */
  run({ fileIds = null } = {}) {
    const stats = { edges: 0, exact: 0, inferred: 0, external: 0, unresolved: 0, byReason: new Map() };

    this.store.transaction(() => {
      // Refs outlive resolution (they are re-resolved whenever the symbol table
      // changes), so derived rows must be cleared first or every re-index
      // doubles the edge count.
      if (fileIds?.length) {
        const holes = fileIds.map(() => '?').join(',');
        this.store.run(`DELETE FROM edges WHERE file_id IN (${holes})`, ...fileIds);
        this.store.run(`DELETE FROM unresolved WHERE file_id IN (${holes})`, ...fileIds);
      } else {
        this.store.run('DELETE FROM edges');
        this.store.run('DELETE FROM unresolved');
        // Reset resolved targets on a full pass so previously-external imports
        // re-resolve to newly added local files or namespaces.
        this.store.run('UPDATE imports SET resolved_file_id = NULL, external_id = NULL');
        // use_count is recomputed from scratch alongside the edges that feed it.
        this.store.run('UPDATE externals SET use_count = 0');
      }

      const importMeta = this._resolveImports();
      const symbols = this._buildSymbolTable();
      this._resolveRefs(symbols, fileIds, stats, importMeta);

      if (!fileIds?.length) {
        // Prune externals no longer referenced by any import or edge.
        this.store.run(
          `DELETE FROM externals
            WHERE use_count = 0
              AND id NOT IN (SELECT external_id FROM imports WHERE external_id IS NOT NULL)`
        );
      }
    });

    return stats;
  }

  /**
   * Link import specifiers to files (or mark them external).
   *
   * Every cross-file EXACT edge depends on this table, so a resolver hook that
   * silently returns null degrades the whole graph to guesswork for that
   * language. `doctor` reports the unresolved-import rate for exactly that
   * reason.
   */
  _resolveImports() {
    const files = new Map(
      this.store.all('SELECT id, path, lang FROM files').map((f) => [f.path, f])
    );
    const rows = this.store.all(
      `SELECT i.id, i.file_id, i.spec, i.symbol, f.path AS from_path, f.lang
         FROM imports i JOIN files f ON f.id = i.file_id
        WHERE i.resolved_file_id IS NULL AND i.external_id IS NULL`
    );

    // Namespace -> declaring files (deduplicated). Built lazily and only once,
    // because most languages never ask for it: namespace/package imports can
    // span multiple files rather than a single path.
    let namespaces = null;
    const namespaceIndex = () => {
      if (namespaces) return namespaces;
      namespaces = new Map();
      for (const row of this.store.all(
        `SELECT n.name, f.path FROM nodes n JOIN files f ON f.id = n.file_id
          WHERE n.kind = 'module' AND n.name NOT LIKE '%/%'`
      )) {
        let list = namespaces.get(row.name);
        if (!list) namespaces.set(row.name, (list = []));
        if (!list.includes(row.path)) list.push(row.path);
      }
      return namespaces;
    };

    const findNamespaces = (ns) => {
      const index = namespaceIndex();
      if (index.has(ns)) return index.get(ns);
      let best = null;
      for (const [declared, paths] of index) {
        if (ns.startsWith(declared + '.') && (!best || declared.length > best.len)) {
          best = { paths, len: declared.length };
        }
      }
      return best?.paths ?? [];
    };

    const ctx = {
      root: this.config.root,
      hasFile: (p) => files.has(p),
      fileFor: (p) => files.get(p) ?? null,
      allPaths: () => files.keys(),

      /** Any indexed path matching a pattern — used for project-type detection. */
      hasAnyMatching: (re) => {
        for (const p of files.keys()) if (re.test(p)) return true;
        return false;
      },

      /**
       * All files declaring a namespace, or all files of the longest declared
       * parent prefix. Returns [] when nothing matches.
       */
      findNamespaces,

      /**
       * The first file declaring a namespace, or null.
       *
       * Falls back to the longest declared prefix so nested namespaces resolve
       * when only an ancestor namespace is declared.
       */
      findNamespace: (ns) => findNamespaces(ns)[0] ?? null,
    };

    const setFile = this.store.stmt('UPDATE imports SET resolved_file_id = ? WHERE id = ?');
    const setExternal = this.store.stmt('UPDATE imports SET external_id = ? WHERE id = ?');
    const importMeta = new Map(); // importId -> { fileIds: number[], wildcard: boolean }

    for (const row of rows) {
      const pack = this.registry?.packFor(row.lang);
      const target = pack?.resolveImport?.(row.spec, row.from_path, ctx) ?? null;

      const resolvedIds = [];
      const seenIds = new Set();
      const addPath = (p) => {
        const f = p && files.get(p);
        if (f && !seenIds.has(f.id)) {
          seenIds.add(f.id);
          resolvedIds.push(f.id);
        }
      };

      if (target?.file) addPath(target.file);
      if (Array.isArray(target?.files)) {
        for (const p of target.files) addPath(p);
      }

      if (resolvedIds.length) {
        setFile.run(resolvedIds[0], row.id);
        importMeta.set(row.id, {
          fileIds: resolvedIds,
          wildcard: target?.wildcard === true,
        });
        continue;
      }

      if (target?.external) {
        const extId = this._externalId(target.external, row.symbol);
        setExternal.run(extId, row.id);
      }
      // A specifier neither resolvable nor recognisably external is left null.
      // It shows up in doctor's import-resolution rate rather than being
      // silently converted into a wrong edge.
    }

    return importMeta;
  }

  _externalId({ ecosystem, package: pkg }, symbol) {
    const existing = this.store.get(
      'SELECT id FROM externals WHERE ecosystem = ? AND package = ? AND symbol = ?',
      ecosystem, pkg, symbol ?? ''
    );
    if (existing) return existing.id;

    this.store.run(
      `INSERT INTO externals(ecosystem, package, symbol, source, use_count)
       VALUES(?, ?, ?, 'import', 0)`,
      ecosystem, pkg, symbol ?? ''
    );
    return this.store.get('SELECT last_insert_rowid() AS id').id;
  }

  /**
   * Repo-wide symbol table.
   *
   * Built once per resolve pass and held in memory: a per-reference SQL lookup
   * turns resolution into hundreds of thousands of queries, which dominated
   * index time before this was hoisted.
   */
  _buildSymbolTable() {
    const byName = new Map();     // name -> [{id, fileId, kind, rank, exported, secondary}]
    const byFileName = new Map(); // `${fileId}\0${name}` -> id

    const rows = this.store.all(
      `SELECT n.id, n.file_id, n.name, n.kind, n.is_exported, n.rank,
              p.kind AS parent_kind, f.path AS file_path
         FROM nodes n
         JOIN files f ON f.id = n.file_id
         LEFT JOIN nodes p ON p.id = n.parent_id
        WHERE n.kind != 'module'`
    );

    for (const r of rows) {
      const key = `${r.file_id}\0${r.name}`;
      // First definition wins within a file: an overload or re-assignment later
      // in the file should not displace the primary definition.
      if (!byFileName.has(key)) byFileName.set(key, r.id);

      // Keep function-local helpers, variables, and inline object-literal keys
      // in same-file lexical scope (`byFileName`) while excluding them from
      // repo-wide `byName` so they never hijack cross-file INFERRED calls.
      if (LOCAL_PARENT_KINDS.has(r.parent_kind) && LOCAL_SYMBOL_KINDS.has(r.kind)) {
        continue;
      }

      let list = byName.get(r.name);
      if (!list) byName.set(r.name, (list = []));
      list.push({
        id: r.id,
        fileId: r.file_id,
        kind: r.kind,
        exported: r.is_exported,
        rank: r.rank,
        secondary: SECONDARY_PATH.test(r.file_path),
      });
    }

    return { byName, byFileName };
  }

  _resolveRefs(symbols, fileIds, stats, importMeta = new Map()) {
    const where = fileIds?.length
      ? `WHERE r.file_id IN (${fileIds.map(() => '?').join(',')})`
      : '';
    const params = fileIds?.length ? fileIds : [];

    const refs = this.store.all(
      `SELECT r.id, r.file_id, r.src_id, r.name, r.receiver, r.kind, r.line,
              f.lang, f.path AS file_path
         FROM refs r JOIN files f ON f.id = r.file_id ${where}`,
      ...params
    );

    // Import bindings per file: { aliases: Map(alias -> binding), wildcards: number[] }
    const bindings = this._buildBindings(importMeta);

    const insertEdge = this.store.stmt(
      `INSERT INTO edges(src_id, dst_id, ext_id, kind, confidence, file_id, line)
       VALUES(?, ?, ?, ?, ?, ?, ?)`
    );
    const insertUnresolved = this.store.stmt(
      `INSERT INTO unresolved(file_id, line, name, kind, reason) VALUES(?, ?, ?, ?, ?)`
    );
    const bumpExternal = this.store.stmt(
      'UPDATE externals SET use_count = use_count + 1 WHERE id = ?'
    );

    let done = 0;
    for (const ref of refs) {
      if (this.onProgress && (done++ & 4095) === 0) this.onProgress(done - 1, refs.length);
      // Proven local/imported symbols win first; language built-ins are checked
      // BEFORE repo-wide INFERRED guessing so `arr.push()` or `Array.from()` is
      // never hijacked by an unrelated project symbol of the same name.
      const resolved =
        this._resolveExact(ref, symbols, bindings) ??
        this._asBuiltin(ref, symbols) ??
        this._resolveInferred(ref, symbols);

      if (!resolved) {
        insertUnresolved.run(ref.file_id, ref.line, ref.name, ref.kind, 'no-match');
        stats.unresolved++;
        bump(stats.byReason, 'no-match');
        continue;
      }

      if (resolved.externalId) {
        insertEdge.run(ref.src_id, null, resolved.externalId, ref.kind, resolved.confidence, ref.file_id, ref.line);
        bumpExternal.run(resolved.externalId);
        stats.external++;
        stats.edges++;
        continue;
      }

      // A symbol referring to itself (recursion) is real, but a self-edge adds
      // nothing to impact analysis and clutters caller lists.
      if (resolved.nodeId === ref.src_id) continue;

      insertEdge.run(ref.src_id, resolved.nodeId, null, ref.kind, resolved.confidence, ref.file_id, ref.line);
      stats.edges++;
      if (resolved.confidence === EXACT) stats.exact++;
      else stats.inferred++;
    }
  }

  /**
   * Classify a reference as a language built-in, if the pack declares one.
   *
   * Prototype methods require a receiver: a bare `filter()` is far more likely
   * to be a project helper than `Array.prototype.filter`, and misclassifying it
   * would hide a real edge. `x.filter()` is unambiguous enough to accept.
   * Static calls on runtime globals (`Array.from()`, `Buffer.byteLength()`)
   * also match when the root receiver is a declared global and not shadowed in
   * the current file.
   */
  _asBuiltin(ref, symbols) {
    const pack = this.registry?.packFor(ref.lang);
    const builtins = pack?.builtins;
    if (!builtins) return null;

    const isGlobal = !ref.receiver && builtins.globals?.has(ref.name);
    const isMethod = Boolean(ref.receiver && builtins.methods?.has(ref.name));
    let isGlobalStatic = false;
    if (ref.receiver && builtins.globals) {
      const rootSegment = String(ref.receiver).split(/[.\[]/)[0].trim();
      if (
        rootSegment &&
        builtins.globals.has(rootSegment) &&
        !symbols?.byFileName?.has(`${ref.file_id}\0${rootSegment}`)
      ) {
        isGlobalStatic = true;
      }
    }
    if (!isGlobal && !isMethod && !isGlobalStatic) return null;

    const id = this._externalId(
      { ecosystem: 'builtin', package: builtins.package ?? ref.lang },
      ref.name
    );
    return { externalId: id, confidence: EXACT };
  }

  _buildBindings(importMeta = new Map()) {
    const map = new Map(); // fileId -> { aliases: Map(alias -> binding), wildcards: number[] }
    const rows = this.store.all(
      `SELECT id, file_id, alias, symbol, resolved_file_id, external_id FROM imports`
    );

    const entryFor = (fileId) => {
      let entry = map.get(fileId);
      if (!entry) {
        entry = { aliases: new Map(), wildcards: [], _wildcardSet: new Set() };
        map.set(fileId, entry);
      }
      return entry;
    };

    for (const r of rows) {
      const meta = importMeta.get(r.id);
      const fileIds = meta?.fileIds?.length
        ? meta.fileIds
        : (r.resolved_file_id != null ? [r.resolved_file_id] : []);
      const isWildcard = meta?.wildcard === true || r.symbol === '*';

      const aliasKey = r.alias && r.alias !== '*'
        ? r.alias
        : (r.symbol && r.symbol !== '*' ? r.symbol : null);
      if (!aliasKey && !isWildcard) continue;

      const entry = entryFor(r.file_id);
      if (aliasKey) {
        entry.aliases.set(aliasKey, {
          fileIds,
          externalId: r.external_id,
          symbol: r.symbol === '*' ? null : r.symbol,
        });
      }
      if (isWildcard && fileIds.length) {
        for (const fid of fileIds) {
          if (!entry._wildcardSet.has(fid)) {
            entry._wildcardSet.add(fid);
            entry.wildcards.push(fid);
          }
        }
      }
    }
    return map;
  }

  _resolveExact(ref, symbols, bindings) {
    const fileBindings = bindings.get(ref.file_id);

    // 1. Member call through an imported binding: `db.users.find()` where `db`
    //    was imported. The receiver's root segment is the binding name.
    if (ref.receiver && fileBindings?.aliases) {
      const rootSegment = String(ref.receiver).split(/[.\[]/)[0].trim();
      const binding = fileBindings.aliases.get(rootSegment);
      if (binding) {
        if (binding.externalId) {
          return { externalId: binding.externalId, confidence: EXACT };
        }
        if (binding.fileIds?.length) {
          for (const fid of binding.fileIds) {
            const hit = symbols.byFileName.get(`${fid}\0${ref.name}`);
            if (hit) return { nodeId: hit, confidence: EXACT };
          }
        }
      }
    }

    // 2. Direct call of an imported name: `login()` where `login` was imported.
    if (fileBindings?.aliases) {
      const binding = fileBindings.aliases.get(ref.name);
      if (binding) {
        if (binding.externalId) return { externalId: binding.externalId, confidence: EXACT };
        if (binding.fileIds?.length) {
          const target = binding.symbol ?? ref.name;
          for (const fid of binding.fileIds) {
            const hit = symbols.byFileName.get(`${fid}\0${target}`);
            if (hit) return { nodeId: hit, confidence: EXACT };
          }
        }
      }
    }

    // 2b. Wildcard/namespace imports bring every symbol defined in their
    //     resolved files into scope.
    if (fileBindings?.wildcards?.length) {
      for (const fid of fileBindings.wildcards) {
        const hit = symbols.byFileName.get(`${fid}\0${ref.name}`);
        if (hit) return { nodeId: hit, confidence: EXACT };
      }
    }

    // 3. Defined in this same file — lexical scope, no import needed.
    const local = symbols.byFileName.get(`${ref.file_id}\0${ref.name}`);
    if (local) return { nodeId: local, confidence: EXACT };

    return null;
  }

  _resolveInferred(ref, symbols) {
    // 4/5. Fall back to the repo-wide name index. This is a guess, and it is
    //      labelled as one.
    const candidates = symbols.byName.get(ref.name);
    if (!candidates?.length) return null;

    if (candidates.length === 1) {
      return { nodeId: candidates[0].id, confidence: INFERRED };
    }

    // Prefer primary-source candidates over test/mock/fixture/example ones when
    // the caller itself is not in a secondary path.
    const callerSecondary = ref.file_path ? SECONDARY_PATH.test(ref.file_path) : false;
    let pool = candidates;
    if (!callerSecondary) {
      const primary = pool.filter((c) => !c.secondary);
      if (primary.length) pool = primary;
    }

    // Several definitions share the name. Prefer exported ones — an unexported
    // symbol in another file cannot be what this reference means.
    const exported = pool.filter((c) => c.exported);
    if (exported.length) pool = exported;

    // Prefer a callable when the reference is a call; a class field named
    // `handler` is rarely what `handler()` refers to.
    const kindPreferred = ref.kind === 'call'
      ? pool.filter((c) => c.kind === 'function' || c.kind === 'method')
      : [];
    const finalPool = kindPreferred.length ? kindPreferred : pool;

    // rank is computed from the call graph of the previous resolve pass (this
    // one hasn't run yet), so it is a stale but still meaningful tiebreaker —
    // better than the arbitrary row order SQLite happened to return.
    const best = finalPool.reduce((a, b) => (b.rank > a.rank ? b : a));

    return { nodeId: best.id, confidence: INFERRED, ambiguous: finalPool.length > 1 };
  }
}

function bump(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/**
 * Shared helper for pack `resolveImport` hooks: try a base path against a list
 * of candidate suffixes and return the first that exists in the index.
 */
export function tryCandidates(ctx, base, suffixes) {
  for (const suffix of suffixes) {
    const candidate = base + suffix;
    if (ctx.hasFile(candidate)) return candidate;
  }
  return null;
}

/** Normalize `a/b/../c` to `a/c` without touching the filesystem. */
export function normalizeRelative(base, spec) {
  const parts = base.split('/');
  parts.pop(); // drop the filename
  for (const seg of spec.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

export { relFromRoot };
