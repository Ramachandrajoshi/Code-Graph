/**
 * Extraction tests: captures -> hierarchy, signatures, docs, refs, imports.
 *
 * These run the real grammars rather than mocking captures, because the bugs
 * that actually happen here live in the .scm files, not in the JS.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PackRegistry } from '../src/packs/registry.js';
import { DEFAULTS } from '../src/core/config.js';
import { extract } from '../src/core/extract.js';

const require = createRequire(import.meta.url);
const haveBundled = (() => {
  try { require.resolve('tree-sitter-wasms/package.json'); return true; }
  catch { return false; }
})();

let registry;
async function reg() {
  if (!registry) {
    registry = await PackRegistry.load({
      ...DEFAULTS,
      root: process.cwd(),
      dir: process.cwd() + '/.cgraph',
      deps: { ...DEFAULTS.deps, offline: true },
    });
  }
  return registry;
}

async function parse(rel, content) {
  const r = await reg();
  const lang = r.detect(rel, content);
  assert.ok(lang, `no language detected for ${rel}`);
  const [res] = await r.parseBatch([{ file: { rel, content }, lang, tok: 0 }]);
  assert.equal(res.error, null, `parse error: ${res.error}`);
  assert.ok(res.extraction, `no extraction (skipped: ${res.skipped})`);
  return res.extraction;
}

const opts = { skip: !haveBundled };

test('builds a class -> method hierarchy', opts, async () => {
  const { nodes } = await parse('a.ts', `
export class Service {
  run(): void {}
  private helper(): number { return 1; }
}
`);
  const cls = nodes.find((n) => n.name === 'Service');
  const run = nodes.find((n) => n.name === 'run');
  const helper = nodes.find((n) => n.name === 'helper');

  assert.equal(cls.kind, 'class');
  assert.equal(run.kind, 'method');
  assert.equal(nodes[run.parentIndex].name, 'Service');
  assert.equal(nodes[helper.parentIndex].name, 'Service');
  assert.equal(run.depth, 2, 'module -> class -> method');
});

test('top-level constants do not adopt the rest of the file', opts, async () => {
  // Regression guard for a capture placed on (program ...) instead of the
  // declaration: the constant then spans the whole file and every later
  // definition becomes its child. The outline looked plausible but the
  // hierarchy — the thing the whole tool is built on — was wrong.
  const { nodes } = await parse('a.js', `
const LIMIT = 10;

function first() {}
function second() {}
class Later {}
`);
  const limit = nodes.find((n) => n.name === 'LIMIT');
  const first = nodes.find((n) => n.name === 'first');
  const later = nodes.find((n) => n.name === 'Later');

  assert.ok(limit, 'the constant should be extracted');
  assert.equal(nodes[first.parentIndex].kind, 'module', 'function must belong to the module');
  assert.equal(nodes[later.parentIndex].kind, 'module', 'class must belong to the module');
  assert.equal(first.depth, 1);
});

test('every definition range stays inside its parent', opts, async () => {
  const { nodes } = await parse('a.ts', `
const A = 1;
export class Outer {
  method() { const x = 1; }
}
export function after() {}
`);
  for (const n of nodes) {
    if (n.parentIndex === null) continue;
    const p = nodes[n.parentIndex];
    assert.ok(
      n.startByte >= p.startByte && n.endByte <= p.endByte,
      `${n.name} (${n.startByte}-${n.endByte}) escapes parent ${p.name} (${p.startByte}-${p.endByte})`
    );
  }
});

test('captures multi-line TypeScript signatures whole', opts, async () => {
  const { nodes } = await parse('a.ts', `
class S {
  async login(
    email: string,
    pw: string,
  ): Promise<Session> {
    return null;
  }
}
`);
  const login = nodes.find((n) => n.name === 'login');
  // The generic first-physical-line fallback would yield 'async login(' — which
  // omits every parameter type, the most useful part.
  assert.equal(login.signature, 'async login(email: string, pw: string): Promise<Session>');
});

test('extracts JSDoc and drops tag lines', opts, async () => {
  const { nodes } = await parse('a.ts', `
/**
 * Authenticates a user.
 * @param email the address
 * @returns a session
 */
export function login(email: string) {}
`);
  const fn = nodes.find((n) => n.name === 'login');
  assert.equal(fn.doc, 'Authenticates a user.');
});

test('extracts Python docstrings from inside the body', opts, async () => {
  const { nodes } = await parse('a.py', `
