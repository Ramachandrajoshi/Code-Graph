/**
 * Go language pack.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import builtins from './builtins.js';
import { linesAbove } from '../../core/text.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export default {
  id: 'go',
  languages: ['go'],

  queries: {
    tags: path.join(here, 'queries', 'tags.scm'),
    imports: path.join(here, 'queries', 'imports.scm'),
  },

  builtins,

  detect(ctx) {
    return ctx.hasFile('go.mod') || ctx.hasFile('go.sum');
  },

  /** Header up to the body brace, so multi-line parameter lists survive. */
  signature(def, source) {
    const text = source.slice(def.startByte, def.endByte);
    const brace = findBodyBrace(text);
    return (brace === -1 ? text.split('\n')[0] : text.slice(0, brace))
      .replace(/\s+/g, ' ')
      .replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')')
      .trim()
      .slice(0, 300) || null;
  },

  /** Go doc comments are `//` lines immediately above, conventionally starting with the name. */
  docComment(def, source) {
    const collected = [];
    for (const raw of linesAbove(source, def.startByte)) {
      const line = raw.trim();
      if (!line.startsWith('//')) break;
      collected.unshift(line.replace(/^\/\/\s?/, ''));
    }
    const doc = collected.join(' ').replace(/\s+/g, ' ').trim();
    return doc ? doc.slice(0, 500) : null;
  },

  /**
   * Go's visibility rule is purely lexical: an identifier is exported if and
   * only if it starts with an upper-case letter. No keyword involved.
   */
  isExported(def, source) {
    if (def.name) return /^[A-Z]/.test(def.name);
    const name = source.slice(def.startByte, def.endByte)
      .match(/(?:func|type|const|var)\s+(?:\([^)]*\)\s*)?(\w+)/)?.[1];
    return name ? /^[A-Z]/.test(name) : false;
  },

  visibility(def, source) {
    return this.isExported(def, source) ? 'public' : 'private';
  },

  /**
   * Resolve an import path to a directory of Go files.
   *
   * Go packages are directories, not files, so a specifier resolves to whichever
   * indexed file lives in the matching directory. The module path from go.mod is
   * stripped first: `github.com/org/proj/internal/db` is `internal/db` on disk.
   */
  resolveImport(spec, fromPath, ctx) {
    const modulePath = readModulePath(ctx);

    if (modulePath && (spec === modulePath || spec.startsWith(modulePath + '/'))) {
      const rel = spec.slice(modulePath.length).replace(/^\//, '');
      const files = filesInDir(ctx, rel);
      if (files.length) return { file: files[0], files };
    }

    // A specifier with no dot in its first segment is stdlib ("fmt", "net/http").
    const firstSegment = spec.split('/')[0];
    if (!firstSegment.includes('.')) {
      return { external: { ecosystem: 'go-stdlib', package: spec } };
    }

    // Third-party module paths are host/org/repo; deeper segments are packages
    // within the same module and should not each count as a dependency.
    return { external: { ecosystem: 'go', package: spec.split('/').slice(0, 3).join('/') } };
  },

  parseImport(match) {
    const source = match.captures.find((c) => c.name === 'source');
    if (!source) return null;
    const alias = match.captures.find((c) => c.name === 'alias');
    const spec = source.text.replace(/^"|"$/g, '');
    return {
      spec,
      symbol: null,
      // Without an explicit alias, the binding is the last path segment.
      alias: alias?.text ?? spec.split('/').pop(),
      line: source.startLine,
    };
  },
};

/** Cache: go.mod is read once per resolve pass (`ctx`), not once per import. */
const moduleCache = new WeakMap();

function readModulePath(ctx) {
  const cacheable = ctx !== null && typeof ctx === 'object';
  if (cacheable && moduleCache.has(ctx)) return moduleCache.get(ctx);
  let modulePath = null;
  if (ctx?.root) {
    try {
      const text = fs.readFileSync(path.join(ctx.root, 'go.mod'), 'utf8');
      modulePath = text.match(/^\s*module\s+(\S+)/m)?.[1] ?? null;
    } catch {
      // No go.mod: every import is treated as external, which is correct for a
      // loose collection of Go files.
    }
  }
  if (cacheable) moduleCache.set(ctx, modulePath);
  return modulePath;
}

/**
 * All indexed non-test .go files directly inside `dir`, sorted for stability.
 * A Go package is a directory, so every non-test file in it contributes to the
 * package's exported surface.
 */
function filesInDir(ctx, dir) {
  const prefix = dir ? `${dir}/` : '';
  const files = [];
  for (const p of ctx.allPaths()) {
    if (!p.startsWith(prefix) || !p.endsWith('.go')) continue;
    if (p.slice(prefix.length).includes('/')) continue; // must be direct child
    if (p.endsWith('_test.go')) continue;
    files.push(p);
  }
  return files.sort();
}

function findBodyBrace(text) {
  let paren = 0, bracket = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(') paren++;
    else if (c === ')') paren--;
    else if (c === '[') bracket++;
    else if (c === ']') bracket--;
    else if (c === '{' && paren === 0 && bracket === 0) return i;
  }
  return -1;
}
