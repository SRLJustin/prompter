'use strict';
const test = require('node:test');
const assert = require('node:assert');
const L = require('../src/web/code/logic');

// Apply hunks to A: the result must be B.
function apply(A, B, hunks) {
  const out = []; let i = 0;
  for (const h of hunks) { while (i < h.a) out.push(A[i++]); i += h.an; for (let j = 0; j < h.bn; j++) out.push(B[h.b + j]); }
  while (i < A.length) out.push(A[i++]);
  return out;
}

test('diffLines finds the changed regions', () => {
  assert.deepStrictEqual(L.diffLines(['a', 'b', 'c'], ['a', 'b', 'c']), []);
  assert.deepStrictEqual(L.diffLines(['a', 'b', 'c'], ['a', 'x', 'c']), [{ a: 1, an: 1, b: 1, bn: 1 }]);
  assert.deepStrictEqual(L.diffLines(['a', 'c'], ['a', 'b', 'c']), [{ a: 1, an: 0, b: 1, bn: 1 }]);
  assert.deepStrictEqual(L.diffLines(['a', 'b', 'c'], ['a', 'c']), [{ a: 1, an: 1, b: 1, bn: 0 }]);
  assert.deepStrictEqual(L.diffLines([], ['a']), [{ a: 0, an: 0, b: 0, bn: 1 }]);
  const h = L.diffLines(['1', '2', '3', '4', '5', '6'], ['1', 'two', '3', '4', '5', '6', '7']);
  assert.deepStrictEqual(h, [{ a: 1, an: 1, b: 1, bn: 1 }, { a: 6, an: 0, b: 6, bn: 1 }]);
  assert.deepStrictEqual(h.map(L.hunkKind), ['modified', 'added']);
});

test('diffLines hunks always rebuild the new text', () => {
  let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let t = 0; t < 400; t++) {
    const A = Array.from({ length: rnd(40) }, () => 'l' + rnd(8));
    const B = A.slice();
    for (let e = rnd(8); e > 0; e--) { const at = rnd(B.length + 1); if (rnd(2)) B.splice(at, rnd(3)); else B.splice(at, 0, 'n' + rnd(8), ...(rnd(2) ? ['m' + rnd(8)] : [])); }
    const hunks = L.diffLines(A, B);
    assert.deepStrictEqual(apply(A, B, hunks), B, JSON.stringify({ A, B, hunks }));
    for (let i = 1; i < hunks.length; i++) assert.ok(hunks[i].a >= hunks[i - 1].a + hunks[i - 1].an && hunks[i].b >= hunks[i - 1].b + hunks[i - 1].bn);
  }
  // Past the limit the middle is one region.
  const big = L.diffLines(Array.from({ length: 50 }, (_, i) => 'a' + i), Array.from({ length: 50 }, (_, i) => 'b' + i), 10);
  assert.deepStrictEqual(big, [{ a: 0, an: 50, b: 0, bn: 50 }]);
});

test('minimalEdit is the one replacement between two texts', () => {
  assert.strictEqual(L.minimalEdit('abc', 'abc'), null);
  for (const [a, b] of [['hello world', 'hello brave world'], ['abc', ''], ['', 'abc'], ['aaa', 'aa'], ['aa', 'aaa'], ['one\ntwo\nthree', 'one\n2\nthree']]) {
    const e = L.minimalEdit(a, b);
    assert.strictEqual(a.slice(0, e.start) + e.text + a.slice(e.end), b, `${a} -> ${b}`);
    assert.ok(e.end >= e.start);
  }
});

test('paths', () => {
  assert.strictEqual(L.relPath('/a/b', '/a/b/c/d.js'), 'c/d.js');
  assert.strictEqual(L.relPath('/a/b/', '/a/b/c'), 'c');
  assert.strictEqual(L.relPath('/a/b', '/a/b'), '');
  assert.strictEqual(L.relPath('/a/b', '/a/bc/d'), null);
  assert.strictEqual(L.baseName('/a/b/c.js'), 'c.js');
  assert.strictEqual(L.dirName('/a/b/c.js'), '/a/b');
  assert.strictEqual(L.dirName('/a'), '/');
  assert.strictEqual(L.joinPath('/a/b', 'c'), '/a/b/c');
  assert.deepStrictEqual(L.parseLocation('src/a.js:12:3'), { path: 'src/a.js', line: 12, col: 3, endLine: null });
  assert.deepStrictEqual(L.parseLocation('src/a.js:12-20'), { path: 'src/a.js', line: 12, col: null, endLine: 20 });
  assert.deepStrictEqual(L.parseLocation('src/a.js#L5-L9'), { path: 'src/a.js', line: 5, col: null, endLine: 9 });
  assert.deepStrictEqual(L.parseLocation('C:\\x\\a.js'), { path: 'C:\\x\\a.js', line: null, col: null, endLine: null });
  assert.strictEqual(L.rangeLabel('a.js', 3, 9), 'a.js:3-9');
  assert.strictEqual(L.rangeLabel('a.js', 3, 3), 'a.js:3');
  assert.strictEqual(L.rangeLabel('a.js'), 'a.js');
});

test('badges and colours', () => {
  assert.deepStrictEqual(L.badge('app.ts'), { text: 'TS', tone: 'b' });
  assert.deepStrictEqual(L.badge('Dockerfile.dev'), { text: 'DKR', tone: 'b' });
  assert.deepStrictEqual(L.badge('noext'), { text: '', tone: 'n' });
  assert.ok(L.isImage('a.PNG') && !L.isImage('a.svg'));
  assert.strictEqual(L.toHex('rgb(255, 0, 16)'), '#ff0010');
  assert.strictEqual(L.toHex('rgba(0, 0, 0, 0.5)'), '#00000080');
  assert.strictEqual(L.toHex('#AbC'), '#aabbcc');
  assert.strictEqual(L.toHex('nonsense'), null);
  assert.strictEqual(L.flatten('rgba(255, 255, 255, 0.5)', '#000000'), '#808080');
  assert.deepStrictEqual(L.touch(['a', 'b', 'c'], 'b', 2), ['b', 'a']);
});
