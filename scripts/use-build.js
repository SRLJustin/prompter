#!/usr/bin/env node
'use strict';
// Switch a per-user Linux install of Prompter between two builds and restart the running app:
//
//   node scripts/use-build.js local     build this checkout, install it, run it
//   node scripts/use-build.js live      run the published release (downloaded once, then kept
//                                       current by the in-app updater)
//   node scripts/use-build.js status    which build is in use, and what each one is
//
// Options: --no-build (local: install dist/linux-unpacked as it is), --refresh (live: download
// the newest release again), --no-restart (leave the running app alone), --start (start the app
// even if it was not running).
//
// Layout, next to each other in ~/.local/opt (PROMPTER_INSTALL_ROOT overrides the folder):
//   Prompter-local/   the build of this checkout
//   Prompter-live/    the release; the in-app updater replaces this folder in place
//   Prompter          a symlink to one of the two. The launcher, the desktop entry and
//                     ~/.local/bin/prompter all go through it, so nothing else changes.
// A plain Prompter/ folder from before this script is taken over as Prompter-local on first use.
// Both builds share one data folder (~/.config/Prompter), so sessions and settings carry over.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const REPO_DIR = path.join(__dirname, '..');
const ROOT = process.env.PROMPTER_INSTALL_ROOT || path.join(os.homedir(), '.local', 'opt');
const LINK = path.join(ROOT, 'Prompter');
const TREES = { local: path.join(ROOT, 'Prompter-local'), live: path.join(ROOT, 'Prompter-live') };
const RELEASE_REPO = process.env.PROMPTER_UPDATE_REPO || 'roe69/prompter';
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const DATA_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Prompter');
const MARKER = '.prompter-build.json';

const args = process.argv.slice(2);
const cmd = args.find(a => !a.startsWith('-')) || 'status';
const flag = name => args.includes(`--${name}`);
const log = msg => console.log(msg);
const die = msg => { console.error(`use-build: ${msg}`); process.exit(1); };

