#!/bin/sh
# Stamp a release into a copy of the umbrella chart (ADR 0002): chart version,
# appVersion (the Bifrost version) and the digest-pinned Gateway image tag.
# Never run this on the committed chart; main stays at 0.0.0 / dev.
# Needs mikefarah yq v4.
# Usage: scripts/stamp-chart.sh <chart-dir> <X.Y.Z> <bifrost-version> <sha256:digest>
set -eu

usage="usage: $0 <chart-dir> <X.Y.Z> <bifrost-version> <sha256:digest>"
chart=${1:?$usage}
version=${2:?$usage}
app_version=${3:?$usage}
digest=${4:?$usage}

echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "version must be X.Y.Z, got $version" >&2; exit 1; }
echo "$digest" | grep -Eq '^sha256:[0-9a-f]{64}$' || { echo "digest must be sha256:<64 hex>, got $digest" >&2; exit 1; }
yq --version | grep -q mikefarah || { echo "$0 needs mikefarah yq v4" >&2; exit 1; }

V="$version" A="$app_version" yq -i '.version = strenv(V) | .appVersion = strenv(A) | .appVersion style="double"' "$chart/Chart.yaml"
T="$version@$digest" yq -i '.bifrost.image.tag = strenv(T)' "$chart/values.yaml"
