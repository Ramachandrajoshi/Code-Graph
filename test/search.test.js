/**
 * Search and graph-traversal tests.
 *
 * Search is judged on whether the *right* answer comes first, not on whether a
 * match exists. An agent reads results top-down and stops early, so ranking is
 * the feature.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildFixture } from './fixture.js';
import { search, renderHits, suggestSymbols } from '../src/core/search.js';
import { callers, callees, impact, shortestPath, importers } from '../src/core/graph.js';
import { computeRanks } from '../src/core/rank.js';

const require = createRequire(import.meta.url);
const skip = (() => {
  try { require.resolve('tree-sitter-wasms/package.json'); return false; }
  catch { return true; }
})();
const opts = { skip };

const REPO = {
  'package.json': '{"name":"t"}',
  'src/auth/login.ts': `
import { findUser } from '../db';

/** Authenticates a user against the credential store. */
export async function handleLogin(email: string, pw: string): Promise<boolean> {
  const user = await findUser(email);
  return checkPassword(user, pw);
}

function checkPassword(user: unknown, pw: string): boolean {
  return true;
}
`,
  'src/db.ts': `
export function findUser(email: string) { return { email }; }
export function saveUser(user: unknown) { return user; }
`,
  'src/api/routes.ts': `
import { handleLogin } from '../auth/login';

export function postLogin(req: Request) {
  return handleLogin('a', 'b');
}
`,
  'src/unrelated.ts': `