def login(email, pw):
    """Authenticate a user.

    Longer explanation here.
    """
    return None
`);
  const fn = nodes.find((n) => n.name === 'login');
  assert.match(fn.doc, /^Authenticate a user\./);
});

test('handles Python signatures with annotated defaults', opts, async () => {
  const { nodes } = await parse('a.py', `
def fetch(url: str, opts: dict = {"a": 1}, timeout: int = 30) -> Response:
    pass
`);
  const fn = nodes.find((n) => n.name === 'fetch');
  // A naive scan for the first ':' stops inside the type hint or the dict.
  assert.match(fn.signature, /-> Response$/);
  assert.match(fn.signature, /timeout: int = 30/);
});

test('attaches references to the enclosing definition', opts, async () => {
  const { nodes, refs } = await parse('a.ts', `
class S {
  outer() { helperOne(); }
  inner() { helperTwo(); }
}
`);
  const one = refs.find((r) => r.name === 'helperOne');
  const two = refs.find((r) => r.name === 'helperTwo');
  assert.equal(nodes[one.fromIndex].name, 'outer');
  assert.equal(nodes[two.fromIndex].name, 'inner');
});

test('captures the receiver of a member call', opts, async () => {
  const { refs } = await parse('a.ts', `
function f() { db.users.find(1); }
`);
  const call = refs.find((r) => r.name === 'find');
  // Without the receiver, `find` is unresolvable: dozens of objects have one.
  assert.equal(call.receiver, 'db.users');
});

test('file-level references attach to the module node', opts, async () => {
  const { nodes, refs } = await parse('a.js', `
setup();
`);
  const ref = refs.find((r) => r.name === 'setup');
  assert.equal(nodes[ref.fromIndex].kind, 'module', 'a top-level call must not be dropped');
});

test('expands named imports into one row per binding', opts, async () => {
  const { imports } = await parse('a.ts', `
import { alpha, beta as b } from './mod';
`);
  const alpha = imports.find((i) => i.symbol === 'alpha');
  const beta = imports.find((i) => i.symbol === 'beta');
  assert.equal(alpha.spec, './mod');
  assert.equal(beta.alias, 'b', 'the local binding name is what resolution needs');
});

test('does not emit duplicate rows for one import statement', opts, async () => {
  // Import queries overlap on purpose so side-effect imports are not missed;
  // the overlap must not survive into the index or it inflates use counts.
  const { imports } = await parse('a.ts', `
import { db } from '../db';
import bcrypt from 'bcrypt';
`);
  const dbRows = imports.filter((i) => i.spec === '../db');
  const bcryptRows = imports.filter((i) => i.spec === 'bcrypt');
  assert.equal(dbRows.length, 1, `expected 1 row for ../db, got ${dbRows.length}`);
  assert.equal(bcryptRows.length, 1);
  assert.equal(bcryptRows[0].alias, 'bcrypt');
});

test('keeps side-effect imports that bind nothing', opts, async () => {
  const { imports } = await parse('a.ts', `import './polyfill';`);
  assert.equal(imports.length, 1);
  assert.equal(imports[0].spec, './polyfill');
});

test('preserves relative depth in Python imports', opts, async () => {
  const { imports } = await parse('a.py', `
from ..pkg.mod import thing
`);
  const imp = imports.find((i) => i.symbol === 'thing');
  // Losing the leading dots makes the target unresolvable.
  assert.match(imp.spec, /^\.\./);
});

test('CommonJS require is captured', opts, async () => {
  const { imports } = await parse('a.js', `const lodash = require('lodash');`);
  const imp = imports.find((i) => i.spec === 'lodash');
  assert.ok(imp, 'require() is still how a large share of JS declares dependencies');
  assert.equal(imp.alias, 'lodash');
});

test('arrow functions assigned to consts read as functions', opts, async () => {
  const { nodes } = await parse('a.js', `export const handler = async (req) => { return 1; };`);
  const fn = nodes.find((n) => n.name === 'handler');
  assert.equal(fn.kind, 'function', 'searching for `handler` should find a function');
});

test('a file with no symbols still yields a module node', opts, async () => {
  const { nodes } = await parse('a.js', `// just a comment\n`);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].kind, 'module');
});

test('syntactically broken files do not throw', opts, async () => {
  // Half-typed code is the normal state of a file in an editor, and watch mode
  // will parse it. Extraction must degrade, not crash.
  const { nodes } = await parse('a.ts', `
export class Broken {
  method(: {{{
`);
  assert.ok(Array.isArray(nodes));
});

