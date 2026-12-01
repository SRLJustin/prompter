'use strict';
// Which release asset belongs to this install. The names are exactly the ones the release
// workflow (.github/workflows/build-all.yml, `package` job) publishes:
//
//   Windows  PrompterInstaller.exe        PrompterInstaller-arm64.exe        (Squirrel Setup)
//            squirrel-x64-RELEASES         squirrel-arm64-RELEASES            (Squirrel feed)
//            squirrel-x64-<name>-full.nupkg squirrel-arm64-<name>-full.nupkg
//   macOS    PrompterInstaller.dmg        PrompterInstaller-arm64.dmg
//   Linux    PrompterInstaller.AppImage   PrompterInstaller-arm64.AppImage
//            PrompterInstaller.deb        PrompterInstaller-arm64.deb
//            PrompterInstaller.rpm        PrompterInstaller-arm64.rpm
//            PrompterInstaller.tar.gz     PrompterInstaller-arm64.tar.gz     (unpacked tree)
//   all      sha256sums.txt
//
// x64 carries no suffix, arm64 carries "-arm64". Other architectures get no updates.

const CHECKSUM_ASSET = 'sha256sums.txt';
const LINUX_EXT = { appimage: 'AppImage', deb: 'deb', rpm: 'rpm', tarball: 'tar.gz' };
const stripBom = s => (s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s);

function archSuffix(arch) {
  if (arch === 'x64') return '';
  if (arch === 'arm64') return '-arm64';
  return null;
}

/**
 * The installer asset name for a platform/arch/install kind, or null when there is none.
 * kind matters on Linux only: 'appimage' | 'deb' | 'rpm' | 'tarball'.
 */
function installerAssetName(platform, arch, kind) {
  const s = archSuffix(arch);
  if (s === null) return null;
  if (platform === 'win32') return `PrompterInstaller${s}.exe`;
  if (platform === 'darwin') return `PrompterInstaller${s}.dmg`;
  if (platform === 'linux') return LINUX_EXT[kind] ? `PrompterInstaller${s}.${LINUX_EXT[kind]}` : null;
  return null;
}

/** Release asset names for Squirrel's own feed files: Forge writes RELEASES and the nupkg per arch. */
function squirrelAssetName(arch, file) {
  if (archSuffix(arch) === null) return null;
  return `squirrel-${arch}-${file}`;
}

/**
 * Squirrel's RELEASES file: "<SHA1> <file name> <size>" per line (a BOM is possible).
 * @returns {{ sha1: string, file: string, size: number }[]}
 */
function parseSquirrelReleases(text) {
  const out = [];
  for (const raw of stripBom(String(text || '')).split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{40})\s+([A-Za-z0-9._+-]+\.nupkg)\s+(\d+)\s*$/.exec(raw.trim());
    if (m) out.push({ sha1: m[1].toUpperCase(), file: m[2], size: Number(m[3]) });
  }
  return out;
}

/** The one full package a local Squirrel feed should offer (the last "-full.nupkg" listed). */
function pickSquirrelFull(entries) {
  const full = entries.filter(e => /-full\.nupkg$/i.test(e.file));
  return full.length ? full[full.length - 1] : null;
}

/**
 * The assets this install needs from a release.
 * @param {{ assets: { id: number, name: string, size: number }[] }} release
 * @param {{ platform: string, arch: string, kind?: string }} target
 * @returns {{ installer: object|null, checksum: object|null, squirrelReleases: object|null, missing: string[] }}
 */
function selectAssets(release, { platform, arch, kind }) {
  const byName = new Map((release && Array.isArray(release.assets) ? release.assets : []).map(a => [a.name, a]));
  const want = installerAssetName(platform, arch, kind);
  const installer = want ? byName.get(want) || null : null;
  const checksum = byName.get(CHECKSUM_ASSET) || null;
  const squirrelReleases = platform === 'win32' ? byName.get(squirrelAssetName(arch, 'RELEASES')) || null : null;
  const missing = [];
  if (want && !installer) missing.push(want);
  if (!checksum) missing.push(CHECKSUM_ASSET);
  return { installer, checksum, squirrelReleases, missing, wanted: want };
}

/** The asset by exact name, or null. */
function assetByName(release, name) {
  return (release && Array.isArray(release.assets) ? release.assets : []).find(a => a.name === name) || null;
}

module.exports = { CHECKSUM_ASSET, archSuffix, installerAssetName, squirrelAssetName, parseSquirrelReleases, pickSquirrelFull, selectAssets, assetByName };
