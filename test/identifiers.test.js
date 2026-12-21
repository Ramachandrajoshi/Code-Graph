import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitIdentifier, identifierParts, trigrams, searchTerms, stem } from '../src/core/identifiers.js';

test('splits camelCase', () => {
  assert.deepEqual(splitIdentifier('handleLogin'), ['handle', 'login']);
  assert.deepEqual(splitIdentifier('getUserById'), ['get', 'user', 'by', 'id']);
});

test('splits PascalCase', () => {
  assert.deepEqual(splitIdentifier('LoginService'), ['login', 'service']);
});

test('splits snake_case and SCREAMING_SNAKE', () => {
  assert.deepEqual(splitIdentifier('login_user'), ['login', 'user']);
  assert.deepEqual(splitIdentifier('LOGIN_TIMEOUT'), ['login', 'timeout']);
});

test('splits kebab-case and dotted names', () => {
  assert.deepEqual(splitIdentifier('login-user'), ['login', 'user']);
  assert.deepEqual(splitIdentifier('os.path.join'), ['os', 'path', 'join']);
});

test('breaks acronym runs at the right place', () => {
  // The boundary belongs before the last capital, so the acronym stays intact.
  assert.deepEqual(splitIdentifier('HTTPLoginClient'), ['http', 'login', 'client']);
  assert.deepEqual(splitIdentifier('parseXMLDocument'), ['parse', 'xml', 'document']);
  assert.deepEqual(splitIdentifier('URL'), ['url']);
});

test('separates digit boundaries', () => {
  assert.deepEqual(splitIdentifier('parseURL2Path'), ['parse', 'url', '2', 'path']);
  assert.deepEqual(splitIdentifier('sha256Hash'), ['sha', '256', 'hash']);
});

test('handles leading underscores and dunder names', () => {
  assert.deepEqual(splitIdentifier('_private'), ['private']);
  assert.deepEqual(splitIdentifier('__init__'), ['init']);
});

test('identifierParts is empty for single-word names', () => {
  // Nothing to gain from duplicating a name that does not decompose.
  assert.equal(identifierParts('login'), '');
  assert.equal(identifierParts('handleLogin'), 'handle login');
});

test('handles empty and degenerate input', () => {
  assert.deepEqual(splitIdentifier(''), []);
  assert.deepEqual(splitIdentifier('___'), []);
  assert.equal(identifierParts(''), '');
});

test('trigrams cover every 3-character window', () => {
  assert.deepEqual(trigrams('login').sort(), ['gin', 'log', 'ogi'].sort());
});

test('trigrams handle short names without crashing', () => {
  assert.deepEqual(trigrams('ab'), ['ab']);
  assert.deepEqual(trigrams(''), []);
});

test('trigrams are deduplicated', () => {
  const t = trigrams('aaaa');
  assert.deepEqual(t, ['aaa'], 'repeated windows collapse to one row');
});

test('searchTerms skips Unicode punctuation and box-drawing chars while keeping Unicode letters', () => {
  // Why it matters: the old [A-Za-z_À-\uFFFF] range matched every codepoint
  // above U+00C0, indexing decorative box-drawing runs, em-dashes and ellipses
  // from comments/UI strings as body words.
  const terms = searchTerms('——— ███ ……… ─── café über 变量名 retryTask').split(' ');
  for (const good of ['café', 'über', '变量名', 'retrytask', 'retry', 'task']) {
    assert.ok(terms.includes(good), `expected '${good}' to be indexed; got ${terms.join(' ')}`);
  }
  for (const junk of ['———', '███', '………', '───']) {
    assert.ok(!terms.includes(junk), `Unicode symbol run '${junk}' must not be indexed`);
  }
});

test('stem collapses doubled-consonant inflections without mangling short or natural-double roots', () => {
  // Why it matters: English inflections like "running" or "mapped" double the
  // final consonant. Without undoubling, stem('running') was 'runn' and missed
  // runTask/runQuery; conversely, collapsing natural doubles (ll/ss/ff/zz) or
  // arbitrary 3-char stems would corrupt words like pass/call/poll/runs.
  assert.equal(stem('running'), 'run');
  assert.equal(stem('runner'), 'run');
  assert.equal(stem('runners'), 'run');
  assert.equal(stem('mapped'), 'map');
  assert.equal(stem('mapping'), 'map');
  assert.equal(stem('mappings'), 'map');
  assert.equal(stem('stopped'), 'stop');
  assert.equal(stem('dropped'), 'drop');
  assert.equal(stem('logging'), 'log');
  assert.equal(stem('trimmed'), 'trim');
  assert.equal(stem('wrapped'), 'wrap');
  assert.equal(stem('getting'), 'get');
  assert.equal(stem('setting'), 'set');

  // Existing invariants must never regress.
  assert.equal(stem('sending'), 'send');
  assert.equal(stem('chunks'), 'chunk');
  assert.equal(stem('bus'), 'bus');
  assert.equal(stem('parsing'), 'pars');

  // Natural double-letter roots stay intact.
  assert.equal(stem('passing'), 'pass');
  assert.equal(stem('calling'), 'call');
  assert.equal(stem('polling'), 'poll');
  assert.equal(stem('diffing'), 'diff');
  assert.equal(stem('fuzzing'), 'fuzz');

  // Non-doubled words are never shortened to 3 characters.
  assert.equal(stem('runs'), 'runs');
  assert.equal(stem('maps'), 'maps');
  assert.equal(stem('logs'), 'logs');
  assert.equal(stem('added'), 'added');
});
