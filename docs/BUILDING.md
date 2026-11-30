# Building and releasing Prompter

Prompter is built exactly the way RoeLite's installer (`installer-src`) is built. The workflows, runner
labels, caching, artifact names, release flow and Windows signing are ported from it. Only what has to
differ is changed: the app name and IDs, the release target, and the RoeLite-only steps that Prompter
has no equivalent for (listed at the end). Signing is covered in [SIGNING.md](SIGNING.md).

| Platform | Tool | Release asset | Signing |
| --- | --- | --- | --- |
| Windows x64, arm64 | Electron Forge, Squirrel maker | `PrompterInstaller.exe`, `PrompterInstaller-arm64.exe` | EV Authenticode (same certificate and Cloud KMS key as RoeLite) |
| macOS x64, arm64 | Electron Forge, DMG maker | `PrompterInstaller.dmg`, `PrompterInstaller-arm64.dmg` | None. Ad-hoc signature only, not notarized. |
| Linux x64, arm64 | electron-builder (AppImage static runtime toolset 1.0.2) | `PrompterInstaller[-arm64].AppImage` / `.deb` / `.rpm` | None |

Every release also carries `sha256sums.txt`.

## Workflows

| Workflow | Trigger | What it does |
| --- | --- | --- |
| `build-all.yml` | manual (**prerelease** ticked by default) | `lint` (syntax check + unit tests) and `preflight` (version, refuses to overwrite a published release) run side by side. Then `build-windows`, `build-macos` and `build-linux` (two arches each). `package` requires all ten installers plus each Windows arch's Squirrel feed (`squirrel-<arch>-RELEASES`, `squirrel-<arch>-*-full.nupkg`, used by the in-app updater, see [UPDATES.md](UPDATES.md)), writes `sha256sums.txt` and publishes them as a **pre-release** for the `package.json` version. `cleanup-artifacts` deletes the intermediate artifacts. With **prerelease** unticked, the bundle is attached to the run instead (or, if a draft/pre-release for that version already exists, its assets are replaced). |
| `build-exe.yml`, `build-dmg.yml`, `build-linux.yml` | manual | One platform only, unsigned, with a checksummed bundle attached to the run. Nothing is published. |
| `prune-releases.yml` | daily, manual | Deletes the assets of published releases older than the newest 3. It keeps the releases, notes and tags, refuses to run if the newest release is incomplete, and previews only (dry run) on a manual run by default. |

To release: bump `version` in `package.json`, commit to `main`, and run **Build All Installers**.
The pre-release is public but is not offered as "latest". To release it to everyone, untick
**Set as a pre-release** on GitHub. Windows signing only works for refs that the Google Cloud
provider accepts, so dispatch from `main` (see [SIGNING.md](SIGNING.md)).

### node-pty

node-pty is the terminal's native module. It runs outside `app.asar`, in `app.asar.unpacked`
(forge `asar.unpack`, electron-builder `asarUnpack`), because a `.node` file and node-pty's
helpers cannot load from inside an asar. Each target is built on a native runner for its own
architecture:

- **Windows and macOS** use node-pty's per-arch N-API prebuilds. `scripts/rebuild-native.js` skips
  compiling there. Forge's `afterPrune` (`scripts/packaging/prune.js`) drops the binaries for other
  targets.
- **Linux** has no prebuilds. `npm ci`'s postinstall compiles node-pty against Electron on each
  runner, which is why the Linux jobs install `build-essential` and `python3`.

After packaging, every job runs `scripts/verify-package.js`. It checks the asar contents, checks
that every unpacked native binary matches the target CPU, checks the Electron fuses, and checks
that no credentials or keys were packed. The full build then runs `scripts/smoke-packaged.js`,
which launches the app, opens a terminal and loads a page in the browser pane.

## Runners

The labels are the same as installer-src's:

