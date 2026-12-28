#!/bin/sh
# Decide which CI checks a change needs. Reads changed paths on stdin, one per
# line as `git diff --name-only` prints them, and prints `<group>=true|false`
# for each group, ready for $GITHUB_OUTPUT. shared-checks.yml runs a job (or a
# step of the unit job) only when its group is true.
#   tags            scripts/check.sh bifrost-tags
#   plugins         scripts/check.sh plugins
#   clients         scripts/check.sh client-shared client-plugin pi-extension
#   node            scripts/check.sh node
#   gateway         the Gateway image, its smoke test, the chart check and e2e
#   meridian        the Meridian image and its smoke test
#   blood-meridian  scripts/check.sh blood-meridian, the image and its smoke test
#   quota           scripts/check.sh quota and the Quota Service image
# Changes to CI itself turn every group on, and so does any path no rule
# knows, so a new file is checked until it gets a rule. Docs and files no
# check reads turn nothing on.
# --diff A B lists the paths itself, with renames as a deletion plus an
# addition, so a file moved out of a checked directory still counts there.
# Usage: scripts/ci-changes.sh --diff A B
#        git diff --no-renames --name-only A B | scripts/ci-changes.sh
#        scripts/ci-changes.sh --all
set -eu

groups="tags plugins clients node gateway meridian blood-meridian quota"
on=""

add() {
	for g in "$@"; do
		case " $on " in *" $g "*) ;; *) on="$on $g" ;; esac
	done
}

pick() {
	while IFS= read -r path; do
		case "$path" in
		'') ;;
		.github/workflows/* | .gitmodules | scripts/check.sh | scripts/ci-changes.sh | scripts/ci-changes.test.sh)
			add $groups
			;;
		# Read by no check. The stamp scripts only run in release.yml, which
		# runs every check.
		*.md | docs/* | .opencode/* | .github/PULL_REQUEST_TEMPLATE/* | opencode.jsonc | renovate.json5 | \
			flake.nix | flake.lock | .gitignore | Makefile | scripts/bump-bifrost.sh | scripts/stamp-*.sh) ;;
		scripts/latest-bifrost-tag.sh | scripts/latest-bifrost-tag.test.sh) add tags ;;
		bifrost | plugins/*) add plugins gateway ;;
		# The quota job's Go also comes from go.work.
		go.work | go.work.sum) add plugins gateway quota ;;
		scripts/check-drift.sh) add plugins ;;
		client-shared/* | client-plugin/* | pi-extension/* | package.json | bun.lock) add clients ;;
		# The chart embeds the retention sweep.
		charts/bifrost-meridian/files/*) add node gateway ;;
		Dockerfile | .dockerignore | charts/* | e2e/* | scripts/sonic-purego.sh | scripts/smoke-test.sh | \
			scripts/check-chart.sh | scripts/bifrost-version.sh)
			add gateway
			;;
		meridian/*) add node meridian ;;
		scripts/smoke-test-meridian.sh) add meridian ;;
		blood-meridian/* | scripts/smoke-test-blood-meridian.sh) add blood-meridian ;;
		quota-service/*) add quota ;;
		*)
			echo "no rule for $path: running every check" >&2
			add $groups
			;;
		esac
	done
}

case "${1:-}" in
--all) add $groups ;;
--diff)
	[ $# -eq 3 ] || {
		echo "usage: $0 --diff A B" >&2
		exit 2
	}
	# Assigned first, so a failing git diff fails the script.
	paths=$(git diff --no-renames --name-only "$2" "$3")
	pick <<EOF
$paths
EOF
	;;
'') pick ;;
*)
	echo "usage: $0 [--all | --diff A B]" >&2
	exit 2
	;;
esac

for g in $groups; do
	case " $on " in *" $g "*) echo "$g=true" ;; *) echo "$g=false" ;; esac
done
