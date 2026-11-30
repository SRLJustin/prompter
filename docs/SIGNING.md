# Building, signing and releasing Prompter

Prompter is built the same way as RoeLite's installer:

| Platform | Tool | Installers | Signing |
| --- | --- | --- | --- |
| Windows x64, arm64 | Electron Forge, Squirrel maker | `Prompter-<ver>-win-<arch>-setup.exe` | EV Authenticode with a Cloud KMS HSM key (jsign + Google PKCS#11) |
| macOS x64, arm64 | Electron Forge, DMG and zip makers | `Prompter-<ver>-mac-<arch>.dmg` / `.zip` | Developer ID + hardened runtime, notarized and stapled |
| Linux x64, arm64 | electron-builder | `Prompter-<ver>-linux-<arch>.AppImage` / `.deb` / `.rpm` | none (checksums only) |

Each target is built on a native runner for its architecture, so node-pty (the terminal's
native module) is always built or chosen for the right CPU. Every signing step is optional:
with nothing configured, CI still produces working unsigned installers.

## Workflows

| Workflow | Trigger | What it does |
| --- | --- | --- |
| `build-all.yml` | push a tag `v*`, or run manually | Builds all six targets. A tag push publishes a GitHub Release with every installer and `SHA256SUMS.txt` (a pre-release when the tag has a `-`). A manual run only attaches artifacts to the run, unless you tick **draft_release**, which creates or refreshes a draft release for the `package.json` version. |
| `build-exe.yml`, `build-dmg.yml`, `build-linux.yml` | manual | One platform only, artifacts on the run, no release. |
| `build.yml` | called by the above | The build itself: check, package, verify contents, verify signatures, smoke-test the packaged app, stage. |
| `prune-releases.yml` | release published, weekly, manual | Deletes the installers from published releases older than the newest 3 (keeps the releases, notes and tags). Manual runs are dry runs by default. |

To release: bump `version` in `package.json`, commit, then `git tag v<version> && git push origin v<version>`.
The release job refuses a tag that does not match `package.json`.

## Repository settings for roe69/prompter

Add these under **Settings > Secrets and variables > Actions**. Names only. Never commit the values.

### Windows EV signing (Cloud KMS + jsign)

Windows signing is on only when the variable `PROMPTER_CODESIGN` is `1`. Otherwise Windows builds are unsigned.

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `PROMPTER_CODESIGN` | `1` to sign Windows builds |
| Variable | `GCP_WORKLOAD_IDENTITY_PROVIDER` | Full provider resource name, `projects/<project-number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` |
| Variable | `GCP_SERVICE_ACCOUNT` | Optional. Service account to impersonate. Leave unset for direct workload identity federation (what RoeLite uses). |
| Variable | `GCP_KMS_KEY_RING` | `projects/<project>/locations/<location>/keyRings/<ring>` |
| Variable | `GCP_KMS_KEY_ALIAS` | The KMS key's name inside that ring, which is the PKCS#11 alias jsign signs with |
| Variable | `WINDOWS_CODESIGN_CERT_CHAIN` | PEM certificate chain for that key, leaf first. This is public data, so a variable is fine. |
| Variable | `WINDOWS_CODESIGN_SUBJECT` | Optional. Text the signer certificate's subject must contain, for example the company name. CI then rejects a build signed by anything else. |
| Variable | `WINDOWS_CODESIGN_TSA_URL` | Optional. RFC 3161 timestamp server. Defaults to GlobalSign's. |

No Google credentials are stored. The Windows job exchanges its GitHub OIDC token (`id-token: write`)
for short-lived access through workload identity federation.

#### Google Cloud change needed to reuse RoeLite's key

The existing provider only trusts the `installer-src` repository, so it rejects tokens from
`roe69/prompter`. Pick one of these options:

1. **Separate provider (recommended).** In the same pool, create a provider for this repo:
   ```sh
   gcloud iam workload-identity-pools providers create-oidc prompter \
     --project=<project> --location=global --workload-identity-pool=<pool> \
     --issuer-uri=https://token.actions.githubusercontent.com \
     --attribute-mapping=google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref \
     --attribute-condition="assertion.repository == 'roe69/prompter' && (assertion.ref == 'refs/heads/main' || assertion.ref.startsWith('refs/tags/v'))"
   ```
   Then set `GCP_WORKLOAD_IDENTITY_PROVIDER` to `projects/<project-number>/locations/global/workloadIdentityPools/<pool>/providers/prompter`.
2. **Widen the existing provider.** Add `roe69/prompter` to the existing provider's
   `--attribute-condition`. This option ties the two repositories together.

Whichever provider you use, the repository's principal also needs permission to sign with the key
and to read it:

```sh
gcloud kms keys add-iam-policy-binding <key> --project=<project> --location=<location> --keyring=<ring> \
  --member="principalSet://iam.googleapis.com/projects/<project-number>/locations/global/workloadIdentityPools/<pool>/attribute.repository/roe69/prompter" \
  --role=roles/cloudkms.signer
gcloud kms keys add-iam-policy-binding <key> --project=<project> --location=<location> --keyring=<ring> \
  --member="principalSet://iam.googleapis.com/projects/<project-number>/locations/global/workloadIdentityPools/<pool>/attribute.repository/roe69/prompter" \
  --role=roles/cloudkms.viewer
```

kmsp11 lists the key ring to find the key, which is why it needs `cloudkms.viewer` as well as
`cloudkms.signer`. Grant both on the key ring instead if you want to sign with more than one key.
If you use `GCP_SERVICE_ACCOUNT`, grant both roles to that service account instead, and give the
principalSet above `roles/iam.workloadIdentityUser` on the service account.

The tag condition in option 1 matters: releases build from `refs/tags/v*`, not from `main`.

#### What gets signed

`@electron/windows-sign` signs every `.exe`, `.dll` and `.node` file in the app, including
node-pty's `pty.node` and `conpty.node` and the ConPTY binaries in `app.asar.unpacked`. The Squirrel
maker signs `Update.exe` and the setup stub. `scripts/codesign/sign-windows.js` calls jsign with
`--replace`, an RFC 3161 timestamp and SHA-256. CI then checks every file with `Get-AuthenticodeSignature`.

### macOS signing and notarization

Signing turns on when the secret `MACOS_CERT_P12_BASE64` is set. Without it, the app is
ad-hoc signed. It still runs on Apple silicon, but Gatekeeper asks the user to confirm before
it opens.

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `MACOS_CERT_P12_BASE64` | "Developer ID Application" certificate and private key exported as .p12, base64-encoded (`base64 -i cert.p12`) |
| Secret | `MACOS_CERT_PASSWORD` | Password of that .p12 |
| Variable | `APPLE_SIGNING_IDENTITY` | The identity name, for example `Developer ID Application: Your Name (TEAMID)` |
| Secret | `APPLE_API_KEY_P8` | App Store Connect API key (.p8 file contents) for notarization |
| Secret | `APPLE_API_KEY_ID` | That key's ID |
| Secret | `APPLE_API_ISSUER` | The issuer ID from App Store Connect > Users and Access > Integrations |

The certificate goes into a temporary keychain that is deleted at the end of the job. The macOS
build uses hardened runtime with `build/entitlements.mac.plist`. `@electron/osx-sign` signs every
Mach-O file in the bundle, including node-pty's `pty.node` and `spawn-helper` in `app.asar.unpacked`.
`@electron/notarize` then notarizes and staples the app. Without the three API key secrets, the app
is signed but not notarized, and CI shows a warning.

For a local signed build, use an Apple ID instead of an API key. Set these variables:
`APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`
(see `scripts/codesign/mac.js`).

### Other variables (optional)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PROMPTER_RUNNER_WIN_X64` | `"windows-latest"` | Runner for each target, as a JSON value: a quoted label or a label list such as `["self-hosted","win-build"]`. |
| `PROMPTER_RUNNER_WIN_ARM64` | `"windows-11-arm"` | |
| `PROMPTER_RUNNER_MAC_X64` | `"macos-15-intel"` | |
| `PROMPTER_RUNNER_MAC_ARM64` | `"macos-15"` | |
| `PROMPTER_RUNNER_LINUX_X64` | `"ubuntu-24.04"` | |
| `PROMPTER_RUNNER_LINUX_ARM64` | `"ubuntu-24.04-arm"` | |
| `PROMPTER_SMOKE_OPTIONAL` | unset | `1` keeps a failing packaged-app smoke test from failing the build. |
| `PROMPTER_KEEP_RELEASES` | `3` | How many published releases `prune-releases.yml` leaves untouched. |
| `PROMPTER_ICON_URL` | this repo's raw `build/icons/icon.ico` | Public URL of the `.ico` Squirrel shows in Add/Remove Programs (see below). |

The repo belongs to the personal account roe69, so RoeLite69's organization runners can't pick up
its jobs. A self-hosted runner works only after you register it to this repository.

Squirrel shows an icon in Add/Remove Programs. The installer stores a URL for it and Squirrel
downloads the icon when it installs the app. The URL comes from the `PROMPTER_ICON_URL` repository
variable (or environment variable, for a local build). The default is this repo's
`build/icons/icon.ico` on raw.githubusercontent.com. While the repo is private, that download
fails without an error and no icon is shown, so point the variable at a public copy of the icon.

## Building locally (unsigned)

```sh
npm ci
npm run make:win:x64        # on Windows -> out/make/squirrel.windows/x64/
npm run make:mac:arm64      # on macOS   -> out/make/*.dmg, out/make/zip/darwin/arm64/
npm run build:linux:x64     # on Linux   -> dist/*.AppImage, *.deb, *.rpm (needs rpmbuild for .rpm)
npm run package:linux       # Linux app folder only -> dist/linux-unpacked/
```

Every one of these is unsigned unless you set the environment variables above. To check a build,
run these:

```sh
node scripts/verify-package.js dist/linux-unpacked --platform linux --arch x64   # contents, native arch, no secrets
node scripts/smoke-packaged.js dist/linux-unpacked/prompter                     # launches it and opens a terminal and the browser pane
```

Build each architecture on a machine of that architecture. node-pty is compiled for the host on
Linux, and it uses prebuilt N-API binaries on Windows and macOS.

The icons in `build/` are generated from `src/web/icon.svg` and committed. After you change the
SVG, run `npm run icons` to regenerate them.

## Linux sandbox

The Linux executable is a small wrapper (`scripts/electron-builder-afterpack.js`). It starts the
real binary (`prompter.bin`) with Chromium's sandbox, and adds `--no-sandbox` only when the system
cannot provide a sandbox. That happens when AppArmor restricts unprivileged user namespaces (Ubuntu
23.10 and later) and no setuid-root `chrome-sandbox` is available. AppImages never have a setuid
`chrome-sandbox`. Set `PROMPTER_NO_SANDBOX=1` or `0` to force the choice.
