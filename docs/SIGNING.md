# Code signing

Prompter's Windows signing is copied from RoeLite's installer (`installer-src`) and uses the same
certificate. macOS builds are intentionally **not** signed and **not** notarized. Linux packages are not
signed; releases carry `sha256sums.txt`. How the builds run is described in [BUILDING.md](BUILDING.md).

## Windows: EV Authenticode (Cloud KMS + jsign)

### How it works

These files are the same as installer-src's. Only the `ROELITE_*` environment names are renamed to
`PROMPTER_*`.

- `forge.config.js` sets `windowsSign = { hookModulePath: scripts/codesign/sign-windows.js }` only when
  `PROMPTER_CODESIGN=1`. Local builds are therefore always unsigned. The `postPackage` hook signs every
  PE in the packaged app in ONE signer call: `.exe`, `.dll`, and `.node`, including node-pty's `pty.node`,
  `conpty.node` and the ConPTY binaries in `app.asar.unpacked`. (The packager's own per-file hook is not
  used: each signer start re-initialises kmsp11, 5 to 18 s per file.) The Squirrel maker uses the hook for
  `Update.exe`, the stub and `Setup.exe`.
- `postMake` patches the finished `PrompterInstaller*.exe` (`scripts/patch-squirrel-setup-log.js`) so that
  its "Open Setup Log" button opens the right folder. The patch breaks the signature, so the hook signs the
  file again. jsign's `--replace` makes the new signature replace the old one instead of nesting under it.
- `scripts/codesign/sign-windows.js` runs jsign through Java's SunPKCS11 provider and Google's PKCS#11
  library (kmsp11). It uses alias `RoeLite-27`, the committed public chain
  `scripts/codesign/roelite-27-chain.pem`, SHA-256, and an RFC 3161 timestamp from
  `http://timestamp.globalsign.com/tsa/r6advanced1` (5 retries, 10 s apart). The key is
  `RSA_SIGN_RAW_PKCS1_4096`, which jsign's own `GOOGLECLOUD` store cannot use.
- `.github/actions/codesign-setup` does the following:
  1. Authenticates with `google-github-actions/auth@v3` through workload identity federation. No Google
     credentials are stored anywhere.
  2. Installs Temurin 21 **x64**, because kmsp11 ships for amd64 only and arm64 runners also need an x64 JVM.
  3. Downloads jsign 7.6 and kmsp11 1.9, pinned by SHA-256 and cached under `~/.codesign-tools`.
  4. Writes `pkcs11.cfg` and `kms.yaml` (`generate_certs: true`, key ring
     `projects/roelite-codesign/locations/australia-southeast2/keyRings/codesign-keyring`).
  5. Exports `JSIGN_JAR`, `PROMPTER_PKCS11_CFG` and `KMS_PKCS11_CONFIG`.
- `build-all.yml`'s `build-windows` job is the only job with `permissions: id-token: write`. It sets
  `PROMPTER_CODESIGN=1` and then checks every installer and app file with `Get-AuthenticodeSignature`.
  Each file must be `Valid`, have a subject containing `Roelof Solutions Pty Ltd`, and be timestamped.
  `build-exe.yml` builds unsigned, as installer-src's does.

### Google Cloud setup (done 2026-12-01)

Prompter follows the same per-repository pattern as installer-src, managers, specter-services and
roesnip: its own workload identity provider plus two role bindings for its principal.

