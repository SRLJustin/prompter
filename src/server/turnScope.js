'use strict';
// A cgroup of its own for every chat turn (Linux with a systemd user manager).
//
// Without it a turn's CLI, everything it starts and every page it writes to a RAM-backed /tmp are
// counted against Prompter's own scope. systemd-oomd ends whole cgroups, picking the one with the
// most memory and reclaim activity: one heavy turn then took Prompter and every other chat's
// turn with it. In a scope of its own the turn that uses the memory is the one that is ended.
//
// `systemd-run --scope` registers the scope and then becomes the command: same pid, same process
// group, same stdio, so nothing else about a run changes.

const { spawnSync } = require('child_process');

let usable = null;
function probe() {
  if (process.platform !== 'linux' || process.env.PROMPTER_NO_TURN_SCOPE) return false;
  try {
    const r = spawnSync('systemd-run', ['--user', '--scope', '--collect', '--quiet', 'true'], { stdio: 'ignore', timeout: 3000 });
    return r.status === 0;
  } catch { return false; }
}

/** The command that runs `file args` in the scope `prompter-turn-<runId>`, or the command itself where that cannot be done. */
function inScope(file, args, runId, can = null) {
  if (can == null) { if (usable == null) usable = probe(); can = usable; }
  if (!can) return { file, args };
  return { file: 'systemd-run', args: ['--user', '--scope', '--collect', '--quiet', `--unit=prompter-turn-${runId}`, '--', file, ...args] };
}

module.exports = { inScope };
