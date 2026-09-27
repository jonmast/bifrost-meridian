#!/bin/sh
# Fail if the go.work workspace resolves any module that Bifrost's transports
# module depends on at a different version than transports resolves on its own.
# Plugins are built into the same process as the Gateway, so a drifted shared
# dependency means the host binary no longer matches upstream's release.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
transports="$root/bifrost/transports"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

list='{{if not .Main}}{{.Path}} {{.Version}}{{end}}'

(cd "$transports" && GOWORK=off go list -m -f "$list" all) | sort >"$tmp/alone"
(cd "$transports" && GOWORK="$root/go.work" go list -m -f "$list" all) | sort >"$tmp/work"

drift=$(awk 'NR==FNR { alone[$1]=$2; next }
	($1 in alone) && alone[$1] != $2 { printf "  %s: transports %s, workspace %s\n", $1, alone[$1], $2 }' \
	"$tmp/alone" "$tmp/work")

if [ -n "$drift" ]; then
	echo "Dependency drift: the workspace changes module versions transports resolves on its own:"
	echo "$drift"
	echo "Pin the Plugins module to the versions Bifrost uses (see bifrost/transports/go.mod)."
	exit 1
fi
echo "No dependency drift against transports ($(wc -l <"$tmp/alone") modules checked)."