export function unrelatedThing() { return 1; }
`,
};

test('exact name match outranks fuzzy matches', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const hits = search(fx.store, 'findUser');
    assert.equal(hits[0].node.name, 'findUser', 'the exact match must come first');
  } finally { fx.cleanup(); }
});

test('finds a symbol by a camelCase component word', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    // The headline search case: nobody types 'handleLogin', they type 'login'.
    const hits = search(fx.store, 'login');
    const names = hits.map((h) => h.node.name);
    assert.ok(names.includes('handleLogin'), `'login' should find handleLogin; got ${names}`);
  } finally { fx.cleanup(); }
});

test('finds a symbol by doc text', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const hits = search(fx.store, 'credential');
    assert.ok(
      hits.some((h) => h.node.name === 'handleLogin'),
      'doc comments are part of the searchable surface'
    );
  } finally { fx.cleanup(); }
});

test('substring search finds a fragment inside an identifier', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const hits = search(fx.store, 'assw'); // inside checkPassword
    assert.ok(hits.some((h) => h.node.name === 'checkPassword'), 'trigram fallback should hit');
  } finally { fx.cleanup(); }
});

test('kind filter excludes other kinds', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const hits = search(fx.store, 'user', { kind: 'function' });
    assert.ok(hits.length > 0);
    assert.ok(hits.every((h) => h.node.kind === 'function'));
  } finally { fx.cleanup(); }
});

test('path filter scopes results to a subtree', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const hits = search(fx.store, 'user', { path: 'src/db' });
    assert.ok(hits.length > 0);
    assert.ok(hits.every((h) => h.node.path.startsWith('src/db')));
  } finally { fx.cleanup(); }
});

test('a query with FTS operator characters does not throw', opts, async () => {
  // Unescaped, these are FTS5 syntax errors rather than searches. An agent will
  // absolutely paste 'get-user' or 'foo:bar' into this.
  const fx = await buildFixture(REPO);
  try {
    for (const q of ['get-user', 'foo:bar', 'a"b', 'x*', 'NEAR(a b)', '((']) {
      assert.doesNotThrow(() => search(fx.store, q), `query '${q}' should degrade, not throw`);
    }
  } finally { fx.cleanup(); }
});

test('an empty query returns nothing rather than everything', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    assert.deepEqual(search(fx.store, '   '), []);
  } finally { fx.cleanup(); }
});

test('limit is respected', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    assert.ok(search(fx.store, 'user', { limit: 2 }).length <= 2);
  } finally { fx.cleanup(); }
});

// ------------------------------------------------- deterministic ordering (#3)
//
// Why this matters: SQLite does not guarantee an ordering for tied ORDER BY
// keys, and score/rank ties shuffle rows between runs. Non-deterministic output
// breaks prompt-cache hits and makes the same query answer differently on
// identical input. The ORDER BY clauses add an explicit `id` tiebreak, and the
// JS sort ties on (final, qname, id) — so repeated calls are byte-identical.

async function tieStore() {
  const { Store } = await import('../src/core/store.js');
  const store = await Store.memory({ forceNoFts: true });
  const fileId = store.upsertFile({
    path: 'src/t.js', lang: 'javascript', pack: 'javascript',
    hash: 'h', mtime: 1, size: 1, loc: 40, tok: 200, parsed: 1,
  });
  // All rank 0 (untouched by PageRank) and all matched identically by a prefix
  // query, so every hit has the SAME final score — a genuine tie. Insertion is
  // NOT alphabetical, so a sort that ignored the tiebreak could return a
  // different order than the documented (final, qname, id) ordering.
  const names = ['zeta', 'alpha', 'mid', 'beta', 'gamma', 'delta'];
  names.forEach((n, i) => {
    store.insertNode({
      fileId, kind: 'function', name: `compute_${n}`,
      qname: `src/t.js::compute_${n}`,
      startLine: 1 + i * 3, endLine: 3 + i * 3, startByte: i * 30, endByte: i * 30 + 20,
      signature: `compute_${n}()`, doc: 'a tied candidate',
    });
  });
  return store;
}

test('the same query on the same store returns byte-identical output', async () => {
  const store = await tieStore();
  try {
    const render = () => {
      const hits = search(store, 'compute', { limit: 50 });
      return { text: renderHits(hits).join('\n'), ids: hits.map((h) => h.node.id) };
    };
    const a = render();
    const b = render();
    assert.deepEqual(a.ids, b.ids, 'the id sequence must be identical across runs');
    assert.equal(a.text, b.text, 'the rendered string must be byte-identical across runs');
  } finally { store.close(); }
});

test('tied scores resolve to a stable, documented order (not insertion order)', async () => {
  const store = await tieStore();
  try {
    const hits = search(store, 'compute', { limit: 50 });
    // A real tie must be present, else the test guards nothing.
    assert.ok(hits.length >= 2, 'expected multiple tied candidates');
    const finals = new Set(hits.map((h) => h.final));
    assert.equal(finals.size, 1, `expected one tied score, got ${[...finals]}`);

    // Order must equal the documented tiebreak: final desc, then qname asc.
    const expected = [...hits].sort(
      (x, y) => y.final - x.final || x.node.qname.localeCompare(y.node.qname) || x.node.id - y.node.id
    );
    assert.deepEqual(hits.map((h) => h.node.qname), expected.map((h) => h.node.qname),
      'tied rows must follow the deterministic (final, qname, id) order');
  } finally { store.close(); }
});

test('suggestSymbols is deterministic and never fabricates (real index only)', async () => {
  const store = await tieStore();
  try {
    // Same query twice → identical suggestion list (byte-stable ordering).
    const a = suggestSymbols(store, 'compute_alpha', { limit: 5 }).map((s) => s.name);
    const b = suggestSymbols(store, 'compute_alpha', { limit: 5 }).map((s) => s.name);
    assert.deepEqual(a, b, 'suggestions must be byte-stable across runs');
    assert.ok(a.includes('compute_alpha'), 'the exact near-miss is suggested from the real index');

    // A query sharing no trigrams with any name → no suggestion (no fabrication).
    assert.deepEqual(suggestSymbols(store, 'zzzzqqqq', { limit: 5 }), [],
      'nothing above the similarity floor must return an empty list, not invented names');
  } finally { store.close(); }
});

// ------------------------------------------------- search without FTS5

/**
 * Node's bundled SQLite omits FTS5 in many builds, so the degraded path is the
 * one a large share of users actually run. These tests force it off so it gets
 * exercised even on a machine that has FTS5.
 */
async function noFtsStore() {
  const { Store } = await import('../src/core/store.js');
  const store = await Store.memory({ forceNoFts: true });
  const fileId = store.upsertFile({
    path: 'src/auth.js', lang: 'javascript', pack: 'javascript',
    hash: 'h', mtime: 1, size: 1, loc: 20, tok: 100, parsed: 1,
  });
  store.insertNode({
    fileId, kind: 'function', name: 'handleLogin', qname: 'src/auth.js::handleLogin',
    startLine: 1, endLine: 8, startByte: 0, endByte: 120,
    signature: 'handleLogin(email, pw)', doc: 'Authenticates a user against the credential store.',
  });
  store.insertNode({
    fileId, kind: 'function', name: 'saveRecord', qname: 'src/auth.js::saveRecord',
    startLine: 10, endLine: 14, startByte: 130, endByte: 200,
    signature: 'saveRecord(r)', doc: 'Persists a record.',
  });
  return store;
}

test('finds a camelCase component word without FTS5', async () => {
  const store = await noFtsStore();
  try {
    const names = search(store, 'login').map((h) => h.node.name);
    assert.ok(names.includes('handleLogin'), `expected handleLogin, got ${names}`);
  } finally { store.close(); }
});

test('searches doc text without FTS5', async () => {
  const store = await noFtsStore();
  try {
    // The capability most obviously lost if the fallback only covered names.
    const names = search(store, 'credential').map((h) => h.node.name);
    assert.ok(names.includes('handleLogin'), `expected handleLogin, got ${names}`);
  } finally { store.close(); }
});

test('searches signatures without FTS5', async () => {
  const store = await noFtsStore();
  try {
    const names = search(store, 'pw').map((h) => h.node.name);
    assert.ok(names.includes('handleLogin'));
  } finally { store.close(); }
});

test('exact match still ranks first without FTS5', async () => {
  const store = await noFtsStore();
  try {
    assert.equal(search(store, 'saveRecord')[0].node.name, 'saveRecord');
  } finally { store.close(); }
});

test('LIKE wildcards in a query are escaped, not interpreted', async () => {
  // Without escaping, a query of '%' matches every symbol and the user gets a
  // dump of the entire repository instead of a search result.
  const store = await noFtsStore();
  try {
    assert.doesNotThrow(() => search(store, '%'));
    assert.doesNotThrow(() => search(store, '_'));
    const all = search(store, '%').map((h) => h.node.name);
    assert.ok(!all.includes('saveRecord'), "'%' must not behave as match-everything");
  } finally { store.close(); }
});

test('operator characters do not throw without FTS5', async () => {
  const store = await noFtsStore();
  try {
    for (const q of ['get-user', 'foo:bar', 'a"b', '((', 'NEAR(a b)']) {
      assert.doesNotThrow(() => search(store, q), `query '${q}' should degrade, not throw`);
    }
  } finally { store.close(); }
});

// ------------------------------------------------- FTS5 / LIKE parity
//
// Two text-retrieval implementations exist because Node's bundled SQLite omits
// FTS5 in many builds, and the caller CANNOT tell which ran (the comment in
// search.js says so). That makes the candidate SET they feed into the scorer a
// real correctness surface: if one path matches a symbol the other does not,
// the same query returns different answers depending on the Node binary — and
// no test would notice. These tests force FTS5 ON and OFF over identical seed
// data and assert the top results OVERLAP.

/** Seed identical nodes into a store, with FTS5 on or off as requested. */
async function seedStore({ forceNoFts }) {
  const { Store } = await import('../src/core/store.js');
  const store = await Store.memory({ forceNoFts });
  const fileId = store.upsertFile({
    path: 'src/users.js', lang: 'javascript', pack: 'javascript',
    hash: 'h', mtime: 1, size: 1, loc: 40, tok: 200, parsed: 1,
  });
  // A hyphenated name is the crux: the FTS5 path strips `-` and searches the
  // `get`/`user` fragments; the LIKE path historically ALSO matched the raw
  // `%get-user%` substring, which FTS5 can never produce — a divergence.
  store.insertNode({
    fileId, kind: 'function', name: 'get-user', qname: 'src/users.js::get-user',
    startLine: 1, endLine: 4, startByte: 0, endByte: 60,
    signature: 'get-user(id)', doc: 'Fetches a user record.',
  });
  store.insertNode({
    fileId, kind: 'function', name: 'getUserRecord', qname: 'src/users.js::getUserRecord',
    startLine: 6, endLine: 9, startByte: 70, endByte: 140,
    signature: 'getUserRecord(id)', doc: 'Loads a user record.',
  });
  store.insertNode({
    fileId, kind: 'function', name: 'saveUser', qname: 'src/users.js::saveUser',
    startLine: 11, endLine: 14, startByte: 150, endByte: 220,
    signature: 'saveUser(u)', doc: 'Persists a user record.',
  });
  return store;
}

test('FTS5 and LIKE paths return overlapping results for an operator query', async () => {
  // The parity guard. A query with an operator char (hyphen) must surface the
  // same set of candidate symbols on both builds, because nothing tells the
  // caller which build it is on.
  const fts = await seedStore({ forceNoFts: false });
  const like = await seedStore({ forceNoFts: true });
  try {
    const ftsNames = search(fts, 'get-user', { limit: 10 }).map((h) => h.node.name);
    const likeNames = search(like, 'get-user', { limit: 10 }).map((h) => h.node.name);

    const overlap = ftsNames.filter((n) => likeNames.includes(n));
    assert.ok(
      overlap.length >= 2,
      `top results must overlap between FTS5=[${ftsNames}] and LIKE=[${likeNames}]`
    );
    // Both paths must find the hyphenated symbol itself — the whole point of
    // aligning term construction (see buildTerms in search.js).
    assert.ok(ftsNames.includes('get-user'), 'FTS5 path must find get-user');
    assert.ok(likeNames.includes('get-user'), 'LIKE path must find get-user');
  } finally {
    fts.close();
    like.close();
  }
});

// ------------------------------------------------- loud filter guidance
//
// A --lang / --path / --kind typo, an out-of-enum kind, or a language whose
// pack never loaded empties the result set, and an empty array reads exactly
// like "no matches exist" — nudging the agent to stop looking (silent
// truncation of the answer space, which AGENTS.md forbids). search() must say
// the unfiltered set was non-empty and the filter emptied it.

test('a filter that excludes everything emits guidance, not a silent empty', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    // 'user' matches several TS symbols; filtering to a language not present in
    // the repo excludes all of them.
    const hits = search(fx.store, 'user', { lang: 'python' });
    assert.equal(hits.length, 0, 'the filter legitimately excludes every match');
    assert.ok(hits.filterNote, 'a filter that emptied a non-empty set must report it');
    assert.match(hits.filterNote, /matched/, 'the guidance states symbols matched before the filter');
    assert.match(hits.filterNote, /--lang/, 'it names the filter that caused the empty result');
    assert.match(hits.filterNote, /\d+ symbol/, 'it states the count so the agent questions the filter');

    // No guidance when the filter legitimately matches — must stay silent.
    const ok = search(fx.store, 'user', { lang: 'typescript' });
    assert.ok(ok.length > 0);
    assert.ok(!ok.filterNote, 'a filter that keeps results adds no guidance line');
  } finally { fx.cleanup(); }
});

test('FTS5 availability is recorded so doctor can report it', async () => {
  const off = await noFtsStore();
  try { assert.equal(off.getMeta('fts5'), '0'); } finally { off.close(); }

  const { Store } = await import('../src/core/store.js');
  const on = await Store.memory();
  try {
    // Whichever this build supports, the flag must reflect reality rather than
    // an assumption.
    assert.equal(on.getMeta('fts5'), on.hasFts5 ? '1' : '0');
  } finally { on.close(); }
});

// ------------------------------------------------- files with no symbols

/**
 * Images, binaries, oversized files and the like never produce a `nodes`
 * row, so every strategy above is blind to them. `find` still has to be able
 * to answer "where is favicon.ico" instead of reporting it doesn't exist.
 */
test('an unparsed file (e.g. a skipped image) is still findable by name', async () => {
  const { Store } = await import('../src/core/store.js');
  const store = await Store.memory();
  try {
    store.upsertFile({
      path: 'public/favicon.ico', lang: null, pack: null,
      hash: 'h', mtime: 1, size: 100, loc: 0, tok: 0, parsed: 0,
      skipReason: 'image',
    });

    const hits = search(store, 'favicon');
    assert.ok(hits.length, 'expected a hit for an unparsed image file');
    const hit = hits[0];
    assert.equal(hit.node.kind, 'file');
    assert.equal(hit.node.path, 'public/favicon.ico');
    assert.equal(hit.node.skipReason, 'image');
  } finally { store.close(); }
});

test('a parsed file with symbols is not double-reported as a bare file match', async () => {
  const store = await noFtsStore();
  try {
    const hits = search(store, 'handleLogin');
    const fileHits = hits.filter((h) => h.node.kind === 'file');
    assert.equal(fileHits.length, 0, 'a parsed file should be reached through its symbols, not as a file row');
  } finally { store.close(); }
});

// ---------------------------------------------------------------- traversal

test('callers finds who calls a symbol', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const node = fx.node('handleLogin');
    const rows = callers(fx.store, node.id);
    assert.ok(rows.some((r) => r.qname.includes('postLogin')), 'postLogin calls handleLogin');
  } finally { fx.cleanup(); }
});

test('callers groups multiple call sites into one row', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/a.js': `
export function target() {}
export function caller() { target(); target(); target(); }
`,
  });
  try {
    const rows = callers(fx.store, fx.node('target').id);
    const row = rows.find((r) => r.qname.includes('caller'));
    assert.equal(rows.filter((r) => r.qname.includes('caller')).length, 1, 'one row per caller');
    assert.equal(row.sites, 3, 'call-site count is retained');
  } finally { fx.cleanup(); }
});

test('callers reports the weakest confidence among a caller\'s sites, not the strongest', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/a.js': `
export function target() {}
export function caller() { target(); }
`,
  });
  try {
    const target = fx.node('target');
    const caller = fx.node('caller');

    // A second, INFERRED call site to the same target from the same caller —
    // grouping must not let the first EXACT site launder this one.
    fx.store.run(
      `INSERT INTO edges(src_id, dst_id, ext_id, kind, confidence, file_id, line)
       VALUES (?, ?, NULL, 'call', 'INFERRED', ?, ?)`,
      caller.id, target.id, caller.file_id, caller.start_line
    );

    const rows = callers(fx.store, target.id);
    const row = rows.find((r) => r.qname.includes('caller'));
    assert.equal(row.sites, 2, 'both call sites credited to the same caller');
    assert.equal(row.confidence, 'INFERRED', 'one inferred site must not be hidden behind an exact one');
  } finally { fx.cleanup(); }
});

test('callees separates internal targets from dependencies', opts, async () => {
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/lib.js': 'export function local() {}\n',
    'src/a.js': "import express from 'express';\nimport { local } from './lib';\nexport function f() { local(); express(); }\n",
  });
  try {
    const { internal, external } = callees(fx.store, fx.node('f').id);
    assert.ok(internal.some((r) => r.qname.includes('local')));
    assert.ok(external.some((r) => r.package === 'express'));
  } finally { fx.cleanup(); }
});

test('impact walks transitively and reports distance', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const result = impact(fx.store, fx.node('findUser').id, { depth: 3 });
    const names = result.nodes.map((n) => n.qname);

    assert.ok(names.some((n) => n.includes('handleLogin')), 'direct caller');
    assert.ok(names.some((n) => n.includes('postLogin')), 'transitive caller');

    const direct = result.nodes.find((n) => n.qname.includes('handleLogin'));
    const indirect = result.nodes.find((n) => n.qname.includes('postLogin'));
    assert.ok(indirect.distance > direct.distance, 'distance must increase with hops');
  } finally { fx.cleanup(); }
});

test('impact excludes unrelated symbols', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const result = impact(fx.store, fx.node('findUser').id, { depth: 5 });
    assert.ok(
      !result.nodes.some((n) => n.qname.includes('unrelatedThing')),
      'impact must not sweep in the whole repo'
    );
  } finally { fx.cleanup(); }
});

test('impact respects the depth limit', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const shallow = impact(fx.store, fx.node('findUser').id, { depth: 1 });
    assert.ok(shallow.nodes.every((n) => n.distance === 1));
  } finally { fx.cleanup(); }
});

test('shortestPath finds a route between distant symbols', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const from = fx.node('postLogin');
    const to = fx.node('findUser');
    const path = shortestPath(fx.store, from.id, to.id);

    assert.ok(path, 'a path exists: postLogin -> handleLogin -> findUser');
    assert.equal(path[0], from.id);
    assert.equal(path.at(-1), to.id);
    assert.equal(path.length, 3);
  } finally { fx.cleanup(); }
});

test('shortestPath returns null when no route exists', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const path = shortestPath(fx.store, fx.node('unrelatedThing').id, fx.node('findUser').id);
    assert.equal(path, null, 'absence of a path must be reported, not faked');
  } finally { fx.cleanup(); }
});

test('importers lists files importing a given file', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    const dbFile = fx.store.getFileByPath('src/db.ts');
    const rows = importers(fx.store, dbFile.id);
    assert.ok(rows.some((r) => r.path === 'src/auth/login.ts'));
  } finally { fx.cleanup(); }
});

// ---------------------------------------------------------------- ranking

test('ranking gives called symbols a higher rank than uncalled ones', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    computeRanks(fx.store);
    const called = fx.node('findUser');
    const orphan = fx.node('unrelatedThing');
    assert.ok(
      called.rank >= orphan.rank,
      `a called symbol should outrank an isolated one (${called.rank} vs ${orphan.rank})`
    );
  } finally { fx.cleanup(); }
});

test('ranks are normalized into 0..1', opts, async () => {
  const fx = await buildFixture(REPO);
  try {
    computeRanks(fx.store);
    const rows = fx.store.all('SELECT rank FROM nodes');
    assert.ok(rows.every((r) => r.rank >= 0 && r.rank <= 1), 'rank must be comparable across repos');
    assert.ok(rows.some((r) => r.rank > 0), 'not everything can be zero');
  } finally { fx.cleanup(); }
});

test('ranking an empty graph does not crash', opts, async () => {
  const fx = await buildFixture({ 'package.json': '{"name":"t"}', 'src/a.js': '// nothing\n' });
  try {
    assert.doesNotThrow(() => computeRanks(fx.store));
  } finally { fx.cleanup(); }
});

// ------------------------------------------------- partial-name & scoring fixes

test('partial-name search ranks real functions above object-literal fields and stem-only matches', opts, async () => {
  // Why it matters:
  // 1) Object-literal keys inside const tables / module scope previously got
  //    exact-name scores higher than real functions containing the word, so
  //    searching "grammar" returned 12 table fields and hid resolveGrammar.
  // 2) A stem-only prefix match ("report" for "repo") previously outranked a
  //    whole-word identifier part ("benchmarkRepo").
  // 3) identifierUsers previously doubled the score of exact matches whose body
  //    mentioned their own name, pushing the floor above compound matches.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/langs.js': [
      'export const LANGS = [',
      '  { id: "a", grammar: "a" },',
      '  { id: "b", grammar: "b" },',
      '  { id: "c", grammar: "c" },',
      '  { id: "d", grammar: "d" },',
      '];',
      'export function resolveGrammar(id) { return id; }',
      'export function report(x) { return x; }',
      'export function benchmarkRepo(dir) { return dir; }',
      'export function search(q) { return q && search.name; }',
      'export function textSearch(q) { return q; }',
      '',
    ].join('\n'),
  });
  try {
    const grammarHits = search(fx.store, 'grammar');
    assert.equal(
      grammarHits[0].node.name, 'resolveGrammar',
      `real function resolveGrammar must outrank object-literal fields; got ${grammarHits.map((h) => `${h.node.name}(${h.node.kind})`)}`
    );

    const repoHits = search(fx.store, 'repo');
    assert.equal(
      repoHits[0].node.name, 'benchmarkRepo',
      `whole-word name part benchmarkRepo must outrank stem-only prefix match report; got ${repoHits.map((h) => h.node.name)}`
    );

    const searchHits = search(fx.store, 'search');
    const searchNames = searchHits.map((h) => h.node.name);
    assert.equal(searchNames[0], 'search', 'exact match still ranks first');
    assert.ok(
      searchNames.includes('textSearch'),
      `compound function textSearch must not be cut by an inflated exact/uses floor; got ${searchNames}`
    );
  } finally { fx.cleanup(); }
});

test('case-insensitive qualified query matches the leaf member', opts, async () => {
  // Why it matters: the plan.leaf checks compared exact case, so querying
  // `client#connect` or `Client#CONNECT` missed the qualified boost and floor.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/client.js': [
      'export class Client { Connect() { return 1; } Disconnect() { return 2; } }',
      'export class Other { Connect() { return 3; } }',
      '',
    ].join('\n'),
  });
  try {
    const hits = search(fx.store, 'client#connect');
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].node.qname, 'src/client.js::Client#Connect');
    assert.ok(
      !hits.some((h) => h.node.qname.includes('Other#Connect')),
      'qualified leaf match should tighten the floor and drop unrelated members'
    );
  } finally { fx.cleanup(); }
});

