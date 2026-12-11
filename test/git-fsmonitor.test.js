'use strict';
// The Git view's status through git's fsmonitor (service.js: statusFsm) must say what plain
// `git status` says, after every kind of change the watcher has to report.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createGitService } = require('../src/server/git/service');
const { parseStatusV2 } = require('../src/server/git/parse');

test('status through the fsmonitor matches plain git status', { skip: process.platform === 'win32', timeout: 60000 }, async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pfsm-repo-'))), data = fs.mkdtempSync(path.join(os.tmpdir(), 'pfsm-data-'));
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
  const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'commit.gpgsign', 'false');
  for (let i = 0; i < 10; i++) w(`d${i}/f.txt`, 'x' + i);
  w('.gitignore', 'build/\n'); w('build/kept.txt', 'k');
  g('add', '-A'); g('add', '-f', 'build/kept.txt'); g('commit', '-qm', 'init');
  const svc = createGitService({ dataDir: data });
  await svc.addRepo(repo).catch(() => {});
  const sub = await svc.subscribe(repo, () => {});
  await sub.started;
  const files = s => JSON.stringify(s.files.map(f => [f.path, f.kind, !!f.untracked]).sort());
  const check = async label => {
    await new Promise(r => setTimeout(r, 300));
    const plain = parseStatusV2(g('status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'));
    assert.strictEqual(files(await svc.status(repo)), files(plain), label);
  };
  try {
    await check('clean'); await check('clean again');
    w('d3/f.txt', 'changed'); await check('edit');
    w('d5/new.txt', 'n'); await check('new file');
    w('nd/deep/a.txt', 'a'); await check('new nested folder');
    w('nd/deep/b.txt', 'b'); await check('file in a new folder');
    fs.unlinkSync(path.join(repo, 'd7/f.txt')); await check('delete');
    fs.renameSync(path.join(repo, 'd8'), path.join(repo, 'd8x')); await check('rename a folder');
    w('build/kept.txt', 'changed'); await check('tracked file in an ignored folder');
    w('build/junk.txt', 'j'); await check('ignored file');
    g('add', 'd3/f.txt'); await check('stage');
    fs.appendFileSync(path.join(repo, '.gitignore'), 'nd/\n'); await check('.gitignore');
    w('d9/f.txt', 'again'); await check('edit after that');
    g('commit', '-qam', 'c2'); await check('commit');
    const priv = fs.readdirSync(path.join(data, 'git-index')).filter(f => f.endsWith('.index'));
    assert.strictEqual(priv.length, 1, 'a private index was made');
    assert.ok(/FSMN/.test(fs.readFileSync(path.join(data, 'git-index', priv[0]), 'latin1')), 'the private index has the fsmonitor extension');
    assert.ok(!/FSMN|UNTR/.test(fs.readFileSync(path.join(repo, '.git', 'index'), 'latin1')), 'the real index has no fsmonitor or untracked-cache extension');
  } finally {
    sub.close();
    fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(data, { recursive: true, force: true });
  }
});
