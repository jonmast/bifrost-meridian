#!/bin/sh
# Print the newest stable Bifrost release tag (transports/vX.Y.Z), skipping
# prereleases such as -rc. Reads `git ls-remote --tags` output from stdin if
# given a "-" argument (used by the test), otherwise asks the Bifrost remote.
# Usage: scripts/latest-bifrost-tag.sh [-]
set -eu

remote=https://github.com/maximhq/bifrost

if [ "${1:-}" = "-" ]; then
	cat
else
	git ls-remote --tags "$remote" 'transports/v*'
fi | awk '{ sub("refs/tags/", "", $2); sub(/\^\{\}$/, "", $2); print $2 }' \
	| grep -E '^transports/v[0-9]+\.[0-9]+\.[0-9]+$' \
	| awk -F'[v.]' '{ printf "%d %d %d %s\n", $2, $3, $4, $0 }' \
	| sort -k1,1n -k2,2n -k3,3n \
	| tail -1 | cut -d' ' -f4 \
	| grep . || { echo "no stable transports/vX.Y.Z tag found" >&2; exit 1; }
