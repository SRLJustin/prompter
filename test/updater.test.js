'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const semver = require('../electron/updater/semver');
const { pickRelease, normalizeChannel, CHANNELS } = require('../electron/updater/releases');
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

test('semver: the workflow\'s pre-release versions order by run number and below their release', () => {
  // Older build-all.yml pre-releases were v<next>-pre<6-digit run number>; still ordered right.
  const order = ['0.1.0', '0.1.1-pre000099', '0.1.1-pre000100', '0.1.1-pre001000', '0.1.1', '0.1.2-pre000101', '0.2.0'];
  for (let i = 0; i < order.length - 1; i++) assert.strictEqual(semver.compare(order[i], order[i + 1]), -1, `${order[i]} < ${order[i + 1]}`);
  assert.strictEqual(semver.compare('v0.1.1-pre000123', '0.1.1-pre000123'), 0);
  assert.deepStrictEqual(semver.parse('v0.1.1-pre000123').pre, ['pre000123']);
});

test('releases: channel setting is latest or prerelease; old values read as latest', () => {
  assert.deepStrictEqual(CHANNELS, ['latest', 'prerelease']);
  for (const c of ['latest', 'stable', 'auto', undefined, null, 'bogus']) assert.strictEqual(normalizeChannel(c), 'latest', String(c));
  assert.strictEqual(normalizeChannel('prerelease'), 'prerelease');
});

test('releases: a plain-version pre-release is Prerelease-only until it is made a release', () => {
  // build-all.yml publishes v<next> with "Set as a pre-release" ticked; releasing it unticks that.
  const before = [rel('v0.1.0'), rel('v0.1.1', { prerelease: true })];
  assert.strictEqual(pickRelease(before, { channel: 'latest', current: '0.1.0' }).newer, false);
  assert.strictEqual(pickRelease(before, { channel: 'prerelease', current: '0.1.0' }).latest.version, '0.1.1');
  // The previous scheme's pre-release sorts below it, so those installs move up to it.
  assert.strictEqual(pickRelease(before, { channel: 'prerelease', current: '0.1.1-pre000018' }).newer, true);
  const after = [rel('v0.1.0'), rel('v0.1.1')];
  assert.strictEqual(pickRelease(after, { channel: 'latest', current: '0.1.0' }).latest.version, '0.1.1');
  assert.strictEqual(pickRelease(after, { channel: 'latest', current: '0.1.1' }).newer, false);
});

test('releases: Latest picks the newest non-prerelease, Prerelease the newest of all', () => {
  const list = [
    rel('v0.1.0'),
    rel('v0.1.1-pre000120', { prerelease: true }),
    rel('v0.1.1'),
    rel('v0.1.2-pre000130', { prerelease: true }),
    rel('v0.1.2-pre000129', { prerelease: true }),
    rel('v0.1.3', { draft: true }),
  ];
  const latest = pickRelease(list, { channel: 'latest', current: '0.1.0' });
  assert.strictEqual(latest.channel, 'latest');
  assert.strictEqual(latest.latest.version, '0.1.1');
  assert.strictEqual(latest.newer, true);
  const pre = pickRelease(list, { channel: 'prerelease', current: '0.1.0' });
  assert.strictEqual(pre.latest.version, '0.1.2-pre000130');
  assert.strictEqual(pre.newer, true);
  // A prerelease build is offered the next prerelease, and the stable release of its version.
  assert.strictEqual(pickRelease(list, { channel: 'prerelease', current: '0.1.2-pre000129' }).newer, true);
  assert.strictEqual(pickRelease(list, { channel: 'prerelease', current: '0.1.2-pre000130' }).newer, false);
  assert.strictEqual(pickRelease([rel('v0.1.1')], { channel: 'latest', current: '0.1.1-pre000120' }).newer, true);
  // Switching back to Latest never offers a downgrade.
  assert.strictEqual(pickRelease(list, { channel: 'latest', current: '0.1.2-pre000130' }).newer, false);
  // Only pre-releases and the Latest channel: nothing to offer.
  assert.strictEqual(pickRelease([rel('v0.2.0-pre000001', { prerelease: true })], { channel: 'latest', current: '0.1.0' }).latest, null);
  // The retired values behave as Latest.
  assert.strictEqual(pickRelease(list, { channel: 'auto', current: '0.1.0' }).latest.version, '0.1.1');
  // GitHub's pre-release flag alone keeps a plain tag off Latest.
  assert.strictEqual(pickRelease([rel('v0.3.0', { prerelease: true }), rel('v0.2.0')], { channel: 'latest', current: '0.1.0' }).latest.version, '0.2.0');
});

