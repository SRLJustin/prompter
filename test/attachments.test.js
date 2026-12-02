'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const att = require('../src/server/attachments');
const { settingArgs } = require('../src/server/providers/claude/args');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-att-'));

test('safeName strips separators and names unnamed pastes by type', () => {
  assert.strictEqual(att.safeName('../../etc/passwd', ''), 'passwd');
  assert.strictEqual(att.safeName('a:b?.png', 'image/png'), 'a_b_.png');
  assert.strictEqual(att.safeName('', 'image/png'), 'pasted.png');
  assert.strictEqual(att.safeName('', 'image/jpeg'), 'pasted.jpg');
});

test('save writes bytes or copies a file into the attachments folder', async () => {
  const d = tmp();
  const a = await att.save(d, { name: 'shot.png', type: 'image/png', bytes: new Uint8Array([1, 2, 3]) });
  assert.ok(a.path.startsWith(att.root(d) + path.sep));
  assert.strictEqual(a.name, 'shot.png');
  assert.deepStrictEqual([...fs.readFileSync(a.path)], [1, 2, 3]);
  const src = path.join(d, 'clip.mp4'); fs.writeFileSync(src, 'video');
  const b = await att.save(d, { fromPath: src });
  assert.strictEqual(fs.readFileSync(b.path, 'utf8'), 'video');
  await assert.rejects(att.save(d, { bytes: new Uint8Array() }), /empty/);
  await assert.rejects(att.save(d, { fromPath: d }), /only files/);
});

test('preview serves only images inside the attachments folder', async () => {
  const d = tmp();
  const a = await att.save(d, { name: 'x.png', bytes: new Uint8Array([9]) });
  assert.strictEqual((await att.preview(d, a.path)).type, 'image/png');
  const t = await att.save(d, { name: 'x.txt', bytes: new Uint8Array([9]) });
  assert.strictEqual(await att.preview(d, t.path), null);
  await assert.rejects(att.preview(d, path.join(d, 'outside.png')), /not an attachment/);
  await assert.rejects(att.preview(d, path.join(att.root(d), '..', 'x.png')), /not an attachment/);
});

test('attachDirsFor adds the folder only when the message refers to it', async () => {
  const d = tmp();
  const a = await att.save(d, { name: 'x.png', bytes: new Uint8Array([9]) });
  assert.deepStrictEqual(att.attachDirsFor(d, 'hello'), []);
  assert.deepStrictEqual(att.attachDirsFor(d, `see [image-1]\n[image-1]: ${a.path}`), [att.root(d)]);
});

test('settingArgs passes server-chosen add-dirs', async () => {
  const d = tmp();
  const { args } = await settingArgs({}, { addDirs: [d, 'relative'] });
  assert.deepStrictEqual(args.filter(x => x === '--add-dir').length, 1);
  assert.strictEqual(args[args.indexOf('--add-dir') + 1], d);
});

test('mediaPreview reads only media files, from absolute, ~ or session-relative paths', async () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'gen.png'), Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(path.join(d, 'clip.mp4'), 'v');
  fs.writeFileSync(path.join(d, 'secret.txt'), 's');
  assert.strictEqual((await att.mediaPreview(path.join(d, 'gen.png'))).type, 'image/png');
  assert.strictEqual((await att.mediaPreview('clip.mp4', d)).type, 'video/mp4');
  assert.strictEqual((await att.mediaPreview('file://' + path.join(d, 'gen.png'))).path, path.join(d, 'gen.png'));
  assert.strictEqual(await att.mediaPreview(path.join(d, 'secret.txt')), null, 'never anything but media');
  assert.strictEqual(await att.mediaPreview('gen.png'), null, 'relative needs a session folder');
  assert.strictEqual(await att.mediaPreview(path.join(d, 'missing.png')), null);
});
