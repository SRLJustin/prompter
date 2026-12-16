---
name: release
description: Release Prompter and work on its build pipeline - "commit push deploy and promote", "release it", "cut a release", "make a prerelease", "promote the prerelease", "bump the version", "is the build done", a stuck or failed Build All Installers run, self-hosted runners, installers and signing. The whole path from an uncommitted tree to the latest release, and the traps on it.
argument-hint: "[version, or which step]"
---

# release

"Commit, push, deploy and promote" is one job: steps 1 to 9, none skipped. Installing a build on this machine
(`use:live`; `use:local` only when the owner asks for a local build) is in AGENTS.md; step 9 says when not to.

## Where things live
- `.github/workflows/build-all.yml`: the only release workflow (channels in its header). `docs/BUILDING.md`:
  runners and their repository variables. `docs/SIGNING.md`: Windows EV signing. `docs/UPDATES.md` and
  `electron/updater/`: how installed copies find a release.
- `CHANGELOG.md`, `package.json`, `package-lock.json`: the version. `.githooks/`: what a commit and a push must pass.
- `scripts/use-build.js`: the installed copy on this machine.
- `scripts/packaging`, `scripts/codesign`, `scripts/verify-package.js`, `scripts/smoke-packaged.js`: what the build
  jobs run to pack, sign and check an installer.

## Recipe
1. State in one call: `node .claude/tools/atlas.js release` (version, ahead/behind, releases, build-all runs,
   installed build).
2. The tree holds every chat's work: what ships is what `CHANGELOG.md` lists under Unreleased. Missing entry
   for a change in `git status --short`: write it first.
3. Version = next patch unless told otherwise. `package.json` (1 place), `package-lock.json` (2 places, lines 3
   and 9), `CHANGELOG.md`: add `## [x.y.z]` right under `## [Unreleased]`, and at the bottom the
   `[x.y.z]: .../compare/v<prev>...vx.y.z` link and `[Unreleased]: .../compare/vx.y.z...HEAD`.
4. `git add -A && git commit`, title `Release x.y.z: <the headline changes>`, body a short list.
5. `git fetch origin && git rebase origin/main` (website and CI commits land on the remote from other chats),
   then `npm run check && npm test`.
6. `git push origin main` (the pre-push hook runs check and tests again). A push builds nothing.
7. `gh workflow run build-all.yml -R roe69/prompter --ref main -f channel=prerelease -f version=x.y.z`, then
   take the run id from `atlas release`.
8. Wait with the `wake_when_done` tool (`gh run watch <id> -R roe69/prompter --interval 30 --exit-status`) and
   end the turn. Never sleep or poll.
9. Promote: `gh release edit vx.y.z -R roe69/prompter --prerelease=false --latest`, check with
   `gh release list -R roe69/prompter -L 3`. Then `npm run use:live -- --refresh`, but only when
   `node .claude/tools/atlas.js runs` shows no other chat at work (it restarts the app); otherwise say that
   the installed copy was left as it is. An owner who asks for the live build in the prompt has decided: install it then.

## Traps
- Merging pull requests into a release: `git fetch origin pull/<n>/head:pr/<n>`, `git merge --no-ff pr/<n>` each, resolve, test, push. GitHub marks them merged only if their commits stay: with 0 behind `origin/main` skip the rebase in step 5 (it flattens the merges).
- Never chain step 7 after a piped push (`git push ... | tail && gh workflow run`): the pipe hides a rejected push and the build starts from the old `origin/main`. Check `git status -sb` shows 0 ahead first; a run started that way is yours to cancel.
- A deploy covers everything that ships: work that lands after a build started (same session or later in the turn) gets its own release before the task ends; never promote and stop with shipped changes left out of it.
- A fix may live in a worktree (`git worktree list`): release from it after rebasing on `origin/main`
  (`git push origin HEAD:main`), then `git worktree remove` it and delete its branch (owner rule: never leave one). A worktree whose `node_modules` symlinks to another checkout can fail
  `test/vendor.test.js` on stale packages: `npm ci` in it.