| Job | Runner |
| --- | --- |
| lint, preflight, package, cleanup, prune | `[self-hosted, linux-build]` |
| Windows x64 | `[self-hosted, win-build]` |
| Windows arm64 | `windows-11-vs2026-arm` (GitHub-hosted; `windows-11-arm` in `build-exe.yml`, as in installer-src) |
| macOS x64 | `macos-15-intel` (GitHub-hosted) by default. Set `PROMPTER_MAC_X64_SELFHOSTED=1` to use installer-src's `["self-hosted", "macOS", "X64"]` (`macOS` in `build-dmg.yml`). |
| macOS arm64 | `macos-15` |
| Linux x64 | `[self-hosted, linux-build]` |
| Linux arm64 | `ubuntu-24.04-arm` |

**Runners registered to roe69/prompter:** `portainer-prompter` (`[self-hosted, linux-build]`) and
`win-prompter` (`[self-hosted, win-build]`). installer-src's runners belong to the RoeLite69 organization,
and an organization runner cannot serve a repository under the personal account roe69. Without a matching
runner, a job stays queued and never fails. Two cases follow from this:

- **Linux x64** uses `[self-hosted, linux-build]`. Our runners are registered without GitHub's default
  labels (no `Linux`/`X64`), so a job asking for `["self-hosted", "Linux", "X64"]` would never start here.
- **GitHub-hosted jobs** (arm64 and macOS) bill the repository owner's account. If GitHub reports "recent
  account payments have failed or your spending limit needs to be increased", those jobs never start;
  fix billing for the owner account (Settings -> Billing & plans). The matrix has `fail-fast: false`, so
  the self-hosted Windows x64 and Linux x64 builds still finish, but no release is published until every
  platform builds.
- **macOS x64** has no self-hosted runner for this repo. installer-src's Intel Mac mini is an
  organization runner, and Remote Login is off on it, so it cannot be registered here yet. The job therefore
  defaults to GitHub's `macos-15-intel`. After a Mac mini runner is registered to `roe69/prompter`, set the
  repository variable `PROMPTER_MAC_X64_SELFHOSTED` to `1` to switch the job to
  `["self-hosted", "macOS", "X64"]`.

If the self-hosted runners are offline, set `PROMPTER_HOSTED_RUNNERS` to `1`. Every self-hosted label is then
replaced with a GitHub-hosted image (`ubuntu-24.04` or `windows-latest`).

The self-hosted jobs keep `node_modules` between runs. They skip `npm ci` when
`node_modules/.prompter-lock-hash` matches `scripts/lock-hash.js`, which hashes the lockfile
without the app version. They sweep `out/`, `dist/` and `staging/` before and after each build.
GitHub-hosted jobs use `actions/cache` with the same key instead.

## Repository variables and secrets

Set these under **Settings > Secrets and variables > Actions**. Names only. Never commit the values.

| Kind | Name | Default | Purpose |
| --- | --- | --- | --- |
| Variable | `PROMPTER_HOSTED_RUNNERS` | unset | `1` runs everything on GitHub-hosted runners (see above). |
| Variable | `PROMPTER_MAC_X64_SELFHOSTED` | unset | `1` builds macOS x64 on `["self-hosted", "macOS", "X64"]` instead of `macos-15-intel`. Set it only when such a runner is registered to this repository. |
| Variable | `PROMPTER_RELEASE_REPO` | this repository | `owner/name` of the repository releases are published into. installer-src publishes into a separate repository; this is the same mechanism. |
| Secret | `PROMPTER_RELEASE_TOKEN` | the job's `GITHUB_TOKEN` | A token with Contents read/write on `PROMPTER_RELEASE_REPO`. Required only when that is another repository. (This is installer-src's `INSTALLER_RELEASE_TOKEN`.) |
| Variable | `PROMPTER_CODESIGN` | signing on | `0` builds Windows unsigned in `build-all.yml`, until Google Cloud accepts this repository ([SIGNING.md](SIGNING.md)). |
| Variable | `GCP_WORKLOAD_IDENTITY_PROVIDER` | Prompter's own provider (`prompter`) | Overrides the workload identity provider used for signing ([SIGNING.md](SIGNING.md)). |
| Variable | `PROMPTER_SMOKE_OPTIONAL` | unset | `1` keeps a failing packaged-app smoke test from failing the build. |
| Variable | `PROMPTER_KEEP_RELEASES` | `3` | How many published releases `prune-releases.yml` keeps whole on its scheduled run. |
| Variable | `PROMPTER_ICON_URL` | this repo's raw `build/icons/icon.ico` | Public URL of the `.ico` that Squirrel downloads at install time for Add/Remove Programs. While the repo is private, that download fails silently and no icon is shown, so point this at a public copy. |