test('common-word partial query still surfaces name-part functions over hundreds of body hits', async (t) => {
  // Why it matters: when >150 functions mention a common word ("file") in their
  // bodies, the all-column FTS5 query filled its LIMIT 150 before reaching
  // compound-named functions matching in `parts`. Dedicated `{name parts}`
  // candidate retrieval ensures name-part matches always enter scoring.
  const { Store } = await import('../src/core/store.js');
  const store = await Store.memory();
  try {
    if (!store.hasFts5) return t.skip('FTS5 not available');
    const fileId = store.upsertFile({
      path: 'src/many.js', lang: 'javascript', pack: 'javascript',
      hash: 'h', mtime: 1, size: 1, loc: 400, tok: 4000, parsed: 1,
    });
    for (let i = 0; i < 180; i++) {
      store.insertNode({
        fileId, kind: 'function', name: `workerTask${i}`,
        qname: `src/many.js::workerTask${i}`,
        startLine: i * 2 + 1, endLine: i * 2 + 2, startByte: i * 20, endByte: i * 20 + 19,
        signature: `workerTask${i}(file)`,
        doc: 'Touches a file handle.',
        body: 'file file file file read write',
      });
    }
    store.insertNode({
      fileId, kind: 'function', name: 'outlineFile',
      qname: 'src/many.js::outlineFile',
      startLine: 390, endLine: 395, startByte: 3900, endByte: 3950,
      signature: 'outlineFile(store)',
      doc: 'Renders a structural summary.',
      body: 'nodes depth lines',
      isExported: true,
    });

    const hits = search(store, 'file');
    assert.equal(hits[0].node.name, 'outlineFile', 'name-part match must not be evicted by body hits');
  } finally { store.close(); }
});

