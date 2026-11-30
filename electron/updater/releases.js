'use strict';
// Picking the release to offer from GET /repos/{owner}/{repo}/releases.
//
// Channels:
//   'stable'      the highest non-pre-release (GitHub's "Set as a pre-release" unticked and no
//                 semver pre-release part in the tag)
//   'prerelease'  the highest release of any kind, pre-releases included
//   'auto'        (the default) 'stable' as soon as the repository has one stable release,
//                 'prerelease' until then. Every release so far is a pre-release, so without
//                 this nobody on the default setting would ever be offered anything.
// Drafts are never offered. Tags that are not semantic versions are skipped.

const semver = require('./semver');

const CHANNELS = ['auto', 'stable', 'prerelease'];

function isStable(r, v) { return !r.prerelease && v.pre.length === 0; }

/** Releases with a parsed version, drafts and unparseable tags removed. */
function usable(releases) {
  const out = [];
  for (const r of Array.isArray(releases) ? releases : []) {
    if (!r || r.draft) continue;
    const v = semver.parse(r.tag_name);
    if (v) out.push({ release: r, version: v });
  }
  return out;
}

/** 'stable' or 'prerelease' for a channel setting, given what the repository has. */
function effectiveChannel(channel, releases) {
  if (channel === 'stable' || channel === 'prerelease') return channel;
  return usable(releases).some(x => isStable(x.release, x.version)) ? 'stable' : 'prerelease';
}

/**
 * The newest release on the channel, and whether it is newer than current.
 * @returns {{ channel: string, latest: { release: object, version: string } | null, newer: boolean }}
 */
function pickRelease(releases, { channel = 'auto', current }) {
  const eff = effectiveChannel(channel, releases);
  let best = null;
  for (const x of usable(releases)) {
    if (eff === 'stable' && !isStable(x.release, x.version)) continue;
    if (!best || semver.compare(x.version, best.version) > 0) best = x;
  }
  if (!best) return { channel: eff, latest: null, newer: false };
  const cur = semver.parse(current);
  const newer = !!cur && semver.compare(best.version, cur) > 0;
  return { channel: eff, latest: { release: best.release, version: best.version.raw }, newer };
}

module.exports = { CHANNELS, effectiveChannel, pickRelease };
