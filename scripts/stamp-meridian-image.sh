#!/bin/sh
# Stamp the digest-pinned Meridian image tag into a copy of the umbrella chart
# (ADR 0002). The app and retention containers share one YAML anchor, so this
# pins both. Run alongside stamp-chart.sh; never on the committed chart.
# Needs mikefarah yq v4.
# Usage: scripts/stamp-meridian-image.sh <chart-dir> <X.Y.Z> <sha256:digest>
set -eu

usage="usage: $0 <chart-dir> <X.Y.Z> <sha256:digest>"
chart=${1:?$usage}
version=${2:?$usage}
digest=${3:?$usage}

echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "version must be X.Y.Z, got $version" >&2; exit 1; }
echo "$digest" | grep -Eq '^sha256:[0-9a-f]{64}$' || { echo "digest must be sha256:<64 hex>, got $digest" >&2; exit 1; }
yq --version | grep -q mikefarah || { echo "$0 needs mikefarah yq v4" >&2; exit 1; }

T="$version@$digest" yq -i '.meridian.controllers.meridian.containers.app.image.tag = strenv(T)' "$chart/values.yaml"