test('releases: drafts, bad tags and semver pre-release tags on the latest channel are skipped; not newer is not offered', () => {
  const list = [rel('9.9.9', { draft: true }), rel('nightly'), rel('1.0.0-rc.1'), rel('0.5.0')];
  const p = pickRelease(list, { channel: 'latest', current: '0.5.0' });
  assert.strictEqual(p.latest.version, '0.5.0');
  assert.strictEqual(p.newer, false);
  assert.strictEqual(pickRelease(list, { channel: 'prerelease', current: '0.5.0' }).latest.version, '1.0.0-rc.1');
  assert.strictEqual(pickRelease(list, { channel: 'prerelease', current: '2.0.0' }).newer, false);
  assert.strictEqual(pickRelease([rel('0.2.0')], { channel: 'latest', current: 'garbage' }).newer, false);
  // highest version wins, not list order
  assert.strictEqual(pickRelease([rel('0.2.0'), rel('0.10.0'), rel('0.9.0')], { channel: 'latest', current: '0.1.0' }).latest.version, '0.10.0');
});

test('assets: names match the release workflow exactly', () => {
  assert.strictEqual(assets.installerAssetName('win32', 'x64'), 'PrompterInstaller.exe');
  assert.strictEqual(assets.installerAssetName('win32', 'arm64'), 'PrompterInstaller-arm64.exe');
  assert.strictEqual(assets.installerAssetName('darwin', 'x64'), 'PrompterInstaller.dmg');
  assert.strictEqual(assets.installerAssetName('darwin', 'arm64'), 'PrompterInstaller-arm64.dmg');
  assert.strictEqual(assets.installerAssetName('linux', 'x64', 'appimage'), 'PrompterInstaller.AppImage');
  assert.strictEqual(assets.installerAssetName('linux', 'arm64', 'deb'), 'PrompterInstaller-arm64.deb');
  assert.strictEqual(assets.installerAssetName('linux', 'x64', 'rpm'), 'PrompterInstaller.rpm');
  assert.strictEqual(assets.installerAssetName('linux', 'x64', 'tarball'), 'PrompterInstaller.tar.gz');
  assert.strictEqual(assets.installerAssetName('linux', 'arm64', 'tarball'), 'PrompterInstaller-arm64.tar.gz');
  assert.strictEqual(assets.installerAssetName('linux', 'x64', undefined), null);
  assert.strictEqual(assets.installerAssetName('linux', 'ia32', 'deb'), null);
  assert.strictEqual(assets.squirrelAssetName('arm64', 'RELEASES'), 'squirrel-arm64-RELEASES');

  // The workflow's own list must agree with these names.
  const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'build-all.yml'), 'utf8');
  for (const [p, a, k] of [['win32', 'x64'], ['win32', 'arm64'], ['darwin', 'x64'], ['darwin', 'arm64'], ['linux', 'x64', 'appimage'], ['linux', 'arm64', 'appimage'], ['linux', 'x64', 'deb'], ['linux', 'arm64', 'deb'], ['linux', 'x64', 'rpm'], ['linux', 'arm64', 'rpm'], ['linux', 'x64', 'tarball'], ['linux', 'arm64', 'tarball']]) {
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
  const text = String.fromCharCode(0xFEFF) + '2F1A9B5A0C7B1E0D3E2F1A9B5A0C7B1E0D3E2F1A Prompter-0.1.0-full.nupkg 123456\r\n'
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
  assert.strictEqual(github.AUTH_HELP, 'The update repository is private or missing. Sign in to GitHub (gh auth login) or add a token in Settings to receive updates');
  assert.strictEqual(github.classifyError({ status: 404 }, 'gh', 'roe69/prompter').code, 'no-access');
  assert.strictEqual(github.classifyError({ status: 401 }, 'token', 'r/r').code, 'bad-credentials');
  assert.strictEqual(github.classifyError({ status: 403, headers: { 'x-ratelimit-remaining': '0' } }, 'anonymous', 'r/r').code, 'rate-limited');
  assert.strictEqual(github.classifyError({ code: 'ENOTFOUND' }, 'anonymous', 'r/r').code, 'offline');
  // Anonymous is tried first; a 404 or a rate limit moves on to a saved token / gh login.
  assert.strictEqual(github.classifyError({ status: 404 }, 'anonymous', 'r/r').tryNext, true);
  assert.strictEqual(github.classifyError({ status: 429 }, 'anonymous', 'r/r').tryNext, true);
  assert.strictEqual(github.classifyError({ status: 500 }, 'anonymous', 'r/r').tryNext, false);
});

