'use strict';
// The renderer's serialized menu items are validated before they become a native menu.
const test = require('node:test');
const assert = require('node:assert');
const { toTemplate, accelerator } = require('../electron/contextMenu');

test('serialized items become a clean template; invalid parts are dropped', () => {
  const picked = [];
  const tpl = toTemplate([
    { type: 'separator' },
    { id: 'a', label: 'Copy', accel: 'Mod+C' },
    { type: 'separator' }, { type: 'separator' },
    { id: 'b', label: 'Bad accel', accel: 'Mod+<script>' },
    { id: 'c', type: 'checkbox', label: 'Wrap', checked: true },
    { id: 'd', type: 'weird', label: 'Normalised' },
    { label: '' }, null, 'x',
    { id: 'e', label: 'Empty submenu', submenu: [] },
    { id: 'f', label: 'More', submenu: [{ id: 'f1', label: 'Inner', enabled: false }] },
    { type: 'separator' },
  ], id => picked.push(id));
  assert.deepStrictEqual(tpl.map(t => t.label || t.type), ['Copy', 'separator', 'Bad accel', 'Wrap', 'Normalised', 'More']);
  assert.strictEqual(tpl[0].accelerator, 'CmdOrCtrl+C');
  assert.strictEqual(tpl[0].registerAccelerator, false);
  assert.strictEqual(tpl[2].accelerator, undefined);
  assert.strictEqual(tpl[3].checked, true);
  assert.strictEqual(tpl[4].type, 'normal');
  assert.strictEqual(tpl[5].submenu[0].enabled, false);
  tpl[0].click(); tpl[5].submenu[0].click();
  assert.deepStrictEqual(picked, ['a', 'f1']);
});

test('depth and size are capped', () => {
  let deep = [{ id: 'x', label: 'leaf' }];
  for (let i = 0; i < 6; i++) deep = [{ id: 'n' + i, label: 'n' + i, submenu: deep }];
  const tpl = toTemplate(deep, () => {});
  let d = 0, cur = tpl; while (cur && cur[0] && cur[0].submenu) { d++; cur = cur[0].submenu; }
  assert.ok(d <= 3);
  assert.strictEqual(toTemplate(new Array(500).fill({ id: 'a', label: 'a' }), () => {}).length, 80);
  assert.strictEqual(accelerator('Shift+Delete'), 'Shift+Delete');
  assert.strictEqual(accelerator(42), undefined);
});
