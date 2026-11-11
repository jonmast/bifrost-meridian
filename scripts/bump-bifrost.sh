#!/bin/sh
# The single definition of a Bifrost bump. Moves the Gateway to a Bifrost
# release and pairs it with the newest published upstream bifrost chart:
#   1. check out the bifrost/ submodule at transports/vX.Y.Z, and raise
#      go.work's go version to transports' if it is lower
#   2. set core in the Plugins module to the version transports requires,
#      resolved through go.work so the workspace sums follow
#   3. set the umbrella chart's appVersion to the Bifrost version and its
#      bifrost dependency to the newest chart version, then refresh Chart.lock
# Running it again with the same tag changes nothing.
# Needs git, go, helm and mikefarah yq v4.
# Usage: scripts/bump-bifrost.sh <transports/vX.Y.Z>
set -eu

tag=${1:?usage: $0 <transports/vX.Y.Z>}
echo "$tag" | grep -Eq '^transports/v[0-9]+\.[0-9]+\.[0-9]+$' ||
	{ echo "tag must be a stable transports/vX.Y.Z, got $tag" >&2; exit 1; }
yq --version | grep -q mikefarah || { echo "$0 needs mikefarah yq v4" >&2; exit 1; }

root=$(cd "$(dirname "$0")/.." && pwd)
chart="$root/charts/bifrost-meridian"

git -C "$root" submodule update --init --depth 1 bifrost
git -C "$root/bifrost" fetch --depth 1 origin "refs/tags/$tag:refs/tags/$tag"
git -C "$root/bifrost" -c advice.detachedHead=false checkout "refs/tags/$tag^{commit}"

# go.work must ask for at least the Go version transports does, or every Go
# command in the workspace refuses to run.
want_go=$(cd "$root/bifrost/transports" && GOWORK=off go mod edit -json | yq -p json '.Go')
have_go=$(cd "$root" && go work edit -json | yq -p json '.Go')
if [ "$(printf '%s\n%s\n' "$have_go" "$want_go" | sort -V | tail -n 1)" != "$have_go" ]; then
	(cd "$root" && go work edit -go="$want_go")
fi

core=$(cd "$root/bifrost/transports" && GOWORK=off go list -m -f '{{.Version}}' github.com/maximhq/bifrost/core)
[ -n "$core" ] || { echo "transports at $tag does not require bifrost/core" >&2; exit 1; }
# Not `go work sync` or `go mod tidy`: both pull golang.org/x/tools past what
# transports resolves, which the drift check rejects.
current=$(cd "$root/plugins" && GOWORK=off go mod edit -json | yq -p json '.Require[] | select(.Path == "github.com/maximhq/bifrost/core") | .Version')
if [ "$current" != "$core" ]; then
	(cd "$root/plugins" && go get "github.com/maximhq/bifrost/core@$core")
fi

chart_version=$(helm show chart --repo https://maximhq.github.io/bifrost/helm-charts bifrost | yq '.version')
[ -n "$chart_version" ] || { echo "could not find the newest bifrost chart version" >&2; exit 1; }
A="${tag#transports/v}" C="$chart_version" yq -i '
	.appVersion = strenv(A) | .appVersion style="double" |
	(.dependencies[] | select(.name == "bifrost") | .version) = strenv(C)' "$chart/Chart.yaml"
# helm rewrites Chart.lock's timestamp on every update, so only refresh it
# when the pinned version moved.
locked=$(yq '.dependencies[] | select(.name == "bifrost") | .version' "$chart/Chart.lock")
if [ "$locked" != "$chart_version" ]; then
	helm dependency update "$chart" >/dev/null
fi

echo "Bumped to Bifrost $tag (core $core), bifrost chart $chart_version."
