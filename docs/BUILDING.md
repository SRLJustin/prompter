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
| `build-all.yml` | manual (Run workflow: channel `prerelease`, `release` or `none`), push of a `v*` tag | `lint` (syntax check + unit tests) and `preflight` (channel, version and tag; refuses to overwrite a published release) run side by side. Then `build-windows`, `build-macos` and `build-linux` (two arches each), each built as the release's version. `package` requires all twelve installers (including the Linux `.tar.gz` trees) plus each Windows arch's Squirrel feed (`squirrel-<arch>-RELEASES`, `squirrel-<arch>-*-full.nupkg`, used by the in-app updater, see [UPDATES.md](UPDATES.md)), writes `sha256sums.txt` and publishes. A manual run (channel `prerelease`) publishes the **pre-release** `v<next>`: the `version` input, or else the latest release's next patch. It is set up as a full release with only **Set as a pre-release** ticked, so releasing it is unticking that and ticking **Set as the latest release** on GitHub. A `v<version>` tag (or channel `release`) publishes the **release** `v<version>`, marked latest. With channel `none` the bundle is attached to the run instead. After a publish, `prune-releases` runs `prune-releases.yml` (below) with the just-published pre-release pinned. `cleanup-artifacts` deletes the intermediate artifacts. |
| `build-exe.yml`, `build-dmg.yml`, `build-linux.yml` | manual | One platform only, unsigned, with a checksummed bundle attached to the run. Nothing is published. |
| `prune-releases.yml` | called by `build-all.yml` after it publishes, `release: published`, daily, manual | Retention. Only **one pre-release** exists at a time: every other published pre-release is deleted, release **and** tag (the one `build-all.yml` just published is always the one kept; otherwise the highest by version). The newest 3 published releases (by version) keep everything; older ones keep their release entry, notes and tag but lose all their assets. Drafts are never touched. It refuses to strip assets if the newest release is incomplete, and previews only (dry run) on a manual run by default. |

Pushes to `main` build nothing. To publish a pre-release (offered to the in-app **Prerelease** update
channel), run **Build All Installers** from the Actions tab (channel `prerelease`, the default) or
`gh workflow run build-all.yml -f channel=prerelease`.
To release to everyone: set `version` in `package.json` (plain `x.y.z`), commit to `main`, then
push the tag: `git tag v<version> && git push origin v<version>` (or run **Build All Installers**
with channel `release`). Windows signing only works for refs that the Google Cloud provider
accepts: `main` and `v*` tags (see [SIGNING.md](SIGNING.md)).

### node-pty

node-pty is the terminal's native module. It runs outside `app.asar`, in `app.asar.unpacked`
(forge `asar.unpack`, electron-builder `asarUnpack`), because a `.node` file and node-pty's
helpers cannot load from inside an asar. Each target is built on a native runner for its own
architecture:

- **macOS** builds also compile `native/mcp-relay.c` (the `prompter-mcp` stdio bridge) for the package's arch in forge's `prePackage` hook, so they need a C compiler (`cc`, from the Xcode Command Line Tools).
- **Windows and macOS** use node-pty's per-arch N-API prebuilds. `scripts/rebuild-native.js` skips
  compiling there. Forge's `afterPrune` (`scripts/packaging/prune.js`) drops the binaries for other
  targets.
- **Linux** has no prebuilds. `npm ci`'s postinstall compiles node-pty against Electron on each
  runner, which is why the Linux jobs install `build-essential` and `python3`.

After packaging, every job runs `scripts/verify-package.js`. It checks the asar contents, checks
that every unpacked native binary matches the target CPU, checks the Electron fuses, and checks
that no credentials or keys were packed. The full build then runs `scripts/smoke-packaged.js`,
which launches the app and checks that the UI loads, IPC answers, a terminal prints, the browser
pane loads a page, and the MCP server works over its socket and through a `--mcp` bridge process.

## Runners

The repository is public, so GitHub-hosted runners cost nothing. Everything runs on them except
the Windows x64 build, which EV-signs on our self-hosted signer:

| Job | Runner |
| --- | --- |
| lint, preflight, package, cleanup, prune | `ubuntu-24.04` (`[self-hosted, linux-build]` with `PROMPTER_SELFHOSTED_LINUX=1`) |
| Windows x64 | `[self-hosted, win-build]` (`windows-latest` with `PROMPTER_HOSTED_RUNNERS=1`) |
| Windows arm64 | `windows-11-vs2026-arm` (`windows-11-arm` in `build-exe.yml`, as in installer-src) |
| macOS x64 | `macos-15-intel` (`[self-hosted, mac-arm-build]` with `PROMPTER_SELFHOSTED_MAC=1`) |
| macOS arm64 | `macos-15` (`[self-hosted, mac-arm-build]` with `PROMPTER_SELFHOSTED_MAC=1`) |
| Linux x64 | `ubuntu-24.04` (`[self-hosted, linux-build]` with `PROMPTER_SELFHOSTED_LINUX=1`) |
| Linux arm64 | `ubuntu-24.04-arm` (`[self-hosted, linux-build-arm]` with `PROMPTER_SELFHOSTED_LINUX_ARM=1`) |

