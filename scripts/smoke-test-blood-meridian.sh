#!/bin/sh
# Boot a Blood Meridian image with its scripted fake Claude Code CLI
# (blood-meridian/testdata/fake-claude) mounted over /usr/local/bin/claude, the
# image's BLOOD_MERIDIAN_CLAUDE_PATH, and check:
#   - /health answers 200 without auth; /v1/models and /telemetry/{requests,logs}
#     want MERIDIAN_API_KEY
#   - a streamed /v1/messages round trip with a session header
#   - the env each CLI process gets: subagent requests (x-meridian-source
#     subagent-*, x-opencode-agent-mode) and compaction (fork-compaction) get
#     CLAUDE_CODE_PROMPT_CACHE_TTL=5m (ADR 0003); main-thread requests and other
#     fork- sources don't set it; no MERIDIAN_* variable or API key reaches it
#   - a request without a session id gets 400
#   - it runs as uid 1000 with HOME=/home/claude
#   - SIGTERM stops it cleanly (exit 0, within its 30 s drain)
# Needs docker (or Podman) and curl on the host.
# Usage: scripts/smoke-test-blood-meridian.sh <image>
set -eu

image=${1:?usage: $0 <image>}
root=$(cd "$(dirname "$0")/.." && pwd)
name="blood-meridian-smoke-$$"
out=$(mktemp -d)
cleanup() {
	docker rm -f "$name" >/dev/null 2>&1 || true
	rm -rf "$out"
}
trap cleanup EXIT

# Throwaway values: the fake CLI never sends the token anywhere.
key="smoke-api-key-$$"
anthropic_key="smoke-anthropic-key-$$"
profiles='[{"id":"smoke","oauthToken":"smoke-oauth-token"}]'
profile_dir=/home/claude/.config/meridian/profiles/smoke

docker run -d --name "$name" -p 127.0.0.1::3456 \
	-e MERIDIAN_API_KEY="$key" \
	-e MERIDIAN_PROFILES="$profiles" \
	-e ANTHROPIC_API_KEY="$anthropic_key" \
	-v "$root/blood-meridian/testdata/fake-claude:/usr/local/bin/claude:ro" \
	"$image" >/dev/null

addr=$(docker port "$name" 3456/tcp | head -1)
base="http://127.0.0.1:${addr##*:}"

i=0
until curl -fsS -o /dev/null "$base/health" 2>/dev/null; do
	i=$((i + 1))
	if [ "$i" -ge 60 ]; then
		echo "Blood Meridian did not become healthy"
		docker logs "$name"
		exit 1
	fi
	sleep 1
done

failed=0
fail() {
	echo "FAIL: $*"
	failed=1
}
pass() {
	echo "ok: $*"
}

# Usage: status <want> <label> <curl args>...
status() {
	want=$1
	label=$2
	shift 2
	got=$(curl -sS -o "$out/body" -w '%{http_code}' "$@" || true)
	if [ "$got" = "$want" ]; then
		pass "$label: $got"
	else
		fail "$label: HTTP $got, want $want: $(head -c 300 "$out/body" 2>/dev/null)"
	fi
}

status 200 "GET /health" "$base/health"
grep -q '"status":"healthy"' "$out/body" || fail "/health body: $(head -c 300 "$out/body")"
status 401 "GET /v1/models without a key" "$base/v1/models"
status 401 "GET /v1/models with a wrong key" -H "x-api-key: wrong" "$base/v1/models"
status 200 "GET /v1/models with x-api-key" -H "x-api-key: $key" "$base/v1/models"
grep -q '"type":"model"' "$out/body" || fail "/v1/models lists no models: $(head -c 300 "$out/body")"
status 200 "GET /v1/models with Authorization: Bearer" -H "Authorization: Bearer $key" "$base/v1/models"
for path in /telemetry/requests /telemetry/logs; do
	status 401 "GET $path without a key" "$base$path"
	status 200 "GET $path with x-api-key" -H "x-api-key: $key" "$base$path"
	head -c 1 "$out/body" | grep -q '\[' || fail "$path is not a JSON array: $(head -c 300 "$out/body")"
done

# Usage: messages <stream: true|false> <text> [header]...
messages() {
	stream=$1
	text=$2
	shift 2
	for h in "$@"; do
		set -- "$@" -H "$h"
		shift
	done
	curl -sS -N -D "$out/head" -o "$out/body" -w '%{http_code}' "$base/v1/messages" \
		-H "x-api-key: $key" -H "content-type: application/json" -H "anthropic-version: 2023-06-01" "$@" \
		-d '{"model":"claude-sonnet-4-5","max_tokens":16,"stream":'"$stream"',"messages":[{"role":"user","content":"'"$text"'"}]}' || true
}

# The streamed round trip: the fake answers "say:W" with "W from <pid>".
got=$(messages true "say:hello" "x-opencode-session: ses_smoke_stream")
if [ "$got" = 200 ] && grep -qi '^content-type: text/event-stream' "$out/head" &&
	grep -q '^event: message_start' "$out/body" &&
	grep -q '"model":"claude-sonnet-4-5"' "$out/body" &&
	grep -q '"text_delta","text":"hello from [0-9]*"' "$out/body" &&
	grep -q '^event: message_stop' "$out/body"; then
	pass "streamed /v1/messages round trip"
