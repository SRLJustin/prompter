'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const semver = require('../electron/updater/semver');
const { pickRelease, effectiveChannel } = require('../electron/updater/releases');
const assets = require('../electron/updater/assets');
const { parseSha256Sums, expectedSha256, sameDigest } = require('../electron/updater/checksums');
const uhttp = require('../electron/updater/http');
const github = require('../electron/updater/github');
const { signatureAcceptable, sha256File } = require('../electron/updater/verify');
const { validToken, createTokenStore, ghToken } = require('../electron/updater/auth');
const install = require('../electron/updater/install');
const { resolveRepo } = require('../electron/updater/config');

test('semver: precedence per semver.org, leading v accepted', () => {
  const order = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0', '2.0.0'];
  for (let i = 0; i < order.length - 1; i++) {
    assert.strictEqual(semver.compare(order[i], order[i + 1]), -1, `${order[i]} < ${order[i + 1]}`);
    assert.strictEqual(semver.compare(order[i + 1], order[i]), 1);
  }
  assert.strictEqual(semver.compare('v0.1.0', '0.1.0'), 0);
  assert.strictEqual(semver.compare('1.0.0+build.5', '1.0.0'), 0);
  assert.strictEqual(semver.compare('0.10.0', '0.9.9'), 1);
  for (const bad of ['', '1.0', '01.0.0', '1.0.0-', 'latest', 'v1.0.0.0']) assert.strictEqual(semver.parse(bad), null, bad);
  assert.throws(() => semver.compare('x', '1.0.0'));
});

const rel = (tag, o = {}) => ({ tag_name: tag, draft: false, prerelease: false, html_url: `https://github.com/roe69/prompter/releases/tag/${tag}`, assets: [], ...o });

test('releases: auto channel follows pre-releases until a stable one exists', () => {
  const onlyPre = [rel('0.1.0', { prerelease: true }), rel('0.2.0', { prerelease: true })];
  assert.strictEqual(effectiveChannel('auto', onlyPre), 'prerelease');
  const p = pickRelease(onlyPre, { channel: 'auto', current: '0.1.0' });
  assert.strictEqual(p.latest.version, '0.2.0');
  assert.strictEqual(p.newer, true);
  // Stable channel with no stable release: nothing to offer.
  assert.deepStrictEqual(pickRelease(onlyPre, { channel: 'stable', current: '0.1.0' }).latest, null);

  const mixed = [rel('0.3.0', { prerelease: true }), rel('0.2.1'), rel('0.2.0')];
  assert.strictEqual(effectiveChannel('auto', mixed), 'stable');
  assert.strictEqual(pickRelease(mixed, { channel: 'auto', current: '0.1.0' }).latest.version, '0.2.1');
  assert.strictEqual(pickRelease(mixed, { channel: 'prerelease', current: '0.1.0' }).latest.version, '0.3.0');
});

test('releases: drafts, bad tags and semver pre-release tags on the stable channel are skipped; not newer is not offered', () => {
  const list = [rel('9.9.9', { draft: true }), rel('nightly'), rel('1.0.0-rc.1'), rel('0.5.0')];
  const p = pickRelease(list, { channel: 'stable', current: '0.5.0' });
  assert.strictEqual(p.latest.version, '0.5.0');
  assert.strictEqual(p.newer, false);
  assert.strictEqual(pickRelease(list, { channel: 'prerelease', current: '0.5.0' }).latest.version, '1.0.0-rc.1');
  assert.strictEqual(pickRelease(list, { channel: 'prerelease', current: '2.0.0' }).newer, false);
  assert.strictEqual(pickRelease([rel('0.2.0')], { channel: 'stable', current: 'garbage' }).newer, false);
  // highest version wins, not list order
  assert.strictEqual(pickRelease([rel('0.2.0'), rel('0.10.0'), rel('0.9.0')], { channel: 'stable', current: '0.1.0' }).latest.version, '0.10.0');
});

