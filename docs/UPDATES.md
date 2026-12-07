# Updates

The desktop app updates itself from the GitHub Releases of `roe69/prompter`. The repository is
public, so updates need no sign-in and no token. A token (or a `gh` login) is only a fallback:
for a private fork set with `PROMPTER_UPDATE_REPO`, or when GitHub's anonymous rate limit is hit.

The code is in `electron/updater/`. Its rules (picking assets, comparing versions, parsing
checksums, handling auth on redirects) are pure functions tested by `test/updater.test.js`.

## What the user sees

- Prompter checks on launch and then every hour. **Settings > Updates >
  Check automatically** turns this off. **Check for updates** in Settings and **Check for
  Updates...** in the app menu (the Prompter menu on macOS, Help elsewhere) run a check at any
  time.
- When a newer version exists, a banner says **Prompter X.Y.Z is available**, with
  **Update**, **Release notes** and **Later**. Nothing is downloaded or installed until you
  click **Update**. **Later** hides the banner for that version until you restart Prompter or check again by hand.
- During an update the banner shows download progress, then verifying, then installing.
  Errors are shown in plain words. **Retry** tries again.
- **Settings > Updates** shows:
  - the installed version and how it was installed
  - the update channel
  - automatic checks on or off
  - where GitHub access comes from (anonymous, saved token, or GitHub CLI)
  - a field to save a token, shown only when an anonymous check got 404/401 (private
    repository) or hit the rate limit, or when a token is already saved (to remove it)
  - the result of the last check

## Channels

**Settings > Updates > Update channel**, saved in `<data dir>/updater/settings.json`:

| Setting | Offers |
| --- | --- |
| Latest release (default) | The highest release with **Set as a pre-release** unticked and no `-suffix` in the tag. |
| Prerelease | The highest version of any kind, so the newest pre-release. |

`build-all.yml` publishes:

- a **pre-release** `v<next>` (for example `v0.1.1`) on each manual run of Build All Installers.
  `<next>` is the run's `version` input if given, otherwise the latest release's next patch (or
  `package.json`'s version when that is higher). It is set up exactly as a release would be (plain
  version, name, generated notes, full assets) with only **Set as a pre-release** ticked, so
  releasing it is a GitHub edit: untick **Set as a pre-release**, tick **Set as the latest
  release**, save. Nothing is rebuilt. Running again for the same `<next>` replaces that
  pre-release and moves its tag to the new commit (an app already on that version is not offered
  the rebuild, since the version is the same).
- a **release** `v<version>` when a tag `v<version>` is pushed, or from a manual run with channel
  `release`. It is marked latest.

Every build carries the version of the release it goes into (`npm pkg set version=...` in each
build job), so `app.getVersion()` and the tag compare exactly.

Retention (`prune-releases.yml`, run by `build-all.yml` right after it publishes): only one
pre-release exists at a time, since publishing a pre-release deletes every other pre-release
(release and tag). The newest 3 releases keep their assets; older releases stay listed but have
no assets. The updater only ever installs the highest version on its channel, which is always
one that still has its assets, so this never removes anything it could offer.

Settings files from older versions may hold `auto` or `stable`; both read as Latest release.

Versions compare by Semantic Versioning against `app.getVersion()`. Tags may have a leading
`v`. Drafts and tags that are not semantic versions are ignored. The highest version wins, not
the newest by date.

## Where updates come from

1. `PROMPTER_UPDATE_REPO=owner/repo` in the environment, for example to test against a fork.
2. `prompterUpdateRepo` in the packaged `package.json`. `build-all.yml` sets this in each build
   job to the repository it runs in.
3. `roe69/prompter`.

`PROMPTER_UPDATE_DISABLE=1` turns the updater off. Local builds (`npm start`, or a package built outside the release workflow, which is what writes `prompterUpdateRepo` into package.json) have it off too, so a release never replaces your own changes; setting `PROMPTER_UPDATE_REPO` turns it back on for testing.

The updater uses the REST API only:

- `GET https://api.github.com/repos/{repo}/releases?per_page=50` lists the releases.
- Anonymous downloads use the asset's `browser_download_url`
  (`https://github.com/{repo}/releases/download/{tag}/{name}`, checked to be exactly that),
  which does not count against the API rate limit.
- With a token, `GET https://api.github.com/repos/{repo}/releases/assets/{id}` with
  `Accept: application/octet-stream` downloads an asset.

Either way GitHub answers with a redirect to a pre-signed URL on `*.githubusercontent.com`.

## Private and public repositories

