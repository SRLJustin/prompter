'use strict';
// The CLI's local daemon can keep a writer lock even while a thread is idle.
// "app-server proxy" carries WebSocket frames over stdio. No port is opened.
const { spawn } = require('child_process');
const { Duplex } = require('stream');
const WebSocket = require('ws');
const { createRpc } = require('../../agent/rpc');

async function resumeOnDaemon({ command, cwd, threadId, initialize, signal, onNotification, onRequest }, run) {
  const child = spawn(command.file, command.args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, windowsVerbatimArguments: !!command.verbatim });
  const pipe = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const ws = new WebSocket('ws://localhost/', { createConnection: () => pipe, handshakeTimeout: 5000 });
  const rpc = createRpc({ write: line => ws.send(line) }, { version: false, onNotification, onRequest });
  const disconnected = new Error('Lost connection to the Codex app server.');
  let timer;
  const closed = new Promise((_, reject) => {
    const lost = () => { rpc.close(disconnected.message); reject(disconnected); };
    child.once('error', lost);
    child.once('exit', lost);
    ws.once('error', lost);
    ws.once('close', lost);
    timer = setTimeout(lost, 10000);
  });
  ws.on('message', data => rpc.feed(data + '\n'));
  async function join() {
    await new Promise(resolve => ws.once('open', resolve));
    await initialize(rpc);
    // A metadata read does not load a thread. Never claim one owned elsewhere
    // or steer a reply that another client is still working on.
    const check = r => {
      if (r?.thread?.id !== threadId || r.thread.status?.type !== 'idle') {
        throw new Error('This Codex chat is busy in another client. Wait for its reply to finish, then retry.');
      }
    };
    check(await rpc.request('thread/read', { threadId, includeTurns: false }));
    const resumed = await rpc.request('thread/resume', { threadId, excludeTurns: true });
    check(resumed);
    return resumed;
  }
  try {
    const resumed = await Promise.race([join(), closed]);
    clearTimeout(timer);
    if (signal.aborted) return 130;
    return await Promise.race([run(rpc, resumed), closed]);
  } finally {
    clearTimeout(timer);
    ws.terminate();
    child.kill();
  }
}

module.exports = { resumeOnDaemon };
