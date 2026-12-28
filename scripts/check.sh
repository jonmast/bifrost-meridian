#!/bin/sh
# Run the repo's checks. CI (shared-checks.yml) runs each part through this
# script, so a part that passes here passes there.
#
# Usage: scripts/check.sh [part...]
#   bifrost-tags   tag selection tests for make bump-bifrost
#   ci-changes     tests of the filter that picks CI's checks for a PR
#   plugins        Plugins module tests and the dependency drift check
#   client-shared  typecheck and tests of the code both Client Plugins bundle
#   client-plugin  OpenCode Client Plugin typecheck and tests
#   pi-extension   Pi extension typecheck and tests
#   node           Meridian retention sweep and patch tests
#   quota          Quota Service vet and tests (Postgres testcontainer)
#   blood-meridian Blood Meridian check, tests and build (fetches the pinned
#                  Blood release on first use)
#   images         build the Gateway, Meridian, Blood Meridian and Quota Service
#                  :dev images, smoke test them and check the chart against them
#   e2e            e2e tests against $E2E_IMAGE (default bifrost-meridian:dev,
#                  which the images part builds)
# With no parts it runs every part but images and e2e; `all` runs them all.
#
# Tools come from PATH. If one is missing and nix is installed, the script
# re-runs itself in the flake's dev shell (`nix develop`). Docker or Podman
# must come from the host; a rootless Podman socket is found on its own.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
fast="bifrost-tags ci-changes plugins client-shared client-plugin pi-extension node quota blood-meridian"
every="$fast images e2e"

case "${1:-}" in
'') set -- $fast ;;
all) set -- $every ;;
-h | --help)
	sed -n '2,/^set -eu/p' "$0" | sed '$d; s/^# \{0,1\}//'
	exit 0
	;;
esac

tools=""
for part in "$@"; do
	case "$part" in
	bifrost-tags) ;;
	ci-changes) tools="$tools git" ;;
	plugins) tools="$tools go git" ;;
	client-shared | client-plugin | pi-extension) tools="$tools bun" ;;
	node) tools="$tools node" ;;
	quota) tools="$tools go docker" ;;
	blood-meridian) tools="$tools curl git clang ld.lld" ;;
	images) tools="$tools docker git curl helm kubeconform yq" ;;
	e2e) tools="$tools go docker helm" ;;
	*)
		echo "unknown part: $part (want one of: $every, all)" >&2
		exit 2
		;;
	esac
done

missing=""
for tool in $tools; do
	command -v "$tool" >/dev/null 2>&1 || case " $missing " in *" $tool "*) ;; *) missing="$missing $tool" ;; esac
done
# docker can't come from the dev shell, so it doesn't trigger a re-run.
nixable=$(echo "$missing" | tr ' ' '\n' | grep -vx 'docker' | grep . || true)
if [ -n "$nixable" ] && [ -z "${IN_NIX_SHELL:-}" ] && command -v nix >/dev/null 2>&1; then
	echo "==> missing$missing; re-running in the nix dev shell" >&2
	exec nix develop "$root" --command "$0" "$@"
fi
if [ -n "$missing" ]; then
	echo "missing tools:$missing. Install them, or install nix and re-run (see flake.nix)." >&2
	exit 1
fi

case " $tools " in *" yq "*)
	yq --version | grep -q mikefarah || { echo "yq must be mikefarah yq v4" >&2; exit 1; } ;;
esac

case " $tools " in *" docker "*)
	# Rootless Podman: point Docker clients and testcontainers at its socket.
	podman_sock="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock"
	if [ -z "${DOCKER_HOST:-}" ] && [ ! -w /var/run/docker.sock ] && [ -S "$podman_sock" ]; then
		export DOCKER_HOST="unix://$podman_sock"
		export TESTCONTAINERS_RYUK_DISABLED="${TESTCONTAINERS_RYUK_DISABLED:-true}"
	fi
	;;
esac

need_submodule() {
	[ -f "$root/bifrost/transports/go.mod" ] || {
		echo "the bifrost/ submodule isn't checked out: run git submodule update --init" >&2
		exit 1
	}
}

run_part() {
	case "$1" in
	bifrost-tags)
		"$root/scripts/latest-bifrost-tag.test.sh"
		;;
	ci-changes)
		"$root/scripts/ci-changes.test.sh"
		;;
	plugins)
		need_submodule
		(cd "$root/plugins" && go test ./...)
		"$root/scripts/check-drift.sh"
		;;
	client-shared | client-plugin | pi-extension)
		# One Bun workspace at the root holds all three packages and the lockfile.
		(cd "$root" && bun install --frozen-lockfile)
		(cd "$root/$1" && bun run typecheck && bun test ./src)
		;;
	node)
		node --test "$root/charts/bifrost-meridian/files/meridian-retention.test.mjs"
		node --test "$root/meridian/patch-subagent-cache-ttl.test.mjs"
		node --test "$root/meridian/patch-client-tool-changes.test.mjs"
		;;
	quota)
		# The Quota Service is its own module, outside go.work.
		(cd "$root/quota-service" && GOWORK=off go vet ./... && GOWORK=off go test ./...)
		;;
	blood-meridian)
		# scripts/blood runs the pinned Blood; it compiles with clang and links with ld.lld.
		(
			out=$(mktemp -d)
			trap 'rm -rf "$out"' EXIT
			cd "$root/blood-meridian"
			./scripts/blood pkg fetch && ./scripts/blood check && ./scripts/blood test && ./scripts/blood build -o "$out/blood-meridian"
		)
		;;
	images)
		need_submodule
		docker build --load --build-arg BIFROST_VERSION="$("$root/scripts/bifrost-version.sh")" -t bifrost-meridian:dev "$root"
		"$root/scripts/smoke-test.sh" bifrost-meridian:dev
		docker build --load -t ghcr.io/jonmast/meridian:dev "$root/meridian"
		"$root/scripts/smoke-test-meridian.sh" ghcr.io/jonmast/meridian:dev
		docker build --load -t ghcr.io/jonmast/blood-meridian:dev "$root/blood-meridian"
		"$root/scripts/smoke-test-blood-meridian.sh" ghcr.io/jonmast/blood-meridian:dev
		docker build --load -t ghcr.io/jonmast/quota-service:dev "$root/quota-service"
		QUOTA_IMAGE=ghcr.io/jonmast/quota-service:dev MERIDIAN_IMAGE=ghcr.io/jonmast/meridian:dev \
			BLOOD_MERIDIAN_IMAGE=ghcr.io/jonmast/blood-meridian:dev \
			"$root/scripts/check-chart.sh" bifrost-meridian:dev "$root/charts/bifrost-meridian/ci/plugins-values.yaml"
		;;
	e2e)
		helm dependency build "$root/charts/bifrost-meridian"
		(cd "$root/e2e" && go test -tags e2e -count=1 -v ./...)
		;;
	esac
}

for part in "$@"; do
	echo "==> $part" >&2
	run_part "$part"
done
echo "==> ok: $*" >&2