test('callees groups duplicate internal and external calls and honors minConfidence', opts, async () => {
  // Why it matters: callees() previously returned one row per call site (so
  // calling arr.push() 25 times emitted 25 duplicate lines and starved LIMIT),
  // and silently ignored minConfidence: 'EXACT' on both MCP and CLI paths.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/lib.js': 'export function local() { return 1; }\n',
    'src/other.js': 'export function guessed() { return 2; }\n',
    'src/a.js': [
      "import { local } from './lib.js';",
      'export function run(arr) {',
      '  local(); local(); local();',
      '  arr.push(1); arr.push(2); arr.push(3);',
      '  return guessed();',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const fn = fx.node('run');
    const all = callees(fx.store, fn.id);
    const localRows = all.internal.filter((r) => r.qname.includes('local'));
    assert.equal(localRows.length, 1, 'repeated internal calls collapse into one row');
    assert.equal(localRows[0].sites, 3, 'call-site count is preserved');
    assert.equal(localRows[0].confidence, 'EXACT');

    const pushRows = all.external.filter((r) => r.symbol === 'push');
    assert.equal(pushRows.length, 1, 'repeated external/builtin calls collapse into one row');
    assert.equal(pushRows[0].sites, 3, 'external call-site count is preserved');

    assert.ok(
      all.internal.some((r) => r.qname.includes('guessed') && r.confidence === 'INFERRED'),
      'unimported call is present as INFERRED without exact filter'
    );

    const exactOnly = callees(fx.store, fn.id, { minConfidence: 'EXACT' });
    assert.ok(
      !exactOnly.internal.some((r) => r.qname.includes('guessed')),
      'minConfidence: EXACT must filter out INFERRED callees'
    );
    assert.ok(exactOnly.internal.some((r) => r.qname.includes('local')));
  } finally { fx.cleanup(); }
});

