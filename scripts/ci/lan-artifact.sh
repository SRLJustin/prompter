#!/usr/bin/env bash
# Hands build output between jobs over the LAN instead of through GitHub's artifact store.
#
# Our runners sit behind one home uplink: a leg uploading its installers to GitHub and the package
# job downloading them again moved every byte out and back in. A small HTTP store on the LAN
# (house repo, docker/artifact-store) carries the files instead, and GitHub carries only a sha256
# manifest per leg. The store is plain transport and is not trusted: `get` refuses any file whose
# hash differs from the manifest that came through GitHub.
#
#   lan-artifact.sh put <artifact-name> <dir>   upload <dir>/* and write lan-staging/lan-manifest.sha256.
#                                               NEVER fails the job: on any error it reports
#                                               handed=false and the caller uploads to GitHub as before.
#   lan-artifact.sh get <dir>                   for every <dir>/*/lan-manifest.sha256, fetch and
#                                               verify the files it lists. Fails hard on any error.
#   lan-artifact.sh bundle <dir>                keep a build-only run's finished bundle on the store
#                                               for a day instead of uploading it to GitHub.
#   lan-artifact.sh clean                     delete this run's directory in the store (best effort).
#
# Needs LAN_ARTIFACT_URL and LAN_ARTIFACT_TOKEN in the environment.
set -uo pipefail

mode="${1:-}"
root="${LAN_ARTIFACT_URL%/}/${GITHUB_REPOSITORY##*/}-${GITHUB_RUN_ID}"
auth="ci:${LAN_ARTIFACT_TOKEN:-}"

sha() {
	if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

case "$mode" in
put)
	name="$2"
	dir="$3"
	handed=true
	rm -rf lan-staging
	mkdir -p lan-staging
	start=$(date +%s)
	for f in "$dir"/*; do
		# The manifest lists flat files only. Anything else would be dropped without a word,
		# so leave the whole directory to the GitHub upload instead.
		if [ ! -f "$f" ]; then
			echo "::warning::$f is not a plain file - uploading to GitHub instead."
			handed=false
			break
		fi
		base=$(basename "$f")
		if ! curl --fail --silent --show-error --connect-timeout 5 --retry 2 -u "$auth" \
			-T "$f" "$root/$name/$base" >/dev/null; then
			echo "::warning::LAN artifact store refused $base - uploading to GitHub instead."
			handed=false
			break
		fi
		(cd "$dir" && sha "$base") | sed 's/ \*/  /' >>lan-staging/lan-manifest.sha256
	done
	[ -s lan-staging/lan-manifest.sha256 ] || handed=false
	if [ "$handed" = true ]; then
		echo "Handed $(wc -l <lan-staging/lan-manifest.sha256 | tr -d ' ') file(s) to the LAN store in $(($(date +%s) - start))s."
	fi
	echo "handed=$handed" >>"$GITHUB_OUTPUT"
	exit 0
	;;
get)
	dir="$2"
	for manifest in "$dir"/*/lan-manifest.sha256; do
		[ -f "$manifest" ] || continue
		adir=$(dirname "$manifest")
		name=$(basename "$adir")
		while read -r want base; do
			[ -n "$base" ] || continue
			curl --fail --silent --show-error --connect-timeout 5 --retry 3 -u "$auth" \
				-o "$adir/$base" "$root/$name/$base" || {
				echo "::error::Could not fetch $name/$base from the LAN artifact store."
				exit 1
			}
			got=$(sha "$adir/$base" | cut -d' ' -f1)
			if [ "$got" != "$want" ]; then
				echo "::error::$name/$base from the LAN store does not match the hash its build job reported."
				exit 1
			fi
			echo "ok $name/$base"
		done <"$manifest"
		rm -f "$manifest"
	done
	;;
bundle)
	# The finished bundle of a build-only run. Nothing publishes it, so it used to go to GitHub
	# as one more artifact (over a gigabyte up the same uplink, the slowest step of the run).
	# It is kept on the LAN store instead, outside this run's own directory so the cleanup job
	# leaves it alone; the store deletes it after a day. Same contract as `put`: never fails.
	dir="$2"
	dest="${LAN_ARTIFACT_URL%/}/bundle-${GITHUB_REPOSITORY##*/}-${GITHUB_RUN_ID}"
	handed=true
	count=0
	for f in "$dir"/*; do
		if [ ! -f "$f" ] || ! curl --fail --silent --show-error --connect-timeout 5 --retry 2 -u "$auth" \
			-T "$f" "$dest/$(basename "$f")" >/dev/null; then
			echo "::warning::LAN artifact store did not take $f - uploading the bundle to GitHub instead."
			handed=false
			break
		fi
		count=$((count + 1))
	done
	[ "$count" -gt 0 ] || handed=false
	if [ "$handed" = true ]; then
		echo "Bundle of $count file(s): $dest/ (house LAN only, user ci, deleted after a day)" | tee -a "$GITHUB_STEP_SUMMARY"
	fi
	echo "handed=$handed" >>"$GITHUB_OUTPUT"
	exit 0
	;;
clean)
	curl --silent --connect-timeout 5 -u "$auth" -X DELETE "$root" >/dev/null || true
	;;
*)
	echo "usage: lan-artifact.sh put <name> <dir> | get <dir> | bundle <dir> | clean" >&2
	exit 2
	;;
esac
