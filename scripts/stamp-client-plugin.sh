#!/bin/sh
# Stamp a release into the Client Plugin's package.json in a CI checkout
# (ADR 0002): set the version and drop "private". Never commit the result;
# main stays at 0.0.0 and private.
# Needs jq.
# Usage: scripts/stamp-client-plugin.sh <package-dir> <X.Y.Z>
set -eu

usage="usage: $0 <package-dir> <X.Y.Z>"
dir=${1:?$usage}
version=${2:?$usage}

echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "version must be X.Y.Z, got $version" >&2; exit 1; }
command -v jq >/dev/null || { echo "$0 needs jq" >&2; exit 1; }

tmp=$(mktemp)
jq --arg v "$version" '.version = $v | del(.private)' "$dir/package.json" > "$tmp"
mv "$tmp" "$dir/package.json"
