#!/bin/sh
# Print the Bifrost version (e.g. 2.2.3) the bifrost/ submodule is pinned to.
# A shallow submodule checkout has no tags, so ask the remote which stable
# transports/vX.Y.Z tag points at the pinned commit. Fails if there is none.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
sha=$(git -C "$root/bifrost" rev-parse HEAD)
tag=$(git -C "$root/bifrost" ls-remote --tags origin 'transports/v*' \
	| awk -v sha="$sha" '$1 == sha && $2 ~ /\^\{\}$/ { sub("refs/tags/", "", $2); sub(/\^\{\}$/, "", $2); print $2 }' \
	| grep -E '^transports/v[0-9]+\.[0-9]+\.[0-9]+$' | head -1 || true)
if [ -z "$tag" ]; then
	echo "bifrost submodule ($sha) is not at a stable transports/vX.Y.Z tag" >&2
	exit 1
fi
echo "${tag#transports/v}"
