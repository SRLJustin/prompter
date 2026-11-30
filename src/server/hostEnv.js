'use strict';
// Environment cleanup shared by every child process (agent CLI runs and plain shells).
//
// An AppImage's AppRun prepends its own mount point ($APPDIR) to PATH, LD_LIBRARY_PATH,
// XDG_DATA_DIRS and GSETTINGS_SCHEMA_DIR before starting Prompter. Those entries point into a
// read-only mount that disappears when Prompter quits, and LD_LIBRARY_PATH in particular can make
// the user's own tools load the wrong libraries. Children should see the environment the user
// launched Prompter with, so the AppImage's additions are removed here.

const PATH_VARS = ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR'];
const APPIMAGE_VARS = ['APPDIR', 'APPIMAGE', 'ARGV0', 'OWD'];

/** Remove an AppImage's own entries from `env` (mutates and returns it). No-op outside an AppImage. */
function stripAppImageEnv(env) {
  const appdir = env.APPDIR;
  if (!appdir || !env.APPIMAGE) return env;
  const root = appdir.replace(/\/+$/, '');
  const inside = p => p === root || p.startsWith(root + '/');
  for (const k of PATH_VARS) {
    if (env[k] == null) continue;
    const kept = String(env[k]).split(':').filter(p => p && !inside(p));
    if (kept.length) env[k] = kept.join(':'); else delete env[k];
  }
  for (const k of APPIMAGE_VARS) delete env[k];
  return env;
}

module.exports = { stripAppImageEnv };