test('github: anonymous downloads use the github.com release URL, token downloads the API URL', () => {
  const a = { id: 7, name: 'PrompterInstaller.tar.gz', browser_download_url: 'https://github.com/roe69/prompter/releases/download/v0.1.1-pre000123/PrompterInstaller.tar.gz' };
  assert.strictEqual(github.assetDownloadUrl('roe69/prompter', a, { anonymous: true }), a.browser_download_url);
  assert.strictEqual(github.assetDownloadUrl('roe69/prompter', a, { anonymous: false }), 'https://api.github.com/repos/roe69/prompter/releases/assets/7');
  for (const bad of ['https://evil.com/roe69/prompter/releases/download/v1/PrompterInstaller.tar.gz', 'http://github.com/roe69/prompter/releases/download/v1/PrompterInstaller.tar.gz',
    'https://github.com/other/repo/releases/download/v1/PrompterInstaller.tar.gz', 'https://github.com/roe69/prompter/releases/download/v1/Other.tar.gz',
    'https://u:p@github.com/roe69/prompter/releases/download/v1/PrompterInstaller.tar.gz', 'not a url']) {
    assert.strictEqual(github.assetDownloadUrl('roe69/prompter', { ...a, browser_download_url: bad }, { anonymous: true }), 'https://api.github.com/repos/roe69/prompter/releases/assets/7', bad);
  }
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
  // Not a *.app: macOS would register the staged copy as another Prompter (System Settings).
  assert.strictEqual(install.macStagingPath('/Applications/Prompter.app', 42), '/Applications/.Prompter.update-42');
});