function lstat(p) { try { return fs.lstatSync(p); } catch { return null; } }
function sh(file, argv, opts = {}) { return execFileSync(file, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim(); }
function has(bin) { return spawnSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' }).status === 0; }

/** 'local' | 'live' | 'folder' (a plain folder, not yet taken over) | null (nothing installed). */
function active() {
  const st = lstat(LINK);
  if (!st) return null;
  if (!st.isSymbolicLink()) return 'folder';
  const target = path.resolve(ROOT, fs.readlinkSync(LINK));
  return Object.keys(TREES).find(k => TREES[k] === target) || 'folder';
}

/** A complete tree: the launcher, the binary and the app archive. */
function isTree(dir) {
  return ['prompter', 'prompter.bin', path.join('resources', 'app.asar')].every(f => { const s = lstat(path.join(dir, f)); return s && s.isFile(); });
}

function treeVersion(dir) {
  try { return JSON.parse(require('@electron/asar').extractFile(path.join(dir, 'resources', 'app.asar'), 'package.json').toString('utf8')).version; }
  catch { return null; }
}

function readMarker(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')); } catch { return null; } }

/** Move a finished tree into place; the tree it replaces is deleted afterwards. */
function swapIn(staged, dest) {
  const old = `${dest}.old-${process.pid}`;
  const had = !!lstat(dest);
  if (had) fs.renameSync(dest, old);
  try { fs.renameSync(staged, dest); }
  catch (e) { if (had) fs.renameSync(old, dest); throw e; }
  if (had) fs.rmSync(old, { recursive: true, force: true });
}

/** Point the Prompter symlink at a tree (atomically), taking over a plain folder first. */
function point(mode) {
  const st = lstat(LINK);
  if (st && !st.isSymbolicLink()) {
    // The install from before this script: a build of the checkout. Keep it as the local tree
    // unless a local tree exists already.
    if (lstat(TREES.local)) fs.renameSync(LINK, `${LINK}.before-use-build-${Date.now()}`);
    else fs.renameSync(LINK, TREES.local);
  }
  const tmp = `${LINK}.link-${process.pid}`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(path.basename(TREES[mode]), tmp);
  fs.renameSync(tmp, LINK);
}

// ---------- local ----------

function gitInfo() {
  try {
    return { commit: sh('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_DIR }), dirty: sh('git', ['status', '--porcelain'], { cwd: REPO_DIR }) !== '' };
  } catch { return {}; }
}

function installLocal() {
  const built = path.join(REPO_DIR, 'dist', ARCH === 'arm64' ? 'linux-arm64-unpacked' : 'linux-unpacked');
  if (!flag('no-build')) {
    log(`Building this checkout (npm run package:linux:${ARCH})...`);
    const r = spawnSync('npm', ['run', `package:linux:${ARCH}`], { cwd: REPO_DIR, stdio: ['ignore', 'ignore', 'inherit'] });
    if (r.status !== 0) die('the build failed, the install is unchanged.');
  }
  if (!isTree(built)) die(`${built} is not a complete build.`);
  const staged = `${TREES.local}.new-${process.pid}`;
  fs.rmSync(staged, { recursive: true, force: true });
  fs.cpSync(built, staged, { recursive: true, verbatimSymlinks: true });
  fs.writeFileSync(path.join(staged, MARKER), JSON.stringify({ mode: 'local', ...gitInfo(), builtAt: new Date().toISOString() }) + '\n');
  // A plain Prompter/ folder would be renamed to Prompter-local by point(); take it over first
  // so the new build replaces it instead of colliding with it.
  if (active() === 'folder' && !lstat(TREES.local)) fs.renameSync(LINK, TREES.local);
  swapIn(staged, TREES.local);
}

// ---------- live ----------

function latestTag() {
  if (has('gh')) return sh('gh', ['release', 'view', '--repo', RELEASE_REPO, '--json', 'tagName', '--jq', '.tagName']);
  const out = sh('curl', ['-fsSL', '-H', 'Accept: application/vnd.github+json', `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`]);
  return JSON.parse(out).tag_name;
}

function download(tag, names, dir) {
  if (has('gh')) {
    sh('gh', ['release', 'download', tag, '--repo', RELEASE_REPO, '--dir', dir, '--clobber', ...names.flatMap(n => ['--pattern', n])]);
    return;
  }
  for (const n of names) sh('curl', ['-fsSL', '-o', path.join(dir, n), `https://github.com/${RELEASE_REPO}/releases/download/${tag}/${n}`]);
}

function installLive() {
  const tag = latestTag();
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) die(`unexpected release tag '${tag}'.`);
  const asset = `PrompterInstaller${ARCH === 'arm64' ? '-arm64' : ''}.tar.gz`;
  const tmp = fs.mkdtempSync(path.join(ROOT, '.prompter-live-'));
  try {
    log(`Downloading ${asset} from ${RELEASE_REPO} ${tag}...`);
    download(tag, [asset, 'sha256sums.txt'], tmp);
    const want = fs.readFileSync(path.join(tmp, 'sha256sums.txt'), 'utf8').split('\n')
      .map(l => l.trim().split(/\s+/)).find(p => p[1] && p[1].replace(/^\*/, '') === asset);
    if (!want) die(`sha256sums.txt of ${tag} does not list ${asset}.`);
    const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(tmp, asset))).digest('hex');
    if (got !== want[0].toLowerCase()) die(`checksum mismatch for ${asset}: the download is not installed.`);
    const staged = path.join(tmp, 'tree');
    fs.mkdirSync(staged);
    sh('tar', ['-xzf', path.join(tmp, asset), '--no-same-owner', '-C', staged]);
    if (!isTree(staged)) die(`${asset} does not hold a complete build.`);
    fs.writeFileSync(path.join(staged, MARKER), JSON.stringify({ mode: 'live', tag, installedAt: new Date().toISOString() }) + '\n');
    swapIn(staged, TREES.live);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// ---------- restart ----------

/** The main process of a running install: its binary lives in one of our folders. */
function runningPids() {
  const pids = [];
  const roots = [LINK, TREES.local, TREES.live].map(p => { try { return fs.realpathSync(p); } catch { return null; } }).filter(Boolean);
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const exe = fs.readlinkSync(`/proc/${name}/exe`).replace(/ \(deleted\)$/, '');
      if (path.basename(exe) !== 'prompter.bin' || !roots.some(r => exe.startsWith(r + path.sep) || exe.startsWith(`${r}.old-`))) continue;
      // Chromium may rewrite the command line into one space-joined string, so match on text.
      // Helpers (--type=), the MCP bridge (--mcp) and agent turns (--agent-turn) are not the app.
      const argv = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (/ --(type=|mcp( |$)|agent-turn( |$))/.test(argv)) continue;
      pids.push(Number(name));
    } catch {}
  }
  return pids;
}
const runningPid = () => runningPids()[0] || 0;

/**
 * The command that starts Prompter: always the launcher behind the symlink, with the flags the
 * desktop entry uses. The entry's own program is not used: the app writes the folder it runs from
 * there, which is the build that is being replaced.
 */
function launchArgv() {
  const launcher = path.join(LINK, 'prompter');
  try {
    const entry = fs.readFileSync(path.join(os.homedir(), '.local', 'share', 'applications', 'prompter.desktop'), 'utf8');
    const exec = (entry.match(/^Exec=(.*)$/m) || [])[1];
    const argv = exec ? exec.split(/\s+/).filter(a => a && !/^%[a-zA-Z]$/.test(a)) : [];
    return [launcher, ...argv.slice(1).filter(a => a.startsWith('--'))];
  } catch { return [launcher]; }
}

function readEndpoint() { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'mcp-endpoint.json'), 'utf8')); } catch { return null; } }
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/**
 * Quit the running app and start it again from the Prompter symlink. The work is handed to a
 * transient systemd user unit (or a detached shell), so it finishes even when this script was
 * started from inside the app that is being restarted.
 */
