#!/usr/bin/env bash
# PROTOTYPE, throwaway. Phoenix 20.10.0 <- Bifrost (otel plugin) -> Meridian.
# Needs /tmp/opencode/proto.env containing CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...
set -euo pipefail
cd "$(dirname "$0")"
source /tmp/opencode/proto.env
: "${CLAUDE_CODE_OAUTH_TOKEN:?missing}"
STATE=/tmp/opencode/ptf
BIFROST_IMAGE=${BIFROST_IMAGE:-docker.io/maximhq/bifrost:v2.2.3}
MERIDIAN_IMAGE=${MERIDIAN_IMAGE:-ghcr.io/rynfar/meridian:latest}
PHOENIX_IMAGE=${PHOENIX_IMAGE:-docker.io/arizephoenix/phoenix:version-20.10.0-nonroot}

./down.sh >/dev/null 2>&1 || true
rm -rf "$STATE"
mkdir -p "$STATE"/{bifrost,meridian-config,meridian-cache}
cp bifrost-config.json "$STATE/bifrost/config.json"
podman network create ptf >/dev/null

podman run -d --name ptf-phoenix --network ptf --network-alias phoenix -p 127.0.0.1:16006:6006 \
  -e PHOENIX_WORKING_DIR=/tmp/phx "$PHOENIX_IMAGE" >/dev/null

podman run -d --name ptf-meridian --network ptf --network-alias meridian -p 127.0.0.1:13456:3456 --userns=keep-id:uid=1000,gid=1000 \
  -e MERIDIAN_PROFILES="[{\"id\":\"proto\",\"oauthToken\":\"$CLAUDE_CODE_OAUTH_TOKEN\"}]" \
  -e MERIDIAN_DEFAULT_PROFILE=proto -e MERIDIAN_HOST_ID=proto \
  -v "$STATE/meridian-config:/home/claude/.config/meridian" -v "$STATE/meridian-cache:/home/claude/.cache/meridian" \
  "$MERIDIAN_IMAGE" >/dev/null

podman run -d --name ptf-bifrost --network ptf -p 127.0.0.1:18080:8080 --userns=keep-id:uid=1000,gid=1000 \
  -v "$STATE/bifrost:/app/data" "$BIFROST_IMAGE" >/dev/null

for i in $(seq 90); do
  curl -sf localhost:13456/health >/dev/null && curl -sf localhost:18080/health >/dev/null && curl -sf localhost:16006/healthz >/dev/null && break
  sleep 1
done
echo "meridian: $(curl -s localhost:13456/health | head -c 120)"
echo "bifrost:  $(curl -s localhost:18080/health | head -c 120)"
echo "phoenix:  $(curl -s localhost:16006/healthz | head -c 120)  UI http://localhost:16006"