## Building locally (always unsigned)

Signing only happens when `PROMPTER_CODESIGN=1` and the signing tools from CI are present, so a plain
build on your own machine is unsigned:

```sh
npm ci
npm run make:win:x64        # on Windows -> out/make/squirrel.windows/x64/PrompterInstaller.exe
npm run make:mac:arm64      # on macOS   -> out/make/PrompterInstaller-arm64.dmg (ad-hoc signed only)
npm run build:linux:x64     # on Linux   -> dist/PrompterInstaller-x64.AppImage, .deb, .rpm (rpm needs rpmbuild)
npm run package:linux:x64   # Linux app folder only -> dist/linux-unpacked/
```

Check a build:

```sh
node scripts/verify-package.js dist/linux-unpacked --platform linux --arch x64
node scripts/smoke-packaged.js dist/linux-unpacked/prompter
```

Build each architecture on a machine of that architecture.

The icons in `build/` are generated from `src/web/icon.svg` and committed. After you change the SVG,
run `npm run icons` to regenerate them.

## Linux sandbox

The Linux executable is a small wrapper (`scripts/electron-builder-afterpack.js`). It starts the real
binary (`prompter.bin`) with Chromium's sandbox, and adds `--no-sandbox` only when the system cannot
provide a sandbox. That happens when AppArmor restricts unprivileged user namespaces (Ubuntu 23.10 and
later) and no setuid-root `chrome-sandbox` is available. AppImages never have a setuid `chrome-sandbox`.
Set `PROMPTER_NO_SANDBOX=1` or `0` to force the choice. Unlike installer-src, Prompter does not pass a
blanket `--no-sandbox`, because its browser pane loads arbitrary web pages.

## Kept from installer-src

These parts are the same as installer-src's: the job layout and `needs`, runner labels, `actions/*`,
`softprops/action-gh-release@v3`, `geekyeggo/delete-artifact@v6` and `google-github-actions/auth@v3`
versions, lockfile-hash caching, self-hosted workspace sweeps, the parallel AppImage/deb/rpm
compression from one prepackaged tree, the DMG mount check, the ten-asset completeness gate, the
draft/pre-release sync and publish, the release pruning guard, the Squirrel "Open Setup Log" patch
(`scripts/patch-squirrel-setup-log.js`) with the re-sign after it, and the whole Windows signing chain.

## Dropped from installer-src (RoeLite-only)

- The code-only release path: preflight's bundle fingerprint (`scripts/bundleFingerprint.js`), reusing
  the previous release's installers, and the `force_full_rebuild` input.
- Hot updates: `scripts/pack-hot-payload.js`, `scripts/sign-hot-manifest.js`, `app-manifest.json`, the
  `*.asar.enc` payloads and the `simulate_runtime_change` input.
- The Ed25519 signature on the checksum file (`scripts/sign-checksums.js`, `sha256sums.txt.sig`) and
  `scripts/assert-no-secrets.js`. Both exist because of the committed hot-payload key. Prompter has no
  such key, and `verify-package.js` already rejects keys and credentials in the package.
- Obfuscation and asarmor (`scripts/obfuscate.js`, `scripts/protect-asar.js`) and per-target Electron
  overrides (`scripts/electronTargets.js`).
- The jxa-helper (CEF) jobs and their `jxa_only`, `force_jxa` and `jxa_platforms` inputs, and the
  helper identity.
- ESLint and Prettier. Prompter has neither, so `lint` runs `npm run check` and `npm test` instead.
- The macOS zip maker was removed so that the makers match installer-src (Squirrel and DMG only).
