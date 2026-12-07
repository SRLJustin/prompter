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

## macOS: Developer ID and notarization

Release builds are signed with a **Developer ID Application** certificate, with the hardened runtime
(`build/entitlements.mac.plist`: only V8's JIT exceptions), and notarized with `notarytool`; the ticket
is stapled to the app. A stable Developer ID is what lets the login keychain ("Prompter Safe Storage")
and the privacy settings (screen recording) keep trusting Prompter across updates: with the ad-hoc
signature every build was a new identity, so macOS asked for the login password again after each
update. Downloaded copies also open without the right-click > Open step.

The CI macOS job does it when these repository secrets exist (without them, for example in a fork,
the build keeps an **ad-hoc** signature, as every local build does):

| Secret | What |
| --- | --- |
| `MAC_CERT_P12` | the Developer ID Application certificate and its private key, `.p12`, base64 |
| `MAC_CERT_PASSWORD` | the `.p12` password |
| `APPLE_API_KEY_P8` | an App Store Connect API key (Team key, Developer access), the `.p8` text |
| `APPLE_API_KEY_ID` | that key's id |
| `APPLE_API_ISSUER` | the issuer id shown above the keys |

The job imports the certificate into a keychain of its own (never the runner's search list; both
legs run side by side on the Mac mini), sets `PROMPTER_MAC_IDENTITY` / `PROMPTER_MAC_KEYCHAIN` /
`APPLE_API_KEY_*` for `forge.config.js`, checks the result (`codesign --verify --deep --strict`,
hardened runtime, `spctl --assess`, `stapler validate`) and deletes the keychain and key afterwards.
Repository variable `PROMPTER_MAC_SIGN=0` turns it off.

The updater: once the running copy is signed with a Developer ID, a macOS update is only installed
if its bundle verifies and carries the same Team ID (`checkMacSignature` in
`electron/updater/install.js`), on top of the sha256 check every platform gets.

Renewing (the certificate lasts five years): make a new key and CSR (`openssl req -new -newkey
rsa:2048 -nodes -keyout devid.key -out devid.csr -subj "/CN=Prompter Developer ID"`), create a
Developer ID Application (G2 Sub-CA) certificate from it at developer.apple.com, build the `.p12`
(`openssl pkcs12 -export -legacy -inkey devid.key -in devid.pem -certfile DeveloperIDG2CA.pem`)
and replace the two `MAC_CERT_*` secrets. The Team ID stays the same, so installed copies accept it.

## Building unsigned locally

Every local build is unsigned (macOS: ad-hoc), because `PROMPTER_CODESIGN` and `PROMPTER_MAC_IDENTITY`
are not set and the signing tools and certificates exist only in CI:

```sh
npm ci
npm run make:win:x64      # Windows -> out/make/squirrel.windows/x64/PrompterInstaller.exe (unsigned)
npm run make:mac:arm64    # macOS   -> out/make/PrompterInstaller-arm64.dmg (ad-hoc only)
npm run build:linux:x64   # Linux   -> dist/PrompterInstaller-x64.{AppImage,deb,rpm}
```

Do not set `PROMPTER_CODESIGN=1` locally unless jsign, kmsp11, an x64 JVM and Google credentials that are
allowed to use the key are all configured as the action does it.
