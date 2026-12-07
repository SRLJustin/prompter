// Pure helpers of the Code view, shared with the unit tests (test/code-logic.test.js): the line
// diff behind the change markers, the smallest edit that turns one text into another (a file
// reloaded from disk keeps its caret and undo history), paths, file-type badges and colours.
// No DOM access here.
'use strict';

var CodeLogic = (() => {
  // ---------------------------------------------------------------- line diff
  /**
   * The changed regions between two lists of lines, as [{ a, an, b, bn }]: `an` lines from index
   * `a` of the old text became `bn` lines from index `b` of the new one (0-based). Myers' O(ND)
   * algorithm on the part between the common start and end; past `maxD` differences the whole
   * middle is one region (a rewrite needs no finer answer).
   */
  function diffLines(A, B, maxD = 3000) {
    let pre = 0;
    const na = A.length, nb = B.length;
    while (pre < na && pre < nb && A[pre] === B[pre]) pre++;
    let suf = 0;
    while (suf < na - pre && suf < nb - pre && A[na - 1 - suf] === B[nb - 1 - suf]) suf++;
    const N = na - pre - suf, M = nb - pre - suf;
    if (!N && !M) return [];
    if (!N || !M) return [{ a: pre, an: N, b: pre, bn: M }];
    const max = Math.min(N + M, maxD), off = max + 1;
    const V = new Int32Array(2 * max + 3);
    const trace = [];
    let found = -1;
    for (let d = 0; d <= max && found < 0; d++) {
      trace.push(V.slice(off - d - 1, off + d + 2)); // the row before this step, indices k = -d-1 .. d+1
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && V[off + k - 1] < V[off + k + 1]) ? V[off + k + 1] : V[off + k - 1] + 1;
        let y = x - k;
        while (x < N && y < M && A[pre + x] === B[pre + y]) { x++; y++; }
        V[off + k] = x;
        if (x >= N && y >= M) { found = d; break; }
      }
    }
    if (found < 0) return [{ a: pre, an: N, b: pre, bn: M }];
    // Walk back through the saved rows, collecting the edits.
    const edits = []; // [x, y, kind] kind: 0 delete of A[x], 1 insert of B[y]
    let x = N, y = M;
    for (let d = found; d > 0; d--) {
      const row = trace[d], at = k => row[k + d + 1];
      const k = x - y;
      const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
      const pk = down ? k + 1 : k - 1;
      const px = at(pk), py = px - pk;
      while (x > px && y > py) { x--; y--; }
      if (down) edits.push([px, py, 1]); else edits.push([px, py, 0]);
      x = px; y = py;
    }
    edits.reverse();
    const out = [];
    for (const [ex, ey, kind] of edits) {
      const last = out[out.length - 1];
      if (last && last.a + last.an === pre + ex && last.b + last.bn === pre + ey) { if (kind) last.bn++; else last.an++; }
      else out.push({ a: pre + ex, an: kind ? 0 : 1, b: pre + ey, bn: kind ? 1 : 0 });
    }
    return out;
  }
  const hunkKind = h => (h.an === 0 ? 'added' : h.bn === 0 ? 'deleted' : 'modified');
  const splitLines = text => String(text == null ? '' : text).split(/\r\n|\r|\n/);

  /**
   * The one replacement that turns `oldText` into `newText`: { start, end, text } replaces
   * oldText[start, end) with text. null when they are equal.
   */
  function minimalEdit(oldText, newText) {
    if (oldText === newText) return null;
    const n = Math.min(oldText.length, newText.length);
    let s = 0;
    while (s < n && oldText.charCodeAt(s) === newText.charCodeAt(s)) s++;
    let e = 0;
    while (e < n - s && oldText.charCodeAt(oldText.length - 1 - e) === newText.charCodeAt(newText.length - 1 - e)) e++;
    return { start: s, end: oldText.length - e, text: newText.slice(s, newText.length - e) };
  }

  // ---------------------------------------------------------------- paths
  const slash = p => String(p || '').replace(/\\/g, '/');
  const baseName = p => { const s = slash(p).replace(/\/+$/, ''); return s.slice(s.lastIndexOf('/') + 1); };
  const dirName = p => { const s = slash(p).replace(/\/+$/, ''); const i = s.lastIndexOf('/'); return i <= 0 ? (i === 0 ? '/' : '') : s.slice(0, i); };
  /** Is `p` the folder `root` or inside it? */
  function isUnder(root, p) {
    const r = slash(root).replace(/\/+$/, ''), s = slash(p);
    return !!r && (s === r || s.startsWith(r + '/'));
  }
  /** `p` relative to `root` (forward slashes), or null when it is not inside. '' for root itself. */
  function relPath(root, p) {
    if (!isUnder(root, p)) return null;
    return slash(p).slice(slash(root).replace(/\/+$/, '').length + 1);
  }
  const joinPath = (dir, name) => (slash(dir).endsWith('/') ? dir + name : dir + (String(dir).includes('\\') && !String(dir).includes('/') ? '\\' : '/') + name);
  /** "src/a.js:12:3" or "src/a.js#L12-20" to { path, line, col, endLine }. Windows drive letters are kept. */
  function parseLocation(s) {
    s = String(s || '').trim();
    let m = /^(.*?)#L(\d+)(?:-L?(\d+))?$/.exec(s);
    if (m && m[1]) return { path: m[1], line: +m[2], col: null, endLine: m[3] ? +m[3] : null };
    m = /^(.*?):(\d+)-(\d+)$/.exec(s);
    if (m && m[1] && !/^[A-Za-z]$/.test(m[1])) return { path: m[1], line: +m[2], col: null, endLine: +m[3] };
    m = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(s);
    if (!m || !m[1] || (m[2] && /^[A-Za-z]$/.test(m[1]))) return { path: s, line: null, col: null, endLine: null };
    return { path: m[1], line: m[2] ? +m[2] : null, col: m[3] ? +m[3] : null, endLine: null };
  }
  /** "a.js:12-20", "a.js:12" or "a.js": what a reference to lines of a file is called. */
  const rangeLabel = (name, start, end) => (start ? `${name}:${start}${end && end !== start ? '-' + end : ''}` : name);

  // ---------------------------------------------------------------- file types
  // Badge text and a colour class per kind of file, for the project tree and the tabs.
  const BADGES = {
    js: ['JS', 'y'], mjs: ['JS', 'y'], cjs: ['JS', 'y'], jsx: ['JSX', 'y'], ts: ['TS', 'b'], mts: ['TS', 'b'], cts: ['TS', 'b'], tsx: ['TSX', 'b'],
    json: ['{}', 'y'], jsonc: ['{}', 'y'], json5: ['{}', 'y'], webmanifest: ['{}', 'y'], md: ['MD', 'b'], mdx: ['MD', 'b'], txt: ['TXT', 'n'],
    html: ['<>', 'o'], htm: ['<>', 'o'], vue: ['V', 'g'], svelte: ['S', 'o'], xml: ['<>', 'o'], svg: ['SVG', 'o'], css: ['#', 'b'], scss: ['#', 'p'], sass: ['#', 'p'], less: ['#', 'b'],
    py: ['PY', 'b'], pyi: ['PY', 'b'], rb: ['RB', 'r'], go: ['GO', 'c'], rs: ['RS', 'o'], java: ['J', 'o'], kt: ['KT', 'p'], kts: ['KT', 'p'], scala: ['SC', 'r'], groovy: ['GR', 'c'], gradle: ['GR', 'c'],
    c: ['C', 'b'], h: ['H', 'p'], cpp: ['C++', 'b'], cc: ['C++', 'b'], cxx: ['C++', 'b'], hpp: ['H', 'p'], hh: ['H', 'p'], m: ['M', 'b'], mm: ['MM', 'b'], cs: ['C#', 'g'], swift: ['SW', 'o'], dart: ['D', 'c'],
    php: ['PHP', 'p'], lua: ['LUA', 'b'], pl: ['PL', 'b'], r: ['R', 'b'], sql: ['SQL', 'y'], zig: ['ZIG', 'o'], ex: ['EX', 'p'], exs: ['EX', 'p'], erl: ['ERL', 'r'], hs: ['HS', 'p'], clj: ['CLJ', 'g'],
    sh: ['$', 'g'], bash: ['$', 'g'], zsh: ['$', 'g'], fish: ['$', 'g'], ps1: ['PS', 'b'], bat: ['BAT', 'n'], cmd: ['BAT', 'n'],
    yml: ['YML', 'r'], yaml: ['YML', 'r'], toml: ['TML', 'n'], ini: ['INI', 'n'], conf: ['CFG', 'n'], cfg: ['CFG', 'n'], env: ['ENV', 'y'], properties: ['CFG', 'n'], plist: ['<>', 'n'],
    png: ['IMG', 'g'], jpg: ['IMG', 'g'], jpeg: ['IMG', 'g'], gif: ['IMG', 'g'], webp: ['IMG', 'g'], ico: ['IMG', 'g'], bmp: ['IMG', 'g'], avif: ['IMG', 'g'], icns: ['IMG', 'g'],
    pdf: ['PDF', 'r'], zip: ['ZIP', 'n'], gz: ['ZIP', 'n'], tar: ['ZIP', 'n'], lock: ['LCK', 'n'], log: ['LOG', 'n'], csv: ['CSV', 'g'], tsv: ['CSV', 'g'], proto: ['PB', 'c'], graphql: ['GQL', 'p'], tf: ['TF', 'p'],
    wasm: ['WA', 'p'], pem: ['KEY', 'n'], key: ['KEY', 'n'], crt: ['KEY', 'n'], patch: ['DIF', 'n'], diff: ['DIF', 'n'],
  };
  const NAMES = {
    dockerfile: ['DKR', 'b'], makefile: ['MK', 'n'], license: ['LIC', 'n'], '.gitignore': ['GIT', 'o'], '.gitattributes': ['GIT', 'o'], '.gitmodules': ['GIT', 'o'], '.editorconfig': ['CFG', 'n'],
    'package.json': ['NPM', 'r'], 'package-lock.json': ['NPM', 'r'], '.npmrc': ['NPM', 'r'], 'cargo.toml': ['RS', 'o'], 'go.mod': ['GO', 'c'], 'go.sum': ['GO', 'c'], '.env': ['ENV', 'y'],
    'claude.md': ['AI', 'o'], 'agents.md': ['AI', 'o'], 'gemini.md': ['AI', 'o'], 'readme.md': ['i', 'b'],
  };
  /** { text, tone } for a file name; tone is one of y b o g r p c n (a colour class). */
  function badge(name) {
    const n = String(name || '').toLowerCase();
    const hit = NAMES[n] || (n.startsWith('dockerfile') ? NAMES.dockerfile : n.startsWith('.env') ? NAMES['.env'] : null);
    if (hit) return { text: hit[0], tone: hit[1] };
    const ext = n.includes('.') ? n.slice(n.lastIndexOf('.') + 1) : '';
    const b = BADGES[ext];
    return b ? { text: b[0], tone: b[1] } : { text: '', tone: 'n' };
  }
  const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i;
  const isImage = name => IMAGE_RE.test(String(name || ''));

  // ---------------------------------------------------------------- colours
  /** "rgb(1, 2, 3)" / "rgba(1, 2, 3, .5)" / "#abc" to "#rrggbb" or "#rrggbbaa" (what the editor's themes take). */
  function toHex(c) {
    c = String(c || '').trim();
    if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(c)) return c.toLowerCase();
    if (/^#[0-9a-f]{3}$/i.test(c)) return '#' + [...c.slice(1)].map(x => x + x).join('').toLowerCase();
    const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(c);
    if (!m) return null;
    const h = n => Math.max(0, Math.min(255, Math.round(Number(n)))).toString(16).padStart(2, '0');
    let a = m[4] == null ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : Number(m[4]);
    if (!Number.isFinite(a)) a = 1;
    return '#' + h(m[1]) + h(m[2]) + h(m[3]) + (a >= 1 ? '' : h(a * 255));
  }
  /** `fg` laid over `bg` with its own alpha, as an opaque "#rrggbb". */
  function flatten(fg, bg) {
    const f = toHex(fg), b = toHex(bg);
    if (!f) return b; if (!b || f.length === 7) return f.slice(0, 7);
    const a = parseInt(f.slice(7, 9), 16) / 255, ch = (s, i) => parseInt(s.slice(1 + 2 * i, 3 + 2 * i), 16);
    return '#' + [0, 1, 2].map(i => Math.round(ch(f, i) * a + ch(b, i) * (1 - a)).toString(16).padStart(2, '0')).join('');
  }

  // ---------------------------------------------------------------- recent lists
  /** `list` with `item` first, without duplicates, at most `max` long. */
  const touch = (list, item, max = 50) => [item, ...(list || []).filter(x => x !== item)].slice(0, max);

  return { diffLines, hunkKind, splitLines, minimalEdit, slash, baseName, dirName, isUnder, relPath, joinPath, parseLocation, rangeLabel, badge, isImage, toHex, flatten, touch };
})();
if (typeof module !== 'undefined') module.exports = CodeLogic;