// ------------------------------------------------- same-range tiebreak
//
// The containment sweep pops the stack when `endByte <= startByte` and the sort
// tiebreak is `b.endByte - a.endByte`. For two sibling definitions with an
// IDENTICAL byte range but DIFFERENT names, the comparator returns 0, so the
// order is whatever the captures arrived in — and whichever is processed first
// ends up the parent of the other (the second nests under the first's stack
// entry). Real grammars rarely emit same-range/different-name captures, so this
// edge was untested. The guard: the parent-child assignment must be DETERMINISTIC
// (stable across repeated calls) and every child range must sit inside its
// parent. `Array.prototype.sort` is stable (ES2019), so equal-keyed definitions
// keep capture order and the first-captured becomes the parent — we pin that.

function sameRangeExtract(nameOrder) {
  const source = 'function a() {}\nfunction b() {}\n';
  // Both definitions share the exact range [0,16); only names differ.
  const mk = (name) => ({
    captures: [
      { name: 'name', text: name, startByte: 0, endByte: 9, startLine: 1, endLine: 1, startCol: 9, type: 'identifier' },
      { name: 'definition.function', text: source.slice(0, 16), startByte: 0, endByte: 16, startLine: 1, endLine: 1, startCol: 0, type: 'function_declaration' },
    ],
  });
  return extract({
    path: 'a.js',
    source,
    captures: { tags: nameOrder.map(mk), imports: [] },
    pack: {},
  });
}

test('same-range, different-name definitions get a deterministic parent', opts, () => {
  const first = sameRangeExtract(['Alpha', 'Beta']);
  const second = sameRangeExtract(['Alpha', 'Beta']);

  const shape = ({ nodes }) =>
    nodes.map((n) => `${n.name}::${n.parentIndex === null ? '-' : nodes[n.parentIndex].name}`);

  // Determinism: identical input order must yield identical parent assignment.
  assert.deepEqual(shape(first), shape(second), 'repeated extraction must be stable');

  // With a stable sort, the first-captured definition is the parent; the second
  // nests under it, and its range is inside the parent (identical range).
  const alpha = first.nodes.find((n) => n.name === 'Alpha');
  const beta = first.nodes.find((n) => n.name === 'Beta');
  assert.ok(alpha && beta, 'both same-range definitions are kept (dedupe keys on name)');
  assert.equal(first.nodes[alpha.parentIndex].kind, 'module', 'first-captured attaches to the module');
  assert.equal(first.nodes[beta.parentIndex].name, 'Alpha', 'second nests under the first');

  // Inversion of capture order inverts the parent — deterministic by capture
  // order, not arbitrary.
  const inv = sameRangeExtract(['Beta', 'Alpha']);
  const invAlpha = inv.nodes.find((n) => n.name === 'Alpha');
  assert.equal(inv.nodes[invAlpha.parentIndex].name, 'Beta', 'capture order is the tiebreak');

  // Every child range stays inside its parent (identical ranges satisfy this).
  for (const n of first.nodes) {
    if (n.parentIndex === null) continue;
    const p = first.nodes[n.parentIndex];
    assert.ok(n.startByte >= p.startByte && n.endByte <= p.endByte, `${n.name} escapes its parent`);
  }
});

test('JS/TS shorthand object properties do not swallow sibling members', opts, async () => {
  // Regression guard for placing @definition.field on the enclosing (object)
  // rather than on (shorthand_property_identifier): the shorthand field got the
  // entire object literal's byte range and silently adopted every sibling field
  // and method inside the object as its children.
  const src = `
const api = {
  create,
  destroy,
  version: 1,
  run: () => 42,
};
`;
  for (const file of ['a.js', 'a.ts']) {
    const { nodes } = await parse(file, src);
    const api = nodes.find((n) => n.name === 'api');
    const create = nodes.find((n) => n.name === 'create');
    const destroy = nodes.find((n) => n.name === 'destroy');
    const version = nodes.find((n) => n.name === 'version');
    const run = nodes.find((n) => n.name === 'run');

    assert.ok(api && create && destroy && version && run, `${file}: all members should be extracted`);
    assert.equal(nodes[create.parentIndex].name, 'api', `${file}: create belongs to api`);
    assert.equal(nodes[destroy.parentIndex].name, 'api', `${file}: destroy must not nest under create`);
    assert.equal(nodes[version.parentIndex].name, 'api', `${file}: version must not nest under create`);
    assert.equal(nodes[run.parentIndex].name, 'api', `${file}: run method must not nest under create`);
  }
});

