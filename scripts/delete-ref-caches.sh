#!/usr/bin/env bash
# Deletes every Actions cache entry written under the given refs.
# Usage: scripts/delete-ref-caches.sh REF...   (needs GH_TOKEN with actions: write, GH_REPO)
# DRY_RUN=1 lists the entries instead.
set -euo pipefail

[ $# -gt 0 ] || { echo "usage: $0 REF..." >&2; exit 2; }

refs=$(printf '%s\n' "$@" | jq -R . | jq -s .)
ids=$(gh api --paginate "repos/$GH_REPO/actions/caches?per_page=100" \
	--jq ".actions_caches[] | select(.ref as \$r | $refs | index(\$r)) | .id")

n=0
for id in $ids; do
	if [ -n "${DRY_RUN:-}" ]; then echo "would delete $id"; n=$((n + 1)); continue; fi
	gh api -X DELETE "repos/$GH_REPO/actions/caches/$id" >/dev/null
	n=$((n + 1))
done
if [ -n "${DRY_RUN:-}" ]; then verb="Would delete"; else verb="Deleted"; fi
echo "$verb $n cache entries for: $*"
