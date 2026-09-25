#!/usr/bin/env bash
# PROTOTYPE, throwaway. Build one variant, boot it with the hello Plugin, and
# report whether the Plugin loaded and ran.
#   ./run.sh alpine            musl, dynamic host
#   ./run.sh debian            glibc, dynamic host
#   ./run.sh alpine STATIC=1   upstream-style static host (expected to fail)
#   ./run.sh alpine PLUGIN_TRIMPATH=0  flag mismatch host/plugin (expected to fail)
set -uo pipefail
cd "$(dirname "$0")"
FLAVOR=${1:-alpine}; shift || true
TAG="bfproto-${FLAVOR}"; for a in "$@"; do TAG+="-$(echo "$a" | tr 'A-Z=_' 'a-z--' | tr -c 'a-z0-9.\n-' '-')"; done
BUILD_ARGS=(--build-arg "FLAVOR=$FLAVOR"); for a in "$@"; do BUILD_ARGS+=(--build-arg "$a"); done
STATE=/tmp/opencode/bfproto/$TAG
rm -rf "$STATE"; mkdir -p "$STATE"
cat > "$STATE/config.json" <<'EOF'
{
  "client": {"enable_logging": false},
  "providers": {"openai": {"keys": [{"name": "dummy", "value": "sk-dummy", "models": ["gpt-4o-mini"], "weight": 1}],
    "network_config": {"base_url": "http://127.0.0.1:9"}}},
  "plugins": [{"name": "hello-world", "enabled": true, "path": "/app/plugins/hello.so"}]
}
EOF

echo "== build $TAG"
podman build --layers=false -q -t "$TAG" "${BUILD_ARGS[@]}" . 2>&1 | tail -20 || exit 1
podman rm -f "$TAG" >/dev/null 2>&1
podman run -d --name "$TAG" -p 127.0.0.1:18090:8080 --userns=keep-id:uid=1000,gid=1000 \
  -v "$STATE:/app/data" "$TAG" >/dev/null
for i in $(seq 30); do curl -sf localhost:18090/health >/dev/null && break; sleep 1; done

echo "== health: $(curl -s localhost:18090/health)"
echo "== runtime libc: $(podman exec "$TAG" sh -c 'ls /lib/ld-musl* /lib64/ld-linux* 2>/dev/null')"
echo "== plugin-related log lines:"
podman logs "$TAG" 2>&1 | grep -i -E 'plugin|hello|Init called|dlopen|error' | head -15
echo "== request through plugin (expect x-hello-world-plugin response header):"
curl -s -D - -o /tmp/opencode/bfproto/body.txt localhost:18090/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"openai/gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}' | grep -i -E '^HTTP|x-hello' 
echo "== hook prints:"
podman logs "$TAG" 2>&1 | grep -E 'Hook called' | sort | uniq -c
echo "== image size: $(podman image inspect "$TAG" --format '{{.Size}}' | numfmt --to=iec)"
[ -n "${KEEP:-}" ] || podman rm -f "$TAG" >/dev/null