test('TS docComment handles stacked modifiers, decorators, and plain comments', opts, async () => {
  // Regression guard for three JSDoc defects:
  // 1. A single-token modifier regex failed on `export default async`, falling
  //    back or losing the JSDoc.
  // 2. Decorators between the JSDoc and `export class` blocked doc lookup.
  // 3. `lastIndexOf('/**')` without a `*/` barrier jumped over code from a
  //    plain `/* ... */` comment to an earlier `/** ... */` block.
  const { nodes } = await parse('a.ts', `
/**
 * Runs the pipeline.
 * @param x input
 */
export default async function run(x: number) { return x; }

/**
 * Decorated service.
 * @internal
 */
@Injectable()
export class Service {}

/* Plain comment, not JSDoc */
export function afterPlain() {}
`);
  const run = nodes.find((n) => n.name === 'run');
  const service = nodes.find((n) => n.name === 'Service');
  const afterPlain = nodes.find((n) => n.name === 'afterPlain');

  assert.equal(run.doc, 'Runs the pipeline.');
  assert.equal(service.doc, 'Decorated service.');
  assert.ok(!afterPlain.doc?.includes('Decorated service'), 'plain comment must not jump back to an earlier JSDoc');
});

test('inline class members do not steal the enclosing class doc comment', opts, async () => {
  // Regression guard for same-line doc bleed: when a field or method is
  // written on the same line as its class header, linesAbove() looked above
  // the class line and attributed the class's JSDoc to the inline member too.
  const { nodes } = await parse('a.ts', `
/**
 * Configuration container.
 */
export class Config { public static readonly retries = 3; }
`);
  const cls = nodes.find((n) => n.name === 'Config');
  const retries = nodes.find((n) => n.name === 'retries');

  assert.equal(cls.doc, 'Configuration container.');
  assert.equal(retries.doc, null, 'same-line member after `{` must not inherit the class doc');
});

test('captures dynamic await import() and aliased require() bindings in JS and TS', opts, async () => {
  // Dynamic imports and renamed destructuring (`default: Better`, `a: b`) are
  // common for optional native dependencies; missing them leaves every method
  // call on the imported handle unresolvable.
  const src = `
const fs = await import('node:fs');
const { Store, Indexer } = await import('./store.js');
const { a, default: Better } = await import('better-sqlite3');
const { x, y: z } = require('./cjs.js');
`;
  for (const file of ['a.js', 'a.ts', 'a.tsx']) {
    const { imports } = await parse(file, src);

    const fsImp = imports.filter((i) => i.spec === 'node:fs');
    assert.equal(fsImp.length, 1, `${file}: single row for default dynamic import`);
    assert.equal(fsImp[0].symbol, null);
    assert.equal(fsImp[0].alias, 'fs');

    const storeImps = imports.filter((i) => i.spec === './store.js');
    assert.deepEqual(
      storeImps.map((i) => [i.symbol, i.alias]).sort(),
      [['Indexer', 'Indexer'], ['Store', 'Store']],
      `${file}: destructured dynamic import binds each symbol`
    );

    const sqliteImps = imports.filter((i) => i.spec === 'better-sqlite3');
    assert.deepEqual(
      sqliteImps.map((i) => [i.symbol, i.alias]).sort(),
      [['a', 'a'], ['default', 'Better']],
      `${file}: mixed shorthand and aliased pair_pattern in dynamic import`
    );

    const cjsImps = imports.filter((i) => i.spec === './cjs.js');
    assert.deepEqual(
      cjsImps.map((i) => [i.symbol, i.alias]).sort(),
      [['x', 'x'], ['y', 'z']],
      `${file}: aliased pair_pattern in CommonJS require()`
    );
  }
});