test('assets: names match the release workflow exactly', () => {
  assert.strictEqual(assets.installerAssetName('win32', 'x64'), 'PrompterInstaller.exe');
  assert.strictEqual(assets.installerAssetName('win32', 'arm64'), 'PrompterInstaller-arm64.exe');
  assert.strictEqual(assets.installerAssetName('darwin', 'x64'), 'PrompterInstaller.dmg');
  assert.strictEqual(assets.installerAssetName('darwin', 'arm64'), 'PrompterInstaller-arm64.dmg');
  assert.strictEqual(assets.installerAssetName('linux', 'x64', 'appimage'), 'PrompterInstaller.AppImage');
  assert.strictEqual(assets.installerAssetName('linux', 'arm64', 'deb'), 'PrompterInstaller-arm64.deb');
  assert.strictEqual(assets.installerAssetName('linux', 'x64', 'rpm'), 'PrompterInstaller.rpm');
  assert.strictEqual(assets.installerAssetName('linux', 'x64', undefined), null);
  assert.strictEqual(assets.installerAssetName('linux', 'ia32', 'deb'), null);
  assert.strictEqual(assets.squirrelAssetName('arm64', 'RELEASES'), 'squirrel-arm64-RELEASES');

  // The workflow's own list must agree with these names.
  const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'build-all.yml'), 'utf8');
  for (const [p, a, k] of [['win32', 'x64'], ['win32', 'arm64'], ['darwin', 'x64'], ['darwin', 'arm64'], ['linux', 'x64', 'appimage'], ['linux', 'arm64', 'appimage'], ['linux', 'x64', 'deb'], ['linux', 'arm64', 'deb'], ['linux', 'x64', 'rpm'], ['linux', 'arm64', 'rpm']]) {
    assert.ok(wf.includes(assets.installerAssetName(p, a, k)), `workflow publishes ${assets.installerAssetName(p, a, k)}`);
  }
  assert.ok(wf.includes(assets.CHECKSUM_ASSET));
  assert.ok(/squirrel-\$\{\{ matrix\.arch \}\}-/.test(wf), 'workflow stages squirrel-<arch>- assets');
});

test('assets: selection picks the platform asset and reports what is missing', () => {
  const r = { assets: [{ id: 1, name: 'PrompterInstaller.exe' }, { id: 2, name: 'sha256sums.txt' }, { id: 3, name: 'squirrel-x64-RELEASES' }, { id: 4, name: 'PrompterInstaller-arm64.AppImage' }] };
  const w = assets.selectAssets(r, { platform: 'win32', arch: 'x64' });
  assert.strictEqual(w.installer.id, 1); assert.strictEqual(w.checksum.id, 2); assert.strictEqual(w.squirrelReleases.id, 3);
  assert.deepStrictEqual(w.missing, []);
  const l = assets.selectAssets(r, { platform: 'linux', arch: 'arm64', kind: 'appimage' });
  assert.strictEqual(l.installer.id, 4); assert.strictEqual(l.squirrelReleases, null);
  const m = assets.selectAssets({ assets: [] }, { platform: 'darwin', arch: 'arm64' });
  assert.deepStrictEqual(m.missing, ['PrompterInstaller-arm64.dmg', 'sha256sums.txt']);
});

test('assets: Squirrel RELEASES parsing', () => {
  const text = '﻿2F1A9B5A0C7B1E0D3E2F1A9B5A0C7B1E0D3E2F1A Prompter-0.1.0-full.nupkg 123456\r\n'
    + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA Prompter-0.2.0-delta.nupkg 99\n'
    + 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb Prompter-0.2.0-full.nupkg 222\n'
    + 'cccccccccccccccccccccccccccccccccccccccc ../evil-full.nupkg 1\n';
  const e = assets.parseSquirrelReleases(text);
  assert.strictEqual(e.length, 3);
  assert.deepStrictEqual(assets.pickSquirrelFull(e), { sha1: 'B'.repeat(40), file: 'Prompter-0.2.0-full.nupkg', size: 222 });
  assert.strictEqual(assets.pickSquirrelFull([]), null);
});

test('checksums: sha256sum output parsed exactly, missing entries fail closed', () => {
  const a = 'a'.repeat(64), b = 'B'.repeat(64);
  const text = `${a}  PrompterInstaller.exe\n${b} *PrompterInstaller.dmg\n\nnot a line\n`;
  const m = parseSha256Sums(text);
  assert.strictEqual(m.get('PrompterInstaller.exe'), a);
  assert.strictEqual(m.get('PrompterInstaller.dmg'), b.toLowerCase());
  assert.throws(() => expectedSha256(text, 'PrompterInstaller-arm64.exe'), /no entry/);
  // exact names only: a suffix match is not a match
  assert.throws(() => expectedSha256(`${a}  evil-PrompterInstaller.exe\n`, 'PrompterInstaller.exe'), /no entry/);
  assert.throws(() => parseSha256Sums(`${a}  x\n${'c'.repeat(64)}  x\n`), /twice/);
  assert.ok(sameDigest(a, a.toUpperCase()));
  assert.ok(!sameDigest(a, b));
  assert.ok(!sameDigest('', ''));
});