test('dot-qualified search boosts Class#method and suggests qualified near-misses', opts, async () => {
  // Why it matters: JS/TS/Python/Java developers naturally query `Store.open`
  // instead of `Store#open`. Previously `scoreNode` only checked literal `.includes`,
  // which penalized `Store#open` by 0.6x instead of boosting by 3x, and
  // `suggestSymbols` checked trigrams of the full string against bare `n.name`,
  // returning nothing for qualified typos like `Store.opn`.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/store.js': [
      'export function openProject() { return 1; }',
      'export function openDatabase() { return 2; }',
      'export class Store {',
      '  static open(file) { return file; }',
      '  close() {}',
      '}',
      '',
    ].join('\n'),
  });
  try {
    const hits = search(fx.store, 'Store.open');
    assert.equal(hits[0].node.qname, 'src/store.js::Store#open', 'Store.open must rank Store#open first');

    const sugs = suggestSymbols(fx.store, 'Store.clos');
    assert.ok(sugs.some((s) => s.qname === 'src/store.js::Store#close'),
      `qualified typo should suggest Store#close; got ${JSON.stringify(sugs)}`);
  } finally { fx.cleanup(); }
});

test('a nonexistent compound identifier does not flood bogus partial matches', opts, async () => {
  // Why it matters: splitting a single nonexistent identifier like
  // `not_found_anywhere_12345` or `handleFakeNonexistentRequest` previously ran
  // an OR query across function bodies and returned dozens of unrelated symbols
  // matching a single common word ("found" or "handle"), which also blocked
  // find()'s literal text fallback and suggestion message.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/server.js': [
      'export function handleLine(line) { return line ? "found" : "not found"; }',
      'export function requestHandler(req) { return handleLine(req); }',
      '',
    ].join('\n'),
  });
  try {
    assert.equal(search(fx.store, 'not_found_anywhere_12345').length, 0);
    assert.equal(search(fx.store, 'handleFakeNonexistentRequest').length, 0);

    // The same must hold on a Node whose SQLite lacks FTS5 (22.13 among them),
    // where term weights come from a LIKE scan instead of the FTS vocabulary.
    // Forced here so the degraded path is exercised on every Node in CI, not
    // only on the one build that happens to lack FTS5.
    fx.store.ensureSearchIndex({ forceNoFts: true });
    assert.equal(fx.store.hasFts5, false);
    assert.equal(search(fx.store, 'not_found_anywhere_12345').length, 0);
    assert.equal(search(fx.store, 'handleFakeNonexistentRequest').length, 0);
    // A real compound name must still be found without FTS5.
    assert.equal(search(fx.store, 'requestHandler')[0]?.node.name, 'requestHandler');
  } finally { fx.cleanup(); }
});

