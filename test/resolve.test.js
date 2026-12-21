/**
 * Resolution tests.
 *
 * The central invariant: an edge labelled EXACT was proven, and an edge labelled
 * INFERRED was guessed. Every test below pins one side of that line, because the
 * failure mode is silent — a wrong edge marked EXACT sends an agent confidently
 * to the wrong function, which is worse than no edge at all.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildFixture } from './fixture.js';
import { Resolver, parseReceiver, META_KINDS } from '../src/core/resolve.js';
import { Indexer } from '../src/core/indexer.js';
import { DEFAULTS } from '../src/core/config.js';

const require = createRequire(import.meta.url);
const skip = (() => {
  try { require.resolve('tree-sitter-wasms/package.json'); return false; }
  catch { return true; }
})();
const opts = { skip };

test('resolves a relative import to a repo file', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/db.js': 'export function query(sql) { return sql; }\n',
    'src/app.js': "import { query } from './db';\nexport function run() { return query('x'); }\n",
  });
  try {
    const imp = fx.importOf('src/app.js', './db');
    assert.equal(imp.resolved_path, 'src/db.js', 'extensionless relative import must resolve');

    const edge = fx.edge('run', 'query');
    assert.ok(edge, 'run should have an edge to query');
    assert.equal(edge.confidence, 'EXACT', 'an imported call is proven, not guessed');
  } finally { fx.cleanup(); }
});

test('resolves a directory import through index.js', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/utils/index.js': 'export function helper() { return 1; }\n',
    'src/app.js': "import { helper } from './utils';\nexport function run() { return helper(); }\n",
  });
  try {
    assert.equal(fx.importOf('src/app.js', './utils').resolved_path, 'src/utils/index.js');
    assert.equal(fx.edge('run', 'helper').confidence, 'EXACT');
  } finally { fx.cleanup(); }
});

test('resolves parent-directory imports', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/db.js': 'export function query() {}\n',
    'src/api/handler.js': "import { query } from '../db';\nexport function handle() { return query(); }\n",
  });
  try {
    assert.equal(fx.importOf('src/api/handler.js', '../db').resolved_path, 'src/db.js');
    assert.equal(fx.edge('handle', 'query').confidence, 'EXACT');
  } finally { fx.cleanup(); }
});

test('resolves tsconfig path aliases', opts, async () => {
  // Aliased imports are pervasive in real TypeScript projects. Without alias
  // support a repo using '@/x' throughout would have almost no EXACT edges.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } },
    }),
    'src/models/user.ts': 'export class User { save(): void {} }\n',
    'src/api.ts': "import { User } from '@app/models/user';\nexport function make(): User { return new User(); }\n",
  });
  try {
    assert.equal(fx.importOf('src/api.ts', '@app/models/user').resolved_path, 'src/models/user.ts');
    assert.equal(fx.edge('make', 'User').confidence, 'EXACT');
  } finally { fx.cleanup(); }
});

test('tolerates comments and trailing commas in tsconfig', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'tsconfig.json': `{
      // a comment JSON.parse would reject
      "compilerOptions": {
        "baseUrl": ".",
        "paths": { "~/*": ["src/*"] },
      },
    }`,
    'src/lib.ts': 'export function go() {}\n',
    'src/main.ts': "import { go } from '~/lib';\nexport function start() { go(); }\n",
  });
  try {
    assert.equal(fx.importOf('src/main.ts', '~/lib').resolved_path, 'src/lib.ts');
  } finally { fx.cleanup(); }
});

test('classifies bare specifiers as external npm packages', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/app.js': "import express from 'express';\nexport function start() { return express(); }\n",
  });
  try {
    const imp = fx.importOf('src/app.js', 'express');
    assert.equal(imp.ext_package, 'express');
    assert.equal(imp.ecosystem, 'npm');

    const edges = fx.edgesFrom('start');
    const ext = edges.find((e) => e.ext_package === 'express');
    assert.ok(ext, 'a call into a dependency should produce an external edge');
  } finally { fx.cleanup(); }
});

test('credits deep and scoped imports to the right package', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/a.js': "import merge from 'lodash/merge';\nimport { z } from '@scope/pkg/sub';\nexport function f(){ return merge(z); }\n",
  });
  try {
    assert.equal(fx.importOf('src/a.js', 'lodash/merge').ext_package, 'lodash');
    assert.equal(fx.importOf('src/a.js', '@scope/pkg/sub').ext_package, '@scope/pkg',
      'a scoped package keeps both segments');
  } finally { fx.cleanup(); }
});

test('same-file references resolve as EXACT without an import', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/a.js': 'function helper() { return 1; }\nexport function main() { return helper(); }\n',
  });
  try {
    assert.equal(fx.edge('main', 'helper').confidence, 'EXACT', 'lexical scope is proof');
  } finally { fx.cleanup(); }
});

test('an unimported cross-file name match is INFERRED, not EXACT', opts, async () => {
  // The critical negative case. `main` never imports `orphan`, so any edge is a
  // guess and must be labelled one — even though the name is unique.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/other.js': 'export function orphanHelper() { return 1; }\n',
    'src/a.js': 'export function main() { return orphanHelper(); }\n',
  });
  try {
    const edge = fx.edge('main', 'orphanHelper');
    assert.ok(edge, 'a unique name match is still worth an edge');
    assert.equal(edge.confidence, 'INFERRED', 'no import means no proof');
  } finally { fx.cleanup(); }
});

test('member calls resolve through the imported receiver', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/db.js': 'export function find(id) { return id; }\nexport const db = { find };\n',
    'src/a.js': "import { db } from './db';\nexport function get() { return db.find(1); }\n",
  });
  try {
    const edge = fx.edge('get', 'find');
    assert.ok(edge, 'db.find() should resolve via the db import');
    assert.equal(edge.confidence, 'EXACT');
  } finally { fx.cleanup(); }
});

test('prefers an exported definition when several share a name', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/internal.js': 'function shared() { return 1; }\n',
    'src/public.js': 'export function shared() { return 2; }\n',
    'src/a.js': 'export function main() { return shared(); }\n',
  });
  try {
    const edge = fx.edge('main', 'shared');
    assert.equal(edge.confidence, 'INFERRED');
    assert.equal(edge.dst_path, 'src/public.js',
      'an unexported symbol in another file cannot be the target');
  } finally { fx.cleanup(); }
});

test('language builtins are classified, not reported as unresolved', opts, async () => {
  // Without this, prototype methods are the majority of all references and the
  // resolution-quality metric becomes meaningless.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/a.js': `export function f(xs) {
  const m = new Map();
  return xs.map(x => x).filter(Boolean).join(',') + JSON.stringify(m);
}
`,
  });
  try {
    const unresolved = fx.store.all(
      "SELECT name FROM unresolved WHERE name IN ('map','filter','join','Map','stringify')"
    );
    assert.deepEqual(unresolved, [], 'runtime calls are not resolution failures');

    const edges = fx.edgesFrom('f');
    assert.ok(edges.some((e) => e.ecosystem === 'builtin'), 'they become builtin edges');
  } finally { fx.cleanup(); }
});

test('a local function shadows a builtin method name', opts, async () => {
  // `filter()` with no receiver is far more likely to be a project helper, and
  // misclassifying it as Array.prototype.filter would hide a real edge.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/a.js': 'function filter(xs) { return xs; }\nexport function main(xs) { return filter(xs); }\n',
  });
  try {
    const edge = fx.edge('main', 'filter');
    assert.ok(edge, 'the local definition must win');
    assert.equal(edge.confidence, 'EXACT');
  } finally { fx.cleanup(); }
});

test('recursion does not create a self-edge', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/a.js': 'export function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }\n',
  });
  try {
    const self = fx.edgesFrom('fact').find((e) => e.dst_name === 'fact');
    assert.equal(self, undefined, 'a self-edge adds nothing to impact analysis');
  } finally { fx.cleanup(); }
});

test('re-indexing does not duplicate edges', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/db.js': 'export function query() {}\n',
    'src/a.js': "import { query } from './db';\nexport function run() { query(); }\n",
  });
  try {
    const before = fx.store.stats().edges;

    const { Indexer } = await import('../src/core/indexer.js');
    const { DEFAULTS } = await import('../src/core/config.js');
    await new Indexer({
      store: fx.store,
      config: { ...DEFAULTS, root: fx.root, dir: fx.root + '/.cgraph' },
      registry: fx.registry,
    }).run({ force: true });

    assert.equal(fx.store.stats().edges, before, 'a re-index must be idempotent');
  } finally { fx.cleanup(); }
});

// ---------------------------------------------------------------- Python

test('resolves Python relative imports', opts, async () => {
  const fx = await buildFixture({
    'pyproject.toml': '[project]\nname = "t"\n',
    'app/__init__.py': '',
    'app/db.py': 'def query(sql):\n    return sql\n',
    'app/main.py': 'from .db import query\n\ndef run():\n    return query("x")\n',
  });
  try {
    assert.equal(fx.importOf('app/main.py', '.db').resolved_path, 'app/db.py');
    assert.equal(fx.edge('run', 'query').confidence, 'EXACT');
  } finally { fx.cleanup(); }
});

test('resolves Python package imports through __init__.py', opts, async () => {
  const fx = await buildFixture({
    'pyproject.toml': '[project]\nname = "t"\n',
    'app/__init__.py': 'def bootstrap():\n    pass\n',
    'main.py': 'from app import bootstrap\n\ndef start():\n    bootstrap()\n',
  });
  try {
    assert.equal(fx.importOf('main.py', 'app').resolved_path, 'app/__init__.py');
  } finally { fx.cleanup(); }
});

test('Python stdlib is not reported as a third-party dependency', opts, async () => {
  const fx = await buildFixture({
    'pyproject.toml': '[project]\nname = "t"\n',
    'main.py': 'import os\nimport requests\n\ndef f():\n    return os.path.join("a")\n',
  });
  try {
    assert.equal(fx.importOf('main.py', 'os').ecosystem, 'python-stdlib');
    assert.equal(fx.importOf('main.py', 'requests').ecosystem, 'pypi',
      'a real dependency must not be buried in stdlib noise');
  } finally { fx.cleanup(); }
});

test('resolution stats are reported honestly', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/db.js': 'export function query() {}\n',
    'src/a.js': "import { query } from './db';\nexport function run() { query(); }\nexport function guess() { return mystery(); }\n",
  });
  try {
    const r = fx.stats.resolution;
    assert.ok(r.exact >= 1, 'the imported call is exact');
    assert.ok(r.unresolved >= 1, 'an unknown name is reported, not silently dropped');

    const rows = fx.store.all("SELECT name FROM unresolved WHERE name = 'mystery'");
    assert.equal(rows.length, 1, 'unresolved references are kept for doctor');
  } finally { fx.cleanup(); }
});

// ------------------------------------------------- TypeScript alias plumbing
//
// These pin the branches in the TypeScript pack's loadAliases/resolveAlias/
// stripJsonComments. A repo that uses path aliases is exactly the shape where
// the graph silently loses every EXACT internal edge, so each alias nuance is
// a real-world failure mode, not a contrived one.

test('applies tsconfig baseUrl as a prefix to alias targets', opts, async () => {
  // baseUrl: 'src' means a target of '*' is relative to src/, so the resolved
  // base must be 'src/lib' not 'lib'. Missing the prefix resolves nothing.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { baseUrl: 'src', paths: { '@x/*': ['*'] } },
    }),
    'src/lib.ts': 'export function go() {}\n',
    'src/main.ts': "import { go } from '@x/lib';\nexport function start() { go(); }\n",
  });
  try {
    assert.equal(fx.importOf('src/main.ts', '@x/lib').resolved_path, 'src/lib.ts');
    assert.equal(fx.edge('start', 'go').confidence, 'EXACT');
  } finally { fx.cleanup(); }
});

test('reads aliases from jsconfig.json', opts, async () => {
  // Plain-JS projects use jsconfig.json; loadAliases must read it too, or those
  // repos get no EXACT alias edges at all.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'jsconfig.json': JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '#/*': ['src/*'] } },
    }),
    'src/lib.js': 'export function go() {}\n',
    'src/main.js': "import { go } from '#/lib';\nexport function start() { go(); }\n",
  });
  try {
    assert.equal(fx.importOf('src/main.js', '#/lib').resolved_path, 'src/lib.js');
  } finally { fx.cleanup(); }
});

test('a malformed tsconfig is ignored, not fatal', opts, async () => {
  // Degrade, don't crash: a tsconfig that can't be parsed after comment
  // stripping must fall back to treating the import as a bare specifier.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'tsconfig.json': '{ this is not json at all',
    'src/lib.ts': 'export function go() {}\n',
    'src/main.ts': "import { go } from '@broken/lib';\nexport function start() { go(); }\n",
  });
  try {
    const imp = fx.importOf('src/main.ts', '@broken/lib');
    // With no usable config the alias is unknown, so it is external, not a file.
    assert.equal(imp.ext_package, '@broken/lib',
      'an unparseable config must not throw; the specifier falls through to npm');
  } finally { fx.cleanup(); }
});

test('a tsconfig path target that does not exist resolves to nothing', opts, async () => {
  // resolveAlias yields candidate bases; tryCandidates must miss and the import
  // end up external. Guards the "no hit" path for aliased specifiers.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } },
    }),
    'src/main.ts': "import { thing } from '@app/missing';\nexport function start() { thing(); }\n",
  });
  try {
    const imp = fx.importOf('src/main.ts', '@app/missing');
    assert.equal(imp.ext_package, '@app/missing',
      'an alias with no matching file is external, not silently dropped');
  } finally { fx.cleanup(); }
});

test('arrow-function definitions get a signature without the body', opts, async () => {
  // findBodyStart's `=>` branch: for an arrow definition the body begins at the
  // arrow, so the stored signature must stop before the arrow's expression.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/a.ts': 'export const add = (a: number, b: number): number => a + b;\n',
  });
  try {
    const node = fx.node('add');
    assert.ok(node, 'the arrow const should be indexed as a definition');
    assert.ok(node.signature.includes('add'), 'signature names the symbol');
    assert.ok(node.signature.includes('a: number'), 'signature keeps parameter types');
    assert.ok(!node.signature.includes('a + b'), 'signature excludes the arrow body');
  } finally { fx.cleanup(); }
});

test('node: builtins classify as a node ecosystem', opts, async () => {
  // `node:` prefixed imports carry a distinct ecosystem and the prefix is
  // stripped from the package name; conflating them with npm pollutes dep docs.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/a.ts': "import fs from 'node:fs';\nexport function go() { return fs; }\n",
  });
  try {
    const imp = fx.importOf('src/a.ts', 'node:fs');
    assert.equal(imp.ecosystem, 'node');
    assert.equal(imp.ext_package, 'fs', 'the node: prefix is stripped from the package');
  } finally { fx.cleanup(); }
});

// ------------------------------------------------- Resolution quality regressions

test('builtin method and static calls are not hijacked by unrelated project symbols', opts, async () => {
  // Previously `_asBuiltin` only ran AFTER repo-wide INFERRED name matching, so
  // `arr.push()`, `m.get()`, or `Array.from()` got mis-wired as INFERRED edges
  // to any unrelated project function named `push`, `get`, or `from`. Local and
  // explicitly imported symbols must still win as EXACT.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/unrelated.js': [
      'export function push(x) { return x; }',
      'export function get(k) { return k; }',
      'export function from(xs) { return xs; }',
      'export function customFilter(xs) { return xs; }',
    ].join('\n') + '\n',
    'src/imported.js': 'export function map(xs) { return xs; }\n',
    'src/app.js': [
      "import { map } from './imported';",
      'function filter(xs) { return xs; }',
      'export function run(arr, m, raw) {',
      '  arr.push(1);',
      '  m.get("a");',
      '  const copy = Array.from(raw);',
      '  return map(filter(copy));',
      '}',
    ].join('\n') + '\n',
  });
  try {
    const edges = fx.edgesFrom('run');
    const internalTargets = edges.filter((e) => e.dst_name).map((e) => `${e.dst_path}:${e.dst_name}:${e.confidence}`);

    // None of arr.push / m.get / Array.from may point at src/unrelated.js.
    assert.equal(fx.edge('run', 'push'), undefined, 'arr.push() must resolve as builtin, not INFERRED to unrelated push()');
    assert.equal(fx.edge('run', 'get'), undefined, 'm.get() must resolve as builtin, not INFERRED to unrelated get()');
    assert.equal(fx.edge('run', 'from'), undefined, 'Array.from() must resolve as builtin, not INFERRED to unrelated from()');

    // All three must become builtin external edges rather than unresolved.
    const builtinNames = new Set(edges.filter((e) => e.ecosystem === 'builtin').map((e) => e.ext_symbol));
    assert.ok(builtinNames.has('push'), 'arr.push() classified as builtin');
    assert.ok(builtinNames.has('get'), 'm.get() classified as builtin');
    assert.ok(builtinNames.has('from'), 'Array.from() classified as builtin');

    // Imported `map` and local `filter` still win as EXACT.
    assert.ok(internalTargets.includes('src/imported.js:map:EXACT'), 'explicitly imported symbol wins over builtin');
    assert.ok(internalTargets.includes('src/app.js:filter:EXACT'), 'same-file local symbol wins over builtin');
  } finally { fx.cleanup(); }
});

test('function-local symbols stay lexical and test files do not beat src files for INFERRED edges', opts, async () => {
  // Function-local helpers and inline object-literal keys in one file cannot be
  // called from another file, so keeping them out of repo-wide `byName` stops
  // them from hijacking unrelated references. Likewise, when a primary `src/`
  // caller has ambiguous INFERRED candidates across `test/`/`__mocks__/` and
  // `src/`, the primary source candidate must win even if the mock appears first.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    '__mocks__/util.js': 'export function sharedUtil() { return "mock"; }\n',
    'src/other.js': [
      'export function outer() {',
      '  function privateInner() { return 1; }',
      '  const cfg = { inlineKey: 42 };',
      '  return privateInner() + cfg.inlineKey;',
      '}',
    ].join('\n') + '\n',
    'src/util.js': 'export function sharedUtil() { return "real"; }\n',
    'src/app.js': [
      'export function run(obj) {',
      '  privateInner();',
      '  obj.inlineKey();',
      '  return sharedUtil();',
      '}',
    ].join('\n') + '\n',
  });
  try {
    // Same-file call inside `outer` still resolves lexically to `privateInner`.
    assert.equal(fx.edge('outer', 'privateInner')?.confidence, 'EXACT',
      'function-local symbol still resolves inside its own file');

    // Cross-file calls must NOT resolve to another file's function-local helper or object key.
    assert.equal(fx.edge('run', 'privateInner'), undefined,
      'function-local helper in another file must not win a cross-file INFERRED edge');
    assert.equal(fx.edge('run', 'inlineKey'), undefined,
      'inline object-literal key inside a function must not win a cross-file INFERRED edge');

    // Primary source beats __mocks__/ even though __mocks__/ sorts earlier.
    const sharedEdge = fx.edge('run', 'sharedUtil');
    assert.ok(sharedEdge, 'sharedUtil still resolves as INFERRED');
    assert.equal(sharedEdge.confidence, 'INFERRED');
    assert.equal(sharedEdge.dst_path, 'src/util.js',
      'src/ caller must prefer src/util.js over __mocks__/util.js');
  } finally { fx.cleanup(); }
});

test('incremental update re-resolves previously-external imports when target file is added', opts, async () => {
  // Before `src/helper.ts` exists, `@app/helper` falls through to an external
  // npm package. Adding `src/helper.ts` later must reset and re-resolve that
  // import to an EXACT internal edge and prune the now-orphaned external row.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'tsconfig.json': JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } },
    }),
    'src/main.ts': "import { helper } from '@app/helper';\nexport function run() { return helper(); }\n",
  });
  try {
    assert.equal(fx.importOf('src/main.ts', '@app/helper').ext_package, '@app/helper',
      'before target exists, alias falls back to external');

    fs.writeFileSync(
      path.join(fx.root, 'src', 'helper.ts'),
      'export function helper(): number { return 42; }\n'
    );

    await new Indexer({
      store: fx.store,
      config: { ...DEFAULTS, root: fx.root, dir: path.join(fx.root, '.cgraph') },
      registry: fx.registry,
    }).run();

    const imp = fx.importOf('src/main.ts', '@app/helper');
    assert.equal(imp.resolved_path, 'src/helper.ts',
      'previously-external import must re-resolve to the newly added file');
    assert.equal(imp.external_id, null, 'stale external_id must be cleared');
    assert.equal(fx.edge('run', 'helper')?.confidence, 'EXACT',
      'call through the re-resolved import must become EXACT');

    const orphaned = fx.store.get("SELECT id FROM externals WHERE package = '@app/helper'");
    assert.equal(orphaned, undefined, 'orphaned external row must be pruned after full resolve');
  } finally { fx.cleanup(); }
});

test('multi-file wildcard resolveImport resolves symbols across all returned files as EXACT', opts, async () => {
  // Languages whose imports name a package or namespace (C# `using`, Go/Java
  // wildcard packages) span multiple files. `resolveImport` returning
  // `{ files: [...], wildcard: true }` must bring symbols from every file in
  // the list into EXACT scope, and `ctx.findNamespaces` must return all files
  // declaring the same namespace.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/ns/alpha.js': 'export function alphaSym() { return 1; }\n',
    'src/ns/beta.js': 'export function betaSym() { return 2; }\n',
    'src/consumer.js': "import 'my-ns';\nexport function useBoth() { return alphaSym() + betaSym(); }\n",
  });
  try {
    // Register a shared module/namespace node on both target files so
    // ctx.findNamespaces('MyApp.Domain') returns both paths.
    const alphaFile = fx.store.getFileByPath('src/ns/alpha.js');
    const betaFile = fx.store.getFileByPath('src/ns/beta.js');
    for (const f of [alphaFile, betaFile]) {
      fx.store.insertNode({
        fileId: f.id, kind: 'module', name: 'MyApp.Domain', qname: `${f.path}::MyApp.Domain`,
        startLine: 1, endLine: 1, startByte: 0, endByte: 10,
      });
    }

    const jsPack = fx.registry.packFor('javascript');
    let foundNsFiles = null;
    const wrappedRegistry = {
      packFor(lang) {
        const base = fx.registry.packFor(lang);
        if (lang !== 'javascript') return base;
        return {
          ...jsPack,
          resolveImport(spec, fromPath, ctx) {
            if (spec === 'my-ns') {
              foundNsFiles = ctx.findNamespaces('MyApp.Domain');
              return { files: foundNsFiles, wildcard: true };
            }
            return jsPack.resolveImport(spec, fromPath, ctx);
          },
        };
      },
    };

    new Resolver({
      store: fx.store,
      config: { ...DEFAULTS, root: fx.root, dir: path.join(fx.root, '.cgraph') },
      registry: wrappedRegistry,
    }).run();

    assert.deepEqual([...foundNsFiles].sort(), ['src/ns/alpha.js', 'src/ns/beta.js'],
      'ctx.findNamespaces must return every file declaring the namespace');
    assert.equal(fx.edge('useBoth', 'alphaSym')?.confidence, 'EXACT',
      'symbol from first namespace file resolves as EXACT');
    assert.equal(fx.edge('useBoth', 'betaSym')?.confidence, 'EXACT',
      'symbol from second namespace file resolves as EXACT');
  } finally { fx.cleanup(); }
});

// ------------------------------------------------- Origin tracking & lexical bindings

test('parseReceiver extracts clean identifier chains and rejects compound expressions', () => {
  // Member resolution and local binding analysis rely on receiver parsing to be
  // language-agnostic and conservative: valid call/await/new chains must parse,
  // while binary or literal expressions must return [] rather than bogus chains.
  assert.deepEqual(parseReceiver('db.users'), ['db', 'users']);
  assert.deepEqual(parseReceiver('this.store'), ['this', 'store']);
  assert.deepEqual(parseReceiver('fx.store'), ['fx', 'store']);
  assert.deepEqual(parseReceiver('new Indexer({ store, config, registry })'), ['Indexer']);
  assert.deepEqual(parseReceiver('await Store.open(db)'), ['Store', 'open']);
  assert.deepEqual(parseReceiver("require('node:module')"), ['require']);
  assert.deepEqual(parseReceiver("store.stmt('SELECT a.b FROM t')"), ['store', 'stmt']);
  assert.deepEqual(parseReceiver('(await openProject(root))'), ['openProject']);
  assert.deepEqual(parseReceiver('(await Store.open(db)).stmt("SELECT 1")'), ['Store', 'open', 'stmt']);
  assert.deepEqual(parseReceiver('this.store?.get(k)'), ['this', 'store', 'get']);
  assert.deepEqual(parseReceiver('a + b'), []);
  assert.deepEqual(parseReceiver("'str'.trim()"), []);
  assert.deepEqual(parseReceiver('mod.run ?? mod.default'), []);
  assert.deepEqual(parseReceiver('(a) + (b)'), []);
  assert.deepEqual(parseReceiver('() => foo()'), []);
});

test('dynamic await import destructured and aliased bindings resolve as EXACT', opts, async () => {
  // Lazy runtime imports (`await import('node:sqlite')`, `await import('./mod.js')`)
  // are standard in ESM. Both external and internal dynamic bindings — whole-module,
  // destructured, and aliased — must resolve as EXACT rather than INFERRED/unresolved.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/mod.js': 'export function query(sql) { return sql; }\nexport function close() {}\n',
    'src/app.js': [
      'export async function run() {',
      "  const { DatabaseSync } = await import('node:sqlite');",
      "  const db = new DatabaseSync(':memory:');",
      "  db.prepare('SELECT 1');",
      "  const { query: runQuery } = await import('./mod.js');",
      "  const mod = await import('./mod.js');",
      '  runQuery("x");',
      '  mod.close();',
      '}',
    ].join('\n') + '\n',
  });
  try {
    const edges = fx.edgesFrom('run');
    const sqliteEdges = edges.filter((e) => e.ecosystem === 'node' && e.ext_package === 'sqlite');
    assert.ok(sqliteEdges.length >= 2, 'dynamic node:sqlite instantiation and db.prepare() resolve as external');
    assert.ok(sqliteEdges.every((e) => e.confidence === 'EXACT'));

    const qEdge = fx.edge('run', 'query');
    assert.ok(qEdge, 'aliased dynamic destructuring runQuery() resolves to query');
    assert.equal(qEdge.confidence, 'EXACT');
    assert.equal(qEdge.dst_path, 'src/mod.js');

    const cEdge = fx.edge('run', 'close');
    assert.ok(cEdge, 'dynamic namespace mod.close() resolves to close');
    assert.equal(cEdge.confidence, 'EXACT');
    assert.equal(cEdge.dst_path, 'src/mod.js');

    // Metadata binding rows must never leak into edges or unresolved.
    const metaList = [...META_KINDS].map((k) => `'${k}'`).join(',');
    assert.equal(fx.store.all(`SELECT id FROM edges WHERE kind IN (${metaList})`).length, 0);
    assert.equal(fx.store.all(`SELECT id FROM unresolved WHERE kind IN (${metaList})`).length, 0);
  } finally { fx.cleanup(); }
});

test('chained new Service().run() resolves to Service#run as EXACT, not an unrelated run()', opts, async () => {
  // Without receiver expression parsing (`new Service()` -> `['Service']`),
  // chained calls on freshly instantiated classes fall through to repo-wide
  // INFERRED matching and pick whichever unrelated `run()` has higher rank.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/other.js': 'export function run() { return "wrong"; }\n',
    'src/svc.js': [
      'export class Decoy { run() { return "decoy"; } }',
      'export class Service { run() { return "right"; } }',
    ].join('\n') + '\n',
    'src/app.js': [
      "import { Service } from './svc.js';",
      'export function start() {',
      '  return new Service().run();',
      '}',
    ].join('\n') + '\n',
  });
  try {
    const edge = fx.edge('start', 'run');
    assert.ok(edge, 'new Service().run() should resolve');
    assert.equal(edge.confidence, 'EXACT');
    assert.equal(edge.dst_path, 'src/svc.js');

    const dst = fx.store.get(
      `SELECT n.qname FROM edges e JOIN nodes n ON n.id = e.dst_id
        WHERE e.src_id = ? AND n.name = 'run'`,
      fx.node('start').id
    );
    assert.equal(dst.qname, 'src/svc.js::Service#run',
      'must pinpoint Service#run via byParentName instead of Decoy#run');
  } finally { fx.cleanup(); }
});

test('local factory bindings resolve direct members and chained properties as EXACT', opts, async () => {
  // Factory helpers returning `{ store, cleanup() }` are pervasive in tests and
  // facades. Tracking `makeFx()` -> `fx` must resolve `fx.cleanup()` to the
  // factory's child method and `fx.store.query()` through `makeFx`'s `store`
  // binding to `Store#query`, both as EXACT.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/store.js': [
      'export class Store {',
      '  static async open(p) { return new Store(p); }',
      '  query(sql) { return sql; }',
      '  close() {}',
      '}',
    ].join('\n') + '\n',
    'src/helper.js': [
      "import { Store } from './store.js';",
      'export async function makeFx() {',
      "  const store = await Store.open(':memory:');",
      '  return {',
      '    store,',
      '    cleanup() { store.close(); },',
      '  };',
      '}',
    ].join('\n') + '\n',
    'src/other.js': 'export function cleanup() {}\nexport function query() {}\n',
    'src/app.js': [
      "import { makeFx } from './helper.js';",
      'export async function useFactory() {',
      '  const fx = await makeFx();',
      '  fx.cleanup();',
      "  fx.store.query('SELECT 1');",
      '  const { store: s, cleanup: clean } = await makeFx();',
      "  s.query('SELECT 2');",
      '  clean();',
      '}',
    ].join('\n') + '\n',
  });
  try {
    const edges = fx.edgesFrom('useFactory');
    const cleanups = edges.filter((e) => e.dst_name === 'cleanup');
    assert.equal(cleanups.length, 2, 'both fx.cleanup() and destructured clean() resolve');
    for (const e of cleanups) {
      assert.equal(e.confidence, 'EXACT');
      assert.equal(e.dst_path, 'src/helper.js');
    }

    const queries = edges.filter((e) => e.dst_name === 'query');
    assert.equal(queries.length, 2, 'both fx.store.query() and destructured s.query() resolve');
    for (const e of queries) {
      assert.equal(e.confidence, 'EXACT');
      assert.equal(e.dst_path, 'src/store.js');
    }

    // Inside makeFx#cleanup, `store.close()` also resolves via lexical parent binding.
    const closeEdge = fx.edge('cleanup', 'close');
    assert.ok(closeEdge, 'store.close() inside closure resolves via enclosing scope binding');
    assert.equal(closeEdge.confidence, 'EXACT');
    assert.equal(closeEdge.dst_path, 'src/store.js');
  } finally { fx.cleanup(); }
});

test('this.prop and consensus-only arg propagation resolve EXACT, while divergent callers stay honest', opts, async () => {
  // When every proven caller passes the same class into `new Worker({ store })`,
  // `this.store = store` + `this.store.query()` is genuinely proven (EXACT).
  // When callers pass TWO different classes (`StoreA` vs `StoreB`) into
  // `new Divergent(store)`, consensus MUST fail so the resolver never lies and
  // marks a polymorphic call as EXACT.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/store-a.js': 'export class StoreA { query() { return "a"; } }\n',
    'src/store-b.js': 'export class StoreB { query() { return "b"; } }\n',
    'src/worker.js': [
      'export class Worker {',
      '  constructor({ store }) { this.store = store; }',
      '  runWorker() { return this.store.query(); }',
      '}',
    ].join('\n') + '\n',
    'src/divergent.js': [
      'export class Divergent {',
      '  constructor(store) { this.store = store; }',
      '  runDivergent() { return this.store.query(); }',
      '}',
    ].join('\n') + '\n',
    'src/callers.js': [
      "import { StoreA } from './store-a.js';",
      "import { StoreB } from './store-b.js';",
      "import { Worker } from './worker.js';",
      "import { Divergent } from './divergent.js';",
      'export function callWorker1() { const store = new StoreA(); return new Worker({ store }); }',
      'export function callWorker2() { const s = new StoreA(); return new Worker({ store: s }); }',
      'export function callDiv1() { const a = new StoreA(); return new Divergent(a); }',
      'export function callDiv2() { const b = new StoreB(); return new Divergent(b); }',
    ].join('\n') + '\n',
  });
  try {
    const workerEdge = fx.edge('runWorker', 'query');
    assert.ok(workerEdge, 'consensus arg propagation + this.store resolves query()');
    assert.equal(workerEdge.confidence, 'EXACT', 'unanimous callers prove StoreA#query');
    assert.equal(workerEdge.dst_path, 'src/store-a.js');

    const divEdge = fx.edge('runDivergent', 'query');
    assert.ok(divEdge, 'divergent call still produces an honest INFERRED edge');
    assert.equal(divEdge.confidence, 'INFERRED',
      'divergent callers (StoreA vs StoreB) must NOT falsely claim EXACT');
  } finally { fx.cleanup(); }
});

test('higher-order callback parameters do not produce bogus INFERRED edges or unresolved noise', opts, async () => {
  // Calling a formal callback parameter (`fn()`) or unbound local closure
  // (`const handler = mod.run ?? mod.default; handler()`) is a lexical dynamic
  // dispatch, NOT a call to an unrelated cross-file symbol named `fn` and NOT a
  // missing import. Truly unknown bare calls (`mystery()`) must still surface
  // in `unresolved`.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/unrelated.js': 'export function fn() { return "wrong"; }\nexport function handler() { return "wrong"; }\n',
    'src/tx.js': [
      'export function withTx(fn, mod) {',
      '  const handler = mod.run ?? mod.default;',
      '  handler();',
      '  return fn();',
      '}',
      'export function broken() {',
      '  return mystery();',
      '}',
    ].join('\n') + '\n',
  });
  try {
    assert.equal(fx.edge('withTx', 'fn'), undefined,
      'callback param fn() must not be mis-wired to unrelated fn()');
    assert.equal(fx.edge('withTx', 'handler'), undefined,
      'unbound local handler() must not be mis-wired to unrelated handler()');

    const bogusUnresolved = fx.store.all(
      "SELECT name FROM unresolved WHERE name IN ('fn', 'handler')"
    );
    assert.deepEqual(bogusUnresolved, [],
      'lexical callback/local dynamic calls must not pollute unresolved');

    const realUnresolved = fx.store.all("SELECT name FROM unresolved WHERE name = 'mystery'");
    assert.equal(realUnresolved.length, 1,
      'truly unknown bare call mystery() must still be reported as unresolved');
  } finally { fx.cleanup(); }
});

test('arg3 propagation, inline object-literal origins, and (await import()).default resolve EXACT', opts, async () => {
  // Covers three real ESM patterns:
  //   1. 4th positional arg (`arg3`) propagated into helper calls.
  //   2. Inline object literal (`const handlers = { listTools() {}, callTool() {} }`)
  //      passed via options into another class — ONLY its declared keys resolve
  //      EXACT; calling an undeclared key must NOT leak to unrelated file symbols.
  //   3. `(await import('./pack.js')).default` resolves member calls EXACT.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/ledger.js': 'export class Ledger { record(n) { return n; } }\n',
    'src/pack.js': 'export function resolveSpec(s) { return s; }\nexport default { resolveSpec };\n',
    'src/protocol.js': [
      'export class Server {',
      '  constructor({ handlers }) { this.handlers = handlers; }',
      '  dispatch() { this.handlers.listTools(); this.handlers.unrelated(); }',
      '}',
    ].join('\n') + '\n',
    'src/app.js': [
      "import { Ledger } from './ledger.js';",
      "import { Server } from './protocol.js';",
      'export function unrelated() { return "must-not-leak"; }',
      'function runTool(a, b, c, ledger) { return ledger.record(a); }',
      'export async function start() {',
      '  const ledger = new Ledger();',
      '  const handlers = {',
      '    async listTools() { return runTool(1, 2, 3, ledger); },',
      '  };',
      '  const pack = (await import("./pack.js")).default;',
      '  pack.resolveSpec("x");',
      '  return new Server({ handlers });',
      '}',
    ].join('\n') + '\n',
  });
  try {
    const rec = fx.edge('runTool', 'record');
    assert.ok(rec, '4th positional arg ledger.record() resolves');
    assert.equal(rec.confidence, 'EXACT', 'arg3 propagates Ledger origin');
    assert.equal(rec.dst_path, 'src/ledger.js');

    const lt = fx.edge('dispatch', 'listTools');
    assert.ok(lt, 'this.handlers.listTools() resolves through inline object literal');
    assert.equal(lt.confidence, 'EXACT');
    assert.equal(lt.dst_path, 'src/app.js');

    const leak = fx.edge('dispatch', 'unrelated');
    assert.ok(leak, 'undeclared key still falls back to honest INFERRED');
    assert.equal(leak.confidence, 'INFERRED',
      'inline object-literal origin must NOT falsely prove keys it does not declare');

    const packCall = fx.edge('start', 'resolveSpec');
    assert.ok(packCall, '(await import(...)).default member call resolves');
    assert.equal(packCall.confidence, 'EXACT');
    assert.equal(packCall.dst_path, 'src/pack.js');
  } finally { fx.cleanup(); }
});

test('anonymous module-level callback parameters do not emit bogus INFERRED edges', opts, async () => {
  // Top-level test/script callbacks like `await new Promise((resolve, reject) => ...)`
  // attach their `param` refs to the enclosing `module` node. Calling `resolve()`
  // inside that callback must not falsely wire to an unrelated `resolve` function
  // in another file, while a real unimported top-level call still emits INFERRED.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/other.js': 'export function resolve() { return 1; }\nexport function orphanTop() { return 2; }\n',
    'src/main.js': [
      'await new Promise((resolve, reject) => {',
      '  resolve();',
      '  reject();',
      '});',
      'orphanTop();',
    ].join('\n') + '\n',
  });
  try {
    const bogus = fx.store.all(`
      SELECT e.confidence, dst.name AS dst_name
        FROM edges e
        JOIN files f ON f.id = e.file_id
        JOIN nodes dst ON dst.id = e.dst_id
       WHERE f.path = 'src/main.js' AND dst.name IN ('resolve', 'reject')
    `);
    assert.deepEqual(bogus, [],
      'module-scope callback params resolve/reject must not produce bogus INFERRED edges');

    const orphan = fx.store.all(`
      SELECT e.confidence, dst.name AS dst_name
        FROM edges e
        JOIN files f ON f.id = e.file_id
        JOIN nodes dst ON dst.id = e.dst_id
       WHERE f.path = 'src/main.js' AND dst.name = 'orphanTop'
    `);
    assert.equal(orphan.length, 1, 'real unimported top-level call must still be recorded');
    assert.equal(orphan[0].confidence, 'INFERRED');
  } finally { fx.cleanup(); }
});

// ---------------------------------------------------------------------------
// External return-origin over-propagation (caveat 1).
// ---------------------------------------------------------------------------

test('member calls on a library call result are builtins, handle calls stay with the library', opts, async () => {
  // `fs.readFileSync(...)` yields a string and `execFileSync(...)` yields
  // output — calling `.replace()`/`.trim()` on them used to label the call
  // with the library the value came from (`node:fs`, `node:child_process`),
  // hiding the real Array/String edge. Meanwhile genuine handle calls —
  // `createHash().update/.digest`, `db.prepare`, `stmt.get` — MUST stay with
  // the library: they are its API, not runtime value methods. The split is
  // the pack's valueMethods set.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/app.js': [
      "import fs from 'node:fs';",
      "import { execFileSync } from 'node:child_process';",
      "import { createHash } from 'node:crypto';",
      "import { DatabaseSync } from 'node:sqlite';",
      'export function run(file) {',
      "  const text = fs.readFileSync(file, 'utf8');",
      "  const out = execFileSync('git', ['status']);",
      "  const digest = createHash('sha256').update(text).digest('hex');",
      '  const db = new DatabaseSync(file);',
      "  const stmt = db.prepare('SELECT 1');",
      '  return {',
      "    replaced: text.replace('a', 'b'),",
      '    trimmed: out.trim(),',
      '    hashed: digest.slice(0, 32),',
      '    row: stmt.get(1),',
      '  };',
      '}',
    ].join('\n') + '\n',
  });
  try {
    const edges = fx.edgesFrom('run');
    const nodeExt = (pkg) => edges.filter((e) => e.ecosystem === 'node' && e.ext_package === pkg);

    // Direct import calls stay EXACT and external.
    const fsEdges = nodeExt('fs');
    assert.equal(fsEdges.length, 1, 'fs.readFileSync must resolve once, to node:fs');
    assert.equal(fsEdges[0].confidence, 'EXACT');
    assert.equal(nodeExt('child_process').length, 1, 'execFileSync stays external');

    // createHash('sha256'), .update() and .digest() are all the Hash handle's
    // own API — three EXACT edges to node:crypto:createHash, none to builtins.
    const cryptoEdges = nodeExt('crypto');
    assert.equal(cryptoEdges.length, 3, 'createHash + update + digest stay with node:crypto');
    assert.ok(cryptoEdges.every((e) => e.confidence === 'EXACT' && e.ext_symbol === 'createHash'));

    // new DatabaseSync, db.prepare and stmt.get are handle calls: EXACT,
    // with the named driver (the openDatabase-style consensus keeps it).
    const sqliteEdges = nodeExt('sqlite');
    assert.equal(sqliteEdges.length, 3, 'new DatabaseSync + prepare + stmt.get stay external');
    assert.ok(sqliteEdges.every((e) => e.confidence === 'EXACT' && e.ext_symbol === 'DatabaseSync'));

    // Value methods on those results are runtime calls — builtins, honestly
    // INFERRED because the value's type is not proven.
    const bi = (sym) => edges.find((e) => e.ecosystem === 'builtin' && e.ext_symbol === sym);
    for (const sym of ['replace', 'trim', 'slice']) {
      const e = bi(sym);
      assert.ok(e, `text.replace/out.trim/digest.slice must classify as builtin ${sym}`);
      assert.equal(e.confidence, 'INFERRED', `builtin ${sym} on an untyped library result is a guess`);
    }
  } finally { fx.cleanup(); }
});

test('a function returning two different externals keeps a usable handle origin', opts, async () => {
  // openDatabase() returns `new DatabaseSync(file)` or the better-sqlite3
  // fallback. The candidates disagree, so no single origin is provable — but
  // dropping the origin entirely (as a strict consensus would) loses every
  // `this.db.prepare`/`this.db.exec` edge in the file. The first external in
  // source order is carried, marked derived: handle calls stay EXACT on it,
  // value-method calls fall to the builtin guess instead of inheriting the
  // driver's name.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/store.js': [
      "import { DatabaseSync } from 'node:sqlite';",
      'async function openDatabase(file) {',
      '  try {',
      '    return new DatabaseSync(file);',
      '  } catch {',
      "    const { default: Better } = await import('better-sqlite3');",
      '    return new Better(file);',
      '  }',
      '}',
      'export class Store {',
      '  constructor(db) { this.db = db; }',
      '  stmt(sql) { return this.db.prepare(sql); }',
      '  exec(sql) { return this.db.exec(sql); }',
      '  get(sql) { return this.stmt(sql).get(sql); }',
      '}',
      'export async function open(file) {',
      '  const db = await openDatabase(file);',
      '  return new Store(db);',
      '}',
    ].join('\n') + '\n',
  });
  try {
    const sqlite = (from) => fx.edgesFrom(from).filter((e) => e.ecosystem === 'node' && e.ext_package === 'sqlite');

    const prepare = sqlite('stmt');
    assert.ok(prepare.length, 'this.db.prepare must keep its node:sqlite edge');
    assert.equal(prepare[0].confidence, 'EXACT');

    const exec = sqlite('exec');
    assert.ok(exec.length, 'this.db.exec must keep its node:sqlite edge');
    assert.equal(exec[0].confidence, 'EXACT');

    // this.stmt(sql).get(...) is a handle call on a derived value: EXACT,
    // still node:sqlite — not a builtin `get` guess.
    const getEdges = fx.edgesFrom('get');
    assert.ok(getEdges.some((e) => e.dst_name === 'stmt' && e.confidence === 'EXACT'),
      'this.stmt(sql) still resolves to Store#stmt');
    const getSqlite = getEdges.filter((e) => e.ecosystem === 'node' && e.ext_package === 'sqlite');
    assert.equal(getSqlite.length, 1, 'stmt().get() stays one node:sqlite edge');
    assert.equal(getSqlite[0].confidence, 'EXACT');
    assert.equal(getSqlite[0].ext_symbol, 'DatabaseSync');
  } finally { fx.cleanup(); }
});

// ---------------------------------------------------------------------------
// Builtin name-guesses vs real project methods (caveat 2).
// ---------------------------------------------------------------------------

test('a for-of over an array of callbacks feeds every sibling method the call-site arguments', opts, async () => {
  // `for (const q of QUESTIONS) q.ask(ctx)` — without a bind for the loop
  // variable, `q` has no origin, `q.ask` resolves nowhere, and `ctx` never
  // reaches the six `ask` callbacks in bench/run.js. With it, the element
  // member fans out to ALL same-named siblings, so each `ask` receives `ctx`
  // and `ctx.store.get(...)` traces to Store#get as EXACT instead of falling
  // back to a builtin `get` guess.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'lib/store.js': [
      'export class Store {',
      '  constructor(db) { this.db = db; }',
      "  get(key) { return this.db[key]; }",
      '}',
    ].join('\n') + '\n',
    'lib/app.js': [
      "import { Store } from './store';",
      'function makeContext(store) { return { store, root: "/" }; }',
      'const QUESTIONS = [',
      "  { id: 'a', ask: (ctx) => ctx.store.get('x') },",
      "  { id: 'b', ask: (ctx) => ctx.store.get('y') },",
      '];',
      'export function run(db) {',
      '  const store = new Store(db);',
      '  const ctx = makeContext(store);',
      '  for (const q of QUESTIONS) { q.ask(ctx); }',
      '}',
    ].join('\n') + '\n',
  });
  try {
    const asks = fx.store.all(`
      SELECT n.id FROM nodes n JOIN files f ON f.id = n.file_id
       WHERE f.path = 'lib/app.js' AND n.name = 'ask' AND n.kind = 'method'
    `);
    assert.equal(asks.length, 2, 'both QUESTIONS entries must define their ask');

    const storeGet = fx.store.get(`
      SELECT n.id FROM nodes n JOIN files f ON f.id = n.file_id
       WHERE f.path = 'lib/store.js' AND n.name = 'get' AND n.kind = 'method'
    `);
    assert.ok(storeGet, 'Store#get must exist');

    for (const a of asks) {
      const edge = fx.store.get(
        'SELECT confidence FROM edges WHERE src_id = ? AND dst_id = ?', a.id, storeGet.id);
      assert.ok(edge, 'every sibling ask must reach Store#get through the traced ctx');
      assert.equal(edge.confidence, 'EXACT',
        'ctx.store.get is proven through the origin graph, not guessed');
    }
  } finally { fx.cleanup(); }
});

test('provable builtin receivers stay EXACT while untraced collisions are INFERRED', opts, async () => {
  // `results.push()` after `results = []`, `m.get()` after `new Map()` and
  // `text.split(',').map()` are runtime calls by construction — they must not
  // be downgraded just because the project happens to define `push`/`get`/
  // `map` methods elsewhere. A receiver that cannot be traced at all
  // (`store.get()` where `store` is an unbound parameter) IS a guess when the
  // name collides, and must say so.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'lib/collide.js': [
      'export class IgnoreStack {',
      '  push(item) { return this; }',
      '  get(key) { return key; }',
      '  map(xs) { return xs; }',
      '}',
    ].join('\n') + '\n',
    'lib/app.js': [
      'export function collect() {',
      '  const results = [];',
      '  results.push(1);',
      '  const m = new Map();',
      "  m.get('k');",
      "  const text = 'a,b';",
      "  return text.split(',').map((s) => s.trim());",
      '}',
      'export function untraced(store) {',
      "  return store.get('k');",
      '}',
    ].join('\n') + '\n',
  });
  try {
    const builtinOf = (from, sym) => fx.edgesFrom(from)
      .find((e) => e.ecosystem === 'builtin' && e.ext_symbol === sym);

    // Provable receivers: EXACT builtin edges, and no local collision edges.
    for (const sym of ['push', 'get', 'split', 'map']) {
      const e = builtinOf('collect', sym);
      assert.ok(e, `collect must classify ${sym} as builtin`);
      assert.equal(e.confidence, 'EXACT', `provably runtime ${sym} must not be downgraded`);
    }
    assert.equal(fx.edge('collect', 'push'), undefined, 'results.push must not hit IgnoreStack#push');
    assert.equal(fx.edge('collect', 'map'), undefined, 'split(...).map must not hit IgnoreStack#map');

    // Untraced receiver + colliding name: an honest guess, labelled as one.
    const untracedGet = builtinOf('untraced', 'get');
    assert.ok(untracedGet, 'untraced store.get still classifies as builtin get');
    assert.equal(untracedGet.confidence, 'INFERRED',
      'a builtin name on an untraced receiver is a guess when the project defines get');
    assert.equal(fx.edge('untraced', 'get'), undefined, 'and must not claim IgnoreStack#get as proof');
  } finally { fx.cleanup(); }
});