test('install: a macOS update swaps whole bundles by rename, and old ones go once unused', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mac-'));
  const mk = (dir, v) => { fs.mkdirSync(path.join(dir, 'Contents', 'MacOS'), { recursive: true }); fs.writeFileSync(path.join(dir, 'Contents', 'MacOS', 'Prompter'), v); };
  const bundle = path.join(d, 'Prompter.app'), staged = install.macStagingPath(bundle), oldDir = path.join(d, 'old');
  try {
    mk(bundle, 'v1'); mk(staged, 'v2');
    const old = install.swapMacBundleSync(bundle, staged, oldDir);
    // The new app is in place at once, the old one kept (bridges of running turns run from it).
    assert.strictEqual(fs.readFileSync(path.join(bundle, 'Contents', 'MacOS', 'Prompter'), 'utf8'), 'v2');
    assert.strictEqual(fs.readFileSync(path.join(old, 'Contents', 'MacOS', 'Prompter'), 'utf8'), 'v1');
    assert.ok(!fs.existsSync(staged));
    // A staged copy whose Prompter is gone goes at once; the old bundle stays for a day (bridges
    // of chat turns run from it), then goes.
    assert.ok(!/\.app$/.test(old), 'the kept old copy is not named like an app');
    mk(path.join(d, '.Prompter.update-2147483646'), 'stale');
    mk(path.join(d, 'Prompter.app.update-2147483645'), 'stale, named the 0.1.16 way');
    let gone = await install.removeOldMacBundles(oldDir, bundle);
    assert.deepStrictEqual(gone.sort(), [path.join(d, '.Prompter.update-2147483646'), path.join(d, 'Prompter.app.update-2147483645')].sort());
    assert.ok(fs.existsSync(old));
    gone = await install.removeOldMacBundles(oldDir, bundle, { now: Date.now() + 25 * 3600 * 1000 });
    assert.deepStrictEqual(gone, [old]);
    assert.ok(!fs.existsSync(old) && fs.existsSync(bundle));
    // A copy staged in the updater's folder by a Prompter that is gone is removed too.
    const stagingDir = path.join(d, 'staging');
    mk(path.join(stagingDir, 'Prompter-2147483644.staged'), 'stale');
    assert.deepStrictEqual(await install.removeOldMacBundles(oldDir, bundle, { stagingDir }), [path.join(stagingDir, 'Prompter-2147483644.staged')]);
    // A failed second rename puts the old bundle back.
    assert.throws(() => install.swapMacBundleSync(bundle, path.join(d, 'missing.app'), oldDir));
    assert.strictEqual(fs.readFileSync(path.join(bundle, 'Contents', 'MacOS', 'Prompter'), 'utf8'), 'v2');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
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

test('install: a user-owned unpacked Linux tree is updated in place by swapping folders', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-dir-'));
  try {
    const dir = path.join(root, 'Prompter');
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'prompter.bin'), 'old', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'old');
    fs.writeFileSync(path.join(dir, 'stale-file'), 'x');
    assert.strictEqual(install.linuxDirInstall(path.join(dir, 'prompter.bin')), dir);
    assert.strictEqual(install.linuxDirInstall(path.join(root, 'prompter.bin')), null, 'no resources/app.asar');
    assert.strictEqual(install.linuxDirInstall(path.join(dir, 'prompter.bin'), { uid: 123456789 }), null, 'someone else\'s tree');
    assert.strictEqual(install.assetKind('linux-dir'), 'tarball');
    assert.ok(install.canSelfInstall('linux-dir'));

    // A tarball laid out like the workflow's: the unpacked tree at its root.
    const src = path.join(root, 'src');
    fs.mkdirSync(path.join(src, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(src, 'prompter.bin'), 'new', { mode: 0o755 });
    fs.writeFileSync(path.join(src, 'resources', 'app.asar'), 'new');
    const tgz = path.join(root, 'PrompterInstaller.tar.gz');
    require('child_process').execFileSync('tar', ['-czf', tgz, '-C', src, '.']);
    await install.replaceLinuxDir(tgz, dir, { exeName: 'prompter.bin', pid: 42 });
    assert.strictEqual(fs.readFileSync(path.join(dir, 'prompter.bin'), 'utf8'), 'new');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'resources', 'app.asar'), 'utf8'), 'new');
    assert.ok(fs.statSync(path.join(dir, 'prompter.bin')).mode & 0o100, 'stays executable');
    assert.ok(!fs.existsSync(path.join(dir, 'stale-file')), 'whole folder replaced');
    assert.deepStrictEqual(fs.readdirSync(root).sort(), ['Prompter', 'PrompterInstaller.tar.gz', 'src']);

    // A tarball without the executable is refused and the install is left alone.
    const empty = path.join(root, 'empty');
    fs.mkdirSync(empty);
    fs.writeFileSync(path.join(empty, 'readme'), 'x');
    const bad = path.join(root, 'bad.tar.gz');
    require('child_process').execFileSync('tar', ['-czf', bad, '-C', empty, '.']);
    await assert.rejects(install.replaceLinuxDir(bad, dir, { exeName: 'prompter.bin', pid: 43 }), /no prompter\.bin/);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'prompter.bin'), 'utf8'), 'new');
    assert.ok(!fs.existsSync(install.linuxDirPaths(dir, 43).staging));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('linux-dir: staging leaves the install alone until the swap', async () => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'prompter-stage-'));
  try {
    const dir = path.join(root, 'Prompter');
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'prompter.bin'), 'old');
    fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'old');
    const src = path.join(root, 'src');
    fs.mkdirSync(path.join(src, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(src, 'prompter.bin'), 'new', { mode: 0o755 });
    fs.writeFileSync(path.join(src, 'resources', 'app.asar'), 'new');
    const tgz = path.join(root, 'u.tar.gz');
    require('child_process').execFileSync('tar', ['-czf', tgz, '-C', src, '.']);
    const staged = await install.stageLinuxDir(tgz, dir, { exeName: 'prompter.bin', pid: 7 });
    // The running copy is untouched while the update waits.
    assert.strictEqual(fs.readFileSync(path.join(dir, 'prompter.bin'), 'utf8'), 'old');
    install.swapLinuxDirSync(dir, staged);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'prompter.bin'), 'utf8'), 'new');
    assert.strictEqual(fs.readFileSync(path.join(staged.old, 'prompter.bin'), 'utf8'), 'old');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('config: local builds (no prompterUpdateRepo) never update unless a repo is set in the env', () => {
  const { offReason } = require('../electron/updater/config');
  assert.strictEqual(offReason({ env: {}, pkg: { prompterUpdateRepo: 'x/y' } }), null);
  assert.strictEqual(offReason({ env: {}, pkg: {} }), 'local');
  assert.strictEqual(offReason({ env: { PROMPTER_UPDATE_REPO: 'me/fork' }, pkg: {} }), null);
  assert.strictEqual(offReason({ env: { PROMPTER_UPDATE_DISABLE: '1' }, pkg: { prompterUpdateRepo: 'x/y' } }), 'disabled');
});

