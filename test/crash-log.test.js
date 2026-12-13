'use strict';
// How a run ended is on record: a window that crashed or hung, and a run that never quit.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createCrashLog } = require('../electron/crashLog');

const metrics = () => [{ type: 'Browser', memory: { workingSetSize: 204800 } }, { type: 'Tab', memory: { workingSetSize: 102400 } }];

test('a run that did not quit is reported by the next one, with when it was last alive and its memory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-crash-'));
  try {
    let t = Date.UTC(2026, 0, 1, 10, 0, 0);
    const a = createCrashLog({ dataDir: dir, version: '1.0.0', metrics, now: () => t, beatMs: 1e9 });
    assert.strictEqual(a.start(), null);
    assert.strictEqual(fs.existsSync(a.file), false); // nothing happened yet
    // killed: no stop(). The next start finds the heartbeat.
    t += 60000;
    const b = createCrashLog({ dataDir: dir, version: '1.0.1', metrics, now: () => t, beatMs: 1e9 });
    assert.strictEqual(b.start().version, '1.0.0');
    const log = fs.readFileSync(b.file, 'utf8');
    assert.match(log, /previous run \(1\.0\.0, pid \d+\) did not quit: last alive 2026-01-01T10:00:00\.000Z, app 300 MB \(Browser 200, Tab 100\), system free \d+ of \d+ MB/);
    // A clean quit leaves nothing to report.
    b.stop();
    const c = createCrashLog({ dataDir: dir, version: '1.0.1', metrics, now: () => t, beatMs: 1e9 });
    assert.strictEqual(c.start(), null);
    c.stop();
    assert.strictEqual(fs.readFileSync(b.file, 'utf8'), log);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a crashed page, a hung window and a dead helper process each leave a line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-crash-'));
  try {
    let t = Date.UTC(2026, 0, 1);
    const l = createCrashLog({ dataDir: dir, version: '1.0.0', metrics, now: () => t });
    const win = new EventEmitter(); win.webContents = new EventEmitter();
    const app = new EventEmitter();
    l.watchWindow(win); l.watchApp(app);
    win.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 });
    win.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 133 });
    win.emit('unresponsive'); t += 42000; win.emit('responsive');
    app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 11 });
    const lines = fs.readFileSync(l.file, 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 4);
    assert.match(lines[0], /window page gone: oom, exit code 133; app 300 MB/);
    assert.match(lines[1], /window stopped responding/);
    assert.match(lines[2], /responds again after 42 s/);
    assert.match(lines[3], /GPU process gone: crashed, exit code 11/);
  } finally { process.removeAllListeners('uncaughtExceptionMonitor'); fs.rmSync(dir, { recursive: true, force: true }); }
});