test('file-path query ranks symbols in that file above unrelated same-named symbols', opts, async () => {
  // Why it matters: querying `src/core/rank.js` previously treated `.js` as the
  // leaf member name and let a symbol named `rank` in another file outrank the
  // actual symbols defined inside `src/core/rank.js`.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/core/extract.js': 'export function rank(x) { return x; }\n',
    'src/core/rank.js': 'export function computeRanks(store) { return store; }\n',
  });
  try {
    const hits = search(fx.store, 'src/core/rank.js');
    assert.equal(hits[0].node.path, 'src/core/rank.js',
      `expected symbol from src/core/rank.js first; got ${hits[0]?.node.qname}`);
  } finally { fx.cleanup(); }
});

test('function-scoped object keys and test callbacks do not outrank production symbols', opts, async () => {
  // Why it matters: inline object literals like `{ jsonrpc: "2.0" }` inside a
  // method and `{ resolve: (v) => v }` inside a test previously ranked above
  // the enclosing class and production functions.
  const fx = await buildFixture({
    'package.json': '{"name":"t"}',
    'src/mcp/protocol.js': [
      'export class StdioServer {',
      '  handleLine(id) {',
      "    if (!id) return { jsonrpc: '2.0', error: -1 };",
      "    return { jsonrpc: '2.0', id };",
      '  }',
      '}',
      '',
    ].join('\n'),
    'src/core/resolve.js': 'export function resolveGrammar(name) { return name; }\n',
    'test/embed.test.js': 'const mock = { resolve: (v) => v };\n',
  });
  try {
    const rpcHits = search(fx.store, 'stdio json rpc protocol');
    assert.notEqual(rpcHits[0].node.kind, 'field',
      `inline object key must not outrank class/method; got ${rpcHits[0]?.node.qname}`);

    const resHits = search(fx.store, 'resolve');
    assert.equal(resHits[0].node.path, 'src/core/resolve.js',
      `production function must outrank test object-literal callback; got ${resHits[0]?.node.qname}`);
  } finally { fx.cleanup(); }
});
