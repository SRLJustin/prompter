'use strict';
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
// Like app-server proxy, carry WebSocket traffic over stdin and stdout.
const server = require('http').createServer();
const wss = new (require('ws').WebSocketServer)({ server });
wss.on('connection', socket => socket.on('message', line => {
  const m = JSON.parse(line);
  require('fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify({ got: m }) + '\n');
  const send = data => socket.send(JSON.stringify(data));
  const { threadId } = m.params || {};
  if (!m.id) return;
  if (m.method === 'thread/read' || m.method === 'thread/resume') {
    const type = process.env.BUSY_AT === m.method ? 'active' : 'idle';
    send({ id: m.id, result: { thread: { id: threadId, status: { type } } } });
  } else if (m.method === 'turn/start') {
    const turn = { id: 'turn', status: 'completed' };
    send({ id: m.id, result: { turn } });
    send({ method: 'item/completed', params: { threadId: 'other', item: { id: 'x', type: 'agentMessage', text: 'unrelated' } } });
    send({ method: 'item/completed', params: { threadId, item: { id: 'y', type: 'agentMessage', text: 'resumed' } } });
    send({ method: 'turn/completed', params: { threadId, turn } });
  } else send({ id: m.id, result: {} });
}));
server.emit('connection', require('stream').Duplex.from({ readable: process.stdin, writable: process.stdout }));