Credentials are tried in this order. If one is rejected (401, 403, 404 or a rate limit), the
next one is tried:

1. **Anonymous.** Enough for the public repository. It is limited to 60 API requests an hour
   per IP address, which is plenty for one check an hour.
2. **A token saved in Settings.** It is encrypted with Electron `safeStorage` (Keychain on
   macOS, DPAPI on Windows, the Secret Service keyring on Linux) and stored in
   `<data dir>/updater/github-token.bin`. If Linux has no keyring, safeStorage would only use a
   built-in key, so Prompter refuses to save the token and points you to `gh` instead.
3. **The GitHub CLI login.** Prompter runs `gh auth token --hostname github.com` with an
   argument array, never through a shell. This only works when `gh` is installed and signed in.

A private repository returns 404 to anyone without access. If the anonymous request gets a 404
or 401 and nothing else works, the UI says: "The update repository is private or missing. Sign
in to GitHub (gh auth login) or add a token in Settings to receive updates", and Settings shows
the token field. If a signed-in source gets a 404, the UI says that account can't see the
repository.

### Updating from a private repository (a fork)

1. Give their GitHub account read access to `roe69/prompter`: **Settings > Collaborators**, or
   a team with Read.
2. They do one of these:
   - Run `gh auth login` and sign in with that account. Nothing else is needed.
   - Create a **fine-grained personal access token** with **Resource owner** `roe69`,
     **Repository access** `roe69/prompter` only, and **Repository permissions > Contents:
     Read-only**. Then paste it into **Settings > Updates > GitHub token**. A classic token
     with the `repo` scope also works, but it grants much more than needed.

A saved token is ignored while anonymous requests work.

## Integrity

Every download goes to `<data dir>/updater/download/`, which is emptied before each update. It
is checked before anything is run:

- **SHA-256** against the release's `sha256sums.txt`. File names are matched exactly. If a
  release has no checksum file, no entry for the file, or a different digest, the update fails
  and nothing is installed. The size must also match the size the API reports.
- **Windows Authenticode.** `Get-AuthenticodeSignature` must report `Valid`, with `CN` or `O`
  equal to `Roelof Solutions Pty Ltd`. This applies to the Setup exe, or for a Squirrel update
  to `Prompter.exe` inside the `.nupkg`. PowerShell gets the path through an environment
  variable, not the command line.

The checksum file comes from the same release as the installer. It protects against corrupt or
swapped downloads, not against someone who can publish releases to the repository. On Windows,
the signature check covers that case. On macOS and Linux, the releases are only as trusted as
write access to the repository.

## Installing, per platform

