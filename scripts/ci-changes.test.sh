#!/bin/sh
# Tests which checks ci-changes.sh turns on for canned lists of changed paths.
# Usage: scripts/ci-changes.test.sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
failed=0

# check <name> <groups that must be on, space-separated> <changed paths>
check() {
	name=$1
	want=$2
	got=$(printf '%s\n' "$3" | "$here/ci-changes.sh" 2>/dev/null | sed -n 's/=true$//p' | tr '\n' ' ' | sed 's/ $//')
	if [ "$got" = "$want" ]; then
		echo "ok   $name"
	else
		echo "FAIL $name: got '$got', want '$want'"
		failed=1
	fi
}

all="tags plugins clients node gateway meridian blood-meridian quota"

check "docs only" "" "\
README.md
docs/adr/0010-blood-meridian-one-claude-code-process-per-session.md
blood-meridian/README.md
.opencode/skills/blood/SKILL.md"

check "Blood Meridian source" "blood-meridian" "\
blood-meridian/src/main.blood
blood-meridian/testdata/fake-claude
blood-meridian/README.md"

check "a Plugin" "plugins gateway" "\
plugins/internal/pocketid/pocketid.go
plugins/pocket-id/main.go"

check "Bifrost bump" "plugins gateway quota" "\
bifrost
charts/bifrost-meridian/Chart.lock
charts/bifrost-meridian/Chart.yaml
go.work.sum
plugins/go.mod
plugins/go.sum"

check "go.work, whose Go the quota job uses" "plugins gateway quota" "\
go.work"

check "Gateway Dockerfile" "gateway" "\
Dockerfile"

check "an e2e test" "gateway" "\
e2e/x.go"

check "Meridian smoke test" "meridian" "\
scripts/smoke-test-meridian.sh"

check "a rename, as --no-renames lists it" "plugins gateway" "\
plugins/internal/helloworld/helloworld.go
docs/helloworld.go.md"

check "chart retention sweep" "node gateway" "\
charts/bifrost-meridian/files/meridian-retention.mjs"

check "Meridian patch" "node meridian" "\
meridian/patch-subagent-cache-ttl.mjs"

check "Client Plugins" "clients" "\
client-plugin/src/index.ts
bun.lock"

check "Quota Service" "quota" "\
quota-service/internal/store/store.go"

check "a workflow" "$all" "\
.github/workflows/shared-checks.yml"

check "the check script" "$all" "\
scripts/check.sh"

check ".gitmodules" "$all" "\
.gitmodules"

check "a path with no rule" "$all" "\
some-new-dir/file.go"

check "release-only stamp script" "" "\
scripts/stamp-chart.sh"

got=$("$here/ci-changes.sh" --all </dev/null | grep -c '=true$')
if [ "$got" = 8 ]; then
	echo "ok   --all"
else
	echo "FAIL --all: $got groups on, want 8"
	failed=1
fi

# --diff against a real repo: a file moved out of plugins/ still runs the
# Plugins checks, and a git diff that fails fails the script.
repo=$(mktemp -d)
trap 'rm -rf "$repo"' EXIT
git -C "$repo" init -q
git -C "$repo" config user.email test@example.com
git -C "$repo" config user.name test
mkdir -p "$repo/plugins" "$repo/docs"
printf 'package helloworld\n// a file long enough for rename detection\n' >"$repo/plugins/hello.go"
git -C "$repo" add -A
git -C "$repo" commit -qm one
git -C "$repo" mv plugins/hello.go docs/hello.go
git -C "$repo" commit -qm two
got=$(cd "$repo" && "$here/ci-changes.sh" --diff HEAD^ HEAD | sed -n 's/=true$//p' | tr '\n' ' ' | sed 's/ $//')
# With rename detection git would list only docs/hello.go, which runs nothing.
if [ "$got" = "plugins gateway" ]; then
	echo "ok   --diff lists a rename's old path"
else
	echo "FAIL --diff rename: got '$got'"
	failed=1
fi
if (cd "$repo" && "$here/ci-changes.sh" --diff HEAD^ no-such-rev) >/dev/null 2>&1; then
	echo "FAIL --diff with a bad revision succeeded"
	failed=1
else
	echo "ok   --diff fails when git diff fails"
fi

[ "$failed" -eq 0 ] || exit 1
echo "All CI change filter tests passed."
