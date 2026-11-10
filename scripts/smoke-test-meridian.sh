#!/bin/sh
# Boot a Meridian image with a fake Claude Code CLI (meridian/testdata/fake-claude)
# and check the env each request's CLI process gets (ADR 0003): subagent
# requests, by x-meridian-source or x-opencode-agent-mode, and compaction
# (x-meridian-source: fork-compaction) get CLAUDE_CODE_PROMPT_CACHE_TTL=5m;
# main-thread requests and other fork- sources don't set it.
# Usage: scripts/smoke-test-meridian.sh <image>
set -eu

image=${1:?usage: $0 <image>}
root=$(cd "$(dirname "$0")/.." && pwd)
name="meridian-smoke-$$"
out=$(mktemp -d)
cleanup() {
	docker rm -f "$name" >/dev/null 2>&1 || true
	rm -rf "$out"
}
trap cleanup EXIT
chmod a+rwx "$out"

# Meridian resolves the platform package first, then the bundled stub.
fake="$root/meridian/testdata/fake-claude"
docker run -d --name "$name" \
	-e FAKE_CLAUDE_OUT=/fake-claude-out \
	-v "$out:/fake-claude-out" \
	-v "$fake:/app/node_modules/@anthropic-ai/claude-code-linux-x64/claude:ro" \
	-v "$fake:/app/node_modules/@anthropic-ai/claude-code/bin/claude.exe:ro" \
	"$image" >/dev/null

i=0
until docker exec "$name" node -e "process.exit((await fetch('http://127.0.0.1:3456/health')).ok ? 0 : 1)" >/dev/null 2>&1; do
	i=$((i + 1))
	if [ "$i" -ge 60 ]; then
		echo "Meridian did not become healthy"
		docker logs "$name"
		exit 1
	fi
	sleep 1
done

failed=0
# Usage: check <label> <want TTL, or "" for unset> [header value]...
check() {
	label=$1
	want=$2
	shift 2
	rm -f "$out"/env-*
	docker exec "$name" node -e '
const headers = { "content-type": "application/json", "x-api-key": "x", "anthropic-version": "2023-06-01", "x-opencode-session": `ses_smoke_${Date.now()}` }
for (let i = 1; i < process.argv.length; i += 2) headers[process.argv[i]] = process.argv[i + 1]
await fetch("http://127.0.0.1:3456/v1/messages", { method: "POST", headers, body: JSON.stringify({ model: "sonnet", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }) })
' "$@"
	envs=$(ls "$out"/env-* 2>/dev/null || true)
	if [ -z "$envs" ]; then
		echo "FAIL: $label: Meridian never started the CLI"
		failed=1
		return
	fi
	for f in $envs; do
		got=$(sed -n 's/^CLAUDE_CODE_PROMPT_CACHE_TTL=//p' "$f")
		if [ "$got" = "$want" ]; then
			echo "$label: CLAUDE_CODE_PROMPT_CACHE_TTL='$got'"
		else
			echo "FAIL: $label: CLAUDE_CODE_PROMPT_CACHE_TTL='$got', want '$want'"
			failed=1
		fi
	done
}

check "main thread" ""
check "x-meridian-source subagent" 5m x-meridian-source subagent-general
check "x-opencode-agent-mode subagent" 5m x-opencode-agent-mode subagent
check "x-meridian-source fork-compaction" 5m x-meridian-source fork-compaction
check "x-meridian-source fork-side-call" "" x-meridian-source fork-side-call
check "main thread after a subagent" ""

if [ "$failed" -ne 0 ]; then
	docker logs "$name"
	exit 1
fi
echo "Meridian prompt cache TTL checks passed."