/**
 * An in-app update the running copy staged (`.Prompter-<build>.update-<pid>`) is swapped in when it
 * quits, over the tree just installed here: an older version would come back. Without its folder
 * the swap fails and the app quits as it is (builds before 0.1.42 do not check this themselves).
 */
function dropStagedUpdates() {
  for (const name of fs.readdirSync(ROOT)) {
    if (/^\.Prompter-(live|local)\.update-\d+$/.test(name)) fs.rmSync(path.join(ROOT, name), { recursive: true, force: true });
  }
}

function restart() {
  // Every running copy is stopped, from either build, so exactly one window is left afterwards.
  const pids = runningPids(), pid = pids[0] || 0;
  if (!pid && !flag('start')) { log('Prompter is not running; it starts from the chosen build next time.'); return; }
  dropStagedUpdates();
  const quote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const stop = pids.map(p => `kill -TERM ${p} 2>/dev/null; i=0; while kill -0 ${p} 2>/dev/null; do i=$((i+1)); [ $i -gt 100 ] && kill -KILL ${p}; sleep 0.2; done; `).join('');
  const script = `${stop}exec ${launchArgv().map(quote).join(' ')}`;
  const unit = `prompter-${Date.now()}`;
  if (has('systemd-run')) {
    const r = spawnSync('systemd-run', ['--user', '--collect', '--quiet', `--unit=${unit}`, '/bin/sh', '-c', script], { stdio: ['ignore', 'ignore', 'inherit'] });
    if (r.status !== 0) die('systemd-run could not start the restart.');
  } else {
    require('child_process').spawn('setsid', ['/bin/sh', '-c', script], { detached: true, stdio: 'ignore' }).unref();
  }
  // The app writes its endpoint file once it is up: wait for the new process to show there.
  for (let i = 0; i < 150; i++) {
    sleep(200);
    const ep = readEndpoint();
    if (ep && ep.pid && !pids.includes(ep.pid) && lstat(`/proc/${ep.pid}`)) {
      // Say which build really came up, read from the new process itself.
      let from = ''; try { const dir = path.dirname(fs.readlinkSync(`/proc/${ep.pid}/exe`)); from = dir === fs.realpathSync(TREES.local) ? 'local build, ' : dir === fs.realpathSync(TREES.live) ? 'live build, ' : `${dir}, `; } catch {}
      log(`Prompter restarted (${from}version ${ep.version}, pid ${ep.pid}).`); return;
    }
  }
  die('Prompter did not come back within 30 seconds. Start it by hand and check its log.');
}

// ---------- commands ----------

function describe(mode) {
  const dir = TREES[mode];
  if (!isTree(dir)) return 'not installed';
  const m = readMarker(dir) || {};
  const extra = mode === 'local'
    ? [m.commit && `commit ${m.commit}${m.dirty ? ' + uncommitted changes' : ''}`, m.builtAt && `built ${m.builtAt}`]
    : [m.installedAt ? `installed ${m.installedAt}` : 'updated in the app'];
  return [`version ${treeVersion(dir) || 'unknown'}`, ...extra.filter(Boolean)].join(', ');
}

function status() {
  const now = active();
  log(`In use: ${now === 'folder' ? 'a plain folder (a build from before this script)' : now || 'nothing installed'}`);
  for (const mode of Object.keys(TREES)) log(`  ${mode.padEnd(5)} ${describe(mode)}`);
  const ep = readEndpoint();
  const pid = runningPid();
  log(pid ? `Running: pid ${pid}${ep && ep.pid === pid ? `, version ${ep.version}` : ''}` : 'Running: no');
}

function main() {
  if (process.platform !== 'linux') die('this script handles the per-user Linux install only.');
  if (cmd === 'status') return status();
  if (cmd !== 'local' && cmd !== 'live') die(`unknown command '${cmd}' (local, live or status).`);
  fs.mkdirSync(ROOT, { recursive: true });
  if (cmd === 'local') installLocal();
  else if (flag('refresh') || !isTree(TREES.live)) installLive();
  point(cmd);
  log(`Now using the ${cmd} build: ${describe(cmd)}.`);
  if (!flag('no-restart')) restart();
}

main();
