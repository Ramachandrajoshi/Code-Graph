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
 * through the import table, local/return/consensus-arg origin bindings, or
 * found in the same file's lexical scope. INFERRED means a name matched and
 * nothing contradicted it. An agent that acts on a wrong edge wastes far more
 * tokens than one that was told "this is a guess", and `cgraph doctor` reports
 * the ratio so the quality is visible rather than assumed.
 *
 * Resolution order, most reliable first:
 *   1.  receiver resolved through origin graph -> EXACT  (proven)
 *   2.  bare name via imports/origins/wildcard -> EXACT  (proven)
 *   3.  name defined in the same file          -> EXACT  (local scope)
 *   3a. bare call to unbound local param/var   -> skip   (lexical closure)
 *   3b. name/receiver is a language built-in   -> external EXACT (runtime)
 *   4.  name defined in exactly one file       -> INFERRED (unambiguous guess)
 *   5.  name defined in several files          -> INFERRED to the best-ranked
 *   6.  otherwise                              -> unresolved, with a reason
 */

import { relFromRoot } from './paths.js';

export const EXACT = 'EXACT';
export const INFERRED = 'INFERRED';

/**
 * Metadata `refs.kind` values that feed the in-memory origin graph and are
 * never emitted as `edges` or `unresolved`.
 */
export const META_KINDS = new Set([
  'bind', 'bind_prop', 'param', 'return', 'arg0', 'arg1', 'arg2', 'arg3', 'arg_opt',
]);

/** Sentinel returned when a bare call targets a lexical callback/local variable. */
const LOCAL_SKIP = Symbol('local-skip');

/** Maximum fixed-point iterations for cross-function origin propagation. */
const MAX_ORIGIN_PASSES = 5;

/** Parent kinds whose child locals/fields stay lexical and never enter repo-wide INFERRED matching. */
const LOCAL_PARENT_KINDS = new Set(['function', 'method', 'field']);
const LOCAL_SYMBOL_KINDS = new Set(['field', 'var', 'const', 'function']);

/** Paths whose symbols are tests, mocks, fixtures, or examples rather than primary source. */
const SECONDARY_PATH =
  /(^|\/)(tests?|__tests__|specs?|__mocks__|mocks?|fixtures?|examples?|samples?|bench(marks?)?)\/|[._-](test|spec)\.[^/]+$|_test\.[^/]+$/i;

const IDENT_RE = /^[A-Za-z_$][\w$]*/;
const LEADING_KW_RE = /^(?:await|new|return|yield)(?=\s|\()/;

/**
 * Parse a receiver or value expression into a clean member chain of identifier
 * segments, stripped of outer parens, leading keywords, call arguments, and
 * string literals. Returns [] when the expression is not a pure member/call
 * chain (e.g. `a + b`, `'str'.trim()`, `a ?? b`, object/array literals).
 *
 * @param {string|null|undefined} expr
 * @returns {string[]}
 */
export function parseReceiver(expr) {
  return parseReceiverSteps(expr).map((s) => s.name);
}

/**
 * Internal rich version of `parseReceiver` that preserves whether each segment
 * was called (`(...)`), subscripted (`[...]`), or passed a single string-literal
 * argument (e.g. `import('./mod.js')`, `require('node:module')`).
 */
function parseReceiverSteps(expr, depth = 0) {
  if (!expr || depth > 8) return [];
  const clean = unwrapOuter(String(expr));
  if (!clean) return [];

  const rawSegments = splitTopLevelMember(clean);
  if (!rawSegments.length) return [];

  // `new Foo(...)` yields an instance of the external itself; `foo(...)`
  // yields the function's return value. The resolver treats those differently,
  // so the distinction has to survive parsing (unwrapOuter strips the keyword).
  const constructed = isConstruction(expr);

  const steps = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i].trim();
    if (!seg) return [];

    if (i === 0 && seg[0] === '(') {
      const closeIdx = findMatchingDelim(seg, 0, '(', ')');
      if (closeIdx === -1) return [];
      const suffix = parseCallSuffix(seg.slice(closeIdx + 1));
      if (!suffix) return [];
      const inner = parseReceiverSteps(seg.slice(1, closeIdx), depth + 1);
      if (!inner.length) return [];
      if (suffix.called) {
        const last = inner[inner.length - 1];
        last.called = true;
        if (!last.stringArg && suffix.stringArg) last.stringArg = suffix.stringArg;
      }
      if (suffix.indexed) inner[inner.length - 1].indexed = true;
      steps.push(...inner);
      continue;
    }

    const m = IDENT_RE.exec(seg);
    if (!m) return [];
    const name = m[0];
    const suffix = parseCallSuffix(seg.slice(name.length));
    if (!suffix) return [];

    steps.push({
      name,
      called: suffix.called,
      indexed: suffix.indexed,
      stringArg: suffix.stringArg,
      constructed: steps.length === 0 && constructed,
    });
  }

  return steps;
}

/** True when the expression (outside balanced parens) begins a `new` call. */
function isConstruction(expr) {
  let s = String(expr).trim();
  while (s.length >= 2 && s[0] === '(' && findMatchingDelim(s, 0, '(', ')') === s.length - 1) {
    s = s.slice(1, -1).trim();
  }
  return /^new(?![\w$])/.test(s);
}

/** Strip trailing semicolons, whitespace, balanced outer parens, and leading keywords. */
function unwrapOuter(str) {
  let s = str.trim();
  while (s.endsWith(';')) s = s.slice(0, -1).trim();

  for (;;) {
    let changed = false;
    while (s.length >= 2 && s[0] === '(' && findMatchingDelim(s, 0, '(', ')') === s.length - 1) {
      s = s.slice(1, -1).trim();
      changed = true;
    }
    const kw = LEADING_KW_RE.exec(s);
    if (kw) {
      s = s.slice(kw[0].length).trim();
      changed = true;
    }
    if (!changed) break;
  }

  while (s.endsWith(';')) s = s.slice(0, -1).trim();
  return s;
}

/**
 * Find the matching closing delimiter for `openCh` at `start`, respecting nested
 * brackets and string literals. Returns -1 when unbalanced.
 */