test('checksums: sha256File agrees with crypto', async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-upd-')), 'x.bin');
  fs.writeFileSync(f, 'hello updater');
  assert.strictEqual(await sha256File(f), crypto.createHash('sha256').update('hello updater').digest('hex'));
});

test('http: the token only ever goes to https://api.github.com', () => {
  const T = 'ghp_' + 'x'.repeat(36);
  assert.strictEqual(uhttp.headersFor('https://api.github.com/repos/a/b/releases', {}, T).Authorization, `Bearer ${T}`);
  for (const u of ['https://objects.githubusercontent.com/x', 'https://release-assets.githubusercontent.com/x', 'http://api.github.com/x',
    'https://api.github.com.evil.com/x', 'https://api.github.com:8443/x', 'https://user:pw@api.github.com/x', 'https://github.com/x', 'not a url']) {
    assert.strictEqual(uhttp.headersFor(u, {}, T).Authorization, undefined, u);
  }
  // A caller-supplied Authorization header is dropped, never forwarded.
  const h = uhttp.headersFor('https://objects.githubusercontent.com/x', { authorization: 'token leak', Accept: 'application/octet-stream' }, null);
  assert.deepStrictEqual(h, { Accept: 'application/octet-stream' });
});

test('http: redirects resolve relative and refuse non-HTTPS', () => {
  assert.strictEqual(uhttp.resolveRedirect('https://api.github.com/a/b', '/c'), 'https://api.github.com/c');
  assert.strictEqual(uhttp.resolveRedirect('https://api.github.com/a', 'https://objects.githubusercontent.com/z?sig=1'), 'https://objects.githubusercontent.com/z?sig=1');
  assert.throws(() => uhttp.resolveRedirect('https://api.github.com/a', 'http://objects.githubusercontent.com/z'), /Refusing/);
  assert.throws(() => uhttp.resolveRedirect('https://api.github.com/a', 'file:///etc/passwd'), /Refusing/);
  assert.throws(() => uhttp.resolveRedirect('https://api.github.com/a', ''), /Location/);
});

test('http: following a redirect drops the token (fake transport)', async () => {
  const T = 'ghp_' + 'y'.repeat(36);
  const seen = [];
  const { PassThrough } = require('stream');
  const transport = {
    get(url, opts, cb) {
      seen.push({ url, auth: opts.headers.Authorization });
      const res = new PassThrough();
      if (url.startsWith('https://api.github.com/')) { res.statusCode = 302; res.headers = { location: 'https://objects.githubusercontent.com/blob?sig=abc' }; }
      else { res.statusCode = 200; res.headers = { 'content-length': '2' }; }
      const req = new (require('events'))();
      req.setTimeout = () => {}; req.destroy = () => {};
      setImmediate(() => { cb(res); res.end(res.statusCode === 200 ? 'ok' : ''); });
      return req;
    },
  };
  const body = await uhttp.getText('https://api.github.com/repos/a/b/releases/assets/1', { token: T, transport });
  assert.strictEqual(body, 'ok');
  assert.deepStrictEqual(seen, [
    { url: 'https://api.github.com/repos/a/b/releases/assets/1', auth: `Bearer ${T}` },
    { url: 'https://objects.githubusercontent.com/blob?sig=abc', auth: undefined },
  ]);
});

