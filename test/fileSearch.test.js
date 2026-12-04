'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const fileSearch = require('../src/server/fileSearch'), { score } = fileSearch;
// The first answer in a folder may come from the quick index (tracked files only), with the
// full one built behind it: the window asks again, the tests wait for it.
async function search(cwd, q) { await fileSearch.search(cwd, q); await fileSearch.settled(); return fileSearch.search(cwd, q); }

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
  // An empty @ lists the folder (folders first; hidden and dependency folders left out until typed).
  assert.deepStrictEqual((await search(d, '')).map(x => x.path + (x.dir ? '/' : '')), ['docs/', 'src/', 'test/']);
  assert.deepStrictEqual((await search(d, 'node_modules/')).map(x => x.path), ['node_modules/x'], 'still reachable by name');
  assert.deepStrictEqual((await search(d, d + '/no')).map(x => x.path), [d + '/node_modules']);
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
  assert.deepStrictEqual((await search(from, '../')).map(x => x.path), ['../docs', '../src', '../test']);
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

test('search: a deleted file is not shown, a longer query narrows the last one', async () => {
  const d = tree();
  assert.deepStrictEqual((await search(d, 'r')).map(x => x.path).filter(x => /routes/.test(x)), ['src/routes.js', 'test/routes.test.js']);
  fs.rmSync(path.join(d, 'src/routes.js')); // the index still has it
  assert.deepStrictEqual((await search(d, 'ro')).map(x => x.path), ['test/routes.test.js']);
  assert.deepStrictEqual((await search(d, 'routes')).map(x => x.path), ['test/routes.test.js']);
  assert.deepStrictEqual((await search(d, 'rx')).map(x => x.path), []);
  assert.ok((await search(d, 'ap')).some(x => x.path === 'src/app.js'), 'a query that is no extension of the last one starts over');
});

test('search: a folder of repositories lists each by its own git, without what they ignore', async () => {
  const { execFileSync } = require('child_process');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-at4-'));
  const w = (f, text = '') => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), text); };
  w('notes.txt'); w('loose/Main.java'); w('loose/Main.class');
  execFileSync('git', ['init', '-q', path.join(d, 'one')]);
  w('one/.gitignore', 'gen/\n*.log\n'); w('one/src/widget.js'); w('one/gen/widget.out.js'); w('one/widget.log');
  execFileSync('git', ['init', '-q', path.join(d, 'group/deep/two')]); // further down than a quick look goes
  w('group/deep/two/lib/widget.rs');
  execFileSync('git', ['init', '-q', path.join(d, 'one/inner')]); // a repository in a repository
  w('one/inner/widget.md');
  const r = (await search(d, 'widget')).map(x => x.path).sort();
  assert.deepStrictEqual(r, ['group/deep/two/lib/widget.rs', 'one/inner/widget.md', 'one/src/widget.js']);
  assert.deepStrictEqual((await search(d, 'main')).map(x => x.path), ['loose/Main.java'], 'compiled leftovers are left out of a walk');
  assert.ok((await search(d, 'two')).some(x => x.path === 'group/deep/two' && x.dir));
});

test('search: the first answer comes from what git tracks, the full list follows', async () => {
  const { execFileSync } = require('child_process');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-at5-'));
  const w = f => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), ''); };
  execFileSync('git', ['init', '-q', d]);
  w('src/gadget.js'); w('node_modules/gadget/index.js'); w('lib/__pycache__/gadget.pyc');
  execFileSync('git', ['-C', d, 'add', '-A']);
  w('src/gadget-new.js'); // not added yet
  assert.deepStrictEqual((await fileSearch.search(d, 'gadget')).map(x => x.path), ['src/gadget.js'], 'checked-in dependencies are left out');
  assert.strictEqual(fileSearch.busy(), true, 'the answer says more is coming');
  await fileSearch.settled();
  assert.deepStrictEqual((await fileSearch.search(d, 'gadget')).map(x => x.path), ['src/gadget.js', 'src/gadget-new.js']);
  assert.strictEqual(fileSearch.busy(), false);
});