function findMatchingDelim(s, start, openCh, closeCh) {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(s, i);
      if (i === -1) return -1;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Advance past a quoted or template string starting at `start`. Returns closing index or -1. */
function skipString(s, start) {
  const quote = s[start];
  for (let i = start + 1; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') { i++; continue; }
    if (quote === '`' && ch === '$' && s[i + 1] === '{') {
      const endBrace = findMatchingDelim(s, i + 1, '{', '}');
      if (endBrace === -1) return -1;
      i = endBrace;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

/**
 * Split `s` on top-level member separators (`.`, `?.`, `->`, `::`), ignoring
 * everything inside balanced `(...)`, `[...]`, `{...}`, or string literals.
 */
function splitTopLevelMember(s) {
  const parts = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipString(s, i);
      if (end === -1) return [];
      i = end;
      continue;
    }
    if (ch === '(') { paren++; continue; }
    if (ch === ')') { if (--paren < 0) return []; continue; }
    if (ch === '[') { bracket++; continue; }
    if (ch === ']') { if (--bracket < 0) return []; continue; }
    if (ch === '{') { brace++; continue; }
    if (ch === '}') { if (--brace < 0) return []; continue; }

    if (paren === 0 && bracket === 0 && brace === 0) {
      if (ch === '?' && s[i + 1] === '.') {
        // Optional call `fn?.()` or optional subscript `arr?.[0]` stays on the same segment.
        const after = s[i + 2];
        if (after === '(' || after === '[') { i++; continue; }
        parts.push(s.slice(start, i));
        i++;
        start = i + 1;
      } else if (ch === '.') {
        parts.push(s.slice(start, i));
        start = i + 1;
      } else if ((ch === '-' && s[i + 1] === '>') || (ch === ':' && s[i + 1] === ':')) {
        parts.push(s.slice(start, i));
        i++;
        start = i + 1;
      }
    }
  }

  if (paren !== 0 || bracket !== 0 || brace !== 0) return [];
  parts.push(s.slice(start));
  return parts;
}

/**
 * Validate and summarize the tail of a segment after its identifier (e.g.
 * `(args)`, `?.(args)`, `[0]`, `!`, `<T>(args)`). Returns null if the tail
 * contains operators or unexpected tokens (like `+ b`, `?? c`, `=> ...`).
 */
function parseCallSuffix(rest) {
  let i = 0;
  let called = false;
  let indexed = false;
  let stringArg = null;

  while (i < rest.length) {
    while (i < rest.length && /\s/.test(rest[i])) i++;
    if (i >= rest.length) break;

    const ch = rest[i];
    if (ch === '!') { i++; continue; }
    if (ch === '?' && rest[i + 1] === '.' && (rest[i + 2] === '(' || rest[i + 2] === '[')) {
      i += 2;
      continue;
    }
    if (ch === '(') {
      const end = findMatchingDelim(rest, i, '(', ')');
      if (end === -1) return null;
      if (!called) stringArg = extractSingleStringArg(rest.slice(i + 1, end));
      called = true;
      i = end + 1;
      continue;
    }
    if (ch === '[') {
      const end = findMatchingDelim(rest, i, '[', ']');
      if (end === -1) return null;
      indexed = true;
      i = end + 1;
      continue;
    }
    if (ch === '<') {
      const end = findMatchingDelim(rest, i, '<', '>');
      if (end === -1) return null;
      // Only treat `<...>` as generic type arguments when immediately followed by `(`.
      let j = end + 1;
      while (j < rest.length && /\s/.test(rest[j])) j++;
      if (rest[j] !== '(') return null;
      i = j;
      continue;
    }
    return null;
  }

  return { called, indexed, stringArg };
}

/** If `inner` is a single quoted string literal, return its unquoted text; else null. */
function extractSingleStringArg(inner) {
  const s = inner.trim();
  if (s.length < 2) return null;
  const q = s[0];
  if (q !== "'" && q !== '"' && q !== '`') return null;
  if (q === '`' && s.includes('${')) return null;
  const end = skipString(s, 0);
  if (end !== s.length - 1) return null;
  return s.slice(1, -1);
}

/** Strip leading line/block comments and whitespace from a snippet. */
function stripLeadingComments(s) {
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === '/' && s[i + 1] === '/') {
      const nl = s.indexOf('\n', i + 2);
      if (nl === -1) return '';
      i = nl + 1;
      continue;
    }
    if (s[i] === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end === -1) return '';
      i = end + 2;
      continue;
    }
    break;
  }
  return s.slice(i);
}

/**
 * If `expr` is a single brace-delimited object literal (`{ a() {}, b: 1, c }`),
 * return the Set of its top-level identifier keys; otherwise return null.
 */
function parseObjectLiteralKeys(expr) {
  if (!expr) return null;
  const clean = unwrapOuter(String(expr));
  if (!clean || clean[0] !== '{') return null;
  if (findMatchingDelim(clean, 0, '{', '}') !== clean.length - 1) return null;

  const body = clean.slice(1, -1);
  const entries = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipString(body, i);
      if (end === -1) return null;
      i = end;
      continue;
    }
    if (ch === '/' && body[i + 1] === '/') {
      const nl = body.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '/' && body[i + 1] === '*') {
      const end = body.indexOf('*/', i + 2);
      if (end === -1) return null;
      i = end + 1;
      continue;
    }
    if (ch === '(') { paren++; continue; }
    if (ch === ')') { if (--paren < 0) return null; continue; }
    if (ch === '[') { bracket++; continue; }
    if (ch === ']') { if (--bracket < 0) return null; continue; }
    if (ch === '{') { brace++; continue; }
    if (ch === '}') { if (--brace < 0) return null; continue; }

    if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      entries.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (paren !== 0 || bracket !== 0 || brace !== 0) return null;
  entries.push(body.slice(start));

  const keys = new Set();
  for (const raw of entries) {
    let part = stripLeadingComments(raw).trim();
    if (!part || part.startsWith('...')) continue;
    // Strip optional method modifiers (`async`, `get`, `set`, `static`, `*`).
    for (let k = 0; k < 3; k++) {
      const mod = part.match(/^(?:(?:async|get|set|static)(?=\s|\*)|\*)\s*/);
      if (!mod) break;
      part = part.slice(mod[0].length);
    }
    const idMatch = part.match(IDENT_RE);
    if (!idMatch) continue;
    const key = idMatch[0];
    const after = part.slice(key.length).trim();
    if (after === '' || after[0] === ':' || after[0] === '(') {
      keys.add(key);
    }
  }
  return keys.size ? keys : null;
}

/**
 * If `expr` is an array literal or a single string literal, return which.
 *
 * These are the two values a bind can prove without any origin graph: `[]`
 * and `'text'` are runtime values by construction, so a method call on them
 * (`results.push(...)`, `text.trim()`) is proven, not guessed — even when the
 * project defines a method of the same name. Object literals are handled
 * separately: their keys become an origin (`parseObjectLiteralKeys`).
 */
function parseLiteralOriginKind(expr) {
  if (!expr) return null;
  const clean = unwrapOuter(String(expr));
  if (!clean) return null;
  if (clean[0] === '[' && findMatchingDelim(clean, 0, '[', ']') === clean.length - 1) {
    return 'array';
  }
  const q = clean[0];
  if (q === "'" || q === '"' || q === '`') {
    const end = skipString(clean, 0);
    if (end === clean.length - 1) return 'string';
  }
  return null;
}

/** Test whether `ident` appears as a whole identifier inside `text`. */
function hasIdentifier(text, ident) {
  if (!text || !ident) return false;
  let idx = text.indexOf(ident);
  while (idx !== -1) {
    const before = idx > 0 ? text[idx - 1] : '';
    const after = idx + ident.length < text.length ? text[idx + ident.length] : '';
    if (!/[\w$]/.test(before) && !/[\w$]/.test(after)) return true;
    idx = text.indexOf(ident, idx + 1);
  }
  return false;
}

/**
 * Apply the external-origin boundary to a step chain.
 *
 * An external origin proves where a value came from, not what it is. It
 * survives property access (`sqlite.DatabaseSync`) and calling the external
 * itself (`new Worker()`, `express()`: an instance or product of that very
 * export), but a call or subscript on any LATER step (`fs.readFileSync(p)`,
 * `db.prepare(sql).all()`, `pkg.items[0]`) yields a value of unknown type.
 * Carrying the external's identity past that point labels `text.replace()` a
 * call into `node:fs` and `rows.slice()` a call into `DatabaseSync`, so the
 * origin is marked `derived` instead: provably not project code, but untyped.
 *
 * @param {object} origin external origin produced at step `k`
 * @param {object[]} steps the full parsed chain
 * @param {number} k index of the step that produced `origin`
 * @param {boolean} followLastReturn whether a trailing call is evaluated
 */
function deriveExternal(origin, steps, k, followLastReturn) {
  if (origin.derived) return origin;
  const at = steps[k];
  // Calling an imported function yields its RETURN VALUE, not the function:
  // `execFileSync(...)` is a string, `createHash(...)` a Hash. Constructing
  // (`new Worker()`) yields an instance of the external itself and keeps its
  // identity; a subscript yields an element of unknown type.
  if (at?.called && !at.constructed) return { externalId: origin.externalId, derived: true };
  if (at?.indexed) return { externalId: origin.externalId, derived: true };
  for (let j = k + 1; j < steps.length; j++) {
    const s = steps[j];
    if (s.indexed || (s.called && (j < steps.length - 1 || followLastReturn))) {
      return { externalId: origin.externalId, derived: true };
    }
  }
  return origin;
}

