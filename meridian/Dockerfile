# Meridian image: upstream's, plus a patch so OpenCode subagent requests use a
# 5m prompt cache (ADR 0003). Build from meridian/: docker build meridian
FROM ghcr.io/rynfar/meridian:1.101.0

# Fails the build if the patch anchor is missing, e.g. after a Meridian bump.
RUN --mount=type=bind,source=patch-subagent-cache-ttl.mjs,target=/tmp/patch-subagent-cache-ttl.mjs \
    node /tmp/patch-subagent-cache-ttl.mjs /app/dist

LABEL org.opencontainers.image.source="https://github.com/jonmast/bifrost-meridian"