- CI's lint job runs the tests on git 2.43 with no global git identity: code under test that commits or merges needs the identity passed in (`gitEnv`; reproduce with `HOME=/tmp/emptyhome GIT_CONFIG_GLOBAL=/dev/null npm test`), and newer git options (`merge-tree --quiet`) fail there.
- Lint job "failed to create directory ... electron/dist/locales: File exists": test files raced to download Electron after a `node_modules` cache miss (a changed lockfile); the job's "Download the Electron binary" step must stay before the tests.
- Commit hooks reject non-ASCII characters and AI credit lines (no Co-Authored-By) in the message and in added
  lines. `ALLOW_UNICODE=1` relaxes the typography only.
- Runs on the same ref are serialized, never cancelled (`concurrency` in the workflow): a run stays "pending"
  behind an earlier one. See which job holds that one up:
  `gh run view <id> -R roe69/prompter --json jobs --jq '.jobs[]|[.name,.status,.conclusion]|@tsv'`. A job
  "queued" for long waits for a self-hosted runner (labels `win-build`, `win-build-arm`, `mac-arm-build`,
  `linux-build`, `linux-build-arm`). Do not cancel a run another chat started; report it.
- `gh run watch` can exit 1 on a GitHub API error (HTTP 502) while the run goes on: check `gh run view <id> --json
  status,conclusion` before treating it as a failure, and wait with a loop over that instead.
- A failed build job: `gh api repos/roe69/prompter/actions/jobs/<job id>/logs` for its log and
  `gh api repos/roe69/prompter/check-runs/<job id>/annotations` for why the runner ended it ("lost
  communication" = the self-hosted machine went away, not the code). Start the build again with step 7, not
  with a re-run of the failed job: `cleanup-artifacts` has already removed what the other jobs built.
- "Install Linux packaging tools" exit 100 with "File has unexpected size ... Mirror sync in progress?": Ubuntu's mirror was mid-sync, not the code; start the build again (step 7).
- Each self-hosted runner is switched on by a repository variable (`gh variable list -R roe69/prompter`,
  `docs/BUILDING.md`); another chat may be setting one up. Do not flip a variable to get a build through: ask.
- `channel=none` builds without publishing; `channel=release` publishes as latest at once; a `v*` tag does the
  same. Running again for the same version replaces that prerelease's files, but its tag can stay on the first
  build's commit (the tag delete fails quietly, "Tag ... was already gone"): before promoting compare
  `git ls-remote --tags origin vx.y.z` with the run's commit and move it
  (`gh api -X PATCH repos/roe69/prompter/git/refs/tags/vx.y.z -f sha=<commit> -F force=true`).
- The release notes are GitHub's generated ones (commit titles since the last release), not the changelog: the
  commit title is public text.
- After `use:live`, check `npm run use:status` shows the new version running: a running copy older than 0.1.42 swaps
  an in-app update it staged (`~/.local/opt/.Prompter-live.update-<pid>`) in when it quits, over the fresh install.
  `use-build.js` deletes those folders before it restarts (`dropStagedUpdates`); a leftover one means that went wrong.
- Only the 3 newest releases keep their files (`.github/workflows/prune-releases.yml`).
- PR Guard (`pr-guard.yml`) `startup_failure` with no jobs: the reason is only on the run page's annotation. GitHub
  blocks `pull_request_target` in public repos unless the repo Actions policy for that file allows it
  (`gh api -H 'X-GitHub-Api-Version: 2026-03-10' repos/roe69/prompter/actions/policies`). Its runner is house
  `docker/github-runner` (`public-runner@.service`, docs/proxmox.md "Public runners"). A startup_failure run cannot be
  re-run: dispatch `-f pr=<n>`, or close and reopen the PR.

## Keep this current
If you had to search for something this skill should have told you, or found a line here wrong, fix this file
before the turn ends. Keep it a playbook: paths, steps, traps. No history, and delete what a new line replaces.