- **Provider** `prompter` in pool `github` (project `roelite-codesign`, number 327472973067), issuer
  `https://token.actions.githubusercontent.com`, mapping
  `google.subject=assertion.sub,attribute.repository=assertion.repository`, condition (as tight as
  roesnip's, since the repository is public; release builds also run from `v*` tags):
  `assertion.repository == 'roe69/prompter' && assertion.repository_id == '1478317503' && (assertion.ref == 'refs/heads/main' || assertion.ref.startsWith('refs/tags/v')) && assertion.actor == 'roe69' && assertion.actor_id == '88600811' && assertion.workflow_ref.startsWith('roe69/prompter/.github/workflows/build-all.yml@')`.
  Only `build-all.yml` can sign; `build-exe.yml` builds unsigned. The codesign action
  uses it by default:
  `projects/327472973067/locations/global/workloadIdentityPools/github/providers/prompter`.
- **Roles** for
  `principalSet://iam.googleapis.com/projects/327472973067/locations/global/workloadIdentityPools/github/attribute.repository/roe69/prompter`:
  - `roles/cloudkms.signerVerifier` on key `RoeLite-27`, to sign.
  - `roles/cloudkms.viewer` on key ring `codesign-keyring`, because kmsp11 lists the ring to find the key.

  Nothing is granted at project level.

To recreate it (for example in a fork owned by someone else, with their own key):

```sh
gcloud iam workload-identity-pools providers create-oidc prompter \
  --workload-identity-pool=github --location=global --project=roelite-codesign \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping='google.subject=assertion.sub,attribute.repository=assertion.repository' \
  --attribute-condition="assertion.repository == 'roe69/prompter' && assertion.ref == 'refs/heads/main'"
# Since the repository went public (2026-12), tightened like roesnip's:
gcloud iam workload-identity-pools providers update-oidc prompter \
  --workload-identity-pool=github --location=global --project=roelite-codesign \
  --attribute-condition="assertion.repository == 'roe69/prompter' && assertion.repository_id == '1478317503' && (assertion.ref == 'refs/heads/main' || assertion.ref.startsWith('refs/tags/v')) && assertion.actor == 'roe69' && assertion.actor_id == '88600811' && assertion.workflow_ref.startsWith('roe69/prompter/.github/workflows/build-all.yml@')"
M="principalSet://iam.googleapis.com/projects/327472973067/locations/global/workloadIdentityPools/github/attribute.repository/roe69/prompter"
gcloud kms keys add-iam-policy-binding RoeLite-27 --project=roelite-codesign \
  --location=australia-southeast2 --keyring=codesign-keyring --member="$M" --role=roles/cloudkms.signerVerifier
gcloud kms keyrings add-iam-policy-binding codesign-keyring --project=roelite-codesign \
  --location=australia-southeast2 --member="$M" --role=roles/cloudkms.viewer
```

Keep the condition as tight as this (repository and its id, `main` or a `v*` tag, actor `roe69` and its
id, and `build-all.yml`): the principalSet is per repository across the whole pool, so a looser condition
would let more refs, people or workflows sign.

Optional repository variables:
- `GCP_WORKLOAD_IDENTITY_PROVIDER`: a different provider's full resource name (forks with their own setup).
- `PROMPTER_CODESIGN=0`: build Windows unsigned (for example in a fork without signing).

No secrets are needed for signing. Release publishing has its own optional variable and secret, listed in
[BUILDING.md](BUILDING.md).

When the certificate is renewed, update `scripts/codesign/roelite-27-chain.pem`, the key alias in
`sign-windows.js` and the subject check, in the same way as in installer-src.

## macOS: intentionally unsigned

Prompter has no Developer ID signing and no notarization. Its config has no Apple identity, no
`osxNotarize`, no Apple secrets (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, API keys,
`CSC_*`) and no keychain import. `forge.config.js` applies an **ad-hoc** signature only
(`osxSign.identity: '-'`, no hardened runtime). Apple silicon needs that to launch the app at all, and the
explicit `-` keeps osx-sign from picking up a real identity that might be in a runner's keychain.
CI also sets `CSC_IDENTITY_AUTO_DISCOVERY=false`, as installer-src does. The DMGs build without any
secrets.

Because the app is not notarized, Gatekeeper blocks the first launch of a downloaded copy. Users must do
one of the following:

- Right-click (or Control-click) **Prompter** in Applications, choose **Open**, then **Open** again.
- Try to open it once, then go to **System Settings > Privacy & Security** and click **Open Anyway**.

macOS remembers the choice after that.

## Building unsigned locally

Every local build is unsigned, because `PROMPTER_CODESIGN` is not set and the signing tools exist only in
CI:

```sh
npm ci
npm run make:win:x64      # Windows -> out/make/squirrel.windows/x64/PrompterInstaller.exe (unsigned)
npm run make:mac:arm64    # macOS   -> out/make/PrompterInstaller-arm64.dmg (ad-hoc only)
npm run build:linux:x64   # Linux   -> dist/PrompterInstaller-x64.{AppImage,deb,rpm}
```

Do not set `PROMPTER_CODESIGN=1` locally unless jsign, kmsp11, an x64 JVM and Google credentials that are
allowed to use the key are all configured as the action does it.
