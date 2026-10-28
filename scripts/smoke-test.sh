#!/bin/sh
# Boot a Gateway image with every Plugin in /app/plugins enabled and require
# each to report "active" in GET /api/plugins. Plugin load failures are
# otherwise silent: /health stays ok. A Plugin's GetName() must equal its
# directory name, which is how its status is looked up.
# Usage: scripts/smoke-test.sh <image>
set -eu

image=${1:?usage: $0 <image>}
port=${SMOKE_PORT:-18080}
# Dashboard auth is off, so Bifrost 2.2.6's OSS setup lock makes every non-public
# /api call require this bootstrap token. It renders as config.json's setup_token
# and as BIFROST_SETUP_TOKEN, which Plugins read, and clients send it as
# X-Bifrost-Setup-Token.
setup_token="smoke-test-setup-token"
name="bifrost-smoke-$$"
data=$(mktemp -d)
cleanup() {
	docker rm -f "$name" >/dev/null 2>&1 || true
	rm -rf "$data"
}
trap cleanup EXIT

plugins=$(docker run --rm --entrypoint sh "$image" -c 'cd /app/plugins && ls *.so' 2>/dev/null | sed 's/\.so$//' || true)
if [ -z "$plugins" ]; then
	echo "No Plugins found in $image:/app/plugins"
	exit 1
fi

# Plugins whose Init validates config get a minimal valid one.
plugin_config() {
	case $1 in
	pocket-id)
		echo '{"issuer": "https://id.example.com", "audience": "https://bifrost.example.com", "mappings": [{"subject": "smoke", "client_id": "smoke", "virtual_key": "smoke"}]}'
		;;
	*) echo '{}' ;;
	esac
}

{
	printf '{"setup_token": "%s", "plugins": [' "$setup_token"
	sep=''
	for p in $plugins; do
		printf '%s{"name": "%s", "enabled": true, "path": "/app/plugins/%s.so", "config": %s}\n' "$sep" "$p" "$p" "$(plugin_config "$p")"
		sep=','
	done
	echo ']}'
} >"$data/config.json"
chmod -R a+rwX "$data"

docker run -d --name "$name" -p "127.0.0.1:$port:8080" -e BIFROST_SETUP_TOKEN="$setup_token" -v "$data:/app/data" "$image" >/dev/null

base="http://127.0.0.1:$port"
i=0
until curl -fsS "$base/health" >/dev/null 2>&1; do
	i=$((i + 1))
	if [ "$i" -ge 60 ]; then
		echo "Gateway did not become healthy"
		docker logs "$name"
		exit 1
	fi
	sleep 1
done

status=$(curl -fsS -H "X-Bifrost-Setup-Token: $setup_token" "$base/api/plugins")
failed=0
for p in $plugins; do
	state=$(echo "$status" | jq -r --arg n "$p" '[.plugins[] | select(.name == $n)][0].status.status // "missing"')
	echo "Plugin $p: $state"
	[ "$state" = active ] || failed=1
done

if [ "$failed" -ne 0 ]; then
	echo "Some Plugins are not active. /api/plugins:"
	echo "$status" | jq .
	docker logs "$name"
	exit 1
fi
echo "All Plugins active."
