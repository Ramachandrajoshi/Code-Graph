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
import { Resolver } from '../src/core/resolve.js';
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
