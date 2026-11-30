'use strict';
// Process helpers shared by chat runs, control requests and terminals.

const { spawn } = require('child_process');

/**
 * Stop a child process. On Windows signals don't exist and a cmd.exe wrapper would leave the
 * real CLI running, so the whole tree is ended with taskkill.
 */
function stopProcess(proc, signal = 'SIGTERM') {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32' && proc.pid) {
    const k = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    k.on('error', () => { try { proc.kill(); } catch {} });
    return;
  }
  try { proc.kill(signal); } catch {}
}

module.exports = { stopProcess };