test('config: update repo from env, then build, then default', () => {
  assert.deepStrictEqual(resolveRepo({ env: { PROMPTER_UPDATE_REPO: 'me/fork' }, pkg: { prompterUpdateRepo: 'x/y' } }), { repo: 'me/fork', from: 'env' });
  assert.deepStrictEqual(resolveRepo({ env: {}, pkg: { prompterUpdateRepo: 'x/y' } }), { repo: 'x/y', from: 'build' });
  assert.deepStrictEqual(resolveRepo({ env: {}, pkg: {} }), { repo: 'roe69/prompter', from: 'default' });
});

// A download that stops sending, or whose connection drops part way, fails promptly with a clear
// reason and leaves no partial file (the 0.1.20 rollout hit a stall that hung for minutes and then
// failed with "Cannot call write after a stream was destroyed").
test('http.download: a stalled or dropped download fails cleanly and removes the partial file', async () => {
  const total = 64 * 1024;
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': String(total) });
    res.write(Buffer.alloc(16 * 1024));
    if (req.url === '/drop') setTimeout(() => res.socket.destroy(), 50);
    // '/stall' just stops sending.
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdl-'));
  try {
    const t0 = Date.now();
    await assert.rejects(uhttp.download(base + '/stall', path.join(dir, 'a'), { transport: http, allowHttp: true, stallMs: 300 }), e => e.code === 'ESTALLED' && /stalled/.test(e.message));
    assert.ok(Date.now() - t0 < 3000, 'gave up quickly');
    await assert.rejects(uhttp.download(base + '/drop', path.join(dir, 'b'), { transport: http, allowHttp: true, stallMs: 5000 }), e => ['ECONNRESET', 'ESHORT'].includes(e.code) && !/destroyed/.test(e.message));
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  } finally {
    srv.closeAllConnections && srv.closeAllConnections();
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mac update signature: same Developer ID team required once this copy has one', async () => {
  assert.strictEqual(install.parseTeamId('Identifier=com.roe69.prompter\nTeamIdentifier=ABCDE12345\n'), 'ABCDE12345');
  assert.strictEqual(install.parseTeamId('TeamIdentifier=not set'), null);
  const ok = { code: 0, stdout: '', stderr: '' };
  const teams = { '/cur': 'ABCDE12345', '/good': 'ABCDE12345', '/other': 'ZZZZZ99999', '/adhoc': null };
  const teamOf = async p => teams[p];
  // Ad-hoc current copy: nothing to compare with.
  assert.deepStrictEqual(await install.checkMacSignature('/other', '/adhoc', { teamOf, verifyRun: async () => ok }), { checked: false });
  assert.deepStrictEqual(await install.checkMacSignature('/good', '/cur', { teamOf, verifyRun: async () => ok }), { checked: true, team: 'ABCDE12345' });
  await assert.rejects(install.checkMacSignature('/other', '/cur', { teamOf, verifyRun: async () => ok }), /team ZZZZZ99999/);
  await assert.rejects(install.checkMacSignature('/adhoc', '/cur', { teamOf, verifyRun: async () => ok }), /no Developer ID/);
  await assert.rejects(install.checkMacSignature('/good', '/cur', { teamOf, verifyRun: async () => ({ code: 1, stdout: '', stderr: 'a sealed resource is missing or invalid' }) }), /does not verify/);
});
