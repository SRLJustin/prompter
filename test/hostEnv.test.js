'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { stripAppImageEnv } = require('../src/server/hostEnv');

test('AppImage additions are removed from child environments', () => {
  const env = stripAppImageEnv({
    APPDIR: '/tmp/.mount_PrompX1', APPIMAGE: '/home/u/Prompter.AppImage', ARGV0: 'Prompter.AppImage', OWD: '/home/u',
    PATH: '/tmp/.mount_PrompX1:/tmp/.mount_PrompX1/usr/sbin:/usr/local/bin:/usr/bin',
    LD_LIBRARY_PATH: '/tmp/.mount_PrompX1/usr/lib',
    XDG_DATA_DIRS: '/tmp/.mount_PrompX1/usr/share/::/usr/share/gnome:/usr/local/share/:/usr/share/',
    GSETTINGS_SCHEMA_DIR: '/tmp/.mount_PrompX1/usr/share/glib-2.0/schemas',
    HOME: '/home/u', PATHX: '/tmp/.mount_PrompX1',
  });
  assert.deepStrictEqual(env, {
    PATH: '/usr/local/bin:/usr/bin', XDG_DATA_DIRS: '/usr/share/gnome:/usr/local/share/:/usr/share/',
    HOME: '/home/u', PATHX: '/tmp/.mount_PrompX1',
  });
});

test('outside an AppImage the environment is left alone', () => {
  const env = { APPDIR: '/opt/x', PATH: '/opt/x:/usr/bin', LD_LIBRARY_PATH: '/opt/x/lib' };
  assert.deepStrictEqual(stripAppImageEnv({ ...env }), env);
  // A sibling directory that merely shares the prefix is not the AppImage's.
  assert.strictEqual(stripAppImageEnv({ APPDIR: '/tmp/.mount_a', APPIMAGE: '/a', PATH: '/tmp/.mount_ab/bin' }).PATH, '/tmp/.mount_ab/bin');
});