/** Nearest enclosing class node for `nodeId`, or null. */
function enclosingClass(nodeId, symbols) {
  let cur = nodeId;
  while (cur != null) {
    if (symbols.kindOf.get(cur) === 'class') return cur;
    cur = symbols.parentOf.get(cur) ?? null;
  }
  return null;
}

/**
 * Consensus merge across proven candidate origins.
 *
 * Returns a single Origin only when every candidate agrees on the same
 * `(fileId, externalId)` and does not conflict across two distinct classes or
 * interfaces in the same file. Otherwise returns null (refuse to guess).
 */
function mergeConsensus(origins, symbols) {
  if (!origins.length) return null;
  const first = origins[0];
  const fileId = first.fileId ?? null;
  const externalId = first.externalId ?? null;
  let nodeId = first.nodeId ?? null;
  let fileIds = first.fileIds ?? null;
  let literalKeys = first.literalKeys ? new Set(first.literalKeys) : null;
  // One derived candidate makes the merge derived: claiming the external's
  // own type for a value that is sometimes a call result would overstate it.
  let derived = Boolean(first.derived);
  let builtin = Boolean(first.builtin);

  for (let i = 1; i < origins.length; i++) {
    const o = origins[i];
    if (o.derived) derived = true;
    if (Boolean(o.builtin) !== builtin) return null;
    if ((o.fileId ?? null) !== fileId || (o.externalId ?? null) !== externalId) {
      return null;
    }
    if ((literalKeys != null) !== (o.literalKeys != null)) {
      return null;
    }
    if (literalKeys && o.literalKeys) {
      for (const k of literalKeys) {
        if (!o.literalKeys.has(k)) literalKeys.delete(k);
      }
      if (!literalKeys.size) return null;
    }
    if (o.nodeId != null) {
      if (nodeId == null) {
        nodeId = o.nodeId;
      } else if (nodeId !== o.nodeId) {
        const k1 = symbols.kindOf.get(nodeId);
        const k2 = symbols.kindOf.get(o.nodeId);
        if ((k1 === 'class' || k1 === 'interface') && (k2 === 'class' || k2 === 'interface')) {
          return null;
        }
        nodeId = null;
      }
    }
    if (!fileIds && o.fileIds) fileIds = o.fileIds;
  }

  if (externalId != null) return derived ? { externalId, derived: true } : { externalId };
  if (fileId != null) {
    const merged = literalKeys
      ? { fileId, nodeId, fileIds, literalKeys }
      : { fileId, nodeId, fileIds };
    if (builtin) merged.builtin = true;
    return merged;
  }
  return null;
}