test('http: a real local server never sees a token over plain HTTP', async () => {
  const got = [];
  const srv = http.createServer((q, r) => { got.push(q.headers.authorization); r.end('{"ok":true}'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const j = await uhttp.getJson(`http://127.0.0.1:${srv.address().port}/x`, { token: 'ghp_' + 'z'.repeat(36), allowHttp: true, transport: http });
    assert.deepStrictEqual(j, { ok: true });
    assert.deepStrictEqual(got, [undefined]);
  } finally { srv.close(); }
});

test('github: error classification gives the private-repo hint', () => {
  assert.strictEqual(github.classifyError({ status: 404 }, 'anonymous', 'roe69/prompter').message, github.AUTH_HELP);
  assert.strictEqual(github.AUTH_HELP, 'Sign in to GitHub (gh auth login) or add a token in Settings to receive updates');
  assert.strictEqual(github.classifyError({ status: 404 }, 'gh', 'roe69/prompter').code, 'no-access');
  assert.strictEqual(github.classifyError({ status: 401 }, 'token', 'r/r').code, 'bad-credentials');
  assert.strictEqual(github.classifyError({ status: 403, headers: { 'x-ratelimit-remaining': '0' } }, 'anonymous', 'r/r').code, 'rate-limited');
  assert.strictEqual(github.classifyError({ code: 'ENOTFOUND' }, 'anonymous', 'r/r').code, 'offline');
  assert.ok(github.validRepo('roe69/prompter'));
  for (const bad of ['roe69', 'a/b/c', '../x', 'a/..', 'a b/c', '']) assert.ok(!github.validRepo(bad), bad);
  assert.strictEqual(github.assetUrl('roe69/prompter', 42), 'https://api.github.com/repos/roe69/prompter/releases/assets/42');
  assert.throws(() => github.assetUrl('roe69/prompter', '1/../2'));
});

test('verify: Authenticode result must be Valid and signed by Roelof Solutions Pty Ltd', () => {
  const subj = 'CN=Roelof Solutions Pty Ltd, O=Roelof Solutions Pty Ltd, L=Brisbane, S=Queensland, C=AU, SERIALNUMBER=123, OID.2.5.4.15=Private Organization';
  assert.ok(signatureAcceptable({ status: 'Valid', subject: subj }).ok);
  assert.ok(signatureAcceptable({ status: 'Valid', subject: 'O=Roelof Solutions Pty Ltd, OID.1.3.6.1.4.1.311.60.2.1.3=AU' }).ok);
  assert.ok(!signatureAcceptable({ status: 'NotSigned', subject: '' }).ok);
  assert.ok(!signatureAcceptable({ status: 'HashMismatch', subject: subj }).ok);
  assert.ok(!signatureAcceptable({ status: 'Valid', subject: 'CN=Evil Corp, O=Not Roelof Solutions Pty Ltd Ltd' }).ok);
  assert.ok(!signatureAcceptable({ status: 'Valid', subject: 'CN=Roelof Solutions Pty Ltd Fake' }).ok);
});

test('auth: token format, encrypted store, gh spawned with an argument array', async () => {
  assert.ok(validToken('ghp_' + 'a'.repeat(36)));
  assert.ok(validToken('github_pat_' + 'A1_'.repeat(20)));
  for (const bad of ['', 'hunter2', 'ghp_short', 'ghp_' + 'a'.repeat(36) + '\nX: y', 'Bearer ghp_' + 'a'.repeat(36)]) assert.ok(!validToken(bad), bad);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-upd-'));
  const fake = { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: s => Buffer.from('ENC:' + Buffer.from(s).toString('base64')), decryptString: b => Buffer.from(String(b).slice(4), 'base64').toString() };
  const store = createTokenStore(dir, fake);
  const tok = 'github_pat_' + 'Z'.repeat(40);
  store.save(tok);
  assert.ok(!fs.readFileSync(store.file, 'utf8').includes(tok), 'token not stored in clear');
  assert.strictEqual(store.load(), tok);
  store.clear();
  assert.strictEqual(store.load(), null);
  assert.throws(() => store.save('nope'), /does not look like/);
  const weak = createTokenStore(dir, { ...fake, getSelectedStorageBackend: () => 'basic_text' });
  if (process.platform === 'linux') assert.throws(() => weak.save(tok), /secure storage/);

  let call;
  const t = await ghToken({ run: (cmd, args, opts, cb) => { call = { cmd, args }; cb(null, 'gho_' + 'q'.repeat(36) + '\n'); } });
  assert.strictEqual(t, 'gho_' + 'q'.repeat(36));
  assert.deepStrictEqual(call, { cmd: 'gh', args: ['auth', 'token', '--hostname', 'github.com'] });
  assert.strictEqual(await ghToken({ run: (c, a, o, cb) => cb(new Error('not logged in')) }), null);
  assert.strictEqual(await ghToken({ run: () => { throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }); } }), null);
});

