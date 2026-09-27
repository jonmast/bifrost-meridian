#!/bin/sh
# Tests tag selection in latest-bifrost-tag.sh against canned ls-remote output.
# Usage: scripts/latest-bifrost-tag.test.sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
failed=0

check() {
	name=$1
	want=$2
	got=$(printf '%s\n' "$3" | "$here/latest-bifrost-tag.sh" - 2>/dev/null || echo "<error>")
	if [ "$got" = "$want" ]; then
		echo "ok   $name"
	else
		echo "FAIL $name: got '$got', want '$want'"
		failed=1
	fi
}

check "skips prereleases newer than the latest stable" transports/v2.2.3 "\
aaa	refs/tags/transports/v2.2.3
bbb	refs/tags/transports/v2.2.3^{}
ccc	refs/tags/transports/v2.3.0-rc1
ddd	refs/tags/transports/v2.3.0-rc1^{}
eee	refs/tags/transports/v2.3.0-beta.2
fff	refs/tags/transports/v2.3.0.rc3"

check "compares versions numerically" transports/v2.10.0 "\
aaa	refs/tags/transports/v2.9.9
bbb	refs/tags/transports/v2.10.0
ccc	refs/tags/transports/v1.99.99"

check "ignores other modules' tags" transports/v1.0.0 "\
aaa	refs/tags/transports/v1.0.0
bbb	refs/tags/core/v9.0.0
ccc	refs/tags/transports/v1.0.1-rc"

check "fails with only prereleases" "<error>" "\
aaa	refs/tags/transports/v3.0.0-rc1"

[ "$failed" -eq 0 ] || exit 1
echo "All tag selection tests passed."