test('captures @reference.bind and @reference.bind_prop in JS and TS', opts, async () => {
  // Local origin bindings feed the resolver's receiver-origin pass so calls
  // like `this.store.query()` or `reg.lookup()` resolve without guessing.
  const jsSrc = `
class App {
  init(ctx) {
    const s = new Store();
    this.store = s;
    this.cache ??= new Cache();
    const { store, registry: reg } = ctx;
  }
}
`;
  const js = await parse('a.js', jsSrc);
  const jsBinds = js.refs.filter((r) => r.kind === 'bind');
  assert.ok(jsBinds.some((r) => r.name === 's' && r.receiver === 'new Store()'));
  assert.ok(jsBinds.some((r) => r.name === 'this.store' && r.receiver === 's'));
  assert.ok(jsBinds.some((r) => r.name === 'this.cache' && r.receiver === 'new Cache()'));

  const jsBindProps = js.refs.filter((r) => r.kind === 'bind_prop');
  assert.ok(jsBindProps.some((r) => r.name === 'store' && r.receiver === 'ctx'));
  assert.ok(jsBindProps.some((r) => r.name === 'registry=reg' && r.receiver === 'ctx'));

  const tsSrc = `
class App {
  store: Store;
  #priv: Helper;
  init(ctx: Context) {
    const s: Store = getStore();
    const { store, registry: reg } = ctx;
  }
}
`;
  const ts = await parse('a.ts', tsSrc);
  const tsBinds = ts.refs.filter((r) => r.kind === 'bind');
  assert.ok(tsBinds.some((r) => r.name === 'store' && r.receiver === 'Store'));
  assert.ok(tsBinds.some((r) => r.name === '#priv' && r.receiver === 'Helper'));
  assert.ok(tsBinds.some((r) => r.name === 's' && r.receiver === 'Store'));
  assert.ok(tsBinds.some((r) => r.name === 's' && r.receiver === 'getStore()'));

  const tsBindProps = ts.refs.filter((r) => r.kind === 'bind_prop');
  assert.ok(tsBindProps.some((r) => r.name === 'store' && r.receiver === 'ctx'));
  assert.ok(tsBindProps.some((r) => r.name === 'registry=reg' && r.receiver === 'ctx'));
});

test('captures a for-of loop variable as @reference.bind, and never for..in', opts, async () => {
  // `for (const q of QUESTIONS) q.ask(ctx)` is how callback arrays are driven.
  // Without a bind for `q`, the loop variable has no origin, so the arguments
  // flowing into `q.ask(ctx)` never reach the array's methods — the resolver
  // silently loses every parameter of every sibling callback. `for..in` binds
  // a KEY, not an element, so it must not be captured as an element bind.
  const src = `
function drive(QUESTIONS) {
  for (const q of QUESTIONS) {
    q.ask(ctx);
  }
  for (const key in map) {
    use(key);
  }
}
`;
  for (const file of ['a.js', 'a.ts']) {
    const { refs } = await parse(file, src);
    const binds = refs.filter((r) => r.kind === 'bind');
    assert.ok(
      binds.some((r) => r.name === 'q' && r.receiver === 'QUESTIONS'),
      `${file}: for-of must bind the loop variable to the iterable`
    );
    assert.ok(
      !binds.some((r) => r.name === 'key' && r.receiver === 'map'),
      `${file}: for..in must not bind the loop variable to the object`
    );
  }
});

test('captures @reference.param in source order for JS and TS', opts, async () => {
  // Positional argument flow (arg0/arg1/arg2 -> param) depends on parameters
  // staying in exact source order even when plain, default, rest, and
  // destructured parameter forms are mixed.
  const js = await parse('a.js', `
function mixed(a, b = 1, c, ...rest) {}
function opts({ x, y = 2, z: w, k: v = 3 } = {}) {}
const single = item => item.run();
`);
  const paramsOf = (ext, fnName) => {
    const idx = ext.nodes.findIndex((n) => n.name === fnName);
    return ext.refs.filter((r) => r.kind === 'param' && r.fromIndex === idx);
  };
  assert.deepEqual(paramsOf(js, 'mixed').map((r) => r.name), ['a', 'b', 'c', 'rest']);
  assert.deepEqual(paramsOf(js, 'opts').map((r) => r.name), ['x', 'y', 'w', 'v']);
  assert.deepEqual(paramsOf(js, 'single').map((r) => r.name), ['item']);

  const ts = await parse('a.ts', `
function typed(a: Store, b?: Config, c: string = 'x', ...rest: Item[]) {}
function opts({ x, y = 2, z: w, k: v = 3 }: Opts) {}
const single = item => item.run();
`);
  const typedParams = paramsOf(ts, 'typed');
  assert.deepEqual(typedParams.map((r) => r.name), ['a', 'b', 'c', 'rest']);
  assert.equal(typedParams[0].receiver, 'Store');
  assert.equal(typedParams[1].receiver, 'Config');
  assert.equal(typedParams[2].receiver, null);
  assert.deepEqual(paramsOf(ts, 'opts').map((r) => r.name), ['x', 'y', 'w', 'v']);
  assert.deepEqual(paramsOf(ts, 'single').map((r) => r.name), ['item']);
});