else
	fail "streamed /v1/messages: HTTP $got: $(head -c 600 "$out/body")"
fi

got=$(messages false "say:x")
if [ "$got" = 400 ] && grep -q 'invalid_request_error' "$out/body" && grep -q 'session id is required' "$out/body"; then
	pass "a request without a session id: 400"
else
	fail "a request without a session id: HTTP $got, want 400: $(head -c 300 "$out/body")"
fi

envs() {
	docker exec "$name" sh -c "ls $profile_dir/fake-*.env 2>/dev/null" || true
}

# Usage: check <label> <want TTL, or "" for unset> <session> [header]...
# Each request names a new session, so it starts a CLI process of its own.
check() {
	label=$1
	want=$2
	session=$3
	shift 3
	docker exec "$name" sh -c "rm -f $profile_dir/fake-*.env"
	got=$(messages false "say:$session" "x-opencode-session: $session" "$@")
	[ "$got" = 200 ] || fail "$label: HTTP $got: $(head -c 300 "$out/body")"
	files=$(envs)
	if [ -z "$files" ]; then
		fail "$label: Blood Meridian never started the CLI"
		return
	fi
	for f in $files; do
		docker exec "$name" cat "$f" >"$out/env"
		ttl=$(sed -n 's/^CLAUDE_CODE_PROMPT_CACHE_TTL=//p' "$out/env")
		if [ "$ttl" = "$want" ]; then
			pass "$label: CLAUDE_CODE_PROMPT_CACHE_TTL='$ttl'"
		else
			fail "$label: CLAUDE_CODE_PROMPT_CACHE_TTL='$ttl', want '$want'"
		fi
		# Names only: the values are never printed.
		leaked=$(sed -n 's/^\(MERIDIAN_[A-Za-z0-9_]*\|CLAUDE_PROXY_[A-Za-z0-9_]*\|ANTHROPIC_API_KEY\)=.*/\1/p' "$out/env" | tr '\n' ' ')
		[ -z "$leaked" ] || fail "$label: the CLI's env has $leaked"
		if grep -qF -e "$key" -e "$anthropic_key" "$out/env"; then
			fail "$label: an API key's value reached the CLI's env"
		fi
		grep -qx 'HOME=/home/claude' "$out/env" || fail "$label: the CLI's HOME is not /home/claude"
		grep -q '^CLAUDE_CODE_OAUTH_TOKEN=.' "$out/env" || fail "$label: the CLI has no CLAUDE_CODE_OAUTH_TOKEN from the profile"
		grep -qx "CLAUDE_CONFIG_DIR=$profile_dir" "$out/env" || fail "$label: the CLI's CLAUDE_CONFIG_DIR is not $profile_dir"
	done
}

check "main thread" "" ses_smoke_main
check "x-meridian-source subagent" 5m ses_smoke_src "x-meridian-source: subagent-general"
check "x-opencode-agent-mode subagent" 5m ses_smoke_mode "x-opencode-agent-mode: subagent" "x-opencode-agent-name: explore"
check "x-meridian-source fork-compaction" 5m ses_smoke_compact "x-meridian-source: fork-compaction"
check "x-meridian-source fork-side-call" "" ses_smoke_side "x-meridian-source: fork-side-call"
check "main thread after a subagent" "" ses_smoke_after

# uid 1000 and HOME=/home/claude for the server itself.
server=$(docker exec "$name" sh -c 'for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = blood-meridian ] && echo ${p#/proc/}; done' | head -1)
if [ -z "$server" ]; then
	fail "no blood-meridian process in the container"
else
	uid=$(docker exec "$name" sed -n 's/^Uid:[[:space:]]*\([0-9]*\).*/\1/p' "/proc/$server/status")
	[ "$uid" = 1000 ] && pass "server runs as uid $uid" || fail "server runs as uid '$uid', want 1000"
	home=$(docker exec "$name" sh -c "tr '\\0' '\\n' </proc/$server/environ | sed -n 's/^HOME=//p'")
	[ "$home" = /home/claude ] && pass "server HOME=$home" || fail "server HOME is '$home', want /home/claude"
fi

# SIGTERM, with warm CLI processes alive: it drains and exits 0 well before the kill.
start=$(date +%s)
docker stop -t 60 "$name" >/dev/null
elapsed=$(($(date +%s) - start))
code=$(docker inspect -f '{{.State.ExitCode}}' "$name")
if [ "$code" = 0 ] && [ "$elapsed" -le 35 ]; then
	pass "SIGTERM: exit $code after ${elapsed}s"
else
	fail "SIGTERM: exit $code after ${elapsed}s, want 0 within 35s"
fi

if [ "$failed" -ne 0 ]; then
	docker logs "$name" 2>&1 | tail -50
	exit 1
fi
echo "Blood Meridian smoke test passed."