`PROMPTER_HOSTED_RUNNERS=1` overrides `PROMPTER_SELFHOSTED_MAC` and `PROMPTER_SELFHOSTED_LINUX_ARM`
and puts those three back on GitHub's images.

`PROMPTER_SELFHOSTED_MAC=1` moves both macOS legs to the Mac mini. Its runners are background
services of a non-admin user with no window server, so the packaged-app smoke test cannot take a
screenshot there ("Current display surface not available for capture"). Running the app in the
VM's logged-in session instead does not work either: the app blocks on a modal Keychain dialog
for the runner user, and macOS adds screen-recording prompts. So on those legs only,
`build-all.yml` sets `PROMPTER_SMOKE_NO_DISPLAY=1` and `scripts/smoke-packaged.js` lets the two
screenshot checks (`browser_screenshot`, `app_screenshot`) fail with exactly that display error.
Every other check still runs and must pass (the screenshot failure no longer aborts the MCP
sequence, so the terminal, notify, `app_state`, `app_dom` and stdio-bridge checks are covered).
Any other screenshot error still fails. Screenshots stay fully tested on GitHub's macOS images
and on Linux (xvfb) and Windows. `build-dmg.yml`, which has no smoke test, also builds on them.

**Self-hosted runners and a public repository.** No workflow has a `pull_request` or
`pull_request_target` trigger, so a fork's pull request runs nothing here. `build-all.yml` starts
only from `v*` tags and manual dispatches, which need write access (the owner
only), and the Windows build job also requires `github.actor` and `github.triggering_actor` to
be `roe69`. The build therefore runs only the owner's own code on the signer, so one runner for
build and signing is acceptable. If outside collaborators ever get write access, split the
build onto a sandboxed runner as roesnip does (`house/windows/runner/setup-runner-sandboxed.ps1`).

**Runners registered to roe69/prompter:** `win-prompter` (`[self-hosted, win-build]`),
`portainer-prompter` (`[self-hosted, linux-build]`), now only used with
`PROMPTER_SELFHOSTED_LINUX=1`, and on our Apple silicon Mac mini `macarm-prompter-1` and `-2`
(`[self-hosted, mac-arm-build]`, a macOS VM that builds x64 under Rosetta 2 and arm64 natively)
used with `PROMPTER_SELFHOSTED_MAC=1`, and `linuxarm-prompter` (`[self-hosted, linux-build-arm]`,
a container in a Linux VM), used with `PROMPTER_SELFHOSTED_LINUX_ARM=1`. Both VMs reach the internet only, not our network. Our runners are registered without GitHub's default labels, so a
job asking for `["self-hosted", "Linux", "X64"]` would never start here. Without a matching
runner, a job stays queued and never fails.

The self-hosted jobs keep `node_modules` between runs. They skip `npm ci` when
`node_modules/.prompter-lock-hash` matches `scripts/lock-hash.js`, which hashes the lockfile
without the app version. They sweep `out/`, `dist/` and `staging/` before and after each build.
GitHub-hosted jobs use `actions/cache` with the same key instead.

## Repository variables and secrets

Set these under **Settings > Secrets and variables > Actions**. Names only. Never commit the values.

| Kind | Name | Default | Purpose |
| --- | --- | --- | --- |
| Variable | `PROMPTER_HOSTED_RUNNERS` | unset | `1` builds Windows x64 on `windows-latest` instead of the self-hosted signer (see above). |
| Variable | `PROMPTER_SELFHOSTED_LINUX` | unset | `1` runs the Linux jobs on `[self-hosted, linux-build]` instead of `ubuntu-24.04`. |
| Variable | `PROMPTER_SELFHOSTED_LINUX_ARM` | `1` | `1` builds Linux arm64 on `[self-hosted, linux-build-arm]` instead of `ubuntu-24.04-arm`. Set it only when such a runner is registered to this repository. |
| Variable | `PROMPTER_SELFHOSTED_MAC` | unset | `1` builds macOS x64 and arm64 on `[self-hosted, mac-arm-build]` instead of GitHub's images. See the smoke-test note above before setting it. |
| Variable | `PROMPTER_CODESIGN` | signing on | `0` builds Windows unsigned in `build-all.yml`, until Google Cloud accepts this repository ([SIGNING.md](SIGNING.md)). |
| Variable | `GCP_WORKLOAD_IDENTITY_PROVIDER` | Prompter's own provider (`prompter`) | Overrides the workload identity provider used for signing ([SIGNING.md](SIGNING.md)). |
| Variable | `PROMPTER_SMOKE_OPTIONAL` | unset | `1` keeps a failing packaged-app smoke test from failing the build. |
| Variable | `PROMPTER_KEEP_RELEASES` | `3` | How many published releases `prune-releases.yml` keeps whole (older ones lose their assets). |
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
