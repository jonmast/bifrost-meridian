#!/bin/sh
# Copy the sonic module that go.work resolves into <dest> and point go.work at
# it, rewritten so the sonic_purego build tag selects sonic's pure-Go
# (encoding/json) fallback. sonic's amd64 assembly needs PCLMULQDQ but only
# checks for SSE, so it dies with SIGILL on CPUs without it (issue #69).
# sonic picks native vs. fallback only by build constraint, keyed on go1.28;
# making every go1.28 term also true under sonic_purego forces the fallback.
# Run from the go.work root: scripts/sonic-purego.sh third_party/sonic
set -eu

dest=$1
src=$(go list -m -f '{{.Dir}}' github.com/bytedance/sonic)
[ -n "$src" ] || { echo "sonic is not in the module graph" >&2; exit 1; }

rm -rf "$dest"
mkdir -p "$(dirname "$dest")"
cp -R "$src" "$dest"
chmod -R u+w "$dest"

files=$(find "$dest" -name '*.go' -exec grep -lE '^//go:build .*go1\.28' {} +)
[ -n "$files" ] || { echo "no go1.28 build constraints in $src; patch is stale" >&2; exit 1; }
for f in $files; do
	sed -i -E \
		-e '/^\/\/ \+build /d' \
		-e '/^\/\/go:build /s/go1\.28/(go1.28 || sonic_purego)/g' \
		"$f"
done

go work edit -replace "github.com/bytedance/sonic=./$dest"