function sameOrigin(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if ((a.fileId ?? null) !== (b.fileId ?? null)
    || (a.nodeId ?? null) !== (b.nodeId ?? null)
    || (a.externalId ?? null) !== (b.externalId ?? null)
    || Boolean(a.derived) !== Boolean(b.derived)
    || Boolean(a.builtin) !== Boolean(b.builtin)) {
    return false;
  }
  if ((a.literalKeys?.size ?? 0) !== (b.literalKeys?.size ?? 0)) return false;
  if (a.literalKeys) {
    for (const k of a.literalKeys) {
      if (!b.literalKeys?.has(k)) return false;
    }
  }
  return true;
}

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
    // Per-pass caches: externals are pruned and the symbol table rebuilt
    // between runs, so nothing here may outlive one.
    this._methodNames = new Map();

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
      this.store.all('SELECT id, path, lang FROM files ORDER BY id').map((f) => [f.path, f])
    );
    const rows = this.store.all(
      `SELECT i.id, i.file_id, i.spec, i.symbol, f.path AS from_path, f.lang
         FROM imports i JOIN files f ON f.id = i.file_id
        WHERE i.resolved_file_id IS NULL AND i.external_id IS NULL
        ORDER BY i.id`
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
          WHERE n.kind = 'module' AND n.name NOT LIKE '%/%'
          ORDER BY n.id`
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
   * Repo-wide symbol table and lexical scope hierarchy.
   *
   * Built once per resolve pass and held in memory: a per-reference SQL lookup
   * turns resolution into hundreds of thousands of queries, which dominated
   * index time before this was hoisted.
   */
  _buildSymbolTable() {
    const byName = new Map();       // name -> [{id, fileId, kind, rank, exported, secondary}]
    const byFileName = new Map();   // `${fileId}\0${name}` -> id
    const byParentName = new Map(); // `${parentId}\0${name}` -> id
    const parentOf = new Map();     // nodeId -> parentId
    const kindOf = new Map();       // nodeId -> kind
    const fileOf = new Map();       // nodeId -> fileId
    const signatureOf = new Map();  // nodeId -> signature
    const startLineOf = new Map();  // nodeId -> startLine
    const moduleOfFile = new Map(); // fileId -> synthetic module nodeId
    const siblingsOf = new Map();   // nodeId -> ids sharing its parent AND name (only when > 1)
    const methodNamesByLang = new Map(); // lang -> Set<method name>

    const rows = this.store.all(
      `SELECT n.id, n.file_id, n.parent_id, n.name, n.kind, n.is_exported, n.rank,
              n.signature, n.start_line, p.kind AS parent_kind, f.path AS file_path, f.lang
         FROM nodes n
         JOIN files f ON f.id = n.file_id
         LEFT JOIN nodes p ON p.id = n.parent_id
        ORDER BY n.id`
    );

    for (const r of rows) {
      parentOf.set(r.id, r.parent_id ?? null);
      kindOf.set(r.id, r.kind);
      fileOf.set(r.id, r.file_id);
      signatureOf.set(r.id, r.signature ?? null);
      startLineOf.set(r.id, r.start_line);

      if (r.kind === 'module') {
        if (!moduleOfFile.has(r.file_id)) moduleOfFile.set(r.file_id, r.id);
        continue;
      }

      if (r.parent_id != null) {
        const pkey = `${r.parent_id}\0${r.name}`;
        const first = byParentName.get(pkey);
        if (first === undefined) byParentName.set(pkey, r.id);
        else {
          // `[{ ask() {} }, { ask() {} }]` gives the array two `ask` children;
          // byParentName keeps the first, siblingsOf remembers all of them.
          let group = siblingsOf.get(first);
          if (!group) siblingsOf.set(first, (group = [first]));
          group.push(r.id);
          siblingsOf.set(r.id, group);
        }
      }

      if (r.kind === 'method') {
        let set = methodNamesByLang.get(r.lang);
        if (!set) methodNamesByLang.set(r.lang, (set = new Set()));
        set.add(r.name);
      }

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

    return {
      byName, byFileName, byParentName,
      parentOf, kindOf, fileOf, signatureOf, startLineOf, moduleOfFile,
      siblingsOf, methodNamesByLang,
    };
  }

  /**
   * Build the in-memory origin graph from metadata `refs` rows (`META_KINDS`).
   *
   * Propagates proven origins through local variable bindings, class property
   * assignments, function return expressions, and consensus-only call-site
   * arguments across a bounded fixed-point loop. Never guesses when callers
   * disagree or when an expression cannot be traced back to a proven symbol.
   */
  _buildOriginGraph(symbols, bindings) {
    const metaList = [...META_KINDS].map((k) => `'${k}'`).join(',');
    const metaRefs = this.store.all(
      `SELECT r.id, r.file_id, r.src_id, r.name, r.receiver, r.kind, r.line
         FROM refs r
        WHERE r.kind IN (${metaList})
        ORDER BY r.id`
    );

    // Per-file runtime builtins, for the origin graph's literal/constructor
    // checks. Language knowledge stays in the packs; core only asks them.
    const langOfFile = new Map(
      this.store.all('SELECT id, lang FROM files').map((f) => [f.id, f.lang])
    );
    const builtinsCache = new Map(); // lang -> builtins | null
    const builtinsFor = (fileId) => {
      const lang = langOfFile.get(fileId);
      if (lang == null) return null;
      let builtins = builtinsCache.get(lang);
      if (builtins === undefined) {
        builtins = this.registry?.packFor(lang)?.builtins ?? null;
        builtinsCache.set(lang, builtins);
      }
      return builtins;
    };

    const localVars = new Map();          // scopeId -> Set<varName>
    const moduleParams = new Map();       // moduleId -> Map<paramName, number[]> (lines of anonymous callback params)
    const paramsOf = new Map();           // fnId -> string[] (own formal params in source order)
    const paramsSetOf = new Map();        // fnId -> Set<string>
    const returnsByFn = new Map();        // fnId -> Ref[]
    const bindRefs = [];                  // bind & bind_prop rows
    const typedParamRefs = [];            // param rows with explicit type receiver
    const argRefs = [];                   // arg0 | arg1 | arg2 | arg3 | arg_opt rows

    const addLocal = (scopeId, name) => {
      if (!name || name.includes('.')) return;
      let set = localVars.get(scopeId);
      if (!set) localVars.set(scopeId, (set = new Set()));
      set.add(name);
    };

    const isOwnParam = (fnId, paramName, paramLine) => {
      const sig = symbols.signatureOf.get(fnId);
      if (sig && sig.length < 195) return hasIdentifier(sig, paramName);
      const startLine = symbols.startLineOf.get(fnId);
      return startLine == null || paramLine <= startLine + 10;
    };

    for (const r of metaRefs) {
      if (r.kind === 'param') {
        addLocal(r.src_id, r.name);
        if (symbols.kindOf.get(r.src_id) === 'module') {
          let map = moduleParams.get(r.src_id);
          if (!map) moduleParams.set(r.src_id, (map = new Map()));
          let lines = map.get(r.name);
          if (!lines) map.set(r.name, (lines = []));
          lines.push(r.line);
        }
        if (isOwnParam(r.src_id, r.name, r.line)) {
          let set = paramsSetOf.get(r.src_id);
          if (!set) {
            set = new Set();
            paramsSetOf.set(r.src_id, set);
            paramsOf.set(r.src_id, []);
          }
          if (!set.has(r.name)) {
            set.add(r.name);
            paramsOf.get(r.src_id).push(r.name);
          }
        }
        if (r.receiver) typedParamRefs.push(r);
      } else if (r.kind === 'bind') {
        addLocal(r.src_id, r.name);
        if (r.receiver) bindRefs.push(r);
      } else if (r.kind === 'bind_prop') {
        const eq = r.name.indexOf('=');
        const localVar = eq === -1 ? r.name : r.name.slice(eq + 1);
        addLocal(r.src_id, localVar);
        if (r.receiver) bindRefs.push(r);
      } else if (r.kind === 'return') {
        let list = returnsByFn.get(r.src_id);
        if (!list) returnsByFn.set(r.src_id, (list = []));
        list.push(r);
      } else {
        argRefs.push(r);
      }
    }

    // Per-scope variable bindings: scopeId -> Map<varName, Array<{ refId, line, origin }>>
    const scopeBindings = new Map();
    // Class instance fields: classId -> Map<propName, Origin>
    let classFields = new Map();
    // Function/method return origins: fnId -> Origin
    const returnOrigin = new Map();
    // Consensus call-site argument origins: calleeId -> Map<paramName, Origin>
    let propagatedParams = new Map();
    // Explicit typed params (never overwritten by call-site propagation).
    const explicitParams = new Set();

    const setScopeBinding = (scopeId, varName, refId, line, origin) => {
      let vars = scopeBindings.get(scopeId);
      if (!vars) scopeBindings.set(scopeId, (vars = new Map()));
      let entries = vars.get(varName);
      if (!entries) vars.set(varName, (entries = []));
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].refId === refId) {
          if (sameOrigin(entries[i].origin, origin)) return false;
          entries[i].origin = origin;
          return true;
        }
      }
      entries.push({ refId, line, origin });
      return true;
    };

    const lookupInEntries = (entries, line, allowAnyLine) => {
      if (!entries?.length) return null;
      let best = null;
      for (const e of entries) {
        if (e.line <= line) best = e.origin;
        else break;
      }
      if (best) return best;
      return allowAnyLine ? entries[0].origin : null;
    };

    /** Look up `varName` in local/lexical scope bindings and propagated params only. */
    const lookupBoundVar = (varName, srcId, line) => {
      const isThisProp = varName.startsWith('this.') || varName.startsWith('self.');
      let cur = srcId;
      while (cur != null) {
        const entries = scopeBindings.get(cur)?.get(varName);
        if (entries) {
          const hit = lookupInEntries(entries, line, isThisProp || cur !== srcId);
          if (hit) return hit;
        }
        const propOrigin = propagatedParams.get(cur)?.get(varName);
        if (propOrigin) return propOrigin;
        cur = symbols.parentOf.get(cur) ?? null;
      }
      return null;
    };

    const isInlineObjectField = (nodeId) => {
      if (symbols.kindOf.get(nodeId) !== 'field') return false;
      const pk = symbols.kindOf.get(symbols.parentOf.get(nodeId));
      return LOCAL_PARENT_KINDS.has(pk);
    };

    /** Look up `varName` across scope bindings, imports, wildcards, and same-file symbols. */
    const lookupVar = (varName, fileId, srcId, line) => {
      const bound = lookupBoundVar(varName, srcId, line);
      if (bound) return bound;

      const fileBindings = bindings.get(fileId);
      if (fileBindings?.aliases) {
        const binding = fileBindings.aliases.get(varName);
        if (binding) {
          if (binding.externalId) return { externalId: binding.externalId };
          if (binding.fileIds?.length) {
            const sym = binding.symbol ?? varName;
            for (const fid of binding.fileIds) {
              const hit = symbols.byFileName.get(`${fid}\0${sym}`)
                ?? (binding.symbol === 'default' ? symbols.byFileName.get(`${fid}\0${varName}`) : undefined);
              if (hit) return { fileId: fid, nodeId: hit, fileIds: binding.fileIds };
            }
            return { fileId: binding.fileIds[0], nodeId: null, fileIds: binding.fileIds };
          }
        }
      }

      if (fileBindings?.wildcards?.length) {
        for (const fid of fileBindings.wildcards) {
          const hit = symbols.byFileName.get(`${fid}\0${varName}`);
          if (hit && !isInlineObjectField(hit)) return { fileId: fid, nodeId: hit, fileIds: null };
        }
      }

      let cur = srcId;
      while (cur != null) {
        const hit = symbols.byParentName.get(`${cur}\0${varName}`);
        if (hit && !isInlineObjectField(hit)) return { fileId, nodeId: hit, fileIds: null };
        cur = symbols.parentOf.get(cur) ?? null;
      }
      const sameFile = symbols.byFileName.get(`${fileId}\0${varName}`);
      if (sameFile && !isInlineObjectField(sameFile)) return { fileId, nodeId: sameFile, fileIds: null };

      return null;
    };

    const followReturn = (origin, seen) => {
      let cur = origin;
      for (let hops = 0; hops < 4; hops++) {
        if (!cur || cur.externalId != null || cur.nodeId == null) break;
        const kind = symbols.kindOf.get(cur.nodeId);
        if (kind !== 'function' && kind !== 'method') break;
        if (seen.has(cur.nodeId)) break;
        const ret = returnOrigin.get(cur.nodeId);
        if (!ret) break;
        seen.add(cur.nodeId);
        cur = ret;
      }
      return cur;
    };

    /**
     * Resolve a parsed step chain in `(fileId, srcId, line)`.
     * When `followLastReturn` is true, a trailing call step follows its
     * target's `returnOrigin`; when false (resolving a callee itself), it stops
     * at the callee node.
     */
    const resolveSteps = (steps, fileId, srcId, line, { followLastReturn = true } = {}) => {
      if (!steps.length) return null;
      const seen = new Set();

      const step0 = steps[0];
      let origin = null;
      let startIdx = 1;

      // Dynamic import / require call whose literal specifier was resolved in `imports`.
      if (step0.called && step0.stringArg) {
        const imp = bindings.get(fileId)?.bySpec?.get(step0.stringArg);
        if (imp) {
          if (imp.externalId) origin = { externalId: imp.externalId };
          else if (imp.fileIds?.length) origin = { fileId: imp.fileIds[0], nodeId: null, fileIds: imp.fileIds };
        }
      }

      // `this` / `self` instance access.
      if (!origin && (step0.name === 'this' || step0.name === 'self')) {
        if (steps.length >= 2) {
          const directProp = lookupBoundVar(`${step0.name}.${steps[1].name}`, srcId, line)
            ?? (step0.name === 'self' ? lookupBoundVar(`this.${steps[1].name}`, srcId, line) : null);
          if (directProp) {
            origin = directProp;
            startIdx = 2;
            if (origin.externalId) return deriveExternal(origin, steps, 1, followLastReturn);
            if (steps[1].called && (steps.length > 2 || followLastReturn)) {
              origin = followReturn(origin, seen);
              if (origin.externalId) return deriveExternal(origin, steps, 1, followLastReturn);
            }
            if (steps[1].indexed) return null;
          }
        }
        if (!origin) {
          const cls = enclosingClass(srcId, symbols);
          if (cls != null) origin = { fileId, nodeId: cls, fileIds: null };
        }
      }

      if (!origin) {
        origin = lookupVar(step0.name, fileId, srcId, line);
      }
      if (!origin && step0.called && !step0.indexed
        && builtinsFor(fileId)?.globals?.has(step0.name)) {
        // `new Map()` / `new Set()` / `new Date()`: a declared runtime
        // constructor produces a runtime value — provably not project code,
        // and not an import either. Local bindings win first (a variable
        // named `Map` shadows the constructor); this only fills the gap.
        origin = { fileId, builtin: true };
      }
      if (!origin) return null;
      if (origin.externalId) return deriveExternal(origin, steps, 0, followLastReturn);

      if (startIdx === 1) {
        if (step0.called && (steps.length > 1 || followLastReturn)) {
          origin = followReturn(origin, seen);
          if (origin.externalId) return deriveExternal(origin, steps, 0, followLastReturn);
        }
        if (step0.indexed) return null;
      }

      for (let i = startIdx; i < steps.length; i++) {
        const step = steps[i];
        const isLast = i === steps.length - 1;
        if (origin.externalId) return deriveExternal(origin, steps, i - 1, followLastReturn);

        const targetFileId = origin.fileId;
        const targetNodeId = origin.nodeId;
        let next = null;

        // An inline object-literal origin only exposes its declared top-level keys.
        if (origin.literalKeys && !origin.literalKeys.has(step.name)) {
          return null;
        }

        // A runtime value (`[]`, `new Map()`, a string literal) exposes the
        // runtime's own methods — those resolve EXACT in `_resolveExact`. But
        // what one of those methods RETURNS is unknown (`Map#get` hands back
        // whatever was stored, often a project object), so the chain stops
        // here; a receiver that ends in such a call is still handled by the
        // resolver's builtin-chain check. An array literal's element shape is
        // the exception: it is visible in the symbol table (a `for..of` over
        // `QUESTIONS` binds elements to the array node's children), so member
        // lookup by nodeId below still applies for non-method names.
        if (origin.builtin && builtinsFor(origin.fileId)?.methods?.has(step.name)) {
          return null;
        }

        if (targetNodeId != null) {
          // 1. Class instance field (`this.prop` / typed class field).
          next = classFields.get(targetNodeId)?.get(step.name) ?? null;

          // 2. Local binding inside factory/function/class scope (`store` in `buildFixture`, etc.).
          if (!next) {
            const entries = scopeBindings.get(targetNodeId)?.get(step.name)
              ?? scopeBindings.get(targetNodeId)?.get(`this.${step.name}`)
              ?? scopeBindings.get(targetNodeId)?.get(`self.${step.name}`);
            if (entries?.length) next = entries[entries.length - 1].origin;
          }

          // 3. Consensus-propagated parameter of a factory returning `{ param }`.
          if (!next) {
            next = propagatedParams.get(targetNodeId)?.get(step.name) ?? null;
          }

          // 4. Direct child definition (`Store#open`, `buildFixture#cleanup`, `PackRegistry#dispose`).
          if (!next) {
            const memberId = symbols.byParentName.get(`${targetNodeId}\0${step.name}`);
            if (memberId != null) next = { fileId: targetFileId, nodeId: memberId, fileIds: null };
          }
        }

        // 5. File-level symbol on target file(s), refusing to cross into a sibling class
        //    or leak out of an inline object literal.
        if (!next && !origin.literalKeys) {
          const fids = origin.fileIds?.length ? origin.fileIds : [targetFileId];
          for (const fid of fids) {
            const memberId = symbols.byFileName.get(`${fid}\0${step.name}`);
            if (memberId == null) continue;
            if (targetNodeId != null && symbols.kindOf.get(targetNodeId) === 'class') {
              const mp = symbols.parentOf.get(memberId);
              if (mp !== targetNodeId && symbols.kindOf.get(mp) === 'class') continue;
            }
            next = { fileId: fid, nodeId: memberId, fileIds: null };
            break;
          }
        }

        if (!next) return null;
        origin = next;
        if (origin.externalId) return deriveExternal(origin, steps, i, followLastReturn);

        if (step.called && (!isLast || followLastReturn)) {
          origin = followReturn(origin, seen);
          if (origin.externalId) return deriveExternal(origin, steps, i, followLastReturn);
        }
        if (step.indexed) return null;
      }

      return origin;
    };

    const isLocalVar = (srcId, name) => {
      let cur = srcId;
      while (cur != null && symbols.kindOf.get(cur) !== 'module') {
        if (localVars.get(cur)?.has(name)) return true;
        cur = symbols.parentOf.get(cur) ?? null;
      }
      return false;
    };

    const isModuleParam = (moduleId, name, line) => {
      const lines = moduleParams.get(moduleId)?.get(name);
      if (!lines?.length) return false;
      for (const pl of lines) {
        if (pl <= line) return true;
      }
      return false;
    };

    if (!metaRefs.length) {
      return { resolveSteps, lookupBoundVar, isLocalVar, isModuleParam };
    }

    // Pre-parse expressions once so fixed-point passes stay fast.
    const parsedReturns = new Map();
    for (const [fnId, refs] of returnsByFn) {
      const items = [];
      for (const r of refs) {
        const expr = r.receiver || r.name;
        const steps = parseReceiverSteps(expr);
        if (steps.length) {
          items.push({ ref: r, steps, literalKind: null });
        } else {
          const literalKind = parseLiteralOriginKind(expr);
          if (literalKind) items.push({ ref: r, steps: null, literalKind });
        }
      }
      if (items.length) parsedReturns.set(fnId, items);
    }

    const parsedBinds = [];
    for (const r of bindRefs) {
      const steps = parseReceiverSteps(r.receiver);
      if (!steps.length) {
        if (r.kind === 'bind') {
          const literalKeys = parseObjectLiteralKeys(r.receiver);
          if (literalKeys) {
            parsedBinds.push({ ref: r, localVar: r.name, isPropBind: false, steps: null, literalKeys, literalKind: null });
            continue;
          }
          const literalKind = parseLiteralOriginKind(r.receiver);
          if (literalKind) {
            parsedBinds.push({ ref: r, localVar: r.name, isPropBind: false, steps: null, literalKeys: null, literalKind });
          }
        }
        continue;
      }
      if (r.kind === 'bind_prop') {
        const eq = r.name.indexOf('=');
        const prop = eq === -1 ? r.name : r.name.slice(0, eq);
        const localVar = eq === -1 ? r.name : r.name.slice(eq + 1);
        steps.push({ name: prop, called: false, indexed: false, stringArg: null });
        parsedBinds.push({ ref: r, localVar, isPropBind: true, steps, literalKeys: null });
      } else {
        parsedBinds.push({ ref: r, localVar: r.name, isPropBind: false, steps, literalKeys: null });
      }
    }

    const parsedTypedParams = [];
    for (const r of typedParamRefs) {
      const steps = parseReceiverSteps(r.receiver);
      if (steps.length) parsedTypedParams.push({ ref: r, steps });
    }

    const parsedArgs = [];
    for (const r of argRefs) {
      const calleeSteps = parseReceiverSteps(r.receiver);
      if (!calleeSteps.length) continue;
      if (r.kind === 'arg_opt') {
        const eq = r.name.indexOf('=');
        const key = eq === -1 ? r.name : r.name.slice(0, eq);
        const valExpr = eq === -1 ? r.name : r.name.slice(eq + 1);
        const valSteps = parseReceiverSteps(valExpr);
        if (!valSteps.length) continue;
        parsedArgs.push({ ref: r, calleeSteps, isOpt: true, key, argIndex: -1, valSteps });
      } else {
        const argIndex = Number(r.kind.slice(3));
        const valSteps = parseReceiverSteps(r.name);
        if (!valSteps.length) continue;
        parsedArgs.push({ ref: r, calleeSteps, isOpt: false, key: null, argIndex, valSteps });
      }
    }

    // Multi-pass fixed point.
    for (let pass = 0; pass < MAX_ORIGIN_PASSES; pass++) {
      let changed = false;

      // (a) Return origins.
      for (const [fnId, items] of parsedReturns) {
        const origins = [];
        for (const { ref, steps, literalKind } of items) {
          const origin = literalKind
            ? {
                fileId: ref.file_id,
                nodeId: literalKind === 'array' ? ref.src_id : null,
                fileIds: null,
                builtin: true,
              }
            : resolveSteps(steps, ref.file_id, ref.src_id, ref.line, { followLastReturn: true });
          if (origin) origins.push(origin);
        }
        let next = null;
        if (origins.length) {
          next = mergeConsensus(origins, symbols);
          if (!next && origins.every((o) => o.externalId != null)) {
            // Every candidate is an external, but they disagree: `openDatabase`
            // hands back `DatabaseSync` or the `better-sqlite3` fallback, and
            // there is no single origin to prove. The first in source order is
            // the claim the graph carries — marked `derived`, because the value
            // is provably a library product without being provably that
            // library's own type. Handle calls on it (`db.prepare`, `db.exec`)
            // still resolve EXACT to the named driver; value-method calls fall
            // to the builtin guess instead of inheriting the driver's name.
            next = { externalId: origins[0].externalId, derived: true };
          }
        }
        const prev = returnOrigin.get(fnId) ?? null;
        if (!sameOrigin(prev, next)) {
          if (next) returnOrigin.set(fnId, next);
          else returnOrigin.delete(fnId);
          changed = true;
        }
      }

      // (b) Explicit typed params & intra-file bindings (`bind`, `bind_prop`).
      for (const { ref, steps } of parsedTypedParams) {
        const origin = resolveSteps(steps, ref.file_id, ref.src_id, ref.line, { followLastReturn: false });
        if (!origin) continue;
        explicitParams.add(`${ref.src_id}\0${ref.name}`);
        if (setScopeBinding(ref.src_id, ref.name, ref.id, ref.line, origin)) changed = true;
      }

      const classFieldCandidates = new Map(); // classId -> Map<propName, Origin[]>
      const addClassFieldCandidate = (clsId, propName, origin) => {
        let props = classFieldCandidates.get(clsId);
        if (!props) classFieldCandidates.set(clsId, (props = new Map()));
        let list = props.get(propName);
        if (!list) props.set(propName, (list = []));
        list.push(origin);
      };

      for (const { ref, localVar, isPropBind, steps, literalKeys, literalKind } of parsedBinds) {
        const origin = literalKeys
          ? { fileId: ref.file_id, nodeId: ref.src_id, fileIds: null, literalKeys }
          : literalKind
            ? {
                // An array literal's own node is its element scope: a `for..of`
                // over it binds elements to that node's children (`QUESTIONS#ask`).
                // A string literal is a bare value with no members to expose.
                fileId: ref.file_id,
                nodeId: literalKind === 'array' ? ref.src_id : null,
                fileIds: null,
                builtin: true,
              }
            : resolveSteps(steps, ref.file_id, ref.src_id, ref.line, {
                followLastReturn: !isPropBind,
              });
        if (!origin) continue;

        if (!isPropBind) {
          const dot = localVar.indexOf('.');
          if (dot !== -1) {
            const owner = localVar.slice(0, dot);
            const prop = localVar.slice(dot + 1);
            if (prop && !prop.includes('.')) {
              if (setScopeBinding(ref.src_id, localVar, ref.id, ref.line, origin)) changed = true;
              const cls = enclosingClass(ref.src_id, symbols);
              const firstParam = paramsOf.get(ref.src_id)?.[0];
              if (cls != null && (owner === 'this' || owner === 'self' || owner === firstParam)) {
                addClassFieldCandidate(cls, prop, origin);
              }
            }
            continue;
          }

          // Typed class field declaration (`public_field_definition`): attach to enclosing class.
          const srcKind = symbols.kindOf.get(ref.src_id);
          if (srcKind === 'field' || srcKind === 'class') {
            const cls = srcKind === 'class' ? ref.src_id : enclosingClass(ref.src_id, symbols);
            if (cls != null) {
              addClassFieldCandidate(cls, localVar, origin);
              continue;
            }
          }

          // Top-level `const x = expr` / `var x = expr` nodes enclose their own
          // initializer; hoist the binding to the parent scope so sibling
          // statements in the module/block see it.
          if (srcKind === 'const' || srcKind === 'var') {
            const parentScope = symbols.parentOf.get(ref.src_id);
            if (parentScope != null) {
              if (setScopeBinding(parentScope, localVar, ref.id, ref.line, origin)) changed = true;
            }
          }

          // Closure initialization (`let x = null; const init = () => { x ??= ... }`):
          // if an enclosing scope declared `localVar`, propagate the proven
          // assignment up to that declaring scope too.
          let anc = symbols.parentOf.get(ref.src_id) ?? null;
          while (anc != null && symbols.kindOf.get(anc) !== 'module') {
            if (localVars.get(anc)?.has(localVar)) {
              if (setScopeBinding(anc, localVar, ref.id, ref.line, origin)) changed = true;
              break;
            }
            anc = symbols.parentOf.get(anc) ?? null;
          }
        } else {
          const srcKind = symbols.kindOf.get(ref.src_id);
          if (srcKind === 'const' || srcKind === 'var') {
            const parentScope = symbols.parentOf.get(ref.src_id);
            if (parentScope != null) {
              if (setScopeBinding(parentScope, localVar, ref.id, ref.line, origin)) changed = true;
            }
          }
        }

        if (setScopeBinding(ref.src_id, localVar, ref.id, ref.line, origin)) changed = true;
      }

      // Recompute consensus classFields from this pass's candidates.
      const nextClassFields = new Map();
      for (const [clsId, props] of classFieldCandidates) {
        for (const [propName, origins] of props) {
          const consensus = mergeConsensus(origins, symbols);
          if (!consensus) continue;
          let map = nextClassFields.get(clsId);
          if (!map) nextClassFields.set(clsId, (map = new Map()));
          map.set(propName, consensus);
        }
      }
      if (!mapsOfOriginsEqual(classFields, nextClassFields)) {
        classFields = nextClassFields;
        changed = true;
      }

      // (c) Consensus-only call-site argument propagation.
      // Track which (calleeId, paramName) pairs were matched via `arg_opt` so a
      // positional `arg0` on a destructured options object does not collide with them.
      const optClaimed = new Set();
      const argCandidates = new Map(); // calleeId -> Map<paramName, Origin[]>
      const addArgCandidate = (calleeId, paramName, origin) => {
        let map = argCandidates.get(calleeId);
        if (!map) argCandidates.set(calleeId, (map = new Map()));
        let list = map.get(paramName);
        if (!list) map.set(paramName, (list = []));
        list.push(origin);
      };

      const resolvedCallArgs = [];
      for (const item of parsedArgs) {
        const { ref, calleeSteps, isOpt, key, argIndex, valSteps } = item;
        const calleeOrigin = resolveSteps(calleeSteps, ref.file_id, ref.src_id, ref.line, {
          followLastReturn: false,
        });
        if (!calleeOrigin || calleeOrigin.externalId != null || calleeOrigin.nodeId == null) continue;

        // `for (const q of QUESTIONS) q.ask(ctx)` calls every element's `ask`,
        // but member lookup can only name the first. Feeding the argument to
        // all same-named siblings keeps the other callbacks' parameters from
        // silently losing their origin.
        for (const target of symbols.siblingsOf.get(calleeOrigin.nodeId) ?? [calleeOrigin.nodeId]) {
          let calleeId = target;
          if (symbols.kindOf.get(calleeId) === 'class') {
            calleeId = symbols.byParentName.get(`${calleeId}\0constructor`)
              ?? symbols.byParentName.get(`${calleeId}\0__init__`)
              ?? calleeId;
          }

          if (isOpt) {
            if (!paramsSetOf.get(calleeId)?.has(key)) continue;
            optClaimed.add(`${calleeId}\0${key}`);
            resolvedCallArgs.push({ ref, calleeId, paramName: key, isOpt: true, valSteps });
          } else {
            const paramName = paramsOf.get(calleeId)?.[argIndex];
            if (!paramName) continue;
            resolvedCallArgs.push({ ref, calleeId, paramName, isOpt: false, valSteps });
          }
        }
      }

      for (const { ref, calleeId, paramName, isOpt, valSteps } of resolvedCallArgs) {
        if (!isOpt && optClaimed.has(`${calleeId}\0${paramName}`)) continue;
        if (explicitParams.has(`${calleeId}\0${paramName}`)) continue;
        const argOrigin = resolveSteps(valSteps, ref.file_id, ref.src_id, ref.line, {
          followLastReturn: true,
        });
        if (argOrigin) addArgCandidate(calleeId, paramName, argOrigin);
      }

      const nextPropagated = new Map();
      for (const [calleeId, paramMap] of argCandidates) {
        for (const [paramName, origins] of paramMap) {
          const consensus = mergeConsensus(origins, symbols);
          if (!consensus) continue;
          let map = nextPropagated.get(calleeId);
          if (!map) nextPropagated.set(calleeId, (map = new Map()));
          map.set(paramName, consensus);
        }
      }
      if (!mapsOfOriginsEqual(propagatedParams, nextPropagated)) {
        propagatedParams = nextPropagated;
        changed = true;
      }

      if (!changed) break;
    }

    return { resolveSteps, lookupBoundVar, isLocalVar, isModuleParam };
  }

  _resolveRefs(symbols, fileIds, stats, importMeta = new Map()) {
    const metaList = [...META_KINDS].map((k) => `'${k}'`).join(',');
    const whereParts = [`r.kind NOT IN (${metaList})`];
    const params = [];
    if (fileIds?.length) {
      whereParts.push(`r.file_id IN (${fileIds.map(() => '?').join(',')})`);
      params.push(...fileIds);
    }

    const refs = this.store.all(
      `SELECT r.id, r.file_id, r.src_id, r.name, r.receiver, r.kind, r.line,
              f.lang, f.path AS file_path
         FROM refs r JOIN files f ON f.id = r.file_id
        WHERE ${whereParts.join(' AND ')}
        ORDER BY r.id`,
      ...params
    );

    // Import bindings per file: { aliases, wildcards, bySpec }
    const bindings = this._buildBindings(importMeta);
    const origins = this._buildOriginGraph(symbols, bindings);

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
      // Proven local/imported/origin symbols win first; language built-ins are
      // checked BEFORE repo-wide INFERRED guessing so `arr.push()` or
      // `Array.from()` is never hijacked by an unrelated project symbol of the
      // same name.
      const exact = this._resolveExact(ref, symbols, bindings, origins);
      if (exact === LOCAL_SKIP) continue;

      const resolved =
        exact ??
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
      const rootSegment = parseReceiver(ref.receiver)[0];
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
    // A prototype-method match is a name match, and a name match only counts
    // as proven while nothing contradicts it. This path is reached when the
    // receiver could not be traced; if the project itself defines a method of
    // this name (`ctx.store.get()` beside `Store#get`), the runtime is one
    // candidate among several, and labelling it EXACT would be a silent guess.
    // The target stays the builtin: pointing every untraced `m.get()` at
    // `Store#get` would flood its callers with fake ones.
    //
    // One exception: a receiver that ends in a call to a runtime method
    // (`x.split(',').map(...)`, `new Map().get(...)`) was produced by the
    // runtime itself, so a further builtin method name on it is a chain of
    // runtime calls, not a collision with project code.
    const contested = isMethod && !isGlobalStatic
      && this._projectMethods(ref.lang, symbols).has(ref.name)
      && !this._builtinChained(ref.receiver, builtins);
    return { externalId: id, confidence: contested ? INFERRED : EXACT };
  }

  /**
   * True when `receiver` is the result of a runtime call: it ends in a call
   * to a declared method (`arr.slice(0, 8)`, `x.split(',')`) or is a call to
   * a declared global constructor (`new Map()`). Values like that carry the
   * runtime's own methods; a builtin name on them is proven, not guessed.
   */
  _builtinChained(receiver, builtins) {
    const steps = parseReceiverSteps(receiver);
    if (steps.length) {
      const last = steps[steps.length - 1];
      if (!last.called) return false;
      return Boolean(builtins.methods?.has(last.name))
        || (steps.length === 1 && Boolean(builtins.globals?.has(last.name)));
    }
    // Not a pure member chain — it contains an operator (`x ?? y`, a ternary)
    // — but the tail can still be a declared method call:
    // `(process.env.PATHEXT ?? '...').split(';').filter(Boolean)`.
    const parts = splitTopLevelMember(String(receiver ?? '').trim());
    const last = parts[parts.length - 1]?.trim();
    if (!last) return false;
    const m = IDENT_RE.exec(last);
    if (!m) return false;
    const suffix = parseCallSuffix(last.slice(m[0].length));
    return Boolean(suffix?.called && builtins.methods?.has(m[0]));
  }

  /**
   * Resolve a member call on a value a library returned (a `derived` origin:
   * `rows.slice()` where `rows = db.prepare(sql).all()`).
   *
   * The value is provably not project code, but its type is unknown. A name
   * the runtime defines for *values* (`slice`, `replace`, `map`) is far more
   * likely a runtime call on the returned data than a method of the library's
   * object, so it goes to the builtin — as INFERRED, because the type itself
   * is unproven. A handle name (`get`, `all`, `digest`) is the shape library
   * objects expose (`stmt.all()`, `hash.digest()`), so the edge stays with the
   * external the value came from, EXACT.
   */
  _resolveOnDerived(ref, origin) {
    const builtins = this.registry?.packFor(ref.lang)?.builtins;
    if (builtins?.valueMethods?.has(ref.name)) {
      const id = this._externalId(
        { ecosystem: 'builtin', package: builtins.package ?? ref.lang },
        ref.name
      );
      return { externalId: id, confidence: INFERRED };
    }
    return { externalId: origin.externalId, confidence: EXACT };
  }

  /**
   * Names of methods the project defines, across every language served by the
   * same pack as `lang` (a .js file calls methods of .ts classes freely).
   */
  _projectMethods(lang, symbols) {
    this._methodNames ??= new Map();
    let names = this._methodNames.get(lang);
    if (names) return names;
    names = new Set();
    if (!symbols?.methodNamesByLang) return names;
    const pack = this.registry?.packFor(lang);
    for (const [otherLang, set] of symbols.methodNamesByLang) {
      if (otherLang !== lang && (!pack || this.registry.packFor(otherLang) !== pack)) continue;
      for (const n of set) names.add(n);
    }
    this._methodNames.set(lang, names);
    return names;
  }

  _buildBindings(importMeta = new Map()) {
    const map = new Map(); // fileId -> { aliases, wildcards, bySpec }
    const rows = this.store.all(
      `SELECT id, file_id, spec, alias, symbol, resolved_file_id, external_id
         FROM imports
        ORDER BY id`
    );

    const entryFor = (fileId) => {
      let entry = map.get(fileId);
      if (!entry) {
        entry = { aliases: new Map(), wildcards: [], _wildcardSet: new Set(), bySpec: new Map() };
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

      const entry = entryFor(r.file_id);
      if (r.spec && (fileIds.length || r.external_id != null) && !entry.bySpec.has(r.spec)) {
        entry.bySpec.set(r.spec, { fileIds, externalId: r.external_id });
      }
      if (!aliasKey && !isWildcard) continue;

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

  _resolveExact(ref, symbols, bindings, origins) {
    const fileBindings = bindings.get(ref.file_id);

    // 1. Member access with a receiver: resolve receiver chain through origin graph.
    let receiverOrigin = null;
    if (ref.receiver) {
      const steps = parseReceiverSteps(ref.receiver);
      if (steps.length) {
        receiverOrigin = origins.resolveSteps(steps, ref.file_id, ref.src_id, ref.line, {
          followLastReturn: true,
        });
        if (receiverOrigin) {
          if (receiverOrigin.externalId) {
            if (receiverOrigin.derived) return this._resolveOnDerived(ref, receiverOrigin);
            return { externalId: receiverOrigin.externalId, confidence: EXACT };
          }
          if (receiverOrigin.builtin) {
            // A provably runtime receiver: a declared method name is proven,
            // not guessed — `results.push()` after `results = []` stays EXACT
            // even though the project has an `IgnoreStack#push`.
            const builtins = this.registry?.packFor(ref.lang)?.builtins;
            if (builtins?.methods?.has(ref.name)) {
              const id = this._externalId(
                { ecosystem: 'builtin', package: builtins.package ?? ref.lang },
                ref.name
              );
              return { externalId: id, confidence: EXACT };
            }
            // Otherwise the only members an array-literal origin can prove are
            // the element methods indexed under its own node (`QUESTIONS#ask`).
            if (receiverOrigin.nodeId != null) {
              const directMember = symbols.byParentName.get(`${receiverOrigin.nodeId}\0${ref.name}`);
              if (directMember) return { nodeId: directMember, confidence: EXACT };
            }
            receiverOrigin = null; // untypeable: behave as an untraced receiver
          }
          if (receiverOrigin && receiverOrigin.fileId != null) {
            if (receiverOrigin.literalKeys && !receiverOrigin.literalKeys.has(ref.name)) {
              receiverOrigin = null;
            } else {
              if (receiverOrigin.nodeId != null) {
                const directMember = symbols.byParentName.get(`${receiverOrigin.nodeId}\0${ref.name}`);
                if (directMember) return { nodeId: directMember, confidence: EXACT };
              }
              if (!receiverOrigin.literalKeys) {
                const fids = receiverOrigin.fileIds?.length ? receiverOrigin.fileIds : [receiverOrigin.fileId];
                for (const fid of fids) {
                  const hit = symbols.byFileName.get(`${fid}\0${ref.name}`);
                  if (!hit) continue;
                  if (receiverOrigin.nodeId != null && symbols.kindOf.get(receiverOrigin.nodeId) === 'class') {
                    const mp = symbols.parentOf.get(hit);
                    if (mp !== receiverOrigin.nodeId && symbols.kindOf.get(mp) === 'class') continue;
                  }
                  return { nodeId: hit, confidence: EXACT };
                }
              }
            }
          }
        }
      }
    }

    // 2. Direct bare reference (no receiver): imports, local origin bindings, wildcards.
    if (!ref.receiver) {
      if (fileBindings?.aliases) {
        const binding = fileBindings.aliases.get(ref.name);
        if (binding) {
          if (binding.externalId) return { externalId: binding.externalId, confidence: EXACT };
          if (binding.fileIds?.length) {
            const target = binding.symbol ?? ref.name;
            for (const fid of binding.fileIds) {
              const hit = symbols.byFileName.get(`${fid}\0${target}`)
                ?? (binding.symbol === 'default' ? symbols.byFileName.get(`${fid}\0${ref.name}`) : undefined);
              if (hit) return { nodeId: hit, confidence: EXACT };
            }
          }
        }
      }

      const bound = origins.lookupBoundVar(ref.name, ref.src_id, ref.line);
      if (bound) {
        if (bound.externalId) return { externalId: bound.externalId, confidence: EXACT };
        if (bound.fileId != null && bound.nodeId != null) {
          return { nodeId: bound.nodeId, confidence: EXACT };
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
    }

    // 3. Same-file lexical scope (skip if receiver is proven to belong to another file).
    if (!receiverOrigin || receiverOrigin.fileId === ref.file_id) {
      let cur = ref.src_id;
      while (cur != null && symbols.kindOf.get(cur) !== 'module') {
        const scoped = symbols.byParentName.get(`${cur}\0${ref.name}`);
        if (scoped && (ref.receiver || symbols.kindOf.get(scoped) !== 'field')) {
          return { nodeId: scoped, confidence: EXACT };
        }
        // 3a. Bare call to a formal parameter or unbound local variable in a
        //     non-module scope is a lexical callback/closure call — never a
        //     cross-file guess and not a missing import.
        if (!ref.receiver && origins.isLocalVar(cur, ref.name)) {
          return LOCAL_SKIP;
        }
        cur = symbols.parentOf.get(cur) ?? null;
      }

      const local = symbols.byFileName.get(`${ref.file_id}\0${ref.name}`);
      if (local) return { nodeId: local, confidence: EXACT };

      if (!ref.receiver
        && symbols.kindOf.get(ref.src_id) === 'module'
        && origins.isModuleParam(ref.src_id, ref.name, ref.line)) {
        return LOCAL_SKIP;
      }
    }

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

function mapsOfOriginsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, innerA] of a) {
    const innerB = b.get(k);
    if (!innerB || innerA.size !== innerB.size) return false;
    for (const [name, originA] of innerA) {
      if (!sameOrigin(originA, innerB.get(name))) return false;
    }
  }
  return true;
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
