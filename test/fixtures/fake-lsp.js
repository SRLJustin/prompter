'use strict';
// A stand-in language server for test/code-service.test.js: answers `initialize`, echoes any other
// request's method back as its result, and exits on `exit`.
// Not a test file: `node --test` picks up every .js file under test/ and runs it; without
// --serve this one exits at once.
if (!process.argv.includes('--serve')) process.exit(0);
let buf = Buffer.alloc(0);
const send = m => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write(`Content-Length: ${b.length}\r\n\r\n`); process.stdout.write(b); };
process.stdin.on('data', d => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const h = buf.indexOf('\r\n\r\n'); if (h < 0) return;
    const len = Number(/content-length:\s*(\d+)/i.exec(buf.toString('ascii', 0, h))[1]);
    if (buf.length < h + 4 + len) return;
    const msg = JSON.parse(buf.toString('utf8', h + 4, h + 4 + len)); buf = buf.subarray(h + 4 + len);
    if (msg.method === 'exit') process.exit(0);
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true }, serverInfo: { name: 'fake' } } });
    else if (msg.id != null) send({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.method, cwd: process.cwd() } });
  }
});
process.stdin.on('end', () => process.exit(0));
