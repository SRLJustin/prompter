'use strict';
// Picking the release to offer from GET /repos/{owner}/{repo}/releases.
//
// Channels (Settings > Updates > Update channel):
//   'latest'      the highest non-pre-release: GitHub's "Set as a pre-release" unticked and no
//                 semver pre-release part in the tag. The release workflow publishes these from
//                 version tags (v1.2.3) and manual "release" dispatches, and a pre-release
//                 becomes one when it is edited into the latest release on GitHub.
//   'prerelease'  the highest release of any kind, pre-releases included. The release workflow
//                 publishes these on demand as plain versions (v1.2.4, "Set as a pre-release"
//                 ticked), so this channel carries the newest build.
// Older settings files may hold 'stable' or 'auto'; both read as 'latest' (normalizeChannel).
// Drafts are never offered. Tags that are not semantic versions are skipped.

const semver = require('./semver');

const CHANNELS = ['latest', 'prerelease'];
const DEFAULT_CHANNEL = 'latest';

/** A stored or requested channel value as one of CHANNELS. */
function normalizeChannel(c) {
  if (c === 'prerelease') return 'prerelease';
  return DEFAULT_CHANNEL; // 'latest', and the retired 'stable' / 'auto'
}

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

/**
 * The newest release on the channel, and whether it is newer than current.
 * @returns {{ channel: string, latest: { release: object, version: string } | null, newer: boolean }}
 */
function pickRelease(releases, { channel = DEFAULT_CHANNEL, current }) {
  const eff = normalizeChannel(channel);
  let best = null;
  for (const x of usable(releases)) {
    if (eff === 'latest' && !isStable(x.release, x.version)) continue;
    if (!best || semver.compare(x.version, best.version) > 0) best = x;
  }
  if (!best) return { channel: eff, latest: null, newer: false };
  const cur = semver.parse(current);
  const newer = !!cur && semver.compare(best.version, cur) > 0;
  return { channel: eff, latest: { release: best.release, version: best.version.raw }, newer };
}

module.exports = { CHANNELS, DEFAULT_CHANNEL, normalizeChannel, pickRelease };