| Install | How it updates |
| --- | --- |
| Windows, installed by Setup (Squirrel, `Update.exe` next to `app-<version>\`) | Downloads `squirrel-<arch>-RELEASES` and the full `squirrel-<arch>-Prompter-<version>-full.nupkg`. Checks them against `sha256sums.txt`, and checks the RELEASES SHA-1 and size. Writes a local feed folder (`RELEASES` plus the `.nupkg` under its own name) and runs `Update.exe --update=<folder>`. After Prompter exits, Electron's relauncher runs `Update.exe --processStart Prompter.exe`, which starts the new version. If the release has no Squirrel files for this arch, Prompter falls back to the Setup exe. |
| Windows, anything else | Downloads and verifies `PrompterInstaller[-arm64].exe`, then runs it once Prompter has exited. Squirrel's Setup installs the update and starts it. |
| Linux AppImage (`$APPIMAGE` set, and Prompter running from inside `$APPDIR`) | Downloads `PrompterInstaller[-arm64].AppImage` and copies it to a hidden file in the same folder. It sets mode 755, calls `fsync`, and then `rename()`s it over the old file, which is atomic. Prompter then relaunches. If the folder is read-only, you get an error asking you to replace the file yourself. |
| Linux `.deb` / `.rpm` (`dpkg-query -S` or `rpm -qf` owns the executable) | Downloads and verifies the matching package. A dialog shows the exact command. After you confirm, Prompter runs `pkexec apt-get install -y --no-install-recommends <file>`, or falls back to `dpkg -i`. For RPM it runs `pkexec dnf install -y <file>`, or falls back to `zypper` or `rpm -U`. Prompter relaunches on success. A dismissed polkit dialog (exit 126/127) is reported as "not granted". |
| Linux, unpacked tree the user owns and can write (for example `~/.local/opt/Prompter`, no root) | Downloads and verifies `PrompterInstaller[-arm64].tar.gz` (the unpacked tree at its root). Unpacks it with `tar --no-same-owner` into a hidden sibling folder, checks it holds the executable and `resources/app.asar`, then swaps the folders with two `rename()`s (the old folder is put back if the second fails) and deletes the old one. Prompter relaunches from the same path. |
| Linux, other unpacked tree (root-owned or read-only) | **Download** opens the release page. |
| macOS `.app` in a writable folder | Downloads and verifies `PrompterInstaller[-arm64].dmg`, then, while Prompter keeps running, attaches it with `hdiutil` (`-nobrowse -readonly -noverify`: its sha256 was already checked) and copies the new app with `ditto` into `<data dir>/updater/staging/Prompter-<pid>.staged` (outside Applications and not named like an app, so macOS does not register it or its helper apps as another Prompter; beside the app as `.Prompter.update-<pid>` when the data dir is on another volume; about a second). It then offers **Restart Now**; with automatic installs it waits for you. When Prompter quits, the two bundles are swapped with `rename()`, which takes milliseconds, so there is never a moment without a working `Prompter.app` to open, and a restart opens the new version. The old bundle is moved to `<data dir>/updater/old/` (as `Prompter-<time>.old`, again not an app name) rather than deleted, and LaunchServices is told about the swap (`lsregister -f`, then `-gc` for the entries of bundles that moved): chat turns keep running through the restart and their `Prompter --mcp` bridges run from it. A later start deletes old bundles nothing runs from any more. If staging fails, the installed app is untouched and the error is shown. |
| macOS, read-only or translocated app (for example run from the DMG or Downloads) | Opens the verified DMG and asks you to drag Prompter to Applications. |
| Running from source | Checks and shows the banner. **Download** opens the release page. Update with `git pull`. |

macOS replaces the bundle itself because the app is not signed with a Developer ID, and
Squirrel.Mac requires one. Replacing the bundle in place keeps its location, Dock entry and
permissions. A failed swap puts the old bundle back.

Chat turns that run during an update carry on: their CLI and its bridge keep running, the new
Prompter picks the turn up again and its MCP grant is read back from disk. A turn whose reply had
already ended is ended by the new Prompter (on macOS 27 an idle CLI never noticed its input close,
and such a chat stayed "running in the background" until Stop).

## Release assets the updater needs

`build-all.yml` (`package` job) publishes these into each release, and the updater uses these
exact names:

- `PrompterInstaller.exe`, `PrompterInstaller-arm64.exe`
- `squirrel-x64-RELEASES`, `squirrel-arm64-RELEASES`
- `squirrel-x64-Prompter-<version>-full.nupkg`, `squirrel-arm64-Prompter-<version>-full.nupkg`
  (Forge's Squirrel maker output, renamed per arch because both arches use the same names)
- `PrompterInstaller[-arm64].dmg`, `.AppImage`, `.deb`, `.rpm`, `.tar.gz`
- `sha256sums.txt`, which covers all of the above

The build makes full packages only. Squirrel delta packages would need the previous release's
packages at build time (`remoteReleases`), so they are not built.

## Security notes

- Tokens are only ever sent to `https://api.github.com` on the default port. The
  `Authorization` header is added to each request separately, based on its URL. It is never
  copied to the next hop of a redirect, so the pre-signed download host never sees it. Only
  HTTPS redirects are followed, at most 5.
- Tokens are never logged, never returned to the page (the UI only sees "a token is saved"),
  and checked against GitHub's token formats before they are stored.
- Nothing is installed without a click. Administrator rights on Linux and replacing the app on
  macOS each ask again in a native dialog.
- `gh`, PowerShell, `pkexec`, the package managers, `hdiutil` and `ditto` all get argument
  arrays. User-controlled values are never put into a shell string.
- `pkexec` and the package managers it runs as root are looked up in `/usr/bin`, `/bin`,
  `/usr/sbin` and `/sbin` only, never in `$PATH`, so a user-writable folder can't put its own
  `apt-get` behind the administrator prompt.
- The renderer reaches the updater only through `window.prompter.updates` (IPC
  `prompter:updates`). As with every other channel, the main process accepts it only from
  Prompter's own page and checks its arguments again.

## Testing

- `npm test` runs `test/updater.test.js`. It covers semver order, channel picking, asset names
  against `build-all.yml`, RELEASES and checksum parsing, auth stripping on redirects, error
  messages, the signature subject rule, the token store, the `gh` argv, the package-manager
  argv, AppImage replacement and the in-place swap of an unpacked Linux folder.
- To try it against a fork, set `PROMPTER_UPDATE_REPO=you/prompter-fork` and publish a
  pre-release there with the asset names above.
