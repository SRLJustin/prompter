'use strict';
// Runs in an Electron utility process (see pty.js): node-pty's Windows kill() needs the list of
// processes attached to a ConPTY console, which only a separate process can read. node-pty
// starts its own agent with child_process.fork, which Electron refuses while the RunAsNode fuse
// is off, so Prompter starts this one with utilityProcess.fork instead.
const path = require('path');
const ptyLib = path.dirname(require.resolve('node-pty/lib/utils'));
const { loadNativeModule } = require(path.join(ptyLib, 'utils'));
const shellPid = parseInt(process.argv[2], 10);
let list = [shellPid];
try { list = loadNativeModule('conpty_console_list').module.getConsoleProcessList(shellPid); } catch {}
process.parentPort.postMessage({ consoleProcessList: list });
process.exit(0);