test('install: package commands, AppImage staging path, bundle path', () => {
  const find = n => ({ 'apt-get': '/usr/bin/apt-get', dpkg: '/usr/bin/dpkg', dnf: '/usr/bin/dnf', rpm: '/usr/bin/rpm' }[n] || null);
  assert.deepStrictEqual(install.packageInstallArgv('deb', '/home/u/p.deb', find), ['/usr/bin/apt-get', 'install', '-y', '--no-install-recommends', '/home/u/p.deb']);
  assert.deepStrictEqual(install.packageInstallArgv('deb', '/x.deb', n => n === 'dpkg' ? '/usr/bin/dpkg' : null), ['/usr/bin/dpkg', '-i', '/x.deb']);
  assert.deepStrictEqual(install.packageInstallArgv('rpm', '/x.rpm', find), ['/usr/bin/dnf', 'install', '-y', '/x.rpm']);
  assert.deepStrictEqual(install.packageInstallArgv('rpm', '/x.rpm', n => n === 'rpm' ? '/usr/bin/rpm' : null), ['/usr/bin/rpm', '-U', '--replacepkgs', '/x.rpm']);
  assert.strictEqual(install.packageInstallArgv('deb', '/x.deb', () => null), null);
  assert.throws(() => install.packageInstallArgv('deb', 'relative.deb', find));
  // Root-run tools come from the system folders, not from $PATH.
  const orig = process.env.PATH;
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-path-'));
  try {
    fs.writeFileSync(path.join(d, 'apt-get'), '#!/bin/sh\n', { mode: 0o755 });
    process.env.PATH = d;
    const argv = install.packageInstallArgv('deb', '/x.deb');
    assert.ok(!argv || !argv[0].startsWith(d), 'a PATH entry must not supply the root-run package manager');
  } finally { process.env.PATH = orig; fs.rmSync(d, { recursive: true, force: true }); }
  assert.strictEqual(install.appImageStagingPath('/home/u/Apps/Prompter.AppImage', 42), '/home/u/Apps/.Prompter.AppImage.update-42');
  assert.strictEqual(install.macBundle('/Applications/Prompter.app/Contents/MacOS/Prompter'), '/Applications/Prompter.app');
  assert.strictEqual(install.macBundle('/usr/bin/prompter'), null);
  assert.ok(install.canSelfInstall('appimage') && !install.canSelfInstall('linux') && !install.canSelfInstall('source'));
  // The macOS helper takes everything as positional arguments.
  assert.ok(/PID="\$1"; DMG="\$2"; APP="\$3"; LOG="\$4"/.test(install.MAC_HELPER));
});

test('install: AppImage replacement is an atomic rename in the same folder', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-upd-'));
  const target = path.join(d, 'Prompter.AppImage'), src = path.join(d, 'new.bin');
  fs.writeFileSync(target, 'old'); fs.writeFileSync(src, 'new');
  await install.replaceAppImage(src, target);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(target).mode & 0o777, 0o755);
  assert.deepStrictEqual(fs.readdirSync(d).sort(), ['Prompter.AppImage', 'new.bin']);
});

test('install: $APPIMAGE is only trusted when Prompter runs from inside $APPDIR', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-ai-'));
  const img = path.join(d, 'Prompter.AppImage');
  fs.writeFileSync(img, 'x');
  try {
    const ok = await install.detectInstall({ platform: 'linux', execPath: '/tmp/.mount_PrXYZ/prompter', env: { APPIMAGE: img, APPDIR: '/tmp/.mount_PrXYZ', PATH: '' } });
    assert.deepStrictEqual(ok, { kind: 'appimage', detail: { file: img } });
    const spoofed = await install.detectInstall({ platform: 'linux', execPath: '/opt/Prompter/prompter', env: { APPIMAGE: img, APPDIR: '/tmp/.mount_PrXYZ', PATH: '' } });
    assert.notStrictEqual(spoofed.kind, 'appimage');
    const noDir = await install.detectInstall({ platform: 'linux', execPath: '/tmp/.mount_PrXYZ/prompter', env: { APPIMAGE: img, PATH: '' } });
    assert.notStrictEqual(noDir.kind, 'appimage');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('config: update repo from env, then build, then default', () => {
  assert.deepStrictEqual(resolveRepo({ env: { PROMPTER_UPDATE_REPO: 'me/fork' }, pkg: { prompterUpdateRepo: 'x/y' } }), { repo: 'me/fork', from: 'env' });
  assert.deepStrictEqual(resolveRepo({ env: {}, pkg: { prompterUpdateRepo: 'x/y' } }), { repo: 'x/y', from: 'build' });
  assert.deepStrictEqual(resolveRepo({ env: {}, pkg: {} }), { repo: 'roe69/prompter', from: 'default' });
});
