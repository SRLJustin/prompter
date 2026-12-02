'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { search, score } = require('../src/server/fileSearch');

function tree() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-at-'));
  for (const f of ['src/app.js', 'src/routes.js', 'test/routes.test.js', 'docs/My Notes.md', 'node_modules/x/index.js', '.hidden/secret.txt']) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), '');
  }
  return d;
}

test('score: exact and name matches rank before path and scattered matches', () => {
  assert.ok(score('src/routes.js', 'routes') < score('test/routes.test.js', 'routes'));
  assert.ok(score('src/app.js', 'app') < score('src/app/x.js', 'app'));
  assert.strictEqual(score('src/app.js', 'zzz'), null);
  assert.ok(score('src/web/contextmenu/menu.js', 'swcm') != null, 'scattered letters still match');
});

test('search: files and folders in the session folder, skipping dependencies and hidden folders', async () => {
  const d = tree();
  const r = await search(d, 'routes');
  assert.deepStrictEqual(r.map(x => x.path), ['src/routes.js', 'test/routes.test.js']);
  assert.ok((await search(d, 'src')).some(x => x.path === 'src' && x.dir));
  assert.deepStrictEqual(await search(d, 'index'), [], 'node_modules is not searched');
  // An empty @ lists the folder as it is on disk (folders first, hidden ones left out).
  assert.deepStrictEqual((await search(d, '')).map(x => x.path + (x.dir ? '/' : '')), ['docs/', 'node_modules/', 'src/', 'test/']);
  assert.deepStrictEqual((await search(d, 'src/')).map(x => x.path), ['src/app.js', 'src/routes.js']);
  assert.ok((await search(d, 'notes')).some(x => x.path === 'docs/My Notes.md'));
});

test('search: absolute and ../ paths browse the filesystem', async () => {
  const d = tree();
  const abs = await search(d, d + '/s');
  assert.deepStrictEqual(abs.map(x => x.path), [d + '/src']);
  const up = await search(path.join(d, 'src'), '../te');
  assert.strictEqual(up[0].path, '../test', "the folder's own entries come first");
});

test('search: ../ searches the folder above, not just its top level', async () => {
  const d = tree();
  const from = path.join(d, 'src');
  assert.deepStrictEqual((await search(from, '../routes')).map(x => x.path), ['../src/routes.js', '../test/routes.test.js']);
  assert.ok((await search(from, '../notes')).some(x => x.path === '../docs/My Notes.md'));
  assert.strictEqual((await search(from, '../test/rout'))[0].path, '../test/routes.test.js');
  assert.deepStrictEqual((await search(from, '../')).map(x => x.path), ['../docs', '../node_modules', '../src', '../test']);
  assert.deepStrictEqual(await search(from, '../index'), [], 'node_modules is not searched');
});

test('search: nested repositories are found and hidden folders rank last', async () => {
  const { execFileSync } = require('child_process');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-at2-'));
  const w = f => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), ''); };
  execFileSync('git', ['init', '-q', d]);
  w('.claude/skills/plugins/SKILL.md'); w('README.md');
  execFileSync('git', ['-C', d, 'add', '-A']);
  execFileSync('git', ['init', '-q', path.join(d, 'plugins')]); // its own repository: git lists nothing inside
  w('plugins/build.gradle');
  const r = (await search(d, 'plugins')).map(x => x.path);
  assert.strictEqual(r[0], 'plugins', 'the top-level nested repository comes first');
  assert.ok(r.indexOf('.claude/skills/plugins') > r.indexOf('plugins'), 'hidden folders rank after visible ones');
  assert.ok((await search(d, 'build')).some(x => x.path === 'plugins/build.gradle'), 'files one level into a nested repository are found');
});

test('search: everything inside nested repositories is found, by name or by path', async () => {
  const { execFileSync } = require('child_process');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-at3-'));
  const w = f => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), ''); };
  execFileSync('git', ['init', '-q', d]);
  w('README.md'); w('.gitignore'); fs.writeFileSync(path.join(d, '.gitignore'), '/plugins/\n');
  execFileSync('git', ['init', '-q', path.join(d, 'plugins')]); // a separate clone the workspace ignores
  w('plugins/osrs/accountmanager/src/AccountManagerPlugin.java'); w('plugins/osrs/accountmanager/build.gradle'); w('plugins/osrs/actionbar/build.gradle');
  w('plugins/osrs/src/test/pluginmanager/T.java'); w('plugins/osrs/src/main/resources/pluginmanager/x.png'); w('plugins/rsps/_api/src/main/java/roe/pluginmanager/P.java');
  w('plugins/osrs/_api/src/roe/apimanager/Panel.java');
  assert.strictEqual((await search(d, 'accountmanager'))[0].path, 'plugins/osrs/accountmanager');
  assert.strictEqual((await search(d, 'plugins/osrs/acc'))[0].path, 'plugins/osrs/accountmanager');
  assert.ok((await search(d, 'plugins/osrs/api')).slice(0, 2).some(x => x.path === 'plugins/osrs/_api/src/roe/apimanager'), 'a folder narrows the search to anything below it');
  // From a sibling folder, and by absolute path: the search runs inside the repository on the path.
  const sib = path.join(d, '..', path.basename(d) + '-sib'); fs.mkdirSync(sib, { recursive: true });
  const up = '../' + path.basename(d) + '/';
  assert.strictEqual((await search(sib, up + 'accountmanager'))[0].path, up + 'plugins/osrs/accountmanager');
  assert.strictEqual((await search(sib, up + 'plugins/acc'))[0].path, up + 'plugins/osrs/accountmanager');
  assert.strictEqual((await search(sib, d + '/accountmanager'))[0].path, d + '/plugins/osrs/accountmanager');
  // Main code before test and resources folders, also when those are shallower.
  const pm = (await search(d, 'pluginmanager')).map(x => x.path).slice(0, 3);
  assert.deepStrictEqual(pm, ['plugins/rsps/_api/src/main/java/roe/pluginmanager', 'plugins/osrs/src/test/pluginmanager', 'plugins/osrs/src/main/resources/pluginmanager']);
  assert.deepStrictEqual((await search(d, 'pluginmanager')).slice(0, 3).map(x => x.kind), [undefined, 'test', 'resources'], 'test and resources rows say what they are');
  assert.strictEqual((await search(d, 'test/pluginmanager'))[0].path, 'plugins/osrs/src/test/pluginmanager', 'asking for tests finds them first');
  assert.ok((await search(d, 'AccountManagerPlugin')).some(x => x.path === 'plugins/osrs/accountmanager/src/AccountManagerPlugin.java'));
});