test('captures @reference.return and call-site @reference.arg0/arg1/arg2/arg_opt in JS and TS', opts, async () => {
  // Return expressions and call-site arguments let the resolver propagate types
  // across factory functions and constructor/helper boundaries.
  const src = `
function make() {
  return new Store();
}
const getStore = () => this.store;
const load = async () => await fetchStore();
function wire(store, reg) {
  run(store, this.cfg, reg);
  new Indexer(store, this.cfg, reg);
  new Indexer({ store, registry: reg, cfg: this.config });
  run({ store, reg: this.reg });
}
`;
  for (const file of ['a.js', 'a.ts']) {
    const { refs } = await parse(file, src);

    const returns = refs.filter((r) => r.kind === 'return');
    assert.ok(returns.some((r) => r.name === 'new Store()'), `${file}: block return`);
    assert.ok(returns.some((r) => r.name === 'this.store'), `${file}: concise arrow member return`);
    assert.ok(returns.some((r) => r.name === 'await fetchStore()'), `${file}: concise arrow await return`);

    const arg0 = refs.filter((r) => r.kind === 'arg0');
    const arg1 = refs.filter((r) => r.kind === 'arg1');
    const arg2 = refs.filter((r) => r.kind === 'arg2');
    const argOpt = refs.filter((r) => r.kind === 'arg_opt');

    assert.ok(arg0.some((r) => r.receiver === 'run' && r.name === 'store'), `${file}: call arg0`);
    assert.ok(arg1.some((r) => r.receiver === 'run' && r.name === 'this.cfg'), `${file}: call arg1`);
    assert.ok(arg2.some((r) => r.receiver === 'run' && r.name === 'reg'), `${file}: call arg2`);

    assert.ok(arg0.some((r) => r.receiver === 'Indexer' && r.name === 'store'), `${file}: new arg0`);
    assert.ok(arg1.some((r) => r.receiver === 'Indexer' && r.name === 'this.cfg'), `${file}: new arg1`);
    assert.ok(arg2.some((r) => r.receiver === 'Indexer' && r.name === 'reg'), `${file}: new arg2`);

    assert.ok(argOpt.some((r) => r.receiver === 'Indexer' && r.name === 'store'), `${file}: new shorthand arg_opt`);
    assert.ok(argOpt.some((r) => r.receiver === 'Indexer' && r.name === 'registry=reg'), `${file}: new pair identifier arg_opt`);
    assert.ok(argOpt.some((r) => r.receiver === 'Indexer' && r.name === 'cfg=this.config'), `${file}: new pair member arg_opt`);
    assert.ok(argOpt.some((r) => r.receiver === 'run' && r.name === 'store'), `${file}: call shorthand arg_opt`);
    assert.ok(argOpt.some((r) => r.receiver === 'run' && r.name === 'reg=this.reg'), `${file}: call pair member arg_opt`);
  }
});

test('captures @reference.arg3 and (await import(...)).prop bindings in JS, TS, and TSX', opts, async () => {
  // 4-argument helper calls (like toolMap(store, config, args, ledger)) and
  // parenthesized dynamic imports (`(await import('./mod.js')).default`) are
  // common in ESM codebases; without capturing them, those receivers degrade to
  // INFERRED.
  for (const file of ['a.js', 'a.ts', 'a.tsx']) {
    const src = `
async function load(a, b, c, ledger) {
  const goPack = (await import('./packs/go.js')).default;
  const helper = (await import('./util.js')).runHelper;
  runTool(a, b, c, ledger);
  new Runner(a, b, c, ledger);
  return { goPack, helper };
}
`;
    const { refs, imports } = await parse(file, src);
    const arg3 = refs.filter((r) => r.kind === 'arg3');
    assert.ok(arg3.some((r) => r.receiver === 'runTool' && r.name === 'ledger'), `${file}: call arg3`);
    assert.ok(arg3.some((r) => r.receiver === 'Runner' && r.name === 'ledger'), `${file}: new arg3`);

    const defImp = imports.find((i) => i.spec === './packs/go.js' && i.alias === 'goPack');
    assert.ok(defImp, `${file}: (await import(...)).default captured`);
    assert.equal(defImp.symbol, 'default');

    const namedImp = imports.find((i) => i.spec === './util.js' && i.alias === 'helper');
    assert.ok(namedImp, `${file}: (await import(...)).runHelper captured`);
    assert.equal(namedImp.symbol, 'runHelper');
  }
});
